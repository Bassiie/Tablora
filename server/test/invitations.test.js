import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/app.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-invite-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const ORIGIN = 'https://mdm.example.com';

async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123', allowHttp: true });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  t.after(async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  const browser = (organization) => {
    let cookie = '';
    return async (method, url, body) => {
      const r = await fetch(`http://127.0.0.1:${a.server.address().port}/api/${url}`, { method, headers: { 'X-MDM': '1', 'content-type': 'application/json', origin: ORIGIN, cookie, ...(organization && { 'X-Organization': organization }) }, body: body && JSON.stringify(body) });
      for (const c of r.headers.getSetCookie()) if (c.startsWith('mdm_sid=')) [cookie] = c.split(';');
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

test('invitation: without a mail server, with a link that works once', async (t) => {
  const s = await start(t);
  assert.equal((await s.api('POST', 'users', { username: 'anna', invite: 'mail', email: 'anna@test.nl' })).status, 409, 'no mail server');
  assert.equal((await s.api('POST', 'users', { username: 'anna', invite: 'other' })).status, 400);
  assert.equal(s.auth.users.length, 1, 'nothing is left behind');
  const made = (await s.api('POST', 'users', { username: 'anna', invite: 'link', permissions: ['control'], devices: 'all' })).body;
  const { link, until } = made.invitation;
  assert.ok(link.startsWith(`${ORIGIN}/#/welcome/0/`));
  assert.ok(Math.abs(until - Date.now() - 3 * 86400_000) < 60_000);
  const [, code] = parts(link);
  assert.ok(!JSON.stringify(s.store.data.users).includes(code), 'only a hash is kept');
  const seen = (await s.api('GET', 'overview')).body.users.find((u) => u.username === 'anna');
  assert.deepEqual([seen.invited, seen.hasPassword, seen.invite], [until, false, undefined]);

  const anna = s.browser();
  for (const password of ['', 'undefined', 'secret123']) assert.equal((await anna('POST', 'login', { username: 'anna', password })).status, 401, 'cannot log in yet');
  s.auth.byAddress.clear('127.0.0.1');
  assert.equal((await anna('POST', 'login/invite/check', { code: 'wrong' })).status, 403);
  assert.deepEqual((await anna('POST', 'login/invite/check', { code })).body, { username: 'anna' });
  assert.equal((await anna('POST', 'login/invite', { code, password: 'short' })).status, 400);
  // At the same moment: only one of them chooses the password.
  const both = await Promise.all([anna('POST', 'login/invite', { code, password: 'tablet-pass-1', language: 'nl' }), s.browser()('POST', 'login/invite', { code, password: 'tablet-pass-2' })]);
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 403]);
  const won = both[0].status === 200 ? 'tablet-pass-1' : 'tablet-pass-2';
  assert.equal((await s.browser()('POST', 'login', { username: 'anna', password: won })).status, 200);
  assert.equal((await anna('POST', 'login/invite/check', { code })).status, 403, 'used');
  const user = s.auth.users.find((u) => u.username === 'anna');
  assert.deepEqual([user.admin, user.permissions, user.invite], [false, ['control'], undefined]);
  assert.equal((await s.api('POST', `users/${user.id}/invite`, { how: 'link' })).status, 409, 'not a way into an account in use');
});

test('invitation: ends when it is replaced, withdrawn, expired, or when the user changes', async (t) => {
  const s = await start(t);
  const make = async (username, extra) => {
    const { body } = await s.api('POST', 'users', { username, invite: 'link', ...extra });
    return { id: body.id, code: parts(body.invitation.link)[1] };
  };
  const works = async (code) => { s.auth.byAddress.clear('127.0.0.1'); return (await s.browser()('POST', 'login/invite/check', { code })).status === 200; };
  const a = await make('first', { email: 'first@test.nl' });
  const again = (await s.api('POST', `users/${a.id}/invite`, { how: 'link' })).body.invitation;
  assert.deepEqual([await works(a.code), await works(parts(again.link)[1])], [false, true]);
  await s.api('PATCH', `users/${a.id}`, { permissions: ['apps'] });
  assert.ok(await works(parts(again.link)[1]), 'other changes do not matter');
  await s.api('PATCH', `users/${a.id}`, { email: 'other@test.nl' });
  assert.equal(await works(parts(again.link)[1]), false, 'it went to another address');

  const b = await make('second');
  assert.equal((await s.api('DELETE', `users/${b.id}/invite`)).status, 200);
  assert.equal((await s.api('DELETE', `users/${b.id}/invite`)).status, 404);
  const c = await make('third');
  s.auth.get(c.id).invite.until = Date.now() - 1;
  const d = await make('fourth');
  await s.api('PATCH', `users/${d.id}`, { password: 'tablet-pass-1' });
  const e = await make('fifth');
  await s.api('DELETE', `users/${e.id}`);
  for (const x of [b, c, d, e]) assert.equal(await works(x.code), false);

  s.auth.byAddress.clear('127.0.0.1');
  const tries = [];
  for (let i = 0; i < 9; i++) tries.push((await s.browser()('POST', 'login/invite/check', { code: 'x' })).status);
  assert.deepEqual([tries[0], tries[8]], [403, 429]);
});

test('invitation: an administrator without a password is not the one that must remain', async (t) => {
  const s = await start(t);
  const { body } = await s.api('POST', 'users', { username: 'boss', invite: 'link', admin: true, server: true });
  const me = s.auth.users.find((u) => u.username === 'admin');
  assert.equal((await s.api('PATCH', `users/${me.id}`, { admin: false })).status, 409);
  assert.equal((await s.api('PATCH', `users/${body.id}`, { admin: true, email: '' })).status, 200);
  const boss = s.browser();
  assert.equal((await boss('POST', 'login/invite', { code: parts(body.invitation.link)[1], password: 'tablet-pass-1' })).status, 200);
  assert.equal((await boss('GET', 'settings')).status, 200);
  assert.equal((await boss('PATCH', `users/${me.id}`, { admin: false })).status, 200);
});

test('invitation: by e-mail', async (t) => {
  const s = await start(t);
  const mail = await smtp(t);
  assert.equal((await s.api('PATCH', 'settings', { smtp: mail.settings, language: 'nl', httpsUrl: 'https://tablora.example.com' })).status, 200);
  assert.equal((await s.api('POST', 'users', { username: 'anna', invite: 'mail' })).status, 400, 'no address');
  assert.equal((await s.api('POST', 'users', { username: 'anna', invite: 'mail', email: 'a@b.nl\r\nBcc: x@y.nl' })).status, 400);
  const { body } = await s.api('POST', 'users', { username: 'anna', invite: 'mail', email: 'anna@test.nl' });
  assert.deepEqual([body.invitation.mailed, body.invitation.link], ['anna@test.nl', undefined], 'the administrator does not get the link');
  assert.match(mail.mails[0], /^To: anna@test.nl$/m);
  assert.ok(!mail.mails[0].includes('alerts@test.nl'));
  assert.match(mail.mails[0], /Subject: Je account voor Tablora/);
  const link = /https:\/\/tablora\.example\.com\/#\/welcome\/0\/[\w-]+/.exec(mail.mails[0])[0];
  assert.equal((await s.browser()('POST', 'login/invite', { code: parts(link)[1], password: 'tablet-pass-1' })).status, 200);

  mail.reject = true;
  const failed = (await s.api('POST', 'users', { username: 'bert', invite: 'mail', email: 'bert@test.nl' })).body.invitation;
  assert.match(failed.error, /Versturen mislukt/);
  assert.equal((await s.browser()('POST', 'login/invite/check', { code: parts(failed.link)[1] })).status, 200, 'to pass on in another way');
});

test('e-mail address: required if the administrator wants that', async (t) => {
  const s = await start(t);
  const plain = (await s.api('POST', 'users', { username: 'old', password: 'tablet-pass-1' })).body;
  assert.equal((await s.api('PATCH', 'settings', { requireEmail: true })).status, 200);
  assert.equal((await s.api('POST', 'users', { username: 'new', password: 'tablet-pass-1' })).status, 400);
  assert.equal((await s.api('POST', 'users', { username: 'new', password: 'tablet-pass-1', email: 'new@test.nl' })).status, 200);
  assert.equal((await s.api('POST', 'users', { username: 'same', password: 'tablet-pass-1', email: 'NEW@test.nl' })).status, 409);
  assert.equal((await s.api('PATCH', `users/${plain.id}`, { permissions: [] })).status, 400);
  assert.equal((await s.api('PATCH', `users/${plain.id}`, { permissions: [], email: 'old@test.nl' })).status, 200);
  assert.equal((await s.browser()('POST', 'login', { username: 'admin', password: 'secret123' })).status, 200, 'without one you can still log in');
});

test('invitation: for the right organization, and not after restoring a backup', async (t) => {
  const s = await start(t);
  const org = (await s.api('POST', 'organizations', { name: 'North', code: 'north' })).body;
  const first = org.hash.split('/').at(-1);
  const north = s.browser(org.id);
  assert.equal((await north('POST', 'setup', { username: 'chief', password: 'tablet-pass-1', code: first })).status, 200);
  const made = (await north('POST', 'users', { username: 'anna', invite: 'link' })).body;
  const [id, code] = parts(made.invitation.link);
  assert.equal(id, org.id);
  assert.equal((await s.browser()('POST', 'login/invite/check', { code })).status, 403, 'not in the main one');
  const wrong = await s.browser('nowhere')('POST', 'login/invite/check', { code });
  assert.deepEqual([wrong.status, wrong.body.msg], [403, 'This link does not work any more. Ask the administrator of the server for a new one']);
  assert.deepEqual((await s.browser(id)('POST', 'login/invite/check', { code })).body, { username: 'anna', name: 'North', organization: 'north' });

  s.settings.save({ backup: { plain: true } });
  const mine = (await s.api('POST', 'users', { username: 'bert', invite: 'link' })).body;
  const file = s.backups.path(await s.backups.create());
  await s.api('DELETE', `users/${mine.id}/invite`);
  assert.equal((await s.api('POST', `backups/${path.basename(file)}/restore`, {})).status, 200);
  assert.ok(s.auth.users.some((u) => u.username === 'bert'));
  assert.equal((await s.browser()('POST', 'login/invite/check', { code: parts(mine.invitation.link)[1] })).status, 403);
});
