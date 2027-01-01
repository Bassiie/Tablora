import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { readBackup } from '../src/database.js';
import { siteName } from '../src/passkeys.js';
import { Vault, isSealed, unseal } from '../src/vault.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-access-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const ORIGIN = 'https://mdm.example.com';

async function start(t, options = {}) {
  const dataDir = options.dataDir || fs.mkdtempSync(path.join(root, 'x'));
  const a = await createApp({ dataDir, adminPassword: 'secret123', allowHttp: true, ...options });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const host = `127.0.0.1:${a.server.address().port}`;
  const browser = (agent = 'Test') => {
    const jar = new Map();
    const call = async (method, url, body, headers) => {
      const r = await fetch(`http://${host}/api/${url}`, { method, headers: { 'X-MDM': '1', 'user-agent': agent, cookie: [...jar].map((x) => x.join('=')).join('; '), 'content-type': 'application/json', origin: ORIGIN, ...headers }, body: body && JSON.stringify(body) });
      for (const c of r.headers.getSetCookie()) jar.set(...c.split(';')[0].split(/=(.*)/s));
      return { status: r.status, body: await r.json().catch(() => null) };
    };
    return Object.assign(call, { jar });
  };
  const api = browser();
  const stop = async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  t.after(() => a.server.listening && stop());
  return { ...a, dataDir, host, browser, api, stop };
}
const login = (api, username = 'admin', password = 'secret123') => api('POST', 'login', { username, password });
/** As if this browser logged in a long time ago. */
const later = (s) => { for (const x of s.auth.sessions.values()) x.provenAt = 0; };

test('health: answers without logging in, and only that the server works', async (t) => {
  const s = await start(t, { allowHttp: false });
  const r = await fetch(`http://${s.host}/health`);
  assert.deepEqual([r.status, await r.json()], [200, { ok: true }]);
  const run = (port) => execFileSync(process.execPath, [path.join(import.meta.dirname, '../src/health.js')], { env: { ...process.env, PORT: String(port) }, stdio: 'pipe' });
  await assert.rejects(async () => run(1));
});

test('https uses a key exchange that is also safe against quantum computers', async (t) => {
  const s = await start(t, { tls: true });
  s.httpsServer.listen(0, '127.0.0.1');
  await once(s.httpsServer, 'listening');
  const c = tls.connect({ host: '127.0.0.1', port: s.httpsServer.address().port, rejectUnauthorized: false });
  await once(c, 'secureConnect');
  // Older versions of Node do not know it and use X25519.
  if (Number(process.versions.openssl.split('.')[0]) > 3 || /^3\.([5-9]|\d\d)/.test(process.versions.openssl)) assert.equal(c.getEphemeralKeyInfo().name, 'X25519MLKEM768');
  assert.equal(c.getProtocol(), 'TLSv1.3');
  c.destroy();
});

test('passwords: an old hash is replaced when the user logs in', async (t) => {
  const s = await start(t);
  const [user] = s.auth.users;
  assert.match(user.password, /^scrypt16:/);
  const salt = 'c2FsdA';
  user.password = `${salt}:${(await promisify(crypto.scrypt)('secret123', salt, 32)).toString('base64url')}`;
  const old = user.password;
  assert.equal((await login(s.api, 'admin', 'wrong')).status, 401);
  assert.equal(user.password, old);
  assert.equal((await login(s.api)).status, 200);
  assert.match(user.password, /^scrypt16:/);
  assert.equal((await login(s.browser())).status, 200);
  assert.equal((await login(s.browser(), 'nobody')).status, 401);
});

test('sessions: a user sees the own ones and can end them', async (t) => {
  const s = await start(t);
  const phone = s.browser('Phone'), other = s.browser('Other');
  await login(s.api);
  await login(phone);
  await s.api('POST', 'users', { username: 'guest', password: 'guest1234', permissions: [], devices: 'all' });
  await login(other, 'guest', 'guest1234');
  const list = (await s.api('GET', 'me/security')).body.sessions;
  assert.deepEqual(list.map((x) => [x.agent, x.current]).sort(), [['Phone', false], ['Test', true]]);
  assert.ok(list.every((x) => x.ip && x.seenAt));
  const text = JSON.stringify(list);
  for (const sid of s.auth.sessions.keys()) assert.ok(!text.includes(sid), 'the secret itself stays here');
  const { id } = list.find((x) => x.agent === 'Phone');
  assert.equal((await other('DELETE', `me/sessions/${id}`)).status, 404, 'not of somebody else');
  const ws = new WebSocket(`ws://${s.host}/api/ws`, { origin: `http://${s.host}`, headers: { cookie: `mdm_sid=${phone.jar.get('mdm_sid')}` } });
  await once(ws, 'open');
  const closed = once(ws, 'close');
  assert.equal((await s.api('DELETE', `me/sessions/${id}`)).body.sessions.length, 1);
  await closed;
  assert.equal((await phone('GET', 'overview')).status, 401);
  await login(phone);
  assert.equal((await s.api('DELETE', 'me/sessions')).status, 200);
  assert.deepEqual([(await phone('GET', 'overview')).status, (await s.api('GET', 'overview')).status, (await other('GET', 'overview')).status], [401, 200, 200]);
});

test('how long a login lasts, and ending it without activity', async (t) => {
  const s = await start(t);
  const b = s.browser();
  await login(s.api); await login(b);
  for (const session of [{ hours: 0 }, { hours: 721 }, { idle: 1 }, { idle: 1441 }]) assert.equal((await s.api('PATCH', 'settings', { session })).status, 400);
  const mine = [...s.auth.sessions.values()].at(-1);
  mine.at -= 9 * 3600_000;
  assert.equal((await b('GET', 'overview')).status, 200);
  await s.api('PATCH', 'settings', { session: { hours: 8 } });
  assert.equal((await b('GET', 'overview')).status, 401, 'also for who was logged in');
  assert.deepEqual([(await s.api('GET', 'me/security')).body.hours, (await s.api('GET', 'me/security')).body.idle], [8, 0]);

  await s.api('PATCH', 'settings', { session: { idle: 15 } });
  await login(b);
  const now = [...s.auth.sessions.values()].at(-1);
  now.seenAt -= 10 * 60_000;
  const before = now.seenAt;
  await b('GET', 'overview', undefined, { 'x-idle': '1' });
  assert.equal(now.seenAt, before, 'what a page asks by itself is no activity');
  await b('POST', 'me/active');
  assert.ok(now.seenAt > before);
  now.seenAt -= 16 * 60_000;
  assert.equal((await b('GET', 'overview')).status, 401);
});

test('administrators only from some addresses', async (t) => {
  const s = await start(t);
  await login(s.api);
  await s.auth.create({ username: 'guest', password: 'guest-pass-1', devices: 'all' });
  assert.equal((await s.api('PATCH', 'settings', { adminNetworks: ['10.0.0.0/8'] })).body.msg, 'Your own address {address} is not in the list, so you would lock yourself out');
  assert.equal((await s.api('PATCH', 'settings', { adminNetworks: ['127.0.0.1'] })).status, 200);
  assert.equal((await s.api('GET', 'overview')).status, 200);
  s.settings.save({ adminNetworks: ['10.0.0.0/8'] }); // as if this browser moved
  assert.equal((await s.api('GET', 'overview')).body.msg, 'Administrators cannot log in from this address');
  const b = s.browser();
  assert.equal((await b('POST', 'login', { username: 'admin', password: 'secret123' })).status, 403);
  assert.equal((await b('POST', 'login', { username: 'admin', password: 'wrong' })).status, 401, 'only who knows the password hears why');
  assert.equal(b.jar.has('mdm_sid'), false);
  assert.equal((await b('POST', 'login', { username: 'guest', password: 'guest-pass-1' })).status, 200, 'others can');
  assert.equal((await b('GET', 'overview')).status, 200);
  const org = (await s.organizations.add({ name: 'North', code: 'north' }, 'admin', 'x')).id;
  s.auth.users[0].organizations = { [org]: { admin: true, permissions: [] } };
  const other = s.browser();
  assert.equal((await other('POST', 'login', { username: 'admin', password: 'secret123' }, { 'X-Organization': 'north' })).status, 403, 'not through another organization either');
  assert.equal((await s.api('POST', 'logout')).status, 200);

  // The way back, and a backup does not bring back an old list.
  fs.writeFileSync(path.join(s.dataDir, 'reset.json'), JSON.stringify({ username: 'admin', password: s.auth.users[0].password }));
  await s.auth.applyReset();
  assert.equal((await b('POST', 'login', { username: 'admin', password: 'secret123' })).status, 200);
  s.settings.save({ backup: { plain: true }, adminNetworks: ['10.0.0.0/8'] });
  const file = s.backups.path(await s.backups.create());
  s.settings.save({ adminNetworks: [] });
  await s.backups.restore(file, '');
  assert.deepEqual(s.settings.all.adminNetworks, []);
});

test('searching the log', async (t) => {
  const s = await start(t);
  await login(s.api);
  for (let i = 0; i < 5; i++) s.store.audit('anna', 'Deleted user', `User 100% ${i}`);
  s.store.audit('bert', 'Queued command failed: {command}', 'Hall', { command: 'reboot' });
  const find = async (q) => (await s.api('GET', `audit?${new URLSearchParams(q)}`)).body;
  assert.equal((await find({ user: 'anna' })).length, 5);
  assert.equal((await find({ user: 'ann' })).length, 0);
  assert.equal((await find({ text: '100% 3' })).length, 1, 'no wildcards');
  assert.equal((await find({ text: 'hall', action: 'Queued command failed: {command}' })).length, 1);
  assert.equal((await find({ text: 'REBOOT' })).length, 1, 'also what was filled in');
  assert.equal((await find({ user: 'anna', since: Date.now() + 1000 })).length, 0);
  assert.equal((await find({ user: 'anna', until: Date.now() + 1000 })).length, 5);
  const [first] = await find({ user: 'anna' });
  assert.equal((await find({ user: 'anna', before: first.id })).length, 4);
  assert.equal((await s.api('GET', 'audit?since=x')).status, 400);
  const { users, actions } = (await s.api('GET', 'audit/choices')).body;
  assert.ok(users.includes('bert') && actions.includes('Deleted user'));
  const csv = async (api) => fetch(`http://${s.host}/api/audit/csv?user=anna&language=nl`, { headers: { cookie: [...api.jar].map((x) => x.join('=')).join('; ') } });
  const text = await (await csv(s.api)).text();
  assert.equal(text.trim().split('\r\n').length, 6);
  const guest = s.browser();
  await s.auth.create({ username: 'guest', password: 'guest-pass-1' });
  await guest('POST', 'login', { username: 'guest', password: 'guest-pass-1' });
  assert.deepEqual([(await guest('GET', 'audit/choices')).status, (await csv(guest)).status], [403, 403]);
});

test('more actions ask who it is after ten minutes', async (t) => {
  const s = await start(t);
  await login(s.api);
  const code = (await s.api('POST', 'enrollments', { name: 'Hall', server: 'http://10.0.0.2:8080' })).body;
  later(s);
  const actions = [['PATCH', 'settings', { language: 'nl' }], ['POST', 'enrollments', { server: 'http://x' }], ['GET', `enrollments/${code.id}`], ['POST', 'profiles', { name: 'X' }], ['PATCH', 'profiles/default', { name: 'X' }], ['PUT', 'releases'], ['POST', 'workflows', {}], ['POST', 'me/passkeys/options']];
  for (const [method, url, body] of actions) {
    const r = await s.api(method, url, body);
    assert.deepEqual([r.status, r.body.needConfirm], [403, true], `${method} ${url}`);
  }
  assert.equal((await s.api('POST', 'me/confirm', { secret: 'secret123' })).status, 200);
  assert.equal((await s.api('POST', 'profiles', { name: 'X', config: {} })).status, 200);
});

// ---------- a device with passkeys ----------
const b64 = (x) => Buffer.from(x).toString('base64url');
const sha = (x) => crypto.createHash('sha256').update(x).digest();
function device({ origin = ORIGIN, site = new URL(origin).hostname, flags = 0x05, type = 'ec' } = {}) {
  const keys = type === 'ec' ? crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }) : crypto.generateKeyPairSync(type, { modulusLength: 2048 });
  const id = b64(crypto.randomBytes(32));
  let count = 0;
  const state = { origin, site, flags, counts: true };
  const data = () => { const n = Buffer.alloc(4); n.writeUInt32BE(state.counts ? ++count : count); return Buffer.concat([sha(state.site), Buffer.from([state.flags]), n]); };
  const client = (kind, challenge) => Buffer.from(JSON.stringify({ type: kind, challenge, origin: state.origin, crossOrigin: false }));
  return {
    id, state,
    create: ({ challenge }) => ({ id, response: { clientDataJSON: b64(client('webauthn.create', challenge)), authenticatorData: b64(data()), publicKey: b64(keys.publicKey.export({ format: 'der', type: 'spki' })) } }),
    get: ({ challenge }, kind = 'webauthn.get') => {
      const [a, c] = [data(), client(kind, challenge)];
      const signature = crypto.sign(type === 'ed25519' ? null : 'sha256', Buffer.concat([a, sha(c)]), keys.privateKey);
      return { id, response: { clientDataJSON: b64(c), authenticatorData: b64(a), signature: b64(signature) } };
    },
  };
}
const add = async (api, d, headers) => api('POST', 'me/passkeys', { name: 'Phone', credential: d.create((await api('POST', 'me/passkeys/options', undefined, headers)).body) }, headers);
const enter = async (api, d, change = (x) => x) => api('POST', 'login/passkey', { credential: change(d.get((await api('POST', 'login/passkey/options')).body)) });

test('passkeys: adding one, logging in with it and confirming an action', async (t) => {
  const s = await start(t);
  await login(s.api);
  for (const type of ['ec', 'ed25519', 'rsa']) {
    const d = device({ type });
    assert.equal((await add(s.api, d)).status, 200, type);
    const b = s.browser();
    assert.equal((await enter(b, d)).status, 200, type);
    assert.equal((await b('GET', 'overview')).body.me.username, 'admin');
  }
  const o = (await s.api('GET', 'overview')).body;
  assert.deepEqual(o.me.passkeys, ['mdm.example.com']);
  assert.ok(!JSON.stringify(o).includes(s.auth.users[0].passkeys[0].key));
  // Confirming.
  const d = device();
  await add(s.api, d);
  later(s);
  const options = (await s.api('POST', 'me/confirm/options')).body;
  assert.ok(options.allowCredentials.some((c) => c.id === d.id));
  assert.equal((await s.api('POST', 'me/confirm', { passkey: d.get(options) })).status, 200);
  assert.equal((await s.api('GET', 'me/recent')).status, 200);
  // Removing.
  assert.equal((await s.api('DELETE', `me/passkeys/${d.id}`)).body.passkeys.length, 3);
  assert.equal((await enter(s.browser(), d)).status, 400);
});

test('passkeys: one counts as the second factor, but not for who only knows the password', async (t) => {
  const s = await start(t);
  await login(s.api);
  const d = device();
  await add(s.api, d);
  const key = s.browser();
  await enter(key, d);
  const password = s.browser();
  await login(password);
  assert.equal((await password('PATCH', 'settings', { require2fa: true })).status, 400, 'not with the password alone');
  assert.equal((await key('PATCH', 'settings', { require2fa: true })).status, 200);
  assert.ok(!(await key('GET', 'overview')).body.mustSetup2fa);

  assert.equal((await password('GET', 'overview')).body.mustSetup2fa, true);
  assert.equal((await password('GET', 'settings')).status, 403);
  const stranger = device();
  assert.equal((await password('POST', 'me/2fa/begin', { password: 'secret123' })).status, 403, 'no other second factor instead');
  assert.equal((await add(password, stranger)).status, 403);
  assert.equal((await password('DELETE', `me/passkeys/${d.id}`)).status, 403);
  await password('POST', 'me/confirm', { secret: 'secret123' });
  assert.equal((await password('GET', 'overview')).body.mustSetup2fa, true, 'the password proves nothing new');
  const options = (await password('POST', 'me/confirm/options')).body;
  assert.equal((await password('POST', 'me/confirm', { passkey: d.get(options) })).status, 200);
  assert.ok(!(await password('GET', 'overview')).body.mustSetup2fa);

  // Without any passkey left it has to be set up again, and a new passkey does that.
  await key('DELETE', `me/passkeys/${d.id}`);
  assert.equal((await key('GET', 'overview')).body.mustSetup2fa, true);
  assert.equal((await add(key, stranger)).status, 200);
  assert.ok(!(await key('GET', 'overview')).body.mustSetup2fa);
});

test('passkeys: everything that is not right is refused', async (t) => {
  const s = await start(t);
  await login(s.api);
  const d = device();
  await add(s.api, d);
  const refused = async (what, change, before = () => {}) => {
    const good = { ...d.state };
    before(d.state);
    const b = s.browser();
    const r = await enter(b, d, change);
    Object.assign(d.state, good);
    assert.deepEqual([r.status, r.body.msg], [400, 'This passkey was not accepted'], what);
    assert.equal((await b('GET', 'overview')).status, 401, what);
    s.auth.byAddress.clear('127.0.0.1');
  };
  await refused('a fake website', undefined, (x) => { x.origin = 'https://mdm.example.com.evil.org'; });
  await refused('a fake website with its own hash', undefined, (x) => { x.origin = 'https://evil.org'; x.site = 'evil.org'; });
  await refused('http', undefined, (x) => { x.origin = 'http://mdm.example.com'; });
  await refused('hash of another site', undefined, (x) => { x.site = 'evil.org'; });
  await refused('user not checked', undefined, (x) => { x.flags = 0x01; });
  await refused('nobody there', undefined, (x) => { x.flags = 0x04; });
  await refused('changed signature', (c) => { c.response.signature = b64(Buffer.from(c.response.signature, 'base64url').fill(1, 10, 12)); return c; });
  await refused('changed data', (c) => { const a = Buffer.from(c.response.authenticatorData, 'base64url'); a[36] ^= 1; c.response.authenticatorData = b64(a); return c; });
  await refused('unknown passkey', (c) => ({ ...c, id: 'x'.repeat(40) }));
  await refused('signature of another device', (c) => ({ ...device().get({ challenge: JSON.parse(Buffer.from(c.response.clientDataJSON, 'base64url')).challenge }), id: d.id }));
  await refused('nothing', () => undefined);
  await refused('strange types', () => ({ id: d.id, response: { clientDataJSON: 5, authenticatorData: [], signature: {} } }));
  await refused('the answer of adding a passkey', (c) => d.get({ challenge: JSON.parse(Buffer.from(c.response.clientDataJSON, 'base64url')).challenge }, 'webauthn.create'));
  // Every challenge works once, and only for what it was made for.
  const options = (await s.api('POST', 'login/passkey/options')).body;
  const answer = d.get(options);
  assert.equal((await s.browser()('POST', 'login/passkey', { credential: answer })).status, 200);
  assert.equal((await s.browser()('POST', 'login/passkey', { credential: answer })).status, 400, 'again');
  assert.equal((await s.browser()('POST', 'login/passkey', { credential: d.get(options) })).status, 400, 'the same challenge');
  const confirm = (await s.api('POST', 'me/confirm/options')).body;
  assert.equal((await s.browser()('POST', 'login/passkey', { credential: d.get(confirm) })).status, 400, 'for confirming');
  // A copy of a device that counts falls behind.
  s.auth.users[0].passkeys[0].count = 1000;
  assert.equal((await enter(s.browser(), d)).status, 400, 'counter');
  // Adding: the passkey of somebody else, or with an address without a name.
  await s.api('POST', 'users', { username: 'guest', password: 'guest1234', permissions: [], devices: 'all' });
  const guest = s.browser();
  await login(guest, 'guest', 'guest1234');
  assert.equal((await add(guest, d)).status, 400, 'already in use');
  assert.equal((await guest('DELETE', `me/passkeys/${d.id}`)).status, 404);
  const mine = (await s.api('POST', 'me/passkeys/options')).body;
  assert.equal((await guest('POST', 'me/passkeys', { credential: device().create(mine) })).status, 400, 'challenge of another user');
  for (const [origin, name] of [['https://192.168.1.10:8443', null], ['https://[fe80::1]', null], ['http://mdm.example.com', null], ['http://localhost:8080', 'localhost'], ['https://mdm.example.com:8443', 'mdm.example.com'], [undefined, null], ['x', null]]) assert.equal(siteName(origin), name, String(origin));
  assert.equal((await s.api('POST', 'me/passkeys/options', undefined, { origin: 'https://192.168.1.10' })).status, 400);
});

test('passkeys: guessing is limited, and an administrator can remove them', async (t) => {
  const s = await start(t);
  await login(s.api);
  const u = (await s.api('POST', 'users', { username: 'guest', password: 'guest1234', permissions: [], devices: 'all' })).body;
  const guest = s.browser(), d = device();
  await login(guest, 'guest', 'guest1234');
  await add(guest, d);
  assert.equal((await s.api('PATCH', `users/${u.id}`, { reset2fa: true })).status, 200);
  assert.equal((await enter(s.browser(), d)).status, 400);
  const statuses = [];
  for (let i = 0; i < 8; i++) statuses.push((await s.api('POST', 'login/passkey', { credential: { id: 'x' } })).status);
  assert.equal(statuses.at(-1), 429);
});

// ---------- the key for the database ----------
const keyFile = (text = crypto.randomBytes(32).toString('base64')) => { const f = path.join(fs.mkdtempSync(path.join(root, 'k')), 'key'); fs.writeFileSync(f, `${text}\n`); return f; };
const SECRET = 'very-secret-smtp';
const everything = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name), 'latin1')).join('');
/** SQLite can split a text over two pages, so either half counts: a leak must not go unnoticed because of that. */
const holds = (dir, text) => { const all = everything(dir); const half = text.length >> 1; return all.includes(text.slice(0, half)) || all.includes(text.slice(half)); };

test('vault: encrypts for one place', () => {
  const v = Vault.read(keyFile());
  const x = v.seal('héllo', 'a');
  assert.ok(isSealed(x) && !x.includes('llo'));
  assert.notEqual(v.seal('héllo', 'a'), x);
  assert.equal(unseal(v, x, 'a'), 'héllo');
  assert.equal(unseal(null, 'plain', 'a'), 'plain');
  assert.throws(() => unseal(v, x, 'b'), /different key/);
  assert.throws(() => unseal(new Vault('another'), x, 'a'), /different key/);
  assert.throws(() => unseal(null, x, 'a'), /SECRET_KEY_FILE/);
  assert.throws(() => Vault.read(keyFile('short')), /at least 32/);
  assert.throws(() => Vault.read(path.join(root, 'nothing')), /cannot be read/);
  assert.equal(Vault.read(undefined), null);
});

test('vault: an existing server is encrypted, keeps working and needs the key', async (t) => {
  const first = await start(t, { tls: true });
  first.settings.save({ smtp: { host: 'mail', password: SECRET } });
  first.auth.users[0].totp = { secret: 'TOTPSECRETTOTP', last: 0, recovery: [] };
  first.store.flush();
  await first.stop();
  assert.ok(holds(first.dataDir, SECRET) && everything(first.dataDir).includes('PRIVATE KEY'));
  const key = keyFile();
  const backupDir = fs.mkdtempSync(path.join(root, 'b'));
  const options = { dataDir: first.dataDir, tls: true, keyFile: key, backupDir };
  const s = await start(t, options);
  const seen = everything(s.dataDir);
  for (const x of [SECRET, 'TOTPSECRETTOTP', 'scrypt16:', 'PRIVATE KEY']) assert.ok(!seen.includes(x), x);
  assert.equal(s.settings.all.smtp.password, SECRET);
  delete s.auth.users[0].totp;
  s.settings.save({ webhook: { url: 'https://x', token: 'token-of-webhook' } });
  assert.ok(!holds(s.dataDir, 'token-of-webhook'));

  // A backup works on a server without the key.
  s.settings.save({ backup: { passphrase: 'long passphrase' } });
  const name = await s.backups.create();
  assert.ok(!holds(s.dataDir, SECRET), 'nothing is left behind');
  const plain = await start(t, { tls: true });
  await assert.rejects(plain.backups.restore(path.join(backupDir, name), 'wrong passphrase'), /Incorrect passphrase/);
  await plain.backups.restore(path.join(backupDir, name), 'long passphrase');
  await plain.applySettings();
  assert.equal(plain.settings.all.smtp.password, SECRET);
  assert.equal(plain.tls.pin, s.tls.pin, 'the same certificate');
  await plain.stop();
  // And the other way around, after which everything here is encrypted again.
  await s.backups.restore(path.join(backupDir, name), 'long passphrase');
  await s.applySettings();
  assert.ok(!holds(s.dataDir, SECRET) && !everything(s.dataDir).includes('PRIVATE KEY'));

  // The state from before a restore stays encrypted if nobody chose a passphrase.
  s.settings.save({ backup: { passphrase: '', plain: false } });
  const safety = path.join(backupDir, await s.backups.write('before-restore'));
  await assert.rejects(plain.backups.unpack(safety), /./);
  await s.backups.restore(safety, '');
  assert.equal(s.settings.all.smtp.password, SECRET);
  await s.stop();

  await assert.rejects(createApp({ ...options, keyFile: undefined }), /SECRET_KEY_FILE/);
  await assert.rejects(createApp({ ...options, keyFile: keyFile() }), /different key/);
  // The way back for somebody who lost the password.
  const reset = (env) => execFileSync(process.execPath, [path.join(import.meta.dirname, '../src/reset.js')], { env: { ...process.env, DATA_DIR: s.dataDir, ...env }, stdio: 'pipe' }).toString();
  assert.throws(() => reset({}), /SECRET_KEY_FILE/);
  const password = /: (\S+)$/m.exec(reset({ SECRET_KEY_FILE: key }))[1];
  const again = await start(t, options);
  assert.equal((await login(again.api, 'admin', password)).status, 200);
  again.store.flush();
  assert.equal(readBackup(again.database.file, Vault.read(key)).users[0].username, 'admin');
});

test('a backup from before the higher cost can still be restored', async (t) => {
  const s = await start(t);
  s.settings.save({ backup: { passphrase: 'long passphrase' } });
  const file = s.backups.path(await s.backups.create());
  const raw = fs.readFileSync(file);
  const nl = raw.indexOf(10);
  const head = JSON.parse(raw.subarray(raw.indexOf('{'), nl));
  assert.equal(head.kdf, 2);
  const derive = promisify(crypto.scrypt);
  const salt = Buffer.from(head.salt, 'base64'), iv = Buffer.from(head.iv, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', await derive('long passphrase', salt, 32, { N: 2 ** 17, maxmem: 2 ** 28 }), iv).setAuthTag(raw.subarray(-16));
  const content = Buffer.concat([d.update(raw.subarray(nl + 1, -16)), d.final()]);
  const c = crypto.createCipheriv('aes-256-gcm', await derive('long passphrase', salt, 32), iv);
  delete head.kdf;
  const old = path.join(root, 'old.backup');
  fs.writeFileSync(old, Buffer.concat([Buffer.from(`TABLORA-BACKUP 1 ${JSON.stringify(head)}\n`), c.update(content), c.final(), c.getAuthTag()]));
  await s.backups.restore(old, 'long passphrase');
  fs.writeFileSync(old, `TABLORA-BACKUP 1 ${JSON.stringify({ ...head, kdf: 3 })}\nx`);
  await assert.rejects(s.backups.restore(old, 'long passphrase'), /newer version/);
});
