import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/app.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const PASSWORD = 'secret123';

/** `options` without a password is a server that still has to be set up. */
async function start(t, options = { adminPassword: PASSWORD }) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), allowHttp: true, ...options });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  t.after(async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  const browser = () => {
    let cookie = '';
    return async (method, url, body, base = '') => {
      const r = await fetch(`http://127.0.0.1:${a.server.address().port}${base}/api/${url}`, { method, headers: { 'x-mdm': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      const set = r.headers.getSetCookie().find((c) => c.startsWith('mdm_sid='));
      if (set) cookie = set.split(';')[0];
      return { status: r.status, body: await r.json().catch(() => null) };
    };
  };
  const api = browser();
  if (options.adminPassword) assert.equal((await api('POST', 'login', { username: 'admin', password: PASSWORD })).status, 200);
  return { ...a, api, browser };
}
const code = { name: 'Kitchen', server: 'http://10.0.0.2:8080' };

test('a new server for several organizations, from the setup on', async (t) => {
  const s = await start(t, {});
  assert.equal((await s.api('PUT', 'manage-only', { on: true })).status, 401, 'not before there is an administrator');
  assert.equal((await s.api('POST', 'setup', { username: 'boss', password: PASSWORD, code: s.auth.setupCode })).status, 200);
  assert.equal((await s.api('GET', 'overview')).body.manageOnly, undefined, 'one organization is the default');
  assert.equal((await s.api('PUT', 'manage-only', { on: true })).status, 200);
  const made = (await s.api('POST', 'organizations', { name: 'North', code: 'north', mine: true })).body;
  assert.deepEqual(made, { id: made.id, name: 'North', mine: true }, 'no link, because nobody needs it');
  assert.equal(s.organizations.get(made.id).invite, null);
  assert.equal((await s.api('POST', 'setup/finish')).status, 200);

  const o = (await s.api('GET', 'overview')).body;
  assert.deepEqual([o.manageOnly, o.setup, o.places.map((p) => p.path)], [true, undefined, ['', '/o/north']]);
  const inside = (await s.api('GET', 'overview', undefined, '/o/north')).body;
  assert.deepEqual(inside.places[0], { name: null, path: '', manageOnly: true });
  assert.deepEqual([inside.me.admin, inside.manageOnly], [true, undefined]);
  assert.ok(s.organizations.running.get(made.id).store.log({ limit: 9 }).some((x) => x.action === 'Gave a user of the server access'));
  assert.equal((await s.api('POST', 'enrollments', code)).status, 409);
  assert.equal((await s.api('POST', 'enrollments', code, '/o/north')).status, 200);
});

test('switching to only managing the server, and back', async (t) => {
  const s = await start(t);
  const set = (on, api = s.api) => api('PUT', 'manage-only', { on }).then((r) => r.status);
  const { id } = (await s.api('POST', 'enrollments', code)).body;
  assert.equal(await set(true), 409, 'an open code');
  const token = (await s.api('GET', `enrollments/${id}`)).body.token || (await s.enrollments.create(code, 'test')).token;
  s.devices.enroll({ token });
  assert.equal(await set(true), 409, 'a tablet');
  const [tablet] = Object.keys(s.store.data.devices);
  assert.equal((await s.api('DELETE', `devices/${tablet}`)).status, 200);
  for (const e of [...s.enrollments.list]) s.enrollments.remove(e.id);
  assert.equal(await set('yes'), 400);
  assert.equal(await set(true), 200);

  // Somebody who was allowed to see all tablets has nothing here any more.
  await s.auth.create({ username: 'kid', password: PASSWORD, devices: 'all', permissions: ['manage'] });
  await s.auth.create({ username: 'chief', password: PASSWORD, devices: 'all', admin: true });
  const kid = s.browser(), chief = s.browser();
  await kid('POST', 'login', { username: 'kid', password: PASSWORD });
  await chief('POST', 'login', { username: 'chief', password: PASSWORD });
  assert.deepEqual((await kid('GET', 'overview')).body.places, []);
  assert.deepEqual([await set(false, kid), await set(false, chief)], [403, 403], 'only who manages the server');

  // Tablets that are there anyway are never hidden.
  s.store.data.devices = { x: { id: 'x', name: 'Back', groups: [], profileIds: ['default'] } };
  assert.equal(s.organizations.manageOnly, false);
  s.store.data.devices = {};
  assert.equal(await set(false), 200);
  assert.equal((await s.api('POST', 'enrollments', code)).status, 200);
  assert.deepEqual(s.store.log({ limit: 30 }).map((x) => x.action).filter((x) => x.startsWith('The main')).reverse(), ['The main organization only manages the server from now on', 'The main organization can have tablets again']);

  const invited = (await s.api('POST', 'organizations', { name: 'South', code: 'south' })).body;
  assert.match(invited.hash, /^#\/join\//, 'without choosing it, somebody else becomes the administrator');
});
