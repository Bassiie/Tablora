import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-remote-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

/** A server with one connected tablet; `answer` is what the tablet does with a command. */
async function start(answer = () => ({ ok: true })) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const login = async (username, password) => {
    const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-MDM': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return async (method, url, body) => {
      const x = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: x.status, body: await x.json().catch(() => null) };
    };
  };
  const code = await a.enrollments.create({ server: 'http://10.0.0.2:8080', name: 'Hall' }, 'test');
  const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
  const got = [];
  const tablet = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
  tablet.on('message', (raw) => {
    const m = JSON.parse(raw);
    got.push(m);
    if (m.id) tablet.send(JSON.stringify({ type: 'result', id: m.id, ...answer(m) }));
  });
  await once(tablet, 'open');
  const admin = await login('admin', 'secret123');
  const user = async (username, permissions) => {
    assert.equal((await admin('POST', 'users', { username, password: 'password1', permissions, devices: [id] })).status, 200);
    return login(username, 'password1');
  };
  const stop = async () => { tablet.terminate(); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  return { ...a, id, got, admin, user, tablet, stop };
}

test('black screen: only with the permission for the remote screen, and never queued', async () => {
  const s = await start((m) => (m.cmd === 'screen.black' && m.args.on ? { ok: false, error: 'Nobody is watching this tablet' } : { ok: true }));
  const url = `devices/${s.id}/actions/screen.black`;
  const watcher = await s.user('watcher', ['remote']);
  const other = await s.user('other', ['control', 'config']);
  assert.equal((await other('POST', url, { on: true })).status, 403);
  assert.ok(!s.got.some((m) => m.cmd === 'screen.black'));
  const refused = await watcher('POST', url, { on: true });
  assert.equal(refused.body.error, 'Nobody is watching this tablet', 'the tablet decides');
  assert.equal((await watcher('POST', url, { on: 'yes', extra: 1 })).status, 200);
  assert.deepEqual(s.got.filter((m) => m.cmd === 'screen.black').map((m) => m.args), [{ on: true }, { on: false }]);
  const closed = once(s.tablet, 'close');
  s.tablet.close();
  await closed;
  for (let i = 0; i < 100 && s.devices.conns.has(s.id); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await watcher('POST', `${url}?queue=1`, { on: true })).status, 409);
  await s.stop();
});

test('clipboard: needs the permission, checks the text and keeps it out of everything that is stored', async () => {
  const s = await start((m) => (m.cmd === 'clipboard.get' ? { ok: true, data: 'from-tablet-secret' } : { ok: true }));
  const url = `devices/${s.id}/actions/clipboard`;
  const watcher = await s.user('watcher', ['remote']);
  const other = await s.user('other', ['control', 'config', 'files']);
  assert.equal((await other('POST', `${url}.get`)).status, 403);
  assert.equal((await other('POST', `${url}.set`, { text: 'x' })).status, 403);
  for (const text of [undefined, '', 5, 'x'.repeat(50_001)]) assert.equal((await watcher('POST', `${url}.set`, { text })).status, 400);
  const text = `  to-tablet-secret\nén 😀 ${'€'.repeat(40_000)}`;
  assert.equal((await watcher('POST', `${url}.set`, { text })).status, 200);
  assert.deepEqual(s.got.filter((m) => m.cmd === 'clipboard.set').map((m) => m.args), [{ text }], 'exactly as typed');
  assert.deepEqual((await watcher('POST', `${url}.get`)).body, { data: 'from-tablet-secret' });
  const stored = JSON.stringify([s.store.data, s.store.log()]) + JSON.stringify((await s.admin('GET', 'overview')).body);
  assert.ok(!/(from|to)-tablet-secret/.test(stored));
  assert.ok(stored.includes('clipboard.get') && stored.includes('watcher'), 'the use itself is in the log');
  assert.equal((await s.admin('GET', 'overview')).body.devices[0].config.remoteClipboard, false, 'off by default');
  await s.stop();
});
