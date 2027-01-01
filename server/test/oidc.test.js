import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { hash } from '../src/auth.js';
import { claimValues, isMultiTenant } from '../src/oidc.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-oidc-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const ORIGIN = 'https://mdm.example.com:8443';
const ISSUER = 'https://login.example.com/realms/home';
const SECRET = 'a~secret+with/signs%';
const b64 = (x) => Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)).toString('base64url');
const now = () => Math.floor(Date.now() / 1000);
const pair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const [KEYS, OTHER] = [pair(), pair()];
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A provider that says what a test wants: `claims` and `header` change the ID token, `sign` signs it. */
class Provider {
  constructor() {
    Object.assign(this, { sub: 'user-1', claims: {}, header: {}, info: null, about: {}, codes: new Map(), calls: [], sign: null, down: false });
  }

  jwt(claims) {
    const header = { alg: 'RS256', kid: 'k1', ...this.header };
    const text = `${b64(header)}.${b64(claims)}`;
    return `${text}.${this.sign ? this.sign(text) : crypto.sign('sha256', Buffer.from(text), KEYS.privateKey).toString('base64url')}`;
  }

  /** The user logs in at the address that the server gave. Returns the address to which the browser goes back. */
  visit(url, answer = {}) {
    const q = Object.fromEntries(new URL(url).searchParams);
    const code = crypto.randomBytes(9).toString('hex');
    this.codes.set(code, q);
    this.last = q;
    return `${q.redirect_uri}?${new URLSearchParams({ code, state: q.state, ...answer })}`;
  }

  fetch = async (url, options = {}) => {
    this.calls.push(String(url));
    if (this.down) throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    if (this.huge) return new Response('x'.repeat(2_000_000), { headers: { 'content-type': 'application/json' } });
    assert.equal(options.redirect, 'manual');
    if (String(url) === `${ISSUER}/.well-known/openid-configuration`) {
      return json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/keys`, userinfo_endpoint: `${ISSUER}/info`, response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], ...this.about });
    }
    if (String(url) === `${ISSUER}/keys`) return json({ keys: [{ ...KEYS.publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] });
    if (String(url) === `${ISSUER}/info`) return json({ sub: this.sub, ...this.info });
    if (String(url) !== `${ISSUER}/token`) return json({}, 404);
    const [id, secret] = Buffer.from(new Headers(options.headers).get('authorization')?.slice(6) || '', 'base64').toString().split(':').map(decodeURIComponent);
    if (id !== 'tablora' || secret !== SECRET) return json({ error: 'invalid_client' }, 401);
    const body = new URLSearchParams(options.body);
    const q = this.codes.get(body.get('code'));
    this.codes.delete(body.get('code'));
    const challenge = crypto.createHash('sha256').update(body.get('code_verifier') || '').digest('base64url');
    if (!q || q.code_challenge !== challenge || q.redirect_uri !== body.get('redirect_uri')) return json({ error: 'invalid_grant' }, 400);
    const claims = { iss: ISSUER, sub: this.sub, aud: 'tablora', iat: now(), exp: now() + 300, nonce: q.nonce, preferred_username: 'jan@example.com', ...this.claims };
    return json({ access_token: 'x', token_type: 'Bearer', id_token: this.jwt(claims) });
  };
}

async function start(t, { oidc = {}, ...options } = {}) {
  const dataDir = options.dataDir || fs.mkdtempSync(path.join(root, 'x'));
  const a = await createApp({ dataDir, adminPassword: 'secret123', allowHttp: true, ...options });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const host = `127.0.0.1:${a.server.address().port}`;
  const provider = new Provider();
  a.oidc.fetch = provider.fetch;
  if (oidc) {
    a.settings.save({ httpsUrl: ORIGIN, oidc: { enabled: true, name: 'Home', issuer: ISSUER, clientId: 'tablora', clientSecret: SECRET, ...oidc } });
    a.oidc.apply();
  }
  const browser = () => {
    const jar = new Map();
    const call = async (method, url, body, headers) => {
      const r = await fetch(`http://${host}/api/${url}`, { method, redirect: 'manual', headers: { 'X-MDM': '1', cookie: [...jar].map((x) => x.join('=')).join('; '), 'content-type': 'application/json', origin: ORIGIN, ...headers }, body: body && JSON.stringify(body) });
      for (const c of r.headers.getSetCookie()) jar.set(...c.split(';')[0].split(/=(.*)/s));
      return { status: r.status, headers: r.headers, cookies: r.headers.getSetCookie(), body: await r.json().catch(() => null) };
    };
    /** Comes back from the provider; the browser then does not send the Strict cookies. */
    const back = async (url) => {
      const { pathname, search } = new URL(url);
      const cookie = [...jar].filter(([k]) => k.startsWith('__Host-')).map((x) => x.join('=')).join('; ');
      const r = await call('GET', `${pathname.slice(5)}${search}`, undefined, { cookie });
      assert.deepEqual([r.status, r.headers.get('location')], [302, '/#/oidc']);
      return (await call('GET', 'login/oidc/result')).body;
    };
    const flow = async (from = 'login/oidc', answer) => {
      const r = await call('POST', from);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return back(provider.visit(r.body.url, answer));
    };
    return Object.assign(call, { jar, back, flow });
  };
  const api = browser();
  await login(api);
  const stop = async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  t.after(() => a.server.listening && stop());
  return { ...a, dataDir, host, browser, api, provider, stop };
}
const login = (api, username = 'admin', password = 'secret123') => api('POST', 'login', { username, password });
const later = (s) => { for (const x of s.auth.sessions.values()) x.provenAt = 0; };
const line = (s) => s.store.log()[0];
const user = (s, name) => s.auth.users.find((u) => u.username === name);
const linkAs = (s, name = 'admin', sub = 'user-1') => { user(s, name).oidc = { issuer: ISSUER, sub, name: 'jan@example.com', at: 1 }; };

test('link an account and log in with it', async (t) => {
  const s = await start(t);
  const { provider } = s;
  const b = s.browser();
  assert.deepEqual((await b('GET', 'login/oidc')).body, { name: 'Home', forgot: false });
  const no = await b.flow();
  assert.equal(no.purpose, 'login');
  assert.match(no.error.msg, /is not linked to a user yet/);
  assert.equal(no.error.params.account, 'jan@example.com');
  assert.ok(!b.jar.get('mdm_sid'));
  assert.deepEqual([line(s).user, line(s).params.$reason], ['Tablora', no.error.msg]);

  later(s);
  assert.equal((await s.api('POST', 'me/oidc')).body.needConfirm, true);
  await s.api('POST', 'me/confirm', { secret: 'secret123' });
  assert.deepEqual(await s.api.flow('me/oidc'), { purpose: 'link' });
  const { me } = (await s.api('GET', 'overview')).body;
  assert.deepEqual([me.provider, me.hasPassword, me.oidc], ['jan@example.com', true, undefined]);
  assert.equal(line(s).action, 'Linked an account at the provider');

  const r = await b('POST', 'login/oidc');
  const [cookie] = r.cookies;
  assert.match(cookie, /^__Host-mdm_oidc=[\w-]{40,};.*Path=\/;.*HttpOnly; Secure; SameSite=Lax/);
  const q = new URL(r.body.url).searchParams;
  assert.deepEqual(['response_type', 'code_challenge_method', 'redirect_uri', 'prompt', 'scope'].map((k) => q.get(k)), ['code', 'S256', `${ORIGIN}/api/login/oidc/callback`, null, 'openid profile email']);
  assert.deepEqual(await b.back(provider.visit(r.body.url)), { purpose: 'login' });
  assert.equal((await b('GET', 'overview')).body.me.username, 'admin');
  assert.equal(line(s).action, 'Logged in through the provider');
  assert.ok([...s.auth.sessions.values()].at(-1).exp < Date.now() + 13 * 3600_000);

  // Without auth_time it is not known when the user logged in there, so sensitive actions still ask.
  assert.equal((await b('GET', 'me/recent')).body.needConfirm, true);
  provider.claims = { auth_time: now() - 5 };
  await b.flow();
  assert.equal((await b('GET', 'me/recent')).status, 200);
  provider.claims = { auth_time: now() - 3000 };
  await b.flow();
  assert.equal((await b('GET', 'me/recent')).body.needConfirm, true, 'an old login at the provider');

  // Two users cannot share an account at the provider.
  await s.auth.create({ username: 'other', password: 'secret123' });
  const o = s.browser();
  await login(o, 'other');
  assert.match((await o.flow('me/oidc')).error.msg, /already linked to another user/);

  // Logging out ends the session here.
  await b('POST', 'logout');
  assert.equal((await b('GET', 'overview')).status, 401);

  // Unlinking ends the logins through the provider.
  await b.flow();
  await s.api('POST', 'me/confirm', { secret: 'secret123' });
  assert.equal((await s.api('DELETE', 'me/oidc')).status, 200);
  assert.equal((await b('GET', 'overview')).status, 401);
  assert.ok((await b.flow()).error);
  assert.equal((await s.api('DELETE', 'me/oidc')).status, 404);
});

test('answers that are not from the provider or not for this login are refused', async (t) => {
  const s = await start(t);
  const { provider } = s;
  linkAs(s);
  const other = (text) => crypto.sign('sha256', Buffer.from(text), OTHER.privateKey).toString('base64url');
  const hmac = (key) => (text) => crypto.createHmac('sha256', key).update(text).digest('base64url');
  const bad = {
    nonce: { claims: { nonce: 'wrong' } }, 'no nonce': { claims: { nonce: undefined } },
    audience: { claims: { aud: 'another' } }, 'several audiences without azp': { claims: { aud: ['tablora', 'another'] } },
    azp: { claims: { azp: 'another' } }, 'azp of several': { claims: { aud: ['tablora', 'another'], azp: 'another' } },
    issuer: { claims: { iss: 'https://evil.example.com' } }, expired: { claims: { exp: now() - 120 } }, 'no exp': { claims: { exp: undefined } }, 'no sub': { claims: { sub: undefined } },
    signature: { sign: other }, 'no signature': { sign: () => '' }, 'unknown key': { header: { kid: 'k2' } },
    none: { header: { alg: 'none' }, sign: () => '' }, HS256: { header: { alg: 'HS256' }, sign: hmac(SECRET) },
    'HS256 with the public key': { header: { alg: 'HS256' }, sign: hmac(KEYS.publicKey.export({ format: 'pem', type: 'spki' })) },
    'HS256 although the provider names it': { about: { id_token_signing_alg_values_supported: ['RS256', 'HS256'] }, header: { alg: 'HS256' }, sign: hmac(SECRET) },
    'none although the provider names it': { about: { id_token_signing_alg_values_supported: ['RS256', 'none'] }, header: { alg: 'none' }, sign: () => '' },
  };
  for (const [what, change] of Object.entries(bad)) {
    Object.assign(provider, { claims: {}, header: {}, sign: null, about: {} }, change);
    s.oidc.known = null;
    s.auth.byAddress.clear('127.0.0.1');
    const b = s.browser();
    const r = await b.flow();
    assert.match(r.error?.msg || '', /failed\. An administrator finds the reason/, what);
    assert.ok(!b.jar.get('mdm_sid'), what);
    assert.equal(line(s).action, 'Login through the provider failed: {$reason}');
    assert.ok(line(s).params.$reason && !JSON.stringify(line(s)).includes(SECRET), what);
  }
  Object.assign(provider, { claims: {}, header: {}, sign: null, about: {} });
  s.oidc.known = null;
  s.auth.byAddress.clear('127.0.0.1');
  assert.deepEqual(await s.browser().flow(), { purpose: 'login' }, 'the same answer without a change');

  // Same name and e-mail address, but another account.
  provider.sub = 'user-2';
  Object.assign(user(s, 'admin').oidc, { name: 'jan@example.com' });
  provider.claims = { preferred_username: 'admin', email: 'jan@example.com', email_verified: true };
  assert.match((await s.browser().flow()).error.msg, /is not linked/);
});

test('an answer only works once, in time and in the browser that asked for it', async (t) => {
  const s = await start(t);
  linkAs(s);
  const expired = /expired, or it was started in another browser/;
  const b = s.browser(), thief = s.browser();
  const url = s.provider.visit((await b('POST', 'login/oidc')).body.url);
  assert.match((await thief.back(url)).error.msg, expired, 'no cookie');
  const own = s.provider.visit((await thief('POST', 'login/oidc')).body.url);
  assert.match((await thief.back(url)).error.msg, expired, 'cookie of another login');
  assert.match((await b.back(own)).error.msg, expired);
  assert.match((await b.back(url.replace(/state=[^&]*/, 'state=x'))).error.msg, expired);
  assert.match((await b.back(url.replace(/&state=[^&]*/, ''))).error.msg, expired);
  assert.ok(!thief.jar.get('mdm_sid') && !b.jar.get('mdm_sid'));
  assert.ok(!s.provider.calls.some((x) => x.endsWith('/token')));

  // Asking for the result removes the cookie.
  const c = s.browser();
  const good = s.provider.visit((await c('POST', 'login/oidc')).body.url);
  const cookie = c.jar.get('__Host-mdm_oidc');
  assert.deepEqual(await c.back(good), { purpose: 'login' });
  assert.equal(c.jar.get('__Host-mdm_oidc'), '');
  const sessions = s.auth.sessions.size;
  c.jar.set('__Host-mdm_oidc', cookie);
  assert.match((await c.back(good)).error.msg, expired, 'replay');
  const d = s.browser();
  const twice = s.provider.visit((await d('POST', 'login/oidc')).body.url);
  const { pathname, search } = new URL(twice);
  await Promise.all([1, 2, 3].map(() => d('GET', `${pathname.slice(5)}${search}`)));
  assert.equal(s.auth.sessions.size, sessions + 1, 'at the same time');

  const late = s.provider.visit((await b('POST', 'login/oidc')).body.url);
  for (const f of s.oidc.flows.values()) f.at -= 11 * 60_000;
  assert.match((await b.back(late)).error.msg, expired);

  const refused = await b.flow('login/oidc', { error: 'access_denied', error_description: '<b>x' });
  assert.deepEqual(refused.error, { msg: 'The provider refused this: {reason}', params: { reason: 'access_denied' } });
  assert.match((await b.flow('login/oidc', { iss: 'https://evil.example.com' })).error.msg, /failed/, 'answer of another provider');
});

test('groups of the provider give access to other organizations', async (t) => {
  const s = await start(t, { oidc: { create: true } });
  const ids = [];
  for (const code of ['north', 'south', 'west']) ids.push((await s.api('POST', 'organizations', { name: code, code })).body.id);
  const [north, south, west] = ids;
  const role = (await s.api('POST', 'roles', { name: 'Tablets', permissions: ['manage'] })).body.id;
  const view = (await s.api('POST', 'roles', { name: 'View', permissions: [] })).body.id;
  const rule = (value, r, organizations, all = false) => ({ value, role: r, all, groups: [], ...(organizations && { organizations }) });
  const rules = (list) => s.api('PATCH', 'settings', { oidc: { rules: list } }).then((r) => r.status);
  assert.equal(await rules([rule('a', role, ['nothing'])]), 400);
  assert.equal(await rules([rule('a', role, 'some')]), 400);
  assert.equal(await rules([rule('n', role, [north]), rule('s', view, [north, south]), rule('home', view, undefined, true)]), 200);
  const enter = async (groups) => {
    s.auth.byAddress.clear('127.0.0.1');
    s.provider.claims = { groups };
    const b = s.browser();
    const r = await b.flow();
    return { error: r.error, places: r.error ? null : (await b('GET', 'overview')).body.places.map((p) => p.path) };
  };
  assert.deepEqual((await enter(['n'])).places, ['/o/north'], 'nothing in the main one');
  const jan = s.auth.users.find((u) => u.username === 'jan');
  assert.deepEqual((await enter(['n', 's', 'home'])).places, ['', '/o/north', '/o/south'], 'together');
  const access = () => ids.map((id) => s.organizations.central.access(jan, id)?.permissions);
  assert.deepEqual(access(), [['manage'], [], undefined], 'the first rule wins in the same one');
  assert.ok(s.organizations.running.get(south).store.log().some((x) => x.action === 'Gave a user of the server access' && x.target === 'jan (server)'));
  assert.deepEqual((await enter(['s'])).places, ['/o/north', '/o/south']);
  assert.deepEqual(access(), [[], [], undefined], 'again at every login');

  assert.equal(await rules([rule('home', view, undefined, true), rule('n', role, 'all')]), 200);
  await enter(['n']);
  assert.deepEqual(access(), [['manage'], ['manage'], ['manage']]);
  assert.equal(await rules([rule('home', view, undefined, true)]), 200);
  assert.deepEqual((await enter(['home'])).places, [''], 'without such rules it goes');
  // Given by hand: then the rules leave it alone.
  await s.api('PATCH', `users/${jan.id}`, { organizations: { [west]: { admin: false, permissions: [] } } });
  assert.deepEqual((await enter(['home'])).places, ['', '/o/west']);
  assert.ok((await enter(['other'])).error);

  await rules([rule('n', role, [north, south])]);
  await s.api('DELETE', `organizations/${south}`, { name: 'south', backup: false });
  assert.deepEqual(s.settings.all.oidc.rules[0].organizations, [north], 'an organization that is gone');
});

test('starting: only on the address of the server, and only if it is on', async (t) => {
  const s = await start(t);
  const b = s.browser();
  const r = await b('POST', 'login/oidc', undefined, { origin: 'https://evil.example.com', host: 'evil.example.com', 'x-forwarded-host': 'evil.example.com' });
  assert.deepEqual([r.status, r.body.params.address], [400, ORIGIN]);
  assert.equal((await b('POST', 'login/oidc', undefined, { 'X-MDM': '0' })).status, 403);
  assert.equal((await b('POST', 'me/oidc')).status, 401);
  assert.equal((await b('POST', 'me/confirm/oidc')).status, 401);

  s.provider.down = true;
  const down = await b('POST', 'login/oidc');
  assert.deepEqual([down.status, down.body.params], [502, undefined]);
  assert.equal((await login(b)).status, 200, 'the password keeps working');
  s.provider.down = false;
  s.provider.huge = true;
  assert.equal((await b('POST', 'login/oidc')).status, 502);
  assert.match(line(s).params.reason, /too large/, 'only the log tells why');
  s.provider.huge = false;
  assert.equal((await b('POST', 'login/oidc')).status, 200, 'a failure is not kept');

  s.settings.save({ oidc: { enabled: false } });
  assert.equal((await b('POST', 'login/oidc')).status, 404);
  assert.deepEqual((await b('GET', 'login/oidc')).body, { name: null, forgot: false });
});

test('failures count as failed logins', async (t) => {
  const s = await start(t);
  const events = [];
  s.alerts.event = (msg, params) => events.push([msg, params]);
  const b = s.browser();
  for (let i = 0; i < 8; i++) assert.match((await b.flow()).error.msg, /is not linked/);
  assert.equal(events.length, 1);
  assert.match((await b.flow()).error.msg, /^Too many attempts/);
  assert.equal((await login(b)).status, 429);
});

test('settings: the secret stays here, and has to be entered again for another provider', async (t) => {
  const s = await start(t, { oidc: false });
  const save = (oidc, more) => s.api('PATCH', 'settings', { oidc, ...more });
  const all = { enabled: true, issuer: ISSUER, clientId: 'tablora', clientSecret: SECRET };
  assert.match((await save(all)).body.msg, /needs the https address/);
  assert.equal((await save(all, { httpsUrl: ORIGIN })).status, 200);
  const view = await s.api('GET', 'settings');
  assert.ok(!JSON.stringify(view.body).includes(SECRET));
  assert.deepEqual([view.body.oidc.clientSecretSet, view.body.oidcRedirect], [true, `${ORIGIN}/api/login/oidc/callback`]);
  const other = 'https://other.example.com';
  assert.match((await save({ issuer: other })).body.msg, /client secret again/);
  assert.match((await s.api('POST', 'settings/testoidc', { issuer: other })).body.msg, /client secret again/);
  for (const issuer of ['http://login.example.com', 'https://a:b@login.example.com', `${ISSUER}?x=1`, 'x']) assert.equal((await save({ issuer, clientSecret: 'x' })).status, 400, issuer);
  for (const x of ['common', 'organizations', 'consumers']) assert.match((await save({ issuer: `https://login.microsoftonline.com/${x}/v2.0`, clientSecret: 'x' })).body.msg, /every organization/);
  assert.ok(!isMultiTenant('https://login.microsoftonline.com/8eaef023-2b34-4da1-9baa-8bc8c9d6a490/v2.0'));
  assert.equal((await save({ scopes: 'profile' })).status, 400);
  assert.equal((await save({ rules: [{ value: 'a', role: 'no', all: true, groups: [] }] })).status, 400);
  assert.equal((await save({ rules: [{ value: 'a', role: 'no', all: true, groups: [], admin: true }] })).status, 400);
  assert.equal((await s.api('PATCH', 'settings', { httpsUrl: '' })).status, 400);

  const check = () => s.api('POST', 'settings/testoidc', {});
  assert.equal((await check()).status, 200);
  s.provider.about = { issuer: `${ISSUER}/` };
  assert.equal((await check()).body.params.issuer, `${ISSUER}/`);
  s.provider.about = { id_token_signing_alg_values_supported: ['HS256'] };
  assert.match((await check()).body.msg, /HS256/);
  s.provider.about = { token_endpoint: 'http://login.example.com/token' };
  assert.match((await check()).body.msg, /over https/);
  s.provider.about = {};

  later(s);
  assert.equal((await save({ enabled: false })).body.needConfirm, true);
  await s.auth.create({ username: 'helper', password: 'secret123', permissions: ['config'], devices: 'all' });
  const h = s.browser();
  await login(h, 'helper');
  assert.equal((await h('POST', 'settings/testoidc', {})).status, 403);
  assert.equal((await h('PATCH', 'users/x', { unlink: true })).status, 403);

  // Another provider ends the logins through the old one, but not that of whoever changes it.
  linkAs(s);
  linkAs(s, 'helper', 'user-2');
  const a = s.browser(), g = s.browser();
  s.provider.claims = { auth_time: now() };
  await a.flow();
  s.provider.sub = 'user-2';
  await g.flow();
  assert.equal((await g('GET', 'overview')).status, 200);
  assert.equal((await a('PATCH', 'settings', { oidc: { enabled: false } })).status, 200);
  assert.deepEqual([(await a('GET', 'overview')).status, (await g('GET', 'overview')).status, (await h('GET', 'overview')).status], [200, 401, 200]);
});

test('users are only created when that is on and a rule fits, and never as administrator', async (t) => {
  const s = await start(t);
  const { provider } = s;
  const role = s.auth.saveRole(null, { name: 'Helpdesk', permissions: ['control', 'apps'] }), viewer = s.auth.saveRole(null, { name: 'Viewer', permissions: [] });
  s.store.data.groups.push({ id: 'g1', name: 'Floor 1' }, { id: 'g2', name: 'Floor 2' });
  const rules = [{ value: 'helpdesk', role: role.id, all: false, groups: ['g1', 'g2'] }, { value: 'staff', role: viewer.id, all: true, groups: [] }];
  assert.equal((await s.api('PATCH', 'settings', { oidc: { rules } })).status, 200);
  const b = s.browser();
  provider.claims = { groups: ['staff', 'helpdesk'], preferred_username: 'admin' };
  assert.match((await b.flow()).error.msg, /is not linked/, 'off by default');
  await s.api('PATCH', 'settings', { oidc: { create: true } });
  provider.claims = { groups: ['guests', 'admin', 'Staff'], preferred_username: 'admin' };
  assert.match((await b.flow()).error.msg, /has no access/);
  assert.equal(s.auth.users.length, 1);

  provider.claims = { groups: ['staff', 'helpdesk'], preferred_username: 'admin', admin: true };
  assert.deepEqual(await b.flow(), { purpose: 'login' });
  const { me } = (await b('GET', 'overview')).body;
  assert.deepEqual([me.username, me.admin, me.permissions, me.groups, me.devices, me.hasPassword], ['admin-2', false, ['control', 'apps'], ['g1', 'g2'], [], false]);
  assert.ok(!b.jar.get('mdm_known'));

  // No other way in, and no way to make one without the provider.
  assert.equal((await login(s.browser(), 'admin-2', '')).status, 401);
  assert.equal((await login(s.browser(), 'admin-2', 'undefined')).status, 401);
  for (const x of s.auth.sessions.values()) x.provenAt = Date.now();
  assert.match((await b('POST', 'me/passkeys/options')).body.msg, /Without a password/);
  assert.equal((await b('DELETE', 'me/oidc')).status, 409);
  assert.equal((await b('POST', 'me/password', { current: '', next: 'newsecret1' })).status, 400);
  assert.equal((await b('POST', 'me/2fa/begin', { password: '' })).status, 400);
  const { id } = me;
  assert.equal((await s.api('PATCH', `users/${id}`, { unlink: true })).status, 409);
  assert.equal((await s.api('PATCH', `users/${id}`, { admin: true })).status, 409);

  // The rules decide again at every login; the claim may also come from the userinfo endpoint.
  provider.claims = {};
  provider.info = { groups: 'staff' };
  await b.flow();
  assert.deepEqual([user(s, 'admin-2').role, user(s, 'admin-2').devices, user(s, 'admin-2').groups], [viewer.id, 'all', []]);
  assert.equal(s.auth.users.length, 2);
  provider.info = { groups: [] };
  assert.match((await s.browser().flow()).error.msg, /has no access/);
  assert.equal(line(s).user, 'admin-2');
  assert.equal((await b('GET', 'overview')).status, 401, 'the old login ends as well');

  // A role that was deleted gives nothing.
  provider.info = { groups: ['helpdesk'] };
  s.auth.removeRole(role.id);
  assert.match((await b.flow()).error.msg, /has no access/);

  // With a password it is an ordinary linked user.
  assert.equal((await s.api('PATCH', `users/${id}`, { password: 'newsecret1' })).status, 200);
  assert.deepEqual(await b.flow(), { purpose: 'login' });
  assert.equal(user(s, 'admin-2').role, viewer.id);
  assert.equal((await s.api('PATCH', `users/${id}`, { unlink: true })).status, 200);
  assert.equal((await login(s.browser(), 'admin-2', 'newsecret1')).status, 200);

  // A deleted user is out right away.
  provider.info = { groups: ['staff'] };
  await b.flow();
  await s.api('DELETE', `users/${user(s, 'jan').id}`);
  assert.equal((await b('GET', 'overview')).status, 401);
});

test('claims: lists, single values and values inside others', () => {
  assert.deepEqual(claimValues({ groups: ['a', 1, {}] }, 'groups'), ['a', '1']);
  assert.deepEqual(claimValues({ realm_access: { roles: ['a'] } }, 'realm_access.roles'), ['a']);
  assert.deepEqual(claimValues({ 'https://x.y/roles': 'a' }, 'https://x.y/roles'), ['a']);
  for (const name of ['constructor', '__proto__', 'constructor.name', 'groups.length', 'none']) assert.deepEqual(claimValues({ groups: 'ab' }, name), [], name);
});

test('confirming through the provider needs a new login there', async (t) => {
  const s = await start(t);
  const { provider } = s;
  linkAs(s);
  await s.auth.create({ username: 'other', password: 'secret123' });
  linkAs(s, 'other', 'user-2');
  const b = s.browser();
  await b.flow();
  const recent = async () => (await b('GET', 'me/recent')).status === 200;
  assert.ok(!(await recent()));
  const confirm = async (claims, sub = 'user-1') => {
    Object.assign(provider, { claims, sub });
    const r = await b.flow('me/confirm/oidc');
    assert.equal(r.purpose, 'confirm');
    return r.error?.msg;
  };
  assert.match(await confirm({}), /auth_time/);
  assert.deepEqual([provider.last.prompt, provider.last.max_age], ['login', '0']);
  assert.match(await confirm({ auth_time: now() - 300 }), /did not ask you to log in again/);
  assert.match(await confirm({ auth_time: now() + 300 }), /did not ask you to log in again/);
  assert.match(await confirm({ auth_time: now() }, 'user-2'), /another account/);
  assert.match(await confirm({ auth_time: now() }, 'user-3'), /another account/);
  assert.ok(!(await recent()));
  assert.match(line(s).action, /^Confirming or linking/);
  assert.equal(await confirm({ auth_time: now() }), undefined);
  assert.ok(await recent());

  // Not for a session that has ended in the meantime.
  provider.claims = { auth_time: now() };
  provider.sub = 'user-1';
  const url = provider.visit((await b('POST', 'me/confirm/oidc')).body.url);
  await b('POST', 'logout');
  assert.match((await b.back(url)).error.msg, /Log in again/);
});

test('two-factor authentication and the password next to the provider', async (t) => {
  const s = await start(t, { oidc: { only: true } });
  await s.auth.create({ username: 'jan', password: 'secret123', permissions: [], devices: 'all' });
  linkAs(s, 'jan');
  linkAs(s, 'admin', 'boss');
  const r = await login(s.browser(), 'jan');
  assert.deepEqual([r.status, r.body.msg], [403, 'You can only log in through the provider']);
  assert.equal((await login(s.browser(), 'jan', 'wrong')).status, 401, 'does not tell who is linked');
  assert.equal((await login(s.browser())).status, 200, 'administrators always can');
  const b = s.browser();
  assert.deepEqual(await b.flow(), { purpose: 'login' });
  await b('POST', 'me/confirm', { secret: 'secret123' });
  assert.equal((await b('DELETE', 'me/oidc')).status, 403);

  s.settings.save({ require2fa: true, oidc: { only: false } });
  assert.ok(!(await b('GET', 'overview')).body.mustSetup2fa, 'the provider takes care of it');
  const p = s.browser();
  await login(p, 'jan');
  assert.ok((await p('GET', 'overview')).body.mustSetup2fa, 'with the password it is still needed');
  const ws = new WebSocket(`ws://${s.host}/api/ws`, { headers: { origin: `http://${s.host}`, cookie: `mdm_sid=${b.jar.get('mdm_sid')}` } });
  await once(ws, 'open');
  ws.close();
});

test('links survive a restart and a backup; a reset on the server removes the link', async (t) => {
  const s = await start(t);
  linkAs(s);
  s.settings.save({ backup: { passphrase: 'long enough' } });
  const file = path.join(s.backups.dir, await s.backups.create());
  delete user(s, 'admin').oidc;
  s.settings.save({ oidc: { enabled: false, issuer: '', clientSecret: '' } });
  const waiting = s.browser();
  await s.api('POST', 'me/confirm', { secret: 'secret123' });
  assert.equal((await s.api('POST', `backups/${path.basename(file)}/restore`, { passphrase: 'long enough' })).status, 200);
  assert.equal((await s.api('GET', 'overview')).status, 401);
  assert.deepEqual(await waiting.flow(), { purpose: 'login' });

  // Another address of the server: the links stay, the address to come back to changes.
  s.settings.save({ httpsUrl: 'https://new.example.com' });
  assert.equal((await waiting('POST', 'login/oidc')).status, 400);
  const r = await waiting('POST', 'login/oidc', undefined, { origin: 'https://new.example.com' });
  assert.equal(new URL(r.body.url).searchParams.get('redirect_uri'), 'https://new.example.com/api/login/oidc/callback');

  await s.stop();
  fs.writeFileSync(path.join(s.dataDir, 'reset.json'), JSON.stringify({ username: 'admin', password: await hash('secret123') }));
  const again = await start(t, { dataDir: s.dataDir, oidc: false });
  assert.equal(user(again, 'admin').oidc, undefined);
  assert.equal(again.oidc.name, 'Home');
});
