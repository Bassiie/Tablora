import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { Outbound } from '../src/outbound.js';
import { Syslog, message } from '../src/syslog.js';
import { Tls } from '../src/tls.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-syslog-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 400; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };

async function start(t, dataDir = fs.mkdtempSync(path.join(root, 'x'))) {
  const a = await createApp({ dataDir, adminPassword: 'secret123' });
  const stop = async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  t.after(() => a.server.listening && stop());
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  a.syslog.soon = 5;
  const api = async (method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${a.server.address().port}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie: `mdm_sid=${a.auth.session(a.auth.users[0]).sid}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const set = (syslog) => api('PATCH', 'settings', { syslog });
  return { ...a, dataDir, api, set, stop };
}

/** Takes messages apart by the length in front, as a real server does. */
async function receiver(t, make = (f) => net.createServer(f), port = 0) {
  const seen = [], sockets = new Set();
  const server = make((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    let rest = Buffer.alloc(0);
    socket.on('data', (d) => {
      rest = Buffer.concat([rest, d]);
      for (let m; (m = /^(\d+) /.exec(rest.toString('latin1', 0, 12))) && rest.length >= m[0].length + Number(m[1]);) {
        seen.push(rest.toString('utf8', m[0].length, m[0].length + Number(m[1])));
        rest = rest.subarray(m[0].length + Number(m[1]));
      }
    });
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const stop = () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(resolve); });
  t.after(stop);
  return { seen, port: server.address().port, stop };
}

test('syslog: a message as RFC 5424 describes it, always one line', () => {
  const at = Date.UTC(2027, 0, 1);
  const m = { at, source: 'audit', bad: true, text: 'Ann: Küche\n<14>1 fake', fields: { user: 'Ann' } };
  assert.equal(message(m, { host: 'mdm example', json: false }), '<108>1 2027-01-01T00:00:00.000Z mdmexample tablora - audit - Ann: Küche <14>1 fake');
  const json = message({ ...m, bad: false }, { host: 'é', json: true });
  assert.match(json, /^<110>1 2027-01-01T00:00:00\.000Z - tablora - audit - \{/);
  assert.ok(!json.includes('\n'));
  assert.deepEqual(JSON.parse(json.slice(json.indexOf('{'))), { time: '2027-01-01T00:00:00.000Z', source: 'audit', user: 'Ann', message: m.text });
});

test('syslog: sends new lines only, goes on after a failure and after a restart', async (t) => {
  const s = await start(t);
  let r = await receiver(t);
  const { port } = r;
  s.store.audit('before', 'Created user', 'x');
  assert.equal((await s.set({ enabled: true, protocol: 'tcp' })).status, 400, 'no address');
  assert.equal((await s.set({ enabled: true, host: '127.0.0.1', port, protocol: 'tcp', format: 'json' })).status, 200);
  s.store.audit('Ann', 'Set up {name}', 'x', { name: 'y' });
  const users = () => r.seen.map((x) => JSON.parse(x.slice(x.indexOf('{')))).map((x) => x.user);
  await until(() => users().includes('Ann'), 'first');
  assert.ok(!users().includes('before'));
  const ann = r.seen.map((x) => JSON.parse(x.slice(x.indexOf('{')))).find((x) => x.user === 'Ann');
  assert.deepEqual([ann.action, ann.params, ann.message], ['Set up {name}', { name: 'y' }, 'Ann: Set up y (x)']);

  await r.stop();
  await until(() => s.syslog.connection.closed, 'the broken connection is noticed');
  s.store.audit('Bob', 'Created user', 'y');
  await until(() => s.syslog.lastError === 'ECONNREFUSED', 'failure');
  const { syslogStatus } = (await s.api('GET', 'settings')).body;
  assert.deepEqual([syslogStatus.lastError, syslogStatus.waiting], ['ECONNREFUSED', 1]);
  await s.stop();
  r = await receiver(t, undefined, port);
  const again = await start(t, s.dataDir);
  await until(() => users().includes('Bob'), 'after the restart');
  assert.ok(!users().includes('Ann'), 'nothing twice');

  await again.set({ enabled: false });
  again.store.audit('Carl', 'Created user', 'z');
  await again.set({ enabled: true });
  again.store.audit('Dan', 'Created user', 'z');
  await until(() => users().includes('Dan'), 'on again');
  assert.ok(!users().includes('Carl'), 'not from while it was off');
});

test('syslog: over TLS the certificate counts', async (t) => {
  const s = await start(t);
  const own = new Tls(fs.mkdtempSync(path.join(root, 'tls')));
  await own.load([]);
  const r = await receiver(t, (f) => tls.createServer(own.context, f));
  const to = { host: '127.0.0.1', port: r.port, protocol: 'tls' };
  const refused = await s.api('POST', 'settings/testsyslog', to);
  assert.equal(refused.status, 502);
  assert.match(refused.body.params.reason, /CERT|SIGN|ISSUER/);
  assert.equal((await s.api('POST', 'settings/testsyslog', { ...to, insecure: true })).status, 200);
  await until(() => r.seen.length === 1, 'test message');
  assert.match(r.seen[0], /works\.$/);
  assert.equal(s.settings.all.syslog.enabled, false, 'testing saves nothing');
});

test('syslog: UDP, and the logs of tablets only if that was chosen', async (t) => {
  const s = await start(t);
  const udp = dgram.createSocket('udp4');
  t.after(() => udp.close());
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  const seen = [];
  udp.on('message', (m) => seen.push(m.toString()));
  const { token } = await s.enrollments.create({ name: 'Hall', server: 'http://10.0.0.2:8080' }, 'test');
  const { deviceId: id } = s.devices.enroll({ token });
  s.devices.setConfig(id, { securityLog: true, networkLog: true });
  const report = (n) => {
    s.devices.emit('logs', id, { id: `s${n}`, kind: 'security', rows: [[Date.now(), 210007, 1, ['0', '1']]] });
    s.devices.emit('logs', id, { id: `n${n}`, kind: 'network', rows: [[Date.now(), 'com.a', 'example.org', 443, 2]] });
  };
  await s.set({ enabled: true, host: '127.0.0.1', port: udp.address().port, protocol: 'udp' });
  report(1);
  await until(() => seen.some((m) => m.includes('Changed server settings')), 'the log');
  await s.set({ tablets: true });
  report(2);
  await until(() => seen.some((m) => m.endsWith('Hall: com.a connected to example.org port 443 (2x)')), 'network');
  assert.ok(seen.some((m) => /^<108>1 \S+ \S+ tablora - security - Hall: Failed attempt to unlock$/.test(m)));
  assert.equal(seen.filter((m) => m.includes(' security ')).length, 1, 'not the ones from before');
});

test('syslog: an organization without permission only reaches public addresses', async (t) => {
  const s = await start(t);
  const r = await receiver(t);
  const limited = new Syslog({ ...s.store }, s.settings, s.devices, new Outbound(() => false));
  for (const protocol of ['tcp', 'tls', 'udp']) for (const host of ['127.0.0.1', 'localhost']) await assert.rejects(limited.test({ host, port: r.port, protocol, format: 'text' }, 'x'), /may not connect/, `${protocol} ${host}`);
  assert.equal(r.seen.length, 0);
});
