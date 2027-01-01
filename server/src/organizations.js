import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Limiter } from './auth.js';
import { Backups } from './backup.js';
import { Central } from './central.js';
import { DB_FILE, deviceIds } from './database.js';
import { Disk, GB } from './disk.js';
import { HttpError } from './errors.js';
import { Settings } from './settings.js';
import { Store, randomToken, safeEqual, sha256 } from './store.js';
import { PARTS, copyInto } from './template.js';

const MAX = 100;
const MAX_TABLETS = 100_000;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const INVITE_MS = 7 * DAY;
/** When there is an alert: days before the end date, and percentages of the storage. */
const ENDS = [1, 7, 30];
const FULL = [95, 80];
/** The folder of an organization that is being removed. The next start finishes what was interrupted. */
const REMOVED = '.removed';
const bad = (message, params) => { throw new HttpError(400, message, { params }); };
/** Where the web UI of an organization is, on the address of the server. */
export const pathOf = ({ code }) => `/o/${code}`;
const hostname = (url) => (url ? new URL(url).hostname : '');

/**
 * Several organizations on one server. Each has everything of its own, as if it were a separate server: a folder with a database, users, tablets,
 * settings and backups, and the objects that createOrganization makes from those. They only share the process, the ports and what SERVER in settings.js names.
 * The main organization is the installation as it always was. Its users who manage the server manage the others as well, but do not see what is in them.
 * Users of the main organization can get access to others; see Central.
 *
 * The list is in the database of the main organization:
 * { id, name, code (typed when logging in), host (own name of the server, or empty), quota (GB or null), maxTablets (or null),
 * until (the end date, or null), local, suspended, createdAt, createdBy, invite, warned }.
 */
export class Organizations {
  /** `make` makes the objects of an organization from { dataDir, backupDir, vault, organization, others, disk }. */
  constructor({ dataDir, backupDir, vault, make }) {
    Object.assign(this, { vault, make, dir: path.join(dataDir, 'orgs'), backupDir: path.join(backupDir, 'orgs'), main: null });
    this.running = new Map(); // id -> objects of createOrganization
    this.errors = new Map(); // id -> why it could not start
    this.attempts = new Limiter(60, 5);
    this.central = new Central(this);
    this.context = new AsyncLocalStorage(); // the id of the organization that the code runs for
    this.line = Promise.resolve();
  }

  get list() {
    return this.main.store.data.organizations || [];
  }

  /** The main organization has no tablets of its own, and only manages the server. Never true while it does have some, such as after restoring a backup. */
  get manageOnly() {
    const { data } = this.main.store;
    return !!data.manageOnly && !Object.keys(data.devices).length;
  }

  set manageOnly(on) {
    const { store, enrollments } = this.main;
    enrollments.purge();
    if (on && (Object.keys(store.data.devices).length || enrollments.list.length)) throw new HttpError(409, 'The main organization still has tablets, or codes for new ones. Remove those first');
    if (on) store.data.manageOnly = true;
    else delete store.data.manageOnly;
    store.flush();
  }

  get(id) {
    const r = this.list.find((x) => x.id === id);
    if (!r) throw new HttpError(404, 'Organization not found');
    return r;
  }

  folder(id) {
    return path.join(this.dir, id);
  }

  /** Opens every organization. One that cannot be opened does not stop the others. */
  async start(main) {
    this.main = main;
    const folders = fs.existsSync(this.dir) ? fs.readdirSync(this.dir) : [];
    for (const f of folders) {
      if (f.endsWith(REMOVED)) this.erase(path.join(this.dir, f));
      else if (!this.list.some((r) => r.id === f)) console.warn(`The folder ${path.join(this.dir, f)} does not belong to an organization any more`);
    }
    for (const r of this.list) if (r.until && r.until <= Date.now()) r.suspended = true; // it passed while the server was off
    for (const r of this.list) if (!r.suspended) await this.open(r).catch(() => {});
  }

  async open(r) {
    this.errors.delete(r.id);
    try {
      const app = await this.context.run(r.id, () => this.make({
        dataDir: this.folder(r.id), backupDir: path.join(this.backupDir, r.id), vault: this.vault?.derive(r.id),
        organization: this.about(r.id), others: this.others(r.id), disk: this.disk(r.id),
      }));
      this.running.set(r.id, app);
      this.central.opened(r);
      return app;
    } catch (e) {
      console.error(`The organization "${r.name}" cannot be opened`, e);
      this.errors.set(r.id, e.message);
      throw e;
    }
  }

  close(id) {
    const app = this.running.get(id);
    this.running.delete(id);
    app?.close();
  }

  closeAll() {
    for (const id of [...this.running.keys()]) this.close(id);
  }

  disk(id) {
    return new Disk([this.folder(id), path.join(this.backupDir, id)], () => this.get(id).quota);
  }

  /** What an organization gets to know about itself and the server. */
  about(id) {
    const record = () => this.get(id);
    const moved = (url) => {
      const { host } = record();
      if (!host || !url) return url;
      const { protocol, port } = new URL(url);
      return `${protocol}//${host}${port && `:${port}`}`;
    };
    const { main } = this;
    return {
      id,
      get name() { return record().name; },
      get code() { return record().code; },
      get local() { return record().local; },
      get host() { return record().host; },
      get maxTablets() { return record().maxTablets ?? null; },
      limits: () => {
        const { quota, until = null } = record();
        return { quota, until, used: this.disk(id).used() };
      },
      get path() { return this.host ? '' : pathOf(record()); }, // after the address of the server
      get server() {
        const { httpsUrl, httpUrl, trustProxy, proxies, httpsOnly, force2fa } = main.settings.all;
        return { httpsUrl: moved(httpsUrl), httpUrl: moved(httpUrl), names: [], trustProxy, proxies, httpsOnly, force2fa };
      },
      tls: main.tls,
      central: this.central.about(id),
      attempt: (...args) => this.attempt(...args),
      invited(code) {
        const { invite } = record();
        return !!invite && invite.until > Date.now() && safeEqual(sha256(String(code ?? '')), invite.hash);
      },
      joined() {
        record().invite = null;
        main.store.flush();
      },
    };
  }

  /** Checks of one organization against all others; `self` is null for the main one. */
  others(self) {
    const apps = () => [...(self ? [this.main] : []), ...[...this.running].filter(([id]) => id !== self).map(([, app]) => app)].filter(Boolean);
    const taken = (id) => apps().some((a) => Object.hasOwn(a.store.data.devices, id));
    return {
      taken,
      /** A tablet belongs to one organization. With a backup of another one, somebody could otherwise take over its tablets. */
      check: (db) => {
        const closed = new Set((this.main ? this.list : []).filter((r) => r.id !== self && !this.running.has(r.id)).flatMap((r) => this.stored(r.id)));
        const names = Object.entries(db.devices).filter(([id]) => taken(id) || closed.has(id)).map(([id, d]) => String(d?.name ?? id));
        if (names.length) throw new HttpError(409, 'Another organization on this server already has these tablets: {names}. They have to be deleted there first', { params: { names: names.slice(0, 20).join(', ') } });
      },
      /** Organizations never come from a backup. Returns the names of those that were in it, but are not here. */
      keep: (db) => {
        const old = Array.isArray(db.organizations) ? db.organizations : [];
        delete db.organizations;
        const now = self || !this.main ? [] : this.list;
        if (now.length) db.organizations = now;
        const open = apps().flatMap((a) => a.enrollments.list);
        if (Array.isArray(db.enrollments)) db.enrollments = db.enrollments.filter((e) => !open.some((x) => x.tokenHash === e?.tokenHash || (x.apkToken && x.apkToken === e?.apkToken)));
        return old.filter((r) => !now.some((x) => x.id === r?.id)).map((r) => String(r?.name));
      },
    };
  }

  /** The tablets of an organization that is not running. */
  stored(id) {
    try {
      return deviceIds(path.join(this.folder(id), DB_FILE));
    } catch {
      return [];
    }
  }

  /** One change at a time, so an organization is never opened and removed at the same moment. */
  exclusive(fn) {
    const job = this.line.then(fn);
    this.line = job.catch(() => {});
    return job;
  }

  /** `here` is the name in the address of the browser that asks. */
  clean({ name, code, host, quota, maxTablets, until, local }, old, here) {
    const r = {};
    r.name = String(name ?? old?.name ?? '').replace(/\s+/g, ' ').trim();
    if (!r.name) bad('The name cannot be empty');
    if (r.name.length > 60) bad('The name can be at most 60 characters');
    r.code = String(code ?? old?.code ?? '').trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/.test(r.code) || /^[0-9a-f]{12}$/.test(r.code)) bad('Short name: 3 to 40 letters, digits or dashes');
    r.host = String(host ?? old?.host ?? '').trim().toLowerCase();
    if (r.host) {
      if (r.host.length > 253 || net.isIP(r.host) || !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(r.host)) bad('Own address: only a name such as north.example.com');
      const { httpsUrl, httpUrl, names } = this.main.settings.all;
      if ([here, hostname(httpsUrl), hostname(httpUrl), ...names.map((x) => x.toLowerCase())].includes(r.host)) bad('This address is already that of the server itself');
      if (r.host !== old?.host && this.main.tls?.custom && !this.main.settings.all.trustProxy && !this.main.tls.custom.covers(r.host)) bad('This certificate is not valid for {host}', { host: r.host });
    }
    r.quota = quota === undefined ? old?.quota ?? 10 : quota;
    if (r.quota !== null && !(Number.isInteger(r.quota) && r.quota >= 1 && r.quota <= 100_000)) bad('Storage: 1 to 100000 GB');
    r.maxTablets = maxTablets === undefined ? old?.maxTablets ?? null : maxTablets;
    if (r.maxTablets !== null && !(Number.isInteger(r.maxTablets) && r.maxTablets >= 1 && r.maxTablets <= MAX_TABLETS)) bad('Tablets: 1 to {max}', { max: MAX_TABLETS });
    r.until = until === undefined ? old?.until ?? null : until;
    if (r.until !== null && !Number.isSafeInteger(r.until)) bad('Invalid settings');
    if (r.until !== null && r.until !== old?.until && r.until <= Date.now()) bad('The end date has to be in the future');
    r.local = local ?? old?.local ?? false;
    if (typeof r.local !== 'boolean') bad('Invalid settings');
    for (const x of this.list) {
      if (x === old) continue;
      if (x.name.toLowerCase() === r.name.toLowerCase() || x.code === r.code) throw new HttpError(409, 'This name already exists');
      if (r.host && x.host === r.host) throw new HttpError(409, 'Another organization already has this address');
    }
    return r;
  }

  /** Whether this user may copy from an organization: only an administrator of it. An empty `id` is the main one. */
  mayCopy(user, id) {
    return !id || (this.running.has(id) && !!user && !!this.central.access(user, id)?.admin);
  }

  /** `copy`: { from, parts } to start with what another organization has; see template.js. */
  add({ copy, ...body }, by, here) {
    return this.exclusive(async () => {
      if (copy && !(Array.isArray(copy.parts) && copy.parts.every((p) => PARTS.includes(p)))) bad('Invalid settings');
      const source = copy?.parts.length ? (copy.from ? this.running.get(copy.from) : this.main) : null;
      if (copy?.parts.length && !source) throw new HttpError(404, 'Organization not found');
      if (this.list.length >= MAX) throw new HttpError(409, 'There can be at most {max} organizations', { params: { max: MAX } });
      const r = { id: crypto.randomBytes(6).toString('hex'), ...this.clean(body, null, here), suspended: false, createdAt: Date.now(), createdBy: by, invite: null };
      this.main.store.data.organizations = [...this.list, r];
      try {
        const app = await this.open(r);
        // Backups start by themselves as soon as there is a passphrase, as on a new server.
        app.settings.save({ language: this.main.settings.all.language });
        if (source) {
          await copyInto(source.store, app.store, copy.parts, r.quota);
          app.store.audit('Tablora', 'The administrators of the server copied profiles, groups or roles to this organization');
          source.store.audit(by, 'Copied profiles, groups or roles to a new organization');
        }
      } catch (e) {
        this.close(r.id);
        this.main.store.data.organizations = this.list.filter((x) => x !== r);
        this.errors.delete(r.id);
        this.erase(this.folder(r.id));
        throw e;
      }
      if (r.host) await this.main.applySettings(); // the name in the certificate
      return this.invite(r.id);
    });
  }

  /** The link with which the first administrator is made. It works once, for a week, and only as long as there are no users. */
  invite(id) {
    const r = this.get(id);
    const app = this.running.get(id);
    if (!app?.auth.needsSetup) throw new HttpError(409, 'This organization already has an administrator');
    const code = randomToken(24);
    r.invite = { hash: sha256(code), until: Date.now() + INVITE_MS };
    this.main.store.flush();
    return { id, name: r.name, url: app.settings.all.httpsUrl, hash: `#/join/${id}/${code}`, until: r.invite.until };
  }

  update(id, body, here) {
    return this.exclusive(async () => {
      const r = this.get(id);
      const { suspended = r.suspended } = body;
      if (typeof suspended !== 'boolean') bad('Invalid settings');
      const before = r.host;
      const next = this.clean(body, r, here);
      if (r.suspended && !suspended && next.until && next.until <= Date.now()) bad('The end date has passed. Choose a later one first');
      if (next.until !== (r.until ?? null)) r.warned = { ...r.warned, end: null };
      Object.assign(r, next);
      if (suspended && !r.suspended) {
        this.running.get(id)?.store.audit('Tablora', 'The administrators of the server suspended this organization');
        this.close(id);
        this.errors.delete(id);
      }
      r.suspended = suspended;
      this.main.store.flush();
      if (!suspended && !this.running.has(id)) {
        try {
          await this.open(r);
        } catch (e) {
          throw new HttpError(500, 'The organization cannot be opened: {reason}', { params: { reason: e.message }, shown: true });
        }
        this.running.get(id).store.audit('Tablora', 'The administrators of the server opened this organization');
      }
      if (before !== r.host) await this.main.applySettings();
      return r;
    });
  }

  /** Every minute: suspends what reached its end date, and warns before that and before the storage is full. */
  async tick(now = Date.now()) {
    const look = now - (this.lookedAt || 0) >= HOUR; // adding up the files takes a while
    if (look) this.lookedAt = now;
    for (const r of [...this.list]) {
      const app = this.running.get(r.id);
      if (!app) continue;
      if (r.until && r.until <= now) {
        await this.expire(r, now);
        continue;
      }
      const days = Math.ceil((r.until - now) / DAY);
      const end = r.until ? ENDS.find((n) => days <= n) : undefined;
      if (end && end < (r.warned?.end ?? Infinity)) {
        r.warned = { ...r.warned, end };
        this.warn(r, app, 'ending', ['this organization ends in {days} day(s), and will then be suspended', { days }], ['the organization {name} ends in {days} day(s), and will then be suspended', { name: r.name, days }]);
      }
      if (look) this.checkStorage(r, app);
    }
  }

  checkStorage(r, app) {
    const percent = r.quota === null ? 0 : Math.floor((this.disk(r.id).used() / (r.quota * GB)) * 100);
    const before = r.warned?.disk || 0;
    const level = FULL.find((n) => percent >= n) || 0;
    if (level === before || (level < before && percent > before - 5)) return; // around a limit there is one alert
    r.warned = { ...r.warned, disk: level };
    const params = { percent, max: r.quota };
    if (level > before) this.warn(r, app, 'quota', ['the storage of this organization is {percent}% full, of {max} GB', params], ['the storage of the organization {name} is {percent}% full, of {max} GB', { name: r.name, ...params }]);
    else this.main.store.flush();
  }

  /** Tells the organization itself, and the administrators of the server. */
  warn(r, app, event, own, main) {
    this.main.store.flush();
    this.context.run(r.id, () => app.alerts.event(...own, undefined, { event }));
    this.main.alerts.event(...main, undefined, { event });
  }

  expire(r, now) {
    return this.exclusive(async () => {
      if (!this.list.includes(r) || r.suspended || !r.until || r.until > now) return; // changed in the meantime
      this.running.get(r.id)?.store.audit('Tablora', 'The end date of this organization has passed, so it was suspended');
      this.close(r.id);
      r.suspended = true;
      this.main.store.flush();
      this.main.alerts.event('the organization {name} reached its end date and was suspended', { name: r.name }, undefined, { event: 'ending' });
    });
  }

  /** Removes everything of an organization except its backups. `name` has to be typed. Returns the name of the last backup, if one was made. */
  remove(id, { name, backup = true }) {
    return this.exclusive(async () => {
      const r = this.get(id);
      if (name !== r.name) bad('Type the name of the organization to confirm');
      const open = this.running.has(id);
      this.running.get(id)?.homeAssistant.close(true).catch(() => {});
      this.close(id);
      let file = null;
      if (backup) {
        try {
          file = await this.lastBackup(id);
        } catch (e) {
          if (open) await this.open(r).catch(() => {});
          throw e instanceof HttpError ? e : new HttpError(500, 'The last backup failed, so nothing was removed: {reason}', { params: { reason: e.message }, shown: true });
        }
      }
      const gone = this.folder(id) + REMOVED;
      if (fs.existsSync(this.folder(id))) await patient(() => fs.renameSync(this.folder(id), gone));
      this.main.store.data.organizations = this.list.filter((x) => x !== r);
      this.errors.delete(id);
      this.central.forget(id);
      this.main.store.flush();
      this.erase(gone);
      if (r.host) await this.main.applySettings();
      return file && path.join('orgs', id, file);
    });
  }

  async lastBackup(id) {
    const store = new Store(this.folder(id), this.vault?.derive(id));
    try {
      const organization = this.about(id);
      const settings = new Settings(store, organization);
      const { passphrase, plain } = settings.all.backup;
      if (!passphrase && !plain) throw new HttpError(409, 'This organization has no passphrase for backups yet, so there cannot be a last one. Ask its administrator, or remove it without a backup');
      return await new Backups(store, settings, null, path.join(this.backupDir, id), { organization, disk: this.disk(id) }).create('before-removal');
    } finally {
      store.close();
    }
  }

  erase(dir) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    } catch (e) {
      console.warn(`Removing ${dir} failed: ${e.message}`); // the next start tries again
    }
  }

  /** Only counts: what is in an organization is not for the administrators of the server. */
  view(user) {
    return this.list.map(({ invite, unlogged, warned, ...r }) => {
      const app = this.running.get(r.id);
      return {
        ...r, copy: this.mayCopy(user, r.id), state: app ? 'running' : r.suspended ? 'suspended' : 'failed', error: this.errors.get(r.id) || null,
        tablets: app ? Object.keys(app.store.data.devices).length : this.stored(r.id).length, online: app ? app.devices.conns.size : 0,
        users: app ? app.auth.users.length : null, waiting: !!app?.auth.needsSetup, inviteUntil: app?.auth.needsSetup && invite ? invite.until : null, ...this.central.count(r.id),
        used: this.disk(r.id).used(), backupAt: app?.backups.status.okAt || null,
      };
    });
  }

  /** Closes the screens of users of the server, in every organization; see `kick` in app.js. */
  kick(match) {
    for (const app of this.running.values()) app.kickCentral(match);
  }

  /** Names for the certificate of the server. */
  get hosts() {
    return this.main ? this.list.map((r) => r.host).filter(Boolean) : [];
  }

  /** Before the server gets another address: it would take the one of an organization. */
  checkAddress(url) {
    if (this.list.some((r) => r.host && r.host === hostname(url))) throw new HttpError(409, 'Another organization already has this address');
  }

  /** The settings of the server changed. */
  serverChanged() {
    for (const app of this.running.values()) {
      if (this.main.settings.all.httpsOnly) app.devices.disconnectInsecure();
      app.kickWithoutFactor();
    }
  }

  /** Guessing the short name of an organization, or passwords in many of them at the same time. */
  attempt(req, res) {
    const key = req.ip;
    this.attempts.hit(key);
    if (req.method !== 'GET') res.on('finish', () => { if (res.statusCode < 400) this.attempts.undo(key); });
  }

  /**
   * An error that nothing caught. If it comes from another organization than the main one, it is only written down, because it must not stop the
   * others. Returns whether that is the case.
   */
  blame(error) {
    const id = this.context.getStore();
    if (!id) return false;
    console.error(`Error in the organization ${id}`, error);
    return true;
  }
}

/** Windows keeps a folder locked for a moment after a file in it was closed. */
async function patient(fn) {
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (e) {
      if (i > 20) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
