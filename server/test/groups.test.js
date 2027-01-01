import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { PERMISSIONS } from '../src/auth.js';
import { Store } from '../src/store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-groups-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };

async function start() {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const login = async (username, password) => {
    const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-MDM': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    const api = async (method, url, body) => {
      const x = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: x.status, body: await x.json().catch(() => null) };
    };
    const ui = async () => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/api/ws`, { headers: { cookie, origin: base } });
      const seen = [];
      ws.on('message', (m, binary) => seen.push(binary ? 'frame' : JSON.parse(m)));
      await once(ws, 'open');
      return { ws, seen, send: (m) => ws.send(JSON.stringify(m)) };
    };
    return { api, ui };
  };
  const enroll = async (extra) => {
    const code = await a.enrollments.create({ server: 'http://10.0.0.2:8080', ...extra }, 'test');
    return a.devices.enroll({ token: code.token });
  };
  const stop = async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  return { ...a, base, login, enroll, stop };
}

test('groups: access follows the tablets in a group right away', async () => {
  const s = await start();
  const admin = await s.login('admin', 'secret123');
  const t = await s.enroll({ name: 'Kitchen' });
  const { deviceId: hall } = await s.enroll({ name: 'Hall' });
  const id = t.deviceId;
  const group = async (name, devices) => (await admin.api('POST', 'groups', { name, devices })).body.id;
  const down = await group('Downstairs', [id]);
  const secret = await group('Secret', [id]);
  const user = { password: 'tablet-pass-1', permissions: Object.keys(PERMISSIONS).filter((p) => p !== 'manage'), devices: [], groups: [down] };
  assert.equal((await admin.api('POST', 'users', { username: 'child', ...user })).status, 200);
  assert.equal((await admin.api('POST', 'users', { username: 'other', ...user, groups: ['nope'] })).status, 400);
  const child = await s.login('child', 'tablet-pass-1');
  const seen = async () => (await child.api('GET', 'overview')).body;

  let o = await seen();
  assert.deepEqual(o.devices.map((d) => d.name), ['Kitchen']);
  assert.deepEqual([o.groups.map((g) => g.name), o.devices[0].groups], [['Downstairs'], [down]], 'other groups stay unknown');
  assert.ok(!JSON.stringify(o).includes(secret) && !JSON.stringify(o).includes('Secret'));
  assert.equal((await child.api('GET', `devices/${hall}/history`)).status, 404);
  for (const [m, u, b] of [['PUT', `devices/${id}/groups`, { groups: [] }], ['POST', 'groups', { name: 'x' }], ['PATCH', `groups/${down}`, { devices: [hall] }], ['DELETE', `groups/${down}`]]) assert.equal((await child.api(m, u, b)).status, 403, `${m} ${u}`);
  // The normal change of a tablet does not touch its groups.
  await child.api('PATCH', `devices/${id}`, { name: 'Kitchen', groups: [] });
  assert.equal(s.devices.get(id).groups.length, 2);

  // Somebody is watching the screen when the tablet leaves the group.
  const got = [];
  const tablet = new WebSocket(`${s.base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${t.deviceToken}` } });
  tablet.on('message', (raw) => { const m = JSON.parse(raw); got.push(m.cmd); if (m.id) tablet.send(JSON.stringify({ type: 'result', id: m.id, ok: true })); });
  await once(tablet, 'open');
  const boss = await admin.ui();
  const ui = await child.ui();
  ui.send({ type: 'watch', device: id });
  await until(() => got.includes('screen.start'), 'watching');
  tablet.send(Buffer.from('jpeg'));
  await until(() => ui.seen.includes('frame'), 'a frame');

  // Joining another group takes nothing away.
  assert.equal((await admin.api('PUT', `devices/${hall}/groups`, { groups: [down] })).status, 200);
  await until(() => ui.seen.some((m) => m.device?.id === hall), 'the new tablet appears');
  assert.equal(ui.ws.readyState, WebSocket.OPEN);
  const closed = once(ui.ws, 'close');
  assert.equal((await admin.api('PUT', `devices/${id}/groups`, { groups: [secret] })).status, 200);
  assert.equal((await closed)[0], 4003);
  await until(() => got.includes('screen.stop'), 'watching stops');
  assert.equal(boss.ws.readyState, WebSocket.OPEN, 'others stay connected');
  o = await seen();
  assert.deepEqual(o.devices.map((d) => d.name), ['Hall']);
  assert.equal((await child.api('POST', `devices/${id}/actions/reload`)).status, 404);
  const again = await child.ui();
  again.send({ type: 'watch', device: id });
  await until(() => again.seen.some((m) => m.type === 'error'), 'refused');

  // A separate tablet and a group add up.
  const { id: uid } = s.auth.users.find((u) => u.username === 'child');
  await admin.api('PATCH', `users/${uid}`, { devices: [id] });
  assert.equal((await seen()).devices.length, 2);
  assert.equal((await admin.api('DELETE', `groups/${down}`)).status, 200);
  o = await seen();
  assert.deepEqual([o.devices.map((d) => d.name), o.groups, s.auth.get(uid).groups, s.devices.get(hall).groups], [['Kitchen'], [], [], []]);
  for (const a of ['Created group', 'Changed groups of tablet', 'Deleted group']) assert.ok(s.store.log().some((x) => x.action === a && x.user === 'admin'), a);
  tablet.terminate();
  boss.ws.terminate();
  again.ws.terminate();
  await s.stop();
});

test('groups: names, tablets, enrollment codes and older data', async () => {
  const s = await start();
  const { api } = await s.login('admin', 'secret123');
  const { deviceId: a } = await s.enroll({ name: 'A' });
  const g = (await api('POST', 'groups', { name: ' Floor 1 ' })).body;
  assert.equal(g.name, 'Floor 1');
  for (const [body, status] of [[{ name: 'floor 1' }, 409], [{ name: ' ' }, 400], [{}, 400], [{ name: 'x'.repeat(61) }, 400], [{ name: 'y', devices: ['nope'] }, 400], [{ name: 'y', devices: 'all' }, 400]]) assert.equal((await api('POST', 'groups', body)).status, status, JSON.stringify(body));
  assert.equal(s.store.data.groups.length, 1, 'nothing left of the refused ones');
  assert.equal((await api('PATCH', `groups/${g.id}`, { name: 'FLOOR 1', devices: [a] })).status, 200);
  assert.deepEqual(s.devices.get(a).groups, [g.id]);
  await api('PATCH', `groups/${g.id}`, { name: 'Ground floor' });
  assert.deepEqual(s.devices.get(a).groups, [g.id], 'renaming keeps the tablets');
  for (const groups of [['nope'], 'x', undefined]) assert.equal((await api('PUT', `devices/${a}/groups`, { groups })).status, 400);
  assert.equal((await api('PATCH', 'groups/nope', { name: 'z' })).status, 404);

  assert.equal((await api('POST', 'enrollments', { name: 'B', server: 'http://10.0.0.2:8080', groups: ['nope'] })).status, 400);
  const code = (await api('POST', 'enrollments', { name: 'B', server: 'http://10.0.0.2:8080', groups: [g.id], maxUses: 2 })).body;
  assert.deepEqual(s.devices.get(s.devices.enroll({ token: code.token }).deviceId).groups, [g.id]);
  await api('DELETE', `groups/${g.id}`);
  assert.deepEqual(s.devices.get(s.devices.enroll({ token: code.token }).deviceId).groups, [], 'the group is gone from the open code');
  await s.stop();

  const dir = fs.mkdtempSync(path.join(root, 'old'));
  const user = { id: 'u', username: 'u', admin: false, permissions: ['control'], devices: [] };
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ version: 6, users: [user], devices: { d: { id: 'd', name: 'D', profileIds: ['default'], overrides: {} } } }));
  const old = new Store(dir);
  assert.deepEqual([old.data.groups, old.data.devices.d.groups], [[], []]);
  old.close();
  const auth = new (await import('../src/auth.js')).Auth(old);
  assert.equal(auth.can(old.data.users[0], 'd'), false);
});

test('groups and roles: the group decides which tablets, the role decides what is allowed', async () => {
  const s = await start();
  const admin = await s.login('admin', 'secret123');
  const { deviceId: id } = await s.enroll({ name: 'Kitchen' });
  const { deviceId: hall } = await s.enroll({ name: 'Hall' });
  const { body: g } = await admin.api('POST', 'groups', { name: 'Downstairs', devices: [id] });
  assert.equal((await admin.api('POST', 'roles', { name: 'Helper', permissions: ['control'] })).status, 200);
  const role = s.store.data.roles[0].id;
  assert.equal((await admin.api('POST', 'users', { username: 'child', password: 'tablet-pass-1', role, devices: [], groups: [g.id] })).status, 200);
  const child = await s.login('child', 'tablet-pass-1');
  const reload = async (d) => (await child.api('POST', `devices/${d}/actions/reload`)).status;
  assert.deepEqual([await reload(id), await reload(hall)], [409, 404], 'offline, but allowed; the other tablet does not exist for this user');
  assert.equal((await child.api('PATCH', `devices/${id}`, { config: { zoom: 90 } })).status, 403);

  assert.equal((await admin.api('PATCH', `roles/${role}`, { permissions: ['config'] })).status, 200);
  assert.equal(await reload(id), 403);
  assert.equal((await child.api('PATCH', `devices/${id}`, { config: { zoom: 90 } })).status, 200);
  assert.equal((await child.api('PATCH', `devices/${hall}`, { config: { zoom: 90 } })).status, 404);

  assert.equal((await admin.api('PATCH', `groups/${g.id}`, { devices: [hall] })).status, 200);
  assert.equal((await child.api('PATCH', `devices/${id}`, { config: { zoom: 80 } })).status, 404);
  assert.equal((await child.api('PATCH', `devices/${hall}`, { config: { zoom: 80 } })).status, 200);
  const { body: o } = await child.api('GET', 'overview');
  assert.deepEqual([o.devices.map((d) => d.name), o.me.permissions, o.groups.length, o.roles], [['Hall'], ['config'], 1, undefined]);
  await s.stop();
});

test('about: everybody sees the version, only administrators see more', async () => {
  const s = await start();
  const admin = await s.login('admin', 'secret123');
  await admin.api('POST', 'users', { username: 'child', password: 'tablet-pass-1', permissions: [], devices: [] });
  const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
  assert.deepEqual((await (await s.login('child', 'tablet-pass-1')).api('GET', 'about')).body, { version });
  const { body } = await admin.api('GET', 'about');
  assert.deepEqual([body.version, body.node, typeof body.startedAt], [version, process.versions.node, 'number']);
  assert.equal((await fetch(`${s.base}/api/about`)).status, 401);
  await s.stop();
});

test('profiles: through a group, except some tablets', async () => {
  const s = await start();
  const { api } = await s.login('admin', 'secret123');
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(async (name) => (await s.enroll({ name })).deviceId));
  const active = (id) => s.devices.view(id).activeProfileIds;
  const zoom = (id) => s.devices.view(id).config.zoom;
  const g = (await api('POST', 'groups', { name: 'Down', devices: [a, b] })).body.id;
  const h = (await api('POST', 'groups', { name: 'Hall', devices: [b, c] })).body.id;
  for (const x of [{ groups: ['nope'] }, { groups: 'all' }, { except: ['nope'] }, { except: ['__proto__'] }, { tablets: ['nope'] }, { tablets: 'all' }]) assert.equal((await api('POST', 'profiles', { name: 'X', ...x })).status, 400, JSON.stringify(x));
  assert.equal(s.store.data.profiles.length, 1);

  // Above the default profile, below the own profiles of a tablet.
  await api('PATCH', 'profiles/default', { config: { zoom: 90 } });
  const p = (await api('POST', 'profiles', { name: 'Down', config: { zoom: 120 }, groups: [g], except: [b] })).body.id;
  assert.deepEqual([a, b, c].map(active), [[p, 'default'], ['default'], ['default']]);
  assert.deepEqual([a, b, c].map(zoom), [120, 90, 90]);
  assert.deepEqual(s.devices.get(a).profileIds, ['default'], 'not a profile of its own');
  await api('PATCH', `profiles/${p}`, { groups: [g, h] });
  assert.deepEqual([a, b, c].map(zoom), [120, 90, 120], 'an exception counts for every group');
  const own = (await api('POST', 'profiles', { name: 'Own', config: { zoom: 150 }, tablets: [a] })).body.id;
  assert.deepEqual([active(a), zoom(a)], [[own, p, 'default'], 150]);

  // The order of the list decides between two profiles of groups.
  const q = (await api('POST', 'profiles', { name: 'Second', config: { zoom: 200 }, groups: [h] })).body.id;
  assert.deepEqual([active(c), zoom(c), zoom(b)], [[p, q, 'default'], 120, 200]);
  assert.equal((await api('PUT', 'profiles/order', { ids: [q, p] })).status, 409);
  assert.equal((await api('PUT', 'profiles/order', { ids: [q, p, own, 'default'] })).status, 200);
  assert.deepEqual([active(c), zoom(c)], [[q, p, 'default'], 200]);

  // Following the groups, also for a new tablet.
  await api('PUT', `devices/${c}/groups`, { groups: [] });
  assert.deepEqual([active(c), zoom(c)], [['default'], 90]);
  await api('PATCH', `groups/${g}`, { devices: [a, b, c] });
  assert.deepEqual(active(c), [p, 'default']);
  assert.deepEqual(active((await s.enroll({ name: 'New', groups: [h] })).deviceId), [q, p, 'default']);

  // Assigning to a tablet itself wins over the exception; taking it back leaves the exception.
  await api('PATCH', `profiles/${p}`, { tablets: [b] });
  assert.deepEqual(active(b), [p, q, 'default']);
  await api('PATCH', `profiles/${p}`, { tablets: [] });
  assert.deepEqual(active(b), [q, 'default']);
  await api('PATCH', 'profiles/default', { tablets: [] });
  assert.deepEqual(s.devices.get(b).profileIds, ['default'], 'a tablet always has a profile');

  assert.match((await api('DELETE', `groups/${g}`)).body.error, /Down/);
  assert.deepEqual((await api('DELETE', `profiles/${p}`)).body.params, { names: 'Down, Hall' });
  await api('DELETE', `devices/${b}`);
  assert.deepEqual(s.devices.profile(p).except, []);
  await api('POST', 'users', { username: 'child', password: 'tablet-pass-1', devices: 'all', permissions: ['config'] });
  const seen = (await (await s.login('child', 'tablet-pass-1')).api('GET', 'overview')).body.profiles.find((x) => x.id === p);
  assert.deepEqual([seen.groups, seen.except, seen.name], [undefined, undefined, 'Down']);
  assert.equal((await api('PATCH', 'me', { grid: { columns: ['name', 'metric:a-b'], sort: ['name', 'desc'] } })).body.grid.sort[1], 'desc');
  for (const grid of [{}, { columns: 'x', sort: null }, { columns: ['<'], sort: null }, { columns: [], sort: ['a', 'b'] }]) assert.equal((await api('PATCH', 'me', { grid })).status, 400);
  await s.stop();
});

test('profiles: a group cannot give a tablet profiles that contradict each other', async () => {
  const s = await start();
  const { api } = await s.login('admin', 'secret123');
  const { deviceId: id } = await s.enroll({ name: 'A' });
  const g = (await api('POST', 'groups', { name: 'G', devices: [] })).body.id;
  const add = (await api('POST', 'profiles', { name: 'Add', config: { requiredApps: ['com.example.app'] }, groups: [g] })).body.id;
  await api('POST', 'profiles', { name: 'Remove', config: { removedApps: ['com.example.app'] }, tablets: [id] });
  const before = JSON.stringify(s.store.data);
  assert.equal((await api('PATCH', `groups/${g}`, { name: 'Other', devices: [id] })).status, 400);
  assert.equal((await api('PUT', `devices/${id}/groups`, { groups: [g] })).status, 400);
  assert.equal(JSON.stringify(s.store.data), before, 'nothing changed');
  assert.equal((await api('PATCH', `profiles/${add}`, { except: [id] })).status, 200);
  assert.equal((await api('PATCH', `groups/${g}`, { devices: [id] })).status, 200);
  assert.equal((await api('PATCH', `profiles/${add}`, { except: [] })).status, 400);
  assert.deepEqual(s.devices.profile(add).except, [id]);
  await s.stop();
});

test('profiles: the default profile can be deleted, and is then no longer given to anybody', async () => {
  const s = await start();
  const { api } = await s.login('admin', 'secret123');
  const own = (await api('POST', 'profiles', { name: 'Own', config: { zoom: 150 } })).body.id;
  const { deviceId: a } = await s.enroll({ name: 'A' });
  const { deviceId: b } = await s.enroll({ name: 'B', profileIds: [own, 'default'] });
  await api('PATCH', 'profiles/default', { config: { zoom: 90, pin: '1234' } });
  const open = await s.enrollments.create({ server: 'http://10.0.0.2:8080', name: 'C' }, 'test');
  assert.equal((await api('PATCH', `devices/${a}`, { profileIds: [] })).status, 400, 'not empty as long as there is a default profile');

  assert.equal((await api('DELETE', 'profiles/default')).status, 200);
  assert.deepEqual(s.store.data.profiles.map((p) => p.id), [own]);
  assert.deepEqual([a, b].map((id) => s.devices.get(id).profileIds), [[], [own]]);
  assert.deepEqual([a, b].map((id) => s.devices.view(id).config.zoom), [100, 150]);
  assert.match(s.devices.view(a).config.pin, /^\d{6}$/, 'never without a PIN');

  // New tablets, also with a code from before, and tablets that lose their last profile.
  const { deviceId: c } = s.devices.enroll({ token: open.token });
  const { deviceId: d } = await s.enroll({ name: 'D' });
  assert.deepEqual([c, d].map((id) => s.devices.get(id).profileIds), [[], []]);
  assert.equal((await api('PATCH', `profiles/${own}`, { tablets: [a] })).status, 200);
  assert.deepEqual([a, b].map((id) => s.devices.get(id).profileIds), [[own], []]);
  assert.equal((await api('PATCH', `devices/${a}`, { profileIds: [], config: { zoom: 120 } })).status, 200);
  assert.equal(s.devices.view(a).config.zoom, 120);
  assert.equal((await api('PATCH', `devices/${a}`, { profileIds: ['default'] })).status, 400);
  assert.equal((await api('DELETE', `profiles/${own}`)).status, 200, 'even the last one');
  assert.equal((await api('GET', 'overview')).status, 200);
  await s.stop();
});

test('other open screens hear about every change, but not about a refused one', async () => {
  const s = await start();
  const admin = await s.login('admin', 'secret123');
  const { ws, seen } = await (await s.login('admin', 'secret123')).ui();
  const count = () => seen.filter((m) => m.type === 'changed').length;
  const pause = () => new Promise((r) => setTimeout(r, 250));
  const { id } = (await admin.api('POST', 'profiles', { name: 'New' })).body;
  await until(() => count() === 1, 'created');
  await admin.api('DELETE', `profiles/${id}`);
  await until(() => count() === 2, 'deleted');
  await admin.api('POST', 'profiles', { name: '' });
  await admin.api('GET', 'overview');
  await admin.api('PATCH', 'me', { language: 'nl' });
  await pause();
  assert.equal(count(), 2);
  const code = await s.enrollments.create({ server: 'http://10.0.0.2:8080' }, 'test');
  await fetch(`${s.base}/device/enroll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: code.token }) });
  await until(() => count() === 3, 'code used');
  ws.close();
  await s.stop();
});
