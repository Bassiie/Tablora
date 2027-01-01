import { randomToken, safeEqual, sha256 } from './store.js';
import { PERSONAL } from './auth.js';
import { HttpError } from './errors.js';
import { inRanges, isRanges } from './network.js';

const PREFIX = 'tablora_';
const DAY = 86400_000;
const MAX = 100;
/** How many days before the end there is an alert. The first one is not for a token that is short anyway. */
const WARN = [14, 2];

/** Everything that a token can reach, whatever its permissions. A new part of the server is closed for tokens until it is added here. */
const PATHS = /^\/(about|overview|devices|reports)(\/|$)/;

/** For a token or a service account. */
export function checkSystem({ permissions = [] }) {
  if (permissions.some((p) => PERSONAL.includes(p))) throw new HttpError(400, 'Only a user can manage tablets, profiles, groups and users');
}

/** From where a token works: addresses and ranges. An empty list is from everywhere. */
export function checkNetworks(list) {
  if (!isRanges(list)) throw new HttpError(400, 'Fill in addresses or ranges, such as 192.168.1.20 or 192.168.1.0/24');
  return [...new Set(list)];
}

export const expired = (t) => !!t.expiresAt && t.expiresAt <= Date.now();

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

/**
 * Tokens with which other systems use the API: { id, name, hash, permissions or role, devices, groups, networks, expiresAt, createdAt, createdBy, usedAt }.
 * A token of a service account also has its id in `account`. Then that account decides everything, and the token itself may do nothing.
 */
export class Tokens {
  constructor(store, auth, accounts) {
    Object.assign(this, { store, auth, accounts });
    this.onFail = () => {}; // (token, ip, last): an attempt with an expired token, or an unknown one; `last` as in Auth
    this.onElsewhere = () => {}; // (token, ip): a good token from an address where it may not be used
  }

  get list() {
    return this.store.data.tokens;
  }

  /** Those of one service account, or without it those that stand on their own. */
  view(account) {
    return this.list.filter((t) => t.account === account).map(({ hash, ...t }) => ({ ...t, expired: expired(t) }));
  }

  /** The only moment that the token itself is known. `days` is how long it is valid; null is forever. */
  create({ name, days, role, permissions, devices = [], groups = [], networks = [] }, by, account) {
    const clean = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) throw new HttpError(400, 'The name cannot be empty');
    if (clean.length > 60) throw new HttpError(400, 'The name can be at most 60 characters');
    if (this.list.some((t) => t.account === account?.id && t.name.toLowerCase() === clean.toLowerCase())) throw new HttpError(409, 'This name already exists');
    if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650)) throw new HttpError(400, 'Choose how long the token is valid, from 1 to 3650 days');
    if (this.list.length >= MAX) throw new HttpError(409, 'There can be at most {max} API tokens', { params: { max: MAX } });
    // Only these fields: a token is never an administrator.
    const access = account ? { account: account.id, devices: [], groups: [] } : { ...this.auth.fields({ role, permissions, devices, groups }), networks: checkNetworks(networks) };
    checkSystem(access);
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

  /** What a token may do, in the form of a user. Looked up every time, so a change applies right away. Null if it does not work any more. */
  identity(t) {
    if (!t || expired(t)) return null;
    const a = t.account ? this.accounts.list.find((x) => x.id === t.account) : t;
    if (!a || (t.account && !a.enabled)) return null;
    // A user name cannot have brackets, so in the log nobody can take a token for a user.
    return {
      id: t.account ? `account ${a.id}` : `token ${t.id}`, tokenId: t.id, username: `${a.name} (API)`, token: true, admin: false,
      role: a.role, permissions: a.permissions, devices: a.devices, groups: a.groups, networks: a.networks || [], language: 'en',
    };
  }

  /** Tokens that end soon, each once per moment in WARN: { name, days }. */
  ending(now = Date.now()) {
    return this.list.flatMap((t) => {
      const left = (t.expiresAt - now) / DAY;
      const step = WARN.findLast((d) => left <= d);
      if (!t.expiresAt || left <= 0 || !step || (t.warned && t.warned <= step) || !this.identity(t)) return [];
      if (step === WARN[0] && t.expiresAt - t.createdAt <= 2 * step * DAY) return [];
      t.warned = step;
      this.store.save();
      return [{ name: this.nameOf(t), days: Math.ceil(left) }];
    });
  }

  byId(id) {
    return this.identity(this.list.find((t) => t.id === id));
  }

  /** The name for the log, with that of the service account. */
  nameOf(t) {
    const a = t.account && this.accounts.list.find((x) => x.id === t.account);
    return a ? `${a.name}: ${t.name}` : t.name;
  }

  /**
   * The token of this request in the form of a user, or null if it has none. A proxy can add an Authorization header of its own, so only what
   * looks like our token counts. A wrong one is refused, also if there is a session as well.
   */
  user(req) {
    const user = this.check(req.headers.authorization, req.ip);
    if (user && !PATHS.test(req.path)) throw new HttpError(403, 'Not possible with an API token');
    return user;
  }

  check(header, ip) {
    const [, sent] = /^Bearer +(tablora_.*)$/i.exec(header || '') || [];
    if (!sent) return null;
    const key = `token ${ip}`;
    const last = this.auth.byAddress.hit(key);
    const hash = sha256(sent);
    let t = null;
    for (const x of this.list) if (safeEqual(x.hash, hash)) t = x; // always all of them, so the time tells nothing
    if (!t || expired(t)) {
      this.onFail(t, ip, last);
      throw t ? new HttpError(401, 'This API token has expired') : new HttpError(401, 'Unknown API token');
    }
    this.auth.byAddress.clear(key);
    const user = this.identity(t);
    // The token is right, so this is no attempt to guess one.
    if (!user) throw new HttpError(403, 'This service account is switched off');
    if (user.networks.length && !inRanges(ip, user.networks)) {
      this.onElsewhere(t, ip);
      throw new HttpError(403, 'This token cannot be used from this address');
    }
    if (Date.now() - (t.usedAt || 0) > 60_000) {
      t.usedAt = Date.now();
      this.store.save();
    }
    return user;
  }
}
