import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import nodeTls from 'node:tls';
import { Aedes } from 'aedes';
import 'reflect-metadata';
import * as x509 from '@peculiar/x509';
import { createApp } from '../src/app.js';
import { isLocal, isNeighbour } from '../src/network.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 400; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what || f}`); };

async function start(options = {}) {
  const dataDir = options.dataDir || fs.mkdtempSync(path.join(root, 'x'));
  const a = await createApp({ dataDir, allowHttp: true, ...options });
  for (const s of [a.server, a.httpsServer].filter(Boolean)) { s.listen(0, '127.0.0.1'); await once(s, 'listening'); }
  const base = `http://127.0.0.1:${a.server.address().port}`;
  let cookie = '';
  const api = async (method, url, body, headers) => {
    const r = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    if (r.headers.get('set-cookie')) cookie = r.headers.get('set-cookie').split(';')[0];
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const stop = async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  return { ...a, dataDir, base, api, stop };
}

/** Real MQTT broker; keeps retained messages like Mosquitto does. */
async function broker(login) {
  const b = await Aedes.createBroker({ authenticate: (c, u, p, cb) => (!login || (u === login[0] && String(p) === login[1]) ? cb(null, true) : cb(Object.assign(new Error('no'), { returnCode: 5 }), false)) });
  const kept = new Map();
  b.on('publish', (p) => { if (p.retain) { if (p.payload.length) kept.set(p.topic, p.payload.toString()); else kept.delete(p.topic); } });
  const s = net.createServer(b.handle);
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  return { b, kept, port, stop: () => new Promise((r) => b.close(() => s.close(r))) };
}

test('setup through a reverse proxy', async () => {
  const s = await start({ tls: true, allowHttp: false });
  const me = { username: 'boss', password: 'long enough', code: s.auth.setupCode };
  const via = (ip, more) => ({ 'X-Forwarded-Proto': 'https', ...(ip && { 'X-Forwarded-For': ip }), Origin: 'https://127.0.0.1', ...more });
  assert.equal((await s.api('GET', 'setup')).status, 403, 'plain http stays closed');
  assert.equal((await s.api('GET', 'setup', undefined, { 'X-Forwarded-Proto': 'http' })).status, 403);
  assert.deepEqual((await s.api('GET', 'setup', undefined, via('192.168.1.5'))).body, { needed: true, allowed: true });
  assert.equal((await fetch(s.base, { headers: via('192.168.1.5'), redirect: 'manual' })).status, 200, 'the page itself');
  for (const [name, h] of [['internet', via('203.0.113.9')], ['tunnel in front of the proxy', via('203.0.113.9, 172.18.0.3')], ['Cloudflare', via('172.18.0.3', { 'CF-Connecting-IP': '203.0.113.9' })], ['unknown visitor', via()]]) {
    assert.equal((await s.api('GET', 'setup', undefined, h)).body.allowed, false, name);
    assert.equal((await s.api('POST', 'setup', me, h)).status, 403, name);
  }
  assert.equal((await s.api('GET', 'settings', undefined, via('192.168.1.5'))).status, 401);
  assert.equal(s.settings.all.trustProxy, false, 'a refused attempt changes nothing');
  const r = await fetch(`${s.base}/api/setup`, { method: 'POST', headers: { 'X-MDM': '1', 'content-type': 'application/json', ...via('192.168.1.5', { Origin: 'https://127.0.0.1:18444' }) }, body: JSON.stringify(me) });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('set-cookie'), /Secure/);
  assert.deepEqual([s.settings.all.trustProxy, s.settings.all.httpsUrl], [true, 'https://127.0.0.1:18444']);
  assert.equal((await s.api('POST', 'login', me, via('203.0.113.9'))).status, 200, 'afterwards the proxy is trusted');
  assert.equal((await s.api('POST', 'login', me)).status, 403, 'http without the proxy is not');
  await s.stop();

  const direct = await start({ tls: true, allowHttp: false });
  await direct.auth.first(me);
  assert.equal((await direct.api('POST', 'login', me, via('192.168.1.5'))).status, 403, 'only a new server opens up like this');
  await direct.stop();

  const nets = { eth0: [{ address: '172.10.1.2', family: 'IPv4', cidr: '172.10.1.2/24' }], eth1: [{ address: '2001:db8::2', family: 'IPv6', cidr: '2001:db8::2/64' }] };
  for (const [ip, yes] of [['::ffff:172.10.1.9', true], ['172.10.3.9', false], ['2001:db8::9', true], ['2001:db9::9', false], ['', false]]) assert.equal(isNeighbour(ip, nets), yes, ip);
});

async function certificate(name, { days = 30 } = {}) {
  const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
  const keys = await crypto.webcrypto.subtle.generateKey(alg, true, ['sign', 'verify']);
  const c = await x509.X509CertificateGenerator.createSelfSigned({ name: `CN=${name}`, keys, signingAlgorithm: alg, notBefore: new Date(Date.now() - 40 * 86400_000), notAfter: new Date(Date.now() + days * 86400_000), extensions: [new x509.SubjectAlternativeNameExtension([{ type: 'dns', value: name }])] }, crypto.webcrypto);
  const der = Buffer.from(await crypto.webcrypto.subtle.exportKey('pkcs8', keys.privateKey));
  return { cert: c.toString('pem'), key: crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }).export({ type: 'pkcs8', format: 'pem' }) };
}

test('a new server starts with the setup page', async () => {
  const s = await start();
  assert.deepEqual((await s.api('GET', 'setup')).body, { needed: true, allowed: true });
  assert.equal((await s.api('GET', 'overview')).status, 401);
  assert.equal((await s.api('POST', 'login', { username: 'admin', password: 'admin' })).status, 401);
  assert.match(s.auth.setupCode, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  const me = { username: 'Boss', password: 'long enough', language: 'nl', code: s.auth.setupCode };
  for (const code of [undefined, '', 'AAAA-AAAA', null, {}]) assert.equal((await s.api('POST', 'setup', { ...me, code })).status, 403, `code ${code}`);
  s.auth.byAddress.clear('127.0.0.1');
  assert.ok(!JSON.stringify((await s.api('GET', 'setup')).body).includes(me.code));
  me.code = me.code.toLowerCase().replace('-', ' '); // as people type it
  assert.equal((await s.api('POST', 'setup', me, { 'X-Forwarded-For': '203.0.113.9' })).status, 403, 'not from the internet');
  assert.equal((await s.api('POST', 'setup', { ...me, password: 'short' })).status, 400);
  assert.equal((await s.api('POST', 'setup', { ...me, language: 'xx' })).status, 400);
  assert.equal((await s.api('GET', 'setup')).body.needed, true, 'a failed attempt changes nothing');
  const both = await Promise.all([s.api('POST', 'setup', me), s.api('POST', 'setup', { ...me, username: 'thief' })]);
  assert.deepEqual(both.map((x) => x.status).sort(), [200, 409], 'only one can win');
  const o = (await s.api('GET', 'overview')).body;
  assert.deepEqual([o.me.admin, o.me.language, o.setup, s.settings.all.language], [true, 'nl', true, 'nl']);
  assert.equal((await s.api('POST', 'setup', me)).status, 409);
  assert.deepEqual((await s.api('GET', 'setup')).body.needed, false);
  assert.equal((await s.api('POST', 'setup/finish')).status, 200);
  assert.equal((await s.api('GET', 'overview')).body.setup, undefined);
  await s.stop();
  for (const [ip, yes] of [['192.168.1.5', 1], ['::ffff:172.18.0.1', 1], ['fe80::1%eth0', 1], ['8.8.8.8', 0], ['172.32.0.1', 0], ['2001:db8::1', 0], ['x', 0]]) assert.equal(isLocal(ip), !!yes, ip);
});

test('a new server can start from a backup', async () => {
  const a = await start({ tls: true, adminPassword: 'secret123' });
  a.settings.save({ backup: { passphrase: 'long passphrase é' }, trustProxy: true, proxies: ['203.0.113.1'], httpsUrl: 'https://old.example.com' });
  const file = fs.readFileSync(a.backups.path(await a.backups.create()));

  const blocked = path.join(root, 'no-folder');
  const b = await start({ tls: true, allowHttp: false, backupDir: blocked });
  fs.rmSync(blocked, { recursive: true }); // like a folder that the server cannot write to
  const via = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '192.168.1.5', Origin: 'https://127.0.0.1' };
  const put = async (body, code, passphrase, headers) => {
    const r = await fetch(`${b.base}/api/setup/restore`, { method: 'PUT', headers: { 'X-MDM': '1', ...via, 'X-Setup-Code': encodeURIComponent(code), 'X-Passphrase': encodeURIComponent(passphrase), ...headers }, body });
    return [r.status, (await r.json()).msg];
  };
  const code = b.auth.setupCode;
  assert.equal((await b.api('POST', 'setup/check', { code: 'AAAA-AAAA' }, via)).status, 403);
  assert.equal((await b.api('POST', 'setup/check', { code }, via)).status, 200);
  assert.equal((await put('x', 'AAAA-AAAA', ''))[0], 403);
  assert.equal((await put('x', code, '', { 'X-Forwarded-For': '203.0.113.9' }))[0], 403, 'not from the internet');
  assert.match((await put(file, code, ''))[1], /encrypted/);
  assert.match((await put(file, code, 'wrong'))[1], /Incorrect passphrase/);
  assert.equal((await put('nonsense', code, ''))[0], 400);
  assert.equal(b.auth.needsSetup, true, 'a failed attempt changes nothing');

  const both = await Promise.all([put(file, code, 'long passphrase é'), put(file, code, 'long passphrase é')]);
  assert.deepEqual(both.map(([status]) => status).sort(), [200, 409], 'only one can win');
  assert.equal(b.tls.pin, a.tls.pin, 'tablets keep trusting the server');
  assert.deepEqual([b.settings.all.trustProxy, b.settings.all.proxies, b.settings.all.httpsUrl], [true, [], 'https://old.example.com'], 'the proxy in use keeps working');
  assert.deepEqual(fs.readdirSync(b.dataDir).filter((f) => f.endsWith('.part')), []);
  assert.equal((await b.api('GET', 'setup', undefined, via)).body.needed, false);
  assert.equal((await put(file, code, 'long passphrase é'))[0], 409);
  assert.equal((await b.api('POST', 'setup/check', { code }, via)).status, 409);
  assert.equal((await b.api('POST', 'login', { username: 'admin', password: 'secret123' }, via)).status, 200);
  assert.equal((await b.api('GET', 'overview', undefined, via)).body.setup, undefined, 'the other steps are not needed');
  await a.stop();
  await b.stop();
});

test('Home Assistant: test, turn on, change and turn off from the settings', async () => {
  const s = await start({ adminPassword: 'secret123' });
  await s.api('POST', 'login', { username: 'admin', password: 'secret123' });
  const e = await s.enrollments.create({ name: 'Hall', server: 'http://10.0.0.2:8080' }, 'test');
  const { deviceId } = s.devices.enroll({ token: e.token });
  const [one, two] = [await broker(['ha', 'right']), await broker()];
  const good = { host: '127.0.0.1', port: one.port, user: 'ha', password: 'right' };
  const attempt = async (m) => { const r = await s.api('POST', 'settings/testmqtt', m); return [r.status, r.body.msg]; };
  assert.deepEqual(await attempt(good), [200, undefined]);
  assert.match((await attempt({ ...good, password: 'wrong' }))[1], /refuses the user name/);
  assert.match((await attempt({ ...good, port: 1 }))[1], /Nothing answers/);
  assert.match((await attempt({ ...good, host: 'does-not-exist.invalid' }))[1], /was not found/);
  assert.equal((await attempt({ ...good, host: 'mqtt://x' }))[0], 400);
  assert.equal(s.settings.all.mqtt.enabled, false, 'testing saves nothing');
  one.b.authorizeSubscribe = (c, sub, cb) => cb(null, null);
  assert.match((await attempt(good))[1], /may not read and write/);
  one.b.authorizeSubscribe = (c, sub, cb) => cb(null, sub);

  const status = async () => (await s.api('GET', 'settings/mqtt')).body;
  const save = (mqtt) => s.api('PATCH', 'settings', { mqtt });
  assert.equal((await status()).state, 'off');
  assert.equal((await save({ enabled: true })).status, 400, 'no address');
  const v = await save({ ...good, enabled: true });
  assert.equal(v.status, 200);
  assert.ok(v.body.mqtt.passwordSet && !JSON.stringify(v.body).includes('"right"'));
  const config = `homeassistant/device/tablora_${deviceId}/config`;
  await until(() => one.kept.has(config) && one.kept.get('tablora/status') === 'online', 'discovery');
  assert.equal((await status()).state, 'connected');
  assert.equal((await status()).seen, null);
  one.b.publish({ topic: 'homeassistant/status', payload: Buffer.from('online'), qos: 0, retain: false }, () => {});
  await until(async () => (await status()).seen, 'Home Assistant is heard');

  // Another broker: gone from the first, and the password does not travel along by itself.
  assert.equal((await save({ port: two.port })).status, 400);
  assert.equal((await save({ port: two.port, user: '', password: '' })).status, 200);
  await until(() => two.kept.has(config), 'moved');
  await until(() => !one.kept.size, `left nothing behind: ${[...one.kept.keys()]}`);
  await save({ enabled: false });
  await until(() => !two.kept.size, 'removed from Home Assistant');
  assert.equal((await status()).state, 'off');

  await save({ enabled: true });
  await until(async () => (await status()).state === 'connected', 'on again');
  await two.stop();
  await until(async () => (await status()).state === 'error', 'a lost connection shows');
  await s.stop();
  await one.stop();
});

test('uploading a certificate and going back to our own', async () => {
  const s = await start({ adminPassword: 'secret123', tls: true });
  await s.api('POST', 'login', { username: 'admin', password: 'secret123' });
  const good = await certificate('mdm.example.com');
  const put = (certificate, extra) => s.api('PATCH', 'settings', { httpsUrl: 'https://mdm.example.com', ...extra, certificate });
  const peer = async () => {
    const c = nodeTls.connect({ host: '127.0.0.1', port: s.httpsServer.address().port, rejectUnauthorized: false });
    await once(c, 'secureConnect');
    const { subject } = c.getPeerCertificate();
    c.destroy();
    return subject.CN;
  };
  const refused = async (c, re, extra) => { const r = await put(c, extra); assert.equal(r.status, 400); assert.match(r.body.msg, re); };
  await refused({ cert: 'x', key: good.key }, /not a valid certificate/);
  await refused({ cert: good.cert, key: 'x' }, /cannot be read/);
  await refused({ cert: good.cert, key: (await certificate('a.b')).key }, /does not belong/);
  await refused({ cert: good.cert }, /both/);
  await refused(await certificate('mdm.example.com', { days: -1 }), /expired/);
  await refused(good, /not valid for/, { httpsUrl: 'https://other.example.com' });
  assert.deepEqual([await peer(), s.settings.all.httpsUrl], ['Tablora server', ''], 'nothing was saved');

  const r = await put(good);
  assert.equal(r.status, 200);
  assert.ok(r.body.tls.custom.validTo && !r.body.tls.own && !JSON.stringify(r.body).includes('PRIVATE'));
  assert.equal(await peer(), 'mdm.example.com', 'in use without a restart');
  assert.equal((await s.api('POST', 'enrollments', { server: 'https://mdm.example.com' })).body.pin, undefined);

  // A backup takes the certificate along; restoring an older one removes it again.
  s.settings.save({ backup: { plain: true } });
  const before = (await s.api('POST', 'backups')).body.backups[0].name;
  assert.equal((await put(null)).body.tls.own, true);
  assert.equal(await peer(), 'Tablora server');
  assert.equal((await s.api('POST', `backups/${before}/restore`, {})).status, 200);
  assert.equal(await peer(), 'mdm.example.com');
  await s.stop();

  fs.writeFileSync(path.join(s.dataDir, 'tls', 'custom.key'), 'broken');
  const again = await start({ dataDir: s.dataDir, tls: true });
  assert.equal(again.tls.own, true, 'a broken certificate does not lock anyone out');
  await again.stop();
});

test('lost password: reset on the server', async () => {
  const s = await start();
  await s.api('POST', 'setup', { username: 'boss', password: 'forgotten!', code: s.auth.setupCode });
  await s.stop();
  const run = (...args) => execFileSync(process.execPath, [path.join(import.meta.dirname, '../src/reset.js'), ...args], { env: { ...process.env, DATA_DIR: s.dataDir }, stdio: 'pipe' }).toString();
  assert.throws(() => run('nobody'));
  const [, password] = /"boss": (\S+)/.exec(run());
  const again = await start({ dataDir: s.dataDir });
  assert.equal((await again.api('POST', 'login', { username: 'boss', password: 'forgotten!' })).status, 401);
  assert.equal((await again.api('POST', 'login', { username: 'boss', password })).status, 200);
  assert.ok(!fs.existsSync(path.join(s.dataDir, 'reset.json')));
  await again.stop();
});
