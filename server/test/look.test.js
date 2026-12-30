import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { DEFAULTS, SCHEMA } from '../src/schema.js';
import { covers } from '../src/webrules.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Runs the test with a server that always stops, also after a failure. */
const withServer = (run) => async () => {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  try {
    const base = `http://127.0.0.1:${a.server.address().port}`;
    const as = (cookie) => async (method, url, body) => {
      const r = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-MDM': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'secret123' }) });
    const api = as(login.headers.get('set-cookie').split(';')[0]);
    const code = await a.enrollments.create({ name: 'Kitchen', server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
    const download = (file) => fetch(`${base}/device/files/${file}`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
    await run({ ...a, api, as, id, download });
  } finally {
    a.server.close();
    a.server.closeAllConnections();
    await once(a.server, 'close');
  }
};

test('rules for web addresses', () => {
  const yes = [
    ['example.com', 'https://example.com/'], ['example.com', 'https://www.example.com/a?b'], ['example.com', 'http://EXAMPLE.com.:8080/'],
    ['example.com:8123', 'http://example.com:8123/x'], ['example.com:443', 'https://example.com/'],
    ['example.com/shop', 'https://example.com/shop'], ['example.com/shop', 'https://example.com/shop/a'], ['example.com/shop/', 'https://example.com/Shop?x=1'],
    ['example.com/shop', 'https://example.com//shop'], ['example.com/shop', 'https://example.com/%73hop'], ['example.com/shop', 'https://example.com/a/%2e%2e%2fshop'],
    ['192.168.1.5', 'http://192.168.1.5/'],
  ];
  const no = [
    ['example.com', 'https://notexample.com/'], ['example.com', 'https://example.com.evil.test/'], ['example.com', 'https://example.com@evil.test/'],
    ['example.com:8123', 'http://example.com/'], ['example.com/shop', 'https://example.com/shopping'], ['example.com/shop', 'https://example.com/?q=/shop'],
    ['www.example.com', 'https://example.com/'],
  ];
  for (const [rule, url] of yes) assert.ok(covers(rule, url), `${rule} covers ${url}`);
  for (const [rule, url] of no) assert.ok(!covers(rule, url), `${rule} does not cover ${url}`);
});

test('the new settings are checked, and the defaults change nothing', withServer(async ({ api, devices, id }) => {
  for (const [k, v] of Object.entries({ allowedUrls: [], blockedUrls: [], browserBar: 'off', pinchZoom: false, webSelection: true, webDialogs: true, clearOnIdle: false, clearAt: '', menuImage: '', menuIconSize: 'normal' })) assert.deepEqual(DEFAULTS[k], v, k);
  assert.deepEqual(devices.view(id).overrides, {});
  const set = (config) => api('PATCH', `devices/${id}`, { config });
  const bad = { menuBackground: ['red', '#fff', '#12345g'], allowedUrls: [['https://a.test'], ['*.a.test'], ['a b'], ['a.test/x?y=1'], 'a.test'], browserBar: ['on'], clearAt: ['25:00'], menuImage: ['../x', 'unknown'], menuText: ['a\nb', 'x'.repeat(301)] };
  for (const [k, values] of Object.entries(bad)) for (const v of values) assert.equal((await set({ [k]: v })).status, 400, `${k} ${v}`);
  assert.equal((await set({ menuBackground: '#1a2B3c', allowedUrls: ['a.test', 'a.test:8123/x'], browserBar: 'address', clearAt: '03:00' })).status, 200);
  assert.ok(SCHEMA.filter((f) => Object.hasOwn(bad, f.key)).every((f) => f.feature === 'look'), 'older versions of the app ignore them');
}));

test('a blocked address cannot cover the start page or the menu', withServer(async ({ api, id }) => {
  const set = (config) => api('PATCH', `devices/${id}`, { config });
  assert.equal((await set({ url: 'https://shop.test/app', blockedUrls: ['shop.test/admin'] })).status, 200);
  assert.equal((await set({ blockedUrls: ['shop.test'] })).status, 400);
  assert.equal((await set({ launcherLinks: ['Admin | https://shop.test/admin/x'] })).status, 400);
  await set({ blockedUrls: [] });
  const profile = (await api('POST', 'profiles', { name: 'Strict', config: { blockedUrls: ['shop.test/app'] } })).body;
  assert.equal((await api('PATCH', `devices/${id}`, { profileIds: [profile.id, 'default'] })).status, 400, 'also when it comes from a profile');
}));

test('images of the menu go to the tablet', withServer(async ({ api, as, auth, devices, resources, id, download }) => {
  const upload = async (name) => (await api('PUT', `files?name=${name}`, Buffer.from(name))).body.id;
  const [photo, logo, text] = [await upload('photo.JPG'), await upload('logo.png'), await upload('notes.txt')];
  assert.equal((await api('PATCH', 'profiles/default', { name: 'Default', config: { menuImage: text } })).status, 400, 'not an image');
  assert.equal((await download(photo)).status, 404);
  assert.equal((await api('PATCH', 'profiles/default', { name: 'Default', config: { menuImage: photo, menuLogo: photo } })).status, 200);
  assert.deepEqual(resources.payload(id).files.map((f) => [f.id, f.path]), [[photo, `.tablora/${photo}`]], 'the same file only once');
  assert.equal(await (await download(photo)).text(), 'photo.JPG');
  assert.equal((await api('PATCH', `devices/${id}`, { config: { menuLogo: logo } })).status, 200);
  assert.deepEqual(resources.payload(id).files.map((f) => f.id), [photo, logo]);
  for (const f of [photo, logo]) assert.equal((await api('DELETE', `files/${f}`)).status, 409, 'still in use');
  await api('PATCH', `devices/${id}`, { config: { menuLogo: '', menuImage: '' } });
  assert.deepEqual(resources.payload(id).files, []);
  assert.equal(devices.view(id).overrides.menuImage, '');
  assert.equal((await api('DELETE', `files/${logo}`)).status, 200);

  // Whoever may change settings needs the names to choose from, but not the other files.
  await auth.create({ username: 'helper', password: 'secret123', permissions: ['config'], devices: 'all' });
  await auth.create({ username: 'guest', password: 'secret123', permissions: ['control'], devices: 'all' });
  const overview = async (name) => (await as(`mdm_sid=${auth.session(auth.users.find((u) => u.username === name)).sid}`)('GET', 'overview')).body;
  assert.deepEqual((await overview('helper')).images, [{ id: photo, name: 'photo.JPG' }]);
  assert.deepEqual((await overview('guest')).images, []);
}));

test('the logo of the company', withServer(async ({ api, as }) => {
  const nobody = as('');
  const overview = async () => (await api('GET', 'overview')).body.logo;
  assert.equal((await nobody('GET', 'setup')).body.logo, undefined);
  assert.equal(await overview(), null);
  assert.equal((await api('GET', 'logo/x')).status, 404);
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  for (const logo of ['x', 'https://a.test/x.png', 'data:image/svg+xml;base64,PHN2Zy8+', 'data:text/html;base64,PGI+', `${png}"`, `data:image/png;base64,${'A'.repeat(200_000)}`, null]) assert.equal((await api('PATCH', 'settings', { logo })).status, 400, String(logo).slice(0, 40));
  assert.equal((await api('PATCH', 'settings', { logo: png })).status, 200);
  const id = await overview();
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal((await nobody('GET', 'setup')).body.logo, png, 'for the login page');
  assert.equal((await nobody('GET', `logo/${id}`)).status, 401);
  assert.equal((await api('GET', `logo/${id}`)).status, 200);
  assert.equal((await api('PATCH', 'settings', { logo: 'data:image/png;base64,iVBORw0KGgoA' })).status, 200);
  assert.notEqual(await overview(), id);
  assert.equal((await api('PATCH', 'settings', { logo: '' })).status, 200);
  assert.equal(await overview(), null);
}));
