import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { PERMISSIONS } from '../src/auth.js';
import { keepTokens } from '../src/tokens.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-tokens-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const ALL = Object.keys(PERMISSIONS).filter((p) => !['manage', 'users'].includes(p)); // those are never for a token

async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  t.after(async () => { a.devices.disconnectAll(); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  const host = `127.0.0.1:${a.server.address().port}`;
  const call = async (method, url, body, headers) => {
    const r = await fetch(`http://${host}/api/${url}`, { method, headers: { ...(body && { 'content-type': 'application/json' }), ...headers }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, headers: r.headers, text, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : null };
  };
  const { sid } = a.auth.session(a.auth.users[0]);
  const cookie = `mdm_sid=${sid}`;
  const api = (method, url, body) => call(method, url, body, { cookie, 'X-MDM': '1' });
  /** As another system does it: only the token, without a cookie or our own header. */
  const bearer = (token) => (method, url, body, headers) => call(method, url, body, { authorization: `Bearer ${token}`, ...headers });
  const make = async (body) => {
    const r = await api('POST', 'tokens', { name: `Token ${a.tokens.list.length}`, days: 30, permissions: [], devices: 'all', ...body });
    assert.equal(r.status, 200, r.text);
    return { ...r.body, api: bearer(r.body.token) };
  };
  const enroll = async (name) => {
    const code = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    return a.devices.enroll({ token: code.token }).deviceId;
  };
  return { ...a, host, sid, cookie, call, api, bearer, make, enroll };
}

test('API tokens: an alert before one ends, once per moment', async (t) => {
  const s = await start(t);
  const DAY = 86400_000, now = Date.now();
  await s.make({ name: 'Long', days: 90 });
  await s.make({ name: 'Short', days: 7 });
  await s.make({ name: 'Forever', days: null });
  const account = (await s.api('POST', 'accounts', { name: 'Home' })).body;
  await s.api('POST', `accounts/${account.id}/tokens`, { name: 'Key', days: 90 });
  const at = (days) => s.tokens.ending(now + days * DAY);
  assert.deepEqual(at(0), [], 'a short one is not reported right after it was made');
  assert.deepEqual(at(5.5), [{ name: 'Short', days: 2 }]);
  assert.deepEqual(at(5.6), []);
  assert.deepEqual(at(77), [{ name: 'Long', days: 14 }, { name: 'Home: Key', days: 14 }]);
  assert.deepEqual(at(80), []);
  await s.api('PATCH', `accounts/${account.id}`, { enabled: false });
  assert.deepEqual(at(88.5), [{ name: 'Long', days: 2 }], 'not for an account that is switched off');
  assert.deepEqual(at(91), [], 'too late');
});

test('API tokens: only from some addresses, also for a service account', async (t) => {
  const s = await start(t);
  const here = ['127.0.0.0/8'], elsewhere = ['10.1.2.0/24', '2001:db8::/32'];
  for (const networks of ['x', ['x'], ['10.0.0.0/99'], Array(21).fill('10.0.0.1')]) assert.equal((await s.api('POST', 'tokens', { name: 'x', days: 1, networks })).status, 400);
  const good = await s.make({ name: 'Good', networks: here }), bad = await s.make({ name: 'Bad', networks: elsewhere });
  assert.deepEqual([(await good.api('GET', 'devices')).status, (await bad.api('GET', 'devices')).status], [200, 403]);
  assert.equal(s.tokens.list.find((x) => x.name === 'Bad').usedAt, null);
  assert.ok(s.store.log({ text: '127.0.0.1' }).some((x) => x.user === 'Bad' && /may not be used/.test(x.action)));
  const account = (await s.api('POST', 'accounts', { name: 'Home', devices: 'all' })).body;
  const { body: { token } } = await s.api('POST', `accounts/${account.id}/tokens`, { name: 'Key', days: 90 });
  const ws = new WebSocket(`ws://${s.host}/api/events`, { headers: { authorization: `Bearer ${token}` } });
  await once(ws, 'open');
  const closed = once(ws, 'close');
  await s.api('PATCH', `accounts/${account.id}`, { networks: elsewhere });
  await closed;
  assert.equal((await s.bearer(token)('GET', 'devices')).status, 403);
  await s.api('PATCH', `accounts/${account.id}`, { networks: [] });
  assert.equal((await s.bearer(token)('GET', 'devices')).status, 200);
});

test('API tokens: made with a recent password, shown once and stored as a hash', async (t) => {
  const s = await start(t);
  const id = await s.enroll('Hall');
  const { body: role } = await s.api('POST', 'roles', { name: 'Helper', permissions: ['control'] });
  for (const [body, status] of [[{}, 400], [{ name: 'x' }, 400], [{ name: 'x', days: 0 }, 400], [{ name: 'x', days: 1.5 }, 400], [{ name: 'x', days: 1, permissions: ['admin'] }, 400], [{ name: 'x', days: 1, role: 'nope' }, 404],
    [{ name: 'x', days: 1, devices: ['nope'] }, 400], [{ name: 'x', days: 1, groups: ['nope'] }, 400], [{ name: 'x'.repeat(61), days: 1 }, 400]]) assert.equal((await s.api('POST', 'tokens', body)).status, status, JSON.stringify(body));
  assert.equal(s.tokens.list.length, 0);

  const made = await s.make({ name: 'Planning', role: role.id, permissions: undefined, admin: true });
  assert.match(made.token, /^tablora_[\w-]{43}$/);
  const o = await s.api('GET', 'overview');
  s.store.flush();
  const rows = JSON.stringify(s.database.prepare('SELECT data FROM tokens').all());
  assert.ok(rows.includes('Planning') && !rows.includes(made.token) && !o.text.includes(made.token) && !o.text.includes(s.tokens.list[0].hash));
  assert.deepEqual([o.body.tokens[0].createdBy, o.body.tokens[0].usedAt, o.body.tokens[0].expired], ['admin', null, false]);
  assert.equal((await s.api('POST', 'tokens', { name: 'planning', days: 1 })).status, 409);
  assert.equal((await s.api('DELETE', `roles/${role.id}`)).status, 409, 'the role is in use');

  // The role decides, right away.
  assert.equal((await made.api('POST', `devices/${id}/actions/volume?queue=1`, { value: 5 })).status, 200);
  await s.api('PATCH', `roles/${role.id}`, { permissions: [] });
  assert.equal((await made.api('POST', `devices/${id}/actions/volume?queue=1`, { value: 5 })).status, 403);
  assert.ok(s.tokens.view()[0].usedAt);

  for (const x of s.auth.sessions.values()) x.provenAt = 0;
  assert.equal((await s.api('POST', 'tokens', { name: 'y', days: 1 })).body.needConfirm, true);
  assert.equal((await s.api('DELETE', `tokens/${made.id}`)).status, 200, 'revoking is always possible at once');
  assert.equal((await made.api('GET', 'devices')).status, 401);
  assert.equal((await s.api('DELETE', `tokens/${made.id}`)).status, 404);
  for (const a of ['Created API token', 'Revoked API token']) assert.ok(s.store.log().some((x) => x.action === a && x.target === 'Planning' && x.user === 'admin'), a);
});

test('API tokens: only the chosen tablets and permissions', async (t) => {
  const s = await start(t);
  const [hall, attic, shed] = [await s.enroll('Hall'), await s.enroll('Attic'), await s.enroll('Shed')];
  const { body: g } = await s.api('POST', 'groups', { name: 'Up', devices: [attic] });
  const { body: p } = await s.api('POST', 'profiles', { name: 'Secret', config: { zoom: 150 } });
  const some = await s.make({ name: 'Some', devices: [hall], groups: [g.id], permissions: ['control', 'config'] });
  assert.deepEqual((await some.api('GET', 'devices')).body.map((d) => d.name).sort(), ['Attic', 'Hall']);
  assert.deepEqual((await some.api('GET', 'overview')).body.devices.length, 2);
  assert.equal((await some.api('GET', `devices/${hall}`)).body.name, 'Hall');
  for (const [m, u, b] of [['GET', ''], ['GET', '/history'], ['PATCH', '', { name: 'x' }], ['POST', '/actions/reload?queue=1'], ['POST', '/sync']]) assert.equal((await some.api(m, `devices/${shed}${u}`, b)).status, 404, `${m} ${u}`);
  assert.equal((await some.api('GET', `reports/tablets?tablets=${shed}`)).status, 404);
  assert.equal((await some.api('GET', 'reports/tablets')).body.rows.length, 2);
  assert.match((await some.api('GET', 'reports/tablets/csv')).text, /Security patch/);
  for (const u of ['reports/log', 'reports/apps']) assert.equal((await some.api('GET', u)).status, 403, u);

  assert.equal((await some.api('POST', `devices/${hall}/actions/message?queue=1`, { text: 'Hello' })).status, 200);
  assert.equal((await some.api('POST', `devices/${hall}/actions/apps.list`)).status, 403);
  assert.equal((await some.api('PATCH', `devices/${hall}`, { config: { zoom: 120 } })).status, 200);
  assert.equal((await some.api('PATCH', `devices/${hall}`, { profileIds: [p.id] })).status, 403, 'not on its own tablets');
  s.devices.setConfig(attic, {}, [p.id]);
  assert.equal((await some.api('PATCH', `devices/${hall}`, { profileIds: [p.id] })).status, 200);
  const log = s.store.log().filter((x) => x.user === 'Some (API)').map((x) => x.action);
  for (const a of ['Command queued: {command}', 'Changed settings', 'Downloaded report']) assert.ok(log.includes(a), a);

  const viewer = await s.make({ name: 'Viewer', devices: [hall] });
  assert.equal((await viewer.api('GET', `devices/${hall}`)).body.config, undefined, 'the PIN is in there');
  assert.equal((await viewer.api('PATCH', `devices/${hall}`, { name: 'x' })).status, 403);

  // Nothing is left of a tablet or group that goes away.
  await s.api('DELETE', `groups/${g.id}`);
  await s.api('DELETE', `devices/${hall}`);
  assert.deepEqual(s.tokens.list.map((x) => [x.devices, x.groups]), [[[], []], [[], []]]);
  assert.deepEqual((await some.api('GET', 'devices')).body, []);
});

test('API tokens: never what is for administrators, and never what asks for a password', async (t) => {
  const s = await start(t);
  const id = await s.enroll('Hall');
  const k = await s.make({ name: 'Everything', permissions: ALL });
  const uid = s.auth.users[0].id;
  const refused = [
    ['GET', 'me/security'], ['GET', 'me/recent'], ['POST', 'me/confirm', { secret: 'secret123' }], ['POST', 'me/password', { current: 'secret123', next: 'other1234' }], ['PATCH', 'me', { language: 'nl' }], ['POST', 'logout'],
    ['POST', 'login', { username: 'admin', password: 'secret123' }], ['GET', 'setup'], ['POST', 'setup', {}],
    ['POST', 'tokens', { name: 'x', days: 1 }], ['DELETE', `tokens/${k.id}`], ['POST', 'users', { username: 'new', password: 'secret123', admin: true }], ['PATCH', `users/${uid}`, {}], ['DELETE', `users/${uid}`], ['POST', 'roles', { name: 'x' }],
    ['GET', 'settings'], ['PATCH', 'settings', {}], ['GET', 'audit'], ['POST', 'backups'], ['GET', 'backups/x'], ['POST', 'backups/x/restore', {}], ['PUT', 'restore', {}],
    ['POST', 'enrollments', {}], ['POST', 'profiles', { name: 'x' }], ['PATCH', 'profiles/default', { name: 'x' }], ['POST', 'groups', { name: 'x' }], ['GET', 'groups/preview?rules={}'], ['POST', 'workflows', {}], ['POST', 'scripts', {}],
    ['PUT', 'releases'], ['PUT', 'files'], ['POST', 'rollouts', {}], ['DELETE', `devices/${id}`], ['PUT', `devices/${id}/groups`, { groups: [] }], ['PUT', `devices/${id}/lost`, {}], ['DELETE', `devices/${id}/lost`],
    ['POST', `devices/${id}/move`], ['POST', `devices/${id}/script`, { text: 'id' }], ['DELETE', `devices/${id}/location`], ['POST', `devices/${id}/actions/wipe?queue=1`], ['POST', `devices/${id}/actions/releaseOwner`],
  ];
  for (const [m, u, b] of refused) {
    const r = await k.api(m, u, b);
    assert.deepEqual([r.status, r.body.needConfirm], [403, undefined], `${m} ${u}`);
    // Not with the session of an administrator next to it either.
    assert.equal((await k.api(m, u, b, { cookie: s.cookie, 'X-MDM': '1' })).status, 403, `with a cookie: ${m} ${u}`);
  }
  assert.ok(s.auth.sessions.has(s.sid) && s.tokens.list.length === 1 && s.auth.users.length === 1);
  const o = (await k.api('GET', 'overview')).body;
  for (const x of ['users', 'roles', 'tokens', 'enrollments', 'files', 'scripts']) assert.equal(o[x], undefined, x);

  s.queue.add(id, 'wipe', {}, 'admin');
  assert.equal((await k.api('DELETE', `devices/${id}/queue/${s.queue.list(id)[0].id}`)).status, 403);

  // Two-factor authentication is for people.
  s.settings.save({ require2fa: true });
  assert.equal((await k.api('GET', 'devices')).status, 200);
});

test('API tokens: the checks for browsers stay as they were', async (t) => {
  const s = await start(t);
  const id = await s.enroll('Hall');
  const k = await s.make({ name: 'K', permissions: ALL });
  const reload = (headers) => s.call('POST', `devices/${id}/actions/volume?queue=1`, { value: 5 }, headers);
  assert.equal((await reload({ cookie: s.cookie })).status, 403, 'a session still needs our own header');
  assert.equal((await reload({ cookie: s.cookie, 'X-MDM': '1' })).status, 200);
  assert.equal((await reload({ cookie: s.cookie, authorization: 'Bearer something-of-a-proxy' })).status, 403, 'not a token of ours, so nothing is skipped');
  assert.equal((await reload({ cookie: s.cookie, 'X-MDM': '1', authorization: 'Bearer something-of-a-proxy' })).status, 200);
  assert.equal((await reload({ cookie: s.cookie, 'X-MDM': '1', authorization: 'Bearer tablora_wrong' })).status, 401, 'never falls back to the session');
  assert.equal((await reload({ authorization: `Bearer ${k.token}`, origin: 'https://evil.example' })).status, 200);
  assert.equal((await s.call('GET', 'devices', undefined, {})).status, 401);

  const open = (headers) => { const ws = new WebSocket(`ws://${s.host}/api/ws`, { headers }); ws.on('error', () => {}); return Promise.race([once(ws, 'open').then(() => { ws.terminate(); return 'open'; }), once(ws, 'unexpected-response').then(([, r]) => r.statusCode)]); };
  assert.equal(await open({ authorization: `Bearer ${k.token}`, origin: `http://${s.host}` }), 401);
  assert.equal(await open({ cookie: s.cookie, origin: `http://${s.host}` }), 'open');
  assert.equal((await fetch(`http://${s.host}/device/ping`, { headers: { authorization: `Bearer ${k.token}` } })).status, 401, 'not a tablet');
});

test('API tokens: expired and wrong ones are refused, logged and limited', async (t) => {
  const s = await start(t);
  const events = [];
  s.alerts.channels.push({ add: (e) => events.push(e), close() {} });
  const k = await s.make({ name: 'Old' });
  const good = await s.make({ name: 'Good' });
  s.tokens.list[0].expiresAt = Date.now() - 1;
  const r = await k.api('GET', 'devices');
  assert.deepEqual([r.status, r.body.error], [401, 'This API token has expired']);
  assert.equal((await good.api('GET', 'devices')).status, 200);
  const seen = [];
  for (let i = 0; i < 9; i++) seen.push((await s.bearer(`tablora_${i}`)('GET', 'devices')).status);
  assert.deepEqual([seen[7], seen[8]], [401, 429]);
  assert.equal((await good.api('GET', 'devices')).status, 429, 'nobody learns that this one is right');
  assert.equal((await s.api('GET', 'overview')).status, 200, 'sessions go on');
  const log = s.store.log();
  assert.deepEqual([log.filter((x) => x.action === 'Unknown API token').length, log.filter((x) => x.action === 'API token has expired' && x.user === 'Old').length], [8, 1]);
  assert.ok(!JSON.stringify(log).includes('tablora_'));
  assert.deepEqual(events.map((e) => e.event), ['login']);
  assert.equal((await s.make({ name: 'Forever', days: null })).status, undefined);
  assert.equal(s.tokens.list.at(-1).expiresAt, null);
});

test('API tokens: a restored backup does not bring back a revoked one', async (t) => {
  const s = await start(t);
  s.settings.save({ backup: { plain: true } });
  const [kept, revoked] = [await s.make({ name: 'Kept', permissions: ALL }), await s.make({ name: 'Revoked' })];
  const file = s.backups.path(await s.backups.create());
  await s.api('DELETE', `tokens/${revoked.id}`);
  s.tokens.list[0].permissions = ['control'];
  const later = await s.make({ name: 'Later' });
  assert.equal((await s.api('POST', `backups/${path.basename(file)}/restore`, {})).status, 200);
  assert.deepEqual(s.tokens.list.map((x) => [x.name, x.permissions]), [['Kept', ['control']]], 'as it is now, not as it was');
  assert.deepEqual([(await kept.api('GET', 'devices')).status, (await revoked.api('GET', 'devices')).status, (await later.api('GET', 'devices')).status], [200, 401, 401]);
  assert.ok(s.store.log().some((x) => x.action === 'API token was not restored from the backup' && x.target === 'Revoked'));
  // On an empty server, or from an older version.
  const db = { tokens: [{ id: 'a', name: 'A', hash: 'h' }] };
  assert.deepEqual([keepTokens(db, { tokens: [] }), db.tokens], [['A'], []]);
  const old = {};
  assert.deepEqual([keepTokens(old, { tokens: [] }), old.tokens], [[], []]);
});
