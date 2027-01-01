import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomToken } from './store.js';
import { DB_FILE, intact, ordinary, readBackup } from './database.js';
import { keepWipes } from './queue.js';
import { keepScheduled } from './rollouts.js';
import { keepWorkflows } from './workflows.js';
import { keepAreas } from './areas.js';
import { keepAccounts } from './accounts.js';
import { keepTokens } from './tokens.js';
import { keepClosed } from './auth.js';
import { keepAccess } from './central.js';
import { dropInvites } from './invitations.js';
import { Settings } from './settings.js';
import { HttpError } from './errors.js';

const scrypt = promisify(crypto.scrypt);
/** Cost of guessing a passphrase, by the number in the header. Until 0.9.1 there was none, which is what 1 stands for. */
const COST = { 1: {}, 2: { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 } };
const MAGIC = 'TABLORA-BACKUP 1';
/** Backups from before the new name of the product stay usable. */
const HEADER = /^(?:TABLORA|HOMEMDM)-BACKUP 1 (.+)$/;
const TAG = 16;
/** Until 0.9.0 the configuration was in db.json and the measurements were in metrics.db. */
const ENTRY = /^(tablora\.db|db\.json|metrics\.db|tls\/(ca|server|custom)\.(key|crt)|apks\/[\w-]{1,40}\.apk|files\/[\w-]{1,40})$/;
const FILE = /^(?:tablora|homemdm)-[\w-]+\.backup$/;
const NO_WRITE = 'The server cannot write to the backup folder. In Docker: give the folder on the host to user 1000 (chown 1000 backups)';
const NO_PASSPHRASE = 'Choose a passphrase for the backups first';
/** What another organization can restore, because everybody waits while the database is checked and the configuration is in memory. */
const MAX_DB = 1024 ** 3;
const MAX_CONFIG = 64 * 1024 ** 2;
const BAD = 'This is not a valid backup, or the file is damaged';

/**
 * A backup is a header line (JSON) followed by gzip with, for every file, a line {name,size} and its content.
 * With a passphrase everything after the header is encrypted with AES-256-GCM.
 */
export class Backups {
  /**
   * Only holds one organization: the others are not in the backup of the main one, and restoring does not touch them. `organization` is null for the main
   * one. `others` has the checks against the other organizations, and `disk` the room that there is; see Organizations.
   */
  constructor(store, settings, tls, dir, { organization = null, others = null, disk = null } = {}) {
    Object.assign(this, { store, database: store.database, settings, tls, dir, organization, others, disk, busy: false });
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (e) {
      if (!organization) throw e;
      console.warn(NO_WRITE);
    }
    for (const f of this.files()) if (/^(?:tablora|homemdm)-.*\.backup\.part$/.test(f)) fs.rmSync(path.join(dir, f));
    for (const f of fs.readdirSync(store.dir)) if (/^upload-[\w-]+\.part$/.test(f)) fs.rmSync(path.join(store.dir, f));
    fs.rmSync(this.tmp, { recursive: true, force: true });
    fs.rmSync(this.copy, { force: true }); // left behind by an unexpected stop
    fs.access(dir, fs.constants.W_OK, (e) => e && console.warn(NO_WRITE));
  }

  get tmp() {
    return path.join(this.store.dir, 'restore');
  }

  get copy() {
    return path.join(this.store.dir, 'tablora-copy.db');
  }

  get status() {
    return this.store.data.backupStatus || {};
  }

  files() {
    try {
      return fs.readdirSync(this.dir);
    } catch (e) {
      if (!this.organization) throw e;
      return []; // the disk with the backups can be away for a while
    }
  }

  list() {
    return this.files().filter((f) => FILE.test(f)).map((name) => {
      const { size, mtimeMs } = fs.statSync(path.join(this.dir, name));
      return { name, size, at: mtimeMs };
    }).sort((a, b) => b.at - a.at);
  }

  path(name) {
    if (!FILE.test(name) || !fs.existsSync(path.join(this.dir, name))) throw new HttpError(404, 'Backup not found');
    return path.join(this.dir, name);
  }

  async exclusive(fn) {
    if (this.busy) throw new HttpError(409, 'A backup or restore is already running');
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }

  create(kind = 'manual') {
    const { passphrase, plain } = this.settings.all.backup;
    if (!passphrase && !plain) throw new HttpError(400, NO_PASSPHRASE);
    return this.exclusive(() => this.write(kind));
  }

  /** The state from before a restore is always kept, even if nobody chose a passphrase yet. */
  async write(kind) {
    const { passphrase, plain } = this.settings.all.backup;
    const at = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
    const name = `tablora-${stamp}-${kind}.backup`;
    const file = path.join(this.dir, name);
    const apks = this.store.data.releases.map((r) => [`apks/${r.id}.apk`, this.store.apkPath(r)]);
    const files = this.store.data.files.map((f) => [`files/${f.id}`, this.store.filePath(f)]);
    const certs = this.tls ? ['ca.key', 'ca.crt', 'server.key', 'server.crt', 'custom.key', 'custom.crt'].map((f) => [`tls/${f}`, this.tls.path(f)]).filter(([, p]) => fs.existsSync(p)) : [];
    const { copy } = this;
    // Nobody chose a readable backup, so with a key of our own this one can only be restored with that key.
    const sealed = !passphrase && !plain;
    const { tls } = this;
    async function* records() {
      for (const [n, p] of [[DB_FILE, copy], ...certs, ...apks, ...files]) {
        if (n.endsWith('.key') && !sealed) {
          const key = Buffer.from(tls.read(path.basename(p)));
          yield Buffer.from(`${JSON.stringify({ name: n, size: key.length })}\n`);
          yield key;
          continue;
        }
        yield Buffer.from(`${JSON.stringify({ name: n, size: fs.statSync(p).size })}\n`);
        yield* fs.createReadStream(p);
      }
      yield Buffer.from(`${JSON.stringify({ end: true })}\n`);
    }
    const head = { created: at.toISOString() };
    const steps = [zlib.createGzip({ level: 4 })];
    // The state from before a restore or a removal may take some more, because otherwise a full organization could not do either.
    const room = this.disk?.meter(kind.startsWith('before') ? 2 : 1);
    if (passphrase) {
      const salt = crypto.randomBytes(16);
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', await scrypt(passphrase, salt, 32, COST[2]), iv);
      Object.assign(head, { kdf: 2, salt: salt.toString('base64'), iv: iv.toString('base64') });
      steps.push(new Transform({
        transform: (b, _, cb) => cb(null, c.update(b)),
        flush(cb) {
          this.push(c.final());
          cb(null, c.getAuthTag());
        },
      }));
    }
    if (room) steps.push(new Transform({ transform(b, _, cb) { try { room(b.length); cb(null, b); } catch (e) { cb(e); } } }));
    const part = `${file}.part`;
    try {
      if (this.organization) fs.mkdirSync(this.dir, { recursive: true });
      this.store.flush();
      this.database.snapshot(copy, sealed);
      const out = fs.createWriteStream(part, { mode: 0o600 });
      out.write(`${MAGIC} ${JSON.stringify(head)}\n`);
      await pipeline(records, ...steps, out);
      fs.renameSync(part, file);
    } catch (e) {
      fs.rmSync(part, { force: true });
      if (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS') throw new HttpError(500, NO_WRITE, { shown: true });
      if (e.code === 'ENOSPC') throw new HttpError(507, 'The disk for backups is full');
      throw e;
    } finally {
      fs.rmSync(copy, { force: true });
    }
    return name;
  }

  /** Unpacks to a temporary folder and checks everything before anything is replaced. */
  async unpack(file, passphrase) {
    const room = this.disk?.meter(2) || (() => {});
    const fd = fs.openSync(file, 'r');
    const first = Buffer.alloc(1000);
    fs.readSync(fd, first, 0, 1000, 0);
    fs.closeSync(fd);
    const nl = first.indexOf(10);
    let head;
    try {
      const line = first.subarray(0, nl).toString();
      head = JSON.parse(HEADER.exec(line)[1]);
    } catch {
      throw new HttpError(400, BAD);
    }
    const { size } = fs.statSync(file);
    let source = file;
    let start = nl + 1;
    if (head.salt) {
      const cost = Object.hasOwn(COST, head.kdf ?? 1) && COST[head.kdf ?? 1];
      if (!cost) throw new HttpError(400, 'This backup was made by a newer version of Tablora');
      if (!passphrase) throw new HttpError(400, 'This backup is encrypted; enter its passphrase', { needPassphrase: true });
      const d = crypto.createDecipheriv('aes-256-gcm', await scrypt(passphrase, Buffer.from(head.salt, 'base64'), 32, cost), Buffer.from(head.iv, 'base64'), { authTagLength: TAG });
      const tag = Buffer.alloc(TAG);
      const f = fs.openSync(file, 'r');
      fs.readSync(f, tag, 0, TAG, size - TAG);
      fs.closeSync(f);
      d.setAuthTag(tag);
      source = path.join(this.tmp, 'content.gz');
      start = 0;
      try {
        // Decrypt completely first: only then is it certain that the content is genuine.
        await pipeline(fs.createReadStream(file, { start: nl + 1, end: size - TAG - 1 }), d, fs.createWriteStream(source, { mode: 0o600 }));
        room(0);
      } catch (e) {
        if (e.status === 507) throw e;
        throw new HttpError(400, 'Incorrect passphrase, or the backup is damaged');
      }
    }
    const names = new Set();
    let buf = Buffer.alloc(0), left = 0, out = null, end = false;
    const done = async () => {
      if (out) await new Promise((ok, no) => out.end((e) => (e ? no(e) : ok())));
      out = null;
    };
    try {
      await pipeline(fs.createReadStream(source, { start }), zlib.createGunzip(), async (src) => {
        for await (let chunk of src) {
          room(chunk.length);
          while (chunk.length) {
            if (left) {
              const part = chunk.subarray(0, left);
              if (!out.write(part)) await new Promise((r) => out.once('drain', r));
              left -= part.length;
              chunk = chunk.subarray(part.length);
              if (!left) await done();
              continue;
            }
            const i = chunk.indexOf(10);
            buf = Buffer.concat([buf, chunk.subarray(0, i < 0 ? chunk.length : i)]);
            if (buf.length > 1000 || end) throw new Error('header');
            if (i < 0) break;
            chunk = chunk.subarray(i + 1);
            const h = JSON.parse(buf.toString());
            buf = Buffer.alloc(0);
            if (h.end) { end = true; continue; }
            if (!ENTRY.test(h.name) || names.has(h.name) || !Number.isSafeInteger(h.size) || h.size < 1) throw new Error('name');
            names.add(h.name);
            const target = path.join(this.tmp, h.name);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            out = fs.createWriteStream(target, { mode: 0o600 });
            left = h.size;
          }
        }
      });
      if (!end || left) throw new Error('incomplete');
      const measured = [DB_FILE, 'metrics.db'].find((n) => names.has(n));
      if (measured && !(ordinary(path.join(this.tmp, measured), this.organization && MAX_DB) && intact(path.join(this.tmp, measured)))) throw new Error('database');
      if (this.organization && !names.has(DB_FILE) && fs.statSync(path.join(this.tmp, 'db.json')).size > MAX_CONFIG) throw new Error('size');
      const db = names.has(DB_FILE) ? readBackup(path.join(this.tmp, DB_FILE), this.database.vault, this.organization && MAX_CONFIG) : JSON.parse(fs.readFileSync(path.join(this.tmp, 'db.json'), 'utf8'));
      // An organization can do without users of its own; see Central.
      if (!db.devices || !Array.isArray(db.releases) || !Array.isArray(db.profiles) || !db.profiles.length || !(db.users?.some((u) => u.admin && u.password) || (this.organization && Array.isArray(db.users) && !db.users.length))) throw new Error('content');
      if (!db.releases.every((r) => names.has(`apks/${r.id}.apk`))) throw new Error('missing apk');
      if (!(db.files || []).every((f) => names.has(`files/${f.id}`))) throw new Error('missing file');
      return { db, names, measured };
    } catch (e) {
      out?.destroy();
      if (e.code === 'ENOSPC' || e.status === 507) throw e;
      throw new HttpError(400, BAD);
    }
  }

  /** Replaces all data. The current state is saved as a backup first, unless the server is `empty`. */
  restore(file, passphrase, { empty = false } = {}) {
    return this.exclusive(async () => {
      fs.rmSync(this.tmp, { recursive: true, force: true });
      fs.mkdirSync(this.tmp, { recursive: true });
      try {
        const { db, names, measured } = await this.unpack(file, passphrase);
        this.others?.check(db);
        keepClosed(db, this.store.data);
        const safety = empty ? null : await this.write('before-restore');
        this.others?.check(db); // something can have changed while that was written
        const strange = this.others?.keep(db) || [];
        if (this.organization) db.system = Settings.clean(db.system);
        // Otherwise an older list could lock out everybody who can change it.
        db.system = { ...db.system, adminNetworks: this.store.data.system?.adminNetworks || [] };
        const move = (n, to) => fs.renameSync(path.join(this.tmp, n), to);
        for (const n of names) if (n.startsWith('apks/')) move(n, path.join(this.store.apkDir, path.basename(n)));
        for (const n of names) if (n.startsWith('files/')) move(n, path.join(this.store.fileDir, path.basename(n)));
        if (this.tls && names.has('tls/ca.key') && names.has('tls/ca.crt')) {
          this.tls.setCustom(null);
          for (const n of names) if (n.startsWith('tls/')) move(n, this.tls.path(path.basename(n)));
        }
        const dropped = keepWipes(db, this.store.data);
        const unscheduled = keepScheduled(db, this.store.data);
        const off = keepWorkflows(db, this.store.data);
        keepAreas(db, this.store.data);
        keepAccounts(db, this.store.data);
        dropInvites(db);
        keepClosed(db, this.store.data); // something can have changed while the other backup was written
        if (!this.organization) keepAccess(db, this.store.data);
        const revoked = keepTokens(db, this.store.data);
        this.store.replace(db);
        // Backups from before 0.9 have no measurements; then the current ones stay.
        this.database.restore(measured ? path.join(this.tmp, measured) : null, Object.keys(this.store.data.devices));
        for (const name of strange) this.store.audit('Tablora', 'Organization was not restored: it has its own backups', name);
        for (const name of unscheduled) this.store.audit('Tablora', 'Scheduled rollout was not restored from the backup', name);
        for (const name of off) this.store.audit('Tablora', 'Workflow was switched off after restoring the backup', name);
        for (const name of revoked) this.store.audit('Tablora', 'API token was not restored from the backup', name);
        for (const name of dropped) this.store.audit('Tablora', 'Waiting factory reset was not restored from the backup', name);
        const keep = new Set(db.releases.map((r) => `${r.id}.apk`));
        for (const f of fs.readdirSync(this.store.apkDir)) if (!keep.has(f)) fs.rmSync(path.join(this.store.apkDir, f));
        const keepFiles = new Set(this.store.data.files.map((f) => f.id));
        for (const f of fs.readdirSync(this.store.fileDir)) if (!keepFiles.has(f)) fs.rmSync(path.join(this.store.fileDir, f));
        return safety;
      } finally {
        fs.rmSync(this.tmp, { recursive: true, force: true });
      }
    });
  }

  /** Temporary file for an uploaded backup. */
  uploadPath(dir = this.dir) {
    return path.join(dir, `upload-${randomToken(9)}.part`);
  }

  /** Daily backup; a missed one (server was off) is made up for. */
  async tick(now = new Date()) {
    const { enabled, time, keep } = this.settings.all.backup;
    if (!enabled || this.busy) return null;
    const [h, m] = time.split(':').map(Number);
    const due = new Date(now);
    due.setHours(h, m, 0, 0);
    if (due > now) due.setDate(due.getDate() - 1);
    const last = Math.max(this.status.okAt || 0, this.status.failedAt || 0);
    if (last >= due.getTime()) return null;
    try {
      const name = await this.create('auto');
      this.store.data.backupStatus = { okAt: Date.now() };
      this.list().filter((b) => b.name.endsWith('-auto.backup')).slice(keep).forEach((b) => fs.rmSync(path.join(this.dir, b.name)));
      return { name };
    } catch (e) {
      this.store.data.backupStatus = { ...this.status, failedAt: Date.now(), error: e.message };
      return { error: e.message };
    } finally {
      this.store.save();
    }
  }
}
