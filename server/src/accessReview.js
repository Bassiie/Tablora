import { isOpen, permissionsOf } from './auth.js';
import { expired } from './tokens.js';

const DAY = 86400_000;
/** Short names of the permissions, as on the page with users. */
const SHORT = { control: 'Control', remote: 'Screen', files: 'Files', apps: 'Apps', config: 'Settings', location: 'Location', usage: 'Usage', manage: 'Tablet management', users: 'User management' };
const say = (msg, params) => ({ msg, ...(params && { params }) });

export const COLUMNS = [
  { msg: 'Name' }, { msg: 'Kind' }, { msg: 'Organization' }, { msg: 'Permissions' }, { msg: 'Tablets' }, { msg: 'Two-factor authentication' }, { msg: 'Last used', time: true }, { msg: 'State' },
];

/** Who can do what: users, service accounts and API tokens, and which of them nobody uses any more. */
export class AccessReview {
  /** `organizations` is only there for the main organization, `organization` only for another one. */
  constructor({ store, auth, tokens, accounts, settings, organizations, organization }) {
    Object.assign(this, { store, auth, tokens, accounts, settings, organizations, organization });
  }

  get days() {
    return this.settings.all.unused.days;
  }

  /** For how many days nothing was heard of this account, if that is too long. An account from before this was kept only counts after its next login. */
  idle(last) {
    const days = last && Math.floor((Date.now() - last) / DAY);
    return this.days && days >= this.days ? days : 0;
  }

  state(last) {
    const days = this.idle(last);
    return days ? say('Not used for {count} days', { count: days }) : say(last ? 'Active' : 'Not used since this is kept');
  }

  rights({ admin, server, ...user }) {
    if (admin) return say(server ? 'Everything, and the server' : 'Everything');
    const list = permissionsOf(user, this.auth.roles);
    return list.length ? list.map((p) => say(SHORT[p])) : say('View only');
  }

  /** Names of groups and tablets are of the administrators themselves, so they stay as they are. */
  tablets({ admin, devices, groups = [] }) {
    if (admin || devices === 'all') return say('All');
    const { data } = this.store;
    const names = [...data.groups.filter((g) => groups.includes(g.id)), ...devices.map((id) => data.devices[id]).filter(Boolean)].map((x) => x.name);
    return names.length ? names.join(', ') : say('None');
  }

  factor(u) {
    const list = [u.totp && say('Authenticator app'), u.passkeys?.length && say('Passkey'), u.oidc && say('Through the provider')].filter(Boolean);
    return list.length ? list : say('No');
  }

  userState(u) {
    if (u.blocked) return say('Blocked');
    if (!isOpen(u)) return say('Access ended');
    return !u.password && !u.oidc ? say('Invited') : this.state(u.loginAt || u.createdAt);
  }

  /** What an administrator may see. The access to other organizations is only for who manages the server; what is in those stays closed. */
  rows(viewer) {
    const { organizations, organization, accounts, tokens } = this;
    const here = organization ? organization.name : say('Main organization');
    const rows = [];
    for (const u of this.auth.users) {
      const rest = [this.factor(u), u.loginAt || null, this.userState(u)];
      if (!organizations?.manageOnly || u.admin) rows.push([u.username, say('User'), here, this.rights(u), this.tablets(u), ...rest]);
      if (!organizations || !this.auth.isServer(viewer)) continue;
      for (const r of organizations.list) {
        const access = organizations.central.access(u, r.id);
        if (access) rows.push([u.username, say('User'), r.name, this.rights({ ...access, devices: 'all' }), say('All'), ...rest]);
      }
    }
    for (const u of organization?.central.users() || []) rows.push([u.username, say('User of the server'), here, this.rights({ ...u, server: false, devices: 'all' }), say('All'), null, null, say(u.closed ? 'Blocked' : 'Active')]);
    for (const a of accounts.list) {
      const own = tokens.list.filter((t) => t.account === a.id);
      const last = Math.max(0, ...own.map((t) => t.usedAt || 0));
      rows.push([a.name, say('Service account'), here, this.rights({ ...a, token: true }), this.tablets(a), null, last || null, a.enabled ? this.state(last || a.createdAt) : say('Off')]);
    }
    for (const t of tokens.list) if (!t.account) rows.push([t.name, say('API token'), here, this.rights({ ...t, token: true }), this.tablets(t), null, t.usedAt, expired(t) ? say('Expired') : this.state(t.usedAt || t.createdAt)]);
    return rows;
  }

  /** Accounts that were not used for too long since the last time this was asked: { name, days }. Each is only reported again after it was used. */
  forgotten() {
    const found = [];
    const look = (x, name, last, counts) => {
      const days = counts ? this.idle(last) : 0;
      if (!days === !x.unused) return;
      if (days) found.push({ name, days });
      if (days) x.unused = true;
      else delete x.unused;
      this.store.save();
    };
    for (const u of this.auth.users) look(u, u.username, u.loginAt || u.createdAt, isOpen(u) && (u.password || u.oidc));
    for (const t of this.tokens.list) look(t, this.tokens.nameOf(t), t.usedAt || t.createdAt, !!this.tokens.identity(t));
    return found;
  }
}
