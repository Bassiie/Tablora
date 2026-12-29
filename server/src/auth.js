import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { randomToken, sha256 } from './store.js';
import { HttpError } from './errors.js';
import { checkGroups } from './groups.js';
import { checkTotp, newSecret } from './totp.js';

const scrypt = promisify(crypto.scrypt);
export const RESET_FILE = 'reset.json';
const SESSION_MS = 7 * 24 * 3600 * 1000;
const MAX_FAILS = 8;
const BLOCK_MS = 5 * 60 * 1000;

/** Permissions per user. Viewing assigned tablets is always allowed; the rest is granted separately. */
export const PERMISSIONS = {
  control: 'Control: screen, volume, messages, reload, restart',
  remote: 'View and control the screen remotely',
  files: 'Manage files',
  apps: 'Open, install and uninstall apps',
  config: 'Change settings, including the PIN, and run diagnostics',
  location: 'See where tablets are and were',
};

export async function hash(password, salt = crypto.randomBytes(16).toString('base64url')) {
  return `${salt}:${(await scrypt(password, salt, 32)).toString('base64url')}`;
}
async function verify(password, stored) {
  const [a, b] = [Buffer.from(await hash(password, stored.split(':')[0])), Buffer.from(stored)];
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** What a user may do, apart from administrators: the role decides if there is one. A role that no longer exists grants nothing. */
export const permissionsOf = (user, roles) => (user.role ? roles.find((r) => r.id === user.role)?.permissions || [] : user.permissions);

export class Auth {
  constructor(store) {
    this.store = store;
    this.sessions = new Map(); // sid -> { userId, exp }
    this.fails = new Map();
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
    this.dummy = await hash(randomToken());
    await this.applyReset();
    if (this.users.length || !password) return;
    this.users.push({ id: randomToken(9), username: 'admin', password: await hash(password), admin: true, permissions: [], devices: 'all' });
    this.store.flush();
  }

  /** Written by reset.js, for people who cannot log in any more. */
  async applyReset() {
    const file = path.join(this.store.dir, RESET_FILE);
    if (!fs.existsSync(file)) return;
    const { username, password } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const user = this.users.find((u) => u.username === username);
    if (user) {
      Object.assign(user, { password, admin: true });
      delete user.totp; // also the way back when the phone is lost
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

  get needsSetup() {
    return !this.users.length;
  }

  /** The first administrator, created on the setup page. */
  async first({ username, password }) {
    if (!this.needsSetup || this.creating) throw new HttpError(409, 'This server has already been set up');
    this.creating = true;
    try {
      return await this.create({ username, password, admin: true, devices: 'all' });
    } finally {
      this.creating = false;
    }
  }

  view({ password, totp, ...u }) {
    return { ...u, permissions: permissionsOf(u, this.roles), twofa: !!totp };
  }

  async login(ip, username, password, code) {
    const f = this.fails.get(ip);
    const recent = f && Date.now() - f.at < BLOCK_MS;
    if (recent && f.count >= MAX_FAILS) throw new HttpError(429, 'Too many attempts, try again in 5 minutes');
    // Count right away, so parallel attempts cannot get around the limit.
    this.fails.set(ip, { count: recent ? f.count + 1 : 1, at: Date.now() });
    const user = this.users.find((u) => u.username === String(username).trim().toLowerCase());
    const ok = await verify(String(password ?? '').slice(0, 200), user?.password || this.dummy);
    if (!user || !ok) throw new HttpError(401, 'Incorrect user name or password');
    if (user.totp) {
      if (!code) throw new HttpError(401, 'Enter the code from your authenticator app', { needCode: true });
      if (!this.checkCode(user, code)) throw new HttpError(401, 'The code is incorrect or was already used', { needCode: true });
    }
    this.fails.delete(ip);
    return this.session(user);
  }

  session(user) {
    const sid = randomToken(32);
    this.sessions.set(sid, { userId: user.id, exp: Date.now() + SESSION_MS });
    return { sid, user, maxAge: SESSION_MS };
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

  async confirm(user, password) {
    if (!(await verify(String(password ?? '').slice(0, 200), user.password))) throw new HttpError(400, 'The password is incorrect');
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
    if (!s) return null;
    if (s.exp < Date.now()) {
      this.sessions.delete(sid);
      return null;
    }
    return this.users.find((u) => u.id === s.userId) || null;
  }

  endSessions(userId, keep) {
    for (const [sid, s] of this.sessions) if (s.userId === userId && sid !== keep) this.sessions.delete(sid);
  }

  async newPassword(pw) {
    if (typeof pw !== 'string' || pw.length < 8 || pw.length > 200) throw new HttpError(400, 'Choose a password of at least 8 characters');
    return hash(pw);
  }

  async changeOwn(user, sid, current, next) {
    if (!(await verify(String(current ?? '').slice(0, 200), user.password))) throw new HttpError(400, 'The current password is incorrect');
    user.password = await this.newPassword(next);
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
    Object.assign(r, next);
    if (!id) this.roles.push(r);
    this.store.flush();
    return r;
  }

  removeRole(id) {
    const r = this.getRole(id);
    const users = this.users.filter((u) => u.role === id);
    if (users.length) throw new HttpError(409, 'Still in use by {names}', { params: { names: users.map((u) => u.username).join(', ') } });
    this.store.data.roles = this.roles.filter((x) => x !== r);
    this.store.flush();
    return r;
  }

  fields({ admin, role, permissions, devices, groups }) {
    const out = {};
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

  async create(body) {
    const username = String(body.username || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{2,40}$/.test(username)) throw new HttpError(400, 'User name: 2 to 40 letters, digits, dots or dashes');
    const user = { id: randomToken(9), username, admin: false, permissions: [], devices: [], groups: [], ...this.fields(body), password: await this.newPassword(body.password) };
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
    if (user.admin && this.users.filter((u) => u.admin).length === 1) throw new HttpError(409, 'At least one administrator must remain');
  }

  async update(id, body) {
    const user = this.get(id);
    const patch = this.fields(body);
    const password = body.password ? await this.newPassword(body.password) : null;
    if (patch.admin === false) this.guardLastAdmin(user);
    Object.assign(user, patch, password && { password });
    if (body.reset2fa === true) delete user.totp;
    if (password || body.reset2fa === true) this.endSessions(id);
    this.store.flush();
    return user;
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
