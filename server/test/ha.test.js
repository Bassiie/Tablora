import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { readBackup } from '../src/database.js';
import { Ha, readConfig } from '../src/ha.js';
import { Link } from '../src/haLink.js';
import { LANGUAGES } from '../src/i18n.js';
import { Tls } from '../src/tls.js';

/** Two real servers, with the network between them in our hands. */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-ha-'));
const children = new Set();
test.after(() => {
  for (const c of children) c.kill('SIGKILL');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});
const tmp = () => fs.mkdtempSync(path.join(root, 'x'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, what, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await f()) return; assert.fail(`takes too long: ${what || f}`); };
const PASSWORD = 'secret123';
const used = new Set();
/** Not one that the system hands out (from 32768 on Linux): between this check and its use, any connection could then take it. */
const freePort = async () => {
  for (;;) {
    const port = crypto.randomInt(20_000, 32_000);
    if (used.has(port)) continue;
    used.add(port);
    const s = net.createServer().listen(port, '127.0.0.1');
    if (!(await once(s, 'listening').catch(() => null))) continue;
    s.close();
    await once(s, 'close');
    return port;
  }
};

/** A cable: passes on connections, until it is cut. `after` cuts it once, after so many bytes. */
async function cable(t, target) {
  const sockets = new Set();
  const c = { cut: false, after: null };
  const server = net.createServer((a) => {
    if (c.cut) return void sockets.add(a.on('error', () => {})); // no answer at all, as with a real one
    const b = net.connect(target(), '127.0.0.1');
    for (const s of [a, b]) sockets.add(s), s.on('error', () => {}).on('close', () => { sockets.delete(s); a.destroy(); b.destroy(); });
    b.on('data', (d) => {
      if (c.after === null || (c.after -= d.length) > 0) return;
      c.after = null;
      a.destroy();
    });
    a.pipe(b).pipe(a);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  c.port = server.address().port;
  c.set = (cut) => { c.cut = cut; for (const s of sockets) s.destroy(); };
  t.after(() => { server.close(); for (const s of sockets) s.destroy(); });
  return c;
}

class Server {
  constructor(name, env, ports) {
    Object.assign(this, { name, dir: tmp(), env, ports, log: '', cookie: '' });
  }

  async start(env = {}) {
    this.log = '';
    this.child = spawn(process.execPath, [path.join(import.meta.dirname, '../src/index.js')], {
      env: { ...process.env, DATA_DIR: this.dir, PORT: this.ports[0], HTTPS_PORT: this.ports[1], ALLOW_HTTP: 'true', ...this.env, ...env }, stdio: 'pipe',
    });
    children.add(this.child);
    for (const s of [this.child.stdout, this.child.stderr]) s.on('data', (d) => (this.log += d));
    this.exit = once(this.child, 'exit').finally(() => children.delete(this.child));
    await until(async () => this.child.exitCode !== null || (await this.get('/health')) === 200, `${this.name} starts`);
  }

  async kill() {
    this.child.kill('SIGKILL');
    await this.exit;
  }

  get base() { return `http://127.0.0.1:${this.ports[0]}`; }
  get(url) { return fetch(this.base + url).then((r) => (r.body?.cancel(), r.status), () => 0); }
  ready() { return this.get('/ready').then((s) => s === 200); }

  async api(method, url, body, headers = {}) {
    const raw = Buffer.isBuffer(body);
    const r = await fetch(`${this.base}/api/${url}`, { method, headers: { 'X-MDM': '1', ...(!raw && { 'content-type': 'application/json' }), cookie: this.cookie, ...headers }, body: raw ? body : body && JSON.stringify(body) });
    if (/^(login|setup)$/.test(url) && r.ok) this.cookie = r.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    return { status: r.status, body: await r.json().catch(() => ({})) };
  }

  /** The active server looks for the other one before it starts. */
  inUse() { return until(() => this.ready(), `${this.name} is in use`); }

  async login(password = PASSWORD, organization = '') {
    const r = await this.api('POST', 'login', { username: 'admin', password }, organization && { 'X-Organization': organization });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }

  async setup() {
    await this.inUse();
    const [, code] = /Setup code: (\S+)/.exec(this.log);
    const r = await this.api('POST', 'setup', { username: 'admin', password: PASSWORD, code });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  }

  /** The command from the guide. */
  async takeover(...args) {
    const c = spawn(process.execPath, [path.join(import.meta.dirname, '../src/takeover.js'), ...args], { env: { ...process.env, ...this.env, HTTPS_PORT: this.ports[1] }, stdio: 'pipe' });
    let out = '';
    for (const s of [c.stdout, c.stderr]) s.on('data', (d) => (out += d));
    const [code] = await once(c, 'exit');
    return { code, out };
  }

  state() { return JSON.parse(fs.readFileSync(path.join(this.dir, 'ha.json'), 'utf8')); }
  data() { return readBackup(path.join(this.dir, 'tablora.db'), null); }

  tablet({ id, token }, onCommand = () => {}) {
    const ws = new WebSocket(`${this.base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${token}` } });
    ws.on('error', () => {});
    ws.on('message', (m) => { const x = JSON.parse(m); onCommand(x.cmd); if (x.id) ws.send(JSON.stringify({ type: 'result', id: x.id, ok: true })); });
    return ws;
  }
}

/** Two servers that know each other through a cable each way. */
async function pair(t, env = {}) {
  const secret = path.join(tmp(), 'secret');
  fs.writeFileSync(secret, crypto.randomBytes(32).toString('base64'));
  const ports = [[await freePort(), await freePort()], [await freePort(), await freePort()]];
  const [toA, toB] = [await cable(t, () => ports[0][1]), await cable(t, () => ports[1][1])];
  const a = new Server('a', { HA_PARTNER: `https://127.0.0.1:${toB.port}`, HA_SECRET_FILE: secret, HA_ROLE: 'active', ...env }, ports[0]);
  const b = new Server('b', { HA_PARTNER: `https://127.0.0.1:${toA.port}`, HA_SECRET_FILE: secret, HA_ROLE: 'standby', ...env }, ports[1]);
  const split = (cut) => { toA.set(cut); toB.set(cut); };
  const synced = (s) => until(async () => { const { out } = await s.takeover('--status'); return /standby/.test(out) && /up to date: [0-2] sec/.test(out) && !/copied/.test(out); }, `${s.name} is up to date`);
  return { a, b, toA, toB, split, synced, secret };
}

/** Tablets are made in the database itself, before the first start; enrolling one is tested elsewhere. */
async function prepare(dir, names) {
  const s = await createApp({ dataDir: dir, adminPassword: PASSWORD, tls: true });
  s.server.listen(0, '127.0.0.1');
  await once(s.server, 'listening');
  const tablets = [];
  for (const name of names) {
    const { token } = await s.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const r = await fetch(`http://127.0.0.1:${s.server.address().port}/device/enroll`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, name }) });
    const { deviceId, deviceToken } = await r.json();
    tablets.push({ id: deviceId, token: deviceToken, name });
  }
  const { pin } = s.tls;
  s.server.close();
  s.server.closeAllConnections();
  await once(s.server, 'close');
  return { tablets, pin };
}

describe('two servers', { concurrency: 5 }, () => {
test('the active server is killed while everything is busy; the other one takes over, and it goes back without losing anything', { timeout: 120_000 }, async (t) => {
  const { a, b, synced } = await pair(t);
  const { tablets, pin } = await prepare(a.dir, ['Kitchen', 'Stolen', 'Hall']);
  await Promise.all([a.start(), b.start()]);
  await a.inUse();
  await a.login();
  const made = (await a.api('POST', 'organizations', { name: 'North', code: 'north' })).body;
  const [, , org, code] = made.hash.split('/');
  const main = a.cookie;
  assert.equal((await a.api('POST', 'setup', { username: 'admin', password: 'password-north', code }, { 'X-Organization': org })).status, 200);
  await a.api('POST', 'groups', { name: 'Only north' });
  a.cookie = main;
  const large = crypto.randomBytes(3_000_000);
  const file = (await a.api('PUT', 'files?name=large.bin', large)).body.id;
  assert.equal((await a.api('POST', `devices/${tablets[1].id}/actions/wipe?queue=1`)).body.queued, true);
  await synced(b);
  assert.deepEqual([await a.ready(), await b.ready(), await b.get('/health'), await b.get('/device/ping'), await b.get('/api/overview')], [true, false, 200, 503, 503]);
  assert.equal((await fetch(`${b.base}/`)).status, 503);

  // Everything is going on when it stops.
  const seen = [];
  const ws = a.tablet(tablets[0], (c) => seen.push(c));
  await once(ws, 'open');
  const refused = b.tablet(tablets[0]);
  await new Promise((r) => refused.on('close', r));
  const acked = [];
  let stop = false;
  const writer = (async () => {
    for (let i = 0; !stop; i++) {
      const r = await a.api('POST', 'groups', { name: `Group ${i}` }).catch(() => null);
      if (r?.status === 200) acked.push({ name: `Group ${i}`, at: Date.now() });
      if (i % 5 === 0 && ws.readyState === 1) ws.send(JSON.stringify({ type: 'state', state: { battery: i % 100 } }));
    }
  })();
  await until(() => acked.length > 60, 'changes');
  await a.kill();
  const killed = Date.now();
  stop = true;
  await writer;
  assert.match((await b.takeover()).out, /cannot be reached. Make sure that it is really off/);
  assert.equal(await b.ready(), false);
  assert.equal((await b.takeover('--force')).code, 0);
  assert.equal(await b.ready(), true);
  await b.login();
  const o = (await b.api('GET', 'overview')).body;
  const names = new Set(o.groups.map((g) => g.name));
  const lost = acked.filter((x) => !names.has(x.name));
  t.diagnostic(`${acked.length} changes, ${lost.length} lost, the oldest ${lost.length ? killed - lost[0].at : 0} ms before the end`);
  assert.ok(lost.every((x) => killed - x.at < 1500), `only the last moment is lost: ${JSON.stringify(lost)}`);
  assert.deepEqual(o.devices.map((d) => d.name).sort(), ['Hall', 'Kitchen', 'Stolen']);
  assert.deepEqual(fs.readFileSync(path.join(b.dir, 'files', file)), large);
  assert.equal(b.state().epoch, 2);

  // Tablets come back by themselves with what they know, and the certificate is the same. Nothing is erased without knowing for sure.
  const commands = [];
  const stolen = b.tablet(tablets[1], (c) => commands.push(c));
  const again = b.tablet(tablets[0]);
  await Promise.all([once(stolen, 'open'), once(again, 'open')]);
  const checked = new Tls(b.dir);
  await checked.load([]);
  assert.equal(checked.pin, pin);
  stolen.send(JSON.stringify({ type: 'hello', info: {}, state: {} }));
  await sleep(300);
  assert.ok(!commands.includes('wipe'));
  assert.ok((await b.api('GET', 'log')).body.some?.((x) => x.action.includes('factory reset was cancelled')) ?? b.data().audit.some((x) => x.action.includes('factory reset was cancelled')));
  const north = new Server('north', {}, b.ports);
  await north.login('password-north', 'north');
  assert.deepEqual((await north.api('GET', 'overview')).body.groups.map((g) => g.name), ['Only north']);

  // The old one comes back with HA_ROLE=active. It sees that it was replaced, and keeps what it had.
  await a.start();
  await synced(a);
  assert.deepEqual([await a.ready(), await b.ready(), a.state().role, a.state().epoch], [false, true, 'standby', 2]);
  const [kept] = fs.readdirSync(path.join(a.dir, 'ha-old'));
  const old = readBackup(path.join(a.dir, 'ha-old', kept, 'tablora.db'), null);
  for (const x of acked) assert.ok(old.groups.some((g) => g.name === x.name), 'also what was lost is still there');
  assert.ok(fs.existsSync(path.join(a.dir, 'ha-old', kept, 'files', file)) && fs.existsSync(path.join(a.dir, 'ha-old', kept, 'orgs', org, 'tablora.db')));

  // And back, in the middle of changes, without losing one.
  const second = [];
  stop = false;
  const busy = (async () => {
    for (let i = 0; !stop; i++) {
      const r = await b.api('POST', 'groups', { name: `Second ${i}` }).catch(() => null);
      if (r?.status === 200) second.push(`Second ${i}`);
    }
  })();
  await until(() => second.length > 20, 'changes');
  const r = await a.takeover();
  stop = true;
  await busy;
  assert.equal(r.code, 0, r.out);
  await a.login();
  const after = new Set((await a.api('GET', 'overview')).body.groups.map((g) => g.name));
  assert.deepEqual(second.filter((x) => !after.has(x)), []);
  await synced(b);
  assert.deepEqual([await a.ready(), await b.ready(), a.state().epoch, b.state().epoch], [true, false, 3, 3]);
  assert.ok(!fs.existsSync(path.join(b.dir, 'ha-old')), 'nothing to keep apart after a clean change');
  for (const x of [ws, stolen, again]) x.terminate();

  // Removing an organization goes along.
  assert.equal((await a.api('DELETE', `organizations/${org}`, { name: 'North', backup: false })).status, 200);
  await until(() => !fs.existsSync(path.join(b.dir, 'orgs', org)), 'removed there as well');
  await Promise.all([a.kill(), b.kill()]);
});

/** Witness included. On one computer an address cannot disappear, so as long as a file is there the witness is an address where nobody ever answers. */
async function watched(t) {
  const witness = net.createServer((s) => s.destroy()).listen(0, '127.0.0.1');
  await once(witness, 'listening');
  t.after(() => witness.close());
  const { port } = witness.address();
  const p = await pair(t, { HA_TAKEOVER_SECONDS: '15', HA_WITNESS: `127.0.0.1:${port}` });
  const [awayA, awayB] = [p.a, p.b].map((s) => {
    const flag = path.join(tmp(), 'away');
    const hook = path.join(path.dirname(flag), 'hook.mjs');
    fs.writeFileSync(hook, `import fs from 'node:fs'; import net from 'node:net'; const { connect } = net;
      net.connect = (o, ...x) => connect(o.port === ${port} && fs.existsSync(${JSON.stringify(flag)}) ? { ...o, host: '192.0.2.1' } : o, ...x);`);
    s.env = { ...s.env, NODE_OPTIONS: `--import ${pathToFileURL(hook).href}` };
    return (away) => (away ? fs.writeFileSync(flag, '') : fs.rmSync(flag));
  });
  await Promise.all([p.a.start(), p.b.start()]);
  await p.a.setup();
  await p.synced(p.b);
  return { ...p, awayA, awayB };
}

test('the active server is cut off from everything: it stops, and only then the other one takes over by itself', async (t) => {
  const { a, b, split, synced, awayA } = await watched(t);
  const both = [];
  let watching = true;
  const watch = (async () => { while (watching) { if ((await Promise.all([a.ready(), b.ready()])).every(Boolean)) both.push(Date.now()); await sleep(100); } })();
  const start = Date.now();
  split(true);
  awayA(true);
  await until(() => b.ready(), 'b takes over', 40_000);
  t.diagnostic(`in use again after ${Math.round((Date.now() - start) / 1000)} seconds`);
  assert.equal(await a.ready(), false);
  split(false);
  awayA(false);
  await synced(a);
  watching = false;
  await watch;
  assert.deepEqual(both, [], 'never both');
  assert.deepEqual([a.state().role, a.state().epoch, await b.ready()], ['standby', 2, true]);
  await Promise.all([a.kill(), b.kill()]);
});

test('only the connection between the servers is gone: both are active for a while, and the newest one wins', async (t) => {
  const { a, b, split, synced } = await watched(t);
  split(true);
  await until(() => b.ready(), 'b takes over', 40_000);
  assert.equal(await a.ready(), true, 'this is what two servers cannot prevent');
  assert.equal((await a.api('POST', 'groups', { name: 'Made in the split' })).status, 200);
  split(false);
  await until(async () => !(await a.ready()), 'a stops', 5000);
  await synced(a);
  assert.deepEqual([await b.ready(), a.state().role, a.state().epoch], [true, 'standby', 2]);
  const [kept] = fs.readdirSync(path.join(a.dir, 'ha-old'));
  assert.ok(readBackup(path.join(a.dir, 'ha-old', kept, 'tablora.db'), null).groups.some((g) => g.name === 'Made in the split'));
  await Promise.all([a.kill(), b.kill()]);
});

test('the standby server is cut off: it does nothing', async (t) => {
  const { a, b, split, awayB } = await watched(t);
  split(true);
  awayB(true);
  await until(async () => /Neither the active server nor the witness/.test((await b.takeover('--status')).out), 'b knows that it is cut off', 40_000);
  assert.deepEqual([await a.ready(), await b.ready()], [true, false]);
  await Promise.all([a.kill(), b.kill()]);
});

/** In this process, so that a test can change things that otherwise cannot be changed. */
async function inside(t, dirs = [tmp(), tmp()], change = {}) {
  const secret = 'x'.repeat(40);
  const ports = [[await freePort(), await freePort()], [await freePort(), await freePort()]];
  const cables = [await cable(t, () => ports[0][1]), await cable(t, () => ports[1][1])];
  const make = (i, role) => new Ha({ partner: `https://127.0.0.1:${cables[1 - i].port}`, secret, role, takeover: null, witness: null, ...change[role]?.config }, { dataDir: dirs[i], backupDir: path.join(dirs[i], 'backups'), allowHttp: true, adminPassword: PASSWORD, ...change[role]?.options });
  const [a, b] = [make(0, 'active'), make(1, 'standby')];
  t.after(() => Promise.all([a.stop(), b.stop()]));
  const start = (x) => x.start(...ports[x === a ? 0 : 1], '127.0.0.1');
  return { a, b, start, dirs, ports, cables };
}
const problem = (x) => until(() => x.problem, 'a problem').then(() => x.problem.msg);

test('wrong secret, wrong key, another server in between, and a request without a signature', async (t) => {
  const keys = ['a', 'b'].map((c) => { const f = path.join(tmp(), 'key'); fs.writeFileSync(f, c.repeat(40)); return f; });
  const one = await inside(t, undefined, { standby: { config: { secret: 'y'.repeat(40) } } });
  const two = await inside(t, undefined, { active: { options: { keyFile: keys[0] } }, standby: { options: { keyFile: keys[1] } } });
  await Promise.all([one, two].flatMap((x) => [x.start(x.a), x.start(x.b)]));
  await until(() => /does not accept the secret/.test(one.b.problem?.msg), 'the wrong secret');
  await until(() => /different keys/.test(two.b.problem?.msg), 'the wrong key');
  for (const { b, dirs } of [one, two]) {
    assert.ok(!fs.existsSync(path.join(dirs[1], 'tablora.db')), 'nothing was copied');
    await assert.rejects(b.takeOver({ force: true }), /does not have the data yet/);
    b.config.takeover = 0.001;
    await sleep(1500);
    assert.equal(b.active, false, 'the other one is there, so nobody has to take over');
  }

  // Somebody in between with another certificate gets nowhere, not even by passing on everything.
  const own = new Tls(tmp());
  await own.load([]);
  const [, port] = one.ports[0];
  const passed = [];
  const middle = https.createServer(own.context, (req, res) => {
    const to = https.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers, rejectUnauthorized: false }, (r) => { passed.push(r.statusCode); res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    req.pipe(to);
  }).listen(0, '127.0.0.1');
  await once(middle, 'listening');
  t.after(() => { middle.close(); middle.closeAllConnections(); });
  const link = new Link('x'.repeat(40), () => null);
  t.after(() => link.close());
  assert.ok((await link.ask(`https://127.0.0.1:${port}`, '/ha/status')).me);
  await assert.rejects(link.ask(`https://127.0.0.1:${middle.address().port}`, '/ha/status'), /does not accept the secret/);
  assert.deepEqual(passed, [403]);

  const post = (base, url, body, headers) => new Promise((resolve, reject) => {
    const req = (base.startsWith('https') ? https : http).request(base + url, { method: 'POST', headers, rejectUnauthorized: false }, (r) => { r.resume(); resolve([r.statusCode, r.headers['x-ha']]); });
    req.on('error', reject).end(body);
  });
  for (const url of ['status', 'pull', 'copy', 'file', 'stepdown', 'takeover', 'view']) {
    for (const base of [`https://127.0.0.1:${port}`, `http://127.0.0.1:${one.ports[0][0]}`]) assert.deepEqual(await post(base, `/ha/${url}`, '{"unit":""}', { 'x-ha': 'a b' }), [403, undefined], url);
  }
  assert.ok(one.a.app, 'and it is still active');
});

test('versions: a newer standby server can take over, an older one cannot', async (t) => {
  const { a, b, start } = await inside(t);
  const me = a.me.bind(a);
  a.me = () => ({ ...me(), version: '99.0.0' });
  await Promise.all([start(a), start(b)]);
  await until(() => b.state.synced, 'a copy');
  await assert.rejects(b.takeOver(), /older version .* than the data \(99\.0\.0\)/);
  assert.ok(a.app, 'the active one goes on');
  a.me = () => ({ ...me(), version: '0.0.1' });
  await until(() => b.state.synced.version === '0.0.1' && b.replica.complete, 'a new answer');
  await b.takeOver();
  await until(() => !a.active, 'a follows');
  assert.ok(b.app);
});

test('files: large, interrupted, and a full disk', async (t) => {
  const { a, b, start, dirs, cables } = await inside(t);
  await Promise.all([start(a), start(b)]);
  await until(() => b.replica?.complete, 'a copy');
  const block = crypto.randomBytes(1 << 20);
  const file = path.join(dirs[0], 'files', 'large');
  const size = 120 * block.length;
  const fd = fs.openSync(file, 'w');
  for (let i = 0; i < 120; i++) fs.writeSync(fd, block);
  fs.closeSync(fd);
  const copy = path.join(dirs[1], 'files', 'large');
  cables[0].after = 30_000_000;
  const { createWriteStream } = fs;
  let full = 0;
  a.app.store.data.files.push({ id: 'large', name: 'large', size });
  a.app.store.flush();
  await until(() => b.replica.missing || fs.existsSync(copy), 'the file is known');
  // While it is copied, changes keep coming through.
  a.app.store.data.groups.push({ id: 'during', name: 'During' });
  a.app.store.flush();
  await until(() => cables[0].after === null, 'interrupted');
  assert.ok(!fs.existsSync(copy), 'half a file never gets its name');
  fs.createWriteStream = (f, ...args) => {
    if (full || String(f) !== `${copy}.part`) return createWriteStream(f, ...args);
    full++;
    const s = createWriteStream(f, ...args);
    s._write = (chunk, enc, done) => done(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
    return s;
  };
  t.after(() => { fs.createWriteStream = createWriteStream; });
  await until(() => full && /ENOSPC/.test(b.replica.fileError), 'the disk is full');
  await assert.rejects(b.takeOver(), /still copying/);
  assert.ok(a.app);
  await until(() => b.replica.complete, 'after all');
  const sum = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  assert.equal(sum(copy), sum(file));
  a.app.store.data.files = [];
  a.app.store.flush();
  await until(() => !fs.existsSync(copy), 'deleted there as well');

  // The database itself does not fit any more.
  b.replica.shut('');
  let failed = 0;
  fs.createWriteStream = (f, ...args) => {
    const s = createWriteStream(f, ...args);
    if (!failed && String(f) === path.join(dirs[1], 'tablora.db.part')) {
      failed++;
      s._write = (chunk, enc, done) => done(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    }
    return s;
  };
  assert.equal(await problem(b), 'Copying the data failed ({reason})');
  await until(() => !b.problem && b.replica.complete, 'after all');
  assert.ok(readBackup(path.join(dirs[1], 'tablora.db'), null).groups.some((g) => g.id === 'during'));
});

test('a standby server that is killed halfway goes on with undamaged data', { timeout: 60_000 }, async (t) => {
  const { a, b, synced } = await pair(t);
  await a.start();
  await a.setup();
  let stop = false;
  let n = 0;
  const writer = (async () => { while (!stop) await a.api('POST', 'groups', { name: `G ${n++}` }); })();
  for (let i = 0; i < 4; i++) {
    await b.start();
    if (i) await until(() => b.state().synced, 'a copy');
    await sleep(200 + i * 137);
    await b.kill();
    const file = path.join(b.dir, 'tablora.db');
    if (!fs.existsSync(file)) continue;
    const db = new DatabaseSync(file);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    db.close();
  }
  stop = true;
  await writer;
  await b.start();
  await synced(b);
  const rows = (s) => { const { audit, ...x } = s.data(); return JSON.stringify([x, audit]); };
  await until(() => rows(a) === rows(b), 'equal');
  await Promise.all([a.kill(), b.kill()]);
});

test('the status page: only an administrator, over https, in his own language', async (t) => {
  const { a, b, start, ports } = await inside(t);
  await Promise.all([start(a), start(b)]);
  await until(() => b.replica?.complete, 'a copy');
  await a.app.auth.create({ username: 'helper', password: PASSWORD, devices: 'all' });
  await until(() => b.replica.complete && readBackup(path.join(b.dataDir, 'tablora.db'), null).users.length === 2, 'the user');
  const page = (secure, method = 'GET', form, headers) => new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({ host: '127.0.0.1', port: ports[1][secure ? 1 : 0], path: form ? '/takeover' : '/', method, rejectUnauthorized: false, headers }, async (r) => {
      let text = '';
      for await (const c of r) text += c;
      resolve({ status: r.statusCode, text });
    });
    req.on('error', reject).end(form && new URLSearchParams(form).toString());
  });
  assert.match((await page(true)).text, /<form/);
  const plain = await page(false);
  assert.ok(!plain.text.includes('<form') && !plain.text.includes(String(ports[0][1])));
  assert.match((await page(true, 'GET', null, { 'accept-language': 'nl-NL,en' })).text, /Overnemen/);
  assert.match((await page(false, 'POST', { user: 'admin', password: PASSWORD })).text, /over https/);
  for (const form of [{ user: 'admin', password: 'wrong' }, { user: 'nobody', password: PASSWORD }, { user: 'helper', password: PASSWORD }, {}]) {
    assert.equal((await page(true, 'POST', form)).status, 409);
    assert.equal(b.active, false);
  }
  for (let i = 0; i < 8; i++) await page(true, 'POST', { user: 'admin', password: 'wrong' });
  assert.match((await page(true, 'POST', { user: 'admin', password: PASSWORD })).text, /Too many attempts/);
  b.login = null;
  assert.equal((await page(true, 'POST', { user: 'admin', password: PASSWORD })).status, 200);
  assert.ok(b.app);
  await until(() => !a.active, 'a follows');
});

test('two active servers, a server with its own data as standby, and one that gives up halfway', async (t) => {
  const one = await inside(t, undefined, { standby: { config: { role: 'active' } } });
  await one.start(one.a);
  await until(() => one.a.app, 'the first one');
  await one.start(one.b);
  await until(() => !one.b.app && /Both servers/.test(one.b.held), 'does not start');
  await one.b.takeOver({ force: true });
  await until(() => one.b.app && !one.a.active, 'the choice of an administrator');
  await until(() => fs.existsSync(path.join(one.dirs[0], 'ha-old')) && one.a.replica?.complete, 'its data is kept');
  assert.equal(fs.readdirSync(path.join(one.dirs[0], 'ha-old')).length, 1);

  const two = await inside(t);
  await prepare(two.dirs[1], ['Mine']);
  await Promise.all([two.start(two.a), two.start(two.b)]);
  await until(() => two.b.replica?.complete, 'a copy');
  const [kept] = fs.readdirSync(path.join(two.dirs[1], 'ha-old'));
  assert.equal(Object.values(readBackup(path.join(two.dirs[1], 'ha-old', kept, 'tablora.db'), null).devices)[0].name, 'Mine');

  // It cannot open the data after the other one stopped for it: then that one goes on.
  const { open } = two.b;
  two.b.open = async () => { throw new Error('broken'); };
  await assert.rejects(two.b.takeOver(), /broken/);
  await until(() => two.a.app, 'goes on');
  assert.deepEqual([two.a.state.epoch, two.b.active], [1, false]);
  two.b.open = open;
  await until(() => two.b.replica.complete, 'follows again');
  await two.b.takeOver();
  assert.ok(two.b.app);
});

test('settings, and a server without a partner', async (t) => {
  const secret = path.join(tmp(), 's');
  fs.writeFileSync(secret, 's'.repeat(32));
  const good = { HA_PARTNER: 'https://10.0.0.2:8443/', HA_SECRET_FILE: secret, HA_ROLE: 'standby' };
  assert.equal(readConfig({}), null);
  assert.deepEqual(readConfig({ ...good, HA_TAKEOVER_SECONDS: '30', HA_WITNESS: '[fe80::1]:80' }), { partner: 'https://10.0.0.2:8443', secret: 's'.repeat(32), role: 'standby', takeover: 30, witness: { host: 'fe80::1', port: 80 } });
  for (const bad of [{ HA_PARTNER: 'http://10.0.0.2' }, { HA_ROLE: '' }, { HA_SECRET_FILE: '' }, { HA_TAKEOVER_SECONDS: '3' }, { HA_TAKEOVER_SECONDS: 'x' }, { HA_WITNESS: '10.0.0.1' }]) assert.throws(() => readConfig({ ...good, ...bad }), /HA_/);
  const s = await createApp({ dataDir: tmp(), adminPassword: PASSWORD });
  s.server.listen(0, '127.0.0.1');
  await once(s.server, 'listening');
  t.after(() => { s.server.close(); s.server.closeAllConnections(); });
  assert.equal((await fetch(`http://127.0.0.1:${s.server.address().port}/ready`)).status, 200);

  // The texts of the page and the problems on it are in every language.
  const here = path.join(import.meta.dirname, '..');
  const text = ['ha.js', 'haPage.js', 'haLink.js'].map((f) => fs.readFileSync(path.join(here, 'src', f), 'utf8')).join('\n');
  const keys = [...text.matchAll(/(?:msg\(|\? |msg: |HttpError\(\d+, |hold\(|held = |field\(|: |REFUSED = |event\()'([A-Zt{][^'\n]* [^'\n]*|User name|Password|never|Too large)'/g)].map((m) => m[1]).filter((k) => !k.includes('/'));
  assert.ok(keys.length > 30);
  for (const l of LANGUAGES.filter((x) => x !== 'en')) {
    const words = JSON.parse(fs.readFileSync(path.join(here, 'public/i18n', `${l}.json`), 'utf8'));
    assert.deepEqual([...new Set(keys)].filter((k) => !Object.hasOwn(words, k)), [], l);
  }
});
});
