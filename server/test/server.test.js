import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { qrPayload } from '../src/enrollment.js';
import { Store } from '../src/store.js';
import { discoveryPayload, handleCommand } from '../src/mqtt.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
const { server, store, devices, enrollments } = await createApp({ dataDir: dir, adminPassword: 'secret' });
let base, cookie, cred;
const api = (method, url, body, headers = {}) =>
  fetch(`${base}/api/${url}`, {
    method,
    headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json', ...headers },
    body: body && (typeof body === 'string' ? body : JSON.stringify(body)),
  });

/** Fake tablet: remembers commands and performs file transfers. */
const seen = [];
const files = {};
function fakeTablet() {
  const ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: cred } });
  ws.on('message', async (raw) => {
    const m = JSON.parse(raw);
    seen.push(m);
    if (!m.id) return;
    let reply = { ok: true };
    if (m.cmd === 'fs.send') {
      if (!files[m.args.path]) reply = { ok: false, error: 'The file does not exist' };
      else await fetch(`${base}/device/transfers/${m.args.transferId}?name=a.txt`, { method: 'PUT', headers: { authorization: cred }, body: files[m.args.path] });
    }
    if (m.cmd === 'fs.receive') {
      const r = await fetch(`${base}/device/transfers/${m.args.transferId}`, { headers: { authorization: cred } });
      files[m.args.path] = await r.text();
    }
    ws.send(JSON.stringify({ type: 'result', id: m.id, ...reply }));
  });
  return ws;
}

test('server', async (t) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
  let id, tablet;

  await t.test('the admin page needs a login and the X-MDM header', async () => {
    assert.equal((await fetch(`${base}/api/overview`)).status, 401);
    assert.equal((await fetch(`${base}/api/login`, { method: 'POST' })).status, 403);
    assert.equal((await api('POST', 'login', { username: 'admin', password: 'wrong' })).status, 401);
    const r = await api('POST', 'login', { username: 'Admin', password: 'secret' });
    assert.equal(r.status, 200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    assert.equal((await api('GET', 'overview')).status, 200);
  });

  await t.test('enrolling needs the right code', async () => {
    const enroll = (token) => fetch(`${base}/device/enroll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name: 'Kitchen' }) });
    assert.equal((await enroll('wrong')).status, 401);
    const code = await (await api('POST', 'enrollments', { name: 'Kitchen', server: 'http://10.0.0.2:8080' })).json();
    assert.equal(code.qr, null); // no MDM APK uploaded yet
    assert.equal((await api('POST', 'enrollments', { server: 'http://localhost:8080' })).status, 400);
    const r = await (await enroll(code.token)).json();
    assert.equal((await enroll(code.token)).status, 401, 'a code works only once');
    id = r.deviceId;
    cred = `Bearer ${r.deviceId}:${r.deviceToken}`;
    assert.ok(!JSON.stringify(await (await api('GET', 'overview')).json()).includes('tokenHash'));
  });

  await t.test('the websocket refuses unknown devices', async () => {
    const ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: 'Bearer 000000000000:x' } });
    const [e] = await once(ws, 'error');
    assert.match(e.message, /401/);
  });

  await t.test('an offline tablet gives 409, an online tablet gets its config', async () => {
    assert.equal((await api('POST', `devices/${id}/actions/reload`)).status, 409);
    tablet = fakeTablet();
    await once(tablet, 'open');
    tablet.send(JSON.stringify({ type: 'hello', info: { model: 'T', versionCode: 1, versionName: '1' } }));
    assert.equal((await api('POST', `devices/${id}/actions/reload`)).status, 200);
    assert.equal(seen[0].cmd, 'config');
  });

  await t.test('config is validated and passed on', async () => {
    assert.equal((await api('PATCH', `devices/${id}`, { config: { url: 'javascript:alert(1)' } })).status, 400);
    assert.equal((await api('PATCH', `devices/${id}`, { config: { nonsense: 1 } })).status, 400);
    assert.equal((await api('PATCH', `devices/${id}`, { config: { kiosk: true, url: 'http://ha:8123' } })).status, 200);
    assert.equal((await api('POST', `devices/${id}/actions/constructor`)).status, 400);
    assert.ok(seen.some((m) => m.cmd === 'config' && m.args.kiosk && m.args.url === 'http://ha:8123'));
  });

  await t.test('uploading and downloading a file', async () => {
    assert.equal((await api('PUT', `devices/${id}/file?path=dir/a.txt`, 'hello')).status, 200);
    assert.equal(files['dir/a.txt'], 'hello');
    const r = await api('GET', `devices/${id}/file?path=dir/a.txt`);
    assert.equal(await r.text(), 'hello');
    assert.match(r.headers.get('content-disposition'), /attachment/);
    assert.equal((await api('GET', `devices/${id}/file?path=gone`)).status, 502);
  });

  await t.test('an invalid APK is refused and cleaned up', async () => {
    assert.equal((await api('PUT', 'releases', 'no apk')).status, 400);
    assert.equal(fs.readdirSync(store.apkDir).length, 0);
  });

  await t.test('the screen only goes to viewers with a valid session and Origin', async () => {
    const url = `${base.replace('http', 'ws')}/api/ws`;
    const evil = new WebSocket(url, { headers: { cookie, origin: 'http://evil.test' } });
    assert.match((await once(evil, 'error'))[0].message, /401/);
    const ui = new WebSocket(url, { headers: { cookie, origin: base } });
    await once(ui, 'open');
    ui.send(JSON.stringify({ type: 'watch', device: id }));
    while (!seen.some((m) => m.cmd === 'screen.start')) await new Promise((r) => setTimeout(r, 10));
    const frame = new Promise((r) => ui.on('message', (d, bin) => bin && r(d)));
    tablet.send(Buffer.from([1, 2, 3]));
    assert.deepEqual([...(await frame)], [1, 2, 3]);
    ui.close();
    while (!seen.some((m) => m.cmd === 'screen.stop')) await new Promise((r) => setTimeout(r, 10));
  });

  await t.test('Home Assistant: discovery and commands', async () => {
    const p = discoveryPayload(devices.view(id));
    for (const c of Object.values(p.components)) assert.ok(c.platform && c.unique_id);
    assert.ok(!p.components.near);
    const v = devices.view(id);
    assert.equal(discoveryPayload({ ...v, config: { ...v.config, proximityWake: true } }).components.near.platform, 'binary_sensor');
    await handleCommand(devices, store, id, 'brightness', '40');
    assert.equal(seen.at(-1).args.value, 40);
    await handleCommand(devices, store, id, 'kiosk', 'OFF');
    assert.equal(devices.view(id).config.kiosk, false);
    await assert.rejects(handleCommand(devices, store, id, 'url', 'file:///etc/passwd'));
  });

  await t.test('profiles: a tablet follows its profile, deviations stay', async () => {
    const p = await (await api('POST', 'profiles', { name: 'Wall', config: { zoom: 150, retrySec: 30 } })).json();
    await api('PATCH', `devices/${id}`, { profileIds: [p.id], config: { retrySec: 5 } });
    assert.equal(devices.view(id).config.zoom, 150);
    await api('PATCH', `profiles/${p.id}`, { name: 'Wall', config: { zoom: 200, retrySec: 60 } });
    assert.equal(devices.view(id).config.zoom, 200);
    assert.equal(devices.view(id).config.retrySec, 5);
    assert.equal(seen.filter((m) => m.cmd === 'config').at(-1).args.zoom, 200);
    assert.match(devices.view(id).config.pin, /^\d{6}$/);
    assert.equal((await api('PATCH', `devices/${id}`, { config: { pin: '' } })).status, 200);
    assert.match(devices.view(id).config.pin, /^\d{6}$/, 'never without a PIN');
    assert.equal((await api('DELETE', `profiles/${p.id}`)).status, 409);
  });

  await t.test('users: permissions per part and per tablet', async () => {
    const adminCookie = cookie;
    const mk = async (username, extra) => (await api('POST', 'users', { username, password: 'tablet-pass-1', ...extra })).json();
    const as = async (username) => { cookie = ''; const r = await api('POST', 'login', { username, password: 'tablet-pass-1' }); assert.equal(r.status, 200); cookie = r.headers.get('set-cookie').split(';')[0]; };
    const kid = await mk('child', { permissions: ['control'], devices: [id] });
    await mk('guest', { permissions: ['control', 'config', 'files', 'apps', 'remote'], devices: [] });
    assert.equal((await api('POST', 'users', { username: 'x1', password: 'short' })).status, 400);

    await as('child');
    const o = await (await api('GET', 'overview')).json();
    assert.equal(o.devices.length, 1);
    assert.ok(!('config' in o.devices[0]) && !('overrides' in o.devices[0]) && !o.users && !JSON.stringify(o.me).includes('password'));
    assert.equal((await api('POST', `devices/${id}/actions/reload`)).status, 200);
    for (const [m, u, b] of [['POST', `devices/${id}/actions/fs.list`], ['POST', `devices/${id}/actions/apps.list`], ['POST', `devices/${id}/actions/loadUrl`, { url: 'http://x' }],
      ['POST', `devices/${id}/actions/wipe`], ['GET', `devices/${id}/file?path=a`], ['PUT', `devices/${id}/file?path=a`, 'x'], ['PATCH', `devices/${id}`, { config: { kiosk: false } }],
      ['DELETE', `devices/${id}`], ['GET', 'audit'], ['POST', 'users', {}], ['PATCH', `users/${kid.id}`, { admin: true }], ['POST', 'enrollments', {}], ['GET', 'enrollments/x'], ['POST', 'profiles', {}], ['PUT', 'releases', 'x'], ['DELETE', 'releases/x']]) {
      assert.equal((await api(m, u, b)).status, 403, `${m} ${u}`);
    }
    const ui = new WebSocket(`${base.replace('http', 'ws')}/api/ws`, { headers: { cookie, origin: base } });
    await once(ui, 'open');
    ui.send(JSON.stringify({ type: 'watch', device: id }));
    assert.match(JSON.parse((await once(ui, 'message'))[0]).message, /do not have permission/);
    const closed = once(ui, 'close');
    const kidCookie = cookie;
    await as('guest');
    assert.equal((await (await api('GET', 'overview')).json()).devices.length, 0);
    assert.equal((await api('POST', `devices/${id}/actions/reload`)).status, 404);

    cookie = adminCookie;
    await api('PATCH', `users/${kid.id}`, { password: 'newpassword1' });
    await closed;
    cookie = kidCookie;
    assert.equal((await api('GET', 'overview')).status, 401, 'the old session ends');
    cookie = adminCookie;
    const me = (await (await api('GET', 'overview')).json()).me;
    assert.equal((await api('DELETE', `users/${me.id}`)).status, 409, 'the last administrator stays');
    assert.ok((await (await api('GET', 'audit')).json()).some((a) => a.user === 'child' && a.action === 'Command: {command}' && a.params.command === 'reload'));
  });

  await t.test('enrollment code for several tablets, expired and withdrawn', async () => {
    const c = await (await api('POST', 'enrollments', { name: 'Hall', maxUses: 2, server: 'http://10.0.0.2:8080' })).json();
    const a = devices.enroll({ token: c.token });
    const b = devices.enroll({ token: c.token });
    assert.deepEqual([a, b].map((x) => devices.get(x.deviceId).name), ['Hall 1', 'Hall 2']);
    assert.throws(() => devices.enroll({ token: c.token }));
    const d = await enrollments.create({ server: 'http://10.0.0.2:8080' }, 'test');
    store.data.enrollments.at(-1).expiresAt = Date.now() - 1;
    assert.throws(() => devices.enroll({ token: d.token }));
    // Open codes can be shown again, by administrators only, and leave no secrets behind.
    const wifi = { ssid: 'Home', password: 'wifi-secret', quoted: true };
    const o = await (await api('POST', 'enrollments', { name: 'Again', maxUses: 2, server: 'http://10.0.0.2:8080', wifi })).json();
    devices.enroll({ token: o.token });
    const again = await (await api('GET', `enrollments/${o.id}`)).json();
    assert.deepEqual([again, again.wifiPassword], [o, true]);
    const overview = await (await api('GET', 'overview')).text();
    assert.ok(overview.includes(o.id) && !overview.includes(o.token) && !overview.includes('wifi-secret'), 'no secrets in the list');
    devices.enroll({ token: o.token });
    assert.ok(!JSON.stringify(store.data.enrollments).includes('wifi-secret'), 'the wifi password is gone with the code');
    assert.equal((await api('GET', `enrollments/${o.id}`)).status, 404, 'used up');
    store.data.enrollments.push({ id: 'old', tokenHash: 'x', name: 'Old', profileIds: ['default'], maxUses: 1, uses: 0, expiresAt: Date.now() + 9e6 });
    assert.equal((await api('GET', 'enrollments/old')).status, 409, 'made by an older version');
    enrollments.remove('old');
    assert.equal((await fetch(`${base}/enroll/${d.token}/tablora.apk`)).status, 404);
    const q = qrPayload({ server: 'http://s', token: 't', apkToken: 'a', cert: 'c', wifi: { ssid: 'home', password: 'secret12' } });
    assert.equal(q['android.app.extra.PROVISIONING_WIFI_SECURITY_TYPE'], 'WPA');
    const ssid = (quoted) => qrPayload({ server: 'http://s', token: 't', cert: 'c', wifi: { ssid: 'home', quoted } })['android.app.extra.PROVISIONING_WIFI_SSID'];
    assert.deepEqual([ssid(false), ssid(true)], ['home', '"home"']);
  });

  await t.test('data of version 0.1 is converted', () => {
    const old = path.join(dir, 'old');
    fs.mkdirSync(old);
    fs.writeFileSync(path.join(old, 'db.json'), JSON.stringify({ enrollToken: 'x', settings: { autoUpdate: true }, releases: [],
      devices: { a: { id: 'a', name: 'A', config: { url: 'http://ha', kiosk: true, zoom: 100, pin: '1234' } } } }));
    const s = new Store(old);
    assert.deepEqual(s.data.devices.a.overrides, { url: 'http://ha', kiosk: true, pin: '1234' });
    assert.equal(s.data.profiles[0].config.autoUpdate, true);
    assert.deepEqual(s.data.devices.a.profileIds, ['default']);
    // Before 0.6: one profile per tablet and per enrollment code.
    s.replace({ ...s.data, version: 5, devices: { b: { id: 'b', profileId: 'wall', overrides: {} } }, enrollments: [{ id: 'e', profileId: 'wall' }] });
    assert.deepEqual([s.data.devices.b.profileIds, s.data.enrollments[0].profileIds, s.data.devices.b.profileId], [['wall'], ['wall'], undefined]);
    s.close();
  });

  tablet.close();
  server.close();
  server.closeAllConnections();
  await once(server, 'close');
  fs.rmSync(dir, { recursive: true });
});

test('web UI: styles only with the nonce of that page', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
  const a = await createApp({ dataDir, adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const nonces = [];
  for (const url of ['/', '/index.html']) {
    const r = await fetch(base + url);
    const page = await r.text();
    assert.equal(r.status, 200);
    const [, nonce] = r.headers.get('content-security-policy').match(/style-src 'self' 'nonce-([^']+)'/);
    assert.ok(page.includes(`nonce="${nonce}"`));
    assert.ok(!page.includes('__CSP_NONCE__'));
    nonces.push(nonce);
    const [script] = page.match(/\/assets\/[^"]+\.js/);
    assert.equal((await fetch(base + script)).status, 200);
  }
  assert.notEqual(nonces[0], nonces[1]);
  assert.ok(!(await fetch(`${base}/api/setup`)).headers.get('content-security-policy').includes('nonce'));
  a.server.close();
  a.server.closeAllConnections();
  await once(a.server, 'close');
  fs.rmSync(dataDir, { recursive: true, force: true });
});
