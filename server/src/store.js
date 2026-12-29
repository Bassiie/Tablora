import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { certChecksum } from './apk.js';
import { DEFAULTS } from './schema.js';

export const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
export const randomToken = (n = 24) => crypto.randomBytes(n).toString('base64url');

export function safeEqual(a, b) {
  const x = Buffer.from(sha256(String(a)));
  const y = Buffer.from(sha256(String(b)));
  return crypto.timingSafeEqual(x, y);
}

/** Small JSON file as a database: more than enough for dozens of tablets. */
export class Store {
  constructor(dir) {
    this.dir = dir;
    this.apkDir = path.join(dir, 'apks');
    this.fileDir = path.join(dir, 'files');
    this.file = path.join(dir, 'db.json');
    fs.mkdirSync(this.apkDir, { recursive: true });
    fs.mkdirSync(this.fileDir, { recursive: true });
    this.replace(fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {});
  }

  replace(data) {
    this.data = {
      devices: {},
      releases: [],
      files: [],
      rollouts: [],
      groups: [],
      workflows: [],
      areas: [],
      areaState: {},
      scripts: [],
      users: [],
      roles: [],
      profiles: [{ id: 'default', name: 'Default', config: {} }],
      enrollments: [],
      audit: [],
      ...data,
    };
    this.migrate();
    this.flush();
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
    d.version = 6;
    for (const r of d.releases) if (r.cert === undefined) r.cert = certChecksum(this.apkPath(r));
  }

  /** `action` is an English template for the dictionaries; `target` is shown as is. */
  audit(user, action, target = '', params) {
    this.data.audit.push({ at: Date.now(), user, action, target, ...(params && { params }) });
    if (this.data.audit.length > 1000) this.data.audit.splice(0, this.data.audit.length - 1000);
    this.save();
  }

  save() {
    if (!this.timer && !this.closed) this.timer = setTimeout(() => this.flush(), 200);
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = null;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  close() {
    this.flush();
    this.closed = true;
  }

  apkPath(release) {
    return path.join(this.apkDir, `${release.id}.apk`);
  }

  filePath(file) {
    return path.join(this.fileDir, file.id);
  }

  /** Newest release of an app. `free` skips versions that are held back for a staged rollout. */
  latest(pkg, free = false) {
    return this.data.releases
      .filter((r) => r.package === pkg && !(free && r.held))
      .sort((a, b) => b.versionCode - a.versionCode)[0];
  }
}
