import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { LATE, decide, distance, keepAreas } from '../src/areas.js';
import { PERMISSIONS } from '../src/auth.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-areas-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const MIN = 60_000;
const OFFICE = { lat: 52.373056, lon: 4.892222 };
/** A position that many metres north of the office. */
const north = (m) => ({ lat: OFFICE.lat + m / 111_195, lon: OFFICE.lon });
const folder = () => fs.mkdtempSync(path.join(root, 'x'));

/** A server that stops by itself, also when the test fails: an open database cannot be deleted on Windows. */
async function start(t, dataDir = folder()) {
  const a = await createApp({ dataDir, adminPassword: 'secret123', mailDelay: 60_000 });
  const sockets = [];
  let stopped;
  const stop = () => (stopped ||= (async () => { sockets.forEach((ws) => ws.terminate()); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); })());
  t.after(stop);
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
      const ws = new WebSocket(`${base.replace('http', 'ws')}/api/ws`, { headers: { cookie, origin: base } });
      sockets.push(ws);
      const seen = [];
      ws.on('message', (m) => seen.push(m.toString()));
      await once(ws, 'open');
      return seen;
    };
    return { api, ui };
  };
  const { api } = as('admin');
  /** Offline, but `report` stores its points in the same way as a connected tablet. A point is [metres from the office, minutes ago, accuracy]. */
  const tablet = async (name, config = { locationEnabled: true }) => {
    const code = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id } = a.devices.enroll({ token: code.token });
    a.devices.setConfig(id, config);
    const report = (...points) => a.devices.emit('points', id, {
      now: Date.now(), points: points.map(([m, ago = 0, accuracy = 10, extra]) => ({ id: `p${Math.random().toString(36).slice(2)}`, at: Date.now() - ago * MIN, ...north(m), accuracy, ...extra })),
    });
    return { id, report };
  };
  const area = async (extra) => {
    const r = await api('POST', 'areas', { name: 'Office', ...OFFICE, radius: 200, groups: 'all', ...extra });
    assert.equal(r.status, 200, r.text);
    return r.body.id;
  };
  /** Lost mode shows on the tablet, also while it is offline. */
  const rule = async (id, phase, extra) => {
    const r = await api('POST', 'workflows', { name: `${phase} ${id}`, groups: 'all', trigger: { type: 'area', area: id, phase }, actions: [{ type: 'lost', message: phase }], ...extra });
    assert.equal(r.status, 200, r.text);
    return r.body.id;
  };
  const ran = (id) => a.workflows.get(id).state.last?.at || 0;
  const due = (id, dev) => a.workflows.get(id).state.tablets[dev]?.due;
  const inside = (d, id) => a.areas.inside(a.areas.get(id), d.id);
  /** Lets the workflows handle what just happened. */
  const settle = () => new Promise((r) => setTimeout(r, 20));
  return { ...a, as, api, tablet, area, rule, ran, due, inside, settle, stop };
}

test('areas: distance, and only a clear position counts', () => {
  assert.ok(Math.abs(distance(OFFICE, north(500)) - 500) < 1);
  assert.ok(Math.abs(distance({ lat: 0, lon: 179.999 }, { lat: 0, lon: -179.999 }) - 222) < 2, 'across the date line');
  assert.ok(Math.abs(distance({ lat: 52, lon: 4 }, { lat: 52, lon: 5 }) - 68_460) < 100);
  const at = (m, accuracy) => decide({ ...OFFICE, radius: 200 }, { ...north(m), accuracy });
  assert.deepEqual([at(0, 10), at(180, 10), at(195, 10), at(215, 10), at(230, 10), at(240, 10)], [true, true, null, null, null, false]);
  assert.deepEqual([at(0, 500), at(600, 500), at(5000, 500)], [null, null, false]);
});

test('areas: checks what is saved, for administrators only, and refuses to delete what is in use', async (t) => {
  const s = await start(t);
  const v = await s.tablet('Van');
  const g = (await s.api('POST', 'groups', { name: 'Vans', devices: [v.id] })).body.id;
  const good = { name: 'Office', ...OFFICE, radius: 200, groups: 'all' };
  for (const x of [{ name: ' ' }, { name: 'x'.repeat(61) }, { lat: 91 }, { lat: null }, { lat: '52' }, { lon: -181 }, { lon: undefined }, { radius: 99 }, { radius: 100_001 }, { radius: 150.5 }, { radius: '200' }, { groups: [] }, { groups: null }, { groups: undefined }, { groups: ['nope'] }]) {
    assert.equal((await s.api('POST', 'areas', { ...good, ...x })).status, 400, JSON.stringify(x));
  }
  const id = await s.area({ groups: [g, g], extra: 1 });
  assert.deepEqual(s.areas.list, [{ ...good, id, groups: [g] }]);
  assert.equal((await s.api('POST', 'areas', { ...good, name: 'office' })).status, 409);
  assert.equal((await s.api('PATCH', 'areas/nope', good)).status, 404);

  await s.auth.create({ username: 'helper', password: 'secret123', permissions: Object.keys(PERMISSIONS), devices: 'all' });
  const helper = s.as('helper').api;
  for (const [m, u] of [['GET', 'areas'], ['POST', 'areas'], ['PATCH', `areas/${id}`], ['DELETE', `areas/${id}`]]) assert.equal((await helper(m, u, m === 'GET' ? undefined : good)).status, 403, m);
  assert.equal((await helper('GET', 'overview')).body.areas, undefined);

  for (const trigger of [{ area: 'nope', phase: 'enter' }, { area: id, phase: 'x' }, { phase: 'enter' }]) assert.equal((await s.api('POST', 'workflows', { name: 'x', groups: 'all', trigger: { type: 'area', ...trigger }, actions: [{ type: 'reload' }] })).status, 400);
  const w = await s.rule(id, 'leave', { enabled: false });
  const refused = await s.api('DELETE', `areas/${id}`);
  assert.deepEqual([refused.status, refused.body.error], [409, `Still used by these workflows: leave ${id}. Change or delete them first.`]);
  assert.match((await s.api('DELETE', `groups/${g}`)).body.error, /Still used by these areas: Office/);
  await s.api('DELETE', `workflows/${w}`);
  assert.equal((await s.api('DELETE', `areas/${id}`)).status, 200);
  assert.equal((await s.api('DELETE', `groups/${g}`)).status, 200);
  assert.deepEqual(s.store.log().filter((x) => / area$/.test(x.action)).map((x) => [x.user, x.action, x.target]), [['admin', 'Deleted area', 'Office'], ['admin', 'Created area', 'Office']]);
});

test('areas: a crossing starts a workflow once, and lying near the edge does nothing', async (t) => {
  const s = await start(t);
  const v = await s.tablet('Van');
  const id = await s.area();
  const [enter, leave] = [await s.rule(id, 'enter'), await s.rule(id, 'leave', { minutes: 10 })];
  const now = Date.now();

  v.report([0, 20]);
  await s.settle();
  assert.deepEqual([s.inside(v, id), s.ran(enter)], [true, 0], 'the first position is not a crossing');
  v.report([190, 19], [210, 18], [230, 17], [5000, 16, 6000]);
  await s.settle();
  assert.deepEqual([s.inside(v, id), s.due(leave, v.id)], [true, undefined]);

  v.report([400, 15]);
  assert.equal(s.inside(v, id), false);
  assert.ok(s.due(leave, v.id) >= now + 10 * MIN, 'waits');
  v.report([230, 14], [215, 13], [195, 12]);
  assert.equal(s.inside(v, id), false);
  v.report([0, 17]);
  assert.equal(s.inside(v, id), false, 'older than the last one');

  v.report([0, 11]);
  await until(() => s.ran(enter), 'the workflow');
  assert.equal(s.due(leave, v.id), undefined, 'back before the waiting time was over');
  assert.equal(s.devices.get(v.id).lost.message, 'enter');
  assert.equal(s.workflows.get(enter).state.last.names[0], 'Van');

  v.report([400, 10], [0, 9]);
  await s.settle();
  const { ranAt, due } = s.workflows.get(enter).state.tablets[v.id];
  assert.equal(due, ranAt + 60 * MIN, 'the rest period');
  v.report([400, 5]);
  s.workflows.tick(Date.now() + 11 * MIN);
  await until(() => s.ran(leave), 'after waiting');
});

test('areas: late positions only correct the state', async (t) => {
  const s = await start(t);
  const v = await s.tablet('Van');
  const id = await s.area();
  const [enter, leave] = [await s.rule(id, 'enter'), await s.rule(id, 'leave')];
  const old = LATE / MIN + 5;
  v.report([0, 300]);
  v.report([400, old + 50], [0, old + 40], [400, old], [410, 1]);
  await s.settle();
  assert.deepEqual([s.inside(v, id), s.ran(enter), s.ran(leave)], [false, 0, 0], 'left long ago');
  // Passed through quickly: only the situation of now counts.
  v.report([0, 0.02], [400, 0.01]);
  await until(() => s.ran(leave), 'the last crossing');
  assert.deepEqual([s.inside(v, id), s.ran(enter)], [false, 0]);
});

test('areas: a new, moved or other area and a tablet that starts reporting cause nothing', async (t) => {
  const s = await start(t);
  const v = await s.tablet('Van');
  const g = (await s.api('POST', 'groups', { name: 'Vans', devices: [v.id] })).body.id;
  const silent = await s.tablet('Silent', {});
  v.report([0, 5]);
  silent.report([0, 5, 10, { asked: true }]);
  const id = await s.area({ groups: [g] });
  assert.deepEqual((await s.api('GET', 'areas')).body, { [id]: { [v.id]: true } }, 'from the last known position');
  const rules = [await s.rule(id, 'enter'), await s.rule(id, 'leave', { minutes: 1 })];
  const quiet = async (what) => { await s.settle(); assert.deepEqual(rules.map(s.ran), [0, 0], what); };

  v.report([400, 4]);
  assert.ok(s.due(rules[1], v.id));
  await s.api('PATCH', `areas/${id}`, { ...north(1000) });
  assert.deepEqual([s.inside(v, id), s.due(rules[1], v.id)], [false, undefined], 'what waited was about the old place');
  await s.api('PATCH', `areas/${id}`, { ...north(400) });
  assert.equal(s.inside(v, id), true);
  await s.api('PATCH', `areas/${id}`, { name: 'Shop', radius: 150 });
  assert.equal(s.inside(v, id), true);
  await quiet('moved');

  await s.api('PUT', `devices/${v.id}/groups`, { groups: [] });
  assert.deepEqual([s.inside(v, id), s.areas.of(v.id)], [null, []]);
  v.report([5000, 3]);
  await s.api('PUT', `devices/${v.id}/groups`, { groups: [g] });
  assert.equal(s.inside(v, id), null);
  v.report([5000, 2]);
  assert.equal(s.inside(v, id), false);
  await quiet('groups');

  s.devices.setConfig(v.id, { locationEnabled: false });
  assert.equal(s.inside(v, id), null);
  v.report([400, 1, 10, { asked: true }]);
  assert.equal(s.inside(v, id), null, 'one answer to "Locate now" is not reporting');
  s.devices.setConfig(v.id, { locationEnabled: true });
  v.report([400, 0]);
  assert.equal(s.inside(v, id), true);
  await quiet('reporting');

  await s.api('PATCH', `areas/${id}`, { groups: 'all' });
  assert.deepEqual(s.areas.tablets()[id], { [v.id]: true, [silent.id]: null });
  s.devices.setLost(silent.id, { message: 'x' }, 'admin');
  silent.report([400]);
  assert.equal(s.inside(silent, id), true, 'a lost tablet always reports');
  s.devices.setLost(silent.id, null);
  assert.equal(s.areas.state[silent.id], undefined);

  assert.equal((await s.api('DELETE', `devices/${v.id}/location`)).status, 200);
  assert.equal(s.inside(v, id), null, 'part of the location history');
  v.report([5000]);
  s.devices.remove(v.id);
  assert.deepEqual(s.areas.state, {});
  await quiet('removed');
});

test('areas: a restart and a restored backup do not repeat anything', async (t) => {
  const dir = folder();
  let s = await start(t, dir);
  const v = await s.tablet('Van');
  const id = await s.area();
  const moved = await s.area({ name: 'Shop' });
  const enter = await s.rule(id, 'enter');
  v.report([400, 9], [0, 8]);
  await until(() => s.ran(enter), 'the workflow');
  const at = s.ran(enter);
  await s.stop();

  s = await start(t, dir);
  assert.equal(s.areas.inside(s.areas.get(id), v.id), true);
  const report = (m, ago) => s.devices.emit('points', v.id, { now: Date.now(), points: [{ id: `r${m}${ago}`, at: Date.now() - ago * MIN, ...north(m), accuracy: 10 }] });
  report(1, 7);
  await s.settle();
  assert.equal(s.ran(enter), at);

  report(400, 6);
  s.settings.save({ backup: { plain: true } });
  assert.equal((await s.api('POST', 'backups')).status, 200); // here it is outside
  await s.api('PATCH', `areas/${moved}`, { radius: 300 });
  report(0, 5);
  await s.settle();
  assert.equal((await s.api('POST', `backups/${s.backups.list()[0].name}/restore`, {})).status, 200);
  assert.equal(s.areas.get(moved).radius, 200);
  assert.deepEqual([id, moved].map((x) => s.areas.inside(s.areas.get(x), v.id)), [true, null], 'the situation of now, not of the backup');
  assert.equal(s.workflows.get(enter).enabled, true);
  report(2, 4);
  s.workflows.tick(Date.now() + 120 * MIN);
  await s.settle();
  assert.equal(s.areas.inside(s.areas.get(moved), v.id), true);

  // On another server, and with a backup from before there were areas.
  const db = { areas: [{ id: 'a', ...OFFICE, radius: 200 }], areaState: { x: { at: 1, inside: { a: true } } } };
  keepAreas(db, { areas: [], areaState: {} });
  assert.deepEqual(db.areaState, {});
  const old = {};
  keepAreas(old, { areas: db.areas, areaState: { x: { at: 1, inside: { a: true } } } });
  assert.deepEqual(old.areaState, { x: { at: 1, inside: {} } });
});

test('areas: only users with the permission see where a tablet is', async (t) => {
  const s = await start(t);
  const [v, other] = [await s.tablet('Van'), await s.tablet('Bus')];
  const rest = Object.keys(PERMISSIONS).filter((p) => p !== 'location');
  await s.auth.create({ username: 'everything', password: 'secret123', permissions: rest, devices: 'all' });
  await s.auth.create({ username: 'finder', password: 'secret123', permissions: ['location'], devices: [v.id] });
  const [everything, finder] = ['everything', 'finder'].map(s.as);
  const screens = [await everything.ui(), await finder.ui()];
  const id = await s.area({ name: 'Secret place' });
  const enter = await s.rule(id, 'enter', { name: 'In the secret place', actions: [{ type: 'message', text: 'Hello' }, { type: 'volume', value: 10 }, { type: 'lost' }] });
  for (const d of [v, other]) d.report([400, 2], [0, 1]);
  await until(() => s.ran(enter) && s.workflows.get(enter).state.last.state !== 'busy', 'the workflow');
  s.devices.rename(v.id, 'Van 1');
  await until(() => screens.every((x) => x.some((m) => m.includes('Van 1'))), 'messages');

  const leaks = (x) => /secret place|areaState|"inside"/i.test(typeof x === 'string' ? x : JSON.stringify(x));
  assert.ok(leaks('In the Secret place'));
  assert.ok(!screens.some((x) => x.some(leaks)), 'not in what is sent to the pages');
  assert.ok(!leaks(s.devices.view(v.id)), 'this also goes to Home Assistant');
  const seen = (await everything.api('GET', 'overview'));
  assert.ok(!leaks(seen.text), 'nor through the name of the workflow');
  assert.equal(seen.body.devices[0].messages[0].by, 'Tablora');
  assert.ok(s.store.log().some((x) => x.user === 'Tablora (In the secret place)'), 'the log is for administrators');

  const url = (d) => `devices/${d.id}/location?from=0&to=0`;
  assert.deepEqual((await finder.api('GET', url(v))).body.areas, [{ id, name: 'Secret place', ...OFFICE, radius: 200, inside: true }]);
  assert.equal((await finder.api('GET', url(other))).status, 404);
  assert.equal((await everything.api('GET', url(v))).status, 403);
});
