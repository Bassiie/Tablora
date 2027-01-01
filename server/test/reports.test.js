import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/app.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-reports-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const DAY = 24 * 3600_000;
const QUARTER = 15 * 60_000;

async function start() {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}/api/`;
  const login = async (username, password) => {
    const headers = { 'X-MDM': '1', 'content-type': 'application/json' };
    const r = await fetch(`${base}login`, { method: 'POST', headers, body: JSON.stringify({ username, password }) });
    headers.cookie = r.headers.get('set-cookie').split(';')[0];
    const get = (url, options) => fetch(base + url, { headers, ...options });
    return {
      get,
      api: async (method, url, body) => {
        const x = await fetch(base + url, { method, headers, body: body && JSON.stringify(body) });
        return { status: x.status, body: await x.json() };
      },
      csv: async (url) => Buffer.from(await (await get(url)).arrayBuffer()).toString('utf8'),
    };
  };
  const tablet = async (name, info = {}, state = {}) => {
    const { token } = await a.enrollments.create({ name: 'x', server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId } = a.devices.enroll({ token, name });
    Object.assign(a.devices.get(deviceId), { info, state });
    return deviceId;
  };
  const stop = async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  return { ...a, login, tablet, stop };
}

/** Reads a CSV file the way a strict program does. */
function parse(csv) {
  assert.equal(csv[0], '\uFEFF');
  assert.ok(csv.endsWith('\r\n'));
  return csv.slice(1, -2).split('\r\n').map((l) => [...l.matchAll(/(?:^|,)(?:"((?:[^"]|"")*)"|([^",]*))/g)].map((m) => (m[1] === undefined ? m[2] : m[1].replaceAll('""', '"'))));
}

test('reports: tablets as CSV, with quotes, formulas, languages and strange values', async () => {
  const s = await start();
  const admin = await s.login('admin', 'secret123');
  const names = ['=1+1', '+31', '-cmd', '@x', '\tx', ' =2', 'a;=1+1', 'a;"=1;', 'a\n=1', 'say "hi", ok', 'Café - 2'];
  for (const n of names) s.devices.get(await s.tablet('x')).name = n;
  const id = await s.tablet('Zolder', { manufacturer: 'Acme', model: { x: 1 }, android: '16', patch: '2026-11-05', versionCode: 3, versionName: '=3' }, { battery: 80.4, storageFree: 12.34e9, currentUrl: 'http://secret' });
  s.devices.get(id).lastSeen = Date.UTC(2026, 0, 2, 3, 4, 5);

  const r = await admin.get('reports/tablets/csv?language=nl');
  assert.equal(r.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(r.headers.get('content-disposition'), /^attachment; filename="?tablora-tablets-\d{4}-\d\d-\d\d\.csv"?$/);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const csv = Buffer.from(await r.arrayBuffer()).toString('utf8');
  const [head, ...rows] = parse(csv);
  assert.deepEqual(head, ['Tablet', 'Groepen', 'Profielen', 'Model', 'Android', 'Beveiligingspatch', 'MDM-app', 'Laatst gezien (UTC)', 'Accu (%)', 'Vrije opslag (GB)', 'Naleving']);
  assert.deepEqual(rows.find((x) => x[0] === 'Zolder'), ['Zolder', '', 'Default', 'Acme', '16', '2026-11-05', "'=3", '2026-01-02 03:04:05', '80', '12.3', 'Voldoet niet: 4 probleem/problemen']);
  assert.deepEqual(rows.map((x) => x[0]).sort(), ["'=1+1", "'+31", "'-cmd", "'@x", "'\tx", "' =2", "a;'=1+1", 'a;\'"=1;', "a\n'=1", 'say "hi", ok', 'Café - 2', 'Zolder'].sort());
  assert.ok(!csv.includes('secret'));
  assert.equal(parse(await admin.csv('reports/tablets/csv?language=__proto__'))[0][1], 'Groups');

  const page = (await admin.api('GET', 'reports/tablets')).body;
  assert.equal(page.rows.length, rows.length, 'the page has the same rows');
  assert.equal(s.store.log()[0].action, 'Downloaded report');
  await s.stop();
});

test('reports: measurements over a period, summarized and separate', async () => {
  const s = await start();
  const admin = await s.login('admin', 'secret123');
  const a = await s.tablet('Attic');
  const b = await s.tablet('Basement');
  await s.tablet('New');
  const now = Date.now();
  const add = (id, at, ...v) => s.history.insert.run(id, at, ...(v.length ? v : [null, null, null, null, null]));
  add(a, now - 10 * DAY, 1, 99, -90, 1, 1);
  add(a, now - 3000, 80, 25.5, -61, 40, 50);
  add(a, now - 2000, 71, 31.5, null, 38.5, 50);
  add(a, now - 1000);
  add(b, now - 1000);
  const report = async (query) => (await admin.api('GET', `reports/availability${query}`)).body.rows;
  assert.deepEqual(await report('?days=7'), [['Attic', '', 3, 66.7, 71, 75.5, 31.5, 38.5], ['Basement', '', 1, 0, null, null, null, null], ['New', '', 0, null, null, null, null, null]]);
  assert.deepEqual((await report('?days=90'))[0], ['Attic', '', 4, 75, 1, 50.7, 99, 1]);
  assert.deepEqual((await report(`?tablets=${b}`)).map((r) => r[0]), ['Basement']);
  for (const days of ['0', '91', '1.5', 'x', '']) assert.equal((await admin.api('GET', `reports/availability?days=${days}`)).status, 400, days);

  const at = (x) => new Date(x).toISOString().slice(0, 19).replace('T', ' ');
  const csv = await admin.csv(`reports/measurements/csv?tablets=${a}`);
  assert.deepEqual(parse(csv), [
    ['Tablet', 'Time (UTC)', 'Connection', 'Battery (%)', 'Battery temperature (°C)', 'Wifi signal (dBm)', 'Free storage (%)', 'Free memory (%)'],
    ['Attic', at(now - 3000), 'Online', '80', '25.5', '-61', '40', '50'],
    ['Attic', at(now - 2000), 'Online', '71', '31.5', '', '38.5', '50'],
    ['Attic', at(now - 1000), 'Offline', '', '', '', '', ''],
  ]);
  assert.ok(csv.includes(',-61,'), 'a negative number stays a number');
  assert.equal((await admin.api('GET', 'reports/measurements')).status, 404);
  await s.stop();
});

test('reports: many measurements come in parts, and stopping halfway is harmless', async () => {
  const s = await start();
  const admin = await s.login('admin', 'secret123');
  const ids = [await s.tablet('A'), await s.tablet('B')];
  const now = Date.now();
  const count = 2000; // exactly two batches
  s.database.transaction(() => { for (const id of ids) for (let i = 0; i < count; i++) s.history.insert.run(id, now - i * QUARTER, 50, 20, -60, 30, 40); });
  const [, ...rows] = parse(await admin.csv('reports/measurements/csv?days=90'));
  assert.equal(rows.length, 2 * count);
  assert.equal(new Set(rows.map((r) => r[0] + r[1])).size, 2 * count, 'nothing double');
  assert.deepEqual(rows.map((r) => r[1]).slice(0, count), rows.map((r) => r[1]).slice(0, count).sort());

  const stop = new AbortController();
  const r = await admin.get('reports/measurements/csv?days=90', { signal: stop.signal });
  await r.body.getReader().read();
  stop.abort();
  assert.equal((await admin.api('GET', 'reports/tablets')).status, 200);
  await s.stop();
});

test('reports: only what the user may see elsewhere', async () => {
  const s = await start();
  const admin = await s.login('admin', 'secret123');
  const mine = await s.tablet('Kitchen', { versionCode: 1, versionName: '1', packages: { 'com.example': 5, 'com.other': 7 } });
  const other = await s.tablet('Vault', { versionCode: 1, packages: { 'com.vault': 1 } });
  const group = async (name, devices) => (await admin.api('POST', 'groups', { name, devices })).body.id;
  const down = await group('Downstairs', [mine]);
  const secret = await group('Secret', [mine, other]);
  s.store.data.releases.push({ id: 'r', package: 'com.example', versionCode: 5, versionName: '5.0' });
  await admin.api('POST', 'users', { username: 'child', password: 'tablet-pass-1', permissions: [], devices: [], groups: [down] });
  const child = await s.login('child', 'tablet-pass-1');
  const user = s.auth.users.at(-1);

  for (const r of ['tablets', 'availability', 'compliance']) {
    const { body } = await child.api('GET', `reports/${r}`);
    // The compliance report can have several rows per tablet.
    assert.deepEqual([...new Set(body.rows.map((x) => `${x[0]}: ${x[1]}`))], ['Kitchen: Downstairs'], r);
    assert.deepEqual([...new Set((await admin.api('GET', `reports/${r}?group=${secret}`)).body.rows.map((x) => x[0]))], ['Kitchen', 'Vault'], r);
  }
  for (const url of ['reports/log', 'reports/log/csv', 'reports/apps', 'reports/apps/csv']) assert.equal((await child.api('GET', url)).status, 403, url);
  for (const q of [`group=${secret}`, `tablets=${other}`, `tablets=${mine},${other}`, 'tablets=nope', 'tablets=']) {
    for (const r of ['tablets/csv', 'measurements/csv', 'availability']) assert.equal((await child.api('GET', `reports/${r}?${q}`)).status, 404, `${r} ${q}`);
  }
  assert.equal((await child.api('GET', 'reports/tablets?group=none')).body.rows.length, 0);
  for (const r of ['constructor', 'open', 'nope']) assert.equal((await admin.api('GET', `reports/${r}`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${s.server.address().port}/api/reports/tablets/csv`)).status, 401);

  user.permissions = ['apps'];
  assert.deepEqual((await child.api('GET', 'reports/apps')).body.rows, [['Kitchen', 'Downstairs', 'com.example', '5.0', 5], ['Kitchen', 'Downstairs', 'com.other', '', 7]]);
  await admin.api('PATCH', `groups/${down}`, { devices: [] });
  assert.equal((await child.api('GET', 'reports/tablets')).body.rows.length, 0);
  await s.stop();
});

test('reports: compliance per problem and the log over a period', async () => {
  const s = await start();
  const admin = await s.login('admin', 'secret123');
  const bad = await s.tablet('Bad', { versionCode: 1, deviceOwner: true, packages: {}, adb: true });
  await s.tablet('Fine', { versionCode: 1, deviceOwner: true, packages: {} });
  await s.tablet('Unknown');
  await admin.api('PATCH', 'profiles/default', { name: 'Default', config: { complyEnabled: true, complyDebugging: true, complyApps: true, complyPermissions: false, complyKiosk: false } });
  s.devices.get(bad).sync = { at: 1, problems: [{ msg: 'constructor', params: {} }] }; // texts from the tablet can be anything
  const rows = parse(await admin.csv('reports/compliance/csv?language=nl')).slice(1).map((r) => [r[0], r[3], r[4]]);
  assert.deepEqual(rows, [['Bad', 'Voldoet niet', 'constructor'], ['Bad', 'Voldoet niet', 'USB-foutopsporing staat aan'], ['Fine', 'Voldoet', ''], ['Unknown', 'Niet gecontroleerd', '']]);

  s.store.flush();
  s.database.prepare('DELETE FROM audit').run();
  s.store.lines = [
    { at: Date.now() - 40 * DAY, user: 'old', action: 'Logged in', target: '' },
    { at: Date.now() - 2 * DAY, user: 'admin', action: 'Command: {command}', target: '=x', params: { command: 'reload' } },
    { at: Date.now() - DAY / 2, user: 'admin', action: 'Logged in' },
  ];
  const log = (await admin.api('GET', 'reports/log?days=7')).body;
  assert.deepEqual(log.rows.map((r) => r[2].msg), ['Logged in', 'Command: {command}'], 'newest first');
  assert.equal((await admin.api('GET', 'reports/log?days=90')).body.rows.length, 3);
  const csv = parse(await admin.csv('reports/log/csv?days=7')); // the download itself is the first line
  assert.deepEqual(csv.at(-1).slice(1), ['admin', 'Command: reload', "'=x"]);
  assert.equal(csv.length, 4);
  await s.stop();
});
