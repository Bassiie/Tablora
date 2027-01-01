import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/app.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-users-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const DAY = 86400_000;

async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123', allowHttp: true });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const host = `127.0.0.1:${a.server.address().port}`;
  t.after(async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  const login = async (username, password = 'secret123', headers = {}) => {
    let cookie = '';
    const call = async (method, url, body) => {
      const r = await fetch(`http://${host}/api/${url}`, { method, headers: { 'X-MDM': '1', 'content-type': 'application/json', cookie, ...headers }, body: body && JSON.stringify(body) });
      for (const c of r.headers.getSetCookie()) if (c.startsWith('mdm_sid=')) [cookie] = c.split(';');
      const text = await r.text();
      return { status: r.status, text, body: text.startsWith('{') ? JSON.parse(text) : null };
    };
    assert.equal((await call('POST', 'login', { username, password })).status, 200);
    return call;
  };
  const api = await login('admin');
  const user = async (username, rights) => {
    const r = await api('POST', 'users', { username, password: 'secret123', ...rights });
    assert.equal(r.status, 200, r.text);
    return r.body.id;
  };
  const tablet = async (name) => {
    const e = await api('POST', 'enrollments', { server: 'http://192.168.1.10:8080', name });
    const r = await fetch(`http://${host}/device/enroll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: e.body.token, name, info: {} }) });
    return (await r.json()).deviceId;
  };
  return { ...a, api, login, user, tablet };
}

test('user management: only ordinary users, and never more than the own permissions and tablets', async (t) => {
  const s = await start(t);
  const [hall, attic] = [await s.tablet('Hall'), await s.tablet('Attic')];
  const group = (await s.api('POST', 'groups', { name: 'Floor', devices: [attic] })).body.id;
  const helpId = await s.user('help', { permissions: ['users', 'control', 'files'], devices: [hall] });
  const ids = {
    plain: await s.user('plain', { permissions: ['control'], devices: [hall] }),
    more: await s.user('more', { permissions: ['control', 'remote'], devices: [hall] }),
    wide: await s.user('wide', { permissions: ['control'], devices: 'all' }),
    other: await s.user('other', { permissions: ['control'], devices: [attic] }),
    grouped: await s.user('grouped', { permissions: ['control'], devices: [], groups: [group] }),
    equal: await s.user('equal', { permissions: ['users'], devices: [] }),
    boss: await s.user('boss', { admin: true }),
  };
  const roles = {
    small: (await s.api('POST', 'roles', { name: 'Small', permissions: ['control'] })).body.id,
    big: (await s.api('POST', 'roles', { name: 'Big', permissions: ['control', 'apps'] })).body.id,
    helpers: (await s.api('POST', 'roles', { name: 'Helpers', permissions: ['users'] })).body.id,
  };
  const help = await s.login('help');
  const o = (await help('GET', 'overview')).body;
  assert.deepEqual(o.users.map((u) => u.username), ['plain']);
  assert.deepEqual(o.roles.map((r) => r.name), ['Small']);
  assert.equal(o.tokens, undefined);

  // Nothing at all with the others, also not through a password, a link or a second factor.
  for (const id of [...Object.entries(ids).filter(([k]) => k !== 'plain').map(([, v]) => v), helpId]) {
    for (const [method, url, body] of [['PATCH', '', { password: 'another-pass-1' }], ['PATCH', '', { permissions: [], devices: [] }], ['PATCH', '', { reset2fa: true }], ['PATCH', '', { email: 'me@example.com' }],
      ['POST', '/reset', { how: 'link' }], ['DELETE', '/reset'], ['POST', '/invite', { how: 'link' }], ['DELETE', '/invite'], ['DELETE', '/sessions'], ['DELETE', '']]) {
      assert.equal((await help(method, `users/${id}${url}`, body)).status, 403, `${method} ${url} ${JSON.stringify(body)}`);
    }
  }
  // Nor more than they have, for a new user or an existing one.
  const wrong = [{ admin: true }, { permissions: ['remote'] }, { permissions: ['users'] }, { devices: 'all' }, { devices: [attic] }, { groups: [group] }, { role: roles.big }, { role: roles.helpers }, { server: true }, { organizations: {} }, { everywhere: { admin: true } }];
  for (const [i, rights] of wrong.entries()) {
    const made = await help('POST', 'users', { username: `new${i}`, password: 'secret123', permissions: ['control'], devices: [hall], ...rights });
    const changed = await help('PATCH', `users/${ids.plain}`, rights);
    // Empty access to other organizations is no access; the server refuses to let them choose it anyway.
    assert.deepEqual([made.status, changed.status], [403, 403], JSON.stringify(rights));
  }
  assert.equal(s.auth.users.filter((u) => u.username.startsWith('new')).length, 0);
  assert.deepEqual([s.auth.get(ids.plain).permissions, s.auth.get(ids.plain).devices, !!s.auth.get(ids.plain).admin], [['control'], [hall], false]);

  // What is allowed.
  const made = await help('POST', 'users', { username: 'fresh', password: 'secret123', permissions: ['files'], devices: [hall] });
  assert.equal(made.status, 200);
  assert.equal((await help('PATCH', `users/${made.body.id}`, { role: roles.small })).status, 200);
  assert.ok((await help('POST', `users/${ids.plain}/reset`, { how: 'link' })).body.invitation.link);
  assert.equal((await help('PATCH', `users/${ids.plain}`, { blocked: true })).status, 200);
  assert.equal((await help('DELETE', `users/${ids.plain}`)).status, 200);
  for (const [method, url, body] of [['POST', 'roles', { name: 'x', permissions: [] }], ['POST', 'tokens', { name: 'x', days: 1 }], ['POST', 'accounts', { name: 'x' }], ['GET', 'audit'], ['GET', 'reports/access'], ['PATCH', 'settings', {}]]) assert.equal((await help(method, url, body)).status, 403, url);

  // A role that gets more takes its users out of reach.
  await s.api('PATCH', `roles/${roles.small}`, { permissions: ['control', 'apps'] });
  assert.equal((await help('DELETE', `users/${made.body.id}`)).status, 403);
  // Without the permission there is nothing left.
  await s.api('PATCH', `users/${helpId}`, { permissions: ['control'] });
  assert.equal((await help('GET', 'overview')).body.users, undefined);
  assert.equal((await help('POST', 'users', { username: 'late', password: 'secret123', permissions: [], devices: [] })).status, 403);
});

test('user management is not for tokens and service accounts', async (t) => {
  const s = await start(t);
  const role = (await s.api('POST', 'roles', { name: 'Helpers', permissions: ['users', 'control'] })).body.id;
  assert.equal((await s.api('POST', 'tokens', { name: 'T', days: 1, permissions: ['users'] })).status, 400);
  assert.equal((await s.api('POST', 'accounts', { name: 'A', permissions: ['users'], devices: 'all' })).status, 400);
  const { token } = (await s.api('POST', 'tokens', { name: 'T', days: 1, role, devices: 'all' })).body;
  const r = await fetch(`http://127.0.0.1:${s.server.address().port}/api/overview`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal((await r.json()).users, undefined);
});

test('who has access, and accounts that nobody uses', async (t) => {
  const s = await start(t);
  const anna = await s.user('anna', { permissions: ['control', 'files'], devices: 'all' });
  await s.user('bert', { admin: true });
  const org = (await s.api('POST', 'organizations', { name: 'North', code: 'north', username: 'chief' })).body;
  const id = (org.organization || org).id;
  s.auth.get(anna).organizations = { [id]: { admin: true, permissions: [] } };
  await s.api('POST', 'tokens', { name: 'Script', days: 365, permissions: ['usage'], devices: 'all' });
  const find = async (api, name) => (await api('GET', 'reports/access')).body.rows.filter((r) => r[0] === name);
  const mine = await find(s.api, 'anna');
  assert.deepEqual(mine.map((r) => [r[2].msg || r[2], [r[3]].flat().map((x) => x.msg)]), [['Main organization', ['Control', 'Files']], ['North', ['Everything']]]);
  assert.deepEqual((await find(s.api, 'chief')), [], 'not who other organizations have themselves');
  assert.equal((await find(await s.login('bert'), 'anna')).length, 1, 'only who manages the server sees other organizations');
  assert.match((await s.api('GET', 'reports/access/csv?language=nl')).text, /"anna","Gebruiker","Hoofdorganisatie","Bediening, Bestanden"/);

  assert.deepEqual(s.review.forgotten(), []);
  const user = s.auth.get(anna), token = s.tokens.list[0];
  user.loginAt = Date.now() - 100 * DAY;
  token.createdAt = Date.now() - 95 * DAY;
  assert.deepEqual(s.review.forgotten().map((x) => [x.name, x.days]), [['anna', 100], ['Script (API)', 95]].map(([n, d]) => [n === 'anna' ? n : s.tokens.nameOf(token), d]));
  assert.deepEqual(s.review.forgotten(), [], 'once');
  assert.equal((await find(s.api, 'anna'))[0].at(-1).msg, 'Not used for {count} days');
  assert.equal((await s.api('GET', 'overview')).body.users.find((u) => u.id === anna).idleDays, 100);
  user.loginAt = Date.now();
  assert.deepEqual(s.review.forgotten(), []);
  user.loginAt = Date.now() - 91 * DAY;
  assert.equal(s.review.forgotten().length, 1, 'again after it was used');
  await s.api('PATCH', 'settings', { unused: { days: 0 } });
  user.unused = undefined;
  assert.deepEqual(s.review.forgotten(), []);
});
