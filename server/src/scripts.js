import { randomToken } from './store.js';
import { HttpError } from './errors.js';

const MAX_BYTES = 64 * 1024;
const MAX_SCRIPTS = 200;
const MAX_PER_PROFILE = 20;
/** By hand somebody is waiting, and proxies often cut off a request after a minute. */
const SECONDS = 45;
export const WHEN = new Set(['once', 'boot']);
const bad = (message, params) => { throw new HttpError(400, message, { params }); };

/** Android's shell does not understand the line ends of Windows. */
function clean(text) {
  if (typeof text !== 'string' || !text.trim()) bad('The script is empty');
  if (text.includes('\0') || Buffer.byteLength(text) > MAX_BYTES) bad('The script can be at most {max} kB', { max: MAX_BYTES / 1024 });
  return text.replace(/\r\n?/g, '\n');
}

/** Checks the scripts of a profile: [{ scriptId, when }]. */
export function readScripts(store, list) {
  if (!Array.isArray(list) || list.length > MAX_PER_PROFILE) bad('A profile can have at most {max} scripts', { max: MAX_PER_PROFILE });
  const out = list.map((x) => {
    if (!store.data.scripts.some((s) => s.id === x?.scriptId)) bad('Script not found');
    if (!WHEN.has(x.when)) bad('Choose when the script runs');
    return { scriptId: x.scriptId, when: x.when };
  });
  if (new Set(out.map((x) => x.scriptId)).size !== out.length) bad('The same script is in the list twice');
  return out;
}

/** Shell scripts that administrators run on tablets, by hand or through a profile. */
export class Scripts {
  constructor(store, devices) {
    Object.assign(this, { store, devices });
  }

  get list() {
    return this.store.data.scripts;
  }

  get(id) {
    const s = this.list.find((x) => x.id === id);
    if (!s) throw new HttpError(404, 'Script not found');
    return s;
  }

  /** Creates a script without `id`. Tablets that have it in a profile get the new text right away. */
  save(id, { name, text }) {
    const old = id && this.get(id);
    const title = String(name ?? '').trim();
    if (!title) bad('The name cannot be empty');
    if (title.length > 60) bad('The name can be at most 60 characters');
    if (this.list.some((s) => s !== old && s.name.toLowerCase() === title.toLowerCase())) throw new HttpError(409, 'This script already exists');
    if (!old && this.list.length >= MAX_SCRIPTS) throw new HttpError(409, 'There are too many scripts');
    const next = { name: title, text: clean(text), changedAt: Date.now() };
    const changed = old && old.text !== next.text;
    const s = Object.assign(old || { id: randomToken(6) }, next);
    if (!old) this.list.push(s);
    this.store.flush();
    if (changed) {
      const profiles = new Set(this.usedBy(s.id).map((p) => p.id));
      for (const d of Object.values(this.store.data.devices)) if (this.devices.profileIds(d).some((p) => profiles.has(p))) this.devices.resources.sync(d.id);
    }
    return s;
  }

  usedBy(id) {
    return this.store.data.profiles.filter((p) => p.scripts?.some((x) => x.scriptId === id));
  }

  remove(id) {
    const s = this.get(id);
    const used = this.usedBy(id);
    if (used.length) throw new HttpError(409, 'Still in use by {names}', { params: { names: used.map((p) => p.name).join(', ') } });
    this.store.data.scripts = this.list.filter((x) => x !== s);
    this.store.flush();
    return s;
  }

  /** What to run: a script of the list, or a text of its own. Throws before anything happens on the tablet. */
  choose({ scriptId, text }) {
    return scriptId === undefined ? { name: '', text: clean(text) } : this.get(scriptId);
  }

  /** Resolves with { code, output, timedOut } as the tablet reports it. */
  async run(id, { text }) {
    const r = await this.devices.send(id, 'script', { text, seconds: SECONDS }, (SECONDS + 10) * 1000);
    return { code: Number.isInteger(r?.code) ? r.code : null, output: String(r?.output ?? '').slice(0, 200_000), timedOut: r?.timedOut === true };
  }
}
