import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, constants } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { DB_FILE } from './database.js';
import { HttpError } from './errors.js';
import { randomToken, sha256 } from './store.js';

/** Changes that the standby server did not fetch yet. With more than this a new copy is faster. */
const MAX_WAITING = 64 * 1024 ** 2;
/** For so long the active server waits for a change before it answers that there is none. */
const WAIT = 2000;
const STEP = 100;
const FORGET = 60_000;
const TLS_FILES = ['ca.key', 'ca.crt', 'server.key', 'server.crt', 'custom.key', 'custom.crt'];
const UNIT = /^([0-9a-f]{12})?$/;
const ID = /^[\w-]{1,40}$/;
const KINDS = { apks: '.apk', files: '', updates: '' };
const COLLECTION = { apks: 'releases', files: 'files', updates: 'updates' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The main organization is '' and has the data folder itself; see Organizations. */
export const unitDir = (dataDir, unit) => (unit ? path.join(dataDir, 'orgs', unit) : dataDir);

/**
 * What the active server sends. Per database: first a copy, and from then on every change, recorded by SQLite itself (a changeset). So nothing in the
 * rest of the server has to know about this. The rows go as they are in the database, encrypted or not.
 */
export class Feed {
  constructor(app, dataDir) {
    Object.assign(this, { app, dataDir, streams: new Map(), closed: false, usedAt: 0 });
    for (const f of fs.readdirSync(dataDir)) if (f.startsWith(path.basename(this.copyFile))) fs.rmSync(path.join(dataDir, f), { force: true });
    this.timer = setInterval(() => { if (Date.now() - this.usedAt > FORGET) this.forget(); }, FORGET / 4);
  }

  get copyFile() {
    return path.join(this.dataDir, 'tablora-standby.db');
  }

  /** The organizations, with the store of those that are running. */
  units() {
    const { app } = this;
    return new Map([['', app.store], ...app.organizations.list.map((r) => [r.id, app.organizations.running.get(r.id)?.store || null])]);
  }

  /** Nobody follows any more, so there is no need to keep what changes. */
  forget() {
    if (this.closed) return;
    for (const unit of [...this.streams.keys()]) this.end(unit);
  }

  end(unit) {
    const s = this.streams.get(unit);
    this.streams.delete(unit);
    if (s?.database.db.isOpen) s.session.close();
  }

  begin(unit, { database }) {
    const s = { database, session: database.db.createSession(), run: randomToken(6), n: 0, size: 0, batches: [] };
    this.streams.set(unit, s);
    // The last changes are made while closing.
    database.onClose = () => { if (this.streams.get(unit) === s) this.collect(unit, s, true); };
    return s;
  }

  collect(unit, s, last = false) {
    const data = s.session.changeset();
    if (!data.length) return;
    s.batches.push({ n: ++s.n, data });
    s.size += data.length;
    if (s.size > MAX_WAITING) return this.end(unit);
    if (last) return;
    s.session.close();
    s.session = s.database.db.createSession();
  }

  /** The server has stopped, and only this is left to hand over what the other one does not have yet. */
  finish(close) {
    this.meta = this.describe();
    close();
    this.closed = true;
    clearInterval(this.timer);
  }

  /** What there has to be next to the databases. */
  describe() {
    if (this.closed) return this.meta;
    const units = {};
    for (const [unit, store] of this.units()) {
      const dir = unitDir(this.dataDir, unit);
      const list = (kind, items) => items.map((x) => [x.id, stat(path.join(dir, kind, x.id + KINDS[kind]))?.size]).filter(([, size]) => size !== undefined);
      const found = (kind) => (fs.existsSync(path.join(dir, kind)) ? fs.readdirSync(path.join(dir, kind)) : []).map((f) => ({ id: path.basename(f, KINDS[kind] || undefined) })).filter((x) => ID.test(x.id));
      units[unit] = Object.fromEntries(Object.keys(KINDS).map((kind) => [kind, list(kind, store ? store.data[COLLECTION[kind]] : found(kind))]));
    }
    const tls = Object.fromEntries(TLS_FILES.map((f) => [f, path.join(this.dataDir, 'tls', f)]).filter(([, p]) => fs.existsSync(p)).map(([f, p]) => [f, fs.readFileSync(p, 'utf8')]));
    return { units, tls };
  }

  /** The state of a database that is not open: it only changes as a whole. */
  still(unit) {
    const s = stat(path.join(unitDir(this.dataDir, unit), DB_FILE));
    return s ? `file:${s.mtimeMs}:${s.size}` : null;
  }

  /** What is new since `at`: the position per organization, and the tag of the rest. */
  changes({ at = {}, tag }, look) {
    const units = {};
    let news = false;
    const running = this.closed ? new Map(Object.keys(this.meta.units).map((u) => [u, null])) : this.units();
    for (const [unit, store] of running) {
      let s = this.streams.get(unit);
      if (s && !this.closed) {
        if (s.database !== store?.database) this.end(unit); // was closed or opened again
        else this.collect(unit, s);
        s = this.streams.get(unit);
      }
      const [run, n] = String(at[unit] ?? '').split(':');
      if (s && run === s.run && Number(n) <= s.n) {
        s.batches = s.batches.filter((b) => b.n > Number(n));
        s.size = s.batches.reduce((t, b) => t + b.data.length, 0);
        units[unit] = { at: `${s.run}:${s.n}`, changes: s.batches.map((b) => Buffer.from(b.data).toString('base64')) };
        news ||= s.batches.length > 0;
      } else if (!store && at[unit] && at[unit] === this.still(unit)) units[unit] = { at: at[unit], changes: [] };
      else if (store || this.still(unit)) {
        units[unit] = { copy: true };
        news = true;
      }
    }
    if (look) {
      const meta = this.describe();
      const now = sha256(JSON.stringify(meta));
      if (now !== tag) return { units, tag: now, meta, news: true };
    }
    return { units, news };
  }

  /** Answers as soon as there is something. */
  async pull(body) {
    this.usedAt = Date.now();
    for (let i = 0; ; i++) {
      const { news, ...r } = this.changes(body, this.closed || i % 10 === 0);
      if (news || this.closed || i * STEP >= WAIT) return { ...r, last: this.closed };
      await sleep(STEP);
    }
  }

  /** A copy of a whole database, and the position from which its changes follow. */
  copy(unit) {
    this.usedAt = Date.now();
    const store = this.closed ? null : this.units().get(unit);
    const file = `${this.copyFile}.${randomToken(6)}`;
    if (!store) {
      if (!UNIT.test(unit) || !this.still(unit)) throw new HttpError(404, 'Not found');
      const at = this.still(unit);
      fs.copyFileSync(path.join(unitDir(this.dataDir, unit), DB_FILE), file);
      return { file, at };
    }
    this.end(unit);
    // Nothing else can run between these two, so the copy and the changes fit together exactly.
    const s = this.begin(unit, store);
    try {
      store.database.snapshot(file, true);
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw e;
    }
    return { file, at: `${s.run}:0` };
  }

  /** The path of an uploaded file, only if it is one of those in `describe`. */
  file({ unit, kind, id }) {
    if (!UNIT.test(unit) || !Object.hasOwn(KINDS, kind) || !ID.test(id)) throw new HttpError(404, 'Not found');
    const file = path.join(unitDir(this.dataDir, unit), kind, id + KINDS[kind]);
    if (!fs.existsSync(file)) throw new HttpError(404, 'Not found');
    return file;
  }
}

function stat(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function recover(file) {
  let db;
  try {
    db = new DatabaseSync(file);
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
  } catch { /* it is about to be replaced */ } finally {
    db?.close();
  }
  fs.rmSync(`${file}-journal`, { force: true });
}

/** Puts a file in place in one step, after it is really on the disk. */
function place(tmp, file) {
  const fd = fs.openSync(tmp, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** The standby server: keeps the data folder equal to that of the active one. */
export class Replica {
  /** `open(path, body)` asks the active server; see Link. */
  constructor(dataDir, open) {
    Object.assign(this, { dataDir, open, at: {}, dbs: new Map(), tag: null, meta: null, missing: 0, fetching: null, fileError: '' });
    fs.mkdirSync(dataDir, { recursive: true });
  }

  /** Whether every database is there, and every file. */
  get complete() {
    return this.hasData && !this.missing && !this.fetching;
  }

  get hasData() {
    return !!this.meta && Object.keys(this.meta.units).every((u) => this.at[u]);
  }

  /** Works through one answer to `pull`. */
  async apply({ units, meta, tag }) {
    for (const [unit, x] of Object.entries(units)) {
      if (!UNIT.test(unit)) continue;
      if (x.copy || !this.change(unit, x)) await this.copy(unit);
    }
    for (const unit of Object.keys(this.at)) if (!Object.hasOwn(units, unit)) this.drop(unit);
    if (!meta) return;
    this.meta = meta;
    this.tls(meta.tls);
    this.tag = tag;
    this.clean();
    this.fetching ||= this.fetch().finally(() => { this.fetching = null; });
  }

  /** Everything of an answer or nothing, also after a crash. Returns false if it does not fit; then only a new copy helps. */
  change(unit, { at, changes }) {
    const db = this.dbs.get(unit);
    if (!db) return changes.length === 0 && this.at[unit] === at;
    if (changes.length) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const c of changes) {
          if (!db.applyChangeset(Buffer.from(c, 'base64'), { onConflict: () => constants.SQLITE_CHANGESET_ABORT })) throw new Error('conflict');
        }
        db.exec('COMMIT');
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        console.warn(`Changes from the active server do not fit (${e.message}); fetching a new copy`);
        delete this.at[unit];
        return false;
      }
    }
    this.at[unit] = at;
    return true;
  }

  async copy(unit) {
    const dir = unitDir(this.dataDir, unit);
    const file = path.join(dir, DB_FILE);
    fs.mkdirSync(dir, { recursive: true });
    const res = await this.open('/ha/copy', { unit });
    const at = String(res.headers['x-at']);
    await this.save(res, file, () => {
      this.shut(unit);
      // What was interrupted here has to be finished first; otherwise SQLite would do that to the new file.
      if (fs.existsSync(`${file}-journal`)) recover(file);
    });
    this.at[unit] = at;
    if (at.startsWith('file:')) return; // is not in use there, and may even be damaged
    const db = new DatabaseSync(file);
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON');
    this.dbs.set(unit, db);
  }

  async save(res, file, before = () => {}) {
    const tmp = `${file}.part`;
    try {
      await pipeline(res, fs.createWriteStream(tmp, { mode: 0o600 }));
      if (fs.statSync(tmp).size !== Number(res.headers['content-length'])) throw new Error('interrupted');
      before();
      place(tmp, file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  shut(unit) {
    this.dbs.get(unit)?.close();
    this.dbs.delete(unit);
    delete this.at[unit];
  }

  /** An organization that was removed. */
  drop(unit) {
    this.shut(unit);
    if (unit) fs.rmSync(unitDir(this.dataDir, unit), { recursive: true, force: true, maxRetries: 5 });
  }

  tls(files) {
    const dir = path.join(this.dataDir, 'tls');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of TLS_FILES) {
      const file = path.join(dir, f);
      if (!Object.hasOwn(files, f)) fs.rmSync(file, { force: true });
      else if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== files[f]) {
        fs.writeFileSync(`${file}.tmp`, files[f], { mode: 0o600 });
        place(`${file}.tmp`, file);
      }
    }
  }

  /** What there should be: [organization, kind, id, size, path]. */
  wanted() {
    return Object.entries(this.meta.units).filter(([u]) => UNIT.test(u)).flatMap(([unit, x]) => Object.keys(KINDS).flatMap((kind) => (x[kind] || []).filter(([id]) => ID.test(id))
      .map(([id, size]) => [unit, kind, id, size, path.join(unitDir(this.dataDir, unit), kind, id + KINDS[kind])])));
  }

  absent() {
    return this.wanted().filter(([, , , size, file]) => stat(file)?.size !== size);
  }

  clean() {
    const keep = new Set(this.wanted().map((x) => x[4]));
    for (const unit of Object.keys(this.meta.units).filter((u) => UNIT.test(u))) {
      for (const kind of Object.keys(KINDS)) {
        const dir = path.join(unitDir(this.dataDir, unit), kind);
        fs.mkdirSync(dir, { recursive: true });
        for (const f of fs.readdirSync(dir)) if (!keep.has(path.join(dir, f)) && !keep.has(path.join(dir, f.replace(/\.part$/, '')))) fs.rmSync(path.join(dir, f), { force: true });
      }
    }
    this.missing = this.absent().length;
  }

  /** Files come after the databases, so a large app does not hold up what is more important. */
  async fetch() {
    for (;;) {
      const list = this.stopped ? [] : this.absent();
      this.missing = list.length;
      if (!list.length) return;
      const [unit, kind, id, , file] = list[0];
      try {
        await this.save(await this.open('/ha/file', { unit, kind, id }), file);
        this.fileError = '';
      } catch (e) {
        if (this.stopped) return;
        this.fileError = e.message;
        await sleep(e.status === 404 ? 300 : 2000); // it can just have been deleted there
      }
    }
  }

  async close() {
    this.stopped = true;
    for (const db of this.dbs.values()) db.close();
    this.dbs.clear();
    this.at = {};
  }
}

/**
 * Before the data of another server takes its place: moves the own data to `ha-old`, so it is never lost without somebody knowing. The result can be used
 * as a data folder. Uploaded files are linked, which takes no room.
 */
export function preserve(dataDir, name, keep = 5) {
  const root = path.join(dataDir, 'ha-old');
  const orgs = path.join(dataDir, 'orgs');
  const units = ['', ...(fs.existsSync(orgs) ? fs.readdirSync(orgs).filter((x) => x && UNIT.test(x)) : [])].filter((u) => fs.existsSync(path.join(unitDir(dataDir, u), DB_FILE)));
  if (!units.length) return null;
  const to = path.join(root, name);
  for (const unit of units) {
    const [from, dest] = [unitDir(dataDir, unit), unitDir(to, unit)];
    fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
    for (const kind of Object.keys(KINDS)) copyDir(path.join(from, kind), path.join(dest, kind));
    for (const f of [`${DB_FILE}-journal`, DB_FILE]) if (fs.existsSync(path.join(from, f))) fs.renameSync(path.join(from, f), path.join(dest, f));
  }
  copyDir(path.join(dataDir, 'tls'), path.join(to, 'tls'), true);
  for (const old of fs.readdirSync(root).sort().slice(0, -keep)) fs.rmSync(path.join(root, old), { recursive: true, force: true });
  return to;
}

function copyDir(from, to, real = false) {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(from)) {
    const [a, b] = [path.join(from, f), path.join(to, f)];
    if (fs.existsSync(b)) continue;
    try {
      if (real) throw new Error('copy');
      fs.linkSync(a, b);
    } catch {
      fs.copyFileSync(a, b); // not every disk can link
    }
  }
}

/** Whether both servers have the same key, without sending it. */
export const keyProof = (vault, nonce) => (vault ? crypto.createHmac('sha256', vault.derive('standby').key).update(nonce).digest('base64url') : 'none');
