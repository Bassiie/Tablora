import { randomToken } from './store.js';
import { HttpError } from './errors.js';
import { checkNetworks } from './tokens.js';

const MAX = 100;

/**
 * For restoring a backup: an account that still exists stays as it is now, because it can have fewer permissions or be switched off since. One that was
 * deleted comes back switched off. Its tokens do not come back; see keepTokens.
 */
export function keepAccounts(db, current) {
  const old = Array.isArray(db.accounts) ? db.accounts : [];
  db.accounts = old.map((a) => current.accounts.find((x) => x.id === a?.id) || { ...a, enabled: false });
}

/**
 * Service accounts, for other systems such as Home Assistant: { id, name, enabled, permissions or role, devices, groups, networks, createdAt, createdBy }.
 * These are not users: they have no password and no session, so nobody can log in to the web UI with one. They only work through their tokens; see Tokens.
 */
export class Accounts {
  constructor(store, auth) {
    Object.assign(this, { store, auth });
  }

  get list() {
    return this.store.data.accounts;
  }

  get(id) {
    const a = this.list.find((x) => x.id === id);
    if (!a) throw new HttpError(404, 'Service account not found');
    return a;
  }

  /** Creates an account, or changes only what is in the body. */
  save(id, { name, enabled, role, permissions, devices, groups, networks }, by) {
    const a = id ? this.get(id) : { id: randomToken(6), enabled: true, permissions: [], devices: [], groups: [], createdAt: Date.now(), createdBy: by };
    // Only these fields: a service account is never an administrator.
    const next = this.auth.fields({ role, permissions, devices, groups });
    if (next.permissions?.includes('manage')) throw new HttpError(400, 'Only a user can manage tablets, profiles and groups');
    if (name !== undefined || !id) {
      next.name = String(name ?? '').replace(/\s+/g, ' ').trim();
      if (!next.name) throw new HttpError(400, 'The name cannot be empty');
      if (next.name.length > 60) throw new HttpError(400, 'The name can be at most 60 characters');
      if (this.list.some((x) => x !== a && x.name.toLowerCase() === next.name.toLowerCase())) throw new HttpError(409, 'This name already exists');
    }
    if (networks !== undefined) next.networks = checkNetworks(networks);
    if (enabled !== undefined) {
      if (typeof enabled !== 'boolean') throw new HttpError(400, 'Invalid settings');
      next.enabled = enabled;
    }
    if (!id && this.list.length >= MAX) throw new HttpError(409, 'There can be at most {max} service accounts', { params: { max: MAX } });
    Object.assign(a, next);
    if (!id) this.list.push(a);
    this.store.flush();
    return a;
  }

  /** Its tokens go with it. */
  remove(id) {
    const a = this.get(id);
    this.store.data.accounts = this.list.filter((x) => x !== a);
    this.store.data.tokens = this.store.data.tokens.filter((t) => t.account !== id);
    this.store.flush();
    return a;
  }
}
