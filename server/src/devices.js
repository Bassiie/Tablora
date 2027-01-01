import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { AGENT_PACKAGE, isNested } from './appPolicy.js';
import { randomToken, sha256 } from './store.js';
import { HttpError } from './errors.js';
import { DEFAULTS, validateCombination, validateConfig } from './schema.js';
import { compliance } from './compliance.js';
import { Messages } from './messages.js';
import { Resources } from './resources.js';
import { waiting } from './queue.js';
import { activeIds, checkIds, checkTogether, fallbackIds, merge } from './profiles.js';
import { checkGroups } from './groups.js';
import { cleanInventory } from './inventory.js';
import { cleanInfo, cleanState } from './tabletData.js';
import { TabletKeys } from './tabletKeys.js';
import { Screens } from './screens.js';

export { AGENT_PACKAGE };
const INSTALL_TIMEOUT = 15 * 60_000; // includes the download by the tablet
const INSTALLED_SHOWN = 10 * 60_000;

/** The moment that a tablet started is calculated from whole minutes and the clock of the server, so it is never exactly the same. */
const SAME_BOOT = 3 * 60_000;

/**
 * Keeps track of tablet connections and sends commands. Events: change, described (name or info is new), removed, hello, applied, installFailed, installed, problem,
 * points (as sent by the tablet), location (one stored point: { at, lat, lon, accuracy }) and located (the stored points changed),
 * usage (as sent by the tablet) and used (the stored usage changed), logs (as sent by the tablet) and logged (what was new
 * in them: kind, rows), systemUpdate (how far the tablet is, as it says).
 */
export class Devices extends EventEmitter {
  /** `taken` tells whether another organization on this server has a tablet with this id. */
  constructor(store, enrollments, taken = () => false) {
    super();
    this.taken = taken;
    this.max = () => null; // how many tablets there can be; the app knows
    this.setMaxListeners(30); // many parts of the server listen
    this.store = store;
    this.enrollments = enrollments;
    this.keys = new TabletKeys(store);
    this.resources = new Resources(store, this);
    this.messages = new Messages(store, this);
    this.conns = new Map(); // deviceId -> { ws, pending }
    this.screens = new Screens(this);
    this.installs = new Map(); // deviceId -> { at, msg, params, ok }
  }

  get(id) {
    const d = Object.hasOwn(this.store.data.devices, id) && this.store.data.devices[id];
    if (!d) throw new HttpError(404, 'Tablet not found');
    return d;
  }

  profile(id) {
    const p = this.store.data.profiles.find((x) => x.id === id);
    if (!p) throw new HttpError(404, 'Profile not found');
    return p;
  }

  /** Its own profiles and those of its groups, highest priority first. Also for an enrollment code. */
  profileIds(d) {
    return activeIds(this.store.data.profiles, d);
  }

  profilesOf(d) {
    return this.profileIds(d).flatMap((id) => this.store.data.profiles.find((p) => p.id === id) || []);
  }

  /** Everything the profiles of this tablet say together. */
  merged(d) {
    return merge(this.profilesOf(d));
  }

  /**
   * Makes a change after which tablets can have other profiles, or profiles with another content. If the result does not fit together on some
   * tablet, nothing changes. `edited` is the profile that gets another content.
   */
  reassign(change, edited) {
    const { data } = this.store;
    const all = Object.values(data.devices);
    const both = [...all, ...this.enrollments.views()];
    const before = new Map(both.map((x) => [x, this.profileIds(x).join()]));
    const old = { profiles: [...data.profiles], groups: [...data.groups], tablets: all.map((d) => [d, d.profileIds, d.groups]) };
    let result, changed;
    try {
      result = change();
      const touched = both.filter((x) => before.get(x) !== this.profileIds(x).join() || (edited && this.profileIds(x).includes(edited)));
      changed = all.filter((d) => touched.includes(d));
      for (const x of touched) checkTogether(x.name, this.profilesOf(x), x.overrides, this.enrollments.network(x.id));
    } catch (e) {
      Object.assign(data, { profiles: old.profiles, groups: old.groups });
      for (const [d, profileIds, groups] of old.tablets) Object.assign(d, { profileIds, groups });
      throw e;
    }
    changed.forEach((d) => this.ensurePin(d));
    this.store.flush();
    changed.forEach((d) => this.applied(d.id));
    return result;
  }

  /** Defaults, then the profiles, then the deviations of this tablet. The generated PIN only counts if none of them has one. */
  config(d) {
    const c = { ...DEFAULTS, ...this.merged(d).config, ...d.overrides };
    return { ...c, pin: c.pin || d.autoPin || '' };
  }

  /** Without a PIN the admin menu would be open to everyone. Not a deviation, because then a PIN in a profile would never be used. */
  ensurePin(d) {
    if (!this.config(d).pin) d.autoPin = String(crypto.randomInt(100000, 1000000));
  }

  compliance(id) {
    const d = this.get(id);
    return compliance(d, this.config(d), this.store, this.conns.has(id), this.profileIds(d));
  }

  view(id) {
    const { tokenHash, key, autoPin, queue = [], clientCerts, dataUse, boot, ...d } = this.get(id);
    const latest = this.store.latest(AGENT_PACKAGE);
    const install = this.installs.get(id);
    const { config: base, from } = this.merged(d);
    return {
      ...d,
      ownKey: !!key,
      activeProfileIds: this.profileIds(d),
      base, from,
      config: this.config(this.get(id)),
      clientCerts: this.resources.clientCertView(this.get(id)),
      online: this.conns.has(id),
      secure: this.conns.has(id) ? d.secure : null,
      lost: this.lostView(d),
      lostEnding: !d.lost && !!d.state.lostAt,
      alerts: Object.values(this.store.data.alerts?.[id] || {}),
      messages: this.messages.view(id, queue.filter(waiting)),
      queue: queue.filter(waiting).map(({ args, ...q }) => ({ ...q, package: args.package })),
      compliance: this.compliance(id),
      install: install && !(install.ok && Date.now() - install.at > INSTALLED_SHOWN) ? { msg: install.msg, params: install.params } : null,
      update: latest && latest.versionCode > (d.info?.versionCode || 0) ? latest : null,
    };
  }

  list() {
    return Object.keys(this.store.data.devices).map((id) => this.view(id));
  }

  /** Before another tablet is added. */
  checkRoom() {
    const max = this.max();
    if (max !== null && Object.keys(this.store.data.devices).length >= max) throw new HttpError(409, 'This organization can have at most {max} tablets', { params: { max } });
  }

  enroll({ token, name }) {
    const e = this.enrollments.valid(token);
    if (!e) throw new HttpError(401, 'Enrollment code is invalid, expired or already used');
    this.checkRoom();
    e.uses++;
    const suffix = e.maxUses > 1 ? ` ${e.uses}` : '';
    let id;
    do id = crypto.randomBytes(6).toString('hex'); while (Object.hasOwn(this.store.data.devices, id) || this.taken(id));
    const deviceToken = randomToken(32);
    const known = e.profileIds.filter((x) => this.store.data.profiles.some((p) => p.id === x));
    const d = {
      id,
      name: String(name || e.name + suffix).slice(0, 60),
      tokenHash: sha256(deviceToken),
      enrolledAt: Date.now(),
      lastSeen: null,
      info: {},
      state: {},
      profileIds: known.length ? known : fallbackIds(this.store),
      groups: [...(e.groups || [])],
      overrides: {},
    };
    this.ensurePin(d);
    this.store.data.devices[id] = d;
    this.store.audit(d.name, 'Tablet enrolled', e.createdBy);
    this.enrollments.purge();
    this.store.flush();
    this.emit('described', id);
    this.emit('change', id);
    return { deviceId: id, deviceToken };
  }

  /** Authorization: Bearer <deviceId>:<token>; see TabletKeys for where the token comes from. */
  authenticate(req) {
    const m = /^Bearer ([0-9a-f]{12}):([\w-]+)$/.exec(req.headers.authorization || '');
    const d = m && Object.hasOwn(this.store.data.devices, m[1]) && this.store.data.devices[m[1]];
    return d && this.keys.accepts(d, m[2]) ? d.id : null;
  }

  attach(id, ws, secure = false) {
    this.conns.get(id)?.ws.terminate();
    const conn = { ws, pending: new Map() };
    this.conns.set(id, conn);
    this.get(id).secure = secure;
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    ws.on('error', () => ws.terminate());
    ws.on('message', (data, isBinary) => {
      ws.isAlive = true;
      if (isBinary) return this.screens.frame(id, data);
      try {
        this.onMessage(id, conn, JSON.parse(data.toString()));
      } catch (e) {
        console.warn(`[${id}] message ignored: ${e.message}`);
      }
    });
    ws.on('close', () => {
      for (const p of conn.pending.values()) p.reject(new HttpError(504, 'Connection to the tablet was lost'));
      if (this.conns.get(id) !== conn) return;
      this.conns.delete(id);
      if (this.store.data.devices[id]) {
        this.touch(id);
        this.emit('change', id);
      }
    });
    this.pushConfig(id);
    this.screens.connected(id);
  }

  touch(id) {
    this.store.data.devices[id].lastSeen = Date.now();
    this.store.save();
  }

  onMessage(id, conn, m) {
    const d = this.store.data.devices[id];
    if (!d) return;
    let restarted = false;
    if (m.type === 'result') {
      const p = conn.pending.get(m.id);
      if (!p) return;
      conn.pending.delete(m.id);
      m.ok ? p.resolve(m.data ?? null) : p.reject(new HttpError(502, m.error ? String(m.error).slice(0, 1000) : 'The command failed on the tablet'));
      return;
    }
    if (m.type === 'hello') {
      const before = d.info.versionCode;
      const nested = d.info.features?.includes('nestedSettings');
      d.info = cleanInfo(m.info);
      // The configuration was already sent when the tablet connected, before this was known.
      if (!nested !== !d.info.features?.includes('nestedSettings') && this.config(d).appSettings.some(isNested)) this.pushConfig(id);
      this.emit('described', id);
      if (before && before !== d.info.versionCode) this.installs.delete(id);
    } else if (m.type === 'state') {
      d.state = cleanState(m.state);
      this.syncLost(id);
      restarted = this.restarted(d);
    } else if (m.type === 'install') {
      this.onInstall(id, m);
    } else if (m.type === 'message') {
      this.messages.report(id, m);
    } else if (m.type === 'location') {
      this.touch(id);
      return this.emit('points', id, m); // nothing of this shows in the view of the tablet
    } else if (m.type === 'usage') {
      this.touch(id);
      return this.emit('usage', id, m); // the same
    } else if (m.type === 'logs') {
      this.touch(id);
      return this.emit('logs', id, m); // the same
    } else if (m.type === 'systemUpdate') {
      this.touch(id);
      return this.emit('systemUpdate', id, m); // tells about the change itself
    } else return;
    this.touch(id);
    this.emit('change', id);
    if (m.type === 'hello') this.emit('hello', id);
    if (restarted) this.emit('restarted', id);
  }

  /**
   * Whether the tablet restarted since its previous report, from how many minutes it has been running. After a long time offline that can be more
   * than before, so the moment of starting counts too: it was still running at the previous report, so a restart is always later than that.
   */
  restarted(d, now = Date.now()) {
    const { uptime } = d.state;
    if (typeof uptime !== 'number') return false;
    const before = d.boot;
    const at = now - uptime * 60_000;
    d.boot = { at, uptime, seen: now };
    return !!before && (uptime < before.uptime || (at >= before.seen && at > before.at + SAME_BOOT));
  }

  /**
   * Marks a tablet as lost, or ends that with null. This is kept as a wish instead of a command in the queue, so it never expires:
   * the tablet reports which version it has, and gets the right one if that differs.
   */
  setLost(id, info, by) {
    const d = this.get(id);
    if (!info) delete d.lost;
    else {
      const { message = '', phone = '', alarm = false } = info;
      if (typeof message !== 'string' || message.length > 1000) throw new HttpError(400, 'The message can be at most 1000 characters');
      if (typeof phone !== 'string' || phone.length > 40 || /[\r\n]/.test(phone)) throw new HttpError(400, 'The phone number can be at most 40 characters');
      if (typeof alarm !== 'boolean') throw new HttpError(400, 'Invalid settings');
      const at = Math.max(Date.now(), (d.lost?.at || 0) + 1);
      d.lost = { at, since: d.lost?.since || at, by, message: message.trim(), phone: phone.trim(), alarm };
    }
    this.store.flush();
    this.syncLost(id);
    this.emit('change', id);
  }

  syncLost(id) {
    const { info, state, lost } = this.get(id);
    if (!this.conns.has(id) || !info.features?.includes('lost') || (state.lostAt || 0) === (lost?.at || 0)) return;
    const args = lost ? { on: true, at: lost.at, message: lost.message, phone: lost.phone, alarm: lost.alarm } : { on: false };
    this.send(id, 'lost', args).catch((e) => console.warn(`[${id}] lost mode: ${e.message}`));
  }

  /** `supported` is null as long as the tablet was never connected; `confirmed` is what the tablet reported last. */
  lostView({ lost, info, state }) {
    if (!lost) return null;
    return { ...lost, supported: info.versionCode ? !!info.features?.includes('lost') : null, confirmed: state.lostAt === lost.at };
  }

  /** Result of installing or uninstalling an app, reported by the tablet. */
  onInstall(id, m) {
    // Versions of the app before 0.5 only send a Dutch sentence.
    const status = m.status || (/mislukt/i.test(m.message) ? 'failed' : 'installed');
    const params = { package: String(m.package || String(m.message).split(':')[0]).slice(0, 200), reason: String(m.reason || m.message || '').slice(0, 300) };
    const msg = {
      installed: '{package}: installed', removed: '{package}: uninstalled', waiting: '{package}: waiting for confirmation on the tablet',
    }[status] || '{package}: failed, {reason}';
    const ok = status === 'installed' || status === 'removed';
    this.installs.set(id, { at: Date.now(), msg, params, ok });
    if (status === 'failed') this.emit('installFailed', id, params.package, params.reason);
    if (ok) this.emit('installed', id, params.package);
  }

  send(id, cmd, args = {}, timeoutMs = 15000) {
    this.get(id);
    const conn = this.conns.get(id);
    if (!conn) return Promise.reject(new HttpError(409, 'Tablet is offline'));
    // A lost tablet keeps its factory reset protection.
    if (cmd === 'wipe') args = { ...args, lost: !!this.get(id).lost };
    const rid = randomToken(9);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(rid);
        reject(new HttpError(504, 'Tablet does not respond'));
      }, timeoutMs);
      conn.pending.set(rid, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      conn.ws.send(JSON.stringify({ id: rid, cmd, args }));
    });
  }

  /** Without an answer, for mouse and keyboard input. */
  cast(id, cmd, args) {
    this.conns.get(id)?.ws.send(JSON.stringify({ cmd, args }));
  }

  /** Older apps would pass on a nested setting as text, so they do not get those. */
  forTablet(d) {
    const c = this.config(d);
    return d.info.features?.includes('nestedSettings') ? c : { ...c, appSettings: c.appSettings.filter((s) => !isNested(s)) };
  }

  pushConfig(id) {
    if (this.conns.has(id)) {
      this.send(id, 'config', this.forTablet(this.get(id))).catch((e) => console.warn(`[${id}] config: ${e.message}`));
    }
  }

  /** Values equal to those of the profiles are not stored as deviations, so they keep following the profiles. */
  setConfig(id, patch, profileIds) {
    const d = this.get(id);
    validateConfig(patch || {});
    this.resources.checkImages(patch);
    const ids = checkIds(this.store, profileIds ?? d.profileIds);
    const profiles = this.profilesOf({ ...d, profileIds: ids });
    const base = { ...DEFAULTS, ...merge(profiles).config };
    const overrides = Object.fromEntries(Object.entries({ ...d.overrides, ...patch }).filter(([k, v]) => k in DEFAULTS && !isDeepStrictEqual(v, base[k])));
    // An empty PIN follows the profiles. Without one there, the tablet keeps the PIN that people know.
    if (!overrides.pin || (!base.pin && overrides.pin === d.autoPin)) delete overrides.pin;
    checkTogether(d.name, profiles, overrides);
    if (!overrides.pin && !d.autoPin && d.overrides.pin) d.autoPin = d.overrides.pin;
    Object.assign(d, { profileIds: ids, overrides });
    this.ensurePin(d);
    this.store.flush();
    this.applied(id);
  }

  applied(id) {
    this.pushConfig(id);
    this.emit('change', id);
    this.emit('applied', id);
  }

  /** Who gets a profile: `tablets` is the complete list of tablets that have it themselves, `groups` get it except the tablets in `except`. */
  assignment({ tablets, groups, except }) {
    const known = (ids) => Array.isArray(ids) && ids.every((x) => typeof x === 'string' && Object.hasOwn(this.store.data.devices, x));
    for (const ids of [tablets, except]) if (ids !== undefined && !known(ids)) throw new HttpError(400, 'Unknown tablet');
    return { ...(groups !== undefined && { groups: checkGroups(this.store, groups) }), ...(except !== undefined && { except: [...new Set(except)] }) };
  }

  /** Stores the settings that this profile takes care of; null takes a setting out of the profile. */
  saveProfile(id, { name, config, tablets, groups, except, ...resources }) {
    const clean = String(name ?? (id && this.profile(id).name) ?? '').trim().slice(0, 60);
    if (!clean) throw new HttpError(400, 'The name cannot be empty');
    const patch = Object.entries(config || {});
    validateConfig(Object.fromEntries(patch.filter(([, v]) => v !== null)));
    this.resources.checkImages(config);
    const p = id ? this.profile(id) : { id: randomToken(6), config: {} };
    const next = Object.fromEntries(Object.entries({ ...p.config, ...config }).filter(([k, v]) => Object.hasOwn(DEFAULTS, k) && v !== null));
    const draft = { ...p, name: clean, config: next, ...this.resources.read(resources, p), ...this.assignment({ tablets, groups, except }) };
    validateCombination({ ...DEFAULTS, ...next }, draft.wifi);
    return this.reassign(() => {
      const { data } = this.store;
      if (id) data.profiles = data.profiles.map((x) => (x.id === id ? draft : x));
      else data.profiles.push(draft);
      for (const d of Object.values(data.devices)) {
        if (!tablets || tablets.includes(d.id) === d.profileIds.includes(draft.id)) continue;
        const rest = d.profileIds.filter((x) => x !== draft.id);
        if (!tablets.includes(d.id)) d.profileIds = rest.length ? rest : fallbackIds(this.store);
        else d.profileIds = draft.id === 'default' ? [...rest, 'default'] : [draft.id, ...rest];
      }
      return draft;
    }, draft.id);
  }

  /** The order decides which profile wins if a tablet gets several through its groups. */
  orderProfiles(ids) {
    const { profiles } = this.store.data;
    if (!Array.isArray(ids) || ids.length !== profiles.length || !profiles.every((p) => ids.includes(p.id))) throw new HttpError(409, 'The profiles have changed in the meantime. Try again.');
    this.reassign(() => { this.store.data.profiles = ids.map((id) => profiles.find((p) => p.id === id)); });
  }

  removeProfile(id) {
    const p = this.profile(id);
    if (id === 'default') return this.removeDefault(p);
    const users = [...this.store.data.groups.filter((g) => p.groups?.includes(g.id)), ...Object.values(this.store.data.devices).filter((d) => d.profileIds.includes(id))];
    if (users.length) throw new HttpError(409, 'Still in use by {names}', { params: { names: users.map((d) => d.name).join(', ') } });
    this.store.data.profiles = this.store.data.profiles.filter((x) => x !== p);
    this.store.flush();
    return p;
  }

  /** Tablets get the default profile by themselves, so it is also taken off them. A tablet without any profile follows the standard settings. */
  removeDefault(p) {
    const without = (ids) => ids.filter((x) => x !== p.id);
    this.reassign(() => {
      const { data } = this.store;
      data.profiles = data.profiles.filter((x) => x !== p);
      for (const d of Object.values(data.devices)) d.profileIds = without(d.profileIds);
    });
    for (const e of this.enrollments.list) e.profileIds = without(e.profileIds);
    this.store.flush();
    return p;
  }

  rename(id, name) {
    this.describe(id, { name });
  }

  /** The tablet as it will be with another name or inventory, of which only the fields that are given change. */
  changed(id, { name, inventory }) {
    const d = { ...this.get(id) };
    if (name !== undefined) {
      d.name = String(name || '').trim().slice(0, 60);
      if (!d.name) throw new HttpError(400, 'The name cannot be empty');
    }
    if (inventory !== undefined) d.inventory = cleanInventory(d.inventory, inventory);
    return d;
  }

  describe(id, change) {
    const d = this.get(id);
    const { name, inventory } = this.changed(id, change);
    const renamed = name !== d.name;
    Object.assign(d, { name, ...(inventory && { inventory }) });
    this.store.flush();
    this.emit('described', id);
    this.emit('change', id);
    if (renamed) this.resources.sync(id); // the name can be the user name for wifi
  }

  remove(id) {
    this.get(id);
    delete this.store.data.devices[id];
    for (const u of [...this.store.data.users, ...this.store.data.accounts, ...this.store.data.tokens]) if (u.devices !== 'all') u.devices = u.devices.filter((x) => x !== id);
    for (const p of this.store.data.profiles) if (p.except) p.except = p.except.filter((x) => x !== id);
    this.store.flush();
    this.conns.get(id)?.ws.close(4001, 'removed');
    this.conns.delete(id);
    this.emit('removed', id);
  }

  /** An older app would install only the base of a bundle. Not a temporary error, so nothing tries it again by itself. */
  canInstall(id, release) {
    return !release.parts || !!this.get(id).info.features?.includes('splitApks');
  }

  checkRelease(id, release) {
    if (!this.canInstall(id, release)) throw new HttpError(400, 'The MDM app on this tablet is too old for apps that consist of several APKs. Update the MDM app.');
  }

  async sendRelease(id, release) {
    this.checkRelease(id, release);
    const files = release.parts ? { parts: release.parts.map(({ name, size, sha256 }) => ({ name, size, sha256 })) } : { sha256: release.sha256 };
    return this.send(id, 'install', { releaseId: release.id, package: release.package, ...files }, INSTALL_TIMEOUT);
  }

  /** Resolves when the tablet has downloaded the app and handed it to Android; the result follows in onInstall. */
  async install(id, release) {
    this.installs.set(id, { at: Date.now(), msg: 'Sending {package} {version}', params: { package: release.package, version: release.versionName } });
    this.emit('change', id);
    try {
      await this.sendRelease(id, release);
    } catch (e) {
      this.installs.set(id, { at: Date.now(), msg: '{package}: failed, {$reason}', params: { package: release.package, $reason: e.message } });
      if (this.store.data.devices[id]) {
        this.emit('installFailed', id, release.package, e.message, e.status);
        this.emit('change', id);
      }
      throw e;
    }
  }

  /** After restoring a backup: let everyone connect again. */
  /** Tablets that use http come back over https or not at all. */
  disconnectInsecure() {
    for (const [id, { ws }] of this.conns) if (!this.get(id).secure) ws.terminate();
  }

  disconnectAll() {
    this.keys.sessions.clear();
    for (const { ws } of this.conns.values()) ws.terminate();
    this.installs.clear();
  }

  heartbeat() {
    for (const { ws } of this.conns.values()) {
      if (!ws.isAlive) ws.terminate();
      else {
        ws.isAlive = false;
        ws.ping();
      }
    }
  }
}
