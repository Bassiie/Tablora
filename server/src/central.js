import { PERMISSIONS, isOpen } from './auth.js';
import { HttpError } from './errors.js';
import { pathOf } from './organizations.js';

const list = (user) => Object.entries(user.organizations || {});
/** How a user of the server is called in another organization. Its own users cannot have a space in their name, so these never look the same. */
const nameOf = (user) => `${user.username} (server)`;

/**
 * For restoring a backup of the server: access that was taken away since then does not come back. A user keeps the access of now, and somebody who was
 * deleted since does not get it again.
 */
export function keepAccess(db, current) {
  for (const u of Array.isArray(db.users) ? db.users : []) {
    if (!u) continue;
    const now = current.users.find((x) => x.id === u.id)?.organizations;
    if (now) u.organizations = now;
    else delete u.organizations;
  }
}

/**
 * Users of the server who may also work in other organizations, with one account: { <id of the organization>: { admin, permissions } } in `organizations`
 * of the user. It is always about all tablets, because the administrators of the server do not see which tablets, groups and roles there are.
 * The account and its sessions are only in the main organization. An organization asks here who belongs to a session, every time again.
 */
export class Central {
  constructor(organizations) {
    this.organizations = organizations;
  }

  get auth() {
    return this.organizations.main.auth;
  }

  /** The user of a session as the organization `id` sees it, or null without access. It has nothing secret, and changes in it are not stored. */
  user(id, sid) {
    const user = this.auth.user(sid);
    const access = list(user || {}).find(([x]) => x === id)?.[1];
    if (!access) return null;
    return {
      id: `central ${user.id}`, central: user.id, username: nameOf(user), admin: access.admin, permissions: access.permissions, devices: 'all', groups: [],
      language: user.language, grid: user.grid, password: !!user.password, totp: !!user.totp, passkeys: user.passkeys, oidc: user.oidc && { name: user.oidc.name },
    };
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
        return this.auth.users.some((u) => u.username === name && u.organizations?.[id]) ? this.auth.login(ip, name, ...rest) : null;
      },
      passkey: (ip, credential, nonces) => (this.auth.passkeys.find(credential?.id)?.user.organizations?.[id] ? this.auth.loginWithPasskey(ip, credential, nonces) : null),
      loggedIn: (user, action, ip) => main.store.audit(user.username, action, ip),
      places: (user) => this.places(this.auth.get(user.central)),
      users: () => this.auth.users.filter((u) => u.organizations?.[id]).map((u) => ({ id: u.id, username: nameOf(u), ...u.organizations[id], ...(!isOpen(u) && { closed: true }) })),
      /** Somebody at the address of the organization forgot the password; see Invitations. */
      forgot: (ip, name) => main.invitations.forgot(ip, name, (u) => !!u.organizations?.[id]),
      get require2fa() { return main.settings.all.require2fa; },
      get provider() { return main.oidc.name; },
    };
  }

  /** Where this user can work, for the menu: { name, path }. Without a name it is the main organization, if there is something for this user in it. */
  places(user) {
    const home = user.admin || (!this.organizations.manageOnly && (user.devices === 'all' || user.devices.length > 0 || user.groups?.length > 0));
    const open = this.organizations.list.filter((r) => user.organizations?.[r.id] && this.organizations.running.has(r.id));
    return [...(home ? [{ name: null, path: '', ...(this.organizations.manageOnly && { manageOnly: true }) }] : []), ...open.map((r) => ({ name: r.name, path: pathOf(r) }))];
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
      const { admin = false, permissions = [] } = access;
      if (typeof admin !== 'boolean' || !Array.isArray(permissions) || !permissions.every((p) => Object.hasOwn(PERMISSIONS, p))) throw new HttpError(400, 'Unknown permission');
      const made = { admin, permissions: admin ? [] : [...new Set(permissions)] };
      if (JSON.stringify(made) === JSON.stringify(old[id])) continue;
      // Its log has to show it.
      if (!this.organizations.running.has(id)) throw new HttpError(409, 'The organization {name} is not open now', { params: { name } });
      next[id] = made;
    }
    return Object.keys(next).length ? next : undefined;
  }

  /** Writes in the log of each organization what changed for it; `by` is the administrator of the server. */
  report(by, user, before = {}, after = {}) {
    for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (JSON.stringify(before[id]) === JSON.stringify(after[id])) continue;
      const action = !before[id] ? 'Gave a user of the server access' : !after[id] ? 'Took away the access of a user of the server' : 'Changed the access of a user of the server';
      this.organizations.running.get(id)?.store.audit(nameOf(by), action, nameOf(user));
    }
  }

  /** An organization is gone. */
  forget(id) {
    for (const u of this.auth.users) {
      if (!u.organizations?.[id]) continue;
      const { [id]: gone, ...rest } = u.organizations;
      u.organizations = Object.keys(rest).length ? rest : undefined;
    }
  }

  /** How many users of the server can work in an organization, and whether one of them is an administrator who can log in. */
  count(id) {
    const users = this.auth.users.filter((u) => u.organizations?.[id]);
    return { central: users.length, managed: users.some((u) => u.organizations[id].admin && isOpen(u) && (u.password || u.oidc)) };
  }
}
