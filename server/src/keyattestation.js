import crypto from 'node:crypto';

/**
 * SHA-256 of the public keys (SPKI) of Google's roots for hardware attestation: RSA (f92009e853b6b045, in use since 2016) and ECDSA P-384
 * ("Key Attestation CA1", 2025). Taken from https://android.googleapis.com/attestation/root and compared with the certificates on
 * https://developer.android.com/privacy-and-security/security-key-attestation, December 2026. The key counts and not the certificate, because the
 * RSA one was issued again a few times. The third root there, ML-DSA-87, only signs post-quantum keys, and the app makes a P-256 key.
 */
export const GOOGLE_ROOTS = new Set([
  'feb2ea7551ee316ed4bb443c8293b884dbfdea40b603ee3e4f4a897e4580fbae',
  '3ee44512a1af2beb39c889490c60ea3f82e43f5d5a5532f5ab9419f676cd07ec',
]);

const MAX_CERTS = 10;
const MAX_SIZE = 16_000; // base64 characters per certificate
const KEY_DESCRIPTION = '2b06010401d679020111'; // 1.3.6.1.4.1.11129.2.1.17
const PROVISIONING_INFO = '2b06010401d67902011e'; // 1.3.6.1.4.1.11129.2.1.30
const [BOOLEAN, INTEGER, OCTETS, OID, ENUM, SEQUENCE, SET] = [0x01, 0x02, 0x04, 0x06, 0x0a, 0x30, 0x31];
const EXPLICIT = 0xa0;
/** Tags in an AuthorizationList, see https://source.android.com/docs/security/features/keystore/attestation#schema */
const TAG = { origin: 702, rootOfTrust: 704, osVersion: 705, osPatchLevel: 706, applicationId: 709, vendorPatchLevel: 718, bootPatchLevel: 719 };
const LEVELS = ['software', 'tee', 'strongbox'];
const BOOT = ['verified', 'selfSigned', 'unverified', 'failed'];
/** Up to Android 15 the system sometimes cannot name the app; Google's own verifier accepts that as well. */
const UNNAMED_UNTIL = 159999;

/** Ends the check. The text is shown to people, so it is in the dictionaries. */
function fail(msg, status = 'failed') {
  throw Object.assign(new Error(msg), { refused: status });
}
const invalid = () => { throw new Error('invalid DER'); };

// ---------- DER: only the forms that a correct certificate uses ----------
function element(buf, start) {
  let at = start;
  const byte = () => (at < buf.length ? buf[at++] : invalid());
  const first = byte();
  let num = first & 0x1f;
  if (num === 0x1f) {
    num = 0;
    for (let b = 0x80, n = 0; b & 0x80; n++) {
      b = byte();
      if (n === 4 || (n === 0 && b === 0x80)) invalid();
      num = num * 128 + (b & 0x7f);
    }
    if (num < 0x1f) invalid();
  }
  let length = byte();
  if (length > 0x7f) {
    const n = length - 0x80;
    if (n < 1 || n > 3) invalid();
    length = 0;
    for (let i = 0; i < n; i++) length = length * 256 + byte();
    if (length < (n === 1 ? 0x80 : 256 ** (n - 1))) invalid();
  }
  if (length > buf.length - at) invalid();
  return { first, num, value: buf.subarray(at, at + length), end: at + length };
}
function elements(buf) {
  const out = [];
  for (let at = 0; at < buf.length; at = out.at(-1).end) out.push(element(buf, at));
  return out;
}
const only = (buf) => { const [e, ...more] = elements(buf); return e && !more.length ? e : invalid(); };
const value = (e, type) => (e?.first === type ? e.value : invalid());
const parts = (e, type = SEQUENCE) => elements(value(e, type));
function integer(e, type = INTEGER) {
  const v = value(e, type);
  if (!v.length || v.length > 6 || v[0] & 0x80 || (v.length > 1 && !v[0] && !(v[1] & 0x80))) invalid();
  return v.readUIntBE(0, v.length);
}
function boolean(e) {
  const v = value(e, BOOLEAN);
  return v.length === 1 && (v[0] === 0xff || v[0] === 0) ? v[0] === 0xff : invalid();
}

/** Extensions of a certificate: OID as hex -> content. */
function extensions(cert) {
  const list = parts(parts(only(cert.raw))[0]).find((e) => e.first === 0xa3);
  const out = new Map();
  for (const e of list ? parts(only(list.value)) : []) {
    const fields = parts(e);
    const oid = value(fields[0], OID).toString('hex');
    if (out.has(oid)) invalid();
    out.set(oid, value(fields.at(-1), OCTETS));
  }
  return out;
}

function authorizations(e) {
  const out = new Map();
  for (const x of parts(e)) {
    if ((x.first & 0xe0) !== EXPLICIT || out.has(x.num)) invalid();
    out.set(x.num, only(x.value));
  }
  return out;
}

/** The parts of the KeyDescription that we use. The unique id in it is left alone. */
function describe(der) {
  const f = parts(only(der));
  if (f.length !== 8) invalid();
  const software = authorizations(f[6]), hardware = authorizations(f[7]);
  const number = (tag) => (hardware.has(tag) ? integer(hardware.get(tag)) : null);
  const root = hardware.has(TAG.rootOfTrust) && parts(hardware.get(TAG.rootOfTrust));
  const app = software.has(TAG.applicationId) && parts(only(value(software.get(TAG.applicationId), OCTETS)));
  return {
    level: LEVELS[integer(f[1], ENUM)] ?? invalid(),
    keyLevel: LEVELS[integer(f[3], ENUM)] ?? invalid(),
    challenge: value(f[4], OCTETS),
    origin: number(TAG.origin),
    root: root && { key: value(root[0], OCTETS).toString('hex'), locked: boolean(root[1]), boot: BOOT[integer(root[2], ENUM)] ?? invalid() },
    osVersion: number(TAG.osVersion), osPatch: number(TAG.osPatchLevel), vendorPatch: number(TAG.vendorPatchLevel), bootPatch: number(TAG.bootPatchLevel),
    app: app && { packages: parts(app[0], SET).map((p) => value(parts(p)[0], OCTETS).toString()), certs: parts(app[1], SET).map((c) => value(c, OCTETS).toString('hex')) },
  };
}

/** 160000 becomes 16 and 80100 becomes 8.1; images that fit every device report 0. */
const versionName = (n) => (n ? `${Math.floor(n / 10000)}${n % 10000 ? `.${Math.floor(n / 100) % 100}` : ''}` : null);
/** 202612 or 20261205 as a date. */
const patchName = (n) => /^(20\d\d)(\d\d)(\d\d)?$/.exec(n)?.slice(1).filter(Boolean).join('-') ?? null;

export const keyHash = (key) => crypto.createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
/** As in Google's list: hexadecimal without zeros in front. */
const serial = (cert) => cert.serialNumber.toLowerCase().replace(/^0+(?=.)/, '');

/** From the tablet to the root: who signed what, and is that still valid. */
function checkChain(certs, roots, revoked, now) {
  if (!roots.has(keyHash(certs.at(-1).publicKey))) fail('The proof does not come from hardware that Google vouches for', 'unsupported');
  // Keys from the factory cannot be replaced, so Google says to trust them after their end date. Keys that a tablet gets over the internet do expire.
  const factory = /^serialNumber=/m.test(certs.at(-2)?.subject || '');
  for (let i = certs.length - 2; i >= 0; i--) {
    const [cert, issuer] = [certs[i], certs[i + 1]];
    if (cert.issuer !== issuer.subject || !cert.verify(issuer.publicKey)) fail('A signature in the proof is wrong');
    if (revoked?.has(serial(cert))) fail('Google has revoked the key of this tablet, for example because it leaked');
    if (i === 0) break; // these dates come from the tablet itself
    if (Date.parse(cert.validFrom) > now) fail('The proof is not valid yet. Check the clock of the server');
    if (!factory && !(Date.parse(cert.validTo) >= now)) fail('The certificate in the proof has expired');
  }
}

/** Whoever has a key in genuine hardware can sign more certificates with it, so only the statement closest to the root counts. */
function findStatement(certs) {
  const all = certs.map(extensions);
  const at = all.findLastIndex((x) => x.has(KEY_DESCRIPTION));
  if (at < 0) fail('The proof says nothing about the tablet');
  const provisioned = all.findLastIndex((x) => x.has(PROVISIONING_INFO));
  if (at !== 0 || (provisioned >= 0 && provisioned !== 1)) fail('Certificates were added to the proof');
  return all[at].get(KEY_DESCRIPTION);
}

/** `app` is { package, cert }, with the SHA-256 of the signing certificate as hex if the server knows it. */
function checkApp(found, app, osVersion) {
  if (found && found.packages.includes('UnknownPackage') && osVersion > 0 && osVersion <= UNNAMED_UNTIL) return 'unnamed';
  if (!found || !found.packages.includes(app.package)) fail('The proof was made by a different app');
  if (!app.cert) return 'package';
  if (!found.certs.includes(app.cert)) fail('The MDM app on the tablet is signed with a different key than the APK on this server');
  return 'signed';
}

function judge(chain, { challenge, app, roots = GOOGLE_ROOTS, revoked, now = Date.now() }) {
  if (!Array.isArray(chain) || !chain.length || chain.length > MAX_CERTS || !chain.every((c) => typeof c === 'string' && c.length <= MAX_SIZE)) invalid();
  const certs = chain.map((c) => new crypto.X509Certificate(Buffer.from(c, 'base64')));
  checkChain(certs, roots, revoked, now);
  const k = describe(findStatement(certs));
  if (!k.challenge.equals(challenge)) fail('The proof does not belong to this check');
  if (k.level === 'software' || k.keyLevel === 'software') fail('The proof comes from software, not from the hardware', 'unsupported');
  if (k.level !== k.keyLevel || k.origin !== 0) fail('The key in the proof was not made in the hardware');
  if (!k.root) fail('The hardware does not say whether the bootloader is locked', 'unsupported');
  const { locked, boot, key } = k.root;
  const custom = locked && boot === 'selfSigned';
  return {
    app: checkApp(k.app, app, k.osVersion),
    status: locked && boot === 'verified' ? 'verified' : custom ? 'custom' : 'modified',
    level: k.level, locked, boot, android: versionName(k.osVersion),
    patch: patchName(k.osPatch), vendorPatch: patchName(k.vendorPatch), bootPatch: patchName(k.bootPatch),
    ...(custom && { bootKey: key }), // the same for every tablet with this system, so people can compare it with what its maker publishes
  };
}

/** Judges the certificate chain (base64, the tablet first) that a tablet sent. Never throws: `status` and `reason` say what is wrong. */
export function verify(chain, options) {
  try {
    return judge(chain, options);
  } catch (e) {
    return { status: e.refused || 'failed', reason: e.refused ? { msg: e.message } : { msg: 'The proof cannot be read' } };
  }
}
