import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { PERMISSIONS } from '../src/auth.js';
import { SHOWN } from '../src/locations.js';
import { csp } from '../src/webui.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-locations-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const DAY = 24 * 3600_000;
const LAT = 52.373056, LON = 4.892222;

/** A server that stops by itself, also when the test fails: an open database cannot be deleted on Windows. */
async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  const sockets = [];
  const connect = (url, headers) => { const ws = new WebSocket(url, { headers }); sockets.push(ws); return ws; };
  t.after(async () => { sockets.forEach((ws) => ws.terminate()); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const as = (username) => {
    const cookie = `mdm_sid=${a.auth.session(a.auth.users.find((u) => u.username === username)).sid}`;
    const api = async (method, url, body) => {
      const r = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      const text = await r.text();
      return { status: r.status, text, body: JSON.parse(text) };
    };
    const ui = async () => {
      const ws = connect(`${base.replace('http', 'ws')}/api/ws`, { cookie, origin: base });
      const seen = [];
      ws.on('message', (m) => seen.push(m.toString()));
      await once(ws, 'open');
      return { ws, seen };
    };
    return { api, ui };
  };
  const tablet = async (config) => {
    const code = await a.enrollments.create({ name: 'Van', server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
    if (config) a.devices.setConfig(id, config);
    const ws = connect(`${base.replace('http', 'ws')}/device/ws`, { authorization: `Bearer ${id}:${deviceToken}` });
    const seen = [];
    const on = {};
    ws.on('message', async (raw) => {
      const m = JSON.parse(raw);
      seen.push(m);
      if (!m.id) return;
      let reply = { ok: true };
      try { await on[m.cmd]?.(m.args); } catch (e) { reply = { ok: false, error: e.message }; }
      ws.send(JSON.stringify({ type: 'result', id: m.id, ...reply }));
    });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 1, features: ['lost', 'location'] } }));
    const acks = () => seen.filter((m) => m.cmd === 'location.ack');
    /** Sends points like the app, and waits for the confirmation. */
    const report = async (points, extra) => {
      const n = acks().length;
      ws.send(JSON.stringify({ type: 'location', now: Date.now(), points, ...extra }));
      await until(() => acks().length > n, 'confirmation');
      return acks().at(-1).args.ids;
    };
    return { id, ws, on, report };
  };
  return { ...a, base, as, tablet };
}

let ids = 0;
const point = (extra) => ({ id: `p${++ids}`, at: Date.now() - 1000, lat: LAT, lon: LON, accuracy: 12.5, ...extra });
const all = (s, id) => s.locations.list(id, 0, Date.now() + DAY);

test('locations: stored once, confirmed always, and strange points are refused', async (t) => {
  const s = await start(t);
  const v = await s.tablet({ locationEnabled: true });
  const events = [];
  s.devices.on('location', (id, p) => events.push([id, p]));
  const now = Date.now();
  const second = point({ at: now - 60_000 }), first = point({ at: now - 120_000 });
  assert.deepEqual(await v.report([second, first]), [second.id, first.id]);
  assert.deepEqual(await v.report([second, first, point({ at: now - 30_000 })]), [second.id, first.id, `p${ids}`], 'sent again after a lost confirmation');
  assert.deepEqual(all(s, v.id).map((p) => p.at), [now - 30_000, now - 60_000, now - 120_000]);
  assert.deepEqual(events.map(([id, p]) => [id, p.at]), [now - 120_000, now - 60_000, now - 30_000].map((at) => [v.id, at]), 'one event for every new point, oldest first');
  assert.deepEqual(events[0][1], { at: first.at, lat: LAT, lon: LON, accuracy: 12.5 });

  const bad = [{ lat: 90.1 }, { lat: '52' }, { lat: null }, { lon: -181 }, { accuracy: -1 }, { accuracy: 1e9 }, { accuracy: undefined }, { at: 'x' }, { at: now - 31 * DAY }, { at: 0 }].map(point);
  assert.deepEqual(await v.report(bad), bad.map((p) => p.id), 'confirmed, or the tablet repeats them forever');
  assert.deepEqual(await v.report([null, 5, {}, point({ id: 7 }), point({ id: 'x'.repeat(41) }), point({ id: '<b>' })]), []);
  v.ws.send(JSON.stringify({ type: 'location', points: 'x' }));
  assert.equal(all(s, v.id).length + events.length, 6);
  assert.equal((await v.report(Array.from({ length: 1001 }, () => point({ lat: 99 })))).length, 1000);
});

test('locations: a wrong clock on the tablet is corrected, and nothing is in the future', async (t) => {
  const s = await start(t);
  const v = await s.tablet({ locationEnabled: true });
  const now = Date.now();
  const wrong = now - 400 * DAY;
  await v.report([point({ at: wrong - 3600_000 })], { now: wrong });
  await v.report([point({ at: now + DAY })]);
  const [future, hour] = all(s, v.id).map((p) => p.at);
  assert.ok(Math.abs(hour - (now - 3600_000)) < 5000);
  assert.ok(future >= now && future <= Date.now());
});

test('locations: nothing is kept while reporting is off, except in lost mode and after asking', async (t) => {
  const s = await start(t);
  const v = await s.tablet();
  const admin = s.as('admin');
  const get = async () => (await admin.api('GET', `devices/${v.id}/location?from=0&to=${Date.now() + DAY}`)).body;
  assert.equal((await v.report([point()])).length, 1);
  assert.deepEqual(await get(), { reporting: false, latest: null, points: [], more: false, areas: [] });

  await admin.api('PUT', `devices/${v.id}/lost`, { message: 'x' });
  await v.report([point()]);
  assert.deepEqual([(await get()).reporting, (await get()).points.length], [true, 1]);
  await admin.api('DELETE', `devices/${v.id}/lost`);
  await v.report([point()]);
  assert.equal((await get()).points.length, 1);

  v.on.locate = () => v.report([point({ asked: true })]);
  const r = await admin.api('POST', `devices/${v.id}/actions/locate?queue=1`);
  assert.deepEqual([r.status, r.body], [200, { data: null }]);
  assert.equal((await get()).points.length, 2);
  v.on.locate = () => { throw new Error('No position found'); };
  assert.deepEqual([(await admin.api('POST', `devices/${v.id}/actions/locate`)).body.error], ['No position found']);
  v.ws.terminate();
  await until(() => !s.devices.conns.has(v.id), 'offline');
  assert.equal((await admin.api('POST', `devices/${v.id}/actions/locate?queue=1`)).status, 409, 'an old question is not worth keeping');
});

test('locations: only for users with the permission, on the tablets that they may see', async (t) => {
  const s = await start(t);
  const v = await s.tablet({ locationEnabled: true });
  const other = await s.tablet({ locationEnabled: true });
  const group = s.store.data.groups[s.store.data.groups.push({ id: 'g', name: 'Vans' }) - 1];
  s.devices.get(v.id).groups = [group.id];
  const rest = Object.keys(PERMISSIONS).filter((p) => p !== 'location');
  const role = s.auth.saveRole(null, { name: 'Finder', permissions: ['location'] });
  await s.auth.create({ username: 'everything', password: 'secret123', permissions: rest, devices: 'all' });
  await s.auth.create({ username: 'finder', password: 'secret123', role: role.id, groups: [group.id] });
  const [admin, everything, finder] = ['admin', 'everything', 'finder'].map(s.as);
  const screens = [await admin.ui(), await everything.ui(), await finder.ui()];
  const url = (id) => `devices/${id}/location?from=0&to=${Date.now() + DAY}`;

  v.on.locate = () => v.report([point({ asked: true })]);
  const leaks = (text) => /52\.37|4\.89/.test(text);
  const asked = await everything.api('POST', `devices/${v.id}/actions/locate`);
  assert.deepEqual([asked.status, leaks(asked.text)], [200, false], 'may ask, but does not get to see it');
  await other.report([point()]);
  // Causes messages about the tablets as well.
  s.devices.rename(v.id, 'Van 1');
  s.devices.rename(other.id, 'Van 2');
  await until(() => screens.every((x) => x.seen.some((m) => m.includes('Van 1'))), 'messages');
  const located = (x) => x.seen.map((m) => JSON.parse(m)).filter((m) => m.type === 'located').map((m) => m.tablet);
  assert.deepEqual(screens.map(located), [[v.id, other.id], [], [v.id]]);
  assert.ok(!screens.some((x) => x.seen.some(leaks)), 'not even with the permission: the page fetches it');

  assert.equal((await admin.api('GET', url(v.id))).body.latest.lat, LAT);
  assert.equal((await finder.api('GET', url(v.id))).body.points.length, 1);
  assert.equal((await finder.api('GET', url(other.id))).status, 404);
  assert.equal((await everything.api('GET', url(v.id))).status, 403);
  for (const x of ['overview', `devices/${v.id}/history`]) assert.ok(!leaks((await everything.api('GET', x)).text), x);
  assert.ok(!leaks(JSON.stringify(s.devices.view(v.id))), 'this also goes to Home Assistant');
  assert.equal((await finder.api('POST', `devices/${v.id}/actions/locate`)).status, 403, 'asking needs the permission to control');

  s.auth.saveRole(role.id, { permissions: ['control'] });
  assert.equal((await finder.api('GET', url(v.id))).status, 403, 'right away');
});

test('locations: period, limit, deleting and keeping for a number of days', async (t) => {
  const s = await start(t);
  const v = await s.tablet({ locationEnabled: true });
  const admin = s.as('admin');
  await s.auth.create({ username: 'helper', password: 'secret123', permissions: Object.keys(PERMISSIONS), devices: 'all' });
  const now = Date.now();
  await v.report([1, 5, 20].map((d) => point({ at: now - d * DAY })));
  const get = async (from, to) => (await admin.api('GET', `devices/${v.id}/location?from=${from}&to=${to}`)).body;
  const r = await get(now - 6 * DAY, now - 2 * DAY);
  assert.deepEqual([r.points.map((p) => p.at), r.latest.at, r.more], [[now - 5 * DAY], now - DAY, false]);
  for (const q of ['', '?from=0', '?from=x&to=1']) assert.equal((await admin.api('GET', `devices/${v.id}/location${q}`)).status, 400);

  assert.equal((await admin.api('PATCH', 'settings', { location: { days: 0 } })).status, 400);
  assert.equal((await admin.api('PATCH', 'settings', { location: { days: 10 } })).body.location.days, 10);
  s.locations.tick();
  assert.deepEqual(all(s, v.id).map((p) => p.at), [now - DAY, now - 5 * DAY]);
  s.locations.tick(now + 7 * DAY);
  assert.deepEqual(all(s, v.id).map((p) => p.at), [now - DAY]);

  for (let i = 0; i < 2; i++) await v.report(Array.from({ length: 1000 }, (_, n) => point({ at: now - 10_000 - n })));
  const many = await get(0, now);
  assert.deepEqual([many.points.length, many.more, many.points[0].at], [SHOWN, true, now - 10_000]);

  assert.equal((await s.as('helper').api('DELETE', `devices/${v.id}/location`)).status, 403);
  assert.equal((await admin.api('DELETE', `devices/${v.id}/location`)).status, 200);
  assert.equal((await get(0, now)).latest, null);
  const { user, action, target } = s.store.log()[0];
  assert.deepEqual([user, action, target], ['admin', 'Deleted location history', 'Van']);

  await v.report([point()]);
  s.devices.remove(v.id);
  assert.equal(s.database.prepare('SELECT count(*) AS n FROM locations').get().n, 0);
});

test('locations: part of a backup', async (t) => {
  const s = await start(t);
  const v = await s.tablet({ locationEnabled: true });
  await v.report([point()]);
  s.settings.save({ backup: { plain: true } });
  const file = s.backups.path(await s.backups.create());
  s.locations.clear(v.id);
  await s.backups.restore(file);
  assert.deepEqual(all(s, v.id).map((p) => [p.lat, p.lon, p.accuracy]), [[LAT, LON, 12.5]]);
});

test('locations: only a page with the map may load tiles from outside', async (t) => {
  const s = await start(t);
  const admin = s.as('admin');
  const outside = async () => (await fetch(s.base)).headers.get('content-security-policy').includes('openstreetmap');
  assert.equal((await admin.api('GET', 'overview')).body.map, false);
  assert.equal(await outside(), false);
  const { ws } = await admin.ui();
  assert.equal((await admin.api('PATCH', 'settings', { location: { days: 20 } })).status, 200);
  assert.equal(ws.readyState, WebSocket.OPEN);
  const closed = once(ws, 'close');
  assert.equal((await admin.api('PATCH', 'settings', { location: { map: true } })).body.location.days, 20);
  await closed; // open pages get the new setting
  assert.equal((await admin.api('GET', 'overview')).body.map, true);
  assert.equal(await outside(), true);
  assert.match(csp('x', true), /img-src 'self' blob: data: https:\/\/tile\.openstreetmap\.org; connect-src 'self' ws: wss:;/);
  assert.doesNotMatch(csp('x'), /https:/);
});
