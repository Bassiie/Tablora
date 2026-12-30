import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { cleanRules, fits } from '../src/groupRules.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-rules-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const DAY = 86400_000;
const rules = (field, op, value) => ({ match: 'all', list: [{ field, op, value }] });

async function start(t, dataDir = fs.mkdtempSync(path.join(root, 'x'))) {
  const a = await createApp({ dataDir, adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const host = `127.0.0.1:${a.server.address().port}`;
  const stop = async () => { a.devices.disconnectAll(); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  t.after(() => a.server.listening && stop());
  const as = (user) => {
    const cookie = `mdm_sid=${a.auth.session(user).sid}`;
    const api = async (method, url, body) => {
      const r = await fetch(`http://${host}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    return { api, cookie };
  };
  const { api } = as(a.auth.users[0]);
  const enroll = async (name, extra) => a.devices.enroll({ token: (await a.enrollments.create({ name, server: 'http://10.0.0.2:8080', ...extra }, 'test')).token });
  /** A connected tablet; `hello` says something new about it. */
  const tablet = async (name, info) => {
    const { deviceId: id, deviceToken } = await enroll(name);
    const ws = new WebSocket(`ws://${host}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
    const got = [];
    ws.on('message', (raw) => { const m = JSON.parse(raw); got.push(m); if (m.id) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true })); });
    await once(ws, 'open');
    let n = 0;
    const hello = async (more) => {
      const heard = once(a.devices, 'hello');
      ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 1, n: ++n, ...more } }));
      await heard;
    };
    if (info) await hello(info);
    return { id, ws, hello, configs: () => got.filter((m) => m.cmd === 'config').length, groups: () => a.devices.get(id).groups };
  };
  const make = async (body) => {
    const r = await api('POST', 'groups', body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.id;
  };
  return { ...a, dataDir, host, as, api, enroll, tablet, make, stop };
}

test('group rules: what fits', () => {
  const now = Date.parse('2026-06-30');
  const d = { name: 'Hall 1', info: { manufacturer: 'Samsung', model: 'SM-T510', android: '8.1.0', patch: '2026-06-01', versionName: '0.9.10', packages: { 'nl.radio': 1 } } };
  for (const [want, ...r] of [
    [true, 'manufacturer', 'is', 'SAMSUNG'], [false, 'manufacturer', 'is', 'Sam'], [true, 'model', 'starts', 'sm-t'], [true, 'name', 'contains', 'all'],
    [true, 'android', 'is', '8'], [true, 'android', 'is', '8.1.0.0'], [false, 'android', 'is', '8.0'], [true, 'android', 'below', '10'], [false, 'android', 'min', '10'], [true, 'android', 'min', '8.1'],
    [true, 'version', 'min', '0.9.9'], [false, 'version', 'below', '0.9.10'], [true, 'patch', 'older', 28], [false, 'patch', 'older', 29], [true, 'patch', 'newer', 29],
    [true, 'app', 'is', 'nl.radio'], [false, 'app', 'is', 'toString'],
  ]) assert.equal(fits(cleanRules(rules(...r)), d, now), want, r.join(' '));
  const two = [{ field: 'model', op: 'is', value: 'x' }, { field: 'android', op: 'is', value: '8' }];
  assert.deepEqual(['all', 'any'].map((match) => fits({ match, list: two }, d)), [false, true]);
  for (const r of [['model', 'contains', 'a'], ['android', 'below', '99'], ['patch', 'older', 1], ['patch', 'newer', 3650], ['app', 'is', 'a']]) assert.equal(fits(rules(...r), { name: 'x', info: {} }), false, `unknown: ${r}`);
  for (const broken of [{}, { match: 'all', list: [] }, { match: 'all', list: [null] }, rules('constructor', 'is', 'x'), rules('model', 'toString', 'x')]) {
    assert.equal(fits(broken, d), false);
    assert.throws(() => cleanRules(broken));
  }
  for (const r of [['model', 'is', ''], ['model', 'is', 5], ['android', 'min', '14a'], ['patch', 'older', '5'], ['app', 'is', 'a b']]) assert.throws(() => cleanRules(rules(...r)), undefined, String(r));
});

test('group rules: tablets come and go by themselves, with their profiles', async (t) => {
  const s = await start(t);
  const a = await s.tablet('A', { model: 'One', android: '12' });
  const b = await s.tablet('B', { model: 'Two', android: '14' });
  const hand = await s.make({ name: 'By hand', devices: [a.id] });
  assert.deepEqual((await s.api('GET', `groups/preview?rules=${encodeURIComponent(JSON.stringify(rules('android', 'min', '13')))}`)).body, { devices: [b.id] });
  assert.equal((await s.api('GET', 'groups/preview?rules=x')).status, 400);
  const g = await s.make({ name: 'New Android', rules: rules('android', 'min', '13') });
  assert.deepEqual([a.groups(), b.groups()], [[hand], [g]]);
  await s.api('POST', 'profiles', { name: 'P', config: { zoom: 150 }, groups: [g] });
  await until(() => b.configs() === 2, 'the profile arrives');
  assert.equal(a.configs(), 1);

  // The same, or something that does not matter, sends nothing.
  await b.hello({ model: 'Two', android: '14' });
  await b.hello({ model: 'Three', android: '15' });
  s.groups.refresh();
  await a.hello({ model: 'One', android: '13' });
  await until(() => a.configs() === 2, 'after the update of Android');
  assert.deepEqual([a.groups(), s.devices.view(a.id).config.zoom, b.configs()], [[hand, g], 150, 2]);
  assert.ok(s.store.log().some((x) => x.action === 'Groups changed by rules' && x.target === 'A, By hand, New Android'));

  // An offline tablet keeps the last known values, also when the rules change.
  a.ws.terminate();
  await until(() => !s.devices.conns.has(a.id), 'offline');
  assert.equal((await s.api('PATCH', `groups/${g}`, { rules: rules('android', 'is', '13') })).status, 200);
  assert.deepEqual([a.groups(), b.groups()], [[hand, g], []]);
  await until(() => b.configs() === 3, 'back to normal');

  // Names, also of a new tablet.
  const n = await s.make({ name: 'Kitchen', rules: rules('name', 'starts', 'kitchen') });
  await s.api('PATCH', `devices/${b.id}`, { name: 'Kitchen 1' });
  assert.deepEqual(b.groups(), [n]);
  const { deviceId } = await s.enroll('Kitchen 2');
  assert.deepEqual(s.devices.get(deviceId).groups, [n]);

  // A security patch gets older by itself.
  const p = await s.make({ name: 'Old patch', rules: rules('patch', 'older', 30) });
  await b.hello({ patch: new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10) });
  assert.ok(!b.groups().includes(p));
  s.devices.get(b.id).info.patch = new Date(Date.now() - 40 * DAY).toISOString().slice(0, 10);
  s.groups.refresh();
  assert.ok(b.groups().includes(p));
});

test('group rules: nobody chooses the tablets by hand', async (t) => {
  const s = await start(t);
  const { deviceId: a } = await s.enroll('A');
  const { deviceId: b } = await s.enroll('B');
  const hand = await s.make({ name: 'By hand' });
  const code = await s.enrollments.create({ server: 'http://10.0.0.2:8080', groups: [hand] }, 'test');
  const g = await s.make({ name: 'Rules', rules: rules('name', 'is', 'A') });
  const put = async (id, groups) => (await s.api('PUT', `devices/${id}/groups`, { groups })).status;
  assert.deepEqual([await put(b, [g]), await put(a, []), await put(a, [g, hand]), await put(b, [hand])], [409, 409, 200, 200]);
  assert.equal((await s.api('PATCH', `groups/${g}`, { devices: [b] })).status, 409);
  assert.equal((await s.api('POST', 'groups', { name: 'Both', devices: [b], rules: rules('name', 'is', 'A') })).status, 409);
  assert.equal((await s.api('POST', 'enrollments', { server: 'http://10.0.0.2:8080', groups: [g] })).status, 409);
  for (const bad of [{}, { match: 'all', list: [] }, 'x', rules('ip', 'is', '1')]) assert.equal((await s.api('POST', 'groups', { name: 'Bad', rules: bad })).status, 400);
  await s.api('PATCH', `groups/${g}`, { name: 'Renamed' });
  assert.deepEqual([s.groups.get(g).rules, s.devices.get(a).groups], [rules('name', 'is', 'A'), [g, hand]]);

  // From one kind to the other and back.
  assert.equal((await s.api('PATCH', `groups/${hand}`, { rules: rules('name', 'is', 'B') })).status, 200);
  assert.deepEqual([a, b].map((id) => s.devices.get(id).groups), [[g], [hand]]);
  assert.deepEqual(s.devices.get(s.devices.enroll({ token: code.token }).deviceId).groups, [], 'taken out of the open code');
  await s.api('PATCH', `groups/${hand}`, { rules: null });
  assert.deepEqual([s.groups.get(hand).rules, s.devices.get(b).groups], [undefined, [hand]]);
  assert.equal(await put(b, []), 200);

  assert.equal((await s.api('DELETE', `groups/${g}`)).status, 200);
  s.devices.rename(b, 'A');
  assert.deepEqual([a, b].map((id) => s.devices.get(id).groups), [[], []]);
});

test('group rules: access follows, and only an administrator can change it with a name', async (t) => {
  const s = await start(t);
  const a = await s.tablet('A', { model: 'One' });
  const g = await s.make({ name: 'Ones', rules: rules('model', 'is', 'One') });
  const k = await s.make({ name: 'Kitchen', rules: rules('name', 'is', 'Kitchen') });
  const user = await s.auth.create({ username: 'child', password: 'secret123', permissions: ['config'], devices: [], groups: [g] });
  const child = s.as(user);
  const o = (await child.api('GET', 'overview')).body;
  assert.deepEqual([o.devices.length, o.groups], [1, [{ id: g, name: 'Ones' }]], 'without the rules');
  const r = await child.api('PATCH', `devices/${a.id}`, { name: 'Kitchen', config: { zoom: 150 } });
  assert.deepEqual([r.status, s.devices.get(a.id).name, s.devices.get(a.id).overrides], [403, 'A', {}]);
  assert.equal((await child.api('PATCH', `devices/${a.id}`, { name: 'Hall' })).status, 200);
  assert.equal((await child.api('GET', 'groups/preview?rules={}')).status, 403);
  assert.equal((await s.api('PATCH', `devices/${a.id}`, { name: 'Kitchen' })).status, 200);
  assert.deepEqual(a.groups(), [g, k]);

  const ui = new WebSocket(`ws://${s.host}/api/ws`, { headers: { cookie: child.cookie, origin: `http://${s.host}` } });
  await once(ui, 'open');
  const closed = once(ui, 'close');
  await a.hello({ model: 'Two' });
  assert.equal((await closed)[0], 4003);
  assert.equal((await child.api('GET', `devices/${a.id}`)).status, 404);
});

test('group rules: profiles that contradict each other, and a tablet that goes in and out', async (t) => {
  const s = await start(t);
  const a = await s.tablet('A', { model: 'One' });
  const b = await s.tablet('B', { model: 'One' });
  const g = await s.make({ name: 'Twos', rules: rules('model', 'is', 'Two') });
  const other = await s.make({ name: 'Also twos', rules: rules('model', 'is', 'Two') });
  const own = (await s.api('POST', 'profiles', { name: 'Radio', config: { requiredApps: ['nl.radio'] }, tablets: [a.id] })).body.id;
  const no = (await s.api('POST', 'profiles', { name: 'No radio', config: { removedApps: ['nl.radio'] }, groups: [g] })).body.id;
  for (const x of [a, b]) await x.hello({ model: 'Two' });
  assert.deepEqual([a.groups(), b.groups().length], [[other], 2], 'the rest goes on');
  const blocked = async () => (await s.api('GET', 'overview')).body.groups.find((x) => x.id === g).blocked;
  assert.match((await blocked())[0].message, /Tablet A: nl\.radio/);
  s.groups.refresh();
  assert.equal(s.store.log().filter((x) => x.action === 'Tablet does not follow the rules of the group').length, 1);
  // Saving rules by hand is refused as a whole, as with other groups.
  assert.equal((await s.api('PATCH', `groups/${g}`, { rules: rules('model', 'contains', 'Two') })).status, 400);
  assert.deepEqual(s.groups.get(g).rules, rules('model', 'is', 'Two'));
  await s.api('PATCH', `profiles/${own}`, { config: { requiredApps: null } });
  s.groups.refresh();
  assert.deepEqual([a.groups().sort(), await blocked()], [[g, other].sort(), []]);
  assert.ok(s.devices.profileIds(s.devices.get(a.id)).includes(no));

  for (let i = 0; i < 8; i++) for (const model of ['One', 'Two']) await b.hello({ model });
  assert.deepEqual(b.groups(), [], 'it stays out after a while');
  assert.match((await blocked())[0].message, /keeps joining/);
  const before = b.configs();
  await b.hello({ model: 'Two' });
  s.groups.refresh();
  assert.equal(b.configs(), before);
});

test('group rules: workflows, a restart and backups', async (t) => {
  const s = await start(t);
  s.settings.save({ backup: { plain: true } });
  const a = await s.tablet('A', { model: 'One' });
  const g = await s.make({ name: 'Ones', rules: rules('model', 'is', 'One') });
  const w = await s.api('POST', 'workflows', { name: 'W', groups: [g], trigger: { type: 'time', at: '00:00', days: [1], zone: 'UTC' }, actions: [{ type: 'reload' }] });
  assert.equal(w.status, 200);
  assert.ok(s.workflows.applies(s.workflows.list[0], a.id));
  assert.equal((await s.api('DELETE', `groups/${g}`)).status, 409);
  const name = await s.backups.create();
  await a.hello({ model: 'Two' });
  assert.ok(!s.workflows.applies(s.workflows.list[0], a.id));
  await s.api('PATCH', `groups/${g}`, { rules: null });
  assert.equal((await s.api('POST', `backups/${name}/restore`, {})).status, 200);
  assert.deepEqual([s.groups.get(g).rules, s.devices.get(a.id).groups], [rules('model', 'is', 'One'), [g]]);
  s.devices.get(a.id).info.model = 'Two'; // for example a rule that means something else after an update
  await s.stop();
  const again = await start(t, s.dataDir);
  assert.deepEqual([again.groups.get(g).rules, again.devices.get(a.id).groups], [rules('model', 'is', 'One'), []]);
});
