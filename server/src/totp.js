import crypto from 'node:crypto';

const ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function newSecret() {
  return [...crypto.randomBytes(32)].map((b) => ABC[b & 31]).join('');
}

function decode(s) {
  let bits = 0, value = 0;
  const out = [];
  for (const c of s) {
    value = ((value << 5) | ABC.indexOf(c)) & 0xffff;
    bits += 5;
    if (bits >= 8) out.push((value >>> (bits -= 8)) & 255);
  }
  return Buffer.from(out);
}

/** RFC 6238: 6 digits, 30 seconds, SHA-1; every authenticator app supports this. */
export function totp(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = crypto.createHmac('sha1', decode(secret)).update(msg).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0');
}

export const stepNow = () => Math.floor(Date.now() / 30000);

/** Returns the time step that was used, or 0. A code works only once: only steps after `last` count. */
export function checkTotp(secret, code, last = 0) {
  for (const s of [stepNow(), stepNow() - 1, stepNow() + 1]) {
    if (s > last && crypto.timingSafeEqual(Buffer.from(totp(secret, s)), Buffer.from(/^\d{6}$/.test(code) ? code : '------'))) return s;
  }
  return 0;
}
