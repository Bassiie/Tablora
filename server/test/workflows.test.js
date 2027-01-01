import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import WebSocket from 'ws';
import { ACTIONS } from '../src/actions.js';
import { PROBLEMS } from '../src/alerts.js';
import { createApp } from '../src/app.js';
import { LANGUAGES, translate } from '../src/i18n.js';
import { keepWorkflows, STEPS } from '../src/workflows.js';
import * as web from '../web/src/workflows.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-workflows-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await sleep(10); } assert.fail(`takes too long: ${what}`); };
const MIN = 60_000;
const folder = () => fs.mkdtempSync(path.join(root, 'x'));

async function start(dataDir = folder()) {
  const a = await createApp({ dataDir, adminPassword: 'secret123', mailDelay: 60_000 });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const login = async (username = 'admin', password = 'secret123') => {
    const headers = { 'X-MDM': '1', 'content-type': 'application/json' };
    const r = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ username, password }) });
    headers.cookie = r.headers.get('set-cookie').split(';')[0];
    return async (method, url, body) => {
      const x = await fetch(`${base}/api/${url}`, { method, headers, body: body && JSON.stringify(body) });
      return { status: x.status, body: await x.json().catch(() => null) };
    };
  };
  /** Fake tablet; `fail` are the commands that it refuses. */
  const tablet = async (name, online = true) => {
    const code = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const r = a.devices.enroll({ token: code.token });
    const t = { id: r.deviceId, seen: [], fail: [] };
    t.connect = async () => {
      t.ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${r.deviceId}:${r.deviceToken}` } });
      t.ws.on('message', (raw) => {
        const m = JSON.parse(raw);
        t.seen.push(m);
        if (m.id) t.ws.send(JSON.stringify({ type: 'result', id: m.id, ok: !t.fail.includes(m.cmd), error: 'broken' }));
      });
      await once(t.ws, 'open');
      t.say = (type, extra) => t.ws.send(JSON.stringify({ type, ...extra }));
      t.say('hello', { info: { versionCode: 1 } });
      await until(() => a.devices.get(t.id).info.versionCode, 'hello');
    };
    t.close = async () => { t.ws.terminate(); await until(() => !a.devices.conns.has(t.id), 'offline'); };
    t.got = (cmd) => t.seen.filter((m) => m.cmd === cmd);
    if (online) await t.connect();
    return t;
  };
  const problem = (t, on, kind = 'battery') => a.alerts.set(t.id, kind, on, on ? 'battery almost empty ({percent}%)' : 'battery is fine again ({percent}%)', { percent: 5 });
  const last = (id) => a.workflows.view().find((w) => w.id === id).last;
  const ended = async (id, at = 0) => { await until(() => last(id)?.at > at && last(id).state !== 'busy', 'the workflow ends'); return last(id); };
  const stop = async () => { for (const c of a.devices.conns.values()) c.ws.terminate(); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  return { ...a, base, api: await login(), login, tablet, problem, last, ended, stop, log: (action) => a.store.log().filter((x) => x.action === action) };
}

const rule = (extra) => ({ name: 'Rule', groups: 'all', trigger: { type: 'problem', kind: 'battery', phase: 'start' }, actions: [{ type: 'speak', text: 'Hello' }], ...extra });
const make = async (s, extra) => {
  const r = await s.api('POST', 'workflows', rule(extra));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.id;
};

test('workflows: only harmless actions, when saving, when loading and when running', async () => {
  const forbidden = ['wipe', 'releaseOwner', 'apps.uninstall', 'unlock', 'relock', 'fs.delete', 'loadUrl', 'clearWebData', 'install', 'remove', 'groupAdd', 'constructor', '__proto__', 'toString', ['message'], null, undefined];
  assert.deepEqual(Object.keys(STEPS).sort(), ['alert', 'appOpen', 'brightness', 'lost', 'message', 'profileAdd', 'profileRemove', 'reboot', 'reload', 'screenOff', 'screenOn', 'speak', 'volume']);
  assert.deepEqual(Object.keys(ACTIONS).filter((a) => ACTIONS[a][0] === 'admin' && a in STEPS), []);
  const dir = folder();
  let s = await start(dir);
  const t = await s.tablet('Kitchen');
  for (const type of forbidden) {
    const r = await s.api('POST', 'workflows', rule({ actions: [{ type: 'reload' }, { type, package: 'nl.x', minutes: 5, text: 'x' }] }));
    assert.deepEqual([r.status, r.body.error], [400, 'This action is not allowed in a workflow'], String(type));
  }
  const id = await make(s, { actions: [{ type: 'screenOn', on: false, cmd: 'wipe', action: 'wipe' }] });
  assert.deepEqual(s.workflows.get(id).actions, [{ type: 'screenOn', on: true }], 'nothing else is stored');
  assert.equal((await s.api('PATCH', `workflows/${id}`, { actions: [{ type: 'wipe' }] })).status, 400);
  const bad = [{ name: ' ' }, { name: 'x'.repeat(61) }, { groups: [] }, { groups: undefined }, { groups: null }, { groups: ['nope'] }, { minutes: -1 }, { minutes: null }, { cooldown: 0 }, { cooldown: 1.5 }, { actions: [] }, { actions: 'x' },
    { actions: Array(11).fill({ type: 'reload' }) }, { actions: [{ type: 'speak', text: ' ' }] }, { actions: [{ type: 'appOpen' }] }, { actions: [{ type: 'appOpen', package: 'nl.x; rm' }] }, { actions: [{ type: 'volume', value: 101 }] }, { actions: [{ type: 'volume', value: null }] }, { actions: [{ type: 'profileAdd', profile: 'nope' }] },
    { actions: [{ type: 'reboot' }, { type: 'reload' }] }, { actions: [{ type: 'lost', phone: 'x'.repeat(41) }] }, { trigger: null }, { trigger: { type: 'constructor' } }, { trigger: { type: 'problem', kind: 'toString', phase: 'start' } }, { trigger: { type: 'problem', kind: 'battery', phase: 'x' } },
    ...[{ at: '7:00' }, { days: [] }, { days: [8] }, { zone: 'Mars/Base' }, { zone: undefined }].map((x) => ({ trigger: { type: 'time', at: '07:00', days: [1], zone: 'UTC', ...x } })),
    ...[4, 10081, 7.5, '10', null, undefined].map((every) => ({ trigger: { type: 'interval', every } })),
    { trigger: { type: 'interval', every: 59 }, actions: [{ type: 'reboot' }] }, { trigger: { type: 'restart' }, actions: [{ type: 'reboot' }] }];
  for (const x of bad) assert.equal((await s.api('POST', 'workflows', rule({ name: 'Other', ...x }))).status, 400, JSON.stringify(x));
  assert.equal((await s.api('POST', 'workflows', rule({ name: 'rule' }))).status, 409, 'the name shows up in the log');

  // Changed in memory after all checks.
  s.workflows.get(id).actions = [{ type: 'wipe' }, { type: 'releaseOwner' }, { type: 'apps.uninstall', package: 'nl.x' }, { type: 'reload' }];
  s.problem(t, true);
  const r = await s.ended(id);
  assert.deepEqual([r.state, r.failed, r.problem.reason], ['failed', 1, 'This action is not allowed in a workflow']);
  await until(() => t.got('reload').length, 'the allowed action');
  assert.ok(!t.seen.some((m) => ['wipe', 'releaseOwner', 'apps.uninstall'].includes(m.cmd)));
  assert.deepEqual(s.devices.get(t.id).queue || [], []);

  await s.api('POST', 'users', { username: 'child', password: 'tablet-pass-1', devices: 'all', permissions: ['control', 'config'] });
  const child = await s.login('child', 'tablet-pass-1');
  for (const [m, u] of [['POST', 'workflows'], ['PATCH', `workflows/${id}`], ['DELETE', `workflows/${id}`]]) assert.equal((await child(m, u, rule())).status, 403);
  assert.equal((await child('GET', 'overview')).body.workflows, undefined);
  await s.stop();

  // Edited by hand while the server was off.
  const edit = (list) => {
    const db = new DatabaseSync(path.join(dir, 'tablora.db'));
    db.exec('DELETE FROM workflows');
    list.forEach((x, i) => db.prepare('INSERT INTO workflows (id, position, data) VALUES (?, ?, ?)').run(`w${i}`, i, JSON.stringify(x)));
    db.close();
  };
  const [first] = s.store.data.workflows;
  const good = { ...first, ...rule(), actions: [{ type: 'reload' }] };
  edit([first, good, { ...good, groups: undefined }, null, 'x']);
  s = await start(dir);
  assert.deepEqual(s.workflows.list.map((w) => w.actions[0].type), ['reload']);
  assert.equal(s.log('Invalid workflow was removed').length, 4);
  await s.stop();
  edit([]);
  s = await start(dir);
  assert.deepEqual(s.workflows.list, []);
  await s.stop();
});

test('workflows: the web UI offers the same as the server', () => {
  assert.deepEqual(Object.fromEntries(Object.entries(web.STEPS).map(([k, x]) => [k, x.label])), Object.fromEntries(Object.entries(STEPS).map(([k, x]) => [k, x.msg])));
  assert.deepEqual(Object.fromEntries(Object.entries(web.PROBLEMS).map(([k, x]) => [k, x[2]])), PROBLEMS);
  for (const l of LANGUAGES.filter((x) => x !== 'en')) for (const text of ['Invalid workflow was removed', 'Workflow was switched off after restoring the backup']) assert.notEqual(translate(l, text), text);
});

test('workflows: once per problem, after waiting and with a rest period', async () => {
  const dir = folder();
  let s = await start(dir);
  let t = await s.tablet('Kitchen');
  const hall = await s.tablet('Hall');
  const group = (await s.api('POST', 'groups', { name: 'Down', devices: [t.id] })).body.id;

  // A problem that is already there does not count.
  s.problem(t, true);
  const now = await make(s, { name: 'Now', groups: [group], cooldown: 60, actions: [{ type: 'speak', text: 'low' }] });
  const later = await make(s, { name: 'Later', minutes: 10, cooldown: 5, actions: [{ type: 'speak', text: 'long' }] });
  const over = await make(s, { name: 'Over', trigger: { type: 'problem', kind: 'battery', phase: 'end' }, actions: [{ type: 'speak', text: 'fine' }] });
  const said = (x, text) => x.got('speak').filter((m) => m.args.text === text).length;
  s.workflows.tick(Date.now() + 30 * MIN);
  await s.api('PATCH', `workflows/${now}`, { enabled: false });
  await s.api('PATCH', `workflows/${now}`, { enabled: true });
  s.workflows.tick(Date.now() + 30 * MIN);
  await sleep(50);
  assert.equal(t.got('speak').length, 0);

  s.problem(t, false);
  await s.ended(over);
  assert.equal(said(t, 'fine'), 1);
  // Through a real report of the tablet; the other tablet is not in the group.
  await s.api('PATCH', `workflows/${now}`, { minutes: 0 });
  const state = { battery: 5, charging: false, batteryTemp: 20 };
  t.say('state', { state });
  hall.say('state', { state });
  assert.equal((await s.ended(now)).names.join(), 'Kitchen');
  assert.deepEqual([said(t, 'low'), said(hall, 'low'), said(t, 'long')], [1, 0, 0]);
  t.say('state', { state: { ...state, battery: 4 } });
  s.workflows.tick(Date.now() + 9 * MIN);
  await sleep(50);
  assert.deepEqual([said(t, 'low'), said(t, 'long')], [1, 0], 'the same problem, and not long enough');

  // Over before the ten minutes have passed.
  hall.say('state', { state: { ...state, charging: true } });
  await until(() => !s.alerts.active[hall.id].battery, 'charging');
  s.workflows.tick(Date.now() + 11 * MIN);
  assert.deepEqual((await s.ended(later)).names, ['Kitchen']);
  assert.equal(said(t, 'long'), 1);

  // During the rest period nothing happens; afterwards only if the problem is still there.
  for (const battery of [80, 5, 80, 5]) {
    t.say('state', { state: { ...state, battery } });
    await until(() => !!s.alerts.active[t.id].battery === (battery === 5), `battery ${battery}`);
  }
  s.workflows.tick(Date.now() + 59 * MIN);
  await sleep(50);
  assert.equal(said(t, 'low'), 1);
  // The rest period survives a restart of the server, and so does what is waiting.
  t.ws.terminate();
  hall.ws.terminate();
  await s.stop();
  s = await start(dir);
  t = { id: t.id };
  const before = s.last(now).at;
  s.workflows.tick(Date.now() + 1 * MIN);
  s.workflows.tick(Date.now() + 59 * MIN);
  await sleep(50);
  assert.equal(s.last(now).at, before);
  s.workflows.tick(Date.now() + 61 * MIN);
  assert.equal((await s.ended(now, before)).problem.reason, 'Tablet is offline');
  const again = s.last(now).at;
  s.workflows.tick(Date.now() + 600 * MIN);
  await sleep(50);
  assert.equal(s.last(now).at, again, 'nothing is left to do');

  // Switched off, or the problem disappears without a message because watching for it is turned off.
  s.problem(t, false);
  await s.api('PATCH', `workflows/${now}`, { enabled: false });
  s.problem(t, true);
  s.workflows.tick(Date.now() + 6000 * MIN);
  assert.equal(s.last(now).at, again);
  assert.equal((await s.api('DELETE', `workflows/${now}`)).status, 200);
  assert.equal((await s.api('DELETE', `workflows/${now}`)).status, 404);
  for (const a of ['Created workflow', 'Switched off workflow', 'Switched on workflow', 'Changed workflow', 'Deleted workflow']) assert.ok(s.log(a).length, a);
  await s.stop();
});

test('workflows: a fixed time runs once, on the right days, and is not caught up hours later', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen');
  const id = await make(s, { trigger: { type: 'time', at: '07:30', days: [5, 1, 1], zone: 'Europe/Amsterdam' } });
  assert.deepEqual(s.workflows.get(id).trigger.days, [1, 5]);
  const w = s.workflows.get(id);
  const at = (x) => Date.parse(x);
  const runs = (x) => { w.state.last = undefined; s.workflows.tick(at(x)); return !!w.state.last; };
  w.state.since = at('2030-01-01T00:00Z');
  assert.equal(runs('2030-07-01T05:29:59Z'), false, 'Monday, a second too early in summer time');
  assert.equal(runs('2030-07-01T05:30:40Z'), true);
  assert.equal(runs('2030-07-01T05:31:40Z'), false);
  assert.equal(runs('2030-07-02T05:30:00Z'), false, 'Tuesday');
  assert.equal(runs('2030-07-05T05:41:00Z'), false, 'too late');
  assert.equal(runs('2030-07-08T05:40:00Z'), true, 'a minute without a tick does not matter');
  assert.equal(runs('2030-12-02T05:30:00Z'), false, 'winter time');
  assert.equal(runs('2030-12-02T06:30:00Z'), true);
  w.state.since = at('2030-12-06T06:33:00Z');
  assert.equal(runs('2030-12-06T06:34:00Z'), false, 'switched on after the time');
  // Runs on Friday, just before midnight; the server is only back on Saturday.
  w.trigger.at = '23:59';
  assert.equal(runs('2030-12-06T23:03:00Z'), true);
  await until(() => t.got('speak').length === 4, 'spoken');
  s.devices.remove(t.id);
  assert.equal(runs('2030-12-09T22:59:00Z'), true);
  assert.equal(s.last(id).state, 'none');
  await s.stop();
});

test('workflows: again and again with an interval, only for tablets that are online', async () => {
  const dir = folder();
  let s = await start(dir);
  const t = await s.tablet('Kitchen');
  await s.tablet('Attic', false);
  const id = await make(s, { trigger: { type: 'interval', every: 10, at: 'x' }, minutes: 5 });
  let w = s.workflows.get(id);
  assert.deepEqual([w.trigger, w.minutes], [{ type: 'interval', every: 10 }, 0]);
  const runs = (minutes) => { w.state.last = undefined; s.workflows.tick(w.state.since + minutes * MIN); return !!w.state.last; };
  assert.deepEqual([9.9, 10, 10.5, 19.9, 20.2, 30].map(runs), [false, true, false, false, true, true]);
  assert.deepEqual((await s.ended(id)).names, ['Kitchen'], 'the other one is offline');
  assert.equal(s.last(id).state, 'ok');
  assert.deepEqual([65, 66, 70].map(runs), [true, false, true], 'what was missed is done once');
  await until(() => t.got('speak').length === 5, 'spoken');
  await s.ended(id);

  // Changing it starts the count again, and so does switching it on.
  w.state.since -= 60 * MIN;
  await s.api('PATCH', `workflows/${id}`, { trigger: { type: 'interval', every: 60 } });
  w = s.workflows.get(id);
  assert.deepEqual([w.state.turn, runs(59), runs(60)], [0, false, true]);
  await s.ended(id);

  // After a start of the server, the tablets first get the time to connect.
  w.state.since = Date.now() - 200 * MIN;
  s.store.flush();
  await s.stop();
  s = await start(dir);
  w = s.workflows.get(id);
  w.state.last = undefined;
  s.workflows.tick(Date.now() + MIN);
  assert.equal(w.state.last, undefined);
  s.workflows.tick(Date.now() + 3 * MIN);
  assert.equal(s.last(id).state, 'none', 'nobody is online');
  await make(s, { name: 'Restart', trigger: { type: 'interval', every: 60 }, actions: [{ type: 'reboot' }] });
  await s.stop();
});

test('workflows: start an app', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen');
  const id = await make(s, { actions: [{ type: 'appOpen', package: 'nl.example.app', cmd: 'wipe', value: 5 }] });
  assert.deepEqual(s.workflows.get(id).actions, [{ type: 'appOpen', package: 'nl.example.app' }]);
  s.problem(t, true);
  assert.equal((await s.ended(id)).state, 'ok');
  assert.deepEqual(t.got('apps.open').map((m) => m.args), [{ package: 'nl.example.app' }]);
  assert.deepEqual(s.log('Workflow: {$action}').map((x) => [x.target, x.params.$action]), [['Kitchen (nl.example.app)', 'Start app']]);

  // Not later: by then somebody is using the tablet for something else.
  s.problem(t, false);
  await t.close();
  const at = s.last(id).at;
  s.problem(t, true);
  s.workflows.tick(Date.now() + 61 * MIN);
  assert.deepEqual([(await s.ended(id, at)).problem.reason, s.devices.get(t.id).queue || []], ['Tablet is offline', []]);
  await s.stop();
});

test('workflows: after the tablet restarted', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen');
  const seen = [];
  s.devices.on('restarted', (id) => seen.push(id));
  const report = async (uptime) => {
    const before = s.devices.get(t.id).boot?.seen;
    await sleep(2);
    t.say('state', { state: { battery: 80, charging: true, uptime } });
    await until(() => s.devices.get(t.id).boot?.seen > (before || 0), 'the report');
  };
  const id = await make(s, { trigger: { type: 'restart' }, cooldown: 5 });
  await report(500);
  await report(501);
  assert.equal(seen.length, 0, 'the first report says nothing, and neither does going on');
  await t.close();
  await t.connect();
  await report(501);
  assert.equal(seen.length, 0, 'only the connection was lost');
  await report(0);
  assert.deepEqual([seen.length, (await s.ended(id)).names], [1, ['Kitchen']]);
  assert.equal(t.got('speak').length, 1);
  assert.equal(s.devices.view(t.id).boot, undefined);

  // Another one during the rest period does not count, not even later.
  await report(1);
  await report(0);
  assert.equal(seen.length, 2);
  s.workflows.tick(Date.now() + 60 * MIN);
  await sleep(50);
  assert.equal(t.got('speak').length, 1);

  // With a waiting time.
  const later = await make(s, { name: 'Later', trigger: { type: 'restart' }, minutes: 3, cooldown: 5, actions: [{ type: 'reload' }] });
  await report(2);
  await report(0);
  s.workflows.tick(Date.now() + 2 * MIN);
  await sleep(30);
  assert.equal(t.got('reload').length, 0);
  s.workflows.tick(Date.now() + 4 * MIN);
  await s.ended(later);
  assert.equal(t.got('reload').length, 1);

  // Offline for a day: it now runs for longer than before, but started after the last report.
  const d = { state: { uptime: 10 } };
  const at = Date.parse('2030-01-01T00:00Z');
  const next = (uptime, minutes) => { d.state = { uptime }; return s.devices.restarted(d, at + minutes * MIN); };
  assert.deepEqual([next(10, 0), next(300, 1440), next(1740, 2880), next(1800, 2941), next(undefined, 2950), next(1810, 2952)], [false, true, false, false, false, false]);
  assert.equal(next(0, 2953), true);
  assert.equal(next(2, 2955), false, 'rounding just after a start');

  // A backup from before the restart does not start it once more.
  const db = { devices: { x: { boot: { at: 1, uptime: 1, seen: 1 } }, y: {} }, workflows: [] };
  keepWorkflows(db, { devices: { x: { boot: { at: 9, uptime: 9, seen: 9 } } }, workflows: [] });
  assert.deepEqual(db.devices, { x: { boot: { at: 9, uptime: 9, seen: 9 } }, y: {} });
  await s.stop();
});

test('workflows: actions in order, failures and tablets that are offline', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen');
  const off = await s.tablet('Attic', false);
  const extra = (await s.api('POST', 'profiles', { name: 'Dim', config: { zoom: 80 } })).body.id;
  t.fail = ['speak'];
  const actions = [{ type: 'speak', text: 'a' }, { type: 'message', text: 'hi', top: true }, { type: 'volume', value: 30 }, { type: 'brightness', value: 0 }, { type: 'screenOff' }, { type: 'reload' }, { type: 'profileAdd', profile: extra }, { type: 'alert', text: 'Look {name}' }, { type: 'reboot' }];
  const id = await make(s, { name: 'All', actions });
  const other = await make(s, { name: 'Other', actions: [{ type: 'screenOn' }] });
  s.problem(t, true);
  s.problem(off, true);
  const r = await s.ended(id);
  assert.deepEqual([r.state, r.failed, r.names.length, r.problem.$action, r.problem.reason], ['failed', 2, 2, 'Speak text', 'broken']);
  await s.ended(other);
  const cmds = t.seen.map((m) => m.cmd).filter((c) => ['speak', 'message', 'volume', 'brightness', 'reload', 'reboot'].includes(c));
  assert.deepEqual(cmds, ['speak', 'message', 'volume', 'brightness', 'reload', 'reboot']);
  assert.deepEqual(s.devices.get(t.id).profileIds, [extra, 'default']);
  assert.deepEqual(s.devices.get(off.id).profileIds, [extra, 'default']);
  assert.deepEqual(s.devices.get(off.id).queue.map((q) => q.action), ['message', 'volume', 'brightness'], 'never a restart');
  assert.equal(s.devices.view(off.id).messages[0].state, 'waiting');
  const by = 'Tablora (All)';
  assert.ok(s.log('Workflow failed: {$action}').some((x) => x.user === by && x.target === 'Kitchen: broken' && x.params.$action === 'Speak text'));
  assert.ok(s.log('Workflow failed: {$action}').some((x) => x.target === 'Attic: Tablet is offline' && x.params.$action === 'Restart tablet'));
  assert.ok(s.log('Workflow: {$action}').some((x) => x.user === by && x.target === 'Kitchen, Attic (Dim)'));
  assert.ok(s.log('Workflow, waits for the tablet: {$action}').some((x) => x.target === 'Attic'));
  assert.ok(s.log('Workflow failed: {$action}').some((x) => /both off/.test(x.target)));

  // The same message does not pile up for a tablet that stays away.
  s.problem(off, false);
  s.problem(off, true);
  s.workflows.tick(Date.now() + 61 * MIN);
  await s.ended(id, r.at);
  assert.equal(s.devices.get(off.id).queue.filter((q) => q.action === 'message').length, 1);

  // Offline as the trigger, the lost mode and an alert. A second time leaves what is there.
  await s.api('PATCH', 'settings', { webhook: { enabled: true, url: 'http://127.0.0.1:9/' } });
  await s.api('PATCH', `workflows/${id}`, { trigger: { type: 'problem', kind: 'offline', phase: 'start' }, actions: [{ type: 'message', text: 'back' }, { type: 'lost', message: 'Mine', phone: '1' }, { type: 'alert', text: 'Look {name}' }, { type: 'profileRemove', profile: extra }, { type: 'profileRemove', profile: 'default' }] });
  await t.close();
  const mark = s.last(id).at;
  s.alerts.check(t.id, Date.now() + 16 * MIN);
  await sleep(20);
  assert.equal(s.last(id).at, mark, 'still in the rest period');
  s.workflows.tick(Date.now() + 200 * MIN);
  const end = await s.ended(id, mark);
  assert.deepEqual([end.state, end.problem.reason], ['failed', 'Choose at least one profile']);
  const { lost, queue, profileIds } = s.devices.get(t.id);
  assert.deepEqual([lost.message, lost.by, queue.map((q) => q.args.text), profileIds], ['Mine', by, ['back'], ['default']]);
  assert.deepEqual(s.webhook.queue.filter((m) => m.event === 'workflow').map((m) => m.text), ['Kitchen: Look {name}']);
  await s.stop();
});

test('workflows: a group or profile that is in use cannot be deleted', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen');
  const g = (await s.api('POST', 'groups', { name: 'Down', devices: [t.id] })).body.id;
  const p = (await s.api('POST', 'profiles', { name: 'Dim' })).body.id;
  const id = await make(s, { groups: [g, g], enabled: false, actions: [{ type: 'profileAdd', profile: p }] });
  for (const url of [`groups/${g}`, `profiles/${p}`]) {
    const r = await s.api('DELETE', url);
    assert.equal(r.status, 409);
    assert.match(r.body.error, /Still used by these workflows: Rule/);
  }
  assert.deepEqual([s.devices.get(t.id).groups, s.workflows.get(id).groups], [[g], [g]]);
  await s.api('DELETE', `workflows/${id}`);
  for (const url of [`groups/${g}`, `profiles/${p}`]) assert.equal((await s.api('DELETE', url)).status, 200);
  await s.stop();
});

test('workflows: after restoring a backup only what is on right now stays on', async () => {
  const s = await start();
  const t = await s.tablet('Kitchen');
  const same = await make(s, { name: 'Same' });
  const off = await make(s, { name: 'Off' });
  const changed = await make(s, { name: 'Changed' });
  const gone = await make(s, { name: 'Gone' });
  const never = await make(s, { name: 'Never', enabled: false });
  s.settings.save({ backup: { plain: true } });
  assert.equal((await s.api('POST', 'backups')).status, 200);
  await s.api('PATCH', `workflows/${off}`, { enabled: false });
  await s.api('PATCH', `workflows/${changed}`, { actions: [{ type: 'reload' }] });
  await s.api('DELETE', `workflows/${gone}`);
  await s.api('PATCH', `workflows/${never}`, { enabled: true });
  s.problem(t, true);
  const { at } = await s.ended(same);
  assert.equal((await s.api('POST', `backups/${s.backups.list()[0].name}/restore`, {})).status, 200);
  assert.deepEqual(Object.fromEntries(s.workflows.list.map((w) => [w.name, w.enabled])), { Same: true, Off: false, Changed: false, Gone: false, Never: false });
  assert.deepEqual(s.log('Workflow was switched off after restoring the backup').map((x) => x.target).sort(), ['Changed', 'Gone', 'Off']);
  assert.equal(s.last(same).at, at, 'still knows that it ran');
  assert.ok(s.alerts.active[t.id].battery, 'the problem is not new');
  await s.stop();

  // On another server nothing is on, whatever the backup says.
  const db = { devices: {}, workflows: [{ id: 'a', ...rule(), enabled: 'yes', state: { since: 1 } }, null] };
  assert.deepEqual(keepWorkflows(db, { devices: {}, workflows: [] }), ['Rule']);
  assert.deepEqual([db.workflows.length, db.workflows[0].enabled, db.workflows[0].state], [1, false, {}]);
  const old = { devices: {} };
  assert.deepEqual(keepWorkflows(old, { devices: {}, workflows: [] }), []);
});
