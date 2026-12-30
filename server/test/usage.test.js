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
import { isoDay } from '../src/usage.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-usage-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const DAY = 24 * 3600_000;
const MB = 1e6;
const day = (back) => isoDay(Date.now() - back * DAY);
const ALL = `from=2000-01-01&to=2099-01-01`;

/** A server that stops by itself, also when the test fails: an open database cannot be deleted on Windows. */
async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  const sockets = [];
  t.after(async () => { sockets.forEach((ws) => ws.terminate()); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const connect = async (url, headers) => { const ws = new WebSocket(`${base.replace('http', 'ws')}${url}`, { headers }); sockets.push(ws); return ws; };
  const as = (username) => {
    const cookie = `mdm_sid=${a.auth.session(a.auth.users.find((u) => u.username === username)).sid}`;
    const api = async (method, url, body) => {
      const r = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      const text = await r.text();
      return { status: r.status, text, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : null };
    };
    const ui = async () => {
      const ws = await connect('/api/ws', { cookie, origin: base });
      const seen = [];
      ws.on('message', (m) => seen.push(m.toString()));
      await once(ws, 'open');
      return seen;
    };
    return { api, ui };
  };
  const tablet = async (config, name = 'Van') => {
    const code = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
    a.devices.setConfig(id, config);
    const ws = await connect('/device/ws', { authorization: `Bearer ${id}:${deviceToken}` });
    const seen = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      seen.push(m);
      if (m.id) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true }));
    });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 1, features: ['usage'], usageAccess: false } }));
    const acks = () => seen.filter((m) => m.cmd === 'usage.ack');
    /** Reports like the app, and waits for the confirmation. */
    const report = async (days, limit) => {
      const n = acks().length;
      ws.send(JSON.stringify({ type: 'usage', days, ...(limit && { limit }) }));
      await until(() => acks().length > n, 'confirmation');
      return acks().at(-1).args.days;
    };
    return { id, ws, seen, report };
  };
  return { ...a, base, as, tablet };
}

const on = { usageData: true, usageScreen: true };
const usage = (n, screen = 60) => ({ data: { mobile: n * MB, wifi: 2 * n * MB, apps: { 'com.a': [n * MB, n * MB], system: [0, 5] } }, screen: { 'com.a': screen, 'com.b': 30 } });

test('usage: a day replaces what was known about it, unless it is less', async (t) => {
  const s = await start(t);
  const v = await s.tablet(on);
  const admin = s.as('admin');
  const get = async (q = ALL) => (await admin.api('GET', `devices/${v.id}/usage?${q}`)).body;
  assert.deepEqual(await v.report([{ day: day(1), ...usage(3) }, { day: day(0), ...usage(1) }]), [day(1), day(0)]);
  await v.report([{ day: day(1), ...usage(3) }, { day: day(0), ...usage(2, 90) }]);
  await v.report([{ day: day(0), ...usage(1, 10) }]);
  const r = await get();
  assert.deepEqual(r.reporting, { data: true, screen: true });
  assert.equal(r.limit, null);
  assert.deepEqual(r.days, [{ day: day(1), mobile: 3 * MB, wifi: 6 * MB, seconds: 90 }, { day: day(0), mobile: 2 * MB, wifi: 4 * MB, seconds: 120 }]);
  assert.deepEqual(r.apps, [
    { app: 'com.a', mobile: 5 * MB, wifi: 5 * MB, seconds: 150 }, { app: 'system', mobile: 0, wifi: 10, seconds: null }, { app: 'com.b', mobile: null, wifi: null, seconds: 60 },
  ]);
  assert.deepEqual((await get(`from=${day(0)}&to=${day(0)}`)).days.map((x) => x.day), [day(0)]);
  for (const q of ['', 'from=x&to=y', `from=${day(0)}`, 'from=2026-02-31&to=2026-03-01']) assert.equal((await admin.api('GET', `devices/${v.id}/usage?${q}`)).status, 400, q);
});

test('usage: strange reports are refused, and confirmed or the tablet repeats them forever', async (t) => {
  const s = await start(t);
  const v = await s.tablet(on);
  const data = (x) => ({ mobile: 1, wifi: 1, apps: {}, ...x });
  const bad = [{ day: day(91), data: data() }, { day: day(-3), data: data() }, { day: day(0), data: data({ mobile: -1 }) }, { day: day(0), data: data({ wifi: 1.5 }) }, { day: day(0), data: data({ mobile: '5' }) },
    { day: day(0), data: 'x', screen: [] }, { day: day(0), screen: null }];
  assert.equal((await v.report(bad)).length, bad.length);
  assert.deepEqual(await v.report([null, 5, {}, { day: 7 }, { day: 'x' }, { day: '2026-13-01' }]), []);
  assert.deepEqual(s.usage.view(v.id, '2000-01-01', '2099-01-01').days, []);
  await v.report([{ day: day(0), data: data({ apps: { '<b>': [1, 1], 'com.a': [1], 'com.b': [1, -1], 'com.c': 'x', 'com.d': [1, 0], __proto__: [1, 1] } }), screen: { 'com.a': 1e9, 'com.d': 5 } }], { start: 'x', used: -1 });
  assert.deepEqual(s.usage.apps(v.id, day(0), day(0)), [{ app: 'com.d', mobile: 1, wifi: 0, seconds: 5 }]);
  assert.equal(s.devices.get(v.id).dataUse, undefined);
  v.ws.send(JSON.stringify({ type: 'usage', days: 'x', limit: 5 }));
  assert.equal((await v.report(Array.from({ length: 100 }, () => ({ day: day(0) })))).length, 40);
});

test('usage: only the kinds that are on are kept', async (t) => {
  const s = await start(t);
  const v = await s.tablet({ usageData: true });
  await v.report([{ day: day(0), ...usage(1) }]);
  assert.deepEqual(s.usage.perDay(v.id, day(1), day(0)), [{ day: day(0), mobile: MB, wifi: 2 * MB, seconds: null }]);
  s.devices.setConfig(v.id, { usageData: false });
  await v.report([{ day: day(0), ...usage(5) }], { start: day(0), used: 5 });
  assert.equal(s.usage.perDay(v.id, day(1), day(0))[0].mobile, MB, 'what was stored stays until it is too old');
  assert.equal(s.devices.get(v.id).dataUse, undefined, 'no limit, so nothing to keep');
});

test('usage: only for users with the permission, on the tablets that they may see', async (t) => {
  const s = await start(t);
  const v = await s.tablet({ ...on, dataLimitMb: 1000 });
  const other = await s.tablet(on, 'Bus');
  const rest = Object.keys(PERMISSIONS).filter((p) => p !== 'usage');
  await s.auth.create({ username: 'everything', password: 'secret123', permissions: rest, devices: 'all' });
  await s.auth.create({ username: 'reader', password: 'secret123', permissions: ['usage'], devices: [v.id] });
  const [admin, everything, reader] = ['admin', 'everything', 'reader'].map(s.as);
  const screens = [await admin.ui(), await everything.ui(), await reader.ui()];
  const secret = { data: { mobile: 123454321, wifi: 0, apps: { 'com.secret': [123454321, 0] } }, screen: { 'com.secret': 54321 } };
  await v.report([{ day: day(0), ...secret }], { start: `${day(0).slice(0, 7)}-01`, used: 123454321, blocked: false });
  await other.report([{ day: day(0), ...secret }]);
  s.devices.rename(v.id, 'Van 1');
  await until(() => screens.every((x) => x.some((m) => m.includes('Van 1'))), 'messages');
  const leaks = (text) => /com\.secret|12345|54321/.test(text);
  const used = (x) => x.map((m) => JSON.parse(m)).filter((m) => m.type === 'used').map((m) => m.tablet);
  assert.deepEqual(screens.map(used), [[v.id, other.id], [], [v.id]]);
  assert.ok(!screens.some((x) => x.some(leaks)), 'the page fetches it');

  const url = (id) => `devices/${id}/usage?${ALL}`;
  assert.deepEqual([(await admin.api('GET', url(other.id))).status, (await reader.api('GET', url(v.id))).status, (await reader.api('GET', url(other.id))).status, (await everything.api('GET', url(v.id))).status], [200, 200, 404, 403]);
  assert.equal((await reader.api('GET', url(v.id))).body.limit.bytes, 123454321);
  assert.ok(!leaks((await everything.api('GET', 'overview')).text));
  assert.ok(!leaks(JSON.stringify(s.devices.view(v.id))), 'this also goes to Home Assistant');
  assert.equal((await reader.api('POST', `devices/${v.id}/actions/usage`)).status, 200);
  assert.ok(v.seen.some((m) => m.cmd === 'usage'));
  assert.equal((await everything.api('POST', `devices/${v.id}/actions/usage`)).status, 403);

  for (const name of ['usage', 'usageApps']) assert.equal((await everything.api('GET', `reports/${name}/csv`)).status, 403, name);
  assert.deepEqual((await reader.api('GET', 'reports/usage?days=1')).body.rows, [['Van 1', '', 123.5, 0, 905, 1]]);
  assert.equal((await reader.api('GET', 'reports/usageApps')).status, 404);
  const csv = (await admin.api('GET', 'reports/usageApps/csv?language=en')).text;
  assert.match(csv, /"Tablet","Day","Package","Mobile data \(MB\)","Data over wifi \(MB\)","Screen time \(min\)"/);
  assert.match(csv, new RegExp(`"Van 1","${day(0)}","com.secret",123.454,0,905.4`));

  const { token } = s.tokens.create({ name: 'Planner', days: null, permissions: ['control'], devices: 'all' }, 'admin');
  assert.equal((await fetch(`${s.base}/api/${url(v.id)}`, { headers: { authorization: `Bearer ${token}` } })).status, 403, 'not for an API token without the permission');
});

test('usage: kept for a number of days, deleted by administrators and with the tablet', async (t) => {
  const s = await start(t);
  const v = await s.tablet(on);
  const admin = s.as('admin');
  await s.auth.create({ username: 'helper', password: 'secret123', permissions: Object.keys(PERMISSIONS), devices: 'all' });
  const days = () => s.usage.perDay(v.id, day(100), day(0)).map((x) => x.day);
  await v.report([20, 5, 0].map((n) => ({ day: day(n), ...usage(1) })));
  assert.equal((await admin.api('PATCH', 'settings', { usage: { days: 0 } })).status, 400);
  assert.equal((await admin.api('PATCH', 'settings', { usage: { days: 10 } })).body.usage.days, 10);
  s.usage.tick();
  assert.deepEqual(days(), [day(5), day(0)]);

  s.settings.save({ backup: { plain: true } });
  const file = s.backups.path(await s.backups.create());
  assert.equal((await s.as('helper').api('DELETE', `devices/${v.id}/usage`)).status, 403);
  assert.equal((await admin.api('DELETE', `devices/${v.id}/usage`)).status, 200);
  assert.equal(s.store.log()[0].action, 'Deleted usage history');
  assert.deepEqual(days(), []);
  await s.backups.restore(file);
  assert.deepEqual(days(), [day(5), day(0)], 'part of a backup');
  s.devices.remove(v.id);
  for (const name of ['usage_data', 'usage_screen']) assert.equal(s.database.prepare(`SELECT count(*) AS n FROM ${name}`).get().n, 0);
});

test('usage: one alert per month for the warning and the limit', async (t) => {
  const s = await start(t);
  const v = await s.tablet({ dataLimitMb: 100, dataWarnPercent: 80, dataLimitDay: 15, dataLimitAction: 'block' });
  const month = (start, used, blocked = false) => v.report([], { start, used: used * MB, blocked });
  const log = () => s.store.log().filter((x) => /mobile data/.test(x.action)).map((x) => x.action).reverse();
  const active = () => Object.keys(s.store.data.alerts[v.id]).filter((k) => k.startsWith('data')).sort();
  const WARNING = '{percent}% of the monthly limit for mobile data is used', LIMIT = 'the monthly limit for mobile data was reached (month from {start})', BELOW = 'mobile data is below the limit again';
  await month('2026-05-15', 79);
  assert.deepEqual(active(), []);
  await month('2026-05-15', 80);
  await month('2026-05-15', 90);
  assert.deepEqual([active(), log()], [['dataWarning'], [WARNING]]);
  await month('2026-05-15', 100, true);
  s.alerts.checkAll();
  assert.deepEqual([active(), log()], [['dataLimit', 'dataWarning'], [WARNING, LIMIT]]);
  assert.deepEqual(s.usage.view(v.id, day(0), day(0)).limit, { mb: 100, action: 'block', start: '2026-05-15', bytes: 100 * MB, blocked: true, at: s.devices.get(v.id).dataUse.at });

  await month('2026-06-01', 0);
  assert.deepEqual(active(), ['dataLimit', 'dataWarning'], 'about another month, from before the setting changed');
  // Already over the limit again in the next month, although nobody saw it start.
  await month('2026-06-15', 150);
  s.alerts.checkAll();
  assert.deepEqual([active(), log().slice(2).sort()], [['dataLimit', 'dataWarning'], [BELOW, BELOW, LIMIT, WARNING].sort()]);
  await month('2026-07-15', 1);
  assert.deepEqual(active(), []);

  await month('2026-07-15', 100);
  s.devices.setConfig(v.id, { dataLimitMb: 0 });
  s.alerts.checkAll();
  assert.deepEqual([active(), s.usage.view(v.id, day(0), day(0)).limit], [[], null]);
  for (const l of LANGUAGES.filter((x) => x !== 'en')) for (const text of [WARNING, LIMIT, BELOW, 'The limit for mobile data does not work: {reason}']) assert.notEqual(translate(l, text), text);
});
