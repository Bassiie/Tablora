import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { isWeak } from '../src/passwords.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-people-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const ORIGIN = 'https://mdm.example.com';

async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123', allowHttp: true });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  t.after(async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  const browser = (organization) => {
    let cookie = '', known = '';
    return async (method, url, body) => {
      const r = await fetch(`http://127.0.0.1:${a.server.address().port}/api/${url}`, { method, headers: { 'X-MDM': '1', 'content-type': 'application/json', origin: ORIGIN, cookie: [cookie, url.startsWith('login') && known].filter(Boolean).join('; '), ...(organization && { 'X-Organization': organization }) }, body: body && JSON.stringify(body) });
      for (const c of r.headers.getSetCookie()) if (c.startsWith('mdm_sid=')) [cookie] = c.split(';'); else if (c.startsWith('mdm_known=')) [known] = c.split(';');
      return { status: r.status, body: await r.json().catch(() => null) };
    };
  };
  const api = browser();
  await api('POST', 'login', { username: 'admin', password: 'secret123' });
  return { ...a, browser, api };
}
const parts = (link) => /#\/welcome\/(\w+)\/([\w-]+)/.exec(link).slice(1);

/** Accepts one message per connection, or refuses the sender. */
async function smtp(t) {
  const state = { mails: [], reject: false };
  const s = net.createServer((sock) => {
    let data = null, buf = '';
    sock.on('error', () => {});
    sock.write('220 test\r\n');
    sock.on('data', (b) => {
      buf += b;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data !== null) {
          if (line === '.') { state.mails.push(data.replace(/=\n/g, '').replace(/=3D/g, '=')); data = null; sock.write('250 ok\r\n'); } else data += `${line}\n`;
        } else if (/^MAIL/.test(line) && state.reject) sock.write('550 no\r\n');
        else if (/^DATA/.test(line)) { data = ''; sock.write('354 go on\r\n'); } else if (/^QUIT/.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  t.after(() => s.close());
  return Object.assign(state, { settings: { enabled: true, host: '127.0.0.1', port: s.address().port, security: 'none', from: 'mdm@test.nl', to: ['alerts@test.nl'] } });
}

const PASS = 'tablet-pass-1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Messages are sent without waiting for them. */
const until = async (test) => { for (let i = 0; i < 100 && !test(); i++) await sleep(20); assert.ok(test()); };
const actions = (s) => s.store.log({ limit: 50 }).map((x) => x.action);
async function user(s, username, extra) {
  const made = (await s.api('POST', 'users', { username, password: PASS, devices: 'all', ...extra })).body;
  const b = s.browser();
  const login = (password = PASS, b2 = b) => b2('POST', 'login', { username, password });
  return { id: made.id, b, login };
}

test('blocking a user: right away, everywhere, and back', async (t) => {
  const s = await start(t);
  const anna = await user(s, 'anna');
  assert.equal((await anna.login()).status, 200);
  const seen = async () => (await s.api('GET', 'overview')).body.users.find((u) => u.username === 'anna');
  assert.ok(Math.abs((await seen()).loginAt - Date.now()) < 10_000);
  assert.equal((await seen()).sessions, 1);
  const link = (await s.api('POST', `users/${anna.id}/reset`, { how: 'link' })).body.invitation.link;
  assert.equal((await s.api('PATCH', `users/${anna.id}`, { blocked: 'yes' })).status, 400);
  assert.equal((await s.api('PATCH', `users/${anna.id}`, { blocked: true })).body.blocked, true);
  assert.equal((await anna.b('GET', 'overview')).status, 401);
  assert.equal((await seen()).sessions, 0);
  assert.equal((await s.browser()('POST', 'login/invite/check', { code: parts(link)[1] })).status, 403, 'a link is no way around it');
  assert.equal((await s.api('POST', `users/${anna.id}/reset`, { how: 'link' })).status, 409);
  const right = await anna.login(), wrong = await anna.login('something-else');
  assert.deepEqual([right.status, wrong.status], [403, 401], 'only who knows the password hears why');
  await s.api('PATCH', `users/${anna.id}`, { blocked: false });
  assert.equal((await anna.login()).status, 200);
  assert.ok(['Blocked user', 'Unblocked user'].every((x) => actions(s).includes(x)));
});

test('a last day, and always an administrator who stays', async (t) => {
  const s = await start(t);
  const anna = await user(s, 'anna', { until: Date.now() + 86400_000 });
  await anna.login();
  assert.equal((await anna.b('GET', 'overview')).status, 200);
  s.auth.get(anna.id).until = Date.now() - 1;
  assert.equal((await anna.b('GET', 'overview')).status, 401, 'also somebody who is logged in');
  assert.equal((await anna.login()).status, 403);
  assert.equal((await s.api('PATCH', `users/${anna.id}`, { until: 5 })).status, 400);
  assert.equal((await s.api('PATCH', `users/${anna.id}`, { until: null })).status, 200);
  assert.equal((await anna.login()).status, 200);

  const me = s.auth.users.find((u) => u.username === 'admin');
  for (const body of [{ blocked: true }, { until: Date.now() + 86400_000 }]) assert.equal((await s.api('PATCH', `users/${me.id}`, body)).status, 400, 'not yourself');
  const boss = await user(s, 'boss', { admin: true, server: true, until: Date.now() + 86400_000 });
  await boss.login();
  assert.equal((await boss.b('PATCH', `users/${me.id}`, { blocked: true })).status, 409, 'the other one is only there until tomorrow');
});

test('a backup does not open what was closed since', async (t) => {
  const s = await start(t);
  s.settings.save({ backup: { plain: true } });
  const anna = await user(s, 'anna');
  const file = path.basename(s.backups.path(await s.backups.create()));
  await s.api('PATCH', `users/${anna.id}`, { blocked: true });
  assert.equal((await s.api('POST', `backups/${file}/restore`, {})).status, 200);
  assert.equal(s.auth.get(anna.id).blocked, true);
  assert.equal((await anna.login()).status, 403);
});

test('logging out another user everywhere', async (t) => {
  const s = await start(t);
  const anna = await user(s, 'anna'), chief = await user(s, 'chief', { admin: true });
  const other = s.browser();
  await anna.login(); await anna.login(PASS, other); await chief.login();
  assert.equal((await anna.b('DELETE', `users/${chief.id}/sessions`)).status, 403);
  const me = s.auth.users.find((u) => u.username === 'admin');
  assert.equal((await chief.b('DELETE', `users/${me.id}/sessions`)).status, 403, 'who manages the server is out of reach');
  assert.equal((await s.api('DELETE', `users/${anna.id}/sessions`)).status, 200);
  for (const b of [anna.b, other]) assert.equal((await b('GET', 'overview')).status, 401);
  assert.equal((await chief.b('GET', 'overview')).status, 200);
  assert.equal((await s.api('DELETE', `users/${me.id}/sessions`)).status, 200);
  assert.equal((await s.api('GET', 'overview')).status, 200, 'the own browser stays');
});

test('a link for a new password', async (t) => {
  const s = await start(t);
  const anna = await user(s, 'anna');
  await anna.login();
  const make = async () => parts((await s.api('POST', `users/${anna.id}/reset`, { how: 'link' })).body.invitation.link)[1];
  const old = await make(), code = await make();
  assert.ok(!JSON.stringify((await s.api('GET', 'overview')).body).includes(s.auth.get(anna.id).reset.hash), 'not even the hash');
  assert.equal((await anna.b('GET', 'overview')).status, 200, 'nothing changes until it is used');
  const b = s.browser();
  assert.equal((await b('POST', 'login/invite/check', { code: old })).status, 403);
  assert.deepEqual((await b('POST', 'login/invite/check', { code })).body, { username: 'anna', reset: true });
  assert.equal((await b('POST', 'login/invite', { code, password: 'football1!' })).status, 400, 'too easy');
  assert.deepEqual((await b('POST', 'login/invite', { code, password: 'tablet-pass-2' })).body, { ok: true });
  assert.equal((await b('GET', 'overview')).status, 200);
  assert.equal((await anna.b('GET', 'overview')).status, 401, 'other browsers are logged out');
  assert.equal((await b('POST', 'login/invite/check', { code })).status, 403, 'once');

  // Two-factor authentication is not skipped.
  const next = await make();
  s.auth.get(anna.id).totp = { secret: 'JBSWY3DPEHPK3PXP', last: 0, recovery: [] };
  const c = s.browser();
  assert.deepEqual((await c('POST', 'login/invite', { code: next, password: 'tablet-pass-3' })).body, { ok: true, login: true });
  assert.equal((await c('GET', 'overview')).status, 401);
  assert.equal((await anna.login('tablet-pass-3', c)).body.needCode, true);

  const last = await make();
  await s.api('PATCH', `users/${anna.id}`, { password: 'tablet-pass-4' });
  assert.equal((await b('POST', 'login/invite/check', { code: last })).status, 403, 'another password ends it');
  const gone = await make();
  await s.api('DELETE', `users/${anna.id}/reset`);
  assert.equal((await b('POST', 'login/invite/check', { code: gone })).status, 403);
});

test('forgot password: off by default, and never tells who exists', async (t) => {
  const s = await start(t);
  const mail = await smtp(t);
  const ask = async (name, b = s.browser()) => { const r = await b('POST', 'login/forgot', { name }); await sleep(150); return r; };
  assert.deepEqual((await s.browser()('GET', 'login/oidc')).body, { name: null, forgot: false });
  assert.equal((await s.api('PATCH', 'settings', { forgot: true })).status, 400, 'needs mail');
  assert.equal((await s.api('PATCH', 'settings', { forgot: true, smtp: mail.settings })).status, 400, 'and an address');
  const anna = await user(s, 'anna', { email: 'anna@test.nl' });
  await s.api('PATCH', 'settings', { smtp: mail.settings, httpsUrl: 'https://tablora.example.com' });
  assert.deepEqual((await ask('anna')).body, { ok: true });
  assert.equal(mail.mails.length, 0, 'off');
  assert.equal((await s.api('PATCH', 'settings', { forgot: true })).status, 200);
  assert.equal((await s.browser()('GET', 'login/oidc')).body.forgot, true);
  assert.deepEqual((await ask('nobody')).body, { ok: true });
  assert.equal(mail.mails.length, 0);
  assert.deepEqual((await ask('ANNA@test.nl')).body, { ok: true });
  await until(() => mail.mails.length === 1);
  assert.match(mail.mails[0], /^To: anna@test.nl$/m);
  const [, code] = parts(/https:\/\/tablora\.example\.com\/#\/welcome\/0\/[\w-]+/.exec(mail.mails[0])[0]); // not the address of the request
  assert.ok(s.auth.get(anna.id).reset.until < Date.now() + 3600_001);
  const tries = [];
  for (let i = 0; i < 3; i++) tries.push((await ask('anna')).status);
  assert.deepEqual(tries, [200, 200, 429], 'per address');
  assert.equal((await s.browser()('POST', 'login/invite/check', { code })).status, 403, 'a newer one replaced it');
  const count = mail.mails.length;
  assert.ok(count <= 3, 'per user');
});

test('forgot password: an unknown organization answers like one that is there', async (t) => {
  const s = await start(t);
  const mail = await smtp(t);
  const org = (await s.api('POST', 'organizations', { name: 'North', code: 'north', mine: true })).body;
  await s.api('PATCH', 'settings', { smtp: mail.settings, httpsUrl: 'https://tablora.example.com', forgot: true });
  const anna = await user(s, 'anna', { email: 'anna@test.nl', organizations: { [org.id]: { admin: false, permissions: ['control'] } } });
  await user(s, 'bert', { email: 'bert@test.nl' });
  for (const name of ['north', 'nowhere']) {
    assert.deepEqual((await s.browser(name)('GET', 'login/oidc')).body, { name: null, forgot: true });
    const tries = [];
    for (let i = 0; i < 6; i++) { const r = await s.browser(name)('POST', 'login/forgot', { name: i ? 'x' : 'bert' }); tries.push([r.status, r.body.ok]); }
    assert.deepEqual(tries, [...Array(5).fill([200, true]), [429, undefined]], name);
  }
  await sleep(200);
  assert.equal(mail.mails.length, 0, 'somebody of the server without access there');
  s.organizations.central.about(org.id).forgot('1.2.3.4', 'anna');
  await until(() => mail.mails.length === 1);
  assert.match(mail.mails[0], /welcome\/0\//);
  assert.ok(s.auth.get(anna.id).reset);
});

test('a message to the user when the account changes', async (t) => {
  const s = await start(t);
  const mail = await smtp(t);
  const anna = await user(s, 'anna', { email: 'anna@test.nl' });
  await anna.login();
  await anna.b('PATCH', 'me', { language: 'nl' });
  await anna.b('POST', 'me/password', { current: PASS, next: 'tablet-pass-2' });
  await sleep(100);
  assert.equal(mail.mails.length, 0, 'without a mail server nothing happens');
  await s.api('PATCH', 'settings', { smtp: mail.settings });
  await anna.b('POST', 'me/password', { current: 'tablet-pass-2', next: 'tablet-pass-3' });
  await until(() => mail.mails.length === 1);
  assert.match(mail.mails[0], /^To: anna@test.nl$/m);
  assert.match(mail.mails[0], /Je wachtwoord is gewijzigd\./);
  assert.ok(!mail.mails[0].includes('tablet-pass'));
  await s.api('PATCH', `users/${anna.id}`, { password: 'tablet-pass-4', email: 'new@test.nl' });
  await until(() => mail.mails.length === 3);
  assert.ok(mail.mails.slice(1).every((m) => /^To: anna@test.nl$/m.test(m)), 'to the old address, which the user can still read');
  mail.reject = true;
  assert.equal((await s.api('PATCH', `users/${anna.id}`, { password: 'tablet-pass-5' })).status, 200, 'a broken mail server stops nothing');
  await sleep(100);
});

test('a message after logging in with a new browser', async (t) => {
  const s = await start(t);
  const mail = await smtp(t);
  await s.api('PATCH', 'settings', { smtp: mail.settings });
  const anna = await user(s, 'anna', { email: 'anna@test.nl' });
  const count = async (n, what) => { await until(() => mail.mails.length >= n); await sleep(100); assert.equal(mail.mails.length, n, what); };
  await anna.login('wrong-pass-1');
  await anna.login();
  await count(1);
  assert.match(mail.mails[0], /was not used for it before/);
  await anna.login();
  await count(1, 'the same browser');
  await anna.b('POST', 'me/password', { current: PASS, next: 'tablet-pass-2' });
  await count(2);
  await anna.login('tablet-pass-2');
  await count(2, 'still known after choosing another password in it');
  for (let i = 0; i < 8; i++) await anna.login('tablet-pass-2', s.browser());
  await sleep(200);
  assert.ok(mail.mails.length <= 7, 'nobody can fill the mailbox');
});

test('two-factor authentication for every organization', async (t) => {
  const s = await start(t);
  const org = (await s.api('POST', 'organizations', { name: 'North', code: 'north', mine: true })).body;
  const north = s.organizations.running.get(org.id);
  await north.auth.create({ username: 'bert', password: PASS, admin: true });
  const bert = s.browser('north');
  await bert('POST', 'login', { username: 'bert', password: PASS });
  assert.equal((await bert('PATCH', 'settings', { force2fa: false })).status, 403);
  assert.equal((await s.api('PATCH', 'settings', { force2fa: true })).status, 400, 'first the own account');
  s.auth.users[0].totp = { secret: 'JBSWY3DPEHPK3PXP', last: 0, recovery: [] };
  assert.equal((await s.api('PATCH', 'settings', { force2fa: true })).status, 200);
  assert.equal((await bert('GET', 'overview')).body.mustSetup2fa, true);
  assert.equal(north.settings.view().force2fa, true);
  assert.equal(north.store.data.system?.force2fa, undefined, 'it stays a setting of the server');
  await s.api('PATCH', 'settings', { force2fa: false });
  assert.ok(!(await bert('GET', 'overview')).body.mustSetup2fa);
});

test('passwords that are easy to guess', async (t) => {
  for (const p of ['password', 'Password1!', 'FOOTBALL', 'sunshine12', 'aaaaaaaaaa', '12121212', 'tablora123']) assert.ok(isWeak(p), p);
  assert.ok(isWeak('annika99', 'annika'));
  for (const p of ['secret123', 'tablet-pass-1', 'correct horse battery', 'sunshine in the garden']) assert.ok(!isWeak(p), p);
  const s = await start(t);
  assert.equal((await s.api('POST', 'users', { username: 'annika', password: 'annika99' })).status, 400);
  assert.equal((await s.api('POST', 'me/password', { current: 'secret123', next: 'password1' })).status, 400);
});
