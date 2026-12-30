import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { readApns, viewApn } from '../src/apns.js';
import { LANGUAGES, translate } from '../src/i18n.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-apn-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const apn = (more) => ({ name: 'Office', apn: 'internet.example', mcc: '204', mnc: '04', types: ['default'], ...more });

test('apn: values are checked and what does not apply is left out', () => {
  assert.deepEqual(readApns([apn()]), [{
    name: 'Office', apn: 'internet.example', mcc: '204', mnc: '04', types: ['default'], protocol: 'ipv4v6', roaming: 'ipv4v6', auth: 'none', user: '', password: '', proxy: '', proxyPort: '', mmsc: '', mmsProxy: '', mmsPort: '',
  }]);
  const [full] = readApns([apn({ name: ' Office ', types: ['mms', 'default'], auth: 'pap', user: 'u', password: 'p', proxy: '10.0.0.1', proxyPort: '8080', mmsc: 'http://mms.example', mmsProxy: '10.0.0.2', mmsPort: '80' })]);
  assert.deepEqual([full.name, full.types, full.proxyPort, full.mmsPort, full.password], ['Office', ['default', 'mms'], 8080, 80, 'p']);
  const [less] = readApns([apn({ user: 'u', password: 'p', mmsc: 'x' })]);
  assert.deepEqual([less.user, less.password, less.mmsc], ['', '', '']);
  for (const bad of [
    { name: '' }, { name: 'x'.repeat(61) }, { apn: '' }, { apn: 'a b' }, { apn: 5 }, { mcc: '20' }, { mnc: '4' }, { mnc: '0444' }, { types: [] }, { types: ['x'] }, { types: 'default' }, { protocol: 'x' }, { roaming: 'x' }, { auth: 'x' },
    { auth: 'pap', user: 'x'.repeat(101) }, { auth: 'pap', password: 'a\nb' }, { proxy: 'a b' }, { proxy: 'a', proxyPort: 70000 }, { types: ['default', 'mms'], mmsc: 'ftp://x' }, { types: ['default', 'mms'], mmsPort: -1 },
  ]) assert.throws(() => readApns([apn(bad)]), { status: 400 }, JSON.stringify(bad));
  assert.throws(() => readApns('x'), { status: 400 });
  assert.throws(() => readApns([null]), { status: 400 });
  assert.throws(() => readApns([apn(), apn()]), /same name/);
  // Android would use no others, so the tablet would have no internet.
  assert.throws(() => readApns([apn({ types: ['mms'] })]), /also add one for internet/);
  assert.throws(() => readApns([apn(), apn({ name: 'B', mnc: '08', types: ['ims'] })]), /also add one for internet/);
  assert.equal(readApns([apn(), apn({ name: 'B', types: ['ims'] })]).length, 2);
});

test('apn: an empty password keeps the old one, and it never goes to the browser', () => {
  const old = readApns([apn({ auth: 'chap', user: 'u', password: 'secret-1' })]);
  assert.equal(readApns([apn({ auth: 'chap', user: 'v' })], old)[0].password, 'secret-1');
  assert.equal(readApns([apn({ auth: 'chap', password: 'new' })], old)[0].password, 'new');
  assert.equal(readApns([apn({ auth: 'none' })], old)[0].password, '');
  assert.equal(readApns([apn({ name: 'Other', auth: 'chap' })], old)[0].password, '');
  const view = viewApn(old[0]);
  assert.deepEqual([view.passwordSet, 'password' in view], [true, false]);
});

test('apn: part of a profile, for tablets that know them', async (t) => {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  const sockets = [];
  t.after(async () => { sockets.forEach((ws) => ws.terminate()); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const cookie = `mdm_sid=${a.auth.session(a.auth.users[0]).sid}`;
  const api = async (method, url, body) => {
    const r = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, text, body: text.startsWith('{') ? JSON.parse(text) : null };
  };
  const tablet = async (features, state = {}) => {
    const code = await a.enrollments.create({ name: features.join(), server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
    const ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
    sockets.push(ws);
    const synced = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.cmd === 'sync') synced.push(m.args);
      if (m.id) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, data: { problems: [] } }));
    });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 1, deviceOwner: true, features } }));
    ws.send(JSON.stringify({ type: 'state', state }));
    return { id, synced };
  };
  const now = await tablet(['sync', 'apn'], { apn: 'waiting', policyProblems: [{ msg: 'APN {name} does not work: {reason}', params: { name: 'Office', reason: 'x' } }] });
  const old = await tablet(['sync']);
  const save = (body) => api('PATCH', 'profiles/default', { name: 'Default', config: {}, ...body });
  const saved = await save({ apns: [apn({ auth: 'pap', user: 'me', password: 'secret-apn' })] });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.apns[0].passwordSet, true);
  assert.ok(![saved.text, (await api('GET', 'overview')).text].some((x) => x.includes('secret-apn')));
  assert.ok(!JSON.stringify(a.store.log()).includes('secret-apn'));

  await until(() => now.synced.at(-1)?.apns.length, 'sync');
  const [got] = now.synced.at(-1).apns;
  assert.deepEqual([got.operator, got.password, 'mcc' in got], ['20404', 'secret-apn', false]);
  await until(() => a.devices.get(old.id).sync?.problems.length, 'problem of the old app');
  assert.match(a.devices.get(old.id).sync.problems[0].msg, /too old for APNs/);
  assert.equal(a.devices.view(now.id).state.apn, 'waiting');
  assert.ok(a.devices.view(now.id).compliance.some((x) => x.msg.startsWith('APN {name}')));

  assert.equal((await save({ apns: [apn({ types: ['mms'] })] })).status, 400);
  assert.equal((await save({})).body.apns.length, 1, 'not mentioned, so not changed');
  // The highest profile wins if two use the same name.
  const top = (await api('POST', 'profiles', { name: 'Top', config: {}, apns: [apn({ apn: 'other' }), apn({ name: 'Second', mnc: '08' })] })).body;
  await api('PATCH', `devices/${now.id}`, { profileIds: [top.id, 'default'] });
  await until(() => now.synced.at(-1).apns.length === 2, 'both profiles');
  assert.deepEqual(now.synced.at(-1).apns.map((x) => x.apn), ['other', 'internet.example']);
  await api('PATCH', `devices/${now.id}`, { profileIds: ['default'] });
  await save({ apns: [] });
  await until(() => now.synced.at(-1).apns.length === 0, 'removed');
  for (const l of LANGUAGES.filter((x) => x !== 'en')) for (const text of ['Mobile data did not work with the new APNs, so the tablet went back to the previous ones', 'APN {name} does not work: {reason}']) assert.notEqual(translate(l, text), text);
});
