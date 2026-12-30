import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import forge from 'node-forge';
import 'reflect-metadata';
import * as x509 from '@peculiar/x509';
import { createApp } from '../src/app.js';
import { readClientCert, tabletSecrets } from '../src/certificates.js';
import { LANGUAGES, translate } from '../src/i18n.js';
import { QUEUEABLE } from '../src/queue.js';
import { DEFAULTS, SCHEMA, validateCombination, validateConfig } from '../src/schema.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-enterprise-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const DAY = 86400_000;

const EC = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const RSA = { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
/** A certificate with its key; signed by `by`, or by itself. */
async function make(name, { by, ca = false, days = 365, alg = EC } = {}) {
  const keys = await crypto.webcrypto.subtle.generateKey(alg, true, ['sign', 'verify']);
  const cert = await x509.X509CertificateGenerator.create({
    subject: `CN=${name}`, issuer: `CN=${by?.name || name}`, publicKey: keys.publicKey, signingKey: (by?.keys || keys).privateKey, signingAlgorithm: by?.alg || alg,
    notBefore: new Date(Date.now() - 2 * DAY), notAfter: new Date(Date.now() + days * DAY), extensions: [new x509.BasicConstraintsExtension(ca)],
  }, crypto.webcrypto);
  const key = crypto.KeyObject.from(keys.privateKey);
  return { name, keys, alg, key: key.export({ format: 'pem', type: 'pkcs8' }), encrypted: key.export({ format: 'pem', type: 'pkcs8', cipher: 'aes-256-cbc', passphrase: 'open sesame' }), cert: cert.toString('pem') };
}
const rootCa = await make('Root', { ca: true });
const middle = await make('Middle', { ca: true, by: rootCa });
const leaf = (name, more) => make(name, { by: middle, ...more });
const kitchen = await leaf('kitchen-01');
const pem = (c) => [c.key, c.cert, middle.cert, rootCa.cert].join('\n');
const refused = (input, message) => assert.throws(() => readClientCert({ name: 'wifi', ...input }), (e) => e.status === 400 && e.message === message, message);

async function start(t, features = ['sync', 'network', 'screenLock', 'enterpriseWifi']) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  t.after(async () => {
    for (const c of a.devices.conns.values()) c.ws.terminate();
    a.server.close();
    a.server.closeAllConnections();
    await once(a.server, 'close');
  });
  const base = `127.0.0.1:${a.server.address().port}`;
  const login = async (username, password) => {
    const headers = { 'X-MDM': '1', 'content-type': 'application/json' };
    const r = await fetch(`http://${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ username, password }) });
    headers.cookie = r.headers.get('set-cookie').split(';')[0];
    return async (method, url, body) => {
      const x = await fetch(`http://${base}/api/${url}`, { method, headers, body: body && JSON.stringify(body) });
      const text = await x.text();
      return { status: x.status, text, body: text ? JSON.parse(text) : null };
    };
  };
  const api = await login('admin', 'secret123');
  const code = await a.enrollments.create({ name: 'Kitchen', server: 'http://10.0.0.2:8080' }, 'test');
  const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
  const ws = new WebSocket(`ws://${base}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
  const got = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    got.push(m);
    if (m.id) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, ...(m.cmd === 'sync' && { data: { problems: [] } }) }));
  });
  await once(ws, 'open');
  const d = a.devices.get(id);
  const say = (type, data) => ws.send(JSON.stringify({ type, ...data }));
  say('hello', { info: { versionCode: 1, versionName: '1', deviceOwner: true, remote: true, files: true, packages: {}, features } });
  await until(() => d.info.features, 'hello');
  return { ...a, api, login, id, d, say, got: (cmd) => got.filter((m) => m.cmd === cmd), problems: () => a.devices.compliance(id).map((x) => x.msg) };
}

test('client certificates: PEM', async () => {
  const c = readClientCert({ name: 'wifi', data: pem(kitchen), apps: true });
  assert.deepEqual([c.subject, c.type, c.apps, c.chain.length], ['CN=kitchen-01', 'EC', true, 2], 'the tablet and the CA in between, without the root');
  assert.equal(new crypto.X509Certificate(Buffer.from(c.chain[1], 'base64')).subject, 'CN=Middle');
  assert.ok(new crypto.X509Certificate(Buffer.from(c.chain[0], 'base64')).checkPrivateKey(crypto.createPrivateKey({ key: Buffer.from(c.key, 'base64'), format: 'der', type: 'pkcs8' })));
  assert.equal(readClientCert({ name: 'wifi', data: kitchen.encrypted + kitchen.cert, password: 'open sesame' }).id, c.id);

  refused({ data: kitchen.encrypted + kitchen.cert, password: 'x' }, 'The password of the certificate file is wrong');
  const other = await leaf('other');
  refused({ data: other.key + kitchen.cert }, 'The file has no private key that belongs to its certificate');
  refused({ data: kitchen.cert }, 'The file has no private key that belongs to its certificate');
  refused({ data: middle.key + middle.cert }, 'This is the certificate of a certificate authority (CA), not of a tablet');
  refused({ data: pem(await leaf('old', { days: -1 })) }, 'This certificate has expired');
  refused({ data: 'AAAA' }, 'This is not a valid certificate with a private key (PKCS#12 or PEM)');
  refused({ data: undefined }, 'This is not a valid certificate with a private key (PKCS#12 or PEM)');
  for (const name of ['', ' x', '../x', 'x'.repeat(61), null]) refused({ name, data: pem(kitchen) }, 'Give the client certificate a name of at most 60 letters, digits, spaces and . @ - _');
});

test('client certificates: PKCS#12', async () => {
  const c = await leaf('hall', { alg: RSA });
  for (const algorithm of ['aes256', '3des']) {
    const p12 = forge.pkcs12.toPkcs12Asn1(forge.pki.privateKeyFromPem(c.key), [forge.pki.certificateFromPem(c.cert)], 'open sesame', { algorithm });
    const data = Buffer.from(forge.asn1.toDer(p12).getBytes(), 'binary').toString('base64');
    const read = readClientCert({ name: 'wifi', data, password: 'open sesame' });
    assert.deepEqual([read.subject, read.type, read.chain.length], ['CN=hall', 'RSA', 1], algorithm);
    refused({ data, password: 'wrong' }, 'The password of the certificate file is wrong');
  }
});

const network = { ssid: 'office', security: 'enterprise', eap: 'peap', identity: '{name}@example.com', anonymous: 'guest', password: 'secretwifi', domain: 'radius.example.com', ca: { data: rootCa.cert } };

test('wifi with a business login', async (t) => {
  const s = await start(t);
  const save = (wifi, config = {}, id) => s.api(id ? 'PATCH' : 'POST', id ? `profiles/${id}` : 'profiles', { name: 'Office', config, wifi: [wifi] });
  for (const wrong of [{ eap: 'md5' }, { eap: 'ttls', phase2: 'gtc' }, { identity: '' }, { password: '' }, { domain: '' }, { domain: 'https://x' }, { ca: undefined }, { ca: { data: kitchen.cert } }, { ca: { id: 'x' } }, { eap: 'tls' }]) {
    const r = await save({ ...network, ...wrong });
    assert.equal(r.status, 400, JSON.stringify(wrong));
    assert.ok(!r.text.includes('secretwifi'));
  }
  const p = (await save(network, { wifiMinSecurity: 'enterprise' })).body;
  assert.ok(p.id, 'fits under the minimum security');
  await s.api('PATCH', `devices/${s.id}`, { profileIds: [p.id, 'default'] });

  // This tablet uses http.
  await until(() => s.got('sync').at(-1)?.args.wifi.length, 'sync');
  assert.deepEqual(s.got('sync').at(-1).args.wifi, [{ ssid: 'office', security: 'enterprise', withheld: true }]);
  await until(() => s.problems().includes('Client certificates and logins for wifi are only sent over https'), 'problem');

  s.d.secure = true;
  s.resources.sync(s.id);
  await until(() => s.got('sync').at(-1).args.wifi[0].identity, 'sync over https');
  const { ca, ...sent } = s.got('sync').at(-1).args.wifi[0];
  assert.deepEqual(sent, { ssid: 'office', security: 'enterprise', hidden: false, eap: 'peap', phase2: 'mschapv2', identity: 'Kitchen@example.com', anonymous: 'guest', password: 'secretwifi', domain: 'radius.example.com', clientCert: '' });
  assert.equal(new crypto.X509Certificate(Buffer.from(ca, 'base64')).subject, 'CN=Root');
  await until(() => !s.problems().length, 'no problems');

  await s.api('PATCH', `devices/${s.id}`, { name: 'Hall' });
  await until(() => s.got('sync').at(-1).args.wifi[0].identity === 'Hall@example.com', 'the new name');

  const o = await s.api('GET', 'overview');
  assert.ok(!o.text.includes('secretwifi'));
  const view = o.body.profiles.find((x) => x.id === p.id).wifi[0];
  assert.deepEqual([view.passwordSet, view.ca.subject, view.ca.der], [true, 'CN=Root', undefined]);
  assert.equal((await save({ ...view, password: '' }, {}, p.id)).status, 200);
  assert.deepEqual([s.devices.profile(p.id).wifi[0].password, !!s.devices.profile(p.id).wifi[0].ca.der], ['secretwifi', true], 'empty keeps the password');
  assert.equal((await save({ ssid: 'office', security: 'wpa2', password: '' }, {}, p.id)).status, 400, 'a login is no wifi password');
});

test('TLS with a certificate per tablet', async (t) => {
  const s = await start(t);
  s.d.secure = true;
  const shared = await leaf('shared');
  const p = (await s.api('POST', 'profiles', { name: 'Office', config: {}, wifi: [{ ...network, eap: 'tls', identity: '', password: '', clientCert: 'wifi' }] })).body;
  await s.api('PATCH', `devices/${s.id}`, { profileIds: [p.id, 'default'] });
  await until(() => s.problems().includes('Wifi network {ssid} needs client certificate {name}, which this tablet does not have'), 'missing');
  assert.deepEqual(s.got('sync').at(-1).args.wifi, []);
  assert.deepEqual(s.devices.view(s.id).clientCerts, [{ name: 'wifi', missing: true }]);

  assert.equal((await s.api('PATCH', `profiles/${p.id}`, { clientCerts: [{ name: 'wifi', data: pem(shared) }, { name: 'wifi', data: pem(kitchen) }] })).status, 400, 'the same name twice');
  const own = await s.api('PUT', `devices/${s.id}/certificates`, { name: 'wifi', data: pem(kitchen), apps: true });
  assert.equal(own.status, 200);
  assert.equal((await s.api('PATCH', `profiles/${p.id}`, { clientCerts: [{ name: 'wifi', data: pem(shared) }] })).status, 200);
  await until(() => s.got('sync').at(-1).args.wifi.length, 'sync');
  const { wifi: [w], clientCerts } = s.got('sync').at(-1).args;
  const { key, chain } = readClientCert({ name: 'wifi', data: pem(kitchen) });
  assert.deepEqual([w.identity, w.clientKey], ['kitchen-01', { type: 'EC', key, chain }], 'that of the tablet goes first');
  assert.deepEqual(clientCerts, [{ id: own.body.clientCerts[0].id, name: 'wifi', type: 'EC', key, chain }], 'for apps');

  const o = await s.api('GET', 'overview');
  const log = await s.api('GET', 'audit');
  assert.ok(log.text.includes('Added client certificate'));
  for (const text of [o.text, own.text, log.text, JSON.stringify(s.devices.view(s.id))]) assert.ok(!text.includes(key) && !text.includes('PRIVATE KEY'));
  const [listed] = o.body.profiles.find((x) => x.id === p.id).clientCerts;
  assert.deepEqual(Object.keys(listed).sort(), ['apps', 'id', 'name', 'subject', 'validTo']);
  assert.equal((await s.api('PATCH', `profiles/${p.id}`, { clientCerts: [{ id: listed.id, name: 'wifi', apps: true }] })).status, 200);
  assert.ok(s.devices.profile(p.id).clientCerts[0].key, 'only the use changed');

  assert.equal((await s.api('DELETE', `devices/${s.id}/certificates/wifi`)).status, 200);
  assert.equal((await s.api('DELETE', `devices/${s.id}/certificates/wifi`)).status, 404);
  await until(() => s.got('sync').at(-1).args.wifi[0]?.identity === 'shared', 'back to that of the profile');

  await s.api('POST', 'users', { username: 'guest', password: 'guest1234', permissions: ['control'], devices: 'all' });
  const guest = await s.login('guest', 'guest1234');
  assert.equal((await guest('PUT', `devices/${s.id}/certificates`, { name: 'x', data: pem(kitchen) })).status, 403);
  assert.equal((await guest('POST', `devices/${s.id}/actions/lock.code`, { code: '1234' })).status, 403, 'only administrators');
  assert.equal((await guest('POST', `devices/${s.id}/actions/lock`)).status, 200);
  assert.equal((await guest('GET', 'overview')).body.devices[0].clientCerts, undefined);
});

test('an alert before a client certificate expires', async (t) => {
  const s = await start(t);
  const put = async (days) => s.api('PUT', `devices/${s.id}/certificates`, { name: 'wifi', data: pem(await leaf('x', { days })) });
  await put(20);
  s.alerts.check(s.id);
  assert.equal(s.alerts.active[s.id].clientCertificate.params.certificate, 'wifi');
  await put(200);
  s.alerts.check(s.id);
  assert.ok(!s.alerts.active[s.id].clientCertificate);
});

test('screen lock: dangerous combinations are refused', () => {
  const combine = (config) => () => validateCombination({ ...DEFAULTS, ...validateConfig(config) }, []);
  for (const c of [{}, { lockComplexity: 'high', lockWipeFails: 10, lockTimeoutSec: 60 }, { kiosk: true, lockTimeoutSec: 60 }]) assert.doesNotThrow(combine({ kiosk: false, ...c }), JSON.stringify(c));
  for (const c of [{ kiosk: true, lockComplexity: 'low' }, { lockWipeFails: 4 }]) assert.throws(combine({ kiosk: false, ...c }), { status: 400 }, JSON.stringify(c));
});

test('screen lock: the lock code', async (t) => {
  const s = await start(t);
  const act = (action, body) => s.api('POST', `devices/${s.id}/actions/${action}`, body);
  const set = (config) => s.api('PATCH', 'profiles/default', { name: 'Default', config });
  await set({ kiosk: false });
  const code = 'Zx9!only-here';
  assert.equal((await act('lock.code', { code })).status, 409, 'http');
  s.d.secure = true;
  for (const wrong of ['123', 'x'.repeat(17), 'é1234', ' 1234', 1234, undefined]) assert.equal((await act('lock.code', { code: wrong })).status, 400, String(wrong));
  assert.equal((await act('lock.code', { code })).status, 200);
  assert.deepEqual(s.got('lock.code').map((m) => m.args), [{ code }]);
  assert.equal((await act('lock')).status, 200);
  assert.equal((await act('lock.clear')).status, 200);

  await set({ kiosk: true });
  assert.equal((await act('lock.code', { code })).status, 409, 'kiosk mode');
  assert.equal((await act('lock.clear')).status, 200, 'removing is allowed there');
  await set({ kiosk: false, lockComplexity: 'low' });
  assert.equal((await act('lock.clear')).status, 409, 'a code is required');

  for (const q of ['lock', 'lock.code', 'lock.clear']) assert.ok(![...QUEUEABLE].includes(q), q);
  s.devices.conns.get(s.id).ws.terminate();
  await until(() => !s.devices.conns.has(s.id), 'offline');
  assert.ok((await s.api('POST', `devices/${s.id}/actions/lock.code?queue=1`, { code })).status >= 400);
  assert.ok(!JSON.stringify(s.store.data).includes(code), 'never stored');
  const log = await s.api('GET', 'audit');
  assert.ok(log.text.includes('lock.code') && !log.text.includes(code), 'never logged');
});

test('screen lock: compliance', async (t) => {
  const s = await start(t);
  await s.api('PATCH', 'profiles/default', { name: 'Default', config: { kiosk: false, lockComplexity: 'medium' } });
  s.say('state', { state: { lockSecure: true, lockSufficient: false, lockToken: true, lockProblems: [{ msg: 'Android refused a setting under Screen lock ({name}): {reason}', params: { name: 'time', reason: 'x' } }] } });
  await until(() => s.d.state.lockSufficient === false, 'state');
  assert.deepEqual(s.problems(), ['Android refused a setting under Screen lock ({name}): {reason}']);
  await s.api('PATCH', 'profiles/default', { name: 'Default', config: { kiosk: false, lockComplexity: 'medium', complyLock: true } });
  assert.ok(s.problems().includes('The lock code is missing or too simple'));
  s.d.info.features = [];
  assert.ok(s.problems().includes('The MDM app is too old for the settings under Screen lock. Update the app.'));
});

test('the app knows every setting for the lock screen, and its messages are translated', () => {
  const source = (name) => fs.readFileSync(new URL(`../../android/app/src/main/java/nl/tablora/agent/${name}.kt`, import.meta.url), 'utf8');
  const app = source('App');
  for (const { key } of SCHEMA.filter((f) => f.group === 'Screen lock')) assert.ok(app.includes(`"${key}"`), key);
  for (const f of ['screenLock', 'enterpriseWifi']) assert.ok(source('MdmService').includes(`"${f}"`), f);
  const texts = ['ScreenLock', 'Certificates'].flatMap((name) => [...source(name).matchAll(/"((?:Android|The|A|Client|Unknown) [^"\n]+)"/g)].map((m) => m[1])).filter((x) => !x.includes('$') && !x.startsWith('The token'));
  assert.ok(texts.length > 8);
  for (const lang of LANGUAGES.filter((l) => l !== 'en')) for (const x of texts) assert.notEqual(translate(lang, x), x, `${lang}: ${x}`);
});
