import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { LANGUAGES, translate } from '../src/i18n.js';
import { PERMISSIONS } from '../src/auth.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-apppolicy-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const SECRET = 'token-8841-xyz';

/** A server that stops by itself, also when the test fails: an open database cannot be deleted on Windows. */
async function start(t) {
  const dataDir = fs.mkdtempSync(path.join(root, 'x'));
  const a = await createApp({ dataDir, adminPassword: 'secret123' });
  const sockets = [];
  t.after(async () => { sockets.forEach((ws) => ws.terminate()); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const as = (username) => {
    const cookie = `mdm_sid=${a.auth.session(a.auth.users.find((u) => u.username === username)).sid}`;
    return async (method, url, body) => {
      const r = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      const text = await r.text();
      return { status: r.status, text, body: text.startsWith('{') ? JSON.parse(text) : null };
    };
  };
  /** Fake tablet; `on` answers commands. */
  const tablet = async (features = ['sync', 'appPolicy']) => {
    const code = await a.enrollments.create({ name: 'Kitchen', server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
    const ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
    sockets.push(ws);
    const seen = [], on = { sync: () => ({ problems: [] }) };
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      seen.push(m);
      let reply;
      try { reply = { ok: true, data: on[m.cmd]?.(m.args) }; } catch (e) { reply = { ok: false, error: e.message }; }
      ws.send(JSON.stringify({ type: 'result', id: m.id, ...reply }));
    });
    await once(ws, 'open');
    const hello = () => ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 1, versionName: '1', deviceOwner: true, remote: true, files: true, packages: {}, features } }));
    hello();
    await until(() => a.devices.get(id).info.versionCode, 'hello');
    return { id, on, seen, hello, config: () => seen.findLast((m) => m.cmd === 'config')?.args };
  };
  return { ...a, as, tablet, dataDir };
}

const permission = (state, extra) => ({ package: 'com.example.app', permission: 'android.permission.CAMERA', state, ...extra });
const setting = (value, extra) => ({ package: 'com.example.app', key: 'server', type: 'string', value, ...extra });

test('app policy: everything is checked on the server, without repeating a value', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const save = (config) => api('PATCH', 'profiles/default', { name: 'Default', config });
  for (const appPermissions of [
    'x', [null], [permission('maybe')], [permission('grant', { package: 'nodots' })], [permission('grant', { package: 'nl.tablora.agent' })], [permission('grant', { permission: 'CAMERA' })],
    [permission('grant', { extra: 1 })], [permission('grant'), permission('deny')], [permission('grant', { package: ['com.example.app'] })], [permission('grant', { package: `a.${'b'.repeat(300)}` })],
    Array.from({ length: 201 }, (_, i) => permission('grant', { package: `a.b${i}` })),
  ]) assert.equal((await save({ appPermissions })).status, 400, JSON.stringify(appPermissions).slice(0, 100));
  for (const appSettings of [
    [setting(SECRET, { type: 'int' })], [setting(1.5, { type: 'int' })], [setting(2 ** 31, { type: 'int' })], [setting(SECRET, { type: 'bool' })], [setting(SECRET, { type: 'list' })], [setting([1], { type: 'list' })],
    [setting(SECRET, { type: 'bundle' })], [setting(SECRET, { type: 'toString' })], [setting(`${SECRET}\0`)], [setting(SECRET.repeat(1000))], [setting(SECRET, { key: '' })], [setting(SECRET, { key: 'a\nb' })],
    [setting(SECRET, { package: 'nl.tablora.agent' })], [setting(SECRET), setting('b')], Array.from({ length: 100 }, (_, i) => setting('x'.repeat(1000), { key: `k${i}` })),
  ]) {
    const r = await save({ appSettings });
    assert.equal(r.status, 400, JSON.stringify(appSettings).slice(0, 100));
    assert.ok(!r.text.includes(SECRET));
  }
  assert.equal((await save({ permissionPolicy: 'x' })).status, 400);
  const good = {
    permissionPolicy: 'deny', appPermissions: [permission('ask')],
    appSettings: [setting('line 1\nline 2'), setting(-5, { key: 'n', type: 'int' }), setting(false, { key: 'b', type: 'bool' }), setting(['a', 'b'], { key: 'l', type: 'list' })],
  };
  const r = await save(good);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.config, good);
});

test('app policy: profiles add up per rule, a tablet can have its own list, and no rules means an empty list', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const v = await s.tablet();
  const camera = (state) => permission(state), other = permission('deny', { package: 'com.example.other' });
  await api('PATCH', 'profiles/default', { name: 'Default', config: { appPermissions: [camera('grant'), other], appSettings: [setting('low'), setting(1, { key: 'n', type: 'int' })] } });
  const { body: high } = await api('POST', 'profiles', { name: 'High', config: { appPermissions: [camera('ask')], appSettings: [setting('high')] } });
  await api('PATCH', `devices/${v.id}`, { profileIds: [high.id, 'default'] });
  await until(() => v.config()?.appSettings.length === 2 && v.config().appSettings[0].value === 'high', 'merged');
  assert.deepEqual(v.config().appPermissions, [camera('ask'), other]);
  assert.deepEqual(v.config().appSettings, [setting('high'), setting(1, { key: 'n', type: 'int' })]);

  await api('PATCH', `devices/${v.id}`, { config: { appPermissions: [camera('deny')] } });
  await until(() => v.config().appPermissions.length === 1, 'own list');
  assert.deepEqual(Object.keys(s.devices.get(v.id).overrides), ['appPermissions']);
  await api('PATCH', `devices/${v.id}`, { config: { appPermissions: [camera('ask'), other] } });
  assert.deepEqual(s.devices.get(v.id).overrides, {}, 'the same as the profiles again');

  await api('PATCH', `devices/${v.id}`, { profileIds: ['default'] });
  await api('PATCH', 'profiles/default', { name: 'Default', config: { appPermissions: null, appSettings: null } });
  await until(() => v.config().appPermissions.length === 0 && v.config().appSettings.length === 0, 'the tablet gets empty lists, so it gives everything back');
});

test('app policy: values only go to the tablet and to people who may change settings', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const v = await s.tablet();
  await s.auth.create({ username: 'viewer', password: 'secret123', permissions: Object.keys(PERMISSIONS).filter((p) => !['config', 'manage'].includes(p)), devices: 'all' });
  await s.auth.create({ username: 'editor', password: 'secret123', permissions: ['config'], devices: 'all' });
  await api('PATCH', 'profiles/default', { name: 'Default', config: { appSettings: [setting(SECRET)] } });
  await api('PATCH', `devices/${v.id}`, { config: { appSettings: [setting(`${SECRET}-own`)] } });
  await until(() => v.config()?.appSettings[0]?.value === `${SECRET}-own`, 'sent');

  const viewer = s.as('viewer'), editor = s.as('editor');
  assert.ok((await editor('GET', 'overview')).text.includes(SECRET));
  assert.ok(!(await viewer('GET', 'overview')).text.includes(SECRET));
  for (const report of ['tablets', 'apps', 'compliance', 'log']) for (const url of [`reports/${report}`, `reports/${report}/csv`]) assert.ok(!(await api('GET', url)).text.includes(SECRET), url);
  assert.ok(!(await api('GET', 'audit')).text.includes(SECRET));
  assert.ok(!JSON.stringify(s.store.log()).includes(SECRET));

  // What an app offers can be asked by people who may change settings, and does not fill the log.
  v.on['apps.describe'] = (a) => (a.package ? { package: a.package, permissions: [], settings: [] } : [{ package: 'com.example.app', label: 'Example' }]);
  const lines = s.store.log().length;
  const ask = (as, body) => as('POST', `devices/${v.id}/actions/apps.describe`, body);
  assert.equal((await ask(editor, {})).body.data[0].label, 'Example');
  assert.equal((await ask(editor, { package: 'com.example.app' })).body.data.package, 'com.example.app');
  assert.equal((await ask(editor, { package: '../x' })).status, 400);
  assert.equal((await ask(viewer, {})).status, 403);
  assert.equal(s.store.log().length, lines);
});

test('app policy: refusals and an old app count for compliance', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const old = await s.tablet(['sync']), v = await s.tablet();
  const refused = { msg: 'Android does not let {package} have the permission {permission}', params: { package: 'com.example.app', permission: 'CAMERA' } };
  const tooOld = { msg: 'The MDM app is too old for app permissions and app settings' };
  await until(() => s.devices.get(v.id).sync && s.devices.get(old.id).sync, 'first check');
  assert.deepEqual([s.devices.compliance(v.id), s.devices.compliance(old.id)], [[], []]);
  v.on.sync = () => ({ problems: [refused] });
  await api('PATCH', 'profiles/default', { name: 'Default', config: { appPermissions: [permission('grant')] } });
  await until(() => s.devices.compliance(v.id).length, 'refusal');
  assert.deepEqual(s.devices.compliance(v.id), [refused]);
  assert.deepEqual(s.devices.compliance(old.id), [tooOld]);
  await api('PATCH', 'profiles/default', { name: 'Default', config: { appPermissions: null, permissionPolicy: 'deny' } });
  assert.deepEqual(s.devices.compliance(old.id), [tooOld]);

  // The tablet says hello after an app was installed; that checks everything again.
  v.on.sync = () => ({ problems: [] });
  v.hello();
  await until(() => s.devices.compliance(v.id).length === 0, 'solved');

  const source = fs.readFileSync(path.join(import.meta.dirname, '../../android/app/src/main/java/nl/tablora/agent/AppPolicy.kt'), 'utf8');
  const texts = [...source.matchAll(/"((?:Android |\{)[^"]*\}[^"]*|The default for new permissions|The app is not installed)"/g)].map((m) => m[1].replaceAll('\\$', '$'));
  assert.ok(texts.length >= 7, texts.join('\n'));
  for (const l of LANGUAGES.filter((x) => x !== 'en')) for (const x of texts) assert.notEqual(translate(l, x), x, `${l}: ${x}`);
});

test('app policy: nested settings are checked, and only go to an app that knows them', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const save = (...appSettings) => api('PATCH', 'profiles/default', { name: 'Default', config: { appSettings } });
  const part = (value, type = 'string', key = 'k') => ({ key, type, value });
  const bundle = (value, extra) => setting(value, { key: 'b', type: 'bundle', ...extra });
  const deep = (levels) => { let v = [part(SECRET)]; for (let i = 1; i < levels; i++) v = [part(v, 'bundle')]; return bundle(v); };
  for (const wrong of [
    bundle({}), bundle([null]), bundle([[]]), bundle([part(SECRET, 'int')]), bundle([part(SECRET, 'x')]), bundle([part(SECRET, 'constructor')]), bundle([{ ...part(SECRET), extra: 1 }]), bundle([part(SECRET, 'string', '')]),
    bundle([part(SECRET), part('b')]), bundle([part(SECRET)], { type: 'bundles' }), bundle([[part(SECRET, 'bool')]], { type: 'bundles' }), bundle(Array(101).fill([]), { type: 'bundles' }), deep(9),
    bundle(Array.from({ length: 10 }, (_, i) => part('x'.repeat(9000), 'string', `k${i}`))),
  ]) {
    const r = await save(wrong);
    assert.equal(r.status, 400, JSON.stringify(wrong).slice(0, 100));
    assert.ok(!r.text.includes(SECRET));
  }
  assert.equal((await save(deep(8))).status, 200);
  const steps = bundle([[part('wifi'), part([part(true, 'bool')], 'bundle', 'more')], [part(['a'], 'list')], []], { type: 'bundles', key: 'steps' });
  assert.equal((await save(setting('flat'), steps)).status, 200);

  const old = await s.tablet(), v = await s.tablet(['sync', 'appPolicy', 'nestedSettings']);
  await until(() => v.config()?.appSettings.length === 2, 'sent once the features are known');
  assert.deepEqual(v.config().appSettings, [setting('flat'), steps]);
  await until(() => old.config(), 'configuration');
  assert.deepEqual(old.config().appSettings, [setting('flat')], 'would become a text');
  await until(() => s.devices.get(old.id).sync && s.devices.get(v.id).sync, 'first check');
  assert.deepEqual([s.devices.compliance(v.id), s.devices.compliance(old.id)], [[], [{ msg: 'The MDM app is too old for settings of apps that consist of several parts' }]]);
});
