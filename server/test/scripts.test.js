import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { PERMISSIONS } from '../src/auth.js';
import { LANGUAGES, translate } from '../src/i18n.js';
import { byPackage } from '../web/src/bulk.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-scripts-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };

/** A server that stops by itself, also when the test fails: an open database cannot be deleted on Windows. */
async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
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
      return { status: r.status, body: text.startsWith('{') ? JSON.parse(text) : null };
    };
  };
  /** Fake tablet; `on` answers commands. */
  const tablet = async (features) => {
    const code = await a.enrollments.create({ name: 'Kitchen', server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
    const ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
    sockets.push(ws);
    const seen = [], on = { sync: () => ({ problems: [] }) };
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      seen.push(m);
      ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, data: on[m.cmd]?.(m.args) }));
    });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 1, versionName: '1', deviceOwner: true, packages: {}, features } }));
    await until(() => a.devices.get(id).info.versionCode, 'hello');
    return { id, on, seen, ws, last: (cmd) => seen.findLast((m) => m.cmd === cmd)?.args };
  };
  return { ...a, as, tablet };
}

test('scripts: administrators manage and run them, nobody else', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  for (const body of [{ name: '', text: 'ls' }, { name: 'a', text: ' ' }, { name: 'a' }, { name: 'a', text: 'a\0b' }, { name: 'a', text: 'é'.repeat(33 * 1024) }, { name: 'x'.repeat(61), text: 'ls' }]) {
    assert.equal((await api('POST', 'scripts', body)).status, 400, JSON.stringify(body).slice(0, 60));
  }
  const { body: script } = await api('POST', 'scripts', { name: 'Free space', text: 'df\r\nls\r\n' });
  assert.equal(script.text, 'df\nls\n');
  assert.equal((await api('POST', 'scripts', { name: 'free SPACE', text: 'ls' })).status, 409);

  const d = await s.tablet(['sync', 'scripts']);
  d.on.script = (args) => ({ code: 3, output: `ran ${args.text}`, timedOut: false });
  assert.deepEqual((await api('POST', `devices/${d.id}/script`, { scriptId: script.id })).body, { code: 3, output: 'ran df\nls\n', timedOut: false });
  assert.equal((await api('POST', `devices/${d.id}/script`, { text: 'id' })).body.output, 'ran id');
  assert.equal((await api('POST', `devices/${d.id}/script`, { scriptId: 'nope' })).status, 404);
  assert.equal((await api('POST', `devices/${d.id}/script`, {})).status, 400);

  // Every permission together is still not enough.
  await api('POST', 'roles', { name: 'All', permissions: Object.keys(PERMISSIONS).filter((p) => p !== 'manage') });
  const role = s.auth.roles.find((r) => r.name === 'All').id;
  assert.equal((await api('POST', 'users', { username: 'helper', password: 'secret-12345', role })).status, 200);
  const helper = s.as('helper');
  assert.equal((await helper('POST', `devices/${d.id}/script`, { text: 'id' })).status, 403);
  assert.equal((await helper('POST', 'scripts', { name: 'b', text: 'ls' })).status, 403);
  assert.equal((await helper('PATCH', `scripts/${script.id}`, { name: 'b', text: 'ls' })).status, 403);
  assert.equal((await helper('DELETE', `scripts/${script.id}`)).status, 403);
  assert.equal((await helper('GET', 'overview')).body.scripts, undefined);
  assert.equal((await api('GET', 'overview')).body.scripts.length, 1);

  d.ws.terminate();
  await until(() => !s.devices.conns.has(d.id), 'offline');
  assert.equal((await api('POST', `devices/${d.id}/script`, { text: 'id' })).status, 409);
});

test('scripts in a profile: reach the tablet, follow a change and stay while they are in use', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const { body: script } = await api('POST', 'scripts', { name: 'Setup', text: 'one' });
  const d = await s.tablet(['sync', 'scripts']);
  const save = (scripts) => api('PATCH', 'profiles/default', { name: 'Default', config: {}, scripts });
  for (const bad of ['x', [null], [{ scriptId: 'nope', when: 'once' }], [{ scriptId: script.id, when: 'daily' }], [{ scriptId: script.id, when: 'once' }, { scriptId: script.id, when: 'boot' }]]) {
    assert.equal((await save(bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await save([{ scriptId: script.id, when: 'once' }])).status, 200);
  await until(() => d.last('sync')?.scripts?.length, 'script on the tablet');
  assert.deepEqual(d.last('sync').scripts, [{ id: script.id, name: 'Setup', text: 'one', when: 'once' }]);
  await api('PATCH', `scripts/${script.id}`, { name: 'Setup', text: 'two' });
  await until(() => d.last('sync').scripts[0].text === 'two', 'new text on the tablet');
  assert.equal((await api('DELETE', `scripts/${script.id}`)).status, 409);
  await save([]);
  assert.equal((await api('DELETE', `scripts/${script.id}`)).status, 200);
});

test('scripts in a profile: an app that does not know them is not compliant', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const { body: script } = await api('POST', 'scripts', { name: 'Setup', text: 'one' });
  const old = await s.tablet(['sync']), current = await s.tablet(['sync', 'scripts']);
  await api('PATCH', 'profiles/default', { name: 'Default', config: {}, scripts: [{ scriptId: script.id, when: 'boot' }] });
  const { devices } = (await api('GET', 'overview')).body;
  const tooOld = (id) => JSON.stringify(devices.find((x) => x.id === id).compliance).includes('too old for scripts');
  assert.equal(tooOld(old.id), true);
  assert.equal(tooOld(current.id), false);
});

test('android settings: checked on the server and merged per setting', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const d = await s.tablet(['sync', 'androidSettings']);
  const save = (id, androidSettings) => api('PATCH', `profiles/${id}`, { name: id === 'default' ? 'Default' : 'Second', config: { androidSettings } });
  const row = (name, value, table = 'global') => ({ table, name, value });
  for (const list of ['x', [null], [row('a b', '1')], [row('', '1')], [row('x', 1)], [row('x', '1', 'secure')], [row('x', '1'), row('x', '2')], [row('device_provisioned', '0')], Array.from({ length: 101 }, (_, i) => row(`n${i}`, '1'))]) {
    assert.equal((await save('default', list)).status, 400, JSON.stringify(list).slice(0, 80));
  }
  assert.equal((await save('default', [row('auto_time', '1'), row('font_scale', '1.0', 'system')])).status, 200);
  await api('POST', 'profiles', { name: 'Second', config: { androidSettings: [row('auto_time', '0')] } });
  const second = s.store.data.profiles.find((p) => p.name === 'Second').id;
  assert.equal((await api('PATCH', `devices/${d.id}`, { profileIds: [second, 'default'] })).status, 200);
  const values = () => Object.fromEntries((d.last('config')?.androidSettings || []).map((r) => [`${r.table} ${r.name}`, r.value]));
  await until(() => values()['global auto_time'] === '0', 'merged settings');
  assert.deepEqual(values(), { 'global auto_time': '0', 'system font_scale': '1.0' });
});

test('apps: versions are grouped by package, newest first', () => {
  const r = (id, pkg, versionCode) => ({ id, package: pkg, versionCode });
  const groups = byPackage([r('1', 'b.app', 9), r('2', 'a.app', 2), r('3', 'b.app', 10), r('4', 'a.app', 11)]);
  assert.deepEqual(groups.map((g) => g.map((x) => x.id)), [['4', '2'], ['3', '1']]);
});

test('texts of the app about scripts and Android settings are translated', () => {
  const dir = new URL('../../android/app/src/main/java/nl/tablora/agent/', import.meta.url);
  const source = ['Sync.kt', 'AndroidSettings.kt'].map((f) => fs.readFileSync(new URL(f, dir), 'utf8').replaceAll('\\$', '$')).join('\n');
  for (const text of ['Script {name} did not come to an end', 'Script {name} took longer than {seconds} seconds', 'Script {name} failed with exit code {code}', 'Android does not let the setting {setting} be changed']) {
    assert.ok(source.includes(text), `the app no longer says: ${text}`);
    for (const lang of LANGUAGES.filter((l) => l !== 'en')) assert.notEqual(translate(lang, text), text, `${lang}: ${text}`);
  }
});
