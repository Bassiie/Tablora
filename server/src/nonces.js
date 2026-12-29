import crypto from 'node:crypto';
import { randomToken, safeEqual } from './store.js';

const NONCE_MS = 60_000;

/** Random texts for somebody to sign. Nothing is stored for a new one, so asking for many of them does no harm. Each works once, for one `scope`. */
export class Nonces {
  constructor(ms = NONCE_MS) {
    Object.assign(this, { ms, secret: crypto.randomBytes(32), used: new Map() });
  }

  mac(text) {
    return crypto.createHmac('sha256', this.secret).update(text).digest('base64url');
  }

  make(scope) {
    const body = `${Date.now()}.${randomToken(18)}`;
    return `${body}.${this.mac(`${scope}.${body}`)}`;
  }

  valid(scope, nonce) {
    const [at, random, mac] = String(nonce).split('.');
    return Date.now() - Number(at) < this.ms && safeEqual(mac, this.mac(`${scope}.${at}.${random}`)) && !this.used.has(nonce);
  }

  /** From now on this one is refused. */
  spend(nonce, now = Date.now()) {
    for (const [k, exp] of this.used) if (exp < now) this.used.delete(k);
    this.used.set(nonce, now + this.ms);
  }
}
