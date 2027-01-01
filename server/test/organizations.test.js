import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import WebSocket from 'ws';
import { Aedes } from 'aedes';
import { createApp } from '../src/app.js';
import { ordinary } from '../src/database.js';
import { isPublic } from '../src/network.js';
import { Store } from '../src/store.js';
import { Vault } from '../src/vault.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
const tmp = () => fs.mkdtempSync(path.join(root, 'x'));
const until = async (f, what) => { for (let i = 0; i < 400; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what || f}`); };
const PASSWORD = 'secret123';

async function start(t, options = {}) {
  const dataDir = options.dataDir || tmp();
  const a = await createApp({ dataDir, adminPassword: PASSWORD, allowHttp: true, mailDelay: 10, ...options });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const { port } = a.server.address();
  const base = `http://127.0.0.1:${port}`;
  /** A request with every header as it is; fetch does not allow another Host. */
  const raw = (method, url, { headers, body } = {}) => new Promise((resolve, reject) => {
    const data = body && (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
    const req = http.request(`${base}${url}`, { method, headers: { ...headers, 'content-length': data?.length ?? 0 } }, async (res) => {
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
  /** A browser: remembers its cookies. `organization` is what was filled in on the login page. */
  const browser = ({ organization, host } = {}) => {
    const jar = new Map();
    const api = async (method, url, body, headers) => {
      const r = await raw(method, `/api/${url}`, { body, headers: { 'X-MDM': '1', 'content-type': 'application/json', cookie: api.cookie, ...(organization && { 'X-Organization': organization }), ...(host && { host }), ...headers } });
      for (const c of r.headers['set-cookie'] || []) jar.set(...c.split(';')[0].split(/=(.*)/s));
      return r;
    };
    return Object.defineProperty(api, 'cookie', { get: () => [...jar].map((x) => x.join('=')).join('; ') });
  };
  const admin = browser();
  if (!options.dataDir) assert.equal((await admin('POST', 'login', { username: 'admin', password: PASSWORD })).status, 200);
  /** An organization with an administrator who is logged in. */
  const organization = async (code, more) => {
    const made = await admin('POST', 'organizations', { name: `The ${code}`, code, ...more });
    assert.equal(made.status, 200, made.text);
    const [, , id, secret] = made.body.hash.split('/');
    const api = browser({ organization: id });
    assert.equal((await api('POST', 'setup', { username: 'admin', password: `${PASSWORD}-${code}`, code: secret })).status, 200);
    const app = () => a.organizations.running.get(id);
    return { id, code, secret, api, get app() { return app(); }, tablet: (name) => tablet(app(), name) };
  };
  const tablet = async (app, name = 'Kitchen') => {
    const code = await app.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const r = await raw('POST', '/device/enroll', { headers: { 'content-type': 'application/json' }, body: { token: code.token, name } });
    assert.equal(r.status, 200, r.text);
    return { id: r.body.deviceId, token: r.body.deviceToken, authorization: `Bearer ${r.body.deviceId}:${r.body.deviceToken}` };
  };
  const connect = async ({ authorization }) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/device/ws`, { headers: { authorization } });
    ws.seen = [];
    ws.on('message', (m) => {
      const { id, cmd } = JSON.parse(m);
      ws.seen.push(cmd);
      if (id) ws.send(JSON.stringify({ type: 'result', id, ok: true }));
    });
    await once(ws, 'open');
    return ws;
  };
  const stop = async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  t.after(() => a.server.listening && stop());
  return { ...a, dataDir, base, port, raw, browser, admin, organization, tablet: (name) => tablet(a, name), connect, stop };
}
const json = { 'content-type': 'application/json' };
const refusedSocket = async (url, headers) => {
  const ws = new WebSocket(url, { headers });
  return new Promise((r) => { ws.on('open', () => { ws.terminate(); r(null); }); ws.on('unexpected-response', (q, res) => { r(res.statusCode); ws.terminate(); }); ws.on('error', () => {}); });
};

test('one organization: nothing is different', async (t) => {
  const s = await start(t);
  assert.deepEqual((await s.admin('GET', 'setup')).body, { needed: false, allowed: true });
  assert.deepEqual((await s.admin('GET', 'organizations')).body, []);
  assert.ok(!('organization' in (await s.admin('GET', 'overview')).body));
  assert.ok(!fs.existsSync(path.join(s.dataDir, 'orgs')));
  assert.equal(s.store.data.organizations, undefined);
  // Whoever asks for another one gets the answer of a wrong password, and that does not work with the right one either.
  assert.equal((await s.browser({ organization: 'north' })('POST', 'login', { username: 'admin', password: PASSWORD })).status, 200, 'without others the name is not looked at');
});

test('making one: a link for the first administrator, that works once', async (t) => {
  const s = await start(t);
  for (const bad of [{}, { name: 'x' }, { name: 'North', code: 'a' }, { name: 'North', code: '0123456789ab' }, { name: 'North', code: 'north', host: '10.0.0.1' }, { name: 'North', code: 'north', host: 'localhost' }, { name: 'North', code: 'north', quota: 0 }]) {
    assert.equal((await s.admin('POST', 'organizations', bad)).status, 400, JSON.stringify(bad));
  }
  assert.deepEqual([s.organizations.list, fs.existsSync(path.join(s.dataDir, 'orgs'))], [[], false], 'nothing is left of an attempt');
  const made = (await s.admin('POST', 'organizations', { name: 'North', code: 'north' })).body;
  const [, , id, code] = made.hash.split('/');
  assert.ok(!JSON.stringify(s.store.data.organizations).includes(code), 'only a hash is kept');
  assert.equal((await s.admin('POST', 'organizations', { name: 'north', code: 'other' })).status, 409);
  assert.deepEqual((await s.admin('GET', 'setup')).body, { needed: false, allowed: true, organizations: true });
  const join = s.browser({ organization: id });
  assert.equal((await join('GET', 'setup')).body.needed, false, 'does not tell that it is new');
  const me = { username: 'boss', password: 'long enough' };
  for (const wrong of [undefined, '', 'x', s.auth.setupCode]) assert.equal((await join('POST', 'setup', { ...me, code: wrong })).status, 403);
  assert.equal((await s.browser()('POST', 'setup', { ...me, code })).status, 409, 'not for the main one');
  assert.deepEqual((await join('POST', 'setup/check', { code })).body, { ok: true, name: 'North', code: 'north' });
  // A new link takes the place of the old one.
  const next = (await s.admin('POST', `organizations/${id}/invite`)).body.hash.split('/')[3];
  s.organizations.running.get(id).auth.byAddress.keys.clear();
  assert.equal((await join('POST', 'setup', { ...me, code })).status, 403);
  s.organizations.get(id).invite.until = 1;
  assert.equal((await join('POST', 'setup', { ...me, code: next })).status, 403, 'expired');
  s.organizations.get(id).invite.until = Date.now() + 1000;
  const both = await Promise.all([join('POST', 'setup', { ...me, code: next }), s.browser({ organization: id })('POST', 'setup', { ...me, username: 'thief', code: next })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await s.browser({ organization: id })('POST', 'setup', { ...me, code: next })).status, 403);
  assert.equal((await s.admin('POST', `organizations/${id}/invite`)).status, 409);
  const o = (await join('GET', 'overview')).body;
  assert.deepEqual([o.me.username, o.me.admin, o.organization, o.setup, o.organizations], ['boss', true, { name: 'North', path: '/o/north' }, true, undefined]);
  assert.equal((await s.browser()('POST', 'setup/finish')).status, 401);
  await join('POST', 'setup/finish', undefined, { 'X-Organization': '' });
  assert.equal((await join('GET', 'overview')).body.setup, undefined, 'by the session');
  assert.equal((await s.admin('GET', 'overview')).body.organizations, 1);
});

const DAY = 86400_000;
const lines = (app, text) => app.store.log().filter((x) => x.action.includes(text));

test('a limit on tablets', async (t) => {
  const s = await start(t);
  const a = await s.organization('north', { maxTablets: 2 });
  const code = await a.app.enrollments.create({ name: 'Hall', server: 'http://10.0.0.2:8080', maxUses: 5 }, 'test');
  const enroll = () => s.raw('POST', '/device/enroll', { headers: json, body: { token: code.token } });
  assert.deepEqual([(await enroll()).status, (await enroll()).status], [200, 200]);
  const full = await enroll();
  assert.deepEqual([full.status, full.body.error], [409, 'This organization can have at most 2 tablets']);
  assert.equal(a.app.enrollments.list[0].uses, 2, 'the code can still be used later');
  assert.equal((await a.api('POST', 'enrollments', { name: 'x', server: 'http://10.0.0.2:8080' })).status, 409);
  assert.equal((await s.admin('PATCH', `organizations/${a.id}`, { maxTablets: 1 })).status, 200, 'what is there stays');
  assert.equal(Object.keys(a.app.store.data.devices).length, 2);
  for (const maxTablets of [0, 1.5, '3']) assert.equal((await s.admin('PATCH', `organizations/${a.id}`, { maxTablets })).status, 400);
  await s.admin('PATCH', `organizations/${a.id}`, { maxTablets: 3 });
  assert.equal((await enroll()).status, 200);
  const { limits } = (await a.api('GET', 'about')).body;
  assert.deepEqual([limits.tablets, limits.maxTablets, limits.quota, limits.until], [3, 3, 10, null]);
  await s.tablet('Free'); // the main organization has no limit
  assert.equal((await s.admin('GET', 'about')).body.limits, undefined);
});

test('an end date: alerts before it, and then suspended', async (t) => {
  const s = await start(t);
  const now = Date.now();
  for (const until of [now - 1, 'x', 1.5]) assert.equal((await s.admin('POST', 'organizations', { name: 'x', code: 'xxx', until })).status, 400);
  const a = await s.organization('north', { until: now + 40 * DAY });
  const url = `organizations/${a.id}`, { app } = a;
  const count = () => [lines(app, 'this organization ends').length, lines(s, 'the organization {name} ends').length];
  const at = async (days) => { await s.organizations.tick(now + days * DAY); return count(); };
  assert.deepEqual([await at(0), await at(9), await at(11), await at(12), await at(33.5), await at(39.5), await at(39.6)], [[0, 0], [0, 0], [1, 1], [1, 1], [2, 2], [3, 3], [3, 3]]);
  // A later date starts over.
  await s.admin('PATCH', url, { until: now + 60 * DAY });
  assert.deepEqual([await at(20), await at(31)], [[3, 3], [4, 4]]);
  await s.organizations.tick(now + 60.1 * DAY);
  const view = async () => (await s.admin('GET', 'organizations')).body[0];
  assert.deepEqual([(await view()).state, s.organizations.running.has(a.id), lines(s, 'reached its end date').length], ['suspended', false, 1]);
  assert.equal((await view()).warned, undefined);
  await s.organizations.tick(now + 61 * DAY);
  assert.equal(lines(s, 'reached its end date').length, 1);
  // Opening again needs a later date.
  s.organizations.get(a.id).until = now - 1;
  assert.equal((await s.admin('PATCH', url, { suspended: false })).status, 400);
  assert.equal((await s.admin('PATCH', url, { name: 'Other name' })).status, 200);
  assert.equal((await s.admin('PATCH', url, { suspended: false, until: now + DAY })).status, 200);
  assert.equal((await view()).state, 'running');

  // It can also pass while the server is off.
  s.organizations.get(a.id).until = now - 1;
  s.store.flush();
  await s.stop();
  const again = await start(t, { dataDir: s.dataDir });
  assert.equal(again.organizations.running.has(a.id), false);
  assert.equal(again.organizations.get(a.id).suspended, true);
});

test('an alert before the storage is full', async (t) => {
  const s = await start(t);
  const a = await s.organization('north', { quota: 1 });
  const file = path.join(s.organizations.folder(a.id), 'big');
  const tick = async (percent, hours) => {
    fs.closeSync(fs.openSync(file, 'w'));
    fs.truncateSync(file, percent * 10 ** 7); // takes no real room on most disks
    await s.organizations.tick(Date.now() + hours * 3600_000);
    return [lines(a.app, 'storage of this organization').length, lines(s, 'storage of the organization').length];
  };
  assert.deepEqual([await tick(50, 2), await tick(83, 4), await tick(85, 6), await tick(78, 8), await tick(82, 10), await tick(97, 12)], [[0, 0], [1, 1], [1, 1], [1, 1], [1, 1], [2, 2]]);
  assert.deepEqual([await tick(20, 14), await tick(85, 16)], [[2, 2], [3, 3]], 'again after there was room');
  await s.admin('PATCH', `organizations/${a.id}`, { quota: null });
  assert.deepEqual(await tick(99, 18), [3, 3]);
});

test('starting with a copy of another organization', async (t) => {
  const s = await start(t);
  const { store } = s;
  const tablet = await s.tablet('Hall');
  await s.admin('POST', 'roles', { name: 'Desk', permissions: ['control'] });
  const group = (await s.admin('POST', 'groups', { name: 'Floor', devices: [tablet.id] })).body.id;
  for (const [id, name] of [['used', 'a.txt'], ['shown', 'b.png'], ['other', 'c.txt']]) {
    fs.writeFileSync(store.filePath({ id }), name);
    store.data.files.push({ id, name, size: name.length, sha256: 'x' });
  }
  store.data.scripts.push({ id: 's1', name: 'One', text: 'echo 1' }, { id: 's2', name: 'Two', text: 'echo 2' });
  const image = (await import('../src/schema.js')).SCHEMA.find((f) => f.type === 'image').key;
  store.data.profiles.push({ id: 'p1', name: 'Kiosk', config: { [image]: 'shown' }, groups: [group], except: [tablet.id], files: [{ fileId: 'used', path: 'x/a.txt' }], scripts: [{ scriptId: 's1', when: 'once' }], wifi: [{ ssid: 'Net', security: 'wpa2', password: 'wifi-pass-1', hidden: false }] });

  const a = await s.organization('north', { copy: { from: '', parts: ['profiles', 'groups', 'roles'] } });
  const { data } = a.app.store;
  const made = data.profiles.find((p) => p.name === 'Kiosk');
  assert.deepEqual([made.groups, made.except, made.wifi[0].password], [[group], undefined, 'wifi-pass-1']);
  assert.deepEqual([data.files.map((f) => f.id).sort(), data.scripts.map((x) => x.id)], [['shown', 'used'], ['s1']], 'only what the profiles use');
  assert.equal(fs.readFileSync(a.app.store.filePath({ id: 'used' }), 'utf8'), 'a.txt');
  assert.deepEqual([data.groups.map((g) => g.name), data.roles.map((r) => r.name), Object.keys(data.devices), data.users.length], [['Floor'], ['Desk'], [], 1]);
  assert.notEqual(data.roles[0].id, store.data.roles[0].id);
  // They have nothing to do with each other any more.
  assert.equal((await a.api('PATCH', 'profiles/p1', { name: 'Mine' })).status, 200);
  assert.equal(store.data.profiles.find((p) => p.id === 'p1').name, 'Kiosk');
  assert.ok(lines(a.app, 'copied profiles').length && lines(s, 'Copied profiles').length);
  await a.tablet('New');

  const b = await s.organization('south', { copy: { from: '', parts: ['profiles'] } });
  assert.deepEqual([b.app.store.data.profiles.find((p) => p.id === 'p1').groups, b.app.store.data.groups, b.app.store.data.roles], [undefined, [], []]);

  // Only from where this user is an administrator.
  const copy = { from: a.id, parts: ['profiles'] };
  const add = (more) => s.admin('POST', 'organizations', { name: 'East', code: 'east', copy, ...more });
  assert.equal((await add()).status, 403);
  assert.equal((await s.admin('GET', 'organizations')).body.find((x) => x.id === a.id).copy, false);
  assert.equal((await add({ copy: { from: '', parts: ['users'] } })).status, 400);
  s.auth.users[0].organizations = { [a.id]: { admin: false, permissions: ['manage'] } };
  assert.equal((await add()).status, 403);
  s.auth.users[0].organizations = { [a.id]: { admin: true, permissions: [] } };
  // Nothing is left of one that could not be made.
  const size = a.app.store.data.files[0].size;
  a.app.store.data.files[0].size = 2e9;
  assert.equal((await add({ quota: 1 })).status, 507);
  assert.deepEqual([s.organizations.list.length, s.organizations.running.size, fs.readdirSync(path.join(s.dataDir, 'orgs')).length], [2, 2, 2]);
  a.app.store.data.files[0].size = size;
  assert.equal((await add()).status, 200);
  assert.ok(s.organizations.running.get(s.organizations.list[2].id).store.data.profiles.some((p) => p.name === 'Mine'));
});

test('no credential of one organization works in another', async (t) => {
  const s = await start(t);
  const [a, b] = [await s.organization('north'), await s.organization('south')];
  const [ta, tb, tm] = [await a.tablet('A'), await b.tablet('B'), await s.tablet('M')];

  // Passwords and sessions.
  for (const [code, password, ok] of [['north', `${PASSWORD}-north`, 200], ['NORTH ', `${PASSWORD}-north`, 200], ['north', `${PASSWORD}-south`, 401], ['north', PASSWORD, 401], ['', `${PASSWORD}-north`, 401], ['west', PASSWORD, 401]]) {
    assert.equal((await s.browser({ organization: code })('POST', 'login', { username: 'admin', password })).status, ok, `${code} ${password}`);
  }
  const names = async (api) => (await api('GET', 'overview')).body.devices.map((d) => d.name);
  assert.deepEqual([await names(a.api), await names(b.api), await names(s.admin)], [['A'], ['B'], ['M']]);
  const pretend = await s.raw('GET', '/api/overview', { headers: { cookie: a.api.cookie, 'x-organization': 'south' } });
  assert.deepEqual(pretend.body.devices.map((d) => d.name), ['A'], 'the header only counts for logging in');

  // Tablets of one in the addresses of another.
  for (const [api, other] of [[a.api, tb], [a.api, tm], [s.admin, ta], [b.api, ta]]) {
    for (const [method, url, body] of [['GET', ''], ['PATCH', '', { name: 'x' }], ['DELETE', ''], ['GET', '/history'], ['GET', '/location?from=0&to=1'], ['POST', '/actions/reload', {}], ['POST', '/actions/wipe?queue=1', {}], ['POST', '/script', { text: 'id' }], ['GET', '/file?path=/x']]) {
      assert.equal((await api(method, `devices/${other.id}${url}`, body)).status, 404, `${method} ${url}`);
    }
  }

  // Users, tokens, profiles, codes, files and backups.
  const user = (await a.api('GET', 'overview')).body.me.id;
  const token = (await a.api('POST', 'tokens', { name: 'x', days: 1, permissions: ['config'], devices: 'all' })).body;
  const profile = (await a.api('POST', 'profiles', { name: 'Only A', config: {} })).body.id;
  const code = (await a.api('POST', 'enrollments', { name: 'x', server: 'http://10.0.0.2:8080' })).body.id;
  const file = (await a.api('PUT', 'files?name=a.txt', Buffer.from('hello'))).body.id;
  await a.api('PATCH', 'settings', { backup: { passphrase: 'passphrase of a' } });
  const [backup] = (await a.api('POST', 'backups')).body.backups;
  for (const [method, url, body] of [['PATCH', `users/${user}`, { password: 'taken over' }], ['DELETE', `users/${user}`], ['DELETE', `tokens/${token.id}`], ['PATCH', `profiles/${profile}`, { name: 'y' }], ['DELETE', `profiles/${profile}`], ['GET', `enrollments/${code}`], ['DELETE', `files/${file}`], ['GET', `backups/${backup.name}`], ['DELETE', `backups/${backup.name}`], ['POST', `backups/${backup.name}/restore`, { passphrase: 'passphrase of a' }]]) {
    for (const api of [b.api, s.admin]) assert.equal((await api(method, url, body)).status, 404, `${method} ${url}`);
  }
  await b.api('DELETE', `enrollments/${code}`);
  assert.equal((await a.api('GET', `enrollments/${code}`)).status, 200);
  assert.equal((await b.api('PATCH', `devices/${tb.id}`, { profileIds: [profile] })).status, 400, 'a profile of another');

  // API tokens: they lead to their own organization, whatever else is sent along.
  const bearer = (more) => s.raw('GET', '/api/devices', { headers: { authorization: `Bearer ${token.token}`, ...more } });
  for (const more of [{}, { cookie: b.api.cookie }, { 'x-organization': 'south' }]) assert.deepEqual((await bearer(more)).body.map((d) => d.name), ['A']);
  assert.equal((await s.raw('GET', `/api/devices/${tb.id}`, { headers: { authorization: `Bearer ${token.token}` } })).status, 404);
  assert.equal((await s.raw('GET', '/api/organizations', { headers: { authorization: `Bearer ${token.token}` } })).status, 403);

  // What tablets know.
  const ping = (authorization) => s.raw('GET', '/device/ping', { headers: { authorization } }).then((r) => [r.status, r.body.error]);
  for (const x of [ta, tb, tm]) assert.equal((await ping(x.authorization))[0], 200);
  for (const [id, secret] of [[ta.id, tb.token], [tm.id, ta.token], ['0'.repeat(12), ta.token]]) assert.deepEqual(await ping(`Bearer ${id}:${secret}`), [401, 'Unknown tablet']);
  const get = (url, x) => s.raw('GET', url, { headers: { authorization: x.authorization } });
  await a.api('PATCH', 'profiles/default', { name: 'Default', files: [{ fileId: file, path: 'a.txt' }] });
  assert.equal((await get(`/device/files/${file}`, ta)).text, 'hello');
  for (const x of [tb, tm]) assert.equal((await get(`/device/files/${file}`, x)).status, 404);

  // Only the main organization knows of the others.
  for (const api of [a.api, b.api]) {
    for (const [method, url] of [['GET', 'organizations'], ['POST', 'organizations'], ['PATCH', `organizations/${b.id}`], ['DELETE', `organizations/${a.id}`], ['POST', `organizations/${b.id}/invite`]]) assert.equal((await api(method, url, {})).status, 404);
  }
  const helper = await s.auth.create({ username: 'helper', password: PASSWORD, devices: 'all' });
  const other = s.browser();
  await other('POST', 'login', { username: helper.username, password: PASSWORD });
  assert.equal((await other('GET', 'organizations')).status, 403);
  const list = (await s.admin('GET', 'organizations')).body;
  assert.deepEqual(list.map((x) => [x.name, x.tablets, x.users, x.state]), [['The north', 1, 1, 'running'], ['The south', 1, 1, 'running']]);
  assert.ok(!/invite"|hash|passphrase/.test(JSON.stringify(list)));
});

test('a tablet logs in with its key, and downloads the app, in its own organization', async (t) => {
  const s = await start(t);
  const [a, b] = [await s.organization('north'), await s.organization('south')];
  const x = await a.tablet('A');
  const post = (url, body, headers) => s.raw('POST', url, { headers: { ...json, ...headers }, body });
  const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const signed = (purpose, id, nonce) => crypto.sign('sha256', Buffer.from(`${purpose}\n${id}\n${nonce}`), keys.privateKey).toString('base64');
  const first = (await post('/device/challenge', { id: x.id })).body;
  assert.equal(first.known, false);
  const key = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert.equal((await post('/device/key', { key, nonce: first.nonce, signature: signed('tablora-key', x.id, first.nonce) }, { authorization: x.authorization })).status, 200);
  const { nonce, known } = (await post('/Device/Challenge/', { id: x.id })).body;
  assert.equal(known, true);
  const session = await post('/device/session', { id: x.id, nonce, signature: signed('tablora-session', x.id, nonce) });
  assert.equal(session.status, 200);
  const ws = await s.connect({ authorization: `Bearer ${x.id}:${session.body.token}` });
  assert.ok(a.app.devices.conns.has(x.id) && !b.app.devices.conns.size && !s.devices.conns.size);
  assert.equal((await post('/device/challenge', { id: '0'.repeat(12) })).body.known, false);
  assert.equal((await post('/device/session', { id: '0'.repeat(12), nonce, signature: 'x' })).status, 401);
  assert.equal((await post('/device/enroll', { token: 'x' })).status, 401);
  assert.equal((await s.raw('POST', '/device/enroll', { headers: json, body: Buffer.from('{') })).status, 400);
  assert.equal((await s.raw('POST', '/device/enroll', { headers: json, body: Buffer.alloc(300_000, 'x') })).status, 413);

  // The QR code: every organization uploads its own app.
  const code = await a.app.enrollments.create({ name: 'x', server: 'http://10.0.0.2:8080' }, 'test');
  const { apkToken } = a.app.enrollments.list.at(-1);
  assert.equal(code.qr, null, 'the app of another organization does not count');
  const release = (app, text) => {
    const r = { id: `r-${text}`, package: 'nl.tablora.agent', versionCode: 1, versionName: '1', cert: 'x' };
    app.store.data.releases.push(r);
    fs.writeFileSync(app.store.apkPath(r), text);
    return r;
  };
  release(b.app, 'south');
  const download = () => s.raw('GET', `/enroll/${apkToken}/tablora.apk`);
  assert.equal((await download()).status, 404);
  const r = release(a.app, 'north');
  assert.equal((await download()).text, 'north');
  assert.equal((await s.raw('GET', '/enroll/x/tablora.apk')).status, 404);
  const apk = (id, authorization) => s.raw('GET', `/device/releases/${id}/apk`, { headers: { authorization } });
  const own = `Bearer ${x.id}:${session.body.token}`;
  assert.deepEqual([(await apk(r.id, own)).text, (await apk('r-south', own)).status], ['north', 404]);
  ws.terminate();
});

test('live updates, commands and the remote screen stay in their organization', async (t) => {
  const s = await start(t);
  const [a, b] = [await s.organization('north'), await s.organization('south')];
  const [ta, tb] = [await a.tablet('A'), await b.tablet('B')];
  const [wa, wb] = [await s.connect(ta), await s.connect(tb)];
  const screen = async (cookie) => {
    const ws = new WebSocket(`ws://127.0.0.1:${s.port}/api/ws`, { origin: s.base, headers: { cookie } });
    Object.assign(ws, { frames: [], news: [] });
    ws.on('message', (m, binary) => (binary ? ws.frames.push(m.toString()) : ws.news.push(JSON.parse(m))));
    await once(ws, 'open');
    return ws;
  };
  const [ua, ub, um] = [await screen(a.api.cookie), await screen(b.api.cookie), await screen(s.admin.cookie)];
  assert.equal(await refusedSocket(`ws://127.0.0.1:${s.port}/api/ws`, { cookie: a.api.cookie, origin: 'http://evil.test' }), 401);
  assert.equal(await refusedSocket(`ws://127.0.0.1:${s.port}/device/ws`, { authorization: `Bearer ${ta.id}:${tb.token}` }), 401);
  assert.equal(await refusedSocket(`ws://127.0.0.1:${s.port}/device/ws`, {}), 401);

  for (const ws of [ub, um]) ws.send(JSON.stringify({ type: 'watch', device: ta.id }));
  await until(() => ub.news.some((m) => m.type === 'error') && um.news.some((m) => m.type === 'error'), 'refused');
  assert.ok(!wa.seen.includes('screen.start'));
  ua.send(JSON.stringify({ type: 'watch', device: ta.id }));
  await until(() => wa.seen.includes('screen.start'), 'watching');
  wa.send(Buffer.from('picture of a'));
  wb.send(Buffer.from('picture of b'));
  await until(() => ua.frames.length, 'a frame');
  for (const ws of [ub, um]) ws.send(JSON.stringify({ type: 'input.tap', args: { x: 1, y: 1 } }));
  wa.send(JSON.stringify({ type: 'state', state: { battery: 41 } }));
  await until(() => ua.news.some((m) => m.device?.state.battery === 41), 'news');
  assert.deepEqual([ua.frames, ub.frames, um.frames], [['picture of a'], [], []]);
  assert.ok(![...ub.news, ...um.news].some((m) => m.device || m.id));
  assert.ok(!wa.seen.includes('input.tap'));

  // Suspending ends everything of that one, and nothing of the other.
  const closed = Promise.all([once(wa, 'close'), once(ua, 'close')]);
  assert.equal((await s.admin('PATCH', `organizations/${a.id}`, { suspended: true })).status, 200);
  await closed;
  assert.equal(await refusedSocket(`ws://127.0.0.1:${s.port}/device/ws`, { authorization: ta.authorization }), 401);
  const answer = async (id) => (await s.raw('GET', '/device/ping', { headers: { authorization: `Bearer ${id}:${ta.token}` } })).text;
  assert.equal(await answer(ta.id), await answer('0'.repeat(12)), 'the same answer as for an unknown tablet');
  assert.equal((await s.raw('POST', '/device/challenge', { headers: json, body: { id: ta.id } })).body.known, false);
  assert.equal((await a.api('GET', 'overview')).status, 401);
  const again = s.browser({ organization: 'north' });
  const [known, unknown] = [await again('POST', 'login', { username: 'admin', password: `${PASSWORD}-north` }), await s.browser({ organization: 'east' })('POST', 'login', { username: 'admin', password: `${PASSWORD}-north` })];
  assert.deepEqual([known.status, known.body], [unknown.status, unknown.body]);
  assert.deepEqual([wb.readyState, ub.readyState, um.readyState], [1, 1, 1]);
  assert.equal(s.organizations.view()[0].tablets, 1, 'still counted');
  // The id is still taken, so nobody else can get it in the meantime.
  assert.throws(() => s.organizations.others(b.id).check({ devices: { [ta.id]: { name: 'A' } } }), /already has these tablets: A/);

  assert.equal((await s.admin('PATCH', `organizations/${a.id}`, { suspended: false })).status, 200);
  assert.equal((await again('POST', 'login', { username: 'admin', password: `${PASSWORD}-north` })).status, 200);
  (await s.connect(ta)).terminate();
  assert.ok(a.app.store.log().some((x) => x.action.includes('suspended')), 'they can see that it happened');
  for (const ws of [ub, um, wb]) ws.terminate();
});

test('the server itself is out of reach for an organization', async (t) => {
  const s = await start(t, { tls: true });
  await s.admin('PATCH', 'settings', { httpsUrl: 'https://mdm.example.com:8443', httpUrl: 'http://mdm.example.com:8080', trustProxy: false, proxies: ['10.9.8.7'] });
  const a = await s.organization('north');
  for (const patch of [{ httpsUrl: 'https://evil.test' }, { httpUrl: 'http://evil.test' }, { trustProxy: true }, { proxies: [] }, { httpsOnly: true }, { names: ['x'] }, { certificate: null }, { certificate: { cert: 'x', key: 'y' } }]) {
    assert.ok([400, 403].includes((await a.api('PATCH', 'settings', patch)).status), JSON.stringify(patch));
  }
  const view = (await a.api('GET', 'settings')).text;
  assert.ok(!view.includes('10.9.8.7') && !view.includes('south'));
  assert.equal(JSON.parse(view).httpsUrl, 'https://mdm.example.com:8443');
  assert.equal((await a.api('GET', 'about')).body.node, undefined);
  // The QR code has the fingerprint of the certificate of the server.
  const code = (await a.api('POST', 'enrollments', { name: 'x', server: 'https://mdm.example.com:8443' })).body;
  assert.equal(code.pin, s.tls.pin);
  assert.deepEqual(fs.readdirSync(a.app.store.dir).filter((f) => f === 'tls'), []);
  // Their own settings do not change those of the server.
  await a.api('PATCH', 'settings', { language: 'de', log: { days: 3 } });
  assert.deepEqual([s.settings.all.language, s.settings.all.log.days, a.app.settings.all.language], ['en', 365, 'de']);
});

test('an own name for an organization', async (t) => {
  const s = await start(t, { tls: true });
  await s.admin('PATCH', 'settings', { httpsUrl: 'https://mdm.example.com:8443', httpUrl: 'http://mdm.example.com:8080' });
  for (const host of ['mdm.example.com', '127.0.0.1']) assert.equal((await s.admin('POST', 'organizations', { name: 'x', code: 'xxx', host })).status, 400);
  const a = await s.organization('north', { host: 'north.example.com' });
  const b = await s.organization('south');
  assert.equal((await s.admin('PATCH', `organizations/${b.id}`, { host: 'north.example.com' })).status, 409);
  assert.equal((await s.admin('PATCH', 'settings', { httpsUrl: 'https://north.example.com' })).status, 409);
  assert.equal(a.app.settings.all.httpsUrl, 'https://north.example.com:8443');
  assert.match(new crypto.X509Certificate(s.tls.context.cert).subjectAltName, /north\.example\.com/);
  const host = 'north.example.com:8443';
  const at = s.browser({ host });
  assert.equal((await at('POST', 'login', { username: 'admin', password: PASSWORD })).status, 401);
  assert.equal((await at('POST', 'login', { username: 'admin', password: `${PASSWORD}-north` })).status, 200, 'without filling in a name');
  assert.deepEqual((await at('GET', 'overview')).body.organization, { name: 'The north', path: '' });
  assert.deepEqual((await at('GET', 'setup')).body, { needed: false });
  // Sessions and names of others mean nothing here.
  for (const api of [s.admin, b.api]) assert.equal((await s.raw('GET', '/api/overview', { headers: { host, cookie: api.cookie } })).status, 401);
  assert.equal((await s.browser({ host, organization: 'south' })('POST', 'login', { username: 'admin', password: `${PASSWORD}-south` })).status, 401);
  const token = (await b.api('POST', 'tokens', { name: 'x', days: 1, permissions: [], devices: 'all' })).body.token;
  assert.equal((await s.raw('GET', '/api/devices', { headers: { host, authorization: `Bearer ${token}` } })).status, 401);
  await s.admin('PATCH', `organizations/${a.id}`, { suspended: true });
  assert.equal((await s.browser({ host })('POST', 'login', { username: 'admin', password: PASSWORD })).status, 401, 'never the main one');
});

test('passkeys and logging in through a provider end up in the right organization', async (t) => {
  const s = await start(t);
  await s.admin('PATCH', 'settings', { httpsUrl: 'https://mdm.example.com' });
  const [a, b] = [await s.organization('north'), await s.organization('south')];
  const origin = 'https://mdm.example.com';
  const made = (await a.api('POST', 'me/passkeys/options', undefined, { origin })).body;
  assert.deepEqual([made.rp.id, made.user.name], ['mdm.example.com', 'admin (The north)'], 'to tell them apart in the browser');
  const keys = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const flags = Buffer.concat([crypto.createHash('sha256').update('mdm.example.com').digest(), Buffer.from([5, 0, 0, 0, 0])]);
  const client = (type, challenge) => Buffer.from(JSON.stringify({ type, challenge, origin }));
  const id = 'passkey-of-north-1234';
  const added = await a.api('POST', 'me/passkeys', { credential: { id, response: { clientDataJSON: client('webauthn.create', made.challenge).toString('base64url'), authenticatorData: flags.toString('base64url'), publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') } } }, { origin });
  assert.equal(added.status, 200, added.text);
  const login = async (from, to, key = id) => {
    const { challenge } = (await s.browser({ organization: from })('POST', 'login/passkey/options', undefined, { origin })).body;
    const c = client('webauthn.get', challenge);
    const signature = crypto.sign('sha256', Buffer.concat([flags, crypto.createHash('sha256').update(c).digest()]), keys.privateKey).toString('base64url');
    const browser = s.browser({ organization: to });
    const r = await browser('POST', 'login/passkey', { credential: { id: key, response: { clientDataJSON: c.toString('base64url'), authenticatorData: flags.toString('base64url'), signature } } });
    return [r.status, r.status === 200 ? (await browser('GET', 'overview')).body.organization?.name : null];
  };
  assert.deepEqual(await login('north', 'north'), [200, 'The north']);
  for (const [from, to] of [['south', 'south'], ['north', 'south'], ['south', 'north'], ['', ''], ['', 'north'], ['west', 'west']]) assert.deepEqual(await login(from, to), [400, null], `${from} ${to}`);

  // An account of the server: only where it has access, and with a request of that same organization.
  const key = 'passkey-of-the-server', [user] = s.auth.users;
  user.passkeys = [{ ...a.app.auth.users[0].passkeys[0], id: key }];
  user.organizations = { [a.id]: { admin: true, permissions: [] } };
  assert.deepEqual(await login('north', 'north', key), [200, undefined]);
  for (const [from, to] of [['south', 'south'], ['south', 'north'], ['', 'north'], ['north', '']]) assert.deepEqual(await login(from, to, key), [400, null], `${from} ${to}`);
  user.passkeys = [];

  // The provider: the cookie of the browser that started decides, not what somebody fills in.
  const flow = (app, value) => app.oidc.flows.set(value, { purpose: 'login', at: Date.now(), state: `state-${value}` });
  flow(a.app, 'flow-a');
  flow(b.app, 'flow-b');
  const back = (cookie, state) => s.raw('GET', `/api/login/oidc/callback?state=${state}&code=x`, { headers: { cookie: `__Host-mdm_oidc=${cookie}`, 'x-organization': 'south' } });
  await back('flow-a', 'state-flow-b');
  assert.ok(a.app.oidc.flows.get('flow-a').state && b.app.oidc.flows.get('flow-b').state, 'nothing happened');
  await back('flow-a', 'state-flow-a');
  assert.ok(!a.app.oidc.flows.get('flow-a').state && b.app.oidc.flows.get('flow-b').state && !s.oidc.flows.size);
  const result = (cookie) => s.raw('GET', '/api/login/oidc/result', { headers: { cookie: `__Host-mdm_oidc=${cookie}` } });
  assert.equal((await result('flow-a')).body.purpose, 'login');
  assert.ok(b.app.oidc.flows.has('flow-b'));
});

test('restoring: only into itself, and never with tablets or codes of another', async (t) => {
  const s = await start(t);
  const [a, b] = [await s.organization('north'), await s.organization('south')];
  const pass = (api, passphrase) => api('PATCH', 'settings', { backup: { passphrase } });
  await pass(a.api, 'passphrase a');
  await pass(b.api, 'passphrase b');
  await pass(s.admin, 'passphrase m');
  const ta = await a.tablet('A');
  const tm = await s.tablet('M');
  const code = await a.app.enrollments.create({ name: 'open', server: 'http://10.0.0.2:8080' }, 'test');
  const make = async (app) => app.backups.path(await app.backups.create());
  const [fa, fm] = [await make(a.app), await make(s)];
  assert.ok(fa.includes(path.join('backups', 'orgs', a.id)) && !fm.includes('orgs'), 'every organization has its own folder');
  assert.deepEqual((await s.admin('GET', 'settings')).body.backups.map((x) => x.name), [path.basename(fm)], 'the main one does not see the others');

  const upload = (api, file, passphrase) => api('PUT', 'restore', fs.readFileSync(file), { 'x-passphrase': encodeURIComponent(passphrase) });
  assert.equal((await upload(b.api, fa, 'passphrase b')).status, 400);
  const taken = await upload(b.api, fa, 'passphrase a');
  assert.deepEqual([taken.status, taken.body.params], [409, { names: 'A' }]);
  assert.equal((await upload(b.api, fm, 'passphrase m')).status, 409);
  assert.equal((await upload(s.admin, fa, 'passphrase a')).status, 409, 'not in the main one either');
  assert.deepEqual([Object.keys(b.app.store.data.devices), Object.keys(s.store.data.devices)], [[], [tm.id]]);

  // When the tablet is gone there it is possible. The open code of the other still belongs to the other.
  const more = await s.organization('west');
  await pass(more.api, 'passphrase w');
  a.app.devices.remove(ta.id);
  assert.equal((await upload(more.api, fa, 'passphrase a')).status, 200);
  assert.deepEqual([Object.keys(more.app.store.data.devices), more.app.enrollments.list.length], [[ta.id], 0]);
  assert.equal((await s.raw('POST', '/device/enroll', { headers: json, body: { token: code.token } })).status, 200);
  assert.equal(Object.keys(a.app.store.data.devices).length, 1);
  assert.equal((await s.raw('GET', '/device/ping', { headers: { authorization: ta.authorization } })).status, 200, 'the tablet goes along');

  // The main one: the others stay as they are, also those that were made after the backup.
  const east = await s.organization('east');
  assert.equal((await upload(s.admin, fm, 'passphrase m')).status, 200);
  assert.deepEqual(s.organizations.list.map((x) => x.code), ['north', 'south', 'west', 'east']);
  assert.equal((await east.api('GET', 'overview')).status, 200, 'and nobody there notices');

  await s.admin('POST', 'login', { username: 'admin', password: PASSWORD });
  // On a new server the others are not in it, and that is not hidden.
  const fresh = await start(t);
  assert.equal((await fresh.admin('PUT', 'restore', fs.readFileSync(fm), { 'x-passphrase': 'passphrase%20m' })).status, 200);
  assert.deepEqual(fresh.organizations.list, []);
  assert.deepEqual(fresh.store.log().filter((x) => x.action.startsWith('Organization was not restored')).map((x) => x.target).sort(), ['The north', 'The south', 'The west'].slice(0, 2));
  await fresh.admin('POST', 'login', { username: 'admin', password: PASSWORD });
  // And a backup of the main one gives an organization no organizations.
  const inside = await fresh.organization('inside');
  fresh.devices.remove(tm.id);
  assert.equal((await inside.api('PUT', 'restore', fs.readFileSync(fm), { 'x-passphrase': 'passphrase%20m' })).status, 200);
  assert.equal(inside.app.store.data.organizations, undefined);
});

/** A backup as an attacker can make it: any database. */
function crafted(make, json) {
  const file = path.join(tmp(), 'x.db');
  const store = new Store(path.dirname(file));
  store.data.users.push({ id: 'u', username: 'admin', password: 'x:y', admin: true, devices: 'all', permissions: [] });
  Object.assign(store.data, json);
  store.close();
  const real = path.join(path.dirname(file), 'tablora.db');
  if (make) {
    const db = new DatabaseSync(real);
    db.exec(make);
    db.close();
  }
  const data = fs.readFileSync(real);
  return Buffer.concat([Buffer.from('TABLORA-BACKUP 1 {}\n'), zlib.gzipSync(Buffer.concat([Buffer.from(`${JSON.stringify({ name: 'tablora.db', size: data.length })}\n`), data, Buffer.from('{"end":true}\n')]))]);
}

test('a backup that was made to do harm is refused', async (t) => {
  const s = await start(t);
  const a = await s.organization('north');
  const forever = 'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r) SELECT';
  const put = (body) => a.api('PUT', 'restore', body, {});
  for (const [name, sql] of [
    ['a view that never ends', `DROP TABLE audit; CREATE VIEW audit AS ${forever} n AS id, n AS at, 'x' AS user, 'x' AS action, 'x' AS target, NULL AS params FROM r`],
    ['another one', `DROP TABLE measurements; CREATE VIEW measurements AS ${forever} 'x' AS device, n AS at FROM r`],
    ['a trigger', 'CREATE TRIGGER x AFTER INSERT ON audit BEGIN DELETE FROM users; END'],
    ['a calculated column', 'CREATE TABLE extra (a INTEGER, b GENERATED ALWAYS AS (length(hex(zeroblob(500000000)))))'],
    ['a check', 'DROP TABLE locations; CREATE TABLE locations (device TEXT CHECK (length(hex(zeroblob(500000000))) > 0))'],
    ['too much', "INSERT INTO state VALUES ('big', json_quote(hex(zeroblob(40000000))))"],
  ]) assert.equal((await put(crafted(sql))).status, 400, name);
  assert.equal(ordinary(path.join(s.dataDir, 'tablora.db')), true);
  assert.equal((await a.api('GET', 'overview')).status, 200, 'nothing changed');

  // Settings that would be refused in the form are left out, and so are those of the server.
  const r = await put(crafted(null, { version: 8, system: { httpsUrl: 'https://evil.test', proxies: ['0.0.0.0/0'], trustProxy: true, language: 'nl', webhook: { url: 'file:///etc/passwd', enabled: true }, mqtt: { port: 'x', host: 'ok.example.com' }, log: 5, nonsense: 1 } }));
  assert.equal(r.status, 200, r.text);
  const { all } = a.app.settings;
  assert.deepEqual([all.httpsUrl, all.trustProxy, all.proxies, all.language, all.webhook.url, all.mqtt.port, all.mqtt.host, all.log.days, all.nonsense], ['', false, [], 'nl', '', 1883, 'ok.example.com', 365, undefined]);
});

test('storage: an organization cannot fill the disk of the others', async (t) => {
  const s = await start(t);
  const a = await s.organization('north', { quota: 1 });
  const full = path.join(a.app.store.fileDir, 'large');
  fs.closeSync(fs.openSync(full, 'w'));
  fs.truncateSync(full, 1000 ** 3 - 200_000);
  const put = (n) => a.api('PUT', 'files?name=x.bin', Buffer.alloc(n, 1));
  const before = fs.readdirSync(a.app.store.fileDir);
  const r = await put(5_000_000);
  assert.deepEqual([r.status, r.body.params], [507, { max: 1 }]);
  // Without saying how large it is.
  const stream = (n) => new Promise((done) => {
    const req = http.request(`${s.base}/api/files?name=x.bin`, { agent: false, method: 'PUT', headers: { 'X-MDM': '1', cookie: a.api.cookie, 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); done(res.statusCode); });
    req.on('error', () => done('broken off'));
    req.end(Buffer.alloc(n, 1));
  });
  assert.notEqual(await stream(5_000_000), 200);
  await until(() => fs.readdirSync(a.app.store.fileDir).length === before.length, 'cleaned up');
  assert.deepEqual(fs.readdirSync(a.app.store.fileDir), before, 'nothing of it stays');
  assert.equal((await put(1000)).status, 200);
  assert.equal((await a.api('PUT', 'releases', Buffer.alloc(5_000_000, 1))).status, 507);
  fs.truncateSync(full, 2.5 * 1000 ** 3);
  assert.equal((await a.api('PUT', 'restore', Buffer.alloc(1000), {})).status, 507);
  await a.api('PATCH', 'settings', { backup: { passphrase: 'long enough' } });
  assert.equal((await a.api('POST', 'backups')).status, 507);
  assert.deepEqual(fs.readdirSync(a.app.backups.dir), []);
  assert.equal((await s.admin('PUT', 'files?name=x.bin', Buffer.alloc(5_000_000))).status, 200, 'the others go on');
  assert.equal((await s.admin('PATCH', `organizations/${a.id}`, { quota: null })).status, 200);
  assert.equal((await put(5_000_000)).status, 200);
});

test('connections of an organization stay out of the network of the server', async (t) => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '169.254.169.254', '0.0.0.0', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fe80::1', 'fd00::1', '64:ff9b::7f00:1', '2002:7f00:1::', '224.0.0.1', '255.255.255.255', 'x', '']) assert.equal(isPublic(ip), false, ip);
  for (const ip of ['8.8.8.8', '2606:4700::1111']) assert.equal(isPublic(ip), true, ip);
  let hits = 0;
  const target = http.createServer((req, res) => { hits++; res.end(); }).listen(0, '127.0.0.1');
  await once(target, 'listening');
  t.after(() => target.close());
  const s = await start(t);
  const a = await s.organization('north');
  const { port } = target.address();
  const PRIVATE = /may not connect/;
  for (const url of [`http://127.0.0.1:${port}/`, `http://localhost:${port}/`, `http://[::ffff:127.0.0.1]:${port}/`, `http://2130706433:${port}/`]) {
    const r = await a.api('POST', 'settings/testwebhook', { url });
    assert.deepEqual([r.status, PRIVATE.test(r.body.params.reason)], [502, true], `${url} ${r.text}`);
  }
  for (const host of ['127.0.0.1', 'localhost']) {
    for (const tls of [false, true]) assert.match((await a.api('POST', 'settings/testmqtt', { host, port, tls })).body.msg, PRIVATE, host);
    for (const security of ['tls', 'none']) assert.match((await a.api('POST', 'settings/testmail', { host, port, security, from: 'a@b.test', to: ['a@b.test'] })).body.params.reason, PRIVATE, host);
    await s.admin('PATCH', 'settings', { httpsUrl: 'https://mdm.example.com' });
    assert.match((await a.api('POST', 'settings/testoidc', { issuer: `https://${host}:${port}/x`, clientId: 'x' })).body.params.reason, PRIVATE, host);
  }
  assert.equal(hits, 0);
  assert.equal((await s.admin('POST', 'settings/testwebhook', { url: `http://127.0.0.1:${port}/` })).status, 200, 'the main one may, as always');
  await s.admin('PATCH', `organizations/${a.id}`, { local: true });
  assert.equal((await a.api('POST', 'settings/testwebhook', { url: `http://127.0.0.1:${port}/` })).status, 200);
  assert.equal(hits, 2);
});

test('two organizations on the same MQTT broker', async (t) => {
  const b = await Aedes.createBroker();
  const kept = new Map();
  b.on('publish', (p) => p.retain && (p.payload.length ? kept.set(p.topic, p.payload.toString()) : kept.delete(p.topic)));
  const broker = net.createServer(b.handle).listen(0, '127.0.0.1');
  await once(broker, 'listening');
  t.after(() => new Promise((r) => b.close(() => broker.close(r))));
  const s = await start(t);
  const a = await s.organization('north', { local: true });
  const [ta, tm] = [await a.tablet('A'), await s.tablet('M')];
  const mqtt = { enabled: true, host: '127.0.0.1', port: broker.address().port };
  for (const api of [s.admin, a.api]) assert.equal((await api('PATCH', 'settings', { mqtt })).status, 200);
  await until(() => kept.has(`tablora/${tm.id}/state`) && kept.has(`tablora-${a.id}/${ta.id}/state`), 'both are there');
  assert.equal(JSON.parse(kept.get(`homeassistant/device/tablora_${ta.id}/config`)).availability[0].topic, `tablora-${a.id}/status`);
  const wa = await s.connect(ta);
  const say = (topic) => new Promise((r) => b.publish({ topic, payload: Buffer.from('x'), qos: 0, retain: false }, r));
  await say(`tablora/${ta.id}/set/reload`);
  await say(`tablora-${a.id}/${ta.id}/set/reload`);
  await until(() => wa.seen.includes('reload'), 'its own command');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(wa.seen.filter((x) => x === 'reload').length, 1);
  await a.api('PATCH', 'settings', { mqtt: { enabled: false } });
  await until(() => ![...kept.keys()].some((k) => k.includes(ta.id)), 'gone');
  assert.deepEqual([kept.get('tablora/status'), kept.has(`tablora/${tm.id}/state`)], ['online', true]);
  wa.terminate();
});

test('guessing is limited over all organizations together', async (t) => {
  const s = await start(t);
  const a = await s.organization('north');
  const attempt = (organization) => s.browser({ organization })('POST', 'login', { username: 'x', password: 'x' }).then((r) => r.status);
  const seen = await Promise.all(Array.from({ length: 9 }, () => attempt('north')));
  assert.equal(seen.filter((x) => x === 429).length, 1, 'eight per organization');
  assert.equal((await Promise.all(Array.from({ length: 9 }, () => attempt('nowhere')))).filter((x) => x === 429).length, 1, 'the same for one that is not there');
  assert.equal((await s.browser()('POST', 'login', { username: 'admin', password: PASSWORD })).status, 200, 'the main one is not blocked by that');
  for (let i = 0; i < 60; i++) await s.browser({ organization: `guess-${i}` })('GET', 'login/oidc');
  assert.equal((await s.browser({ organization: 'north' })('GET', 'login/oidc')).status, 429);
  assert.equal((await a.api('GET', 'overview')).status, 200, 'whoever is logged in goes on');
});

test('removing: with the name, a last backup and nothing left behind', async (t) => {
  const s = await start(t);
  const [a, b] = [await s.organization('north'), await s.organization('south')];
  await a.api('PATCH', 'settings', { backup: { passphrase: 'passphrase a' } });
  const ta = await a.tablet('A');
  assert.equal((await s.admin('DELETE', `organizations/${a.id}`, { name: 'north' })).status, 400);
  const r = await s.admin('DELETE', `organizations/${a.id}`, { name: 'The north' });
  assert.equal(r.status, 200, r.text);
  assert.match(r.body.backup, /before-removal\.backup$/);
  assert.deepEqual(fs.readdirSync(path.join(s.dataDir, 'orgs')), [b.id]);
  assert.equal((await a.api('GET', 'overview')).status, 401);
  const back = await s.organization('north');
  assert.notEqual(back.id, a.id);
  const file = fs.readFileSync(path.join(s.dataDir, 'backups', r.body.backup));
  assert.equal((await back.api('PUT', 'restore', file, { 'x-passphrase': 'passphrase%20a' })).status, 200);
  assert.deepEqual(Object.keys(back.app.store.data.devices), [ta.id]);
  await s.admin('PATCH', `organizations/${b.id}`, { suspended: true });
  assert.equal((await s.admin('DELETE', `organizations/${b.id}`, { name: 'The south' })).status, 409, 'no passphrase');
  assert.equal((await s.admin('DELETE', `organizations/${b.id}`, { name: 'The south', backup: false })).body.backup, null, 'also when it is suspended');
  assert.deepEqual(s.organizations.list.map((x) => x.id), [back.id]);

  // An old session does not count as proof for any of this.
  for (const x of s.auth.sessions.values()) x.provenAt = 0;
  for (const [method, url] of [['POST', 'organizations'], ['PATCH', `organizations/${back.id}`], ['DELETE', `organizations/${back.id}`], ['POST', `organizations/${back.id}/invite`]]) {
    assert.deepEqual(((x) => [x.status, x.body.needConfirm])(await s.admin(method, url, { name: 'The north' })), [403, true]);
  }
});

test('after a restart everything is still there, encrypted with a key of its own, and a damaged one does not stop the others', async (t) => {
  const dataDir = tmp();
  const keyFile = path.join(dataDir, '..', `${path.basename(dataDir)}.key`);
  fs.writeFileSync(keyFile, 'k'.repeat(40));
  const s = await start(t, { keyFile });
  const [a, b] = [await s.organization('north'), await s.organization('south')];
  const ta = await a.tablet('Secret name');
  await s.stop();
  const db = (id) => path.join(s.dataDir, 'orgs', id, 'tablora.db');
  assert.ok(!fs.readFileSync(db(a.id)).includes('tokenHash'));
  const vault = Vault.read(keyFile);
  assert.throws(() => vault.derive(b.id).open(vault.derive(a.id).seal('x', 'users:1'), 'users:1'));
  assert.throws(() => vault.open(vault.derive(a.id).seal('x', 'users:1'), 'users:1'));

  // The password of one organization is reset on the server.
  const reset = (...args) => execFileSync(process.execPath, [path.join(import.meta.dirname, '../src/reset.js'), ...args], { env: { ...process.env, DATA_DIR: s.dataDir, SECRET_KEY_FILE: keyFile }, stdio: 'pipe' }).toString();
  assert.throws(() => reset('--organization', 'west'));
  const [, password] = /"admin": (\S+)/.exec(reset('admin', '--organization', 'north'));
  fs.writeFileSync(db(b.id), 'this is not a database, but it is long enough to look at'.repeat(50));
  fs.mkdirSync(path.join(s.dataDir, 'orgs', 'half.removed'));

  const again = await start(t, { dataDir: s.dataDir, keyFile });
  assert.ok(!fs.existsSync(path.join(s.dataDir, 'orgs', 'half.removed')));
  assert.equal((await again.raw('GET', '/health')).status, 200);
  const login = (organization, pw) => again.browser({ organization })('POST', 'login', { username: 'admin', password: pw }).then((r) => r.status);
  assert.deepEqual([await login('north', `${PASSWORD}-north`), await login('north', password), await login('', PASSWORD), await login('south', `${PASSWORD}-south`)], [401, 200, 200, 401]);
  assert.equal((await again.raw('GET', '/device/ping', { headers: { authorization: ta.authorization } })).status, 200);
  assert.deepEqual(again.organizations.view().map((x) => [x.state, !!x.error]), [['running', false], ['failed', true]]);
  await again.admin('POST', 'login', { username: 'admin', password: PASSWORD });
  assert.equal((await again.admin('PATCH', `organizations/${b.id}`, { suspended: false })).status, 500, 'still damaged');
  assert.equal((await again.admin('DELETE', `organizations/${b.id}`, { name: 'The south' })).status, 500, 'no last backup possible');
  assert.equal((await again.admin('DELETE', `organizations/${b.id}`, { name: 'The south', backup: false })).status, 200);
});

test('an error that nobody catches only concerns the organization that it is from', async () => {
  const script = path.join(tmp(), 'x.mjs');
  fs.writeFileSync(script, `
    import net from 'node:net';
    import { createApp } from ${JSON.stringify(new URL('../src/app.js', import.meta.url).href)};
    const s = await createApp({ dataDir: ${JSON.stringify(tmp())}, adminPassword: 'secret123' });
    for (const event of ['uncaughtException', 'unhandledRejection']) process.on(event, (e) => { if (!s.organizations.blame(e)) process.exit(3); });
    const { id } = await s.organizations.add({ name: 'North', code: 'north', host: 'north.example.com' }, 'test');
    const app = s.organizations.running.get(id);
    const run = (fn) => s.organizations.context.run(id, fn);
    run(() => { setTimeout(() => { throw new Error('timer'); }); Promise.reject(new Error('promise')); });
    // Whatever comes in over a connection.
    app.upgrade = (req, socket) => { socket.on('data', () => { throw new Error('socket'); }); socket.write('ready'); };
    await new Promise((r) => s.server.listen(0, '127.0.0.1', r));
    const c = net.connect(s.server.address().port, '127.0.0.1');
    c.write('GET /x HTTP/1.1\\r\\nHost: north.example.com\\r\\nConnection: Upgrade\\r\\nUpgrade: websocket\\r\\n\\r\\n');
    c.once('data', () => c.write('x'));
    await new Promise((r) => setTimeout(r, 300));
    s.database.prepare('SELECT 1').get();
    console.log('still here');
    setTimeout(() => { throw new Error('main'); });
  `);
  const child = spawn(process.execPath, [script], { stdio: 'pipe' });
  let out = '';
  for (const x of [child.stdout, child.stderr]) x.on('data', (d) => (out += d));
  const [code] = await once(child, 'exit');
  assert.deepEqual([out.includes('still here'), code], [true, 3], `an error of the main one stops the server, as always: ${out}`);
  for (const x of ['timer', 'promise', 'socket']) assert.match(out, new RegExp(`Error in the organization \\w+ Error: ${x}`));
});
