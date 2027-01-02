import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import 'reflect-metadata';
import * as x509 from '@peculiar/x509';
import { createApp } from '../src/app.js';
import { LANGUAGES, translate } from '../src/i18n.js';
import { COMMANDS, handleCommand } from '../src/mqtt.js';
import { SCHEMA } from '../src/schema.js';
import { PERMISSIONS } from '../src/auth.js';
import { Store } from '../src/store.js';
import { TONES } from '../src/mail.js';
import { keepWipes } from '../src/queue.js';
import { keepScheduled, windowOpen } from '../src/rollouts.js';
import { filePath, knownApps, NAME_MAX, newestApps, newNames, settle } from '../web/src/bulk.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await sleep(10); } assert.fail(`takes too long: ${what || f}`); };
const HOUR = 3600_000;

async function start() {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-MDM': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'secret123' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (method, url, body) => {
    const r = await fetch(`${base}/api/${url}`, { signal: AbortSignal.timeout(5000), method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && (Buffer.isBuffer(body) ? body : JSON.stringify(body)) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  /** Fake tablet that keeps a list of installed apps; `on` can take over a command. */
  const tablet = async (name, info = {}) => {
    const code = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const r = a.devices.enroll({ token: code.token });
    const t = { id: r.deviceId, seen: [], on: {}, info: { versionCode: 1, versionName: '1', packages: {}, features: ['sync'], ...info }, headers: { authorization: `Bearer ${r.deviceId}:${r.deviceToken}` } };
    t.hello = () => t.ws.send(JSON.stringify({ type: 'hello', info: t.info }));
    t.connect = async () => {
      t.ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: t.headers });
      t.ws.on('message', async (raw) => {
        const m = JSON.parse(raw);
        t.seen.push(m);
        if (!m.id) return;
        let reply = { ok: true };
        try {
          const data = await t.on[m.cmd]?.(m.args);
          if (data) reply.data = data;
        } catch (e) { reply = { ok: false, error: e.message }; }
        t.ws.send(JSON.stringify({ type: 'result', id: m.id, ...reply }));
      });
      await once(t.ws, 'open');
      t.hello();
      await until(() => a.devices.get(t.id).info.versionCode, 'hello');
    };
    t.close = async () => { t.ws.terminate(); await until(() => !a.devices.conns.has(t.id), 'offline'); };
    t.got = (cmd) => t.seen.filter((m) => m.cmd === cmd);
    /** Installs like the real app: says hello again with the new version. */
    t.on.install = ({ releaseId, package: pkg }) => {
      const { versionCode } = a.store.data.releases.find((x) => x.id === releaseId);
      if (pkg === 'nl.tablora.agent') t.info.versionCode = versionCode; else t.info.packages[pkg] = versionCode;
      setTimeout(t.hello, 20);
    };
    t.on['apps.uninstall'] = ({ package: pkg }) => { delete t.info.packages[pkg]; setTimeout(t.hello, 20); };
    t.on.sync = () => ({ problems: [] });
    await t.connect();
    return t;
  };
  const release = (pkg, versionCode, extra) => {
    const r = { id: `${pkg}-${versionCode}`, package: pkg, versionCode, versionName: String(versionCode), sha256: 'x', size: 1, cert: null, uploadedAt: 1, ...extra };
    a.store.data.releases.push(r);
    return r;
  };
  const stop = async () => { for (const c of a.devices.conns.values()) c.ws.terminate(); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  return { ...a, base, cookie, api, tablet, release, stop };
}

test('queue: commands for an offline tablet run later, once and in a safe order', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen');
  await t.close();
  const act = (action, args, q = '?queue=1') => s.api('POST', `devices/${t.id}/actions/${action}${q}`, args);
  assert.deepEqual((await act('reboot')).body, { queued: true });
  assert.equal((await act('message', { text: 'hello' })).body.queued, true);
  await act('volume', { value: 10 });
  await act('volume', { value: 30 });
  assert.equal((await act('message', { text: 'x' }, '')).status, 409, 'only with ?queue=1');
  assert.equal((await act('fs.list', { path: '' })).status, 409, 'makes no sense later');
  assert.equal((await act('volume', { value: 300 })).status, 400, 'checked right away');
  const { queue } = s.devices.view(t.id);
  assert.deepEqual(queue.map((q) => q.action), ['reboot', 'message', 'volume']);
  assert.ok(!('args' in queue[0]));
  await act('clearWebData');
  const cancel = s.devices.view(t.id).queue.find((q) => q.action === 'clearWebData').id;
  assert.equal((await s.api('DELETE', `devices/${t.id}/queue/${cancel}`)).status, 200);
  await act('relock');
  s.devices.get(t.id).queue.find((q) => q.action === 'relock').expiresAt = 1;
  t.seen.length = 0;
  await t.connect();
  await until(() => t.got('reboot').length, 'reboot');
  assert.deepEqual(t.seen.map((m) => m.cmd).filter((c) => !['config', 'sync'].includes(c)), ['message', 'volume', 'reboot']);
  assert.equal(t.got('volume')[0].args.value, 30, 'only the last value counts');
  await until(() => !s.devices.view(t.id).queue.length);
  // The connection breaks while the command is on its way.
  t.on.volume = t.on.reboot = () => new Promise(() => t.ws.terminate());
  assert.equal((await act('volume', { value: 5 })).body.queued, true);
  delete t.on.volume;
  await t.connect();
  await until(() => t.got('volume').at(-1).args.value === 5 && !s.devices.view(t.id).queue.length, 'repeated');
  assert.equal((await act('reboot')).status, 504, 'never twice');
  await s.stop();
});

test('messages: delivered late with the same id, read, and private', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen', { features: ['sync', 'messages'] });
  const act = (args) => s.api('POST', `devices/${t.id}/actions/message?queue=1`, args);
  const list = () => s.devices.view(t.id).messages;
  const report = (m) => t.ws.send(JSON.stringify({ type: 'message', ...m }));
  const acks = () => t.got('message.ack').length;
  assert.equal((await act({ text: ' ' })).status, 400);
  assert.equal(list().length, 0);
  assert.deepEqual((await act({ text: 'One' })).body, { data: null });
  const { id, ...rest } = t.got('message')[0].args;
  assert.deepEqual(rest, { text: 'One', top: false });
  assert.deepEqual([list()[0].id, list()[0].by, list()[0].state, list()[0].receipt], [id, 'admin', 'delivered', true]);

  // The clock and the ids of the tablet are not trusted.
  report({ id, status: 'broken', at: 1 });
  report({ id: 'unknown', status: 'read', at: 1 });
  report({ id: 5, status: 'read' });
  await until(() => acks() === 2, 'also confirms what it does not know');
  assert.equal(list()[0].state, 'delivered');
  report({ id, status: 'read', at: Date.now() + HOUR });
  await until(() => list()[0].state === 'read', 'read');
  assert.ok(list()[0].readAt <= Date.now());
  report({ id, status: 'dismissed', at: Date.now() });
  await until(() => acks() === 4);
  assert.equal(list()[0].state, 'read');

  // Waits in the queue; the first answer gets lost.
  await t.close();
  assert.equal((await act({ text: 'Two', top: true })).body.queued, true);
  assert.equal(list()[0].state, 'waiting');
  const two = list()[0].id;
  t.on.message = () => new Promise(() => t.ws.terminate());
  await t.connect();
  await until(() => !s.devices.conns.has(t.id) && !s.queue.busy.size && t.got('message').length === 2, 'lost');
  assert.equal(list()[0].state, 'waiting');
  delete t.on.message;
  await t.connect();
  await until(() => list()[0].state === 'delivered', 'delivered');
  assert.deepEqual(t.got('message').slice(1).map((m) => m.args), Array(2).fill({ id: two, text: 'Two', top: true }));
  report({ id: two, status: 'dismissed', at: 0 });
  await until(() => list()[0].state === 'dismissed');
  assert.equal(list()[0].dismissedAt, list()[0].deliveredAt);

  t.on.message = () => { throw new Error('The tablet is in lost mode'); };
  assert.equal((await act({ text: 'Three' })).status, 502);
  assert.deepEqual([list()[0].state, list()[0].error], ['failed', 'The tablet is in lost mode']);
  delete t.on.message;

  // Home Assistant always gets them on top; an old app cannot report back.
  await handleCommand(s.devices, s.store, t.id, 'message', 'Dinner');
  assert.deepEqual([t.got('message').at(-1).args.top, list()[0].by], [true, 'Home Assistant']);
  const old = await s.tablet('Hall');
  await s.api('POST', `devices/${old.id}/actions/message`, { text: 'x' });
  assert.equal(s.devices.view(old.id).messages[0].receipt, false);

  for (let i = 0; i < 22; i++) await act({ text: `${i}` });
  assert.equal(list().length, 20);
  assert.equal(list()[0].text, '21');

  // Only for people who may send messages themselves.
  for (const [username, permissions] of [['viewer', ['config']], ['helper', ['control']]]) {
    await s.auth.create({ username, password: 'secret123', permissions, devices: 'all' });
    const { sid } = s.auth.session(s.auth.users.find((u) => u.username === username));
    const r = await (await fetch(`${s.base}/api/overview`, { headers: { 'X-MDM': '1', cookie: `mdm_sid=${sid}` } })).json();
    assert.equal(r.devices.find((d) => d.id === t.id).messages?.length, username === 'helper' ? 20 : undefined);
  }
  await s.stop();
});

test('lost mode: reaches the tablet whenever it connects, and only administrators decide', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen', { features: ['sync', 'lost'] });
  const state = (extra) => t.ws.send(JSON.stringify({ type: 'state', state: { battery: 50, ...extra } }));
  let have = 0;
  t.on.lost = (a) => { have = a.on ? a.at : 0; setTimeout(() => state({ lostAt: have, locked: a.on }), 5); };
  const url = `devices/${t.id}/lost`;
  const view = () => s.devices.view(t.id);

  for (const body of [{ message: 'x'.repeat(1001) }, { message: 1 }, { phone: '1'.repeat(41) }, { phone: '1\n2' }, { alarm: 'yes' }]) assert.equal((await s.api('PUT', url, body)).status, 400);
  assert.equal(view().lost, null);
  assert.equal((await s.api('PUT', 'devices/x/lost', {})).status, 404);

  assert.equal((await s.api('PUT', url, { message: ' Please return ', phone: '+31 6 12345678', alarm: true })).status, 200);
  await until(() => view().lost.confirmed, 'confirmed');
  const { on, message, phone, alarm } = t.got('lost')[0].args;
  assert.deepEqual({ on, message, phone, alarm }, { on: true, message: 'Please return', phone: '+31 6 12345678', alarm: true });
  assert.deepEqual([view().lost.by, view().lost.supported], ['admin', true]);
  assert.equal((await s.api('DELETE', `devices/${t.id}`)).status, 409);
  assert.equal((await s.api('POST', `devices/${t.id}/actions/releaseOwner`)).status, 409);
  assert.equal((await s.api('POST', `devices/${t.id}/actions/reboot`)).status, 200);

  // A tablet that already has it is left alone, also after connecting again.
  await t.close();
  await t.connect();
  state({ lostAt: have });
  await sleep(50);
  assert.equal(t.got('lost').length, 1);

  // Changing and ending while offline.
  await t.close();
  const { since } = view().lost;
  await s.api('PUT', url, { message: 'New' });
  assert.deepEqual([view().lost.confirmed, view().lost.since], [false, since]);
  await t.connect();
  state({ lostAt: have });
  await until(() => view().lost.confirmed, 'changed');
  assert.equal(t.got('lost').at(-1).args.message, 'New');
  assert.equal(t.got('lost').at(-1).args.alarm, false);
  await t.close();
  assert.equal((await s.api('DELETE', url)).status, 200);
  assert.deepEqual([view().lost, view().lostEnding], [null, true]);
  await t.connect();
  state({ lostAt: have });
  await until(() => !view().lostEnding, 'ended');
  assert.deepEqual(t.got('lost').at(-1).args, { on: false });
  const log = s.store.log().map((a) => a.action);
  for (const a of ['Turned on lost mode', 'Changed lost mode', 'Ended lost mode']) assert.equal(log.filter((x) => x === a).length, 1, a);

  // An older app does not know it; after an update it follows by itself.
  const old = await s.tablet('Hall');
  await s.api('PUT', `devices/${old.id}/lost`, {});
  old.ws.send(JSON.stringify({ type: 'state', state: { battery: 50 } }));
  await until(() => s.devices.get(old.id).state.battery);
  assert.deepEqual([s.devices.view(old.id).lost.supported, s.devices.view(old.id).lost.confirmed, old.got('lost').length], [false, false, 0]);
  old.info.features.push('lost');
  old.hello();
  old.ws.send(JSON.stringify({ type: 'state', state: { battery: 50 } }));
  await until(() => old.got('lost').length, 'after the update');

  await s.api('POST', 'users', { username: 'child', password: 'tablet-pass-1', devices: 'all', permissions: Object.keys(PERMISSIONS) });
  const login = await fetch(`${s.base}/api/login`, { method: 'POST', headers: { 'X-MDM': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username: 'child', password: 'tablet-pass-1' }) });
  const headers = { 'X-MDM': '1', cookie: login.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' };
  for (const method of ['PUT', 'DELETE']) assert.equal((await fetch(`${s.base}/api/devices/${old.id}/lost`, { method, headers, body: '{}' })).status, 403);
  await s.stop();
});

test('remote unlock of the kiosk: always temporary, never in the queue', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen');
  const unlock = (args, q = '?queue=1') => s.api('POST', `devices/${t.id}/actions/unlock${q}`, args);
  for (const minutes of [undefined, 0, 1441, 1.5, '15', null]) assert.equal((await unlock({ minutes })).status, 400, String(minutes));
  assert.equal(t.got('unlock').length, 0);
  assert.equal((await unlock({ minutes: 15 })).status, 200);
  assert.deepEqual(t.got('unlock')[0].args, { minutes: 15 });
  const entry = s.store.log()[0];
  assert.deepEqual([entry.target, entry.params], ['Kitchen, 15 min', { command: 'unlock' }]);
  t.on.unlock = () => { throw new Error('Unknown command; update the app'); };
  const old = await unlock({ minutes: 15 });
  assert.equal(old.status, 502);
  assert.equal(translate('nl', old.body.msg), 'Onbekende opdracht; werk de app bij');

  // Someone may control the tablet without being allowed to open it.
  const user = { username: 'guest', password: 'secret456', permissions: ['control'], devices: 'all' };
  assert.equal((await s.api('POST', 'users', user)).status, 200);
  const headers = { 'X-MDM': '1', 'content-type': 'application/json' };
  const login = await fetch(`${s.base}/api/login`, { method: 'POST', headers, body: JSON.stringify(user) });
  const r = await fetch(`${s.base}/api/devices/${t.id}/actions/unlock`, { method: 'POST', headers: { ...headers, cookie: login.headers.get('set-cookie').split(';')[0] }, body: '{"minutes":5}' });
  assert.equal(r.status, 403);

  // An administrator who unlocks does not need the alert about the PIN; the PIN itself does give it.
  await s.api('PATCH', `devices/${t.id}`, { config: { alertUnlocked: true } });
  const alerts = () => s.devices.view(t.id).alerts.map((a) => a.msg);
  const state = async (x) => { t.ws.send(JSON.stringify({ type: 'state', state: { battery: 80, charging: true, ...x } })); await until(() => s.devices.get(t.id).state.unlocked === x.unlocked && !!s.devices.get(t.id).state.unlockedRemotely === !!x.unlockedRemotely, 'state'); };
  await state({ unlocked: true, unlockedRemotely: true, relockAt: 1 });
  assert.deepEqual(alerts(), []);
  await state({ unlocked: false });
  await state({ unlocked: true });
  assert.deepEqual(alerts(), ['kiosk unlocked with the PIN']);

  await t.close();
  assert.equal((await unlock({ minutes: 15 })).status, 409);
  assert.equal(s.devices.view(t.id).queue.length, 0);
  await s.stop();
});

test('apps per profile: install, update and remove by itself, without endless retries', async () => {
  const s = await start();
  s.release('nl.radio', 1);
  s.release('nl.radio', 2, { held: true });
  assert.equal((await s.api('PATCH', 'profiles/default', { name: 'Default', config: { requiredApps: ['nl.radio'], removedApps: ['nl.radio'] } })).status, 400);
  assert.equal((await s.api('PATCH', 'profiles/default', { name: 'Default', config: { requiredApps: ['nl.radio'], removedApps: ['nl.game'] } })).status, 200);
  const t = await s.tablet('Kitchen', { packages: { 'nl.game': 1 } });
  await until(() => t.info.packages['nl.radio'] === 1 && !('nl.game' in t.info.packages), 'apps');
  await sleep(60);
  assert.equal(t.got('install').length, 1, 'a held version is not installed');
  assert.equal((await s.api('PATCH', 'releases/nl.radio-2', { held: false })).status, 200);
  await until(() => t.info.packages['nl.radio'] === 2, 'update');
  t.on.install = () => { throw new Error('no space'); };
  s.release('nl.radio', 3);
  for (let i = 0; i < 3; i++) { t.hello(); await sleep(40); }
  assert.equal(t.got('install').filter((m) => m.args.releaseId === 'nl.radio-3').length, 1, 'waits after a failure');
  await s.stop();
});

test('cooldown: a new version is only installed by itself when it is old enough or released', async () => {
  const s = await start();
  const DAY = 24 * HOUR, now = Date.now(), pkg = 'nl.radio';
  for (const days of [-1, 366, 1.5, '3']) assert.equal((await s.api('PATCH', 'settings', { cooldown: { days } })).status, 400, String(days));
  s.release(pkg, 1, { publishedAt: now - 9 * DAY });
  s.release(pkg, 2, { publishedAt: now - 2 * DAY });
  s.release(pkg, 3, { publishedAt: now });
  assert.equal(s.store.latest(pkg, true).versionCode, 3, 'off by default');
  assert.equal((await s.api('PATCH', 'settings', { cooldown: { days: 3 } })).status, 200);
  await s.api('PATCH', 'profiles/default', { name: 'Default', config: { requiredApps: [pkg] } });
  const t = await s.tablet('Kitchen');
  await until(() => t.info.packages[pkg] === 1, 'the version that is old enough');
  await sleep(60);
  assert.equal(t.got('install').length, 1);
  const { cooldown, releases } = (await s.api('GET', 'overview')).body;
  assert.deepEqual([cooldown, releases.map((r) => r.coolingUntil)], [3, [null, now + DAY, now + 3 * DAY]]);

  // Time passes for version 2.
  let changed = 0;
  s.devices.on('change', () => changed++);
  s.software.tick();
  assert.equal(changed, 0);
  s.store.data.releases[1].publishedAt -= DAY;
  s.software.tick();
  assert.ok(changed > 0, 'pages and other systems hear about it');
  await until(() => t.info.packages[pkg] === 2, 'the end of the cooldown');
  assert.equal((await s.api('PATCH', 'releases/nl.radio-3', { held: false })).status, 200);
  await until(() => t.info.packages[pkg] === 3, 'released early');

  // Held back is separate, by hand always works, and a shorter cooldown counts right away.
  s.release(pkg, 4, { publishedAt: now - 9 * DAY, held: true });
  s.release(pkg, 5, { publishedAt: now - 2 * DAY });
  s.release(pkg, 6, { publishedAt: now });
  assert.equal(s.store.latest(pkg, true).versionCode, 3);
  assert.equal((await s.api('PATCH', 'settings', { cooldown: { days: 1 } })).status, 200);
  await until(() => t.info.packages[pkg] === 5, 'the shorter cooldown');
  assert.equal((await s.api('POST', `devices/${t.id}/install/nl.radio-6`)).status, 200);
  await until(() => t.info.packages[pkg] === 6, 'by hand');
  s.release(pkg, 7, { uploadedAt: now });
  assert.deepEqual([s.store.latest(pkg, true).versionCode, s.store.cooling(s.store.latest(pkg))], [7, null], 'an upload does not wait');
  await s.stop();
});

test('cooldown: after a finished rollout the version is for everyone', async () => {
  const s = await start();
  await s.api('PATCH', 'settings', { cooldown: { days: 30 } });
  const r = s.release('nl.radio', 2, { publishedAt: Date.now() });
  const t = await s.tablet('Kitchen', { packages: { 'nl.radio': 1 } });
  assert.equal(s.store.latest('nl.radio', true), undefined);
  assert.equal((await s.api('POST', 'rollouts', { releaseId: r.id, percents: [100], waitHours: 0 })).status, 200);
  await until(() => t.info.packages['nl.radio'] === 2, 'rollout');
  await until(() => { s.rollouts.tick(); return s.store.data.rollouts[0].status === 'done'; }, 'done');
  assert.equal(s.store.latest('nl.radio', true), r);
  await s.stop();
});

test('scheduled rollout: nothing before the start, then the tablets of that moment', async () => {
  const s = await start();
  const release = s.release('com.example.app', 2);
  const old = s.release('com.example.app', 1);
  s.devices.saveProfile('default', { name: 'Default', config: { requiredApps: ['com.example.app'] } });
  const a = await s.tablet('A', { packages: { 'com.example.app': 2 } });
  const b = await s.tablet('B', { packages: { 'com.example.app': 1 } });
  await until(() => b.info.packages['com.example.app'] === 2, 'automatic as long as nothing is scheduled');
  b.info.packages['com.example.app'] = 1;
  const at = Date.now() + 48 * HOUR;
  const make = (body) => s.api('POST', 'rollouts', { releaseId: release.id, percents: [100], startAt: at, ...body });
  s.devices.get(b.id).info.packages['com.example.app'] = 1;
  for (const body of [{ startAt: Date.now() - HOUR }, { startAt: 'x' }, { startAt: at * 10 }, { window: { from: '22:00', until: '', zone: 'UTC' } }, { window: { from: '22:00', until: '22:00', zone: 'UTC' } }, { window: { from: '22:00', until: '23:00', zone: 'Nowhere/City' } }]) assert.equal((await make(body)).status, 400, JSON.stringify(body));
  assert.ok(!release.held);
  assert.equal((await make()).body.status, 'scheduled');
  const [r] = s.store.data.rollouts;
  const control = (action, body) => s.api('POST', `rollouts/${r.id}/${action}`, body);
  assert.equal((await make()).status, 409, 'one rollout per app');
  assert.equal((await s.api('DELETE', `releases/${release.id}`)).status, 409);
  assert.equal((await s.api('PATCH', `releases/${release.id}`, { held: false })).status, 409);
  for (const action of ['pause', 'resume', 'next']) assert.equal((await control(action)).status, 409);

  // A tablet that is added in the meantime gets the previous version, and takes part later.
  b.seen.length = 0;
  const c = await s.tablet('C');
  await until(() => c.info.packages['com.example.app'] === 1, 'previous version');
  s.software.syncAll();
  s.rollouts.tick(at - 1000);
  await sleep(50);
  assert.deepEqual([b.got('install').length, c.got('install').length, r.status], [0, 1, 'scheduled']);
  assert.equal(c.got('install')[0].args.releaseId, old.id);
  assert.equal((await control('schedule', { startAt: Date.now() - HOUR })).status, 400);
  assert.equal((await control('schedule', { startAt: at + HOUR })).body.startAt, at + HOUR);
  s.rollouts.tick(at + 1000);
  assert.equal(r.status, 'scheduled', 'moved');
  s.rollouts.tick(at + 100 * HOUR);
  assert.deepEqual(r.order, [b.id, c.id], 'also when the server was off at the start');
  await until(() => r.status === 'done', 'done');
  assert.equal(a.got('install').length, 0);
  assert.equal((await control('start')).status, 409);

  const next = s.release('com.example.app', 3);
  await make({ releaseId: next.id });
  const [q] = s.store.data.rollouts;
  await s.api('POST', `rollouts/${q.id}/stop`);
  s.software.syncAll();
  await sleep(50);
  assert.deepEqual([q.status, next.held, a.got('install').length], ['stopped', true, 0]);
  await make({ releaseId: next.id });
  assert.equal((await s.api('POST', `rollouts/${s.store.data.rollouts[0].id}/start`)).body.status, 'running');
  await until(() => s.store.data.rollouts[0].status === 'done');

  // Nobody left at the start: the version is not released untested.
  const last = s.release('com.example.app', 4);
  await make({ releaseId: last.id });
  for (const t of [a, b, c]) s.devices.get(t.id).info.packages['com.example.app'] = 4;
  s.rollouts.tick(at);
  assert.deepEqual([s.store.data.rollouts[0].status, last.held], ['stopped', true]);
  await s.stop();
});

test('rollout with daily times: installs and moves on only within the window', async () => {
  const w = { from: '22:00', until: '06:00', zone: 'Europe/Amsterdam' };
  const open = (iso, x = w) => windowOpen(x, Date.parse(iso));
  assert.deepEqual(['2027-01-10T20:59Z', '2027-01-10T21:00Z', '2027-01-11T04:59Z', '2027-01-11T05:00Z'].map((x) => open(x)), [false, true, true, false], 'winter');
  assert.deepEqual(['2027-07-10T19:59Z', '2027-07-10T20:00Z', '2027-07-11T03:59Z', '2027-07-11T04:00Z'].map((x) => open(x)), [false, true, true, false], 'summer');
  assert.deepEqual(['2027-01-10T00:30Z', '2027-01-10T02:00Z'].map((x) => open(x, { from: '00:00', until: '02:00', zone: 'UTC' })), [true, false]);
  assert.ok(windowOpen(null, 0));

  const s = await start();
  const release = s.release('nl.tablora.agent', 2, { held: true });
  const [a, b, c] = [await s.tablet('A'), await s.tablet('B'), await s.tablet('C')];
  // Closed now, and for the next hour.
  const hour = (h) => `${String((new Date().getUTCHours() + h) % 24).padStart(2, '0')}:00`;
  await s.api('POST', 'rollouts', { releaseId: release.id, percents: [34, 67, 100], waitHours: 1, first: [a.id], window: { from: hour(3), until: hour(6), zone: 'UTC' } });
  const [r] = s.store.data.rollouts;
  const base = Math.floor(Date.now() / HOUR) * HOUR;
  s.rollouts.tick(base + 2 * HOUR);
  assert.deepEqual([r.status, r.tablets[a.id].state], ['running', 'waiting']);
  s.rollouts.tick(base + 3 * HOUR);
  await until(() => a.info.versionCode === 2 && s.devices.get(a.id).info.versionCode === 2, 'first tablet');
  await b.close();
  await c.close();
  s.rollouts.tick(base + 8 * HOUR);
  assert.deepEqual([r.stage, r.status], [0, 'running'], 'the closed window does not skip stages or count as a failure');
  s.rollouts.tick(base + 27 * HOUR);
  assert.ok(r.stage > 0);
  await s.stop();
});

test('scheduled rollout: a backup does not bring back a cancelled one', () => {
  const r = (id, status, startAt) => ({ id, status, startAt, package: 'p', versionName: id });
  const db = { rollouts: [r('gone', 'scheduled', 1), r('moved', 'scheduled', 1), r('busy', 'running')] };
  assert.deepEqual(keepScheduled(db, { rollouts: [r('gone', 'stopped', 1), r('moved', 'scheduled', 2)] }), ['p gone']);
  assert.deepEqual(db.rollouts.map((x) => [x.status, x.startAt]), [['stopped', 1], ['scheduled', 2], ['running', undefined]]);
  assert.deepEqual(keepScheduled({}, { rollouts: [] }), []);
});

test('staged rollout: test tablet first, pause on failures, then the rest', async () => {
  const s = await start();
  const r1 = s.release('nl.tablora.agent', 2, { held: true });
  const ts = [];
  for (const n of ['A', 'B', 'C', 'D']) ts.push(await s.tablet(n));
  const [a, b, c, d] = ts;
  const make = (body) => s.api('POST', 'rollouts', { releaseId: r1.id, percents: [50, 100], waitHours: 1, maxFailures: 0, ...body });
  assert.equal((await make({ percents: [50, 20] })).status, 400);
  assert.equal((await make({ first: ['nobody'] })).status, 400);
  assert.equal((await make({ first: [d.id] })).status, 200);
  assert.equal((await make()).status, 409, 'one rollout per app');
  assert.equal((await s.api('DELETE', `releases/${r1.id}`)).status, 409);
  const [r] = s.store.data.rollouts;
  assert.deepEqual(r.stages, [1, 2, 4]);
  await until(() => r.tablets[d.id].state === 'ok', 'test tablet');
  assert.equal(a.got('install').length + b.got('install').length + c.got('install').length, 0);

  a.on.install = () => { throw new Error('no space'); };
  s.rollouts.tick(Date.now() + 0.5 * HOUR);
  assert.equal(r.stage, 0, 'waiting time is not over');
  s.rollouts.tick(Date.now() + 1.1 * HOUR);
  await until(() => r.status === 'paused', 'pause');
  assert.match(r.tablets[a.id].reason, /no space/);
  assert.equal(b.got('install').length, 0);
  assert.equal((await s.api('POST', `rollouts/${r.id}/nonsense`)).status, 400);

  a.on.install = d.on.install && (({ releaseId }) => { a.info.versionCode = s.store.data.releases.find((x) => x.id === releaseId).versionCode; setTimeout(a.hello, 20); });
  await s.api('POST', `rollouts/${r.id}/resume`);
  await until(() => r.tablets[a.id].state === 'ok', 'retry');
  await b.close();
  await s.api('POST', `rollouts/${r.id}/next`);
  await until(() => r.tablets[c.id].state === 'ok', 'last stage');
  assert.equal(r.status, 'running', 'waits for the offline tablet');
  await b.connect();
  await until(() => r.status === 'done', 'done');
  assert.ok(!r1.held, 'after a finished rollout everyone gets this version');

  const r2 = s.release('nl.tablora.agent', 3, { held: true });
  a.on.install = () => {};
  await make({ releaseId: r2.id, first: [a.id] });
  const [q] = s.store.data.rollouts;
  await until(() => a.got('install').some((m) => m.args.releaseId === r2.id));
  s.rollouts.tick(Date.now() + HOUR);
  assert.equal(q.status, 'paused');
  assert.equal(q.tablets[a.id].reason, 'No sign of life after the update');
  await s.stop();
});

test('files, wifi and certificates per profile', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen');
  const other = await s.tablet('Hall');
  assert.equal((await s.api('PUT', 'files?name=a.jpg', Buffer.from('picture'))).status, 200);
  const [f] = (await s.api('GET', 'overview')).body.files;
  assert.equal(f.sha256, crypto.createHash('sha256').update('picture').digest('hex'));
  const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
  const cert = async (ca) => (await x509.X509CertificateGenerator.createSelfSigned({ name: 'CN=Home CA', keys: await crypto.webcrypto.subtle.generateKey(alg, true, ['sign', 'verify']), signingAlgorithm: alg, notBefore: new Date(), notAfter: new Date(Date.now() + 1e9), extensions: [new x509.BasicConstraintsExtension(ca)] }, crypto.webcrypto)).toString('pem');
  const save = (body, id) => s.api(id ? 'PATCH' : 'POST', id ? `profiles/${id}` : 'profiles', { name: 'Wall', config: {}, ...body });
  for (const path of ['../a', 'a/../b', '', 'a:b']) assert.equal((await save({ files: [{ fileId: f.id, path }] })).status, 400, path);
  assert.equal((await save({ wifi: [{ ssid: 'home', security: 'wpa2', password: 'short' }] })).status, 400);
  assert.equal((await save({ certs: [{ data: await cert(false) }] })).status, 400, 'not a CA');
  const p = (await save({ files: [{ fileId: f.id, path: '/Pictures/a.jpg' }], wifi: [{ ssid: 'home', security: 'wpa2', password: 'secretwifi' }], certs: [{ data: await cert(true) }] })).body;
  t.on.sync = () => ({ problems: [{ msg: 'Wifi network {ssid} is in use and was not removed', params: { ssid: 'old' } }] });
  await s.api('PATCH', `devices/${t.id}`, { profileIds: [p.id, 'default'] });
  await until(() => t.got('sync').at(-1)?.args.files.length === 1, 'sync');
  const { args } = t.got('sync').at(-1);
  assert.deepEqual([args.files[0].path, args.wifi[0].password, args.certs.length], ['Pictures/a.jpg', 'secretwifi', 1]);
  const get = (who) => fetch(`${s.base}/device/files/${f.id}`, { headers: who.headers });
  assert.equal(await (await get(t)).text(), 'picture');
  assert.equal((await get(other)).status, 404, 'only for tablets with this profile');
  await until(() => s.devices.view(t.id).compliance?.length ?? s.devices.get(t.id).sync, 'result');

  const o = await s.api('GET', 'overview');
  assert.ok(!JSON.stringify(o.body).includes('secretwifi'));
  const view = o.body.profiles.find((x) => x.id === p.id);
  assert.ok(view.wifi[0].passwordSet);
  assert.equal((await save({ wifi: [{ ssid: 'home', security: 'wpa3', password: '' }], certs: [{ id: view.certs[0].id }] }, p.id)).status, 200);
  assert.equal(s.devices.profile(p.id).wifi[0].password, 'secretwifi', 'empty keeps the password');
  assert.equal((await s.api('DELETE', `files/${f.id}`)).status, 409, 'still in use');
  await save({ files: [] }, p.id);
  assert.equal((await s.api('DELETE', `files/${f.id}`)).status, 200);
  assert.equal(fs.readdirSync(s.store.fileDir).length, 0);
  await s.stop();
});

test('compliance and settings for Android updates', async () => {
  const s = await start();
  const set = (config) => s.api('PATCH', 'profiles/default', { name: 'Default', config });
  assert.equal((await set({ systemUpdates: 'windowed', updateFrom: '02:00', updateUntil: '02:00' })).status, 400);
  assert.equal((await set({ freezeFrom: '12-15', freezeUntil: '' })).status, 400);
  assert.equal((await set({ freezeFrom: '02-30', freezeUntil: '03-01' })).status, 400);
  assert.equal((await set({ freezeFrom: '11-01', freezeUntil: '02-15' })).status, 400, 'more than 90 days');
  assert.equal((await set({ freezeFrom: '12-15', freezeUntil: '01-05' })).status, 200);
  const t = await s.tablet('Kitchen', { adb: true, sdk: 33, android: '13', patch: '2020-01-01', deviceOwner: true, remote: true, files: true });
  assert.equal(s.devices.view(t.id).compliance === null, !SCHEMA.find((f) => f.key === 'complyEnabled').def);
  await set({ complyEnabled: true, complyDebugging: true, complyMinSdk: 'sdk34', complyPatchDays: 90, complyApps: true, requiredApps: ['nl.gone'] });
  const found = s.devices.view(t.id).compliance.map((c) => c.msg);
  for (const m of ['USB debugging is on', 'Android version is too old: {have}', 'Security patch is too old: {date}', 'App is missing and no APK was uploaded: {package}']) assert.ok(found.includes(m), m);
  t.info = { ...t.info, adb: false, sdk: 35, patch: new Date().toISOString().slice(0, 10), packages: { 'nl.gone': 1 } };
  t.hello();
  await until(() => !s.devices.view(t.id).compliance.length, 'compliant');
  await s.stop();
});

test('launcher settings, diagnostics and history', async () => {
  const s = await start();
  const set = (config) => s.api('PATCH', 'profiles/default', { name: 'Default', config });
  assert.equal((await set({ kioskMode: 'launcher', launcherLinks: ['Radio | javascript:alert(1)'] })).status, 400);
  assert.equal((await set({ kioskMode: 'launcher', launcherLinks: ['Radio'] })).status, 400);
  assert.equal((await set({ kioskMode: 'launcher', launcherLinks: ['Radio | https://radio.test'], allowedApps: ['nl.radio'] })).status, 200);
  const t = await s.tablet('Kitchen');
  t.on.diagnostics = () => ({ checks: [{ name: 'Device Owner', ok: true }] });
  assert.equal((await s.api('POST', `devices/${t.id}/actions/diagnostics`)).body.data.checks.length, 1);
  assert.ok(Array.isArray((await s.api('GET', `devices/${t.id}/history`)).body));
  await s.stop();
});

test('several profiles on one tablet', async () => {
  const s = await start();
  const f = (await s.api('PUT', 'files?name=a.jpg', Buffer.from('a'))).body;
  const g = (await s.api('PUT', 'files?name=b.jpg', Buffer.from('b'))).body;
  const make = async (name, body) => (await s.api('POST', 'profiles', { name, config: {}, ...body })).body;
  const net = (ssid, password) => ({ ssid, security: 'wpa2', password });
  const wifi = await make('Wifi', { wifi: [net('home', 'tablet-pass-1'), net('guest', 'tablet-pass-2')], files: [{ fileId: f.id, path: 'Pictures/a.jpg' }] });
  const kiosk = await make('Kiosk', { config: { kiosk: true, zoom: 150, keepScreenOn: false, allowedApps: ['nl.a'], pin: '4321' } });
  const extra = await make('Extra', { config: { requiredApps: ['nl.radio'], allowedApps: ['nl.b', 'nl.a'], keepScreenOn: true, zoom: 200 }, wifi: [net('home', 'password-3')], files: [{ fileId: g.id, path: 'pictures/A.jpg' }] });
  const t = await s.tablet('Hall');
  const put = (profileIds, config) => s.api('PATCH', `devices/${t.id}`, { profileIds, config });
  const conf = () => s.devices.view(t.id).config;

  for (const bad of [[], [kiosk.id, kiosk.id], ['nope'], 'default', [null]]) assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
  const ids = [kiosk.id, wifi.id, extra.id];
  assert.equal((await put(ids)).status, 200);
  assert.deepEqual([conf().kiosk, conf().zoom, conf().keepScreenOn, conf().allowedApps, conf().requiredApps], [true, 150, false, ['nl.a', 'nl.b'], ['nl.radio']]);
  assert.deepEqual(s.devices.view(t.id).from.zoom, [kiosk.id, extra.id]);
  await until(() => t.got('sync').at(-1)?.args.wifi.length === 2, 'sync');
  const { args } = t.got('sync').at(-1);
  assert.deepEqual(args.wifi.map((w) => [w.ssid, w.password]).sort(), [['guest', 'tablet-pass-2'], ['home', 'tablet-pass-1']]);
  assert.deepEqual(args.files.map((x) => x.id), [f.id], 'the highest profile decides who gets the path');

  await put([extra.id, wifi.id, kiosk.id]);
  assert.deepEqual([conf().zoom, conf().keepScreenOn], [200, true], 'also a default value that a profile sets on purpose');
  await until(() => t.got('sync').at(-1).args.files[0].id === g.id, 'new order');
  assert.equal(t.got('sync').at(-1).args.wifi.find((w) => w.ssid === 'home').password, 'password-3');

  // Taking a setting out of a profile leaves it to the next one.
  await s.api('PATCH', `profiles/${extra.id}`, { name: 'Extra', config: { zoom: null } });
  assert.equal(conf().zoom, 150);
  assert.equal((await put(undefined, { zoom: 175 })).status, 200);
  assert.equal(conf().zoom, 175);
  assert.equal((await put(undefined, { zoom: 150 })).status, 200);
  assert.equal(s.devices.get(t.id).overrides.zoom, undefined);

  // Contradictions between profiles are refused, whichever side they come from.
  const clean = await make('Clean', { config: { removedApps: ['nl.radio'] } });
  const no = await put([...ids, clean.id]);
  assert.deepEqual([no.status, no.body.params], [400, { name: 'Hall', package: 'nl.radio' }]);
  assert.deepEqual(s.devices.get(t.id).profileIds, [extra.id, wifi.id, kiosk.id], 'nothing changed');
  assert.equal((await s.api('PATCH', `profiles/${wifi.id}`, { name: 'Wifi', config: { hiddenApps: ['nl.radio'] } })).status, 400);
  assert.deepEqual(s.devices.profile(wifi.id).config, {});
  const code = (profileIds) => s.api('POST', 'enrollments', { server: 'http://10.0.0.2:8080', name: 'New', profileIds });
  assert.equal((await code([extra.id, clean.id])).status, 400);
  const e = (await code([kiosk.id, extra.id])).body;
  const { deviceId } = s.devices.enroll({ token: e.token });
  assert.deepEqual([s.devices.get(deviceId).profileIds, s.devices.view(deviceId).config.pin], [[kiosk.id, extra.id], '4321']);

  assert.equal((await s.api('DELETE', `profiles/${wifi.id}`)).status, 409);
  assert.equal((await put([kiosk.id])).status, 200);
  assert.equal((await s.api('DELETE', `profiles/${wifi.id}`)).status, 200);
  await until(() => t.got('sync').at(-1).args.wifi.length === 0, 'wifi of the removed profile is gone');
  await s.stop();
});

test('PIN: generated until a profile or the tablet sets one', async () => {
  const s = await start();
  const t = await s.tablet('Hall');
  const pin = () => s.devices.view(t.id).config.pin;
  const sent = (want) => until(() => t.got('config').at(-1)?.args.pin === want, `PIN ${want} on the tablet`);
  const profile = (value) => s.api('PATCH', 'profiles/default', { name: 'Default', config: { pin: value } });
  const own = pin();
  assert.match(own, /^\d{6}$/);
  assert.deepEqual(s.devices.get(t.id).overrides, {}, 'a generated PIN is not a deviation');
  assert.ok(!('autoPin' in s.devices.view(t.id)), 'only part of the configuration, which not everyone gets');

  await profile('4321');
  await sent('4321');
  await profile(null);
  await sent(own);

  await profile('4321');
  await s.api('PATCH', `devices/${t.id}`, { config: { pin: '9999' } });
  await sent('9999');
  await profile('5555');
  assert.equal(pin(), '9999', 'chosen for this tablet');
  await s.api('PATCH', `devices/${t.id}`, { config: { pin: '' } });
  await sent('5555');

  // Older versions stored a generated PIN as a deviation. Emptying it follows the profiles; without a PIN there it stays the same.
  const d = s.devices.get(t.id);
  delete d.autoPin;
  d.overrides = { pin: '123456' };
  await s.api('PATCH', `devices/${t.id}`, { config: { pin: '' } });
  assert.equal(pin(), '5555');
  await profile(null);
  assert.equal(pin(), '123456');
  await s.stop();
});

test('languages: choice per user, and every text exists in every language', async () => {
  const s = await start();
  assert.equal((await s.api('PATCH', 'me', { language: 'xx' })).status, 400);
  await s.api('PATCH', 'me', { language: 'nl' });
  assert.equal((await s.api('GET', 'overview')).body.me.language, 'nl');
  const wrong = await s.api('PATCH', 'profiles/default', { name: 'Default', config: { zoom: 'x' } });
  assert.equal(translate('nl', wrong.body.msg, wrong.body.params), 'Ongeldige waarde voor "Zoom (%)"');
  await s.stop();

  const here = path.join(import.meta.dirname, '..');
  const keys = new Set([...Object.values(PERMISSIONS), ...Object.values(COMMANDS), ...SCHEMA.flatMap((f) => [f.group, f.label, f.help, ...Object.values(f.options || {})])].filter(Boolean));
  const collect = (dir, re) => {
    for (const f of fs.readdirSync(path.join(here, dir), { recursive: true }).filter((x) => /\.jsx?$/.test(x))) {
      for (const m of fs.readFileSync(path.join(here, dir, f), 'utf8').matchAll(re)) keys.add(m[1].replace(/\\(.)/g, '$1'));
    }
  };
  collect('web/src', /\b(?:t|msg)\('((?:[^'\\\n]|\\.)*)'/g);
  collect('src', /(?:HttpError\(\d+, |\bbad\(|\bfail\(|\brefuse\(|_ONLY = |\bREFUSED = |_PASSPHRASE = |this\.notify\(|log\(req, |msg: |store\.audit\([\w.]+, |alerts\.event\(|notices\.tell\([\w.]+, |this\.tell\(\w+, )'((?:[^'\\\n]|\\.)*)'/g);
  collect('src', /\bt\('((?:[^'\\\n]|\\.)*)'/g);
  for (const [, , ...texts] of Object.values(TONES)) for (const x of texts) keys.add(x);
  assert.ok(keys.size > 500);
  const slots = (x) => (x.match(/\{\$?\w+\}/g) || []).sort().join();
  assert.deepEqual([...LANGUAGES].sort(), ['de', 'en', 'es', 'fr', 'nl']);
  for (const l of LANGUAGES.filter((x) => x !== 'en')) {
    const words = JSON.parse(fs.readFileSync(path.join(here, 'public/i18n', `${l}.json`), 'utf8'));
    assert.deepEqual([...keys].filter((k) => !Object.hasOwn(words, k)), [], l);
    for (const [k, v] of Object.entries(words)) assert.equal(slots(v), slots(k), `${l}: ${k}`);
  }
});

test('queue: a factory reset waits without an end date and goes first', async () => {
  const s = await start();
  const t = await s.tablet('Stolen');
  await t.close();
  const act = (action, args) => s.api('POST', `devices/${t.id}/actions/${action}?queue=1`, args);
  const queue = () => s.devices.view(t.id).queue;
  const wipes = () => t.got('wipe').length;
  await act('volume', { value: 10 });
  const full = s.devices.get(t.id).queue;
  while (full.length < 50) full.push({ ...full[0], id: `x${full.length}`, action: 'message', args: { text: 'x' } });
  assert.equal((await act('reboot')).status, 409, 'full');
  assert.deepEqual((await act('wipe')).body, { queued: true });
  await act('wipe');
  assert.equal(queue().filter((q) => q.action === 'wipe').length, 1);
  assert.equal(JSON.parse(JSON.stringify(queue().at(-1))).expiresAt, null);

  // Only somebody who may erase a tablet can cancel it.
  await s.auth.create({ username: 'helper', password: 'secret123', permissions: Object.keys(PERMISSIONS), devices: 'all' });
  const { sid } = s.auth.session(s.auth.users.find((u) => u.username === 'helper'));
  const cancel = (cookie) => fetch(`${s.base}/api/devices/${t.id}/queue/${queue().at(-1).id}`, { method: 'DELETE', headers: { 'X-MDM': '1', cookie } });
  assert.equal((await cancel(`mdm_sid=${sid}`)).status, 403);
  assert.equal((await cancel(s.cookie)).status, 200);
  assert.ok(!queue().some((q) => q.action === 'wipe'));
  await act('wipe');

  // Weeks later only the factory reset is left.
  for (const q of s.devices.get(t.id).queue) if (q.expiresAt !== null) q.expiresAt = 1;
  assert.deepEqual(queue().map((q) => q.action), ['wipe']);
  await act('volume', { value: 20 });

  // A lost connection keeps it, and holds up the rest.
  t.seen.length = 0;
  t.on.wipe = () => new Promise(() => t.ws.terminate());
  await t.connect();
  await until(() => wipes() === 1 && !s.devices.conns.has(t.id) && !s.queue.busy.size, 'connection lost');
  assert.deepEqual(queue().map((q) => q.action), ['wipe', 'volume']);
  assert.equal(t.got('volume').length, 0);

  // A refusal is shown once and does not hold up the rest.
  t.on.wipe = () => { throw new Error('The app is not Device Owner'); };
  await t.connect();
  await until(() => t.got('volume').length === 1 && queue().length === 1 && !s.queue.busy.size, 'the rest continues');
  assert.equal(queue()[0].error, 'The app is not Device Owner');
  s.queue.tick();
  await until(() => wipes() === 3 && !s.queue.busy.size, 'tried again');
  const log = (action) => s.store.log().filter((a) => a.action === action && a.params?.command === 'wipe').length;
  assert.equal(log('Queued command failed: {command}'), 1);

  delete t.on.wipe;
  s.queue.tick();
  await until(() => queue()[0].confirmedAt, 'confirmed');
  assert.equal(queue()[0].error, undefined);
  s.queue.tick();
  await t.close();
  await t.connect();
  assert.equal(wipes(), 4, 'time to erase, also with a short interruption');

  // Still there afterwards, so it was not erased. One warning, and it is tried again.
  const warnings = () => s.store.log().filter((a) => /^the factory reset did not succeed/.test(a.action)).length;
  for (const n of [5, 6]) {
    s.devices.get(t.id).queue[0].confirmedAt -= HOUR;
    s.queue.tick();
    await until(() => wipes() === n && queue()[0].confirmedAt && !s.queue.busy.size, 'tried again');
    assert.equal(warnings(), 1);
  }
  // Gone for good: it stays confirmed.
  await t.close();
  s.devices.get(t.id).queue[0].confirmedAt -= HOUR;
  s.queue.tick();
  assert.ok(queue()[0].confirmedAt);

  // Erasing a tablet that is online is followed in the same way.
  assert.equal((await s.api('DELETE', `devices/${t.id}/queue/${queue()[0].id}`)).status, 200);
  await t.connect();
  assert.deepEqual((await act('wipe')).body, { data: null });
  assert.ok(queue()[0].confirmedAt);

  // The tablet seems connected but does not confirm.
  t.on.wipe = () => new Promise(() => t.ws.terminate());
  assert.deepEqual((await act('wipe')).body, { queued: true });
  assert.deepEqual(queue().map((q) => q.action), ['wipe']);
  await s.stop();
});

test('queue: factory resets from an older version or a backup', () => {
  const wipe = (id, expiresAt) => ({ id, action: 'wipe', args: {}, expiresAt });
  const dir = fs.mkdtempSync(path.join(root, 'q'));
  const db = { devices: { a: { name: 'A', profileIds: ['default'], queue: [wipe('1', Date.now() + HOUR)] }, b: { name: 'B', profileIds: ['default'], queue: [wipe('2', 1)] } } };
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(db));
  const store = new Store(dir);
  const { devices } = store.data;
  store.close();
  assert.equal(devices.a.queue[0].expiresAt, null, 'still waiting, so it stays');
  assert.deepEqual(devices.b.queue, [], 'an expired one does not come back');

  const volume = { id: 'v', action: 'volume', args: {}, expiresAt: Date.now() + HOUR };
  const backup = { devices: { cancelled: { name: 'C', queue: [wipe('1', null), volume] }, later: { name: 'L' }, both: { name: 'B', queue: [wipe('1', null)] }, unknown: { name: 'U', queue: [wipe('1', null)] } } };
  const current = { devices: { cancelled: { queue: [] }, later: { queue: [wipe('2', null)] }, both: { queue: [wipe('1', null)] } } };
  assert.deepEqual(keepWipes(backup, current), ['C', 'U']);
  assert.deepEqual(Object.values(backup.devices).map((d) => d.queue.map((q) => q.id)), [['v'], ['2'], ['1'], []]);
});

test('bulk actions: names, apps, folders and a limit on simultaneous work', async () => {
  assert.deepEqual(newNames(' Lobby {n} ', 9, 2).names, ['Lobby 9', 'Lobby 10']);
  assert.equal(newNames('Lobby {n}', 1, 2).error, '');
  assert.equal(newNames('Lobby', 1, 1).error, '');
  for (const [pattern, start, count] of [[' ', 1, 1], ['Lobby', 1, 2], ['Lobby {n}', NaN, 2], ['Lobby {n}', -1, 2], ['Lobby {n}', 1.5, 2]]) assert.ok(newNames(pattern, start, count).error, `${pattern} ${start}`);
  // The server would cut these off, and then the last two are the same.
  const long = `${'x'.repeat(NAME_MAX - 1)}{n}`;
  assert.equal(newNames(long, 8, 2).error, '');
  assert.equal(newNames(long, 9, 2).params.name.length, NAME_MAX + 1);
  assert.ok(newNames(long, 9, 2).error);

  const releases = [['a.b', 1], ['a.b', 3], ['a.b', 4, true], ['nl.tablora.agent', 9], ['a.b', 5, false, Date.now() + HOUR], ['c.d', 2, true]].map(([pkg, versionCode, held, coolingUntil = null]) => ({ package: pkg, versionCode, held, coolingUntil }));
  assert.deepEqual(newestApps(releases, 'nl.tablora.agent').map((r) => [r.package, r.versionCode]), [['a.b', 3]]);
  assert.deepEqual(knownApps([{ info: { packages: { 'x.y': 1, 'a.b': 1, 'nl.tablora.agent': 1 } } }, { info: { packages: { 'a.b': 2 } } }, { info: {} }], 'nl.tablora.agent'), [['a.b', 2], ['x.y', 1]]);
  assert.deepEqual([filePath('/Download/ maps\\', 'a b.pdf'), filePath('', 'a.pdf')], ['Download/maps/a b.pdf', 'a.pdf']);

  let now = 0, most = 0;
  const res = await settle([1, 2, 3, 4, 5], 2, async (x) => { most = Math.max(most, ++now); await sleep(5); now--; if (x === 2) throw new Error('no'); return x; });
  assert.equal(most, 2);
  assert.deepEqual(res.map((r) => r.value ?? r.reason.message), [1, 'no', 3, 4, 5]);
});

test('restrictions: off by default, and the app knows every one of them', () => {
  const fields = SCHEMA.filter((f) => f.group === 'Restrictions');
  assert.ok(fields.every((f) => f.type === 'bool' && f.def === false));
  const policy = fs.readFileSync(path.join(import.meta.dirname, '../../android/app/src/main/java/nl/tablora/agent/Policy.kt'), 'utf8');
  const known = [...policy.matchAll(/"(block\w+)" to UserManager\.DISALLOW_/g)].map((m) => m[1]);
  assert.deepEqual([...known, 'blockCamera', 'blockScreenshots'].sort(), fields.map((f) => f.key).sort());
});
