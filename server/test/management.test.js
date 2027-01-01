import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import nodeTls from 'node:tls';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { Store } from '../src/store.js';
import { checkTotp, stepNow, totp } from '../src/totp.js';
import { EVENTS } from '../src/alerts.js';
import { alertMail } from '../src/mail.js';
import { NOTICES } from '../web/src/alerts.js';
import * as web from '../web/src/workflows.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const tmp = (n) => fs.mkdtempSync(path.join(root, n));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 300; i++) { if (await f()) return; await sleep(10); } assert.fail('takes too long'); };

async function start(options) {
  const a = await createApp({ adminPassword: 'secret123', mailDelay: 20, ...options });
  for (const s of [a.server, a.httpsServer].filter(Boolean)) { s.listen(0, '127.0.0.1'); await once(s, 'listening'); }
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const c = { cookie: '' };
  const api = (method, url, body, headers) => fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie: c.cookie, 'content-type': 'application/json', ...headers }, body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
  const login = async (extra, username = 'admin', password = 'secret123') => {
    const r = await api('POST', 'login', { username, password, ...extra });
    if (r.ok) c.cookie = r.headers.get('set-cookie').split(';')[0];
    return r;
  };
  const stop = async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  const tablet = async (state) => {
    const code = await a.enrollments.create({ name: 'Kitchen', server: 'http://10.0.0.2:8080' }, 'test');
    const r = a.devices.enroll({ token: code.token });
    const headers = { authorization: `Bearer ${r.deviceId}:${r.deviceToken}` };
    const connect = async () => {
      const ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers });
      ws.on('error', () => {});
      ws.on('message', (m) => { const j = JSON.parse(m); if (j.id) ws.send(JSON.stringify({ type: 'result', id: j.id, ok: true })); });
      await once(ws, 'open');
      ws.state = (s) => ws.send(JSON.stringify({ type: 'state', state: s }));
      if (state) ws.state(state);
      return ws;
    };
    return { id: r.deviceId, headers, connect, ws: await connect() };
  };
  return { ...a, base, c, api, login, stop, tablet };
}

/** The smallest SMTP server that nodemailer accepts. */
async function smtp() {
  const mails = [];
  const state = { mails, reject: false };
  const s = net.createServer((sock) => {
    sock.on('error', () => {});
    let data = null, buf = '';
    sock.write('220 test\r\n');
    sock.on('data', (b) => {
      buf += b;
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (data !== null) {
          if (line === '.') { mails.push(data); data = null; sock.write('250 ok\r\n'); } else data += `${line}\n`;
        } else if (/^EHLO/.test(line)) sock.write('250 test\r\n');
        else if (/^MAIL/.test(line) && state.reject) sock.write('550 no\r\n');
        else if (/^DATA/.test(line)) { data = ''; sock.write('354 go on\r\n'); } else if (/^QUIT/.test(line)) sock.end('221 bye\r\n');
        else sock.write('250 ok\r\n');
      }
    });
  });
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  return Object.assign(state, { port: s.address().port, close: () => s.close() });
}
const decoded = (mail) => mail.replace(/=\n/g, '').replace(/((?:=[0-9A-F]{2})+)/g, (h) => Buffer.from(h.replaceAll('=', ''), 'hex').toString()).replace(/=\?UTF-8\?Q\?(.*?)\?=/g, (_, x) => x.replaceAll('_', ' '));

test('totp follows RFC 6238 and a code works once', () => {
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 1), '287082');
  assert.equal(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(1111111109 / 30)), '081804');
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const step = checkTotp(secret, totp(secret, stepNow()));
  assert.ok(step);
  assert.equal(checkTotp(secret, totp(secret, step), step), 0);
  assert.equal(checkTotp(secret, 'abc'), 0);
});

test('two-factor authentication', async () => {
  const s = await start({ dataDir: tmp('2fa') });
  assert.equal((await s.login()).status, 200);
  assert.equal((await s.api('PATCH', 'settings', { require2fa: true })).status, 400, 'an administrator cannot lock themselves out');
  assert.equal((await s.api('POST', 'me/2fa/begin', { password: 'wrong' })).status, 400);
  const { secret, qr } = await (await s.api('POST', 'me/2fa/begin', { password: 'secret123' })).json();
  assert.match(qr, /<svg/);
  assert.equal((await s.api('POST', 'me/2fa/finish', { code: '000000' })).status, 400);
  const step = stepNow(); // once, because the next 30 seconds can begin during the test
  const { recovery } = await (await s.api('POST', 'me/2fa/finish', { code: totp(secret, step) })).json();
  assert.equal(recovery.length, 10);
  const o = await (await s.api('GET', 'overview')).text();
  assert.ok(!o.includes(secret) && !o.includes('"recovery"') && !recovery.some((x) => o.includes(x)) && JSON.parse(o).me.twofa);

  const no = await s.login();
  assert.equal(no.status, 401);
  assert.equal((await no.json()).needCode, true);
  assert.equal((await s.login({ code: totp(secret, step) })).status, 401, 'the code of the confirmation was already used');
  assert.equal((await s.login({ code: totp(secret, step + 1) })).status, 200);
  assert.equal((await s.login({ code: recovery[0].toUpperCase() })).status, 200);
  assert.equal((await s.login({ code: recovery[0] })).status, 401, 'a recovery code works once');

  assert.equal((await s.api('PATCH', 'settings', { require2fa: true })).status, 200);
  await s.api('POST', 'users', { username: 'child', password: 'tablet-pass-1', devices: 'all', permissions: ['control'] });
  const admin = s.c.cookie;
  assert.equal((await s.login({}, 'child', 'tablet-pass-1')).status, 200);
  assert.deepEqual(Object.keys(await (await s.api('GET', 'overview')).json()).sort(), ['me', 'mustSetup2fa']);
  assert.equal((await s.api('POST', 'devices/x/actions/reload')).status, 403);
  s.c.cookie = admin;
  const me = s.auth.users.find((u) => u.username === 'admin');
  assert.equal((await s.api('PATCH', `users/${me.id}`, { reset2fa: true })).status, 200);
  assert.equal(me.totp, undefined);
  await s.stop();
});

test('roles: a change applies right away, and own permissions never linger', async () => {
  const dataDir = tmp('r');
  const s = await start({ dataDir });
  await s.login();
  const admin = s.c.cookie;
  const { id, ws } = await s.tablet({ battery: 50 });
  const call = async (...a) => { const r = await s.api(...a); return { status: r.status, body: await r.json() }; };
  for (const name of ['', '  ', 'x'.repeat(61), 5]) assert.equal((await call('POST', 'roles', { name, permissions: [] })).status, 400);
  assert.equal((await call('POST', 'roles', { name: 'X', permissions: ['admin'] })).status, 400);
  const role = (await call('POST', 'roles', { name: ' Helpdesk ', permissions: ['control'] })).body;
  assert.equal(role.name, 'Helpdesk');
  assert.equal((await call('POST', 'roles', { name: 'helpdesk', permissions: [] })).status, 409);
  assert.equal((await call('POST', 'users', { username: 'ann', password: 'tablet-pass-1', devices: 'all', role: 'nope' })).status, 404);
  const ann = (await call('POST', 'users', { username: 'ann', password: 'tablet-pass-1', devices: 'all', permissions: ['config', 'apps'] })).body;

  await s.login({}, 'ann', 'tablet-pass-1');
  const user = s.c.cookie;
  const as = async (cookie, f) => { s.c.cookie = cookie; try { return await f(); } finally { s.c.cookie = admin; } };
  const may = (action, body) => as(user, async () => (await s.api('POST', `devices/${id}/actions/${action}`, body)).status);
  const seen = () => as(user, async () => (await call('GET', 'overview')).body);
  s.c.cookie = admin;
  assert.equal(await may('relock'), 200);
  assert.equal(await may('reload'), 403);

  // The role replaces the own permissions, also in what the server stores and shows.
  assert.deepEqual((await call('PATCH', `users/${ann.id}`, { role: role.id, permissions: ['config'] })).body.permissions, ['control']);
  assert.deepEqual(s.auth.get(ann.id).permissions, []);
  assert.deepEqual([await may('relock'), await may('reload')], [403, 200]);
  let o = await seen();
  assert.deepEqual([o.me.permissions, o.devices[0].config, o.releases, o.roles], [['control'], undefined, [], undefined]);

  // Changing the role: at once, and open screens are closed.
  const ui = new WebSocket(`${s.base.replace('http', 'ws')}/api/ws`, { headers: { cookie: user, origin: s.base } });
  await once(ui, 'open');
  const closed = once(ui, 'close');
  assert.equal((await call('PATCH', `roles/${role.id}`, { permissions: ['config'] })).status, 200);
  assert.equal((await closed)[0], 4003);
  assert.deepEqual([await may('relock'), await may('reload')], [200, 403]);
  o = await seen();
  assert.ok(o.devices[0].config);
  assert.ok(o.profiles[0].config);

  const used = await call('DELETE', `roles/${role.id}`);
  assert.deepEqual([used.status, used.body.params], [409, { names: 'ann' }]);
  assert.equal(await as(user, async () => (await s.api('POST', 'roles', { name: 'Mine', permissions: ['config'] })).status), 403);

  // Away from the role without choosing anything: nothing is left.
  await call('PATCH', `users/${ann.id}`, { role: null });
  assert.deepEqual([await may('relock'), await may('reload')], [403, 403]);
  await call('PATCH', `users/${ann.id}`, { role: role.id });
  await call('PATCH', `users/${ann.id}`, { permissions: ['control'] });
  assert.deepEqual([await may('relock'), await may('reload'), s.auth.get(ann.id).role], [403, 200, undefined]);
  assert.equal((await call('DELETE', `roles/${role.id}`)).status, 200);

  // A role that is missing, for example in a damaged file, grants nothing.
  Object.assign(s.auth.get(ann.id), { role: role.id, permissions: ['control', 'config'] });
  assert.deepEqual([await may('relock'), await may('reload')], [403, 403]);
  const log = s.store.log().map((a) => a.action);
  for (const a of ['Created role', 'Changed role', 'Deleted role']) assert.ok(log.includes(a), a);
  ws.terminate();
  await s.stop();

  // Data from before there were roles.
  const again = new Store(dataDir);
  const { roles, ...old } = again.data;
  again.replace(old);
  assert.deepEqual(again.data.roles, []);
  again.close();
});

test('https with our own certificate', async () => {
  const dataDir = tmp('tls');
  const s = await start({ dataDir, tls: {}, httpsPort: 8443 });
  const port = s.httpsServer.address().port;
  const r = await fetch(`${s.base}/`, { redirect: 'manual' });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), 'https://127.0.0.1:8443/');
  assert.equal((await s.login()).status, 403, 'no password over http');

  const call = (method, url, body, cookie, opts) => new Promise((ok, no) => {
    const q = https.request({ host: '127.0.0.1', port, path: url, method, ca: s.tls.ca, headers: { 'X-MDM': '1', 'content-type': 'application/json', ...(cookie && { cookie }) }, ...opts }, async (res) => {
      let t = '';
      for await (const c of res) t += c;
      ok({ status: res.statusCode, headers: res.headers, text: t });
    });
    q.on('error', no);
    q.end(body && JSON.stringify(body));
  });
  const l = await call('POST', '/api/login', { username: 'admin', password: 'secret123' });
  assert.equal(l.status, 200);
  assert.match(l.headers['set-cookie'][0], /Secure/);
  const cookie = l.headers['set-cookie'][0].split(';')[0];
  await assert.rejects(call('GET', '/', null, null, { ca: undefined }), /certificate/);

  const patch = { httpsUrl: 'https://192.168.1.10:8443', httpUrl: 'http://192.168.1.10:8080', names: ['mdm.local'] };
  assert.equal((await call('PATCH', '/api/settings', patch, cookie)).status, 200);
  const sock = nodeTls.connect({ host: '127.0.0.1', port, ca: s.tls.ca, servername: 'mdm.local' });
  await once(sock, 'secureConnect');
  assert.ok(sock.authorized);
  const peer = sock.getPeerCertificate(true);
  assert.match(peer.subjectaltname, /192\.168\.1\.10/);
  // Same calculation as PinnedTrust in the app: SHA-256 of the public key of the CA that is sent along.
  const spki = new crypto.X509Certificate(peer.issuerCertificate.raw).publicKey.export({ type: 'spki', format: 'der' });
  assert.equal(crypto.createHash('sha256').update(spki).digest('base64url'), s.tls.pin);
  sock.destroy();

  const e = JSON.parse((await call('POST', '/api/enrollments', { server: patch.httpsUrl }, cookie)).text);
  assert.equal(e.pin, s.tls.pin);
  assert.equal(JSON.parse((await call('POST', '/api/enrollments', { server: 'https://proxy.example' }, cookie)).text).pin, undefined);
  const { pin } = s.tls;
  await s.stop();
  const again = await start({ dataDir, tls: {} });
  assert.equal(again.tls.pin, pin, 'the fingerprint stays the same after a restart');
  await again.stop();
});

test('behind a reverse proxy', async () => {
  const s = await start({ dataDir: tmp('proxy'), tls: {}, allowHttp: false });
  const early = { 'X-Forwarded-Proto': 'https' };
  assert.equal((await s.api('POST', 'login', { username: 'admin', password: 'secret123' }, early)).status, 403, 'the proxy is not trusted by itself');
  s.settings.save({ trustProxy: true });
  await s.applySettings();
  assert.equal((await s.login()).status, 403, 'directly over http stays closed');
  const h = { 'X-Forwarded-Proto': 'https' };
  const l = await s.api('POST', 'login', { username: 'admin', password: 'secret123' }, h);
  assert.equal(l.status, 200);
  assert.match(l.headers.get('set-cookie'), /Secure/);
  s.c.cookie = l.headers.get('set-cookie').split(';')[0];
  const url = 'https://mdm.example.com';
  const v = await (await s.api('PATCH', 'settings', { httpsUrl: url }, h)).json();
  assert.equal(v.tls.own, false);
  const e = await (await s.api('POST', 'enrollments', { server: url }, h)).json();
  assert.ok(e.token && !e.pin, 'the tablet trusts the certificate of the proxy, not ours');
  await s.stop();
});

test('e-mail alerts', async () => {
  const mail = await smtp();
  const s = await start({ dataDir: tmp('mail') });
  await s.login();
  const cfg = { host: '127.0.0.1', port: mail.port, security: 'none', user: '', password: 'smtpsecret', from: 'mdm@test.nl', to: ['me@test.nl', 'you@test.nl'] };
  assert.equal((await s.api('PATCH', 'settings', { smtp: { enabled: true } })).status, 400);
  assert.equal((await s.api('PATCH', 'settings', { smtp: { to: ['a@b.nl\r\nBcc: x@y.nl'] } })).status, 400);
  const r = await s.api('PATCH', 'settings', { smtp: { ...cfg, enabled: true } });
  assert.equal(r.status, 200);
  const view = await r.text();
  assert.ok(!view.includes('smtpsecret') && JSON.parse(view).smtp.passwordSet);
  assert.equal((await s.api('POST', 'settings/testmail', { host: 'evil.test' })).status, 400, 'a stored password does not go to another server');
  assert.equal((await s.api('POST', 'settings/testmail', {})).status, 200);
  assert.match(mail.mails[0], /To: me@test.nl, you@test.nl/);
  assert.match(mail.mails[0], /multipart\/alternative[\s\S]*text\/plain[\s\S]*text\/html[\s\S]*Content-ID: <tablora>/);
  mail.mails.length = 0;
  assert.equal((await s.api('PATCH', 'settings', { httpsUrl: 'https://mdm.test' })).status, 200);

  const ok = { battery: 80, charging: true, batteryTemp: 30, storageFree: 50, storageTotal: 100 };
  const t = await s.tablet(ok);
  t.ws.state({ ...ok, battery: 10, charging: false, batteryTemp: 50 });
  await until(() => mail.mails.length === 1);
  assert.match(decoded(mail.mails[0]), /Subject: Tablora: 2 alerts[\s\S]*battery almost empty \(10%\)[\s\S]*too warm \(50/);
  assert.ok(decoded(mail.mails[0]).includes(`href="https://mdm.test/#/device/${t.id}"`));
  t.ws.state({ ...ok, battery: 11, charging: false, batteryTemp: 44 });
  await sleep(100);
  assert.equal(mail.mails.length, 1, 'the same problem does not mail again');
  assert.equal(s.devices.view(t.id).alerts.length, 2);

  mail.reject = true;
  t.ws.state(ok);
  await until(() => s.mailer.lastError);
  assert.equal(s.mailer.queue.length, 2, 'is kept during an outage');
  mail.reject = false;
  await s.mailer.flush();
  assert.match(decoded(mail.mails[1]), /fine again/);
  assert.equal(s.devices.view(t.id).alerts.length, 0);

  t.ws.close();
  await until(() => !s.devices.conns.size);
  s.alerts.check(t.id);
  assert.equal(s.devices.view(t.id).alerts.length, 0, 'shortly offline is no problem');
  s.alerts.check(t.id, Date.now() + 16 * 60_000);
  await until(() => mail.mails.length === 3);
  assert.match(decoded(mail.mails[2]), /Kitchen: offline/);
  const back = await t.connect();
  back.state(ok);
  await until(() => mail.mails.length === 4);
  assert.match(decoded(mail.mails[3]), /online again/);
  back.send(JSON.stringify({ type: 'install', status: 'failed', package: 'nl.x', reason: 'no space' }));
  await until(() => mail.mails.length === 5);
  back.terminate();
  await s.stop();
  mail.close();
});

test('the look of an e-mail: escaped, with the company logo and a link only when possible', () => {
  const item = { at: 0, event: 'update', recovery: false, id: 'abc', tablet: '<b>Hall</b>', message: 'installation of x failed: "<img src=x>"', text: 'x' };
  const look = { language: 'nl', logo: '', url: '', time: () => 'now' };
  const plain = alertMail([item], look);
  assert.ok(!/<b>|<img src=x/.test(plain.html) && plain.html.includes('&#60;b&#62;Hall'));
  assert.ok(!plain.html.includes('<a '), 'without an address there is nothing to open');
  assert.match(plain.html, /Er is iets dat je aandacht nodig heeft[\s\S]*Probleem[\s\S]*Installation of x/);
  const own = alertMail([item, { ...item, recovery: true }], { ...look, logo: 'data:image/png;base64,AAAA', url: 'https://mdm.test' });
  assert.deepEqual([own.attachments.length, own.attachments[0].cid, own.attachments[0].content.length], [1, 'company', 3]);
  assert.match(own.html, /cid:company[\s\S]*2 meldingen[\s\S]*Problemen: 1 &middot; Opgelost: 1/);
});

test('which alerts are sent is a choice per channel', async () => {
  assert.deepEqual([...Object.keys(web.PROBLEMS), ...Object.keys(NOTICES)].sort(), [...EVENTS].sort(), 'the page lists every kind');
  const s = await start({ dataDir: tmp('skip') });
  await s.login();
  const set = (patch) => s.api('PATCH', 'settings', patch);
  for (const skip of ['battery', ['nope'], [1]]) assert.equal((await set({ smtp: { skip } })).status, 400);
  const smtpOn = { enabled: true, host: '127.0.0.1', port: 9, security: 'none', from: 'a@b.nl', to: ['a@b.nl'], skip: ['battery'] };
  assert.equal((await set({ smtp: smtpOn, webhook: { enabled: true, url: 'http://127.0.0.1:9/', skip: ['login'] } })).status, 200);
  for (const event of ['battery', 'login', 'temp']) s.alerts.event('online again', {}, 'X', { event });
  assert.deepEqual([s.mailer, s.webhook].map((c) => c.queue.map((m) => m.event)), [['login', 'temp'], ['battery', 'temp']]);
  assert.equal((await set({ smtp: { recovery: false } })).status, 200);
  assert.deepEqual(s.settings.all.smtp.skip, ['battery'], 'the other form leaves it alone');
  await s.stop();
});

test('webhook: JSON and ntfy, tries again, and keeps the token secret', async () => {
  const seen = [];
  let answer = 200;
  const hook = http.createServer((req, res) => {
    let body = '';
    req.on('data', (b) => (body += b)).on('end', () => {
      seen.push({ path: req.url, headers: req.headers, body, answer });
      res.writeHead(answer, { location: '/elsewhere' }).end('x'.repeat(100_000));
    });
  });
  hook.listen(0, '127.0.0.1');
  await once(hook, 'listening');
  const url = `http://127.0.0.1:${hook.address().port}/hook/pathsecret`;
  const warned = [];
  const { warn } = console;
  console.warn = (...x) => warned.push(x.join(' '));
  const dataDir = tmp('hook');
  let s = await start({ dataDir });
  await s.login();
  const set = (webhook) => s.api('PATCH', 'settings', { webhook });
  for (const bad of [{ enabled: true }, { url: 'ftp://x/y' }, { url: 'http://me:pw@x/y' }, { token: 'a\r\nX: y' }, { format: 'xml' }]) assert.equal((await set(bad)).status, 400, JSON.stringify(bad));
  const saved = await set({ enabled: true, url, token: 'tk_secret' });
  assert.equal(saved.status, 200);
  const view = await saved.text();
  assert.ok(!view.includes('tk_secret') && JSON.parse(view).webhook.tokenSet);
  assert.equal((await s.api('POST', 'settings/testwebhook', { url: 'http://evil.test/' })).status, 400, 'a stored token does not go to another server');
  assert.equal((await s.api('POST', 'settings/testwebhook', {})).status, 200);
  assert.equal(seen[0].headers.authorization, 'Bearer tk_secret');
  assert.equal(JSON.parse(seen[0].body).event, 'test');

  const ok = { battery: 80, charging: true, batteryTemp: 30, storageFree: 50, storageTotal: 100 };
  const t = await s.tablet(ok);
  s.devices.rename(t.id, 'Küche 😀');
  seen.length = 0;
  t.ws.state({ ...ok, battery: 10, charging: false });
  await until(() => seen.length === 1);
  const { time, ...rest } = JSON.parse(seen[0].body);
  assert.ok(Math.abs(Date.parse(time) - Date.now()) < 5000);
  assert.deepEqual(rest, { event: 'battery', recovery: false, tablet: 'Küche 😀', message: 'battery almost empty (10%)', text: 'Küche 😀: battery almost empty (10%)' });

  // The second of two messages fails: only that one is repeated, also after a restart. A redirect counts as a failure.
  answer = 302;
  t.ws.state({ ...ok, batteryTemp: 50 });
  await until(() => s.webhook.lastError);
  assert.equal(s.webhook.lastError, 'HTTP 302');
  assert.ok(!seen.some((x) => x.path === '/elsewhere'));
  assert.equal(s.webhook.queue.length, 2);
  answer = 200;
  const { deliver } = s.webhook;
  s.webhook.deliver = (c, m) => (m.event === 'temp' ? Promise.reject(new Error('HTTP 500')) : deliver.call(s.webhook, c, m));
  await s.webhook.flush();
  assert.deepEqual(s.webhook.queue.map((m) => m.event), ['temp']);
  assert.equal(s.mailer.queue.length, 0, 'e-mail is off');
  t.ws.terminate();
  await s.stop();
  seen.length = 0;
  s = await start({ dataDir });
  await s.login();
  await until(() => seen.length === 1);
  assert.equal(JSON.parse(seen[0].body).event, 'temp');
  await until(() => !s.webhook.queue.length);

  seen.length = 0;
  assert.equal((await set({ format: 'ntfy', recovery: false, token: '' })).status, 200);
  s.alerts.event('online again', {}, 'Küche 😀', { event: 'offline', recovery: true });
  s.alerts.event('kiosk unlocked with the PIN', {}, 'Küche 😀', { event: 'unlocked' });
  await until(() => seen.length === 1);
  await sleep(60);
  assert.equal(seen.length, 1, 'no message about the recovery');
  const { headers, body } = seen[0];
  assert.equal(body, 'kiosk unlocked with the PIN');
  assert.equal(Buffer.from(/^=\?UTF-8\?B\?(.+)\?=$/.exec(headers.title)[1], 'base64').toString(), 'Tablora: Küche 😀');
  assert.deepEqual([headers.tags, headers.authorization], ['warning', undefined]);

  // Too old, or nobody there. Neither the address nor the token shows up anywhere.
  await set({ token: 'tk_secret' });
  hook.closeAllConnections();
  hook.close();
  const r = await s.api('POST', 'settings/testwebhook', {});
  assert.equal(r.status, 502);
  const error = await r.text();
  assert.match(error, /ECONNREFUSED/);
  s.webhook.queue.push({ at: Date.now() - 25 * 3600_000, event: 'other', message: 'old' });
  s.alerts.event('online again', {}, 'X');
  await until(() => s.webhook.lastError);
  assert.equal(s.webhook.queue.length, 1);
  console.warn = warn;
  assert.ok(warned.length);
  for (const x of [error, warned.join(), JSON.stringify(s.store.log())]) assert.ok(!/tk_secret|pathsecret/.test(x));

  await s.api('POST', 'users', { username: 'child', password: 'tablet-pass-1', devices: 'all', permissions: ['config'] });
  await s.login({}, 'child', 'tablet-pass-1');
  assert.equal((await s.api('POST', 'settings/testwebhook', { url })).status, 403);
  assert.equal((await set({ enabled: false })).status, 403);
  await s.stop();
});

test('making a backup and restoring it on another server', async () => {
  const a = await start({ dataDir: tmp('a'), tls: {}, allowHttp: true });
  await a.login();
  const t = await a.tablet();
  const apk = crypto.randomBytes(300_000);
  a.store.data.releases.push({ id: 'apk1', package: 'nl.x', versionCode: 1, versionName: '1', cert: null });
  fs.writeFileSync(a.store.apkPath({ id: 'apk1' }), apk);
  await a.api('PATCH', 'settings', { backup: { passphrase: 'long passphrase é' } });
  const v = await (await a.api('POST', 'backups')).json();
  assert.equal(v.backups.length, 1);
  assert.ok(!JSON.stringify(v).includes('lang wachtwoord'));
  const file = Buffer.from(await (await a.api('GET', `backups/${v.backups[0].name}`)).arrayBuffer());
  assert.ok(!file.includes('Kitchen') && !file.includes('PRIVATE KEY'), 'encrypted');
  assert.equal((await a.api('GET', `backups/${encodeURIComponent('../db.json')}`)).status, 404);
  assert.ok(file.subarray(0, 16).equals(Buffer.from('TABLORA-BACKUP 1')));
  file.write('HOMEMDM'); // a backup from before the new name

  const b = await start({ dataDir: tmp('b'), tls: {}, allowHttp: true, adminPassword: 'other1234' });
  await b.login({}, 'admin', 'other1234');
  const put = (body, pw) => b.api('PUT', 'restore', body, pw && { 'X-Passphrase': encodeURIComponent(pw) });
  assert.match((await (await put(file)).json()).error, /encrypted/);
  assert.match((await (await put(file, 'wrong')).json()).error, /Incorrect passphrase/);
  const broken = Buffer.from(file);
  broken[file.length >> 1] ^= 1;
  assert.equal((await put(broken, 'long passphrase é')).status, 400);
  assert.equal((await put(file.subarray(0, 200_000), 'long passphrase é')).status, 400);
  assert.equal((await put(Buffer.from('nonsense'))).status, 400);
  assert.equal(Object.keys(b.store.data.devices).length, 0, 'a failed restore changes nothing');

  assert.equal((await put(file, 'long passphrase é')).status, 200);
  assert.equal((await b.api('GET', 'overview')).status, 401, 'everyone logs in again');
  assert.equal((await b.login({}, 'admin', 'other1234')).status, 401);
  assert.equal((await b.login()).status, 200);
  assert.equal((await fetch(`${b.base}/device/ping`, { headers: t.headers })).status, 200, 'the tablet is known right away');
  assert.deepEqual(fs.readFileSync(b.store.apkPath({ id: 'apk1' })), apk);
  assert.equal(b.tls.pin, a.tls.pin, 'tablets keep trusting the server');
  assert.deepEqual(b.backups.list().map((x) => /before-restore/.test(x.name)), [true]);
  assert.deepEqual(fs.readdirSync(b.backups.dir).filter((f) => f.endsWith('.part')), []);

  // Unencrypted and from the list: back to the state from before the restore.
  const [safety] = b.backups.list();
  assert.equal((await b.api('POST', `backups/${safety.name}/restore`, {})).status, 200);
  assert.equal((await b.login({}, 'admin', 'other1234')).status, 200);
  assert.equal(fs.existsSync(b.store.apkPath({ id: 'apk1' })), false);
  t.ws.terminate();
  await a.stop();
  await b.stop();
});

test('daily backup: on time, caught up and cleaned up', async () => {
  const s = await start({ dataDir: tmp('day') });
  s.settings.save({ backup: { keep: 2, time: '03:30', plain: true } });
  assert.ok((await s.backups.tick()).name, 'a missed backup is caught up');
  assert.equal(await s.backups.tick(), null, 'not twice');
  for (let i = 0; i < 3; i++) {
    s.store.data.backupStatus = {};
    await sleep(1050);
    await s.backups.tick();
  }
  assert.equal(s.backups.list().length, 2);
  await s.stop();
});
