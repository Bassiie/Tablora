import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { AGENT_PACKAGE } from './devices.js';
import { writer } from './disk.js';
import { HttpError } from './errors.js';
import { PRIVATE } from './outbound.js';
import { randomToken } from './store.js';

const HOUR = 3600_000;
const EVERY = 24 * HOUR;
/** After a failure sooner, and after more of them later again. */
const AGAIN = 6 * HOUR;
/** So many failures in a row before it is worth an alert. */
const ALERT_AFTER = 3;
const MAX_SOURCES = 100;
const MAX_JSON = 10 * 1000 ** 2;
const MAX_INDEX = 500 * 1000 ** 2;
const MAX_APP = 8 * 1000 ** 2; // what the index says about one app
const SHORT = 60_000, LONG = 30 * 60_000;
const REDIRECTS = 5;
const GITHUB = 'https://api.github.com/repos/';
/** The MDM app that we release ourselves. The certificate is also in .github/scripts/sign-app.sh. */
const OFFICIAL = { repo: 'Bassiie/Tablora', file: 'tablora-*.apk' };
export const OFFICIAL_CERT = Buffer.from('8e87d9e00de3615299aa15486045c8bed5e4f829f47599b37c15a6df93f3a215', 'hex').toString('base64url');
/** What F-Droid calls a processor, which is also what Android calls it. */
export const ABIS = ['arm64-v8a', 'armeabi-v7a', 'x86_64', 'x86'];
const PACKAGE = /^[a-zA-Z]\w*(\.[a-zA-Z]\w*)+$/;
const REPO = /^[\w.-]{1,40}\/[\w.-]{1,100}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const bad = (msg, params) => { throw new HttpError(400, msg, { params }); };
/** Something is wrong at the other side or with the choice that was made. */
const fail = (msg, params) => { throw new HttpError(502, msg, { params }); };
const unclear = () => fail('The answer of the source is not clear');

/** Whether a name fits a pattern with * for any text. */
export function matches(pattern, name) {
  const [first, ...rest] = pattern.toLowerCase().split('*');
  const text = name.toLowerCase();
  if (!rest.length) return text === first;
  const last = rest.pop();
  let at = first.length;
  if (!text.startsWith(first)) return false;
  for (const part of rest) {
    const i = text.indexOf(part, at);
    if (i < 0) return false;
    at = i + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

/**
 * Takes what an index says about some apps out of a stream, because the one of F-Droid is over 80 MB and would take many times that as an object.
 * Looks for { packages: { name: { ... } } } and returns a Map from the name to that last object.
 */
export async function pick(stream, names) {
  const wanted = new Set(names), found = new Map();
  let depth = 0, quoted = false, escaped = false, section = '', key = '';
  let word = null, taken = null, size = 0;
  const text = (parts) => Buffer.concat(parts).toString('utf8');
  for await (const chunk of stream) {
    const buf = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let from = 0; // where the text or object that we keep begins in this piece
    for (let i = 0; i < buf.length; i++) {
      const c = buf[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (c === 0x5c) escaped = true;
        else if (c === 0x22) {
          quoted = false;
          if (word) {
            word.push(buf.subarray(from, i));
            key = text(word);
            word = null;
          }
        }
      } else if (c === 0x22) {
        quoted = true;
        if (depth <= 2) { word = []; from = i + 1; }
      } else if (c === 0x7b || c === 0x5b) {
        if (depth === 1) section = key;
        if (depth === 2 && c === 0x7b && section === 'packages' && wanted.has(key)) { taken = []; size = 0; from = i; }
        depth++;
      } else if (c === 0x7d || c === 0x5d) {
        if (--depth < 0) unclear();
        if (depth === 2 && taken) {
          taken.push(buf.subarray(from, i + 1));
          found.set(key, JSON.parse(text(taken)));
          taken = null;
        }
      }
    }
    for (const list of [word, taken]) {
      if (!list) continue;
      list.push(Buffer.from(buf.subarray(from)));
      size += buf.length - from;
      if (size > MAX_APP) unclear();
    }
    if (!word && !taken) size = 0;
  }
  if (depth || quoted) unclear();
  return found;
}

/** The newest version in an F-Droid index that fits: { name, sha256, size, versionCode, added }. `cert` is the key that it has to be signed with, if that is known. */
export function newest(app, { abi, prerelease }, cert) {
  const key = cert ? Buffer.from(cert, 'base64url').toString('hex') : app.metadata?.preferredSigner;
  const all = Object.values(app.versions || {}).map(({ file, manifest, releaseChannels, added }) => ({
    name: file?.name, sha256: file?.sha256, size: file?.size, added, versionCode: manifest?.versionCode, abis: manifest?.nativecode, test: releaseChannels?.length > 0, signers: manifest?.signer?.sha256,
  })).filter((v) => typeof v.name === 'string' && /\.apk$/i.test(v.name) && SHA256.test(v.sha256) && v.size > 0 && Number.isSafeInteger(v.versionCode));
  const fits = all.filter((v) => (prerelease || !v.test) && (!v.abis?.length || v.abis.includes(abi)));
  if (!fits.length) fail('The source has no version of this app for this processor');
  const own = fits.filter((v) => !key || !v.signers || v.signers.includes(key));
  if (!own.length) fail('The source signs this app with another key than the versions that are already here, so tablets would refuse it');
  return own.sort((a, b) => b.versionCode - a.versionCode)[0];
}

/** Whether a tag such as v0.9.10 is a version that is not newer than `version`. */
export function upTo(tag, version) {
  const parts = (v) => /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number);
  const a = parts(tag), b = parts(version.replace(/-.*$/, ''));
  if (!a || !b) return false;
  const i = a.findIndex((n, k) => n !== b[k]);
  return i < 0 || a[i] < b[i];
}

/** The file of the newest release on GitHub that has one that fits: { url, size, sha256, seen, added }. A file can be replaced later, so the last date counts. */
export function asset(releases, { file, prerelease }) {
  if (!Array.isArray(releases)) unclear();
  for (const r of releases) {
    if (r.draft || (r.prerelease && !prerelease)) continue;
    const fits = (r.assets || []).filter((a) => a.state !== 'starter' && typeof a.name === 'string' && matches(file, a.name));
    if (fits.length > 1) fail('Several files fit in version {version}: {files}. Fill in a more precise name.', { version: r.tag_name, files: fits.slice(0, 8).map((a) => a.name).join(', ') });
    if (fits.length) {
      const [a] = fits;
      const sha256 = /^sha256:([0-9a-f]{64})$/.exec(a.digest || '')?.[1];
      return { url: a.browser_download_url, size: a.size, sha256, seen: `${a.id} ${a.updated_at}`, added: Math.max(Date.parse(r.published_at), Date.parse(a.updated_at)) };
    }
  }
  return fail('No release has a file with this name');
}

/**
 * Apps that the server fetches by itself from an F-Droid repository or the releases of a project on GitHub. The first version decides which app it is and who
 * signs it; anything else is refused after that. Our own MDM app is the kind `agent`, of which the project and the signature are fixed. `add(write, check)` stores an app the way an upload does.
 */
export class AppSources {
  constructor(store, { add, changed, version, outbound = null, disk = null, alerts }) {
    Object.assign(this, { store, add, changed, version, outbound, disk, alerts, official: OFFICIAL_CERT, busy: new Set(), stop: new AbortController() });
    this.fetch = outbound ? (...args) => outbound.fetch(...args) : (url, options) => fetch(url, { ...options, redirect: 'manual' });
  }

  get list() {
    return this.store.data.appSources;
  }

  view() {
    return this.list.map(({ seen, cert, ...s }) => ({ ...s, busy: this.busy.has(s.id) }));
  }

  get(id) {
    return this.list.find((s) => s.id === id) || (() => { throw new HttpError(404, 'Source not found'); })();
  }

  /** What somebody filled in, checked. */
  read(body) {
    const { kind, abi = ABIS[0] } = body || {};
    const own = (k) => String(body?.[k] ?? '').trim();
    const common = { kind, prerelease: !!body?.prerelease, hold: body?.hold !== false };
    if (kind === 'agent') {
      const cert = this.store.latest(AGENT_PACKAGE)?.cert;
      if (cert && cert !== this.official) throw new HttpError(409, 'The MDM app here is signed with your own key, so tablets would refuse the one from GitHub. Upload new versions yourself.');
      return { ...common, ...OFFICIAL, prerelease: false, package: AGENT_PACKAGE };
    }
    if (kind === 'github') {
      const repo = own('repo').replace(/^https:\/\/github\.com\//i, '').replace(/^([^/]+\/[^/]+)\/.*$/, '$1').replace(/\.git$/, '');
      if (!REPO.test(repo) || repo.split('/').some((x) => /^\.+$/.test(x))) bad('Fill in the project on GitHub as owner/name');
      const file = own('file') || '*.apk';
      if (file.length > 200 || /[/\\]/.test(file)) bad('The name of the file is not correct');
      return { ...common, repo, file };
    }
    if (kind !== 'fdroid') bad('Choose a kind of source');
    const url = own('url').replace(/[?#].*$/, '').replace(/\/+$/, '');
    if (url.length > 500 || !URL.canParse(url) || new URL(url).protocol !== 'https:' || new URL(url).username || new URL(url).password) bad('The address of the repository has to start with https://');
    const pkg = own('package');
    if (pkg.length > 255 || !PACKAGE.test(pkg)) bad('Fill in the package name of the app, such as org.example.app');
    if (pkg === AGENT_PACKAGE) bad('The MDM app cannot come from a source');
    if (!ABIS.includes(abi)) bad('Choose a processor');
    return { ...common, url: new URL(url).href.replace(/\/$/, ''), package: pkg, abi };
  }

  create(body) {
    if (this.list.length >= MAX_SOURCES) throw new HttpError(409, 'There can be at most {max} sources', { params: { max: MAX_SOURCES } });
    const s = { id: randomToken(6), ...this.read(body), addedAt: Date.now() };
    const same = (x) => x.kind === s.kind && x.url === s.url && x.repo === s.repo && x.file === s.file && (s.kind === 'github' || x.package === s.package);
    if (this.list.some(same)) throw new HttpError(409, 'This source is already there');
    this.list.push(s);
    this.save();
    return s;
  }

  remove(id) {
    const s = this.get(id);
    this.store.data.appSources = this.list.filter((x) => x !== s);
    this.save();
    return s;
  }

  hold(id, hold) {
    const s = this.get(id);
    s.hold = !!hold;
    this.save();
    return s;
  }

  save() {
    this.store.flush();
    this.changed();
  }

  tick(now = Date.now()) {
    // After an update of the server there can be a newer app that fits.
    const due = this.list.filter((s) => (s.kind === 'agent' && s.server !== this.version) || !(now - (s.checkedAt ?? 0) < Math.min(EVERY, (s.fails || 4) * AGAIN)));
    if (due.length && !this.busy.size) this.check(due).catch((e) => console.error('Checking the sources of apps failed', e));
  }

  /** One after another, and an index once for all apps in it. */
  async check(sources) {
    const todo = sources.filter((s) => !this.busy.has(s.id));
    for (const s of todo) this.busy.add(s.id);
    this.changed();
    const groups = new Map();
    for (const s of todo) {
      const key = s.kind === 'fdroid' ? s.url : s.id;
      groups.set(key, [...(groups.get(key) || []), s]);
    }
    for (const group of groups.values()) {
      let index;
      try {
        if (group[0].kind === 'fdroid') index = await this.index(group);
      } catch (e) {
        index = e;
      }
      for (const s of group) {
        try {
          if (index instanceof Error) throw index;
          await (s.kind === 'fdroid' ? this.fdroid(s, index) : this.github(s));
          delete s.error;
          delete s.fails;
        } catch (e) {
          this.failed(s, e);
        } finally {
          this.busy.delete(s.id);
          s.checkedAt = Date.now();
          if (s.kind === 'agent') s.server = this.version;
          if (!this.stop.signal.aborted && this.list.includes(s)) this.save();
        }
      }
    }
  }

  failed(s, e) {
    if (this.stop.signal.aborted || !this.list.includes(s)) return;
    const known = e instanceof HttpError;
    if (!known) console.warn(`Source ${s.repo || s.url}: ${e.cause?.code || e.code || e.message}`);
    s.error = known ? { msg: e.template, params: e.params }
      : { msg: 'Fetching failed: {reason}', params: { reason: e.name === 'TimeoutError' ? 'ETIMEDOUT' : e.code === PRIVATE ? e.message : e.cause?.code || e.code || e.message } };
    s.fails = (s.fails || 0) + 1;
    if (s.fails === ALERT_AFTER) this.alerts.event('fetching {app} from its source keeps failing: {$reason}', { app: s.package || s.repo, ...s.error.params, $reason: s.error.msg }, undefined, { event: 'source' });
  }

  // ---------- fetching ----------

  /** An answer with a body, after following redirects, which only go to https as well. */
  async open(url, timeout, headers = {}) {
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(timeout)]);
    for (let n = 0; n <= REDIRECTS; n++) {
      if (!URL.canParse(url) || new URL(url).protocol !== 'https:') fail('The source sends us to an address without https');
      const res = await this.fetch(url, { signal, headers: { 'user-agent': 'apk-fetcher', ...headers } });
      if (res.status === 200 && res.body) return res;
      await res.body?.cancel();
      const next = res.status >= 300 && res.status < 400 && res.headers.get('location');
      if (!next) {
        if (res.status === 404) fail('The source does not exist, or is not public');
        if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) fail('The source was asked too often. Tablora tries again later.');
        fail('The source answers with an error: {status}', { status: res.status });
      }
      url = new URL(next, url).href;
    }
    return fail('The source keeps sending us to another address');
  }

  async json(url, headers) {
    const parts = [];
    let size = 0;
    for await (const chunk of (await this.open(url, SHORT, headers)).body) {
      if ((size += chunk.length) > MAX_JSON) unclear();
      parts.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(parts).toString('utf8'));
    } catch {
      return unclear();
    }
  }

  /** Passes on exactly what was promised; anything else is an error. */
  async* exact(body, { size, sha256 }, room) {
    const hash = crypto.createHash('sha256');
    let n = 0;
    for await (const chunk of body) {
      if ((n += chunk.length) > size) break;
      room?.(chunk.length);
      hash.update(chunk);
      yield chunk;
    }
    const sum = hash.digest('hex');
    if (n !== size || (sha256 && sum !== sha256)) fail('The file is not what the source says it is');
    return sum;
  }

  /** What the index of a repository says about the apps of these sources, or null if it did not change since all of them saw it. */
  async index(group) {
    const [{ url }] = group;
    const { index } = await this.json(`${url}/entry.json`);
    if (!SHA256.test(index?.sha256) || !(index.size > 0) || typeof index.name !== 'string') unclear();
    if (index.size > MAX_INDEX) fail('The list of apps of this repository is too large');
    const seen = index.sha256;
    if (group.every((s) => s.seen === seen)) return null;
    const { body } = await this.open(this.within(url, index.name), LONG);
    return { seen, apps: await pick(this.exact(body, index), group.map((s) => s.package)) };
  }

  /** The address of a file in a repository, and nowhere else. */
  within(url, name) {
    const full = new URL(`${url}/${name.replace(/^\/+/, '')}`).href;
    return full.startsWith(`${url}/`) ? full : unclear();
  }

  async fdroid(s, index) {
    if (!index) return;
    const app = index.apps.get(s.package);
    if (!app) fail('This repository does not have this app');
    const v = newest(app, s, this.cert(s.package, s));
    if (v.versionCode > this.have(s.package, s)) await this.download(s, { ...v, url: this.within(s.url, v.name) });
    s.seen = index.seen;
  }

  async github(s) {
    let releases = await this.json(`${GITHUB}${s.repo}/releases?per_page=30`, { accept: 'application/vnd.github+json' });
    if (s.kind === 'agent' && Array.isArray(releases)) {
      // An app that is newer than the server can expect things that the server does not know yet.
      releases = releases.filter((r) => upTo(String(r.tag_name), this.version) && r.assets?.some((x) => matches(s.file, String(x.name))));
      if (!releases.length) fail('GitHub has no MDM app for this version of Tablora yet');
    }
    const a = asset(releases, s);
    if (a.seen === s.seen) return;
    if (!(a.size > 0)) unclear();
    await this.download(s, a);
    s.seen = a.seen;
  }

  /** The newest version that we have or had, so what an administrator deletes does not come back. */
  have(pkg, s) {
    return Math.max(s.versionCode || 0, this.store.latest(pkg)?.versionCode || 0);
  }

  cert(pkg, s) {
    return this.store.latest(pkg)?.cert || s.cert;
  }

  async download(s, what) {
    let old = false;
    // Without any version of the MDM app no tablet can be added, so the first one is never held back.
    const first = s.kind === 'agent' && !this.store.latest(AGENT_PACKAGE);
    const r = await this.add(async (file) => {
      this.disk?.meter()(what.size);
      const { body } = await this.open(what.url, LONG);
      let sha256;
      const room = this.disk?.meter();
      const self = this;
      await pipeline(Readable.from((async function* () { sha256 = yield* self.exact(body, what, room); })()), await writer(file));
      // For the cooldown. Without a correct date in the past the moment of fetching counts.
      return { size: what.size, sha256, publishedAt: what.added > 0 && what.added < Date.now() ? what.added : Date.now() };
    }, (r) => {
      if (!this.list.includes(s)) throw new HttpError(404, 'Source not found');
      if (s.kind === 'agent') {
        if (r.package === AGENT_PACKAGE && r.cert !== this.official) fail('The app on GitHub is not signed with the key of Tablora');
      } else if (r.package === AGENT_PACKAGE) fail('The MDM app cannot come from a source');
      if (s.package && r.package !== s.package) fail('The source gives another app: {package}', { package: r.package });
      const cert = this.cert(r.package, s);
      if (cert && r.cert !== cert) fail('The source signs this app with another key than the versions that are already here, so tablets would refuse it');
      old = r.versionCode <= this.have(r.package, s);
      Object.assign(s, { package: r.package, cert: r.cert });
      return !old;
    }, s.hold && !first);
    if (old) return;
    Object.assign(s, { versionCode: r.versionCode, versionName: r.versionName, fetchedAt: Date.now() });
    if (r.held) this.alerts.event('a new version of {package} was fetched and is held back: {version}', { package: r.package, version: r.versionName }, undefined, { event: 'source' });
    else if (this.store.cooling(r)) this.alerts.event('a new version of {package} was fetched and is in the cooldown: {version}', { package: r.package, version: r.versionName }, undefined, { event: 'source' });
    else this.alerts.event('a new version of {package} was fetched: {version}', { package: r.package, version: r.versionName }, undefined, { event: 'source' });
  }

  close() {
    this.stop.abort();
  }
}
