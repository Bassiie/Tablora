import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_PACKAGE } from './devices.js';
import { HttpError } from './errors.js';
import { GOOGLE_ROOTS, keyHash, verify } from './keyattestation.js';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const EVERY = 7 * DAY;
const WAIT = [1, 6, 24].map((h) => h * HOUR);
const ANSWER = 60_000; // some hardware needs many seconds to make a key
const LIST_URL = 'https://android.googleapis.com/attestation/status';
const LIST_MAX = 10_000_000;

export const STATUS = {
  verified: { msg: 'Proven unmodified' }, custom: { msg: 'Locked, with its own system' }, modified: { msg: 'Modified or unlocked' },
  unsupported: { msg: 'Cannot be proven' }, failed: { msg: 'Check failed' },
};

export const canAttest = (d) => !!d.info.features?.includes('attestation');
const version = ({ android, patch, versionCode }) => JSON.stringify([android, patch, versionCode]);
const short = (v) => String(v ?? '').slice(0, 60);

/** Where the app and the hardware disagree about Android: what the app says. */
function differences({ android, patch }, r) {
  const out = {};
  if (r.android && android && parseInt(android, 10) !== parseInt(r.android, 10)) out.android = short(android);
  if (r.patch && patch && short(patch).slice(0, 7) !== r.patch.slice(0, 7)) out.patch = short(patch);
  return out;
}

/** Lets the hardware of tablets prove which Android they run, and keeps the result in `attestation` of the tablet. */
export class Attestation {
  constructor(store, devices, settings, dataDir) {
    Object.assign(this, { store, devices, settings, busy: new Set(), tries: new Map(), roots: GOOGLE_ROOTS, url: LIST_URL, list: null, asked: 0, error: '' });
    this.file = path.join(dataDir, 'attestation-status.json');
    try {
      const { at, serials } = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.list = { at, serials: new Set(serials) };
    } catch { /* not fetched yet */ }
    devices.keys.prove = (...args) => this.proveKey(...args);
    devices.on('hello', (id) => this.start(id));
    devices.on('removed', (id) => this.tries.delete(id));
  }

  get revocation() {
    return this.settings.all.attestation.revocation;
  }

  /** The list of revoked keys, for the settings page. */
  get status() {
    return { at: this.list?.at || null, count: this.list?.serials.size || 0, error: this.error };
  }

  tick() {
    this.refresh();
    for (const id of this.devices.conns.keys()) this.start(id);
  }

  /** After a new version of Android or the app, weekly, and again after a failure, but then less and less often. */
  due(d, now = Date.now()) {
    const a = d.attestation;
    const t = this.tries.get(d.id);
    if (t?.version === version(d.info) && now - t.at < WAIT[Math.min(t.n, WAIT.length) - 1]) return false;
    return !a || a.version !== version(d.info) || a.status === 'failed' || !!a.error || now - a.at >= EVERY || (this.revocation && !!this.list && !a.listAt);
  }

  start(id) {
    const d = this.store.data.devices[id];
    if (d && canAttest(d) && !this.busy.has(id) && this.due(d)) this.check(id).catch((e) => console.warn(`[${id}] authenticity: ${e.message}`));
  }

  /**
   * The challenge only exists here, while we wait for the answer over the connection of this tablet: it fits one tablet, one answer and one minute.
   * A tablet that does not answer keeps its last result, with the error; compliance no longer accepts that result after a while.
   */
  async check(id) {
    const d = this.devices.get(id);
    if (!canAttest(d)) throw new HttpError(409, 'Update the MDM app on this tablet first');
    if (!this.devices.conns.has(id)) throw new HttpError(409, 'Tablet is offline');
    if (this.busy.has(id)) throw new HttpError(409, 'This tablet is already being checked');
    this.busy.add(id);
    const { info } = d;
    const challenge = crypto.randomBytes(32);
    let result;
    try {
      const answer = await this.devices.send(id, 'attest', { challenge: challenge.toString('base64') }, ANSWER);
      result = typeof answer?.unsupported === 'string' ? { status: 'unsupported', reason: { msg: answer.unsupported.slice(0, 300) } } : this.judge(answer?.chain, challenge, info);
    } catch (e) {
      const error = { at: Date.now(), msg: (e.template || e.message).slice(0, 300) };
      const last = d.attestation;
      result = last && last.status !== 'failed' ? { ...last, error } : { status: 'failed', reason: { msg: error.msg } };
    } finally {
      this.busy.delete(id);
    }
    if (this.store.data.devices[id] !== d) return;
    if (result.status === 'failed' || result.error) this.tries.set(id, { at: Date.now(), n: (this.tries.get(id)?.n || 0) + 1, version: version(info) });
    else this.tries.delete(id);
    d.attestation = result.error ? result : { ...result, at: Date.now(), version: version(info) };
    this.store.save();
    this.devices.emit('change', id);
  }

  verify(chain, challenge, list = this.revocation ? this.list : null) {
    const cert = this.store.latest(AGENT_PACKAGE)?.cert;
    return verify(chain, { challenge, app: { package: AGENT_PACKAGE, cert: cert && Buffer.from(cert, 'base64url').toString('hex') }, roots: this.roots, revoked: list?.serials });
  }

  /** Whether the hardware vouches for the key with which a tablet logs in: `level` is only there if it does. */
  proveKey(chain, challenge, key) {
    const { status, reason, level } = this.verify(chain, challenge);
    const at = Date.now();
    if (!level) return { at, status, reason };
    if (keyHash(new crypto.X509Certificate(Buffer.from(chain[0], 'base64')).publicKey) !== keyHash(key)) return { at, status: 'failed', reason: { msg: 'The proof is about a different key' } };
    return { at, status, level };
  }

  judge(chain, challenge, info) {
    const list = this.revocation ? this.list : null;
    const r = this.verify(chain, challenge, list);
    return { ...r, differs: differences(info, r), ...(list && { listAt: list.at }) };
  }

  /** Fetches Google's list of revoked keys once a day, only if an administrator turned that on. Nothing about the tablets is sent. */
  async refresh(now = Date.now()) {
    if (!this.revocation || now - (this.list?.at || 0) < DAY || now - this.asked < HOUR) return;
    this.asked = now;
    try {
      const r = await fetch(this.url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      let text = '';
      const decoder = new TextDecoder();
      for await (const chunk of r.body) {
        text += decoder.decode(chunk, { stream: true });
        if (text.length > LIST_MAX) throw new Error('The answer is too large');
      }
      const { entries } = JSON.parse(text);
      // Suspended keys are in it as well, and Google does not want those to be trusted either.
      const serials = Object.keys(entries || {});
      if (!serials.length || !serials.every((s) => /^[0-9a-f]+$/.test(s))) throw new Error('The answer is not a list of keys');
      if (this.store.closed) return;
      fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ at: now, serials }));
      fs.renameSync(`${this.file}.tmp`, this.file);
      Object.assign(this, { list: { at: now, serials: new Set(serials) }, error: '' });
    } catch (e) {
      this.error = e.cause?.message || e.message;
      console.warn(`Fetching the list of revoked keys failed: ${this.error}`);
    }
  }
}
