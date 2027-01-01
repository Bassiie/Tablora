import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { keepAccounts } from '../src/accounts.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-accounts-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await sleep(10); } assert.fail(`takes too long: ${what || f}`); };

async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  t.after(async () => { for (const ws of a.events.clients.keys()) ws.terminate(); a.devices.disconnectAll(); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  const host = `127.0.0.1:${a.server.address().port}`;
  const call = async (method, url, body, headers) => {
    const r = await fetch(`http://${host}/api/${url}`, { method, headers: { ...(body && { 'content-type': 'application/json' }), ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const { sid } = a.auth.session(a.auth.users[0]);
  const cookie = `mdm_sid=${sid}`;
  const api = (method, url, body) => call(method, url, body, { cookie, 'X-MDM': '1' });
  /** A service account with one token. */
  const make = async (body) => {
    const r = await api('POST', 'accounts', { name: `Account ${a.accounts.list.length}`, permissions: [], devices: 'all', ...body });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { ...r.body, ...(await token(r.body.id)) };
  };
  const token = async (id, body) => {
    const r = await api('POST', `accounts/${id}/tokens`, { name: 'First', days: 30, ...body });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const auth = { authorization: `Bearer ${r.body.token}` };
    return { tokenId: r.body.id, auth, token: r.body.token, api: (method, url, b) => call(method, url, b, auth) };
  };
  const enroll = async (name) => a.devices.enroll({ token: (await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test')).token }).deviceId;
  /** Live updates: resolves with the status if they are refused. */
  const live = async (headers) => {
    const ws = new WebSocket(`ws://${host}/api/events`, { headers });
    const c = { ws, got: [], closed: null };
    ws.on('message', (m) => c.got.push(JSON.parse(m)));
    ws.on('close', (code) => { c.closed = code; });
    ws.on('error', () => {});
    return Promise.race([once(ws, 'open').then(async () => { await until(() => c.got.length, 'the first list'); return c; }), once(ws, 'unexpected-response').then(([, r]) => r.statusCode)]);
  };
  return { ...a, host, sid, cookie, call, api, make, token, enroll, live };
}

test('service accounts: only work with a token, never to log in', async (t) => {
  const s = await start(t);
  const id = await s.enroll('Hall');
  for (const [body, status] of [[{}, 400], [{ name: ' ' }, 400], [{ name: 'x'.repeat(61) }, 400], [{ name: 'x', permissions: ['admin'] }, 400], [{ name: 'x', role: 'nope' }, 404], [{ name: 'x', devices: ['nope'] }, 400], [{ name: 'x', enabled: 1 }, 400]]) {
    assert.equal((await s.api('POST', 'accounts', body)).status, status, JSON.stringify(body));
  }
  assert.equal(s.accounts.list.length, 0);
  const k = await s.make({ name: 'Home Assistant', permissions: ['control'], admin: true, password: 'secret123' });
  assert.deepEqual([s.accounts.list[0].admin, s.accounts.list[0].password], [undefined, undefined]);
  assert.equal((await s.api('POST', 'accounts', { name: 'home assistant' })).status, 409);

  // Not as a user, whatever is filled in, and not with the token as a password or session.
  assert.deepEqual(s.auth.users.map((u) => u.username), ['admin']);
  for (const [username, password] of [['Home Assistant', ''], ['Home Assistant', 'secret123'], ['Home Assistant', k.token], [k.id, k.token]]) {
    assert.equal((await s.call('POST', 'login', { username, password }, { 'X-MDM': '1' })).status, 401);
  }
  assert.equal((await s.call('GET', 'devices', undefined, { cookie: `mdm_sid=${k.token}` })).status, 401);
  for (const [m, u] of [['GET', 'me/security'], ['PATCH', 'me'], ['GET', 'settings'], ['POST', 'accounts'], ['PATCH', `accounts/${k.id}`], ['POST', `accounts/${k.id}/tokens`], ['DELETE', `accounts/${k.id}`], ['POST', 'users']]) assert.equal((await k.api(m, u, m === 'GET' ? undefined : {})).status, 403, u);

  const about = (await k.api('GET', 'about')).body.token;
  assert.deepEqual(about, { name: 'Home Assistant (API)', serviceAccount: true, id: k.id, permissions: ['control'], events: true });
  assert.equal((await s.api('GET', 'about')).body.token, undefined);
  assert.equal((await k.api('POST', `devices/${id}/actions/volume?queue=1`, { value: 5 })).status, 200);
  assert.ok(s.store.log().some((x) => x.user === 'Home Assistant (API)'));
  const o = (await s.api('GET', 'overview')).body;
  assert.deepEqual([o.tokens, o.accounts[0].tokens.map((x) => x.name), JSON.stringify(o).includes(k.token)], [[], ['First'], false]);
  assert.ok(!JSON.stringify(o.accounts).includes('hash'));
  assert.equal((await k.api('GET', 'overview')).body.accounts, undefined);

  for (const x of s.auth.sessions.values()) x.provenAt = 0;
  for (const [m, u] of [['POST', 'accounts'], ['PATCH', `accounts/${k.id}`], ['POST', `accounts/${k.id}/tokens`]]) assert.equal((await s.api(m, u, { name: 'y', days: 1 })).body.needConfirm, true, u);
  assert.equal((await s.api('PATCH', `accounts/${k.id}`, { enabled: false })).body.needConfirm, true);
});

test('service accounts: changes apply to every token, and tokens can be replaced one by one', async (t) => {
  const s = await start(t);
  const [hall, attic] = [await s.enroll('Hall'), await s.enroll('Attic')];
  const { body: role } = await s.api('POST', 'roles', { name: 'Helper', permissions: ['control'] });
  const k = await s.make({ name: 'HA', role: role.id, devices: [hall] });
  const second = await s.token(k.id, { name: 'Second', days: null });
  assert.equal((await s.api('POST', `accounts/${k.id}/tokens`, { name: 'second', days: 1 })).status, 409);
  const other = await s.make({ name: 'Other' }); // the same name for a token of another account
  assert.equal((await s.api('POST', 'accounts/nope/tokens', { name: 'x', days: 1 })).status, 404);
  assert.equal((await s.api('DELETE', `roles/${role.id}`)).status, 409, 'the role is in use');

  const names = async (x) => (await x.api('GET', 'devices')).body.map((d) => d.name).sort();
  assert.deepEqual(await names(k), ['Hall']);
  await s.api('PATCH', `accounts/${k.id}`, { devices: 'all' });
  assert.deepEqual([await names(k), await names(second)], [['Attic', 'Hall'], ['Attic', 'Hall']]);
  assert.equal(s.accounts.list[0].role, role.id, 'the rest stays');

  await s.api('DELETE', `tokens/${k.tokenId}`);
  assert.deepEqual([(await k.api('GET', 'devices')).status, (await second.api('GET', 'devices')).status], [401, 200]);
  assert.ok(s.store.log().some((x) => x.action === 'Revoked API token' && x.target === 'HA: First'));

  // Switched off is not an attempt to guess, so it never blocks the address.
  await s.api('PATCH', `accounts/${k.id}`, { enabled: false });
  for (let i = 0; i < 10; i++) assert.equal((await second.api('GET', 'devices')).status, 403);
  assert.equal((await other.api('GET', 'devices')).status, 200);
  await s.api('PATCH', `accounts/${k.id}`, { enabled: true });
  assert.equal((await second.api('GET', 'devices')).status, 200);

  await s.api('PATCH', `accounts/${k.id}`, { devices: [hall, attic] });
  await s.api('DELETE', `devices/${hall}`);
  assert.deepEqual(s.accounts.list[0].devices, [attic]);
  await s.api('DELETE', `accounts/${k.id}`);
  assert.equal((await second.api('GET', 'devices')).status, 401);
  assert.deepEqual(s.tokens.list.map((x) => x.account), [other.id], 'its tokens are gone too');
});

test('live updates: only for tokens, and only what the token may see', async (t) => {
  const s = await start(t);
  const [hall, attic] = [await s.enroll('Hall'), await s.enroll('Attic')];
  const k = await s.make({ name: 'HA', devices: [hall], permissions: ['config'] });
  const viewer = await s.make({ name: 'Viewer', devices: [hall] });
  assert.equal(await s.live({}), 401);
  assert.equal(await s.live({ cookie: s.cookie, origin: `http://${s.host}` }), 401, 'not with a session');
  const c = await s.live(k.auth);
  const v = await s.live(viewer.auth);
  assert.deepEqual([c.got[0].type, c.got[0].devices.map((d) => d.name)], ['devices', ['Hall']]);
  assert.equal(c.got[0].devices[0].kiosk, s.devices.view(hall).config.kiosk);
  assert.deepEqual([v.got[0].devices[0].kiosk, v.got[0].devices[0].url], [undefined, undefined]);

  s.devices.setConfig(attic, { zoom: 120 });
  s.devices.setConfig(hall, { url: 'http://ha.local', pin: '987654' });
  await until(() => c.got.length > 1 && v.got.length > 1, 'an update');
  assert.deepEqual(c.got.slice(1).map((m) => [m.type, m.device.name, m.device.url]), [['device', 'Hall', 'http://ha.local']]);
  for (const x of [c, v]) assert.ok(!JSON.stringify(x.got).includes('987654'), 'never the PIN');

  // What is sent to the server does nothing.
  c.ws.send(JSON.stringify({ type: 'watch', device: hall }));
  c.ws.send('not json');
  await sleep(50);
  assert.equal(c.closed, null);

  // More tablets or other permissions: start again. The other account goes on.
  await s.api('PATCH', `accounts/${k.id}`, { devices: 'all' });
  await until(() => c.closed === 4003, 'closed');
  assert.equal(v.closed, null);
  const again = await s.live(k.auth);
  assert.equal(again.got[0].devices.length, 2);
  const shed = await s.enroll('Shed');
  await until(() => again.got.some((m) => m.device?.id === shed), 'a new tablet');
  await s.api('DELETE', `devices/${shed}`);
  await until(() => again.got.some((m) => m.type === 'removed' && m.id === shed), 'removed');
  assert.ok(!v.got.some((m) => m.type === 'removed'));
  s.events.check();
  await sleep(50);
  assert.equal(again.closed, null);

  const { body: g } = await s.api('POST', 'groups', { name: 'G', devices: [attic] });
  await s.api('PATCH', `accounts/${viewer.id}`, { devices: [], groups: [g.id] });
  await until(() => v.closed === 4003);
  const grouped = await s.live(viewer.auth);
  assert.deepEqual(grouped.got[0].devices.map((d) => d.name), ['Attic']);
  await s.api('PUT', `devices/${attic}/groups`, { groups: [] });
  await until(() => grouped.closed === 4003, 'out of the group');
});

test('live updates: end with the token, and wrong ones are limited', async (t) => {
  const s = await start(t);
  await s.enroll('Hall');
  const k = await s.make({ name: 'HA' });
  const second = await s.token(k.id, { name: 'Second' });
  const [a, b] = [await s.live(k.auth), await s.live(second.auth)];
  await s.api('DELETE', `tokens/${k.tokenId}`);
  await until(() => a.closed === 4003, 'revoked');
  assert.equal(b.closed, null);
  s.tokens.list[0].expiresAt = Date.now() - 1;
  s.events.beat();
  await until(() => b.closed === 4003, 'expired');
  assert.equal(await s.live(second.auth), 401);

  const third = await s.token(k.id, { name: 'Third' });
  const c = await s.live(third.auth);
  await s.api('PATCH', `accounts/${k.id}`, { enabled: false });
  await until(() => c.closed === 4003, 'switched off');
  assert.equal(await s.live(third.auth), 403);
  await s.api('PATCH', `accounts/${k.id}`, { enabled: true });
  const many = [];
  for (let i = 0; i < 10; i++) many.push(await s.live(third.auth));
  assert.equal(await s.live(third.auth), 429, 'not without end');
  for (const x of many) x.ws.terminate();
  await until(() => !s.events.clients.size);

  const seen = [];
  for (let i = 0; i < 9; i++) seen.push(await s.live({ authorization: `Bearer tablora_${i}` }));
  assert.deepEqual([seen[0], seen[8]], [401, 429]);
  assert.equal(await s.live(third.auth), 429, 'nobody learns that this one is right');
});

test('service accounts: a restored backup does not give back access', async (t) => {
  const s = await start(t);
  s.settings.save({ backup: { plain: true } });
  await s.enroll('Hall');
  const kept = await s.make({ name: 'Kept', permissions: ['control', 'apps'] });
  const gone = await s.make({ name: 'Gone' });
  const c = await s.live(kept.auth);
  const file = s.backups.path(await s.backups.create());
  await s.api('PATCH', `accounts/${kept.id}`, { permissions: ['control'] });
  await s.api('DELETE', `accounts/${gone.id}`);
  await until(() => c.closed === 4003);
  const open = await s.live(kept.auth);
  assert.equal((await s.api('POST', `backups/${path.basename(file)}/restore`, {})).status, 200);
  await until(() => open.closed === 4003, 'starts again');
  assert.deepEqual(s.accounts.list.map((a) => [a.name, a.enabled, a.permissions]), [['Kept', true, ['control']], ['Gone', false, []]]);
  assert.deepEqual([(await kept.api('GET', 'devices')).status, (await gone.api('GET', 'devices')).status], [200, 401]);
  const old = {};
  keepAccounts(old, { accounts: [] });
  assert.deepEqual(old.accounts, [], 'from an older version');
});
