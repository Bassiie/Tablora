import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { PERMISSIONS } from '../src/auth.js';
import { KINDS, describe } from '../src/tabletLogs.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-logs-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const HOUR = 3600_000;
const ALL = `from=0&to=${Date.now() * 2}`;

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
      return { status: r.status, text, body: /^[{[]/.test(text) ? JSON.parse(text) : null };
    };
  };
  const tablet = async (config) => {
    const { token } = await a.enrollments.create({ name: 'Hall', server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token });
    a.devices.setConfig(id, config);
    const ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
    sockets.push(ws);
    const acks = [];
    ws.on('message', (raw) => { const m = JSON.parse(raw); if (m.cmd === 'logs.ack') acks.push(m.args.id); else if (m.id) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true })); });
    await once(ws, 'open');
    /** Sends a batch like the app, and waits for the confirmation. */
    const report = async (batch, kind, rows, more) => {
      const n = acks.length;
      ws.send(JSON.stringify({ type: 'logs', id: batch, kind, rows, ...more }));
      await until(() => acks.length > n, 'confirmation');
      assert.equal(acks.at(-1), batch);
    };
    return { id, report };
  };
  return { ...a, as, admin: as('admin'), tablet };
}
const on = { securityLog: true, networkLog: true };

test('tablet logs: every event gets a text and a kind', () => {
  assert.deepEqual(describe(210007, ['1', '3']).msg, 'Unlocked with a lock code or fingerprint');
  assert.equal(describe(210007, ['0', '3']).bad, true);
  assert.equal(describe(210005, ['com.a', '1', '2']).params.app, 'com.a');
  assert.deepEqual(describe(999, ['a', 'b']), { kind: 'system', msg: 'Event {tag}: {details}', params: { details: 'a, b', tag: 999 }, bad: false });
  for (let tag = 210001; tag <= 210046; tag++) {
    const e = describe(tag, []);
    assert.ok(Object.hasOwn(KINDS, e.kind) && e.msg !== 'Event {tag}: {details}', String(tag));
  }
});

test('tablet logs: stored once, filtered by kind, and added up per hour', async (t) => {
  const s = await start(t);
  const v = await s.tablet(on);
  const now = Date.now();
  const rows = [[now - 5000, 210007, 2, ['0', '3']], [now - 4000, 210005, 1, ['com.a', '1']], [now - 3000, 210002, 1, ['ls']]];
  await v.report('b1', 'security', rows);
  await v.report('b1', 'security', rows);
  await v.report('b2', 'security', [[now - 3000, 210002, 1, ['ls']], ['x'], null, [now, 'x', 1, []], [now, 5, 1, 'x'], [now - 40 * 24 * HOUR, 210006, 1, []]]);
  const get = async (q = '', kind = 'security') => (await s.admin('GET', `devices/${v.id}/logs/${kind}?${ALL}${q}`)).body;
  const all = await get();
  assert.deepEqual([all.reporting, all.more, all.rows.map((r) => r.kind)], [true, false, ['adb', 'adb', 'app', 'lock']]);
  assert.deepEqual((await get('&kind=lock')).rows.map((r) => [r.at, r.msg, r.bad]), [[now - 5000, 'Failed attempt to unlock', true]]);
  assert.equal((await get('&offset=3')).rows.length, 1);

  const hour = now - (now % HOUR);
  const net = [[hour, 'com.a', 'Example.org', 0, 3], [hour, 'com.a', '1.2.3.4', 443, 2], [hour - HOUR, 'com.a', 'example.org', 0, 1], [hour, 'com.b', '::1', 53, 1]];
  await v.report('n1', 'network', net);
  await v.report('n1', 'network', net);
  await v.report('n2', 'network', [[hour, 'com.a', 'example.org', 0, 1], [hour, 'a b', 'x', 1, 1], [hour, 'com.a', '<x>', 1, 1], [hour, 'com.a', 'x', 70000, 1], [hour, 'com.a', 'x', 1, -5]]);
  const found = (await get('', 'network')).rows;
  assert.deepEqual(found[0], { app: 'com.a', host: 'example.org', port: 0, count: 5, hour });
  assert.equal(found.length, 3);
  assert.deepEqual((await get('&text=COM.B', 'network')).rows.map((r) => r.host), ['::1']);
  assert.equal((await get('&text=%25', 'network')).rows.length, 0, 'no wildcards');

  const csv = (await s.admin('GET', 'reports/security/csv?days=1')).text.trim().split('\r\n');
  assert.equal(csv.length, 5);
  assert.match(csv[1], /"Hall",.*,"Lock screen","Failed attempt to unlock"/);
  assert.equal((await s.admin('GET', 'reports/network/csv?days=1')).text.trim().split('\r\n').length, 5);
  assert.equal((await s.admin('GET', 'reports/network')).status, 404, 'only as CSV');
});

test('tablet logs: nothing is stored while it is off, and a wrong clock is corrected', async (t) => {
  const s = await start(t);
  const v = await s.tablet({});
  const now = Date.now();
  await v.report('b1', 'security', [[now, 210006, 1, []]]);
  await v.report('n1', 'network', [[now, 'com.a', 'example.org', 0, 1]]);
  const view = async (kind) => (await s.admin('GET', `devices/${v.id}/logs/${kind}?${ALL}`)).body;
  assert.deepEqual([await view('security'), await view('network')], [{ reporting: false, more: false, rows: [] }, { reporting: false, more: false, rows: [] }]);
  s.devices.setConfig(v.id, { securityLog: true });
  await v.report('b2', 'security', [[1000 * HOUR, 210006, 1, []]], { now: 1001 * HOUR });
  const { at } = (await view('security')).rows[0];
  assert.ok(Math.abs(Date.now() - HOUR - at) < 10_000);
  s.tabletLogs.tick(now + 40 * 24 * HOUR);
  assert.equal((await view('security')).rows.length, 0, 'kept for 30 days');
});

test('tablet logs: only for users with the permission, and only administrators delete them', async (t) => {
  const s = await start(t);
  const v = await s.tablet(on);
  await v.report('b1', 'security', [[Date.now(), 210002, 1, ['secret command']]]);
  const add = (username, permissions) => s.auth.create({ username, password: 'secret123', permissions, devices: 'all' });
  await add('without', Object.keys(PERMISSIONS).filter((p) => p !== 'logs'));
  await add('with', ['logs']);
  const url = `devices/${v.id}/logs/security?${ALL}`;
  const without = s.as('without');
  assert.deepEqual([(await without('GET', url)).status, (await without('GET', 'reports/security/csv')).status], [403, 403]);
  assert.ok(!(await without('GET', 'overview')).text.includes('secret command'));
  const other = s.as('with');
  assert.equal((await other('GET', url)).body.rows.length, 1);
  assert.equal((await other('DELETE', `devices/${v.id}/logs`)).status, 403);
  assert.equal((await s.admin('GET', `devices/${v.id}/logs/constructor?${ALL}`)).status, 404);
  assert.equal((await s.admin('DELETE', `devices/${v.id}/logs`)).status, 200);
  assert.equal((await other('GET', url)).body.rows.length, 0);
  assert.ok(s.store.log().some((l) => l.action === 'Deleted the security log and network log'));
});
