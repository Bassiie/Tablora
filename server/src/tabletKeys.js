import crypto from 'node:crypto';
import { HttpError } from './errors.js';
import { randomToken, safeEqual, sha256 } from './store.js';

const NONCE_MS = 60_000;
const SESSION_MS = 24 * 3600_000;

/**
 * Lets a tablet log in with a private key that cannot leave its security hardware, instead of with the token from its enrollment.
 * The tablet signs a nonce of ours and gets a token for a day, which it only keeps in memory. Once a tablet has a key, its enrollment token is
 * refused. The hash of that token stays, so the tablet can still get in after an older backup or an older version of the server was put back.
 */
export class TabletKeys {
  constructor(store) {
    Object.assign(this, { store, secret: crypto.randomBytes(32), used: new Map(), sessions: new Map() });
  }

  device(id) {
    return typeof id === 'string' && Object.hasOwn(this.store.data.devices, id) ? this.store.data.devices[id] : null;
  }

  mac(text) {
    return crypto.createHmac('sha256', this.secret).update(text).digest('base64url');
  }

  /** Nothing is stored for a nonce, so asking for many of them does no harm. `known` tells the tablet which way to log in. */
  challenge(id) {
    const body = `${Date.now()}.${randomToken(18)}`;
    return { nonce: `${body}.${this.mac(`${id}.${body}`)}`, known: !!this.device(id)?.key };
  }

  /** Checks the signature over a nonce of ours. Every nonce works once. */
  verify(purpose, id, key, nonce, signature) {
    this.prune();
    const [at, random, mac] = String(nonce).split('.');
    const fresh = Date.now() - Number(at) < NONCE_MS && safeEqual(mac, this.mac(`${id}.${at}.${random}`)) && !this.used.has(nonce);
    if (!fresh) return false;
    let ok = false;
    try {
      ok = crypto.verify('sha256', Buffer.from(`${purpose}\n${id}\n${nonce}`), key, Buffer.from(String(signature), 'base64'));
    } catch { /* not a signature */ }
    if (ok) this.used.set(nonce, Date.now() + NONCE_MS);
    return ok;
  }

  /** The first key of a tablet; it proves that it has the private key. */
  register(id, { key: der, nonce, signature } = {}) {
    const d = this.device(id);
    if (d.key) throw new HttpError(409, 'This tablet already has a key');
    let key;
    try {
      key = crypto.createPublicKey({ key: Buffer.from(String(der), 'base64'), format: 'der', type: 'spki' });
    } catch { /* below */ }
    if (key?.asymmetricKeyDetails?.namedCurve !== 'prime256v1' || !this.verify('tablora-key', id, key, nonce, signature)) throw new HttpError(400, 'Invalid key');
    d.key = key.export({ format: 'der', type: 'spki' }).toString('base64');
    this.store.audit(d.name, 'Tablet now logs in with its own key');
    this.store.flush();
  }

  login({ id, nonce, signature } = {}) {
    const d = this.device(id);
    const key = d?.key && crypto.createPublicKey({ key: Buffer.from(d.key, 'base64'), format: 'der', type: 'spki' });
    if (!key || !this.verify('tablora-session', id, key, nonce, signature)) throw new HttpError(401, 'Unknown tablet');
    const token = randomToken(32);
    this.sessions.set(sha256(token), { id, exp: Date.now() + SESSION_MS });
    return { token, seconds: SESSION_MS / 1000 };
  }

  /** Whether this token belongs to the tablet: from its last login or, without a key, from its enrollment. */
  accepts(d, token) {
    const hash = sha256(token);
    const s = this.sessions.get(hash);
    if (s) return s.id === d.id && s.exp > Date.now();
    return !d.key && safeEqual(hash, d.tokenHash);
  }

  prune(now = Date.now()) {
    for (const [k, exp] of this.used) if (exp < now) this.used.delete(k);
    for (const [k, s] of this.sessions) if (s.exp < now || !this.device(s.id)) this.sessions.delete(k);
  }
}
