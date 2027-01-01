import crypto from 'node:crypto';
import net from 'node:net';
import { HttpError } from './errors.js';
import { Nonces } from './nonces.js';
import { sha256 } from './store.js';

const ALGORITHMS = [-7, -8, -257]; // ES256, EdDSA and RS256, as COSE numbers
const MAX = 20;
const MINUTES = 5;
const [PRESENT, VERIFIED] = [0x01, 0x04];
const REFUSED = 'This passkey was not accepted';

const bytes = (v) => (typeof v === 'string' && v.length < 20_000 ? Buffer.from(v, 'base64url') : Buffer.alloc(0));
const encode = (s) => Buffer.from(s).toString('base64url');

/** Browsers only allow passkeys for a name, never for an IP address, and only over https with a trusted certificate. */
export function siteName(origin) {
  if (!URL.canParse(origin)) return null;
  const { protocol, hostname } = new URL(origin);
  const name = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(name)) return null;
  return protocol === 'https:' || name === 'localhost' ? name : null;
}

/**
 * Logging in with a passkey (WebAuthn). The device of the user signs a nonce of ours together with the address in the browser, so a fake website
 * gets nothing that works here. The device also checks the user, with a PIN or a fingerprint, so a passkey takes the place of the password and the code.
 */
export class Passkeys {
  constructor(auth) {
    Object.assign(this, { auth, nonces: new Nonces(MINUTES * 60_000) });
  }

  site(origin) {
    const id = siteName(origin);
    if (!id) throw new HttpError(400, 'Passkeys only work if you open this page with https and a name, not with an IP address');
    return id;
  }

  /** What the browser needs to sign in; also to confirm an action, and then `user` is known. */
  request(origin, user) {
    return {
      challenge: encode(this.nonces.make(user ? `confirm ${user.id}` : 'login')), rpId: this.site(origin), userVerification: 'required', timeout: MINUTES * 60_000,
      ...(user && { allowCredentials: this.list(user).map(({ id }) => ({ type: 'public-key', id })) }),
    };
  }

  /** What the browser shows. Several organizations can share the address of this server, and then the names of the users can be the same. */
  label({ username }) {
    const { organization } = this.auth;
    return organization ? `${username} (${organization.name})` : username;
  }

  list(user) {
    return user.passkeys || [];
  }

  view(user) {
    return this.list(user).map(({ id, name, site, createdAt, usedAt }) => ({ id, name, site, createdAt, usedAt }));
  }

  /** What the browser needs to make a passkey. */
  creation(origin, user) {
    const id = this.site(origin);
    if (!user.password) throw new HttpError(400, 'Without a password you can only log in through the provider');
    if (this.list(user).length >= MAX) throw new HttpError(409, 'You can have at most {max} passkeys', { params: { max: MAX } });
    return {
      challenge: encode(this.nonces.make(`create ${user.id}`)), rp: { id, name: 'Tablora' }, user: { id: encode(user.id), name: this.label(user), displayName: this.label(user) },
      pubKeyCredParams: ALGORITHMS.map((alg) => ({ type: 'public-key', alg })), attestation: 'none', timeout: MINUTES * 60_000,
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      excludeCredentials: this.list(user).filter((p) => p.site === id).map((p) => ({ type: 'public-key', id: p.id })),
    };
  }

  /** Checks what the browser and the device say about this moment. Returns the raw data that was signed. */
  statement(r, type, scope, site, nonces = this.nonces) {
    const client = bytes(r?.clientDataJSON), device = bytes(r?.authenticatorData);
    let said = {};
    try {
      said = JSON.parse(client.toString('utf8')) || {};
    } catch { /* refused below */ }
    const nonce = bytes(said.challenge).toString();
    const ok = said.type === type && siteName(said.origin) === site && said.crossOrigin !== true && nonces.valid(scope, nonce)
      && device.length >= 37 && device.subarray(0, 32).toString('hex') === sha256(site) && (device[32] & PRESENT) && (device[32] & VERIFIED);
    if (!ok) throw new HttpError(400, REFUSED);
    nonces.spend(nonce);
    return { client, device, count: device.readUInt32BE(33) };
  }

  /** Stores a new passkey. The user is logged in, so what the browser says about the key is enough; its maker does not matter. */
  add(origin, user, { name, credential } = {}) {
    const site = this.site(origin);
    const r = credential?.response;
    const { count } = this.statement(r, 'webauthn.create', `create ${user.id}`, site);
    let key;
    try {
      key = crypto.createPublicKey({ key: bytes(r.publicKey), format: 'der', type: 'spki' });
    } catch { /* refused below */ }
    const { asymmetricKeyType: type, asymmetricKeyDetails: about } = key || {};
    const known = type === 'ed25519' || (type === 'ec' && about.namedCurve === 'prime256v1') || (type === 'rsa' && about.modulusLength >= 2048);
    const { id } = credential;
    if (!known || typeof id !== 'string' || !/^[\w-]{16,1400}$/.test(id) || this.find(id)) throw new HttpError(400, REFUSED);
    const label = typeof name === 'string' ? name.trim().slice(0, 60) : '';
    const p = { id, name: label || site, site, key: key.export({ format: 'der', type: 'spki' }).toString('base64'), count, createdAt: Date.now() };
    user.passkeys = [...this.list(user), p];
    this.auth.store.flush();
    return p;
  }

  find(id) {
    for (const user of this.auth.users) {
      const passkey = this.list(user).find((p) => p.id === id);
      if (passkey) return { user, passkey };
    }
    return null;
  }

  /** Whose passkey this is. With `user` only a passkey of that user counts. `nonces` are those of the organization where somebody logs in. */
  verify(credential, user, nonces) {
    const found = this.find(credential?.id);
    if (!found || (user && found.user !== user)) throw new HttpError(400, REFUSED);
    const { passkey } = found;
    const { client, device, count } = this.statement(credential.response, 'webauthn.get', user ? `confirm ${user.id}` : 'login', passkey.site, nonces);
    const key = crypto.createPublicKey({ key: Buffer.from(passkey.key, 'base64'), format: 'der', type: 'spki' });
    const signed = Buffer.concat([device, crypto.createHash('sha256').update(client).digest()]);
    let ok = false;
    try {
      ok = crypto.verify(key.asymmetricKeyType === 'ed25519' ? null : 'sha256', signed, key, bytes(credential.response.signature));
    } catch { /* not a signature */ }
    // Devices that count have to go up; a copy of the key would fall behind. Most passkeys always say 0.
    if (!ok || ((count || passkey.count) && count <= passkey.count)) throw new HttpError(400, REFUSED);
    Object.assign(passkey, { count, usedAt: Date.now() });
    this.auth.store.flush();
    return found.user;
  }

  remove(user, id) {
    const p = this.list(user).find((x) => x.id === id);
    if (!p) throw new HttpError(404, 'Passkey not found');
    user.passkeys = this.list(user).filter((x) => x !== p);
    this.auth.store.flush();
    return p;
  }
}
