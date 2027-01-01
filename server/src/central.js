import { PERMISSIONS, isOpen } from './auth.js';
import { HttpError } from './errors.js';
import { pathOf } from './organizations.js';

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** How a user of the server is called in another organization. Its own users cannot have a space in their name, so these never look the same. */
const nameOf = (user) => `${user.username} (server)`;

/** All access that a user was given: per organization, and to every one. */
const given = (user) => [...Object.values(user.organizations || {}), ...(user.everywhere ? [user.everywhere] : [])];

/**
 * For restoring a backup of the server: access that was taken away since then does not come back. A user keeps the access of now, and somebody who was
 * deleted since does not get it again. The roles that this access uses stay as they are now, and the rules for a login provider do not reach further.
 */
export function keepAccess(db, current) {
  const used = new Set();
  for (const u of Array.isArray(db.users) ? db.users : []) {
    if (!u) continue;
    const now = current.users.find((x) => x.id === u.id);
    for (const k of ['organizations', 'everywhere']) {
      if (now?.[k]) u[k] = now[k];
      else delete u[k];
    }
    for (const { role } of given(u)) if (role) used.add(role);
  }
  const rules = Array.isArray(db.system?.oidc?.rules) ? db.system.oidc.rules : [];
  for (const rule of rules) {
    if (!rule?.organizations) continue;
    if (rule.organizations !== 'all' && !Array.isArray(rule.organizations)) rule.organizations = [];
    const may = current.system?.oidc?.rules?.find((x) => x.value === rule.value && x.role === rule.role)?.organizations || [];
    if (may !== 'all') rule.organizations = rule.organizations === 'all' ? may : rule.organizations.filter((id) => may.includes(id));
    if (rule.organizations.length) used.add(rule.role);
  }
  const keep = current.roles.filter((x) => used.has(x.id));
  if (keep.length) db.roles = [...(Array.isArray(db.roles) ? db.roles : []).filter((x) => !keep.some((k) => k.id === x?.id)), ...keep];
}

/**
 * Users of the server who may also work in other organizations, with one account: { <id of the organization>: access } in `organizations` of the user, and
 * the access to all others, future ones included, in `everywhere`. Access is { admin, permissions }, or { role } with a role of the main organization, or
 * { none: true } for an exception to `everywhere`. It is always about all tablets, because the administrators of the server do not see which tablets,
 * groups and roles there are.
 * The account and its sessions are only in the main organization. An organization asks here who belongs to a session, every time again.
 */
export class Central {
  constructor(organizations) {
    this.organizations = organizations;
  }

  get auth() {
    return this.organizations.main.auth;
  }

  /** What a user may do in the organization `id` now: { admin, permissions }, or null without access. */
  access(user, id) {
    const a = user.organizations?.[id] || user.everywhere;
    if (!a || a.none) return null;
    return { admin: !!a.admin, permissions: a.role ? this.auth.roles.find((x) => x.id === a.role)?.permissions || [] : a.permissions };
  }

  /** The access to every organization, to compare later; see report. */
  snapshot(user) {
    return Object.fromEntries(this.organizations.list.map((r) => [r.id, this.access(user, r.id)]).filter(([, a]) => a));
  }

  /** The users whose access to other organizations comes from a role. */
  usersOf(role) {
    return this.auth.users.filter((u) => given(u).some((a) => a.role === role));
  }

  /** Whether changing a role changes what somebody may do in another organization. Then it is only for who manages the server. */
  reaches(role) {
    return this.usersOf(role).length > 0 || this.organizations.main.settings.all.oidc.rules.some((x) => x.role === role && x.organizations?.length);
  }

  /** The user of a session as the organization `id` sees it, or null without access. It has nothing secret, and changes in it are not stored. */
  user(id, sid) {
    const user = this.auth.user(sid);
    const access = user && this.access(user, id);
    if (!access) return null;
    return {
      id: `central ${user.id}`, central: user.id, username: nameOf(user), admin: access.admin, permissions: access.permissions, devices: 'all', groups: [],
      language: user.language, grid: user.grid, password: !!user.password, totp: !!user.totp, passkeys: user.passkeys, oidc: user.oidc && { name: user.oidc.name },
    };
  }

  /** Whether an organization where this user may work asks for two-factor authentication. */
  wants2fa(user) {
    return this.organizations.list.some((r) => this.access(user, r.id) && this.organizations.running.get(r.id)?.settings.all.require2fa);
  }

  /** What an organization gets to know. */
  about(id) {
    const { main } = this.organizations;
    return {
      user: (sid) => this.user(id, sid),
      session: (sid) => (this.user(id, sid) ? this.auth.sessions.get(sid) : undefined),
      /** Logging in at the address of the organization with an account of the server. Null if that has no access here, and then the answer is that of an unknown user. */
      login: (ip, username, ...rest) => {
        const name = String(username).trim().toLowerCase();
        return this.auth.users.some((u) => u.username === name && this.access(u, id)) ? this.auth.login(ip, name, ...rest) : null;
      },
      passkey: (ip, credential, nonces, known) => {
        const found = this.auth.passkeys.find(credential?.id);
        return found && this.access(found.user, id) ? this.auth.loginWithPasskey(ip, credential, nonces, known) : null;
      },
      loggedIn: (user, action, ip) => main.store.audit(user.username, action, ip),
      /** Whether the account itself may be used from this address. */
      mayFrom: (user, ip) => main.mayFrom(this.auth.get(user.central), ip),
      endSession: (sid) => this.auth.sessions.delete(sid),
      tell: (...args) => main.notices.tell(...args),
      places: (user) => this.places(this.auth.get(user.central)),
      users: () => this.auth.users.filter((u) => this.access(u, id)).map((u) => ({ id: u.id, username: nameOf(u), ...this.access(u, id), ...(!isOpen(u) && { closed: true }) })),
      /** Somebody at the address of the organization forgot the password; see Invitations. */
      forgot: (ip, name) => main.invitations.forgot(ip, name, (u) => !!this.access(u, id)),
      get require2fa() { return main.settings.all.require2fa; },
      get provider() { return main.oidc.name; },
    };
  }

  /** Where this user can work, for the menu: { name, path }. Without a name it is the main organization, if there is something for this user in it. */
  places(user) {
    const home = user.admin || (!this.organizations.manageOnly && (user.devices === 'all' || user.devices.length > 0 || user.groups?.length > 0));
    const open = this.organizations.list.filter((r) => this.access(user, r.id) && this.organizations.running.has(r.id));
    return [...(home ? [{ name: null, path: '', ...(this.organizations.manageOnly && { manageOnly: true }) }] : []), ...open.map((r) => ({ name: r.name, path: pathOf(r) }))];
  }

  /** Checks what somebody filled in as access. */
  check(access) {
    const { admin = false, permissions = [], role, none } = access && typeof access === 'object' ? access : { admin: null };
    if (none === true) return { none: true };
    if (role !== undefined) return { role: this.auth.getRole(role).id };
    if (typeof admin !== 'boolean' || !Array.isArray(permissions) || !permissions.every((p) => Object.hasOwn(PERMISSIONS, p))) throw new HttpError(400, 'Unknown permission');
    return { admin, permissions: admin ? [] : [...new Set(permissions)] };
  }

  /** The access of a user after a change; null takes one away, and what is not mentioned stays. */
  clean(wanted, old = {}) {
    if (!wanted || typeof wanted !== 'object' || Array.isArray(wanted)) throw new HttpError(400, 'Invalid request');
    const next = { ...old };
    for (const [id, access] of Object.entries(wanted)) {
      if (access === null) {
        delete next[id];
        continue;
      }
      const { name } = this.organizations.get(id);
      const made = this.check(access);
      if (same(made, old[id])) continue;
      // Its log has to show it.
      if (!this.organizations.running.has(id)) throw new HttpError(409, 'The organization {name} is not open now', { params: { name } });
      next[id] = made;
    }
    return Object.keys(next).length ? next : undefined;
  }

  /** The access to all organizations without one of their own; null takes it away. */
  cleanEverywhere(access) {
    const made = access === null ? undefined : this.check(access);
    return made?.none ? undefined : made;
  }

  /** Writes in the log of each organization what changed for it; `by` is the administrator of the server. `before` and `after` are snapshots. */
  report(by, user, before, after) {
    for (const r of this.organizations.list) {
      const { id } = r;
      if (same(before[id], after[id])) continue;
      const action = !before[id] ? 'Gave a user of the server access' : !after[id] ? 'Took away the access of a user of the server' : 'Changed the access of a user of the server';
      const line = [nameOf(by), action, nameOf(user)];
      const app = this.organizations.running.get(id);
      if (app) app.store.audit(...line);
      // Suspended, or it could not be opened: its log gets it later. What is too old then falls off.
      else r.unlogged = [...(r.unlogged || []), line].slice(-200);
    }
  }

  /** An organization was opened. */
  opened(r) {
    if (!r.unlogged) return;
    for (const line of r.unlogged) this.organizations.running.get(r.id).store.audit(...line);
    delete r.unlogged;
    this.organizations.main.store.flush();
  }

  /** An organization is gone. */
  forget(id) {
    for (const u of this.auth.users) {
      if (!u.organizations?.[id]) continue;
      const { [id]: gone, ...rest } = u.organizations;
      u.organizations = Object.keys(rest).length ? rest : undefined;
    }
    for (const rule of this.organizations.main.store.data.system?.oidc?.rules || []) {
      if (Array.isArray(rule.organizations)) rule.organizations = rule.organizations.filter((x) => x !== id);
    }
  }

  /** How many users of the server can work in an organization, and whether one of them is an administrator who can log in. */
  count(id) {
    const users = this.auth.users.filter((u) => this.access(u, id));
    return { central: users.length, managed: users.some((u) => this.access(u, id).admin && isOpen(u) && (u.password || u.oidc)) };
  }
}
