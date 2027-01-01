import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomToken, safeEqual, sha256 } from './store.js';
import { HttpError } from './errors.js';
import { checkGroups } from './groups.js';
import { isEmail } from './mail.js';
import { Passkeys } from './passkeys.js';
import { isWeak } from './passwords.js';
import { checkTotp, newSecret } from './totp.js';

const scrypt = promisify(crypto.scrypt);
export const RESET_FILE = 'reset.json';
export const NO_INVITE = 'This link does not work any more. Ask the administrator of the server for a new one';
const MIN = 60_000;
const HOUR = 60 * MIN;
/** For so long after logging in or confirming, sensitive actions are possible without entering the password again. */
const RECENT_MS = 10 * MIN;

/** Counts attempts per key, such as an address or a user. After `max` of them the key is blocked until nothing was tried for `minutes`. */
export class Limiter {
  constructor(max, minutes) {
    Object.assign(this, { max, minutes, keys: new Map() });
  }

  /** Counts right away, so parallel attempts cannot get around the limit. Returns whether this was the last attempt. */
  hit(...keys) {
    const now = Date.now();
    this.check(...keys);
    if (this.keys.size > 10_000) this.prune(now);
    return keys.map((k) => {
      const f = this.keys.get(k);
      const count = f && now - f.at < this.minutes * MIN ? f.count + 1 : 1;
      this.keys.set(k, { count, at: now });
      return count >= this.max;
    }).some(Boolean);
  }

  check(...keys) {
    const blocked = keys.map((k) => this.keys.get(k)).some((f) => f && f.count >= this.max && Date.now() - f.at < this.minutes * MIN);
    if (blocked) throw new HttpError(429, 'Too many attempts, try again in {minutes} minutes', { params: { minutes: this.minutes } });
  }

  /** An attempt that turned out to be right does not count. */
  undo(key) {
    const f = this.keys.get(key);
    if (f) f.count--;
  }

  clear(...keys) {
    for (const k of keys) this.keys.delete(k);
  }

  prune(now = Date.now()) {
    for (const [k, f] of this.keys) if (now - f.at >= this.minutes * MIN) this.keys.delete(k);
  }
}

/** Permissions per user. Viewing assigned tablets is always allowed; the rest is granted separately. */
export const PERMISSIONS = {
  control: 'Control: screen, volume, messages, reload, restart',
  remote: 'View and control the screen remotely',
  files: 'Manage files',
  apps: 'Open, install and uninstall apps',
  config: 'Change settings, including the PIN, and run diagnostics',
  location: 'See where tablets are and were',
  usage: 'See the data usage and screen time of apps',
  logs: 'See the security log and network log of tablets',
  manage: 'Manage tablets, profiles and groups, and change settings',
  users: 'Manage users, with at most the own permissions and tablets',
};
/** What another system never gets, also not through a role. */
export const PERSONAL = ['manage', 'users'];

/** Takes 64 MB and part of a second, so guessing the passwords from a stolen database is slow. */
const COST = { N: 2 ** 16, r: 8, p: 2, maxmem: 128 * 1024 * 1024 };
const STRONG = 'scrypt16:';
const lines = new Map(); // owner -> what waits
let working = false;
/** One at a time: many people logging in at once must not use up the memory. The organizations (`owner`) take turns, so none of them holds up the others. */
const derive = (password, salt, cost, owner = '') => new Promise((resolve, reject) => {
  if (!lines.has(owner)) lines.set(owner, []);
  lines.get(owner).push(() => scrypt(password, salt, 32, cost).then(resolve, reject));
  if (!working) work();
});
async function work() {
  working = true;
  while (lines.size) {
    const [[owner, jobs]] = lines;
    lines.delete(owner);
    const job = jobs.shift();
    if (jobs.length) lines.set(owner, jobs); // at the back
    await job();
  }
  working = false;
}

export async function hash(password, salt = crypto.randomBytes(16).toString('base64url'), owner) {
  return `${STRONG}${salt}:${(await derive(password, salt, COST, owner)).toString('base64url')}`;
}
/** Until 0.9.1 the cost was that of Node. Those are replaced when the user logs in; `better` is the hash for that. */
async function verify(password, stored, owner) {
  const old = !stored.startsWith(STRONG);
  const [salt, key] = stored.slice(old ? 0 : STRONG.length).split(':');
  // Also for an old one, so the time does not tell which users exist.
  const strong = await hash(password, old ? undefined : salt, owner);
  const [a, b] = old ? [await derive(password, salt, {}, owner), Buffer.from(key, 'base64url')] : [Buffer.from(strong), Buffer.from(stored)];
  const ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  return { ok, ...(ok && old && { better: strong }) };
}

/** Without letters and digits that look alike. */
const SETUP_CHARS = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
const newSetupCode = () => Array.from({ length: 9 }, (_, i) => (i === 4 ? '-' : SETUP_CHARS[crypto.randomInt(SETUP_CHARS.length)])).join('');

/**
 * What a user may do, apart from administrators: the role decides if there is one. A role that no longer exists grants nothing.
 * Managing reaches every tablet through profiles and groups, so it only counts for a person with access to all tablets, and never for an API token.
 * Profiles contain the PIN, so it includes changing settings.
 */
export function permissionsOf(user, roles) {
  const all = user.role ? roles.find((r) => r.id === user.role)?.permissions || [] : user.permissions;
  const granted = user.token ? all.filter((p) => !PERSONAL.includes(p)) : all;
  if (!granted.includes('manage')) return granted;
  return user.devices === 'all' ? [...new Set([...granted, 'config'])] : granted.filter((p) => p !== 'manage');
}

/** Whether somebody may log in at all: not blocked, and the last day of the access has not passed. */
export const isOpen = (user) => !user.blocked && !(user.until && user.until <= Date.now());
/** Somebody who can still log in when everybody else is gone. */
const stays = (user) => !!user.password && !user.blocked && !user.until;

/** For restoring a backup: who was blocked since, or got a last day, stays so. */
export function keepClosed(db, current) {
  for (const u of Array.isArray(db.users) ? db.users : []) {
    const now = u && current.users.find((x) => x.id === u.id);
    if (now) Object.assign(u, { blocked: now.blocked, until: now.until });
  }
  if (db.users?.length && !db.users.some((u) => u?.admin && u.password && isOpen(u))) throw new HttpError(409, 'All administrators in this backup are blocked now. First give one of them access again');
}

export class Auth {
  /** `organization` is only there for another organization than the main one; see Organizations. */
  constructor(store, organization = null) {
    Object.assign(this, { store, organization });
    this.sessions = new Map(); // sid -> { userId, exp, id, at, seenAt, provenAt, ip, agent, provider, passkey }
    this.passkeys = new Passkeys(this);
    this.byAddress = new Limiter(8, 5);
    // An address can be changed or forged, a user name cannot.
    this.byUser = new Limiter(20, 15);
    this.onFail = () => {}; // (user, ip, last, why) after a failed login; `last` if the next attempt is refused, `why` only from Oidc
    this.mustUseProvider = () => false; // set by Oidc
    this.limits = () => ({ hours: 168, idle: 0 }); // `session` of Settings, set by the app
    this.pending = new Map(); // userId -> 2FA secret that is not confirmed yet
  }

  get users() {
    return this.store.data.users;
  }

  get roles() {
    return this.store.data.roles;
  }

  /** For parts that do not belong to one tablet. */
  has(user, permission) {
    return user.admin || permissionsOf(user, this.roles).includes(permission);
  }

  /** `password` creates the account "admin" right away and skips the setup page; meant for tests. */
  async init(password) {
    this.dummy = `${STRONG}${randomToken(16)}:${randomToken(32)}`; // for a user who does not exist; no password fits it
    this.claimServer();
    await this.applyReset();
    // Only in the log of the server: whoever can read that may set it up.
    if (this.needsSetup) this.setupCode = newSetupCode();
    if (this.users.length || !password) return;
    this.users.push({ id: randomToken(9), username: 'admin', password: await hash(password), admin: true, permissions: [], devices: 'all' });
    this.claimServer();
    this.store.flush();
  }

  /**
   * Managing the server itself, with its settings, backups and other organizations: administrators of the main organization with `server`.
   * They can reach every account, so others cannot give this to themselves.
   */
  isServer(user) {
    return !this.organization && !!user.admin && !!user.server;
  }

  /** Until 0.9.8 every administrator managed the server. Nobody having the right only happens with data from then; they all keep it. */
  claimServer() {
    if (this.organization || this.users.some((u) => this.isServer(u))) return;
    for (const u of this.users) if (u.admin) u.server = true;
    this.store.save();
  }

  /** Written by reset.js, for people who cannot log in any more. */
  async applyReset() {
    const file = path.join(this.store.dir, RESET_FILE);
    if (!fs.existsSync(file)) return;
    const { username, password } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const user = this.users.find((u) => u.username === username);
    if (user) {
      Object.assign(user, { password, admin: true, ...(!this.organization && { server: true }) });
      for (const k of ['invite', 'reset', 'blocked', 'until']) delete user[k];
      delete user.totp; // also the way back when the phone is lost
      delete user.passkeys;
      delete user.oidc;
      if (this.store.data.system) this.store.data.system.adminNetworks = []; // the network can be another one by now
      this.store.audit(username, 'Password reset on the server');
      this.store.flush();
    }
    fs.rmSync(file);
    console.log(user ? `The password of "${username}" was reset` : `Password reset: there is no user "${username}"`);
  }

  /** Looks up the groups of the tablet every time, so moving a tablet changes access right away. */
  can(user, deviceId, permission) {
    if (user.admin) return true;
    const inGroup = () => this.store.data.devices[deviceId]?.groups.some((g) => user.groups?.includes(g));
    if (user.devices !== 'all' && !user.devices.includes(deviceId) && !inGroup()) return false;
    return !permission || this.has(user, permission);
  }

  /**
   * Whether somebody who manages users may do that with this one: an ordinary user who cannot do or see more. Whoever can change an account can also
   * use it. Others with this permission are for the administrators, so that nobody can act in the name of somebody equal.
   */
  covers(manager, user) {
    if (manager.admin) return true;
    if (user.id === manager.id || user.admin || user.server || user.organizations || user.everywhere) return false;
    const own = permissionsOf(manager, this.roles);
    if (!own.includes('users') || !permissionsOf(user, this.roles).every((p) => p !== 'users' && own.includes(p))) return false;
    if (manager.devices === 'all') return true;
    return user.devices !== 'all' && user.devices.every((id) => !this.store.data.devices[id] || this.can(manager, id)) && (user.groups || []).every((g) => manager.groups?.includes(g));
  }

  get needsSetup() {
    return !this.users.length;
  }

  checkSetupCode(ip, code) {
    this.byAddress.hit(ip);
    if (this.organization) {
      if (!this.organization.invited(code)) throw new HttpError(403, NO_INVITE);
    } else if (!safeEqual(String(code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, ''), this.setupCode.replace('-', ''))) throw new HttpError(403, 'The setup code is incorrect. It is in the log of the server');
    this.byAddress.clear(ip);
  }

  /** Creating the first administrator or restoring a backup: only one can win. */
  async once(fn) {
    if (!this.needsSetup || this.creating) throw new HttpError(409, 'This server has already been set up');
    this.creating = true;
    try {
      return await fn();
    } finally {
      this.creating = false;
    }
  }

  /** The first administrator, created on the setup page. */
  first({ username, password }) {
    return this.once(() => this.create({ username, password, admin: true, devices: 'all', server: true }));
  }

  view({ password, totp, passkeys = [], oidc, invite, reset, ...u }) {
    return { ...u, hasPassword: !!password, ...(reset?.until > Date.now() && { resetUntil: reset.until }), ...(!password && !oidc && { invited: invite?.until || null }), ...(oidc && { provider: oidc.name }), permissions: permissionsOf(u, this.roles), twofa: !!totp, passkeys: [...new Set(passkeys.map((p) => p.site))] };
  }

  /**
   * Proof that this browser logged in as this user before. It gives no access: it only gets its own count of attempts, so that
   * somebody who keeps guessing cannot lock out the user. Worthless after a change of password.
   */
  knownBrowser(user) {
    return `${user.id}.${crypto.createHmac('sha256', user.password).update(`browser ${user.id}`).digest('base64url')}`;
  }

  isKnown(user, known) {
    return !!user.password && !!known && safeEqual(known, this.knownBrowser(user));
  }

  /** `known` is what an earlier login in this browser got from knownBrowser. The answer tells whether it was right. */
  async login(ip, username, password, code, known) {
    const name = String(username).trim().toLowerCase().slice(0, 100);
    const user = this.users.find((u) => u.username === name);
    const account = user && this.isKnown(user, known) ? `known ${user.id}` : `name ${name}`;
    this.byUser.check(account);
    const last = [this.byAddress.hit(ip), this.byUser.hit(account)].some(Boolean);
    const refuse = (message, extra) => {
      this.onFail(user, ip, last);
      return new HttpError(401, message, extra);
    };
    const { ok, better } = await verify(String(password ?? '').slice(0, 200), user?.password || this.dummy, this.organization?.id);
    if (!user || !ok) throw refuse('Incorrect user name or password');
    this.checkLocal(user, ip, last);
    if (user.totp) {
      if (!code) throw new HttpError(401, 'Enter the code from your authenticator app', { needCode: true });
      if (!this.checkCode(user, code)) throw refuse('The code is incorrect or was already used', { needCode: true });
    }
    this.byAddress.clear(ip);
    this.byUser.clear(account);
    if (better) {
      user.password = better;
      this.store.flush();
    }
    return { ...this.session(user), known: account.startsWith('known ') };
  }

  /** `credential` is the answer of the browser; see Passkeys. */
  loginWithPasskey(ip, credential, nonces, known) {
    const last = this.byAddress.hit(ip);
    let user;
    try {
      user = this.passkeys.verify(credential, undefined, nonces);
    } catch (e) {
      this.onFail(this.passkeys.find(credential?.id)?.user, ip, last);
      throw e;
    }
    this.checkLocal(user, ip, last);
    this.byAddress.clear(ip);
    return { ...this.session(user, { passkey: true }), known: this.isKnown(user, known) };
  }

  /** Only for who proved to be this user: others do not get to know that the account exists. */
  checkOpen(user) {
    if (!isOpen(user)) throw Object.assign(new HttpError(403, 'This account is closed. Ask an administrator'), { user });
  }

  checkLocal(user, ip, last) {
    if (!isOpen(user)) this.onFail(user, ip, last);
    this.checkOpen(user);
    if (this.mustUseProvider(user)) throw new HttpError(403, 'You can only log in through the provider');
  }

  /** `provider`: logged in through OpenID Connect, which then takes care of two-factor authentication. `passkey`: showed a passkey, which is as good; see hasFactor. */
  session(user, { provider, passkey, maxAge = Infinity, provenAt = Date.now() } = {}) {
    maxAge = Math.min(maxAge, this.limits().hours * HOUR);
    const sid = randomToken(32);
    const now = Date.now();
    user.loginAt = now;
    this.store.save?.();
    this.sessions.set(sid, { userId: user.id, exp: now + maxAge, provenAt, id: randomToken(9), at: now, seenAt: now, provider, passkey });
    return { sid, user, maxAge };
  }

  /** A session of a user of this organization, or of a user of the server who may work here; see Central. */
  sessionOf(sid) {
    return this.sessions.get(sid) || this.organization?.central.session(sid);
  }

  /** From where a session is used, for the list on the page of the user. `idle`: a page asked this by itself, while nobody was there. */
  seen(sid, ip, agent, idle = false) {
    const s = this.sessionOf(sid);
    if (s) Object.assign(s, { ...(!idle && { seenAt: Date.now() }), ip, agent: String(agent || '').slice(0, 300) });
  }

  /** Somebody is doing something, over a connection that is open already. */
  active(sid) {
    const s = this.sessionOf(sid);
    if (s) s.seenAt = Date.now();
  }

  /** Looks at the settings every time, so a change also counts for who is logged in already. */
  isAlive(s) {
    const now = Date.now(), { hours, idle } = this.limits();
    return s.exp > now && s.at + hours * HOUR > now && (!idle || now - s.seenAt < idle * MIN);
  }

  sessionsOf(user, own) {
    return [...this.sessions].filter(([, s]) => s.userId === user.id && this.isAlive(s)).sort((a, b) => b[1].seenAt - a[1].seenAt)
      .map(([sid, { id, at, seenAt, ip, agent }]) => ({ id, at, seenAt, ip, agent, current: sid === own }));
  }

  endSession(user, id) {
    const found = [...this.sessions].find(([, s]) => s.userId === user.id && s.id === id);
    if (!found) throw new HttpError(404, 'This session has already ended');
    this.sessions.delete(found[0]);
  }

  /** Whether the user logged in or proved to be there a short while ago. A session alone can be in the hands of somebody else. */
  recent(sid) {
    return Date.now() - (this.sessionOf(sid)?.provenAt || 0) < RECENT_MS;
  }

  /** `secret` is the password or, with two-factor authentication, a code. A `passkey` works as well. */
  async prove(user, sid, { secret, passkey } = {}) {
    if (passkey) await this.limited(user, () => this.passkeys.verify(passkey, user));
    else await this.limited(user, async () => (user.totp && this.checkCode(user, secret)) || this.matches(user, secret), 'That is not correct');
    const s = this.sessions.get(sid);
    if (s) Object.assign(s, { provenAt: Date.now(), ...(passkey && { passkey: true }) });
  }

  /**
   * Whether this session is good enough where two-factor authentication is mandatory. A passkey only counts if it was used in this session:
   * somebody who has one can also log in with just the password.
   */
  hasFactor(user, sid) {
    const s = this.sessionOf(sid);
    return !!user.totp || (!!user.passkeys?.length && !!s?.passkey) || (!!user.oidc && !!s?.provider);
  }

  /** Code from the app, or a recovery code; both work only once. */
  checkCode(user, input) {
    const code = String(input ?? '').replace(/[\s-]/g, '').toLowerCase();
    const step = checkTotp(user.totp.secret, code, user.totp.last);
    if (step) user.totp.last = step;
    else {
      const i = user.totp.recovery.indexOf(sha256(code));
      if (i < 0) return false;
      user.totp.recovery.splice(i, 1);
    }
    this.store.flush();
    return true;
  }

  async matches(user, password) {
    return !!user.password && (await verify(String(password ?? '').slice(0, 200), user.password, this.organization?.id)).ok;
  }

  /** Somebody with a session must not be able to keep guessing the password. */
  async limited(user, check, message) {
    const key = `prove ${user.id}`;
    this.byAddress.hit(key);
    if (!(await check())) throw new HttpError(400, message);
    this.byAddress.clear(key);
  }

  confirm(user, password, message = 'The password is incorrect') {
    return this.limited(user, () => this.matches(user, password), message);
  }

  /** Step 1: create a secret. It only counts after it is confirmed with a code, otherwise people lock themselves out. */
  async begin2fa(user, password) {
    await this.confirm(user, password);
    if (user.totp) throw new HttpError(409, 'Two-factor authentication is already on');
    const secret = newSecret();
    this.pending.set(user.id, { secret, exp: Date.now() + 15 * 60_000 });
    return { secret, uri: `otpauth://totp/Tablora:${encodeURIComponent(user.username)}?secret=${secret}&issuer=Tablora` };
  }

  finish2fa(user, sid, code) {
    const p = this.pending.get(user.id);
    if (!p || p.exp < Date.now()) throw new HttpError(400, 'Start the setup again');
    const last = checkTotp(p.secret, String(code ?? '').replace(/\s/g, ''));
    if (!last) throw new HttpError(400, 'The code is incorrect. Check that the clocks of your phone and the server are right');
    const recovery = Array.from({ length: 10 }, () => crypto.randomBytes(5).toString('hex'));
    user.totp = { secret: p.secret, last, recovery: recovery.map(sha256) };
    this.pending.delete(user.id);
    this.endSessions(user.id, sid);
    this.store.flush();
    return recovery.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`);
  }

  async stop2fa(user, password, code) {
    await this.confirm(user, password);
    if (user.totp && !this.checkCode(user, code)) throw new HttpError(400, 'The code is incorrect or was already used');
    delete user.totp;
    this.store.flush();
  }

  sid(req) {
    return /(?:^|;\s*)mdm_sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
  }

  /** Looks up the user every time, so changed permissions apply right away. */
  user(sid) {
    const s = sid && this.sessions.get(sid);
    if (!s) return (sid && this.organization?.central.user(sid)) || null;
    if (!this.isAlive(s)) {
      this.sessions.delete(sid);
      return null;
    }
    const user = this.users.find((u) => u.id === s.userId);
    if (user && isOpen(user)) return user;
    this.sessions.delete(sid);
    return null;
  }

  endSessions(userId, keep) {
    for (const [sid, s] of this.sessions) if (s.userId === userId && sid !== keep) this.sessions.delete(sid);
  }

  async newPassword(pw, username) {
    if (typeof pw !== 'string' || pw.length < 8 || pw.length > 200) throw new HttpError(400, 'Choose a password of at least 8 characters');
    if (isWeak(pw, username)) throw new HttpError(400, 'This password is too easy to guess. Choose another one');
    return hash(pw, undefined, this.organization?.id);
  }

  async changeOwn(user, sid, current, next) {
    await this.confirm(user, current, 'The current password is incorrect');
    user.password = await this.newPassword(next, user.username);
    delete user.reset;
    this.endSessions(user.id, sid);
    this.store.flush();
  }

  permissionList(list) {
    if (!Array.isArray(list) || !list.every((p) => Object.hasOwn(PERMISSIONS, p))) throw new HttpError(400, 'Unknown permission');
    return [...new Set(list)];
  }

  getRole(id) {
    const r = this.roles.find((x) => x.id === id);
    if (!r) throw new HttpError(404, 'Role not found');
    return r;
  }

  saveRole(id, { name, permissions }) {
    const r = id ? this.getRole(id) : { id: randomToken(6), permissions: [] };
    const next = { ...r, ...(permissions !== undefined && { permissions: this.permissionList(permissions) }) };
    if (name !== undefined || !id) {
      next.name = typeof name === 'string' ? name.trim() : '';
      if (!next.name) throw new HttpError(400, 'The name cannot be empty');
      if (next.name.length > 60) throw new HttpError(400, 'The name can be at most 60 characters');
      if (this.roles.some((x) => x !== r && x.name.toLowerCase() === next.name.toLowerCase())) throw new HttpError(409, 'This name already exists');
    }
    const limited = next.permissions.includes('manage') ? this.users.filter((u) => !u.admin && u.role === r.id && u.devices !== 'all') : [];
    if (limited.length) throw new HttpError(409, 'Managing tablets needs access to all tablets. These users do not have that: {names}', { params: { names: limited.map((u) => u.username).join(', ') } });
    Object.assign(r, next);
    if (!id) this.roles.push(r);
    this.store.flush();
    return r;
  }

  removeRole(id) {
    const r = this.getRole(id);
    const elsewhere = (u) => u.everywhere?.role === id || Object.values(u.organizations || {}).some((a) => a.role === id);
    const users = [...this.users, ...this.store.data.accounts, ...this.store.data.tokens].filter((u) => u.role === id || elsewhere(u));
    if (users.length) throw new HttpError(409, 'Still in use by {names}', { params: { names: users.map((u) => u.username || u.name).join(', ') } });
    this.store.data.roles = this.roles.filter((x) => x !== r);
    this.store.flush();
    return r;
  }

  fields({ admin, role, permissions, devices, groups, server }) {
    const out = {};
    if (server !== undefined && !this.organization) {
      if (typeof server !== 'boolean') throw new HttpError(400, 'Invalid role');
      out.server = server || undefined;
    }
    if (admin !== undefined) {
      if (typeof admin !== 'boolean') throw new HttpError(400, 'Invalid role');
      out.admin = admin;
    }
    if (permissions !== undefined) {
      out.permissions = this.permissionList(permissions);
      out.role = undefined;
    }
    // A user has a role or own permissions, never both, so nothing old is left when the role changes or goes.
    if (role !== undefined) {
      out.role = role === null ? undefined : this.getRole(role).id;
      if (out.role || !out.permissions) out.permissions = [];
    }
    if (devices !== undefined) {
      if (devices !== 'all' && !(Array.isArray(devices) && devices.every((d) => Object.hasOwn(this.store.data.devices, d)))) throw new HttpError(400, 'Unknown tablet');
      out.devices = devices;
    }
    if (groups !== undefined) out.groups = checkGroups(this.store, groups);
    return out;
  }

  /** Otherwise the permission would silently do nothing; see permissionsOf. */
  checkManager(user) {
    const granted = user.role ? this.getRole(user.role).permissions : user.permissions;
    if (!user.admin && user.devices !== 'all' && granted.includes('manage')) throw new HttpError(400, 'Managing tablets needs access to all tablets');
  }

  checkServer(user) {
    if (user.server && !user.admin) throw new HttpError(400, 'Only an administrator can manage the server');
  }

  /** Who may not log in now, or not after a certain moment. `old` is how it was. */
  closing({ blocked, until }, old) {
    const out = {};
    if (blocked !== undefined) {
      if (typeof blocked !== 'boolean') throw new HttpError(400, 'Invalid request');
      out.blocked = blocked || undefined;
    }
    if (until !== undefined) {
      if (until !== null && until !== old?.until && !(Number.isSafeInteger(until) && until > Date.now() && until < 8.64e15)) throw new HttpError(400, 'Choose a last day in the future');
      out.until = until || undefined;
    }
    return out;
  }

  /** The address for an invitation; '' takes it away. `required` is a setting of the administrators. */
  email(value, old, required) {
    const email = String(value ?? old?.email ?? '').trim();
    if (!email && required) throw new HttpError(400, 'Fill in the e-mail address');
    if (email && !isEmail(email)) throw new HttpError(400, 'Invalid e-mail address');
    if (email && this.users.some((u) => u !== old && u.email?.toLowerCase() === email.toLowerCase())) throw new HttpError(409, 'Another user already has this e-mail address');
    return email || undefined;
  }

  /** With `invited` the user gets no password yet; see Invitations. `central` checks and returns the access to other organizations; see Central. */
  async create(body, { invited = false, emailRequired = false, central, check } = {}) {
    const username = String(body.username || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,40}$/.test(username)) throw new HttpError(400, 'User name: 2 to 40 letters, digits, dots or dashes');
    const user = { id: randomToken(9), username, createdAt: Date.now(), admin: false, permissions: [], devices: [], groups: [], ...this.fields(body), ...this.closing(body), email: this.email(body.email, null, emailRequired), ...(!invited && { password: await this.newPassword(body.password, username) }) };
    Object.assign(user, central?.(user));
    check?.(user);
    this.checkManager(user);
    this.checkServer(user);
    if (this.users.some((u) => u.username === username)) throw new HttpError(409, 'This user name already exists');
    this.users.push(user);
    this.store.flush();
    return user;
  }

  get(id) {
    const u = this.users.find((x) => x.id === id);
    if (!u) throw new HttpError(404, 'User not found');
    return u;
  }

  guardLastAdmin(user) {
    // Somebody who was invited but has no password yet cannot log in, and neither can who is blocked.
    if (user.admin && !this.users.some((u) => u !== user && u.admin && stays(u))) throw new HttpError(409, 'At least one administrator must remain');
    this.guardLastServer(user);
  }

  guardLastServer(user) {
    if (this.isServer(user) && !this.users.some((u) => u !== user && this.isServer(u) && stays(u))) throw new HttpError(409, 'At least one user must be able to manage the server');
  }

  /** `check` gets the user as it will be, and throws if that may not be. */
  async update(id, body, { emailRequired = false, central, check } = {}) {
    const password = body.password ? await this.newPassword(body.password, this.get(id).username) : this.get(id) && null;
    // Nothing may wait from here on: what is checked has to be what is changed.
    const user = this.get(id);
    const patch = { ...this.fields(body), ...this.closing(body, user), email: this.email(body.email, user, emailRequired), ...central?.(user) };
    if (patch.admin === false && !patch.server) patch.server = undefined;
    check?.({ ...user, ...patch });
    this.checkServer({ ...user, ...patch });
    this.checkManager({ ...user, ...patch });
    if (patch.admin === false || patch.blocked || patch.until) this.guardLastAdmin(user);
    else if ('server' in patch && !patch.server) this.guardLastServer(user);
    // Administrators must be able to log in when the provider does not work.
    if (patch.admin && !user.password && !password && !user.invite) throw new HttpError(409, 'Give this user a password first. Administrators have to be able to log in without the provider');
    if (body.unlink === true) this.unlink(user, null, password || user.password);
    // The link went to the old address, or is not needed any more.
    if (password || patch.email !== user.email) for (const k of ['invite', 'reset']) delete user[k];
    Object.assign(user, patch, password && { password });
    if (body.reset2fa === true) {
      delete user.totp;
      delete user.passkeys;
    }
    if (password || body.reset2fa === true || !isOpen(user)) this.endSessions(id);
    this.store.flush();
    return user;
  }

  /** Removes the link with the account at the provider, and the logins through it except the session `keep`. */
  unlink(user, keep, password = user.password) {
    if (!password) throw new HttpError(409, 'Without a password this user could no longer log in. Set a password first, or delete the user');
    delete user.oidc;
    for (const [sid, s] of this.sessions) if (s.provider && s.userId === user.id && sid !== keep) this.sessions.delete(sid);
    this.store.flush();
  }

  remove(id) {
    const user = this.get(id);
    this.guardLastAdmin(user);
    this.store.data.users = this.users.filter((u) => u !== user);
    this.endSessions(id);
    this.store.flush();
    return user;
  }
}
