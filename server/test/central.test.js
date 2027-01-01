import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { stepNow, totp } from '../src/totp.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const PASSWORD = 'secret123';

async function start(t, dataDir = fs.mkdtempSync(path.join(root, 'x'))) {
  const a = await createApp({ dataDir, adminPassword: PASSWORD, allowHttp: true, mailDelay: 10 });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const { port } = a.server.address();
  const raw = (method, url, { headers, body } = {}) => new Promise((resolve, reject) => {
    const data = body && (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
    const req = http.request({ port, host: '127.0.0.1', method, path: url, headers: { ...headers, 'content-length': data?.length ?? 0 } }, async (res) => {
      const parts = [];
      for await (const c of res) parts.push(c);
      const text = Buffer.concat(parts).toString();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      resolve({ status: res.statusCode, headers: res.headers, text, body: json });
    });
    req.on('error', reject);
    req.end(data);
  });
  /** A browser with cookies; `at(name)` is the same browser at the address of an organization. */
  const browser = () => {
    const jar = new Map();
    const make = (base, extra) => async (method, url, body, headers) => {
      const r = await raw(method, `${base}/api/${url}`, { body, headers: { 'x-mdm': '1', 'content-type': 'application/json', cookie: cookie(), ...extra, ...headers } });
      for (const c of r.headers['set-cookie'] || []) jar.set(...c.split(';')[0].split(/=(.*)/s));
      return r;
    };
    const cookie = () => [...jar].map((x) => x.join('=')).join('; ');
    return Object.assign(make(''), { at: (name) => make(`/o/${name}`), as: (organization) => make('', { 'x-organization': organization }), cookie });
  };
  const login = async (username, password = PASSWORD) => {
    const b = browser();
    const r = await b('POST', 'login', { username, password });
    assert.equal(r.status, 200, r.text);
    return b;
  };
  const admin = await login('admin');
  const organization = async (code) => {
    const made = await admin('POST', 'organizations', { name: `The ${code}`, code });
    assert.equal(made.status, 200, made.text);
    return { id: made.body.id, secret: made.body.hash.split('/')[3], app: a.organizations.running.get(made.body.id) };
  };
  /** A user of the server with access to other organizations. */
  const user = async (username, organizations, more) => {
    const r = await admin('POST', 'users', { username, password: PASSWORD, devices: [], permissions: [], organizations, ...more });
    assert.equal(r.status, 200, r.text);
    return r.body;
  };
  const tablet = async (app, name) => {
    const code = await app.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    return app.devices.enroll({ token: code.token, name }).deviceId;
  };
  const socket = async (b, name) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${name ? `/o/${name}` : ''}/api/ws`, { headers: { cookie: b.cookie(), origin: `http://127.0.0.1:${port}` } });
    ws.on('error', () => {});
    return Promise.race([once(ws, 'open').then(() => ws), once(ws, 'unexpected-response').then(([, res]) => { ws.terminate(); return res.statusCode; })]);
  };
  const stop = async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  t.after(() => a.server.listening && stop());
  return { ...a, dataDir, raw, browser, login, admin, organization, user, tablet, socket, stop };
}
const names = (r) => r.body.devices.map((d) => d.name);
const MANAGER = { admin: false, permissions: ['manage', 'control'] };

test('one account works in the organizations it was given, with the rights of each', async (t) => {
  const s = await start(t);
  const [north, south, west] = [await s.organization('north'), await s.organization('south'), await s.organization('west')];
  for (const [o, name] of [[s, 'Main'], [north, 'N'], [south, 'S'], [west, 'W']]) await s.tablet(o.app === s.app ? s : o.app || s, name);
  const made = await s.user('anna', { [north.id]: MANAGER, [south.id]: { admin: false, permissions: [] } });
  const anna = await s.login('anna');

  assert.deepEqual(names(await anna('GET', 'overview')), [], 'nothing in the main one');
  const inNorth = await anna.at('north')('GET', 'overview');
  assert.deepEqual(names(inNorth), ['N']);
  assert.deepEqual([inNorth.body.me.username, inNorth.body.me.central, inNorth.body.me.admin, inNorth.body.users], ['anna (server)', made.id, false, undefined]);
  assert.doesNotMatch(inNorth.text, /scrypt/);
  assert.deepEqual(names(await anna.at('SOUTH')('GET', 'overview')), ['S']);
  assert.deepEqual(names(await anna.at(north.id)('GET', 'overview')), ['N']);
  assert.equal((await anna.at('west')('GET', 'overview')).status, 401);

  assert.equal((await anna.at('north')('POST', 'groups', { name: 'Hall' })).status, 200);
  assert.equal((await anna.at('south')('POST', 'groups', { name: 'Hall' })).status, 403);
  for (const [method, url, body] of [['GET', 'settings'], ['POST', 'users', { username: 'x2', password: PASSWORD }], ['POST', 'backups'], ['GET', 'audit']]) assert.equal((await anna.at('north')(method, url, body)).status, 403, url);
  assert.ok(north.app.store.log({ limit: 50 }).some((x) => x.user === 'anna (server)' && x.action === 'Created group'));

  // A change counts right away, and the log of the organization shows it.
  const change = (organizations) => s.admin('PATCH', `users/${made.id}`, { organizations });
  assert.equal((await change({ [south.id]: { admin: true } })).status, 200);
  assert.equal((await anna.at('south')('GET', 'settings')).status, 200);
  assert.equal((await change({ [south.id]: null })).status, 200);
  assert.equal((await anna.at('south')('GET', 'overview')).status, 401);
  assert.equal((await anna.at('north')('GET', 'overview')).status, 200, 'what is not mentioned stays');
  assert.deepEqual(south.app.store.log({ limit: 50 }).filter((x) => x.user === 'admin (server)').map((x) => [x.action, x.target]).reverse(),
    [['Gave a user of the server access', 'anna (server)'], ['Changed the access of a user of the server', 'anna (server)'], ['Took away the access of a user of the server', 'anna (server)']]);
  for (const bad of [{ [west.id]: { admin: 'yes' } }, { [west.id]: { permissions: ['all'] } }, [], 'x']) assert.equal((await change(bad)).status, 400);
  assert.equal((await change({ nothing: MANAGER })).status, 404);
});

const audit = (o, action) => o.app.store.log({ limit: 50 }).filter((x) => x.action === action && x.target === 'anna (server)').length;
const GAVE = 'Gave a user of the server access', TOOK = 'Took away the access of a user of the server', CHANGED = 'Changed the access of a user of the server';

test('access to all organizations, also those that come later, with exceptions', async (t) => {
  const s = await start(t);
  const north = await s.organization('north'), south = await s.organization('south');
  const made = await s.user('anna', { [south.id]: { none: true } }, { everywhere: MANAGER });
  const anna = await s.login('anna');
  const status = async (name) => (await anna.at(name)('GET', 'overview')).status;
  const paths = async () => (await anna('GET', 'overview')).body.places.map((p) => p.path);
  assert.deepEqual([await status('north'), await status('south'), await paths()], [200, 401, ['/o/north']]);
  const west = await s.organization('west');
  assert.deepEqual([await status('west'), await paths()], [200, ['/o/north', '/o/west']]);
  assert.deepEqual([audit(north, GAVE), audit(south, GAVE), audit(west, GAVE)], [1, 0, 1]);
  assert.deepEqual((await s.admin('GET', 'organizations')).body.map((x) => x.central), [1, 0, 1]);

  // One of its own goes first, and a suspended organization hears about it when it opens.
  assert.equal((await s.admin('PATCH', `users/${made.id}`, { organizations: { [north.id]: { admin: true } } })).status, 200);
  assert.equal((await anna.at('north')('GET', 'overview')).body.me.admin, true);
  assert.equal((await s.admin('PATCH', `organizations/${west.id}`, { suspended: true })).status, 200);
  assert.equal((await s.admin('PATCH', `users/${made.id}`, { everywhere: null })).status, 200);
  assert.ok(!(await s.admin('GET', 'organizations')).text.includes('unlogged'));
  assert.equal((await s.admin('PATCH', `organizations/${west.id}`, { suspended: false })).status, 200);
  west.app = s.organizations.running.get(west.id);
  assert.deepEqual([await status('north'), await status('west'), audit(west, TOOK)], [200, 401, 1]);
  for (const everywhere of [{ admin: 'yes' }, 'all', { permissions: ['x'] }]) assert.equal((await s.admin('PATCH', `users/${made.id}`, { everywhere })).status, 400);
  assert.equal((await s.admin('PATCH', `users/${made.id}`, { everywhere: { role: 'nothing' } })).status, 404);

  // Somebody who does not manage the server cannot give it, or touch who has it.
  await s.user('chief', undefined, { admin: true });
  const chief = await s.login('chief');
  const plain = await s.user('bert');
  assert.equal((await chief('PATCH', `users/${plain.id}`, { everywhere: { admin: true } })).status, 403);
  await s.admin('PATCH', `users/${plain.id}`, { everywhere: MANAGER });
  assert.equal((await chief('PATCH', `users/${plain.id}`, { password: 'another-one-1' })).status, 403);
});

test('a role of the server counts in the organizations as well', async (t) => {
  const s = await start(t);
  const north = await s.organization('north');
  const role = (await s.admin('POST', 'roles', { name: 'Tablets', permissions: ['manage'] })).body;
  await s.user('anna', { [north.id]: { role: role.id } });
  const anna = await s.login('anna');
  const may = async () => (await anna.at('north')('POST', 'groups', { name: `G${Math.random()}` })).status;
  assert.equal(await may(), 200);
  await s.user('chief', undefined, { admin: true });
  const chief = await s.login('chief');
  assert.equal((await chief('PATCH', `roles/${role.id}`, { permissions: ['manage', 'remote'] })).status, 403, 'that would reach another organization');
  assert.equal((await s.admin('PATCH', `roles/${role.id}`, { permissions: ['control'] })).status, 200);
  assert.deepEqual([await may(), audit(north, CHANGED)], [403, 1]);
  assert.equal((await s.admin('DELETE', `roles/${role.id}`)).status, 409, 'in use');

  // An older backup does not make the role larger again.
  s.settings.save({ backup: { plain: true } });
  s.auth.getRole(role.id).permissions = ['manage'];
  const file = path.basename(s.backups.path(await s.backups.create()));
  s.auth.getRole(role.id).permissions = ['control'];
  assert.equal((await s.admin('POST', `backups/${file}/restore`, {})).status, 200);
  assert.deepEqual(s.auth.getRole(role.id).permissions, ['control']);
});

test('an administrator of the server can run an organization without users of its own', async (t) => {
  const s = await start(t);
  const north = await s.organization('north');
  assert.equal((await s.admin('GET', 'organizations')).body[0].managed, false);
  assert.equal((await s.admin.at('north')('GET', 'overview')).status, 401, 'managing the server alone gives no access');
  const me = (await s.admin('GET', 'overview')).body.me.id;
  assert.equal((await s.admin('PATCH', `users/${me}`, { organizations: { [north.id]: { admin: true } } })).status, 200);
  const here = s.admin.at('north');
  const o = (await here('GET', 'overview')).body;
  assert.deepEqual([o.me.admin, o.organizations, o.central.map((x) => x.username), o.users.length], [true, undefined, ['admin (server)'], 0]);
  assert.equal((await here('GET', 'organizations')).status, 404);
  const [x] = (await s.admin('GET', 'organizations')).body;
  assert.deepEqual([x.managed, x.central, x.users, x.waiting], [true, 1, 0, true]);

  // Its backup can be restored, although there is nobody in it.
  assert.equal((await here('PATCH', 'settings', { backup: { passphrase: 'a passphrase' } })).status, 200);
  const [b] = (await here('POST', 'backups')).body.backups;
  await s.tablet(north.app, 'Later');
  const r = await here('POST', `backups/${b.name}/restore`, { passphrase: 'a passphrase' });
  assert.equal(r.status, 200, r.text);
  const after = await here('GET', 'overview');
  assert.equal(after.status, 200, after.text);
  assert.deepEqual(names(after), []);
});

test('the account itself is always the one in the main organization', async (t) => {
  const s = await start(t);
  const north = await s.organization('north');
  const made = await s.user('anna', { [north.id]: { admin: true } });
  const anna = await s.login('anna'), here = anna.at('north');
  assert.equal((await here('PATCH', 'me', { language: 'nl' })).status, 200);
  assert.deepEqual([s.auth.get(made.id).language, (await here('GET', 'overview')).body.me.language], ['nl', 'nl']);
  assert.equal((await here('GET', 'me/security')).body.sessions.length, 1);

  // Sensitive actions ask again, and the confirmation counts for the same session.
  for (const x of s.auth.sessions.values()) x.provenAt = 0;
  assert.equal((await here('POST', 'users', { username: 'x2', password: PASSWORD })).body.needConfirm, true);
  assert.equal((await here('POST', 'me/confirm', { secret: 'wrong one' })).status, 400);
  assert.equal((await here('POST', 'me/confirm', { secret: PASSWORD })).status, 200);
  assert.equal((await here('POST', 'users', { username: 'x2', password: PASSWORD })).status, 200);

  // Two-factor authentication that the server requires counts here too, and can be set up from here.
  s.settings.save({ require2fa: true });
  assert.equal((await here('GET', 'overview')).body.mustSetup2fa, true);
  assert.equal((await here('GET', 'audit')).status, 403);
  const { secret } = (await here('POST', 'me/2fa/begin', { password: PASSWORD })).body;
  assert.equal((await here('POST', 'me/2fa/finish', { code: totp(secret, stepNow()) })).status, 200);
  assert.equal((await here('GET', 'audit')).status, 200);

  assert.equal((await here('POST', 'me/password', { current: PASSWORD, next: 'another one' })).status, 200);
  assert.equal((await here('POST', 'logout')).status, 200);
  assert.equal((await here('GET', 'overview')).status, 401);
  assert.equal((await anna('GET', 'overview')).status, 401);
});

test('open screens close as soon as the access or the session ends', async (t) => {
  const s = await start(t);
  const north = await s.organization('north');
  const made = await s.user('anna', { [north.id]: MANAGER });
  const other = await s.user('ben', { [north.id]: MANAGER });
  const anna = await s.login('anna'), ben = await s.login('ben');
  assert.equal(await s.socket(s.admin, 'north'), 401);
  assert.equal(await s.socket(anna, 'nowhere'), 401);
  const stays = await s.socket(ben, 'north');
  const ends = async (fn) => {
    const ws = await s.socket(anna, 'north');
    const closed = once(ws, 'close');
    assert.equal((await fn()).status, 200);
    assert.equal((await closed)[0], 4003);
  };
  await ends(() => s.admin('PATCH', `users/${made.id}`, { organizations: { [north.id]: { admin: true } } }));
  await ends(() => anna('POST', 'logout'));
  await anna('POST', 'login', { username: 'anna', password: PASSWORD });
  await ends(() => s.admin('DELETE', `users/${made.id}`));
  assert.equal(stays.readyState, WebSocket.OPEN);
  stays.terminate();
  assert.ok(north.app.store.log({ limit: 50 }).some((x) => x.action === 'Took away the access of a user of the server'));
  assert.ok(other);
});

test('only who manages the server reaches the server and the accounts that go further', async (t) => {
  const s = await start(t);
  const north = await s.organization('north');
  const central = await s.user('anna', { [north.id]: { admin: true } });
  const local = await s.user('boss', undefined, { admin: true });
  const invited = (await s.admin('POST', 'users', { username: 'new', invite: 'link', organizations: { [north.id]: MANAGER } })).body;
  const root0 = s.auth.users.find((u) => u.username === 'admin').id;
  const boss = await s.login('boss');
  const o = (await boss('GET', 'overview')).body;
  assert.deepEqual([o.me.admin, o.organizations, o.others], [true, undefined, undefined]);
  for (const [method, url, body] of [
    ['GET', 'organizations'], ['POST', 'organizations', { name: 'x', code: 'xxx' }], ['PATCH', `organizations/${north.id}`, { suspended: true }], ['DELETE', `organizations/${north.id}`, {}], ['POST', `organizations/${north.id}/invite`],
    ['GET', 'settings'], ['PATCH', 'settings', { language: 'nl' }], ['POST', 'settings/testmail', {}], ['POST', 'settings/testoidc', {}], ['POST', 'backups'], ['GET', 'backups/x.backup'], ['DELETE', 'backups/x.backup'], ['POST', 'backups/x.backup/restore', {}], ['PUT', 'restore', Buffer.from('x')],
    ['PATCH', `users/${central.id}`, { password: 'taken over' }], ['PATCH', `users/${central.id}`, { reset2fa: true }], ['DELETE', `users/${central.id}`], ['PATCH', `users/${root0}`, { password: 'taken over' }], ['DELETE', `users/${root0}`],
    ['POST', `users/${invited.id}/invite`, { how: 'link' }], ['DELETE', `users/${invited.id}/invite`],
    ['PATCH', `users/${local.id}`, { server: true }], ['PATCH', `users/${local.id}`, { organizations: { [north.id]: { admin: true } } }],
    ['POST', 'users', { username: 'x2', password: PASSWORD, admin: true, server: true }], ['POST', 'users', { username: 'x2', password: PASSWORD, organizations: {} }],
  ]) assert.equal((await boss(method, url, body)).status, 403, `${method} ${url} ${JSON.stringify(body)}`);
  assert.equal((await boss('POST', 'users', { username: 'x2', password: PASSWORD, admin: true })).status, 200, 'the rest still works');
  assert.ok(!s.auth.users.some((u) => u.username === 'x2' && u.server));

  // An administrator of another organization cannot get anything outside of it.
  const inside = (await s.login('anna')).at('north');
  const y = await inside('POST', 'users', { username: 'y2', password: PASSWORD, admin: true, server: true, organizations: { [north.id]: { admin: true } } });
  assert.deepEqual([y.status, y.body.server, y.body.organizations], [200, undefined, undefined]);
  assert.equal((await inside('PATCH', `users/${central.id}`, { password: 'taken over' })).status, 404);

  // There is always somebody left, and the right needs an administrator.
  const patch = (id, body) => s.admin('PATCH', `users/${id}`, body).then((r) => r.status);
  assert.deepEqual([await patch(root0, { server: false }), await patch(root0, { admin: false })], [409, 409]);
  assert.equal(await patch(central.id, { server: true }), 400);
  assert.equal(await patch(local.id, { server: true }), 200);
  assert.equal((await boss('GET', 'settings')).status, 200);
  assert.equal(await patch(local.id, { admin: false }), 200);
  assert.equal(s.auth.get(local.id).server, undefined);
});

test('an address of an organization that is not there tells nothing', async (t) => {
  const s = await start(t);
  const north = await s.organization('north');
  const token = (await s.admin('POST', 'tokens', { name: 'x', days: 1, permissions: ['config'], devices: 'all' })).body.token;
  const bearer = { authorization: `Bearer ${token}` };
  const ask = async (name, b = s.browser()) => {
    const out = [];
    for (const [method, url, body, headers] of [['GET', 'overview'], ['GET', 'setup'], ['GET', 'login/oidc'], ['GET', 'me/security'], ['POST', 'logout'], ['POST', 'setup/finish'], ['GET', 'organizations'], ['POST', 'login', { username: 'admin', password: PASSWORD }], ['POST', 'login/invite', { code: 'x', password: PASSWORD }], ['GET', 'devices', undefined, bearer]]) {
      const r = await b.at(name)(method, url, body, headers);
      out.push([method, url, r.status, r.body]);
    }
    return out;
  };
  const real = await ask('north');
  assert.deepEqual(await ask('nowhere'), real);
  assert.deepEqual(await ask('nowhere', s.admin), await ask('north', s.admin), 'also for somebody who is logged in to the server');
  assert.deepEqual(real.map((x) => x[2]), [401, 200, 200, 401, 401, 401, 401, 401, 403, 401]);
  await s.admin('PATCH', `organizations/${north.id}`, { suspended: true });
  assert.deepEqual(await ask('north'), real);
});

test('logging in at the address of an organization, with an account of its own or of the server', async (t) => {
  const s = await start(t);
  const [north, south] = [await s.organization('north'), await s.organization('south')];
  await s.user('anna', { [north.id]: MANAGER });
  await s.user('ben', { [north.id]: MANAGER, [south.id]: MANAGER }, { devices: 'all' });
  await north.app.auth.create({ username: 'ben', password: 'local-password', devices: 'all' });
  await north.app.auth.create({ username: 'local', password: 'local-password', devices: 'all' });
  const at = async (name, username, password = PASSWORD) => {
    const b = s.browser();
    const r = await b.at(name)('POST', 'login', { username, password });
    return { b, status: r.status, body: r.body, cookies: [r.headers['set-cookie']].flat().join() };
  };
  const anna = await at('north', ' Anna');
  assert.equal(anna.status, 200);
  assert.match(anna.cookies, /mdm_known=[^,]*Path=\/o\/north\/api\/login/);
  const o = (await anna.b.at('north')('GET', 'overview')).body;
  assert.deepEqual([o.me.username, o.organization, o.places], ['anna (server)', { name: 'The north', path: '/o/north' }, [{ name: 'The north', path: '/o/north' }]]);
  assert.deepEqual((await anna.b('GET', 'overview')).body.places, o.places, 'the same account at the address of the server');
  assert.ok(s.store.log({ limit: 9 }).some((x) => x.user === 'anna' && x.action === 'Logged in'));

  // Without access the answer is that for an unknown user.
  const [none, unknown, nowhere] = [await at('south', 'anna'), await at('south', 'nobody'), await at('nowhere', 'anna')];
  assert.deepEqual([none.status, none.body, nowhere.body], [401, unknown.body, unknown.body]);

  // The user of the organization goes first.
  assert.equal((await at('north', 'ben')).status, 401);
  const local = await at('north', 'ben', 'local-password');
  const mine = (await local.b.at('north')('GET', 'overview')).body;
  assert.deepEqual([mine.me.username, mine.places], ['ben', []]);
  assert.deepEqual((await (await at('south', 'ben')).b.at('south')('GET', 'overview')).body.places.map((p) => p.path), ['', '/o/north', '/o/south']);

  // At an address of its own as well, including the account.
  await s.admin('PATCH', `organizations/${north.id}`, { host: 'north.example.com' });
  const b = s.browser(), host = { host: 'north.example.com' };
  assert.equal((await b('POST', 'login', { username: 'anna', password: PASSWORD }, host)).status, 200);
  const there = (await b('GET', 'overview', undefined, host)).body;
  assert.deepEqual([there.me.username, there.organization.path, there.places], ['anna (server)', '', []]);
  assert.equal((await b('GET', 'me/security', undefined, host)).body.sessions.length, 2);
});

test('the page at every address of an organization is the same', async (t) => {
  const s = await start(t);
  const page = async (url, headers) => {
    const r = await s.raw('GET', url, { headers });
    const clean = (x) => x.replace(/nonce-[^']+/g, '').replace(/nonce="[^"]*"/g, '');
    return [r.status, clean(r.headers['content-security-policy']), clean(r.text)];
  };
  const before = await page('/o/north/');
  assert.equal((await s.browser().at('north')('POST', 'login', { username: 'admin', password: PASSWORD })).status, 401, 'also without any organization');
  const north = await s.organization('north');
  assert.deepEqual(await page('/o/north/'), before);
  north.app.settings.save({ location: { map: true } });
  const real = await page('/o/north/');
  assert.match(real[1], /openstreetmap/);
  assert.deepEqual(await page('/o/nowhere'), real);
  assert.deepEqual(await page('/o/nowhere/', { cookie: s.admin.cookie() }), real);
  assert.doesNotMatch((await page('/'))[1], /openstreetmap/);
  assert.equal(north.app.settings.page, '');
  s.settings.save({ httpsUrl: 'https://tablora.example.com' });
  assert.deepEqual([s.settings.page, north.app.settings.page], ['https://tablora.example.com', 'https://tablora.example.com/o/north']);
});

test('access ends with the organization, and does not come back from a backup', async (t) => {
  const s = await start(t);
  const [north, south] = [await s.organization('north'), await s.organization('south')];
  const made = await s.user('anna', { [north.id]: MANAGER, [south.id]: MANAGER });
  const gone = await s.user('ben', { [north.id]: MANAGER });
  await s.admin('PATCH', 'settings', { backup: { passphrase: 'a passphrase' } });
  const [b] = (await s.admin('POST', 'backups')).body.backups;
  assert.equal((await s.admin('PATCH', `users/${made.id}`, { organizations: { [north.id]: null } })).status, 200);
  assert.equal((await s.admin('DELETE', `users/${gone.id}`)).status, 200);
  const r = await s.admin('POST', `backups/${b.name}/restore`, { passphrase: 'a passphrase' });
  assert.equal(r.status, 200, r.text);
  const access = (name) => s.auth.users.find((u) => u.username === name).organizations;
  assert.deepEqual([Object.keys(access('anna')), access('ben')], [[south.id], undefined]);

  const admin = await s.login('admin');
  await admin('PATCH', `organizations/${south.id}`, { suspended: true });
  assert.equal((await admin('PATCH', `users/${made.id}`, { organizations: { [south.id]: { admin: true } } })).status, 409, 'its log could not show it');
  assert.equal((await admin('DELETE', `organizations/${south.id}`, { name: 'The south', backup: false })).status, 200);
  assert.equal(access('anna'), undefined);
});

test('administrators from before this version keep managing the server', async (t) => {
  const s = await start(t);
  await s.user('boss', undefined, { admin: true });
  await s.user('kid');
  for (const u of s.auth.users) delete u.server;
  s.store.flush();
  await s.stop();
  const again = await start(t, s.dataDir);
  assert.deepEqual(again.auth.users.map((u) => [u.username, !!u.server]).sort(), [['admin', true], ['boss', true], ['kid', false]]);
});
