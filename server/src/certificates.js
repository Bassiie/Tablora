import crypto from 'node:crypto';
import forge from 'node-forge';
import { HttpError } from './errors.js';

/** Android accepts no longer chain for wifi. */
const MAX_CHAIN = 5;
const CERT = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
const KEY = /-----BEGIN ((?:\w+ )*)PRIVATE KEY-----[\s\S]+?-----END \1PRIVATE KEY-----/;
const bad = (message, params) => { throw new HttpError(400, message, { params }); };
const details = (c) => ({ subject: (c.subject || '').replaceAll('\n', ', '), validTo: Date.parse(c.validTo) });
const text = (v, max) => typeof v === 'string' && v.length <= max && !/[\0-\x1f\x7f]/.test(v);
export const certNameOk = (v) => typeof v === 'string' && /^\w[\w .@-]{0,59}$/.test(v) && v === v.trim();

/** Accepts PEM text or base64 of DER; only certificate authorities are useful as a trusted certificate. */
export function readCert(data) {
  let c;
  try {
    c = new crypto.X509Certificate(/BEGIN CERTIFICATE/.test(data) ? data : Buffer.from(String(data), 'base64'));
  } catch {
    bad('This is not a valid certificate (PEM or DER)');
  }
  if (!c.ca) bad('This is not a certificate of a certificate authority (CA)');
  return { id: c.fingerprint256.replaceAll(':', '').toLowerCase(), ...details(c), der: c.raw.toString('base64') };
}

/** Certificates and private key in PEM text. */
function fromPem(data, passphrase) {
  const key = KEY.exec(data)?.[0];
  if (!key) bad('The file has no private key that belongs to its certificate');
  try {
    return { key: crypto.createPrivateKey({ key, passphrase }), certs: data.match(CERT) || [] };
  } catch {
    bad(/ENCRYPTED/.test(key) ? 'The password of the certificate file is wrong' : 'This is not a valid certificate with a private key (PKCS#12 or PEM)');
  }
}

/** Node can use a PKCS#12 file for https, but not take out what is in it. That is needed, because not every Android version reads every kind of file. */
function fromPkcs12(data, password) {
  const der = (x) => Buffer.from(forge.asn1.toDer(x).getBytes(), 'binary');
  try {
    const safe = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(Buffer.from(data, 'base64').toString('binary')), password);
    const bags = (...types) => types.flatMap((bagType) => safe.getBags({ bagType: forge.pki.oids[bagType] })[forge.pki.oids[bagType]] || []);
    // Forge only knows RSA; it hands over anything else as it was in the file.
    const keys = bags('pkcs8ShroudedKeyBag', 'keyBag').map((b) => der(b.asn1 || forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(b.key))));
    if (!keys.length) bad('The file has no private key that belongs to its certificate');
    return { key: crypto.createPrivateKey({ key: keys[0], format: 'der', type: 'pkcs8' }), certs: bags('certBag').map((b) => der(b.asn1 || forge.pki.certificateToAsn1(b.cert))) };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    bad(/password/i.test(e.message) ? 'The password of the certificate file is wrong' : 'This is not a valid certificate with a private key (PKCS#12 or PEM)');
  }
}

/** Reads a client certificate with its private key; `data` is PEM text, or base64 of a PKCS#12 file. Errors never contain anything from the file. */
export function readClientCert({ name, data, password = '', apps } = {}) {
  if (!certNameOk(name)) bad('Give the client certificate a name of at most 60 letters, digits, spaces and . @ - _');
  if (typeof data !== 'string' || typeof password !== 'string') bad('This is not a valid certificate with a private key (PKCS#12 or PEM)');
  const { key, certs } = /-----BEGIN /.test(data) ? fromPem(data, password) : fromPkcs12(data, password);
  let all;
  try {
    all = certs.map((c) => new crypto.X509Certificate(c));
  } catch {
    bad('This is not a valid certificate with a private key (PKCS#12 or PEM)');
  }
  const own = all.find((c) => c.checkPrivateKey(key));
  if (!own) bad('The file has no private key that belongs to its certificate');
  if (own.ca) bad('This is the certificate of a certificate authority (CA), not of a tablet');
  if (!['rsa', 'ec'].includes(key.asymmetricKeyType)) bad('Android only accepts certificates with an RSA or EC key');
  if (Date.parse(own.validTo) < Date.now()) bad('This certificate has expired');
  // The certificates in between, but not the root: whoever checks the certificate has that one.
  const chain = [own];
  for (let next; chain.length < MAX_CHAIN && (next = all.find((c) => c.ca && !chain.includes(c) && chain.at(-1).checkIssued(c) && !c.checkIssued(c)));) chain.push(next);
  return {
    id: own.fingerprint256.replaceAll(':', '').toLowerCase(), name, ...details(own), apps: apps === true,
    type: key.asymmetricKeyType.toUpperCase(), key: key.export({ format: 'der', type: 'pkcs8' }).toString('base64'), chain: chain.map((c) => c.raw.toString('base64')),
  };
}

/** The list of a profile. A certificate that is already there is only mentioned by its id; its name and use can change. */
export function readClientCerts(list, old = []) {
  if (!Array.isArray(list) || list.length > 20) bad('Invalid list of certificates');
  const out = list.map((c) => {
    const known = !c?.data && old.find((o) => o.id === c?.id);
    if (!known) return readClientCert(c);
    if (!certNameOk(c.name)) bad('Give the client certificate a name of at most 60 letters, digits, spaces and . @ - _');
    return { ...known, name: c.name, apps: c.apps === true };
  });
  if (new Set(out.map((c) => c.name)).size !== out.length) bad('Two client certificates have the same name');
  return out;
}

/** The private key never goes back to the browser. */
export const viewClientCert = ({ key, chain, type, ...c }) => c;

/** Wifi with a business login (802.1X). Android 13 and later refuse it if the tablet cannot check the server, so the domain and the CA are required. */
export function readEnterprise({ ssid, hidden, eap, phase2, identity = '', anonymous = '', password, domain, ca, clientCert = '' }, old) {
  const fail = (message) => bad(message, { ssid });
  const before = old?.security === 'enterprise' ? old : null;
  if (!['peap', 'ttls', 'tls'].includes(eap)) fail('Choose how the tablets log in to wifi network {ssid}');
  if (eap === 'ttls' && !['mschapv2', 'pap'].includes(phase2)) fail('Choose how the tablets log in to wifi network {ssid}');
  const tls = eap === 'tls';
  if (!text(identity, 200) || (!tls && !identity.trim()) || !text(anonymous, 200)) fail('Fill in the user name for wifi network {ssid}');
  const secret = tls ? '' : password || before?.password || '';
  if (!tls && (!secret || !text(secret, 200))) fail('Fill in the password of wifi network {ssid}');
  if (typeof domain !== 'string' || !/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i.test(domain)) fail('Fill in the name of the login server of wifi network {ssid}, such as radius.example.com');
  if (!ca) fail('Choose the CA certificate of the login server of wifi network {ssid}');
  if (tls && !certNameOk(clientCert)) fail('Fill in the name of the client certificate for wifi network {ssid}');
  return {
    ssid, security: 'enterprise', hidden: hidden === true, eap, phase2: eap === 'ttls' ? phase2 : tls ? 'none' : 'mschapv2',
    identity: identity.trim(), anonymous: anonymous.trim(), password: secret, domain, clientCert: tls ? clientCert : '',
    ca: !ca.data && before?.ca.id === ca.id ? before.ca : readCert(ca.data),
  };
}

const commonName = (c) => /(?:^|, )CN=([^,]+)/.exec(c.subject)?.[1];

/**
 * What tablet `d` gets of these wifi networks and client certificates. The logins and keys only go over https; with `withheld` the tablet keeps
 * what it has. `problems` tells what is missing.
 */
export function tabletSecrets(d, wifi, certs) {
  const problems = [];
  const used = certs.filter((c) => c.apps);
  if (!used.length && !wifi.some((w) => w.security === 'enterprise')) return { wifi, clientCerts: [], problems };
  if (!d.info.features?.includes('enterpriseWifi')) {
    problems.push({ msg: 'The MDM app is too old for client certificates and wifi with a business login. Update the app.' });
    return { wifi: wifi.filter((w) => w.security !== 'enterprise'), clientCerts: [], problems };
  }
  if (!d.secure) problems.push({ msg: 'Client certificates and logins for wifi are only sent over https' });
  const networks = wifi.flatMap((w) => {
    if (w.security !== 'enterprise') return w;
    const cert = w.eap === 'tls' && certs.find((c) => c.name === w.clientCert);
    if (w.eap === 'tls' && !cert) {
      problems.push({ msg: 'Wifi network {ssid} needs client certificate {name}, which this tablet does not have', params: { ssid: w.ssid, name: w.clientCert } });
      return [];
    }
    if (!d.secure) return { ssid: w.ssid, security: w.security, withheld: true };
    const fill = (s) => s.replaceAll('{name}', d.name);
    return {
      ...w, ca: w.ca.der, identity: fill(w.identity) || commonName(cert) || d.name, anonymous: fill(w.anonymous),
      ...(cert && { clientKey: { type: cert.type, key: cert.key, chain: cert.chain } }),
    };
  });
  return { wifi: networks, clientCerts: used.map(({ id, name, type, key, chain }) => (d.secure ? { id, name, type, key, chain } : { name, withheld: true })), problems };
}
