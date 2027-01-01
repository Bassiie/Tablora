import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { describe, painter } from '../web/src/video.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-remote-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

/** A server with one connected tablet; `answer` is what the tablet does with a command. */
async function start(answer = () => ({ ok: true })) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const login = async (username, password) => {
    const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-MDM': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return async (method, url, body) => {
      const x = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: x.status, body: await x.json().catch(() => null) };
    };
  };
  const code = await a.enrollments.create({ server: 'http://10.0.0.2:8080', name: 'Hall' }, 'test');
  const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
  const got = [];
  const tablet = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
  tablet.on('message', (raw) => {
    const m = JSON.parse(raw);
    got.push(m);
    if (m.id) tablet.send(JSON.stringify({ type: 'result', id: m.id, ...answer(m) }));
  });
  await once(tablet, 'open');
  const admin = await login('admin', 'secret123');
  const user = async (username, permissions) => {
    assert.equal((await admin('POST', 'users', { username, password: 'tablet-pass-1', permissions, devices: [id] })).status, 200);
    return login(username, 'tablet-pass-1');
  };
  const stop = async () => { tablet.terminate(); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); };
  return { ...a, id, got, admin, user, tablet, stop };
}

test('black screen: only with the permission for the remote screen, and never queued', async () => {
  const s = await start((m) => (m.cmd === 'screen.black' && m.args.on ? { ok: false, error: 'Nobody is watching this tablet' } : { ok: true }));
  const url = `devices/${s.id}/actions/screen.black`;
  const watcher = await s.user('watcher', ['remote']);
  const other = await s.user('other', ['control', 'config']);
  assert.equal((await other('POST', url, { on: true })).status, 403);
  assert.ok(!s.got.some((m) => m.cmd === 'screen.black'));
  const refused = await watcher('POST', url, { on: true });
  assert.equal(refused.body.error, 'Nobody is watching this tablet', 'the tablet decides');
  assert.equal((await watcher('POST', url, { on: 'yes', extra: 1 })).status, 200);
  assert.deepEqual(s.got.filter((m) => m.cmd === 'screen.black').map((m) => m.args), [{ on: true }, { on: false }]);
  const closed = once(s.tablet, 'close');
  s.tablet.close();
  await closed;
  for (let i = 0; i < 100 && s.devices.conns.has(s.id); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal((await watcher('POST', `${url}?queue=1`, { on: true })).status, 409);
  await s.stop();
});

test('clipboard: needs the permission, checks the text and keeps it out of everything that is stored', async () => {
  const s = await start((m) => (m.cmd === 'clipboard.get' ? { ok: true, data: 'from-tablet-secret' } : { ok: true }));
  const url = `devices/${s.id}/actions/clipboard`;
  const watcher = await s.user('watcher', ['remote']);
  const other = await s.user('other', ['control', 'config', 'files']);
  assert.equal((await other('POST', `${url}.get`)).status, 403);
  assert.equal((await other('POST', `${url}.set`, { text: 'x' })).status, 403);
  for (const text of [undefined, '', 5, 'x'.repeat(50_001)]) assert.equal((await watcher('POST', `${url}.set`, { text })).status, 400);
  const text = `  to-tablet-secret\nén 😀 ${'€'.repeat(40_000)}`;
  assert.equal((await watcher('POST', `${url}.set`, { text })).status, 200);
  assert.deepEqual(s.got.filter((m) => m.cmd === 'clipboard.set').map((m) => m.args), [{ text }], 'exactly as typed');
  assert.deepEqual((await watcher('POST', `${url}.get`)).body, { data: 'from-tablet-secret' });
  const stored = JSON.stringify([s.store.data, s.store.log()]) + JSON.stringify((await s.admin('GET', 'overview')).body);
  assert.ok(!/(from|to)-tablet-secret/.test(stored));
  assert.ok(stored.includes('clipboard.get') && stored.includes('watcher'), 'the use itself is in the log');
  assert.equal((await s.admin('GET', 'overview')).body.devices[0].config.remoteClipboard, false, 'off by default');
  await s.stop();
});

/** Somebody who watches; `seen` holds the frames, and `messages` the rest. */
async function viewer(s, username = 'admin', password = 'secret123') {
  const base = `http://127.0.0.1:${s.server.address().port}`;
  const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'X-MDM': '1', 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
  const ws = new WebSocket(`${base.replace('http', 'ws')}/api/ws`, { headers: { cookie: r.headers.get('set-cookie').split(';')[0], origin: base } });
  const seen = [];
  const messages = [];
  ws.on('message', (m, binary) => (binary ? seen.push(m) : messages.push(JSON.parse(m))));
  await once(ws, 'open');
  return { ws, seen, messages, send: (m) => ws.send(JSON.stringify(m)) };
}
const until = async (ok, what) => {
  for (let i = 0; i < 300; i++) {
    if (ok()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`did not happen: ${what}`);
};
const video = (kind, n) => {
  const f = Buffer.from([kind, 0, 0, 0, 0, 0, 0, 1, 0x65]);
  f.writeUInt32BE(n, 1);
  return f;
};
const numbers = (v) => v.seen.map((f) => f.readUInt32BE(1));

test('video: only when the app and every viewer can show it', async () => {
  const s = await start();
  const commands = () => s.got.filter((m) => m.cmd.startsWith('screen.') && m.cmd !== 'screen.ack').map((m) => `${m.cmd} ${m.args.video}`);
  const old = await viewer(s);
  old.send({ type: 'watch', device: s.id, video: true });
  await until(() => commands().length === 1, 'watching');
  assert.deepEqual(commands(), ['screen.start false'], 'an app that does not know video');
  s.tablet.send(JSON.stringify({ type: 'hello', info: { features: ['screenVideo'] } }));
  await until(() => s.devices.get(s.id).info.features, 'hello');
  old.send({ type: 'watch', device: s.id, video: true });
  await until(() => commands().at(-1) === 'screen.start true', 'video');
  const second = await viewer(s);
  second.send({ type: 'watch', device: s.id });
  await until(() => commands().at(-1) === 'screen.start false', 'a browser without video');
  second.send({ type: 'unwatch' });
  await until(() => commands().at(-1) === 'screen.mode true', 'it left again');
  old.send({ type: 'watch.images' });
  await until(() => commands().at(-1) === 'screen.mode false', 'the video does not work after all');
  old.ws.close();
  await until(() => commands().at(-1) === 'screen.stop undefined', 'nobody is watching');
  second.ws.terminate();
  await s.stop();
});

test('video: starts at a complete image, and a slow viewer waits for the next one', async () => {
  const s = await start();
  s.tablet.send(JSON.stringify({ type: 'hello', info: { features: ['screenVideo'] } }));
  await until(() => s.devices.get(s.id).info.features, 'hello');
  const quick = await viewer(s);
  quick.send({ type: 'watch', device: s.id, video: true });
  await until(() => s.got.some((m) => m.cmd === 'screen.start'), 'watching');
  const acks = () => s.got.filter((m) => m.cmd === 'screen.ack').map((m) => m.args);
  s.tablet.send(video(2, 1));
  s.tablet.send(video(1, 2));
  s.tablet.send(video(2, 3));
  await until(() => acks().length === 3, 'every frame is confirmed');
  assert.deepEqual(acks(), [1, 2, 3].map((n) => ({ n, slow: false })));
  await until(() => quick.seen.length === 2, 'frames');
  assert.deepEqual(numbers(quick), [2, 3], 'the first one built on something that this viewer never got');

  const late = await viewer(s);
  late.send({ type: 'watch', device: s.id, video: true });
  await until(() => s.devices.screens.viewers.get(s.id).size === 2, 'a second viewer');
  s.tablet.send(video(2, 4));
  s.tablet.send(video(1, 5));
  await until(() => late.seen.length && quick.seen.length === 4, 'both');
  assert.deepEqual(numbers(late), [5]);

  // The second one never says that it showed anything.
  quick.send({ type: 'watch.seen', n: 5 });
  const [fast, slow] = s.devices.screens.viewers.get(s.id).values();
  await until(() => !fast.sent.length, 'shown');
  slow.sent[0].at -= 5000;
  s.tablet.send(video(2, 6));
  s.tablet.send(video(1, 7));
  await until(() => quick.seen.length === 6, 'the quick one goes on');
  assert.deepEqual(numbers(late), [5], 'nothing piles up, not even a complete image');
  assert.equal(acks().at(-1).slow, true, 'the tablet hears about it');
  const asked = () => s.got.filter((m) => m.cmd === 'screen.mode').length;
  assert.equal(asked(), 0);
  late.send({ type: 'watch.seen', n: 5 });
  await until(() => asked() === 1, 'a complete image is asked for');
  s.tablet.send(video(1, 8));
  await until(() => late.seen.length === 2, 'and it continues');
  assert.deepEqual(numbers(late), [5, 8]);

  // The other way in between, and nonsense.
  s.tablet.send(Buffer.from([0xff, 0xd8, 1]));
  await until(() => late.seen.at(-1)[0] === 0xff, 'an image');
  late.send({ type: 'watch.seen', n: 'x' });
  late.send({ type: 'watch.seen' });
  s.tablet.send(video(1, 9));
  await until(() => quick.seen.length === 9, 'still works');
  quick.ws.terminate();
  late.ws.terminate();
  await s.stop();
});

test('video: asking at the tablet needs the permission for the remote screen', async () => {
  const s = await start();
  const url = `devices/${s.id}/actions/screen.video`;
  const watcher = await s.user('watcher', ['remote']);
  const other = await s.user('other', ['control', 'config']);
  assert.equal((await other('POST', url)).status, 403);
  assert.equal((await watcher('POST', url, { x: 1 })).status, 200);
  assert.deepEqual(s.got.filter((m) => m.cmd === 'screen.video').map((m) => m.args), [{}]);
  s.tablet.send(JSON.stringify({ type: 'state', state: { video: 'permission', videoError: 'x' } }));
  await until(() => s.devices.get(s.id).state.video === 'permission', 'the state');
  s.tablet.send(JSON.stringify({ type: 'state', state: { video: '<b>' } }));
  await until(() => !('video' in s.devices.get(s.id).state), 'something unknown is left out');
  await s.stop();
});

const sps = (hex) => Uint8Array.from(Buffer.from(`00000001${hex}`, 'hex'));

test('video: the browser hears the real size and kind', () => {
  // As a MediaTek tablet and the software of Android describe it, and one with the details of a higher profile.
  assert.deepEqual(describe(sps('674200298d8d4028030d3501010107844235')), { codec: 'avc1.420029', codedWidth: 1280, codedHeight: 768 });
  assert.deepEqual(describe(sps('67640028acd940780227e5c044000003000400000300f03c60c658')), { codec: 'avc1.640028', codedWidth: 1920, codedHeight: 1088 });
  assert.equal(describe(new Uint8Array(20)), null);
  assert.throws(() => describe(sps('674200298d')), /too short/);
});

test('video: a decoder that keeps frames to itself makes place for the next one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  t.mock.method(console, 'warn', () => {});
  const later = (ms) => { now += ms; t.mock.timers.tick(ms); };
  const opened = [];
  const old = { VideoDecoder: globalThis.VideoDecoder, EncodedVideoChunk: globalThis.EncodedVideoChunk };
  t.after(() => Object.assign(globalThis, old));
  globalThis.EncodedVideoChunk = class { constructor(x) { Object.assign(this, x); } };
  globalThis.VideoDecoder = class {
    constructor(x) { Object.assign(this, x, { state: 'open', frames: [] }); }
    configure(c) { this.config = c; opened.push(this); }
    decode(f) { this.frames.push(f); if (this.config.good) this.show(); }
    show() { const { timestamp } = this.frames.shift(); this.output({ timestamp, displayWidth: 1280, displayHeight: 768, close() {} }); }
    close() { this.state = 'closed'; }
  };
  const start = (ways) => {
    const log = [];
    const screen = { getContext: () => ({ drawImage() {} }) };
    const p = painter({ canvas: () => screen, ways, seen: (n) => log.push(n), way: (w) => log.push(w), again: () => log.push('again'), failed: () => log.push('failed') });
    let n = 0;
    const send = (complete) => {
      const head = Buffer.from([complete ? 1 : 2, 0, 0, 0, ++n]);
      p.draw(new Uint8Array(Buffer.concat([head, complete ? sps('674200298d8d4028030d3501010107844235') : Buffer.from([0, 0, 0, 1, 0x41, 9])])).buffer);
    };
    return { log, send, p };
  };

  const ways = [{ name: 'slow' }, { name: 'fine', good: true }];
  const a = start(ways);
  a.send(true);
  assert.deepEqual([opened[0].config.codedWidth, opened[0].config.codedHeight], [1280, 768]);
  later(2900);
  assert.deepEqual(a.log, [], 'the first frame may take a while');
  opened[0].show();
  a.send(false);
  later(700);
  a.send(false);
  assert.deepEqual(a.log, ['video', 1]);
  later(200);
  assert.deepEqual(a.log, ['video', 1, 'again']);
  a.send(false);
  assert.equal(opened.length, 1, 'waits for a complete image');
  a.send(true);
  assert.equal(opened[1].config.name, 'fine');
  later(10_000);
  assert.deepEqual(a.log, ['video', 1, 'again', 5], 'a screen without changes is no problem');
  assert.equal(ways[0].name, 'fine', 'also the first one the next time');
  a.p.close();

  // None of them works.
  const b = start([{ name: 'slow' }, { name: 'slow too' }]);
  b.send(true);
  later(3000);
  b.send(true);
  later(3000);
  assert.deepEqual(b.log, ['again', 'failed']);
});

test('video: a viewer with another decoder gets a complete image', async () => {
  const s = await start();
  const screens = s.devices.screens;
  const cast = [];
  screens.devices = { ...{ store: s.devices.store }, cast: (...x) => cast.push(x) };
  screens.video = () => true;
  const ws = { OPEN: 1, readyState: 1, sent: [], send(f) { this.sent.push(f[0]); } };
  screens.viewers.set(s.id, new Map([[ws, { video: true, sent: [], best: Infinity, waiting: true }]]));
  const frame = (kind, n) => screens.frame(s.id, Buffer.from([kind, 0, 0, 0, n, 9]));
  frame(1, 1);
  frame(2, 2);
  screens.again(s.id, ws);
  assert.deepEqual(cast.at(-1), [s.id, 'screen.mode', { video: true }]);
  frame(2, 3);
  frame(1, 4);
  assert.deepEqual(ws.sent, [1, 2, 1]);
  screens.again('unknown', ws);
  screens.viewers.clear();
  await s.stop();
});
