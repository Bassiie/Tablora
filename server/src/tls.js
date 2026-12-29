import 'reflect-metadata';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import crypto from 'node:crypto';
import * as x509 from '@peculiar/x509';
import { HttpError } from './errors.js';
import { isSealed, unseal } from './vault.js';

const DAY = 86400_000;
const ALG = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const { subtle } = crypto.webcrypto;
x509.cryptoProvider.set(crypto.webcrypto);

const serial = () => `01${crypto.randomBytes(15).toString('hex')}`;
const pem = (der, label) => `-----BEGIN ${label}-----\n${Buffer.from(der).toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
const newKeys = () => subtle.generateKey(ALG, true, ['sign', 'verify']);
const keyPem = async (keys) => pem(await subtle.exportKey('pkcs8', keys.privateKey), 'PRIVATE KEY');

/**
 * Certificate for https. By default the server creates its own certificate authority (CA); tablets get its
 * fingerprint in the QR code and trust only that. An uploaded certificate takes its place.
 */
export class Tls {
  /** `vault` encrypts the private keys. */
  constructor(dataDir, vault = null) {
    this.vault = vault;
    this.dir = path.join(dataDir, 'tls');
    this.custom = null; // details of the uploaded certificate, if it is in use
    this.servers = new Set();
  }

  get own() {
    return !this.custom;
  }

  path(name) {
    return path.join(this.dir, name);
  }

  write(name, text) {
    const tmp = this.path(`${name}.tmp`);
    fs.writeFileSync(tmp, this.vault && name.endsWith('.key') ? this.vault.seal(text, `tls:${name}`) : text, { mode: 0o600 });
    fs.renameSync(tmp, this.path(name));
  }

  read(name) {
    return unseal(this.vault, fs.readFileSync(this.path(name), 'utf8'), `tls:${name}`);
  }

  /** Loads or renews the certificate for these names and addresses. */
  async load(names = []) {
    fs.mkdirSync(this.dir, { recursive: true });
    if (this.vault) for (const f of ['ca.key', 'server.key', 'custom.key']) if (fs.existsSync(this.path(f)) && !isSealed(fs.readFileSync(this.path(f), 'utf8'))) this.write(f, this.read(f));
    if (!fs.existsSync(this.path('ca.key')) || !fs.existsSync(this.path('ca.crt'))) await this.createCa();
    const want = [...new Set(['localhost', '127.0.0.1', ...names])].sort();
    if (!this.usable(want)) await this.createLeaf(want);
    const ca = fs.readFileSync(this.path('ca.crt'), 'utf8');
    this.ca = ca;
    this.pin = crypto.createHash('sha256').update(new crypto.X509Certificate(ca).publicKey.export({ type: 'spki', format: 'der' })).digest('base64url');
    this.context = { cert: fs.readFileSync(this.path('server.crt'), 'utf8') + ca, key: this.read('server.key') };
    this.custom = null;
    if (fs.existsSync(this.path('custom.crt'))) {
      try {
        const own = { cert: fs.readFileSync(this.path('custom.crt'), 'utf8'), key: this.read('custom.key') };
        this.custom = this.inspect(own);
        this.context = own;
      } catch (e) {
        // The admin page has to stay reachable to repair this.
        console.error(`The uploaded certificate cannot be used, falling back to our own: ${e.message}`);
      }
    }
    tls.createSecureContext(this.context); // fails right away if key and certificate do not match
    for (const s of this.servers) s.setSecureContext(this.context);
  }

  /** Checks an uploaded certificate with its key; returns the details to show. */
  inspect({ cert, key } = {}) {
    let c;
    try {
      c = new crypto.X509Certificate(cert);
    } catch {
      throw new HttpError(400, 'This is not a valid certificate (PEM)');
    }
    let matches;
    try {
      matches = c.checkPrivateKey(crypto.createPrivateKey(key));
    } catch {
      throw new HttpError(400, 'The key cannot be read. Use a PEM file without a passphrase');
    }
    if (!matches) throw new HttpError(400, 'The key does not belong to this certificate');
    try {
      tls.createSecureContext({ cert, key });
    } catch {
      throw new HttpError(400, 'This is not a valid certificate (PEM)'); // for example a damaged chain
    }
    return { subject: c.subject?.replaceAll('\n', ', ') || '', names: c.subjectAltName || '', validTo: Date.parse(c.validTo), covers: (host) => !!(net.isIP(host) ? c.checkIP(host) : c.checkHost(host)) };
  }

  /** For a new certificate; an expired one that is already in use keeps working for people who accept the warning. */
  checkNew(files, host) {
    if (typeof files?.cert !== 'string' || typeof files.key !== 'string') throw new HttpError(400, 'Choose both the certificate and the key');
    const c = this.inspect(files);
    if (c.validTo < Date.now()) throw new HttpError(400, 'This certificate has expired');
    if (host && !c.covers(host)) throw new HttpError(400, 'This certificate is not valid for {host}', { params: { host } });
  }

  /** Stores the uploaded certificate, or removes it with null. Takes effect with load(). */
  setCustom(files) {
    if (files) {
      this.write('custom.key', files.key);
      this.write('custom.crt', files.cert);
    } else for (const f of ['custom.crt', 'custom.key']) fs.rmSync(this.path(f), { force: true });
  }

  usable(want) {
    try {
      const c = new crypto.X509Certificate(fs.readFileSync(this.path('server.crt')));
      const ca = new crypto.X509Certificate(fs.readFileSync(this.path('ca.crt')));
      return c.verify(ca.publicKey) && Date.parse(c.validTo) - Date.now() > 30 * DAY && want.every((n) => (net.isIP(n) ? c.checkIP(n) : c.checkHost(n)));
    } catch {
      return false;
    }
  }

  async createCa() {
    const keys = await newKeys();
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: serial(), name: `CN=Tablora ${crypto.randomBytes(3).toString('hex')}`, keys, signingAlgorithm: ALG,
      notBefore: new Date(Date.now() - DAY), notAfter: new Date(Date.now() + 20 * 365 * DAY),
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
      ],
    });
    this.write('ca.key', await keyPem(keys));
    this.write('ca.crt', `${cert.toString('pem')}\n`);
  }

  async createLeaf(names) {
    const caCert = new x509.X509Certificate(fs.readFileSync(this.path('ca.crt'), 'utf8'));
    const caKey = await subtle.importKey('pkcs8', crypto.createPrivateKey(this.read('ca.key')).export({ type: 'pkcs8', format: 'der' }), ALG, false, ['sign']);
    const keys = await newKeys();
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: serial(), subject: 'CN=Tablora server', issuer: caCert.subject, publicKey: keys.publicKey, signingKey: caKey, signingAlgorithm: ALG,
      // Browsers and Apple refuse certificates that are valid for longer.
      notBefore: new Date(Date.now() - DAY), notAfter: new Date(Date.now() + 395 * DAY),
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
        new x509.SubjectAlternativeNameExtension(names.map((value) => ({ type: net.isIP(value) ? 'ip' : 'dns', value }))),
        await x509.AuthorityKeyIdentifierExtension.create(caCert.publicKey),
      ],
    });
    this.write('server.key', await keyPem(keys));
    this.write('server.crt', `${cert.toString('pem')}\n`);
  }
}
