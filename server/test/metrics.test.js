import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { LANGUAGES, translate } from '../src/i18n.js';
import { SOURCES, readOutput } from '../src/metrics.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-metrics-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const MIN = 60_000, DAY = 1440 * MIN;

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
      return { status: r.status, text, body: /^[[{]/.test(text) ? JSON.parse(text) : null };
    };
  };
  const tablet = async (name, state = {}, on = {}, features = ['scripts']) => {
    const code = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
    const ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
    sockets.push(ws);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.id) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, data: on[m.cmd]?.(m.args) }));
    });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 1, versionName: '1', packages: {}, features } }));
    ws.send(JSON.stringify({ type: 'state', state }));
    await until(() => a.devices.get(id).info.versionCode && a.devices.get(id).state, 'hello');
    return { id, ws, on };
  };
  const values = (metric, device) => a.database.prepare('SELECT value FROM samples WHERE metric = ? AND device = ? ORDER BY at').all(metric, device).map((r) => r.value);
  return { ...a, as, tablet, values };
}
const rule = (x) => ({ name: 'Signal', source: 'wifiRssi', minutes: 5, days: 30, ...x });

test('metrics: every value of a tablet, and what a script prints', () => {
  const state = { battery: 80, batteryTemp: 21.5, wifiRssi: -60, storageFree: 1.234e9, storageTotal: 5e9, screen: true, motion: false, currentUrl: 'http://ha', uptime: 90 };
  const all = Object.fromEntries(Object.entries(SOURCES).map(([k, s]) => [k, s.get(state, true)]));
  assert.deepEqual([all.online, all.battery, all.wifiRssi, all.storageFree, all.storageShare, all.screen, all.motion, all.currentUrl, all.uptime, all.ramFree, all.ip], [1, 80, -60, 1.23, 24.7, 1, 0, 'http://ha', 1.5, null, null]);
  for (const v of [undefined, null, 'x', {}, [], NaN]) for (const [k, s] of Object.entries(SOURCES)) assert.ok([null, 0, 1].includes(s.get({ [k]: v }, false)) || typeof s.get({ [k]: v }, false) === 'string', k);
  assert.equal(SOURCES.wifiRssi.get({ wifiRssi: -127 }), null, 'no wifi');
  assert.deepEqual(['\n 42 \nx', '-3.5', 'abc', '', '\n', '0'].map(readOutput), [42, -3.5, 'abc', null, null, 0]);
  for (const l of LANGUAGES.filter((x) => x !== 'en')) assert.notEqual(translate(l, 'Connected to the server'), 'Connected to the server');
});

test('metrics: checked, for administrators only, and not without what they need', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  for (const x of [{ name: ' ' }, { name: 'x'.repeat(61) }, { source: 'nope' }, { source: 'constructor' }, { minutes: 0 }, { minutes: 1.5 }, { minutes: 1441 }, { days: 0 }, { days: 1096 }, { groups: [] }, { groups: ['x'] }, { enabled: 1 }, { source: 'script', unit: 'x'.repeat(13) }]) {
    assert.ok([400, 404].includes((await api('POST', 'metrics', rule(x))).status), JSON.stringify(x));
  }
  const group = (await api('POST', 'groups', { name: 'Hall', devices: [] })).body.id;
  const script = (await api('POST', 'scripts', { name: 'Count', text: 'ls | wc -l' })).body.id;
  const { body: m } = await api('POST', 'metrics', rule({ source: 'script', scriptId: script, unit: ' files ', groups: [group] }));
  assert.equal(m.unit, 'files');
  assert.equal((await api('POST', 'metrics', rule({ name: 'signal' }))).status, 409, 'same name');
  assert.equal((await api('PATCH', `metrics/${m.id}`, { source: 'battery' })).status, 400, 'the old values would mean something else');
  assert.match((await api('DELETE', `scripts/${script}`)).body.error, /Still used by these measurements: Signal/);
  assert.match((await api('DELETE', `groups/${group}`)).body.error, /Still used by these measurements: Signal/);
  await api('POST', 'users', { username: 'child', password: 'tablet-pass-1', devices: 'all', permissions: ['config'] });
  const child = s.as('child');
  for (const [method, url] of [['POST', 'metrics'], ['PATCH', `metrics/${m.id}`], ['DELETE', `metrics/${m.id}`]]) assert.equal((await child(method, url, rule())).status, 403);
  assert.deepEqual((await child('GET', 'overview')).body.metrics, [{ id: m.id, name: 'Signal', unit: 'files', minutes: 5, kind: 'script' }]);
  assert.equal((await api('DELETE', `metrics/${m.id}`)).status, 200);
  assert.equal((await api('DELETE', `scripts/${script}`)).status, 200);
});

test('metrics: saved at fixed times, per group, and kept as long as wanted', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const a = await s.tablet('Kitchen', { wifiRssi: -50 });
  const b = await s.tablet('Hall', { wifiRssi: -70 });
  await until(() => s.devices.get(b.id).state.wifiRssi && s.devices.get(a.id).state.wifiRssi, 'state');
  const group = (await api('POST', 'groups', { name: 'Kitchen', devices: [a.id] })).body.id;
  const { body: m } = await api('POST', 'metrics', rule({ groups: [group], days: 1 }));
  assert.deepEqual([s.values(m.id, a.id), s.values(m.id, b.id)], [[-50], []], 'right away, only in the group');
  assert.equal((await api('GET', 'overview')).body.devices.find((d) => d.id === a.id).metrics[m.id].value, -50);

  const base = (Math.floor(Date.now() / (5 * MIN)) + 1) * 5 * MIN;
  for (const min of [0, 1, 4, 5, 9]) {
    s.devices.get(a.id).state.wifiRssi = -51 - min;
    s.metrics.tick(base + min * MIN);
  }
  assert.deepEqual(s.values(m.id, a.id), [-50, -51, -56]);
  a.ws.terminate();
  await until(() => !s.devices.conns.has(a.id), 'gone');
  const { body: online } = await api('POST', 'metrics', rule({ name: 'Online', source: 'online' }));
  s.metrics.tick(base + 10 * MIN);
  assert.equal(s.values(m.id, a.id).length, 3, 'nothing without a connection');
  assert.deepEqual([s.values(online.id, a.id).at(-1), s.values(online.id, b.id).at(-1)], [0, 1]);
  await api('PATCH', `metrics/${online.id}`, { enabled: false });
  const count = s.values(online.id, b.id).length;
  s.metrics.tick(base + 2 * DAY);
  assert.deepEqual([s.values(online.id, b.id).length, s.values(m.id, a.id).length], [count, 0], 'switched off, and too old');

  await api('DELETE', `devices/${b.id}`);
  assert.equal(s.values(online.id, b.id).length, 0);
  await api('DELETE', `metrics/${online.id}`);
  assert.equal(s.values(online.id, a.id).length, 0);
});

test('metrics: the output of a script, with the reason if that fails', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  let answer = { code: 0, output: '12\n', timedOut: false };
  const a = await s.tablet('Kitchen', {}, { script: () => answer });
  await s.tablet('Old', {}, {}, []);
  const script = (await api('POST', 'scripts', { name: 'Count', text: 'ls | wc -l' })).body.id;
  const { body: m } = await api('POST', 'metrics', rule({ source: 'script', scriptId: script }));
  const problem = () => s.metrics.view(true)[0].problem;
  await until(() => s.values(m.id, a.id).length, 'value');
  assert.deepEqual([s.values(m.id, a.id), problem().tablet, problem().msg], [[12], 'Old', 'The MDM app is too old for scripts']);
  await api('DELETE', `devices/${s.devices.list().find((d) => d.name === 'Old').id}`);
  const next = async (x) => {
    answer = x;
    await until(() => !s.metrics.busy.size, 'ready');
    s.metrics.slots.clear();
    s.metrics.tick();
    await until(() => !s.metrics.busy.size, 'done');
  };
  await next({ code: 3, output: '5', timedOut: false });
  assert.deepEqual([problem().msg, problem().params], ['The script ended with exit code {code}', { code: 3 }]);
  await next({ code: 0, output: ' ', timedOut: false });
  assert.equal(problem().msg, 'The script printed nothing.');
  await next({ code: 0, output: 'warm', timedOut: false });
  assert.deepEqual([s.values(m.id, a.id), problem()], [[12, 'warm'], null]);
});

test('metrics: history, export, backup and only for who may see the tablet', async (t) => {
  const s = await start(t);
  const api = s.as('admin');
  const a = await s.tablet('Kitchen');
  const m = (await api('POST', 'metrics', rule())).body.id;
  const page = (await api('POST', 'metrics', rule({ name: 'Page', source: 'currentUrl' }))).body.id;
  const now = Date.now();
  s.database.transaction(() => { for (let i = 0; i < 2000; i++) s.metrics.insert.run(m, a.id, now - i * 4 * MIN, i % 2 ? -40 : -60); });
  s.metrics.insert.run(page, a.id, now, '=http://ha');
  const [signal, url] = (await api('GET', `devices/${a.id}/metrics?days=7`)).body;
  assert.ok(signal.averaged && signal.points.length > 300 && signal.points.length <= 601, String(signal.points.length));
  assert.ok(signal.points.every(([at, v], i, all) => v <= -40 && v >= -60 && (!i || at > all[i - 1][0])));
  assert.deepEqual([url.averaged, url.points], [false, [[now, '=http://ha']]]);
  assert.equal((await api('GET', `devices/${a.id}/metrics?days=x`)).status, 400);
  const csv = (await api('GET', 'reports/metrics/csv?days=30')).text.trim().split('\r\n');
  assert.equal(csv.length, 2002);
  assert.match(csv.at(-1), /^"Kitchen","Page",[\d :-]+,"'=http:\/\/ha",$/);
  assert.equal((await api('GET', 'reports/metrics')).status, 404, 'only as CSV');

  await api('POST', 'users', { username: 'other', password: 'tablet-pass-1', devices: [], permissions: [] });
  assert.equal((await s.as('other')('GET', `devices/${a.id}/metrics`)).status, 404);

  s.settings.save({ backup: { plain: true } });
  const file = s.backups.path(await s.backups.create());
  await api('DELETE', `metrics/${m}`);
  assert.equal((await api('POST', `backups/${path.basename(file)}/restore`, {})).status, 200);
  assert.deepEqual([s.values(m, a.id).length, s.metrics.of(a.id)[page].value], [2000, '=http://ha']);
});
