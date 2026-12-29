import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { qrPayload } from '../src/enrollment.js';
import { COMMANDS, HomeAssistant, discoveryPayload } from '../src/mqtt.js';
import { inRanges, isRange, suggestRange } from '../src/network.js';
import { validateCombination, validateConfig, DEFAULTS } from '../src/schema.js';
import { Store } from '../src/store.js';
import { SECURE_KIOSK } from '../web/src/presets.js';
import { cleanInfo, cleanState } from '../src/tabletData.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 400; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what || f}`); };

async function start(t, options = {}) {
  const dataDir = options.dataDir || fs.mkdtempSync(path.join(root, 'x'));
  const a = await createApp({ dataDir, adminPassword: 'secret123', allowHttp: true, ...options });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const host = `127.0.0.1:${a.server.address().port}`;
  const base = `http://${host}`;
  /** A browser: remembers its cookies. */
  const browser = () => {
    const jar = new Map();
    return async (method, url, body, headers) => {
      const r = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie: [...jar].map((x) => x.join('=')).join('; '), 'content-type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
      for (const c of r.headers.getSetCookie()) jar.set(...c.split(';')[0].split(/=(.*)/s));
      return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
    };
  };
  const api = browser();
  if (!options.dataDir) await api('POST', 'login', { username: 'admin', password: 'secret123' });
  const enroll = async (name) => {
    const code = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    return a.devices.enroll({ token: code.token });
  };
  const connect = async ({ deviceId, deviceToken }) => {
    const ws = new WebSocket(`ws://${host}/device/ws`, { headers: { authorization: `Bearer ${deviceId}:${deviceToken}` } });
    await once(ws, 'open');
    return ws;
  };
  const stop = async () => { a.devices.disconnectAll(); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  if (t) t.after(() => a.server.listening && stop());
  return { ...a, dataDir, base, host, browser, api, enroll, connect, stop };
}
const login = (api, username, password, headers) => api('POST', 'login', { username, password }, headers);

test('a websocket request with a strange path does not stop the server', async (t) => {
  const s = await start(t);
  for (const url of ['//', '//[', 'http://[x', '/device/ws', '*']) {
    const c = net.connect(s.server.address().port, '127.0.0.1');
    c.write(`GET ${url} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
    c.resume();
    await once(c, 'close');
  }
  assert.equal((await s.api('GET', 'overview')).status, 200);
});

test('the address of the app in the QR code does not enroll a tablet', async (t) => {
  const s = await start(t);
  s.store.data.releases.push({ id: 'a1', package: 'nl.tablora.agent', versionCode: 1, versionName: '1', cert: 'c' });
  fs.writeFileSync(s.store.apkPath({ id: 'a1' }), 'apk');
  const code = await s.enrollments.create({ server: 'http://10.0.0.2:8080' }, 'test');
  const { apkToken } = s.enrollments.list[0];
  const q = qrPayload({ server: 'https://s', apkServer: 'http://s', token: code.token, apkToken, cert: 'c' });
  const url = q['android.app.extra.PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION'];
  assert.ok(url.includes(apkToken) && !url.includes(code.token));
  const get = async (token) => (await fetch(`${s.base}/enroll/${token}/tablora.apk`)).status;
  assert.deepEqual([await get(apkToken), await get(code.token), await get('x')], [200, 404, 404]);
  assert.throws(() => s.devices.enroll({ token: apkToken }), /invalid/);
  assert.ok(!JSON.stringify((await s.api('GET', 'overview')).body).includes(apkToken));
  s.devices.enroll({ token: code.token });
  assert.equal(await get(apkToken), 404, 'used up');
  // A code that was made before the update keeps working.
  await s.enrollments.create({ server: 'http://10.0.0.2:8080' }, 'test');
  delete s.enrollments.list[0].apkToken;
  assert.equal(await get(s.enrollments.list[0].token), 200);
});

test('logging in: attempts are limited per address and per user', async (t) => {
  const s = await start(t);
  s.settings.save({ trustProxy: true });
  await s.auth.create({ username: 'other', password: 'secret123' });
  const thief = s.browser();
  const attempt = async (i, name = 'admin') => (await login(thief, name, 'wrong', { 'X-Forwarded-For': `10.0.0.${i}` })).status;
  const seen = [];
  for (let i = 0; i < 25; i++) seen.push(await attempt(i));
  assert.deepEqual([seen.filter((x) => x === 401).length, seen.at(-1)], [20, 429], 'another address does not help');
  const blocked = await login(thief, 'admin', 'secret123', { 'X-Forwarded-For': '10.0.0.99' });
  assert.deepEqual([blocked.status, blocked.body.params], [429, { minutes: 15 }]);
  // The user is not locked out in a browser that was used before, and others notice nothing.
  assert.equal((await login(s.api, 'admin', 'secret123')).status, 200);
  assert.equal((await login(s.browser(), 'other', 'secret123')).status, 200);
  assert.equal((await login(thief, 'admin', 'secret123', { 'X-Forwarded-For': '10.0.0.98', cookie: `mdm_known=${s.auth.users[0].id}.x` })).status, 429);

  const one = [];
  for (let i = 0; i < 9; i++) one.push((await login(thief, `u${i}`, 'x')).status);
  assert.deepEqual([one.filter((x) => x === 401).length, one.at(-1)], [8, 429]);
});

test('only the proxy in the settings may name the visitor', async (t) => {
  const s = await start(t, { allowHttp: false });
  const h = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-For': '10.1.2.3' };
  const ip = () => s.store.log()[0].target;
  s.settings.save({ trustProxy: true });
  assert.equal((await login(s.api, 'admin', 'secret123', h)).status, 200);
  assert.equal(ip(), '10.1.2.3');
  const save = (proxies) => s.api('PATCH', 'settings', { proxies }, h);
  assert.equal((await s.api('GET', 'settings', undefined, h)).body.proxySeen, '127.0.0.1');
  assert.equal((await save(['10.9.9.9'])).status, 400, 'would lock out this browser');
  assert.equal((await save(['10.0.0.0/99'])).status, 400);
  assert.equal((await save(['127.0.0.0/8'])).status, 200);
  s.settings.save({ proxies: ['10.9.9.9'] });
  assert.equal((await login(s.browser(), 'admin', 'secret123', h)).status, 403, 'not the proxy, so this is plain http');

  assert.deepEqual(['1.2.3.4', '1.2.3.0/24', '::1', 'fd00::/8', '1.2.3.4/33', '1.2.3.4/', 'x', '1.2.3.4/8/8', ''].map(isRange), [true, true, true, true, false, false, false, false, false]);
  assert.deepEqual([inRanges('::ffff:172.18.0.3', ['172.18.0.0/16']), inRanges('fd00::1', ['1.1.1.1', 'fd00::/8']), inRanges('', ['0.0.0.0/0'])], [true, true, false]);
  assert.deepEqual([suggestRange('::ffff:172.18.0.9'), suggestRange('192.168.1.9')], ['172.16.0.0/12', '192.168.1.9']);
});

test('over our own https nobody can pretend to be a proxy', async (t) => {
  const s = await start(t, { tls: true });
  s.httpsServer.listen(0, '127.0.0.1');
  await once(s.httpsServer, 'listening');
  s.settings.save({ trustProxy: true });
  const { request } = await import('node:https');
  const status = await new Promise((ok, no) => {
    const r = request({ host: '127.0.0.1', port: s.httpsServer.address().port, path: '/api/login', method: 'POST', rejectUnauthorized: false, headers: { 'X-MDM': '1', 'content-type': 'application/json', 'X-Forwarded-For': '10.1.2.3' } }, (res) => { res.resume(); ok(res.statusCode); });
    r.on('error', no);
    r.end(JSON.stringify({ username: 'admin', password: 'secret123' }));
  });
  assert.equal(status, 200);
  assert.equal(s.store.log()[0].target, '127.0.0.1');
});

test('whatever a tablet reports, the server keeps running', async (t) => {
  const s = await start(t);
  const a = await s.enroll('Bad');
  const ws = await s.connect(a);
  const d = () => s.devices.get(a.deviceId);
  const wrong = [5, null, 'x', [], [5], { a: 1 }, true];
  for (const x of wrong) {
    ws.send(JSON.stringify({ type: 'hello', info: Object.fromEntries(['versionCode', 'features', 'packages', 'android', 'patch', 'model', 'sdk', 'other'].map((k) => [k, x])) }));
    ws.send(JSON.stringify({ type: 'hello', info: x }));
    ws.send(JSON.stringify({ type: 'state', state: Object.fromEntries(['battery', 'networkProblems', 'lostAt', 'storageTotal', 'currentUrl', 'locked'].map((k) => [k, x])) }));
    ws.send(JSON.stringify({ type: 'state', state: x }));
    ws.send(JSON.stringify(x));
  }
  ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 7, features: 5, packages: { 'a.b': 1, 'c.d': 'x' } } }));
  await until(() => d().info.versionCode === 7, 'the last message');
  assert.deepEqual(d().info, { versionCode: 7, packages: { 'a.b': 1 } });
  s.alerts.checkAll();
  assert.equal((await s.api('GET', 'overview')).status, 200);

  // Stored by an older version.
  ws.close();
  await until(() => !s.devices.conns.size, 'disconnected');
  d().info = { versionCode: 1, features: 5, patch: {} };
  await s.stop();
  const again = await start(t, { dataDir: s.dataDir });
  assert.deepEqual(again.devices.get(a.deviceId).info, { versionCode: 1 });
  again.alerts.checkAll();

  assert.deepEqual(cleanInfo(JSON.parse('{"__proto__":{"x":1},"new":"y","list":[1]}')), { new: 'y' });
  assert.equal(cleanState({ currentUrl: 'x'.repeat(9999) }).currentUrl.length, 2000);
});

test('profiles: users only see and assign those on their own tablets', async (t) => {
  const s = await start(t);
  const [mine, other] = [await s.enroll('Mine'), await s.enroll('Other')];
  const secret = (await s.api('POST', 'profiles', { name: 'Secret', config: { pin: '4711' }, tablets: [other.deviceId] })).body.id;
  const own = (await s.api('POST', 'profiles', { name: 'Own', config: { pin: '1234' }, tablets: [mine.deviceId] })).body.id;
  await s.auth.create({ username: 'helper', password: 'secret123', permissions: ['config'], devices: [mine.deviceId] });
  await s.auth.create({ username: 'viewer', password: 'secret123', devices: [mine.deviceId] });
  const helper = s.browser(), viewer = s.browser();
  await login(helper, 'helper', 'secret123');
  await login(viewer, 'viewer', 'secret123');
  const seen = async (api) => (await api('GET', 'overview')).body.profiles;
  assert.deepEqual((await seen(s.api)).length, 3);
  assert.deepEqual((await seen(helper)).map((p) => [p.name, p.config.pin]), [['Default', undefined], ['Own', '1234']]);
  assert.deepEqual((await seen(viewer)).map((p) => Object.keys(p)), [['id', 'name'], ['id', 'name']]);
  const assign = async (api, profileIds) => (await api('PATCH', `devices/${mine.deviceId}`, { profileIds })).status;
  assert.equal(await assign(helper, [secret, own]), 403, 'that would show its PIN');
  assert.equal(await assign(helper, ['default', own]), 200);
  assert.equal(await assign(s.api, [secret, own]), 200);
  assert.equal((await seen(helper)).some((p) => p.id === secret), true);
});

test('failed logins are in the log, and too many of them give an alert', async (t) => {
  const s = await start(t);
  const events = [];
  s.alerts.channels.push({ add: (e) => events.push(e), close() {} });
  const log = () => s.store.log().filter((x) => x.action.startsWith('Login failed'));
  await login(s.browser(), 'admin', 'wrong');
  await login(s.browser(), 'my-password', 'x');
  assert.deepEqual(log().map((x) => [x.user, x.action, x.target]), [['Tablora', 'Login failed: unknown user name', '127.0.0.1'], ['admin', 'Login failed', '127.0.0.1']]);
  assert.ok(!JSON.stringify(s.store.log()).includes('my-password'));
  assert.equal(events.length, 0);
  for (let i = 0; i < 9; i++) await login(s.browser(), 'admin', 'wrong');
  assert.equal(log().length, 8, 'refused attempts are not logged one by one');
  assert.deepEqual(events.map((e) => [e.event, e.message]), [['login', 'too many failed logins for admin, last from 127.0.0.1']]);
});

test('sensitive actions need the password again after a while', async (t) => {
  const s = await start(t);
  const a = await s.enroll('Hall');
  s.settings.save({ backup: { plain: true } });
  const user = { username: 'new', password: 'secret123' };
  assert.equal((await s.api('POST', 'users', user)).status, 200, 'right after logging in');
  const later = () => { for (const x of s.auth.sessions.values()) x.provenAt = 0; };
  later();
  for (const [method, url, body] of [['POST', 'users', user], ['DELETE', `users/${s.auth.users[1].id}`], ['POST', 'roles', { name: 'x' }], ['POST', 'backups'], ['GET', 'backups/x'], ['POST', 'backups/x/restore', {}], ['PUT', 'restore', {}],
    ['POST', 'scripts', { name: 'x', text: 'id' }], ['POST', `devices/${a.deviceId}/script`, { text: 'id' }], ['POST', `devices/${a.deviceId}/actions/wipe?queue=1`], ['POST', `devices/${a.deviceId}/actions/releaseOwner`], ['GET', 'me/recent']]) {
    const r = await s.api(method, url, body);
    assert.deepEqual([r.status, r.body.needConfirm], [403, true], `${method} ${url}`);
  }
  assert.equal(s.devices.get(a.deviceId).queue?.length || 0, 0);
  assert.equal((await s.api('GET', 'overview')).status, 200, 'the rest just works');
  assert.equal((await s.api('POST', 'me/confirm', { secret: 'wrong' })).status, 400);
  assert.equal((await s.api('POST', 'backups')).status, 403);
  assert.equal((await s.api('POST', 'me/confirm', { secret: 'secret123' })).status, 200);
  assert.equal((await s.api('POST', 'backups')).status, 200);
  const seen = [];
  for (let i = 0; i < 9; i++) seen.push((await s.api('POST', 'me/confirm', { secret: 'wrong' })).status);
  assert.deepEqual([seen[0], seen.at(-1)], [400, 429]);
  assert.equal((await s.api('POST', 'me/password', { current: 'secret123', next: 'other1234' })).status, 429, 'no other way to keep guessing');
});

test('tablets over https only', async (t) => {
  const s = await start(t);
  const a = await s.enroll('Hall');
  assert.equal((await s.api('PATCH', 'settings', { httpsOnly: true })).status, 400, 'this server has no https');
  s.settings.save({ trustProxy: true });
  const ws = await s.connect(a);
  assert.deepEqual((await s.api('GET', 'settings')).body.onHttp, ['Hall']);
  const closed = once(ws, 'close');
  assert.equal((await s.api('PATCH', 'settings', { httpsOnly: true })).status, 200);
  await closed;
  const headers = { authorization: `Bearer ${a.deviceId}:${a.deviceToken}` };
  const ping = async (more) => (await fetch(`${s.base}/device/ping`, { headers: { ...headers, ...more } })).status;
  assert.deepEqual([await ping(), await ping({ 'X-Forwarded-Proto': 'https' })], [403, 200]);
  await assert.rejects(s.connect(a), /403/);
  assert.equal((await s.api('POST', 'enrollments', { server: 'http://10.0.0.2:8080' })).status, 400);
  assert.equal((await s.api('POST', 'enrollments', { server: 'https://mdm.example.com' })).status, 200);
});

test('backups are encrypted unless an administrator chooses otherwise', async (t) => {
  const s = await start(t);
  assert.equal((await s.api('POST', 'backups')).status, 400);
  assert.match((await s.backups.tick()).error, /passphrase/, 'the log and the alerts say so');
  await s.api('PATCH', 'settings', { backup: { plain: true } });
  assert.equal((await s.api('POST', 'backups')).status, 200);
  await s.api('PATCH', 'settings', { backup: { passphrase: 'long passphrase' } });
  assert.equal(s.settings.all.backup.plain, false);

  // An installation that made backups without a passphrase keeps doing so.
  s.settings.save({ backup: { passphrase: '', plain: false } });
  s.store.data.version = 7;
  await s.stop();
  const again = await start(t, { dataDir: s.dataDir });
  assert.equal(again.settings.all.backup.plain, true);
});

test('db.json.old goes away after a month', async () => {
  const dir = fs.mkdtempSync(path.join(root, 'x'));
  const file = path.join(dir, 'db.json.old');
  fs.writeFileSync(file, '{}');
  const { now } = Date;
  try {
    new Store(dir).close();
    assert.ok(fs.existsSync(file));
    Date.now = () => now() + 31 * 86400_000;
    new Store(dir).close();
    assert.ok(!fs.existsSync(file));
  } finally {
    Date.now = now;
  }
});

test('Home Assistant only gets the commands that are allowed', async (t) => {
  const s = await start(t);
  const { deviceId } = await s.enroll('Hall');
  const v = s.devices.view(deviceId);
  assert.deepEqual(Object.keys(COMMANDS).filter((k) => !discoveryPayload(v).components[k]?.command_topic), [], 'every command is known');
  const c = discoveryPayload(v, 'en', ['screen']).components;
  assert.ok(c.screen.command_topic && c.battery.name);
  assert.deepEqual([c.kiosk, c.reboot], [{ platform: 'switch' }, { platform: 'button' }]);
  assert.equal((await s.api('PATCH', 'settings', { mqtt: { commands: ['wipe'] } })).status, 400);
  assert.equal(s.settings.all.mqtt.commands.length, Object.keys(COMMANDS).length, 'existing connections keep working');
  assert.ok(HomeAssistant);
});

test('a tablet logs in with a key of its own', async (t) => {
  const s = await start(t);
  const a = await s.enroll('Hall');
  const id = a.deviceId;
  const pair = () => crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { publicKey, privateKey } = pair();
  const post = async (url, body, token) => {
    const r = await fetch(`${s.base}/device/${url}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${id}:${token}` }) }, body: JSON.stringify(body) });
    return { status: r.status, ...(await r.json()) };
  };
  const ping = async (token) => (await fetch(`${s.base}/device/ping`, { headers: { authorization: `Bearer ${id}:${token}` } })).status;
  const sign = (purpose, nonce, key = privateKey) => crypto.sign('sha256', Buffer.from(`${purpose}\n${id}\n${nonce}`), key).toString('base64');
  const der = (k) => k.export({ format: 'der', type: 'spki' }).toString('base64');
  const nonce = async () => (await post('challenge', { id })).nonce;

  assert.equal((await post('challenge', { id })).known, false);
  let n = await nonce();
  assert.equal((await post('key', { key: der(publicKey), nonce: n, signature: sign('tablora-key', n) })).status, 401, 'only the tablet itself');
  assert.equal((await post('key', { key: der(publicKey), nonce: n, signature: sign('tablora-key', n, pair().privateKey) }, a.deviceToken)).status, 400);
  assert.equal((await post('key', { key: 'x', nonce: n, signature: 'x' }, a.deviceToken)).status, 400);
  assert.equal((await post('key', { key: der(publicKey), nonce: n, signature: sign('tablora-key', n) }, a.deviceToken)).status, 200);
  assert.equal(await ping(a.deviceToken), 401, 'the token is worthless from now on');
  assert.equal((await post('challenge', { id })).known, true);

  n = await nonce();
  const good = { id, nonce: n, signature: sign('tablora-session', n) };
  assert.equal((await post('session', { ...good, signature: sign('tablora-key', n) })).status, 401);
  assert.equal((await post('session', { ...good, signature: sign('tablora-session', n, pair().privateKey) })).status, 401);
  const { token, seconds } = await post('session', good);
  assert.deepEqual([await ping(token), seconds], [200, 86400]);
  assert.equal((await post('session', good)).status, 401, 'a nonce works once');
  assert.equal((await post('session', { ...good, nonce: `${Date.now()}.x.y` })).status, 401, 'only nonces of this server');
  const view = (await s.api('GET', 'overview')).body.devices[0];
  assert.deepEqual([view.ownKey, 'key' in view], [true, false]);

  for (const x of s.devices.keys.sessions.values()) x.exp = 1;
  assert.equal(await ping(token), 401, 'expired');
  // A backup from before the key was put back.
  delete s.devices.get(id).key;
  assert.equal(await ping(a.deviceToken), 200);
});

test('a wrong PIN on a tablet gives an alert', async (t) => {
  const s = await start(t);
  const a = await s.enroll('Hall');
  const ws = await s.connect(a);
  const say = async (pinFails) => {
    ws.send(JSON.stringify({ type: 'state', state: { battery: 50, charging: true, pinFails } }));
    await until(() => s.devices.get(a.deviceId).state.pinFails === pinFails, 'state');
  };
  const alerts = () => s.devices.view(a.deviceId).alerts.map((x) => x.msg);
  await say(4);
  assert.deepEqual(alerts(), []);
  await say(5);
  assert.deepEqual(alerts(), ['wrong PIN entered {count} times']);
  await say(0);
  assert.deepEqual(alerts(), []);
});

test('answers of the server are not kept, and the settings of the secure kiosk are valid', async (t) => {
  const s = await start(t);
  const r = await s.api('GET', 'overview');
  assert.equal(r.headers.get('cache-control'), 'no-store');
  assert.match(r.headers.get('content-security-policy'), /base-uri 'none'; form-action 'self'/);
  validateCombination({ ...DEFAULTS, ...validateConfig(SECURE_KIOSK) });
});
