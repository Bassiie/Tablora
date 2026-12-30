import { randomToken, safeEqual, sha256 } from './store.js';
import { HttpError } from './errors.js';

const PREFIX = 'tablora_';
const DAY = 86400_000;
const MAX = 100;
/** Everything that a token can reach, whatever its permissions. A new part of the server is closed for tokens until it is added here. */
const PATHS = /^\/(about|overview|devices|reports)(\/|$)/;

const expired = (t) => !!t.expiresAt && t.expiresAt <= Date.now();

/**
 * For restoring a backup: a token in it may have been revoked or replaced since. So only a token that is valid on this server right now stays,
 * as it is now. Returns the names of the others.
 */
export function keepTokens(db, current) {
  const old = Array.isArray(db.tokens) ? db.tokens : [];
  const now = (t) => current.tokens.find((x) => x.id === t?.id && x.hash === t.hash);
  db.tokens = [...new Set(old.map(now).filter(Boolean))];
  return old.filter((t) => !now(t)).map((t) => String(t?.name));
}

/** Tokens with which other systems use the API: { id, name, hash, permissions or role, devices, groups, expiresAt, createdAt, createdBy, usedAt }. */
export class Tokens {
  constructor(store, auth) {
    Object.assign(this, { store, auth });
    this.onFail = () => {}; // (token, ip, last): an attempt with an expired token, or an unknown one; `last` as in Auth
  }

  get list() {
    return this.store.data.tokens;
  }

  view() {
    return this.list.map(({ hash, ...t }) => ({ ...t, expired: expired(t) }));
  }

  /** The only moment that the token itself is known. `days` is how long it is valid; null is forever. */
  create({ name, days, role, permissions, devices = [], groups = [] }, by) {
    const clean = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) throw new HttpError(400, 'The name cannot be empty');
    if (clean.length > 60) throw new HttpError(400, 'The name can be at most 60 characters');
    if (this.list.some((t) => t.name.toLowerCase() === clean.toLowerCase())) throw new HttpError(409, 'This name already exists');
    if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650)) throw new HttpError(400, 'Choose how long the token is valid, from 1 to 3650 days');
    if (this.list.length >= MAX) throw new HttpError(409, 'There can be at most {max} API tokens', { params: { max: MAX } });
    // Only these fields: a token is never an administrator.
    const access = this.auth.fields({ role, permissions, devices, groups });
    const token = PREFIX + randomToken(32);
    const t = {
      id: randomToken(6), name: clean, hash: sha256(token), permissions: [], ...access,
      expiresAt: days === null ? null : Date.now() + days * DAY, createdAt: Date.now(), createdBy: by, usedAt: null,
    };
    this.list.push(t);
    this.store.flush();
    return { id: t.id, name: t.name, token };
  }

  remove(id) {
    const t = this.list.find((x) => x.id === id);
    if (!t) throw new HttpError(404, 'API token not found');
    this.store.data.tokens = this.list.filter((x) => x !== t);
    this.store.flush();
    return t;
  }

  /**
   * The token of this request in the form of a user, or null if it has none. A proxy can add an Authorization header of its own, so only what
   * looks like our token counts. A wrong one is refused, also if there is a session as well.
   */
  user(req) {
    const [, sent] = /^Bearer +(tablora_.*)$/i.exec(req.headers.authorization || '') || [];
    if (!sent) return null;
    const key = `token ${req.ip}`;
    const last = this.auth.byAddress.hit(key);
    const hash = sha256(sent);
    let t = null;
    for (const x of this.list) if (safeEqual(x.hash, hash)) t = x; // always all of them, so the time tells nothing
    if (!t || expired(t)) {
      this.onFail(t, req.ip, last);
      throw t ? new HttpError(401, 'This API token has expired') : new HttpError(401, 'Unknown API token');
    }
    this.auth.byAddress.clear(key);
    if (!PATHS.test(req.path)) throw new HttpError(403, 'Not possible with an API token');
    if (Date.now() - (t.usedAt || 0) > 60_000) {
      t.usedAt = Date.now();
      this.store.save();
    }
    // A user name cannot have brackets, so in the log nobody can take a token for a user.
    return { id: `token ${t.id}`, username: `${t.name} (API)`, token: true, admin: false, role: t.role, permissions: t.permissions, devices: t.devices, groups: t.groups, language: 'en' };
  }
}
