import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { readUpdate } from '../src/systemUpdates.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-ota-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const u16 = (...n) => Buffer.concat(n.map((x) => { const b = Buffer.alloc(2); b.writeUInt16LE(x); return b; }));
const u32 = (...n) => Buffer.concat(n.map((x) => { const b = Buffer.alloc(4); b.writeUInt32LE(x >>> 0); return b; }));

/** `files` is [[name, content, whether it is compressed]]. */
function zip(files) {
  const body = [], central = [];
  let at = 0;
  for (const [name, text, packed] of files) {
    const content = Buffer.from(text), data = packed ? zlib.deflateRawSync(content) : content, n = Buffer.from(name);
    const head = Buffer.concat([u16(20, 0, packed ? 8 : 0, 0, 0), u32(zlib.crc32(content), data.length, content.length), u16(n.length, 0)]);
    body.push(u32(0x04034b50), head, n, data);
    central.push(u32(0x02014b50), u16(20), head, u16(0, 0, 0), u32(0, at), n);
    at += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  return Buffer.concat([...body, dir, u32(0x06054b50), u16(0, 0, files.length, files.length), u32(dir.length, at), u16(0)]);
}
const meta = (extra = {}) => ['META-INF/com/android/metadata', Object.entries({ 'pre-device': 'tab1|tab1x', 'post-build': 'acme/tab1/tab1:16/B/2:user/release-keys', 'post-security-patch-level': '2026-12-01', 'post-timestamp': 2000, 'post-sdk-level': 36, ...extra }).map(([k, v]) => `${k}=${v}\n`).join(''), true];
const PAYLOAD = ['payload.bin', 'x'.repeat(5000)];
const full = zip([PAYLOAD, meta()]);

async function start(t, dataDir = fs.mkdtempSync(path.join(root, 'x'))) {
  const a = await createApp({ dataDir, adminPassword: 'secret123' });
  const sockets = [];
  const stop = async () => { sockets.forEach((ws) => ws.terminate()); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  t.after(() => a.server.listening && stop());
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const as = (user) => {
    const { sid } = a.auth.session(user);
    return async (method, url, body) => {
      const raw = Buffer.isBuffer(body);
      const r = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie: `mdm_sid=${sid}`, ...(!raw && { 'content-type': 'application/json' }) }, body: raw ? body : body && JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
  };
  const tablet = async (name, more) => {
    const { token } = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token });
    const headers = { authorization: `Bearer ${id}:${deviceToken}` };
    const v = { id, headers, seen: [], reply: () => ({ ok: true }), info: { versionCode: 1, deviceOwner: true, features: ['systemUpdate'], device: 'tab1', fingerprint: 'old', buildTime: 1000, ...more } };
    v.say = (m) => v.ws.send(JSON.stringify(m));
    v.connect = async () => {
      v.ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers });
      sockets.push(v.ws);
      v.ws.on('message', (raw) => { const m = JSON.parse(raw); v.seen.push(m); if (m.id) v.say({ type: 'result', id: m.id, ...v.reply(m) }); });
      await once(v.ws, 'open');
      const heard = once(a.devices, 'hello');
      v.say({ type: 'hello', info: v.info });
      await heard;
    };
    v.close = async () => { v.ws.close(); await until(() => !a.devices.conns.has(id), 'closed'); };
    v.sent = () => v.seen.filter((m) => m.cmd === 'systemUpdate').length;
    v.job = () => a.devices.get(id).systemUpdate;
    await v.connect();
    return v;
  };
  return { ...a, base, dataDir, as, api: as(a.auth.users[0]), tablet, stop };
}

test('Android update: what the file says about itself', async () => {
  const read = (content) => { const f = path.join(root, 'f.zip'); fs.writeFileSync(f, content); return readUpdate(f); };
  assert.deepEqual(await read(full), { devices: ['tab1', 'tab1x'], build: 'acme/tab1/tab1:16/B/2:user/release-keys', patch: '2026-12-01', sdk: 36, buildTime: 2000, from: [] });
  assert.deepEqual((await read(zip([['META-INF/com/google/android/update-binary', 'x', true], meta({ 'pre-build': 'old' })]))).from, ['old'], 'also for older tablets, and from one version only');
  for (const wrong of ['no zip', zip([PAYLOAD]), zip([meta()]), zip([['a.txt', 'x']])]) await assert.rejects(read(wrong), { status: 400, template: /not an update file/ });
  await assert.rejects(read(zip([['payload.bin', 'x'.repeat(99), true], meta()])), { template: /packed again/ });
});

test('Android update: from the upload until the tablet runs it', async (t) => {
  const s = await start(t);
  const v = await s.tablet('Hall');
  assert.equal((await s.api('PUT', 'updates?name=x.zip', Buffer.from('nothing'))).status, 400);
  assert.deepEqual(fs.readdirSync(s.store.updateDir), [], 'nothing is left behind');
  const { body: u } = await s.api('PUT', 'updates?name=..%2Fota.zip', full);
  assert.equal(u.name, 'ota.zip');
  assert.equal((await s.api('PUT', 'updates?name=again.zip', full)).status, 409);

  const file = (more) => fetch(`${s.base}/device/updates/${u.id}`, { headers: { ...v.headers, ...more } });
  assert.equal((await file()).status, 404, 'only for a tablet that has to install it');
  assert.equal((await s.api('POST', `devices/${v.id}/system-update`, { updateId: u.id })).status, 200);
  await until(() => v.sent() === 1, 'command');
  const { id, size, sha256 } = v.seen.at(-1).args;
  assert.deepEqual([id, size, sha256], [u.id, full.length, u.sha256]);
  assert.deepEqual(Buffer.from(await (await file()).arrayBuffer()), full);
  const rest = await file({ range: 'bytes=100-' });
  assert.equal(rest.status, 206, 'a broken download goes on');
  assert.deepEqual(Buffer.from(await rest.arrayBuffer()), full.subarray(100));

  v.say({ type: 'systemUpdate', id: u.id, status: 'downloading', percent: 40 });
  await until(() => v.job().percent === 40, 'progress');
  assert.equal((await s.api('DELETE', `updates/${u.id}`)).status, 409);
  await v.close();
  await v.connect();
  await until(() => v.sent() === 2, 'sent again after a lost connection');
  v.say({ type: 'systemUpdate', id: 'other', status: 'failed' });
  v.say({ type: 'systemUpdate', id: u.id, status: 'installing' });
  await until(() => v.job().status === 'installing', 'installing');
  assert.equal((await s.api('POST', `devices/${v.id}/system-update`, { updateId: u.id })).status, 409);
  await v.close();
  v.info = { ...v.info, fingerprint: u.build, buildTime: 2000 };
  await v.connect();
  assert.equal(v.job(), undefined);
  assert.equal(v.sent(), 2);
  assert.ok(s.store.log().some((l) => l.action === 'Android was updated' && l.user === 'Hall'));
  assert.equal((await s.api('POST', `devices/${v.id}/system-update`, { updateId: u.id })).status, 409, 'nothing older or the same');
});

test('Android update: refusals, a failure and an offline tablet', async (t) => {
  const s = await start(t);
  const { body: u } = await s.api('PUT', 'updates?name=a.zip', full);
  const { body: step } = await s.api('PUT', 'updates?name=b.zip', zip([PAYLOAD, meta({ 'pre-build': 'older' })]));
  const other = await s.tablet('Other', { device: 'tab2' });
  const old = await s.tablet('Old app', { features: [] });
  const v = await s.tablet('Hall');
  const go = (x, id = u.id) => s.api('POST', `devices/${x.id}/system-update`, { updateId: id });
  assert.deepEqual([(await go(other)).status, (await go(old)).status, (await go(v, step.id)).status, (await go(v, 'x')).status], [409, 409, 409, 404]);
  const fits = (await s.api('GET', `updates/${u.id}/tablets`)).body;
  assert.deepEqual(fits.filter((x) => !x.problem).map((x) => x.id), [v.id]);
  const helper = await s.auth.create({ username: 'helper', password: 'secret123', permissions: ['apps', 'config'], devices: 'all' }).then(() => s.as(s.auth.users.at(-1)));
  assert.equal((await helper('POST', `devices/${v.id}/system-update`, { updateId: u.id })).status, 403);

  v.reply = (m) => (m.cmd === 'systemUpdate' ? { ok: false, error: 'There is not enough free storage' } : { ok: true });
  await go(v);
  await until(() => v.job().status === 'failed', 'refused by the tablet');
  assert.equal(v.job().reason, 'There is not enough free storage');
  assert.equal(s.devices.view(v.id).alerts.length, 1);
  v.reply = () => ({ ok: true });
  await go(v);
  assert.equal(s.devices.view(v.id).alerts.length, 0, 'trying again ends the alert');
  v.say({ type: 'systemUpdate', id: u.id, status: 'installing' });
  await until(() => v.job().status === 'installing', 'installing');
  v.say({ type: 'state', state: { uptime: 500 } });
  v.say({ type: 'state', state: { uptime: 1 } });
  await until(() => v.job().status === 'failed', 'restarted with the old version');

  await v.close();
  await go(v);
  const n = v.sent();
  await v.connect();
  await until(() => v.sent() === n + 1, 'follows once the tablet is back');
  assert.equal((await s.api('DELETE', `devices/${v.id}/system-update`)).status, 200);
  await until(() => v.seen.some((m) => m.cmd === 'systemUpdate.cancel'), 'cancelled');
  assert.equal(v.job(), undefined);
  await v.close();
  await go(v);
  s.systemUpdates.tick(Date.now() + 8 * 86400_000);
  assert.equal(v.job().status, 'failed', 'not after weeks');
  assert.equal((await s.api('DELETE', `updates/${u.id}`)).status, 200);
  assert.deepEqual(fs.readdirSync(s.store.updateDir), [step.id]);
});

test('Android update: a file that is gone is no longer in the list, and the other way around', async (t) => {
  const s = await start(t);
  const { body: u } = await s.api('PUT', 'updates?name=a.zip', full);
  await s.stop();
  fs.renameSync(path.join(s.dataDir, 'updates', u.id), path.join(s.dataDir, 'updates', 'stray'));
  const again = await start(t, s.dataDir);
  assert.deepEqual([again.store.data.updates, fs.readdirSync(again.store.updateDir)], [[], []]);
});
