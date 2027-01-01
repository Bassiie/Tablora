import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { permissionsOf } from '../src/auth.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-manager-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123', allowHttp: true });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const host = `127.0.0.1:${a.server.address().port}`;
  t.after(async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  const client = (headers) => {
    let cookie = '';
    return async (method, url, body) => {
      const r = await fetch(`http://${host}/api/${url}`, { method, headers: { 'X-MDM': '1', 'content-type': 'application/json', cookie, ...headers }, body: body && JSON.stringify(body) });
      for (const c of r.headers.getSetCookie()) if (c.startsWith('mdm_sid=')) [cookie] = c.split(';');
      return { status: r.status, body: await r.json().catch(() => null) };
    };
  };
  const api = client();
  await api('POST', 'login', { username: 'admin', password: 'secret123' });
  const user = async (username, rights) => {
    const made = await api('POST', 'users', { username, password: 'secret123', permissions: ['manage'], devices: 'all', ...rights });
    assert.equal(made.status, 200);
    const call = client();
    assert.equal((await call('POST', 'login', { username, password: 'secret123' })).status, 200);
    return Object.assign(call, { id: made.body.id });
  };
  /** A tablet that never connects is enough here. */
  const tablet = async (name) => {
    const e = await api('POST', 'enrollments', { server: 'http://192.168.1.10:8080', name });
    const r = await fetch(`http://${host}/device/enroll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: e.body.token, name, info: {} }) });
    assert.equal(r.status, 200);
    return (await r.json()).deviceId;
  };
  return { ...a, host, client, api, user, tablet };
}

test('manager: tablets, profiles and groups', async (t) => {
  const s = await start(t);
  const id = await s.tablet('Hall');
  const m = await s.user('manager');
  const code = await m('POST', 'enrollments', { server: 'http://192.168.1.10:8080', name: 'New' });
  assert.equal(code.status, 200);
  assert.equal((await m('GET', `enrollments/${code.body.id}`)).status, 200);
  assert.equal((await m('DELETE', `enrollments/${code.body.id}`)).status, 200);

  const g = (await m('POST', 'groups', { name: 'Floor', devices: [] })).body;
  assert.notEqual((await m('GET', 'groups/preview?rules={}')).status, 403);
  const p = (await m('POST', 'profiles', { name: 'Kiosk', config: { zoom: 120 }, groups: [g.id] })).body;
  assert.ok(p.id);
  assert.deepEqual((await m('PUT', `devices/${id}/groups`, { groups: [g.id] })).body.groups, [g.id]);
  assert.equal((await m('PATCH', `profiles/${p.id}`, { config: { zoom: 130 } })).status, 200);
  assert.equal((await m('PUT', 'profiles/order', { ids: [p.id, 'default'] })).status, 200);
  const unused = (await s.api('POST', 'profiles', { name: 'On no tablet' })).body;
  assert.equal((await m('PATCH', `devices/${id}`, { name: 'Lobby', profileIds: [unused.id, 'default'] })).status, 200, 'any profile');

  const o = (await m('GET', 'overview')).body;
  assert.deepEqual(o.me.permissions, ['manage', 'config']);
  assert.deepEqual(o.profiles.find((x) => x.id === p.id).groups, [g.id], 'sees to whom it is assigned');
  assert.ok(o.devices[0].config.pin, 'a profile holds the PIN, so this is no secret for a manager');
  for (const k of ['enrollments', 'files', 'scripts', 'releases']) assert.ok(Array.isArray(o[k]), k);
  for (const k of ['users', 'roles', 'tokens', 'accounts', 'workflows', 'areas', 'rollouts', 'organizations']) assert.equal(o[k], undefined, k);

  assert.equal((await m('PATCH', `profiles/${p.id}`, { groups: [] })).status, 200);
  assert.equal((await m('DELETE', `groups/${g.id}`)).status, 200);
  assert.equal((await m('DELETE', `profiles/${p.id}`)).status, 200);
  assert.equal((await m('DELETE', `devices/${id}`)).status, 200);
  assert.ok(s.store.log({ limit: 50 }).some((x) => x.user === 'manager'), 'is in the log by name');
});

test('manager: nothing else of an administrator', async (t) => {
  const s = await start(t);
  const id = await s.tablet('Hall');
  const m = await s.user('manager');
  for (const [method, url, body] of [
    ['GET', 'settings'], ['PATCH', 'settings', {}], ['GET', 'audit'], ['POST', 'backups'], ['POST', 'users', { username: 'x2', password: 'secret123', admin: true }],
    ['PATCH', `users/${m.id}`, { admin: true }], ['POST', 'roles', { name: 'x' }], ['POST', 'tokens', { name: 'x', days: 1 }], ['POST', 'accounts', { name: 'x' }],
    ['POST', 'scripts', { name: 'x', text: 'id' }], ['POST', `devices/${id}/script`, { text: 'id' }], ['POST', 'workflows', {}], ['POST', 'areas', {}], ['POST', 'metrics', {}],
    ['PUT', 'releases'], ['PUT', 'files?name=x'], ['POST', 'rollouts', {}], ['PUT', `devices/${id}/lost`, {}], ['POST', `devices/${id}/move`],
    ['POST', `devices/${id}/actions/wipe`], ['POST', `devices/${id}/actions/releaseOwner`], ['POST', `devices/${id}/actions/lock.clear`], ['POST', `devices/${id}/actions/reboot`],
  ]) assert.equal((await m(method, url, body)).status, 403, `${method} ${url}`);
  // Somebody with only the permission to change settings gets nothing new.
  const c = await s.user('config', { permissions: ['config'] });
  for (const [method, url, body] of [['POST', 'profiles', { name: 'x' }], ['POST', 'groups', { name: 'x' }], ['POST', 'enrollments', {}], ['DELETE', `devices/${id}`], ['PUT', `devices/${id}/groups`, { groups: [] }]]) {
    assert.equal((await c(method, url, body)).status, 403, `${method} ${url}`);
  }
});

test('manager: cannot choose which scripts run, or read them', async (t) => {
  const s = await start(t);
  const m = await s.user('manager');
  const [one, two] = [await s.api('POST', 'scripts', { name: 'One', text: 'echo secret-text' }), await s.api('POST', 'scripts', { name: 'Two', text: 'id' })].map((r) => r.body.id);
  const scripts = [{ scriptId: one, when: 'once' }];
  const p = (await s.api('POST', 'profiles', { name: 'P', scripts })).body;
  const seen = (await m('GET', 'overview')).body;
  assert.deepEqual(seen.scripts.map((x) => Object.keys(x)), [['id', 'name'], ['id', 'name']]);
  assert.ok(!JSON.stringify(seen).includes('secret-text'));
  for (const x of [[], [{ scriptId: two, when: 'once' }], [{ scriptId: one, when: 'boot' }], [...scripts, { scriptId: two, when: 'once' }], null, 'x']) {
    assert.equal((await m('PATCH', `profiles/${p.id}`, { scripts: x })).status, 403, JSON.stringify(x));
  }
  assert.equal((await m('POST', 'profiles', { name: 'Q', scripts })).status, 403);
  assert.equal((await m('PATCH', `profiles/${p.id}`, { config: { zoom: 90 }, scripts })).status, 200, 'the same ones');
  assert.equal((await m('PATCH', `profiles/${p.id}`, { config: { zoom: 80 } })).status, 200);
  assert.deepEqual(s.store.data.profiles.find((x) => x.id === p.id).scripts, scripts);
});

test('manager: a factory reset that waits cannot be avoided by deleting the tablet', async (t) => {
  const s = await start(t);
  const id = await s.tablet('Lost');
  const m = await s.user('manager');
  assert.equal((await s.api('POST', `devices/${id}/actions/wipe?queue=1`)).body.queued, true);
  assert.equal((await m('DELETE', `devices/${id}`)).status, 403);
  assert.equal((await m('DELETE', `devices/${id}/queue/${s.queue.list(id)[0].id}`)).status, 403);
  assert.equal((await s.api('DELETE', `devices/${id}`)).status, 200);
});

test('manager: only with all tablets, and never with an API token', async (t) => {
  const s = await start(t);
  const id = await s.tablet('Hall');
  const role = (await s.api('POST', 'roles', { name: 'Manager', permissions: ['manage'] })).body;
  const plain = (await s.api('POST', 'roles', { name: 'Plain', permissions: ['control'] })).body;
  for (const rights of [{ permissions: ['manage'], devices: [id] }, { role: role.id, devices: [] }]) {
    assert.equal((await s.api('POST', 'users', { username: 'some', password: 'secret123', ...rights })).status, 400);
  }
  const m = await s.user('manager', { role: role.id, permissions: undefined });
  assert.equal((await s.api('PATCH', `users/${m.id}`, { devices: [id] })).status, 400);
  await s.user('limited', { role: plain.id, permissions: undefined, devices: [id] });
  assert.equal((await s.api('PATCH', `roles/${plain.id}`, { permissions: ['manage'] })).status, 409);
  // A rule of a login provider does not pass these checks.
  const roles = s.auth.roles;
  assert.deepEqual(permissionsOf({ role: role.id, permissions: [], devices: [id] }, roles), []);

  assert.equal((await s.api('POST', 'tokens', { name: 'T', days: 1, permissions: ['manage'], devices: 'all' })).status, 400);
  assert.equal((await s.api('POST', 'accounts', { name: 'A', permissions: ['manage'], devices: 'all' })).status, 400);
  const made = (await s.api('POST', 'tokens', { name: 'T', days: 1, role: role.id, devices: 'all' })).body;
  const robot = s.client({ authorization: `Bearer ${made.token}` });
  assert.deepEqual((await robot('GET', 'about')).body.token.permissions, []);
  assert.equal((await robot('DELETE', `devices/${id}`)).status, 403);
  assert.equal((await robot('PUT', `devices/${id}/groups`, { groups: [] })).status, 403);
  assert.equal((await robot('GET', 'overview')).body.enrollments, undefined);

  // Taking the permission away applies right away.
  assert.equal((await m('POST', 'groups', { name: 'A' })).status, 200);
  await s.api('PATCH', `roles/${role.id}`, { permissions: ['control'] });
  assert.equal((await m('POST', 'groups', { name: 'B' })).status, 403);
});
