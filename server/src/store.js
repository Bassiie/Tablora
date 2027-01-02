import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { certChecksum } from './apk.js';
import { Database } from './database.js';
import { DEFAULTS } from './schema.js';
import { cleanInfo, cleanState } from './tabletData.js';

/** The file from before the database stays for a while, for somebody who has to go back to the older version. */
const KEEP_OLD = 30 * 86400_000;

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = (n = 24) => crypto.randomBytes(n).toString('base64url');

export function safeEqual(a, b) {
  const x = Buffer.from(sha256(String(a)));
  const y = Buffer.from(sha256(String(b)));
  return crypto.timingSafeEqual(x, y);
}

/**
 * The configuration of everything. `data` is the working copy in memory; what changes in it is written to the database a moment later,
 * or right away with `flush`.
 */
export class Store {
  constructor(dir, vault = null) {
    this.dir = dir;
    this.apkDir = path.join(dir, 'apks');
    this.fileDir = path.join(dir, 'files');
    this.updateDir = path.join(dir, 'updates');
    fs.mkdirSync(this.apkDir, { recursive: true });
    fs.mkdirSync(this.fileDir, { recursive: true });
    fs.mkdirSync(this.updateDir, { recursive: true });
    this.database = new Database(dir, vault);
    this.lines = []; // of the log, not written yet
    this.oldFile = path.join(dir, 'db.json.old');
    this.dropOld();
    try {
      this.open();
    } catch (e) {
      this.database.close(); // for example without the right key
      throw e;
    }
  }

  open() {
    const known = this.database.load();
    const old = path.join(this.dir, 'db.json');
    if (known || !fs.existsSync(old)) {
      const { exposed } = this.database;
      this.use(known);
      if (!exposed) return;
      this.database.compact();
      console.log('The configuration in the database is now encrypted with the key from SECRET_KEY_FILE');
      return;
    }
    // Until 0.9.0 everything was in a JSON file. It stays, under another name, in case somebody has to go back.
    this.replace(JSON.parse(fs.readFileSync(old, 'utf8')));
    fs.renameSync(old, this.oldFile);
  }

  /** The old file holds the same secrets as the database, so it does not stay forever. Copying or restoring a folder changes the date, so this only gets later. */
  dropOld() {
    try {
      if (Date.now() - fs.statSync(this.oldFile).ctimeMs < KEEP_OLD) return;
      fs.rmSync(this.oldFile);
      console.log('Removed db.json.old: the database has taken over its contents');
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn(`Removing db.json.old failed: ${e.message}`);
    }
  }

  /** Takes over all data, the log included, from an older version or a backup. */
  replace({ audit = [], ...data }) {
    this.lines = Array.isArray(audit) ? audit.filter((x) => Number.isFinite(x?.at)) : [];
    this.use(data, true);
  }

  use(data, fresh = false) {
    this.data = {
      devices: {},
      releases: [],
      files: [],
      updates: [],
      appSources: [],
      rollouts: [],
      groups: [],
      workflows: [],
      areas: [],
      areaState: {},
      scripts: [],
      metrics: [],
      users: [],
      roles: [],
      accounts: [],
      tokens: [],
      profiles: [{ id: 'default', name: 'Default', config: {} }],
      enrollments: [],
      ...data,
    };
    this.migrate();
    this.flush(fresh);
  }

  migrate() {
    const d = this.data;
    // From 0.1: settings per tablet become deviations from the profile.
    if (d.settings?.autoUpdate) d.profiles[0].config.autoUpdate = true;
    delete d.settings;
    delete d.enrollToken;
    // Before 0.6 a tablet had one profile.
    const ids = (x) => {
      x.profileIds ??= [x.profileId ?? 'default'];
      delete x.profileId;
    };
    d.enrollments.forEach(ids);
    for (const dev of Object.values(d.devices)) {
      ids(dev);
      dev.groups ??= [];
      // Until 0.9.1 this was stored as the tablet sent it.
      dev.info = cleanInfo(dev.info);
      dev.state = cleanState(dev.state);
      if (!dev.config) continue;
      dev.overrides = Object.fromEntries(Object.entries(dev.config).filter(([k, v]) => !isDeepStrictEqual(v, DEFAULTS[k])));
      delete dev.config;
    }
    // Before 0.5 tablets spoke Dutch by default; keep that for existing installations.
    if (!d.version && d.users.length) for (const p of d.profiles) p.config.speechLanguage ??= 'nl-NL';
    // Before 0.9 a waiting factory reset expired like any other command.
    for (const dev of Object.values(d.devices)) {
      dev.queue = dev.queue?.filter((q) => q.action !== 'wipe' || q.expiresAt === null || q.expiresAt > Date.now());
      for (const q of dev.queue || []) if (q.action === 'wipe') q.expiresAt = null;
    }
    // Before 0.9.2 backups were not encrypted unless a passphrase was set. That stays as it is until an administrator chooses.
    if (d.version && d.version < 8 && d.users.length && !d.system?.backup?.passphrase) d.system = { ...d.system, backup: { ...d.system?.backup, plain: true } };
    d.version = 8;
    for (const r of d.releases) if (r.cert === undefined) r.cert = certChecksum(this.apkPath(r));
  }

  /** `action` is an English template for the dictionaries; `target` is shown as is. */
  audit(user, action, target = '', params) {
    this.lines.push({ at: Date.now(), user, action, target, ...(params && { params }) });
    this.save();
    this.onAudit?.();
  }

  /** Lines of the log, the newest first; see Database. */
  log(query) {
    if (this.lines.length) this.flush();
    return this.database.log(query);
  }

  logChoices() {
    if (this.lines.length) this.flush();
    return this.database.logChoices();
  }

  /** Removes lines of the log from before this time. */
  trim(before) {
    this.database.prepare('DELETE FROM audit WHERE at < ?').run(before);
  }

  save(wait = 200) {
    if (this.timer || this.closed) return;
    this.timer = setTimeout(() => {
      try {
        this.flush();
      } catch (e) {
        console.error('Saving failed, trying again', e); // a full disk, for example
        this.save(10_000);
      }
    }, wait);
  }

  flush(fresh = false) {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.closed) return;
    this.database.save(this.data, this.lines, fresh);
    this.lines = [];
  }

  close() {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    this.database.close();
  }

  apkPath(release) {
    return path.join(this.apkDir, `${release.id}.apk`);
  }

  filePath(file) {
    return path.join(this.fileDir, file.id);
  }

  updatePath(update) {
    return path.join(this.updateDir, update.id);
  }

  /** Until when a version from a source is too new to be installed by itself, or null. What somebody uploads has no `publishedAt` and never waits. Calculated, so a change of the setting also counts for what is already here. */
  cooling(r, now = Date.now()) {
    const days = this.data.system?.cooldown?.days;
    if (!days || r.released || !r.publishedAt) return null;
    const until = r.publishedAt + days * 86400_000;
    return until > now ? until : null;
  }

  /** Newest release of an app. `free` skips versions that are held back for a staged rollout or still in the cooldown. */
  latest(pkg, free = false) {
    return this.data.releases
      .filter((r) => r.package === pkg && !(free && (r.held || this.cooling(r))))
      .sort((a, b) => b.versionCode - a.versionCode)[0];
  }
}
