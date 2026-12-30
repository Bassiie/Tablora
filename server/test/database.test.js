import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../src/app.js';
import { Database, readBackup } from '../src/database.js';
import { History } from '../src/history.js';
import { Store } from '../src/store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-database-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const tmp = () => fs.mkdtempSync(path.join(root, 'x'));
const DAY = 24 * 3600_000;

function setup(dir, tablets) {
  const database = new Database(dir);
  const devices = Object.assign(new EventEmitter(), { conns: new Map(Object.keys(tablets).map((id) => [id, {}])), store: { data: { devices: tablets } } });
  return { database, devices, history: new History(database, devices, dir) };
}

test('measurements: strange values, a gap without a connection, cleaning up and removing', () => {
  const now = Date.now();
  const { database, devices, history } = setup(tmp(), {
    a: { state: { battery: 80, batteryTemp: { x: 1 }, wifiRssi: -127, storageFree: 1, storageTotal: 4, ramFree: 'x', ramTotal: 2 } },
    b: { state: { battery: 50 } },
  });
  history.tick(now - 91 * DAY);
  history.tick(now - 8 * DAY);
  devices.conns.delete('b');
  history.tick(now);
  history.tick(now + 60_000);
  assert.deepEqual(history.get('a'), [[now, 80, null, null, 25, null]], 'once per quarter, and only the past week');
  assert.deepEqual(history.get('b'), [[now, null, null, null, null, null]]);
  assert.equal(history.get('a', 0).length, 2, 'older than 90 days is gone');
  devices.emit('removed', 'a');
  assert.deepEqual([history.get('a', 0).length, history.get('b', 0).length], [0, 2]);
  database.close();
});

test('measurements: taken over once from the old JSON file', () => {
  const dir = tmp();
  const at = Date.now() - 1000;
  const old = path.join(dir, 'history.json');
  fs.writeFileSync(old, JSON.stringify({ a: [[at, 80, 21.5, -50, 25, null], null, ['x']], gone: [[at, 1]], broken: 5 }));
  const { database, history } = setup(dir, { a: { state: {} }, broken: { state: {} } });
  assert.deepEqual(history.get('a'), [[at, 80, 21.5, -50, 25, null]]);
  assert.equal(database.prepare('SELECT count(*) AS n FROM measurements').get().n, 1);
  assert.equal(fs.existsSync(old), false);
  database.close();
  fs.writeFileSync(old, 'half a fi');
  const again = setup(dir, { a: { state: {} } });
  assert.equal(again.history.get('a').length, 1);
  again.database.close();
});

test('measurements: a damaged database does not stop the server', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'metrics.db'), 'this is not a database, but it is long enough to look at'.repeat(50));
  const { database, history } = setup(dir, { a: { state: { battery: 5 } } });
  history.tick();
  assert.equal(history.get('a').length, 1);
  assert.ok(fs.existsSync(path.join(dir, 'metrics.db.damaged')));
  database.close();
});

test('measurements: part of a backup', async () => {
  const s = await createApp({ dataDir: tmp(), adminPassword: 'secret123' });
  const add = async (name) => s.devices.enroll({ token: (await s.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test')).token }).deviceId;
  const a = await add('Kitchen');
  s.history.insert.run(a, Date.now(), 80, null, null, null, null);
  s.settings.save({ backup: { plain: true } });
  const file = s.backups.path(await s.backups.create());
  const b = await add('Hall');
  for (const id of [a, b]) s.history.insert.run(id, Date.now() + 1, 10, null, null, null, null);
  const safety = await s.backups.restore(file);
  assert.deepEqual([s.history.get(a).map((r) => r[1]), s.history.get(b)], [[80], []]);
  await s.backups.restore(s.backups.path(safety));
  assert.deepEqual([s.history.get(a).map((r) => r[1]), s.history.get(b).length], [[80, 10], 1]);
  assert.deepEqual(fs.readdirSync(s.store.dir).filter((f) => f.endsWith('.db')), ['tablora.db'], 'no copies are left');

  // Without measurements in the backup, those of tablets that still exist stay.
  s.history.insert.run('unknown', Date.now(), 1, null, null, null, null);
  s.database.restore(null, [a]);
  assert.deepEqual([s.history.get(a).length, s.history.get(b).length, s.history.get('unknown').length], [2, 0, 0]);
  s.server.emit('close');
});

const user = { id: 'u', username: 'admin', password: 'x:y', admin: true, devices: 'all', permissions: [] };

test('store: the files of 0.9 are taken over once, the log and the measurements included', () => {
  const dir = tmp();
  const file = path.join(dir, 'db.json');
  const audit = [{ at: 1, user: 'admin', action: 'Logged in', target: '::1' }, { at: 2, user: 'admin', action: 'Command: {command}', target: 'Hall', params: { command: 'reload' } }];
  fs.writeFileSync(file, JSON.stringify({ version: 6, users: [user], system: { language: 'nl' }, audit, devices: { b: { id: 'b', name: 'B', profileIds: ['default'], overrides: {} }, a: { id: 'a', name: 'A', profileIds: ['default'], overrides: {} } } }));
  const old = new DatabaseSync(path.join(dir, 'metrics.db'));
  old.exec('CREATE TABLE measurements (device TEXT NOT NULL, at INTEGER NOT NULL, battery REAL, temp REAL, wifi REAL, storage REAL, memory REAL, PRIMARY KEY (device, at)) WITHOUT ROWID');
  old.exec("INSERT INTO measurements VALUES ('a', 5, 80, NULL, NULL, NULL, NULL)");
  old.close();

  let s = new Store(dir);
  assert.deepEqual(fs.readdirSync(dir).filter((f) => /db/.test(f)).sort(), ['db.json.old', 'tablora.db']);
  assert.equal(s.database.prepare('SELECT battery FROM measurements').get().battery, 80);
  assert.deepEqual(s.log().map(({ id, ...x }) => x), [audit[1], audit[0]]);
  s.data.devices.a.name = 'Kitchen';
  delete s.data.devices.b;
  s.data.groups.push({ id: 'g2', name: 'Two' }, { id: 'g1', name: 'One' });
  s.data.temporary = 1;
  s.audit('admin', 'Changed settings', 'Kitchen');
  s.close();

  s = new Store(dir);
  assert.deepEqual([Object.values(s.data.devices).map((d) => d.name), s.data.groups.map((g) => g.id), s.data.system.language, s.data.users[0].username, s.data.temporary], [['Kitchen'], ['g2', 'g1'], 'nl', 'admin', 1]);
  assert.deepEqual(s.log({ limit: 1 }).map((x) => x.action), ['Changed settings']);
  assert.equal(s.log({ before: s.log()[0].id }).length, 2);
  delete s.data.temporary;
  s.trim(2);
  s.close();
  s = new Store(dir);
  assert.deepEqual([s.data.temporary, s.log().length], [undefined, 2]);
  s.close();
});

test('store: only writes what changed, and all of it or nothing', () => {
  const s = new Store(tmp());
  s.data.groups = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }];
  s.flush();
  const changes = () => s.database.prepare('SELECT total_changes() AS n').get().n;
  const before = changes();
  s.flush();
  s.data.groups[1].name = 'C';
  s.flush();
  assert.equal(changes() - before, 1);
  s.data.groups[0].name = 'lost?';
  s.audit('x', 'y');
  s.lines[0].at = null; // refused by the database
  assert.throws(() => s.flush());
  assert.equal(s.database.load().groups[0].name, 'A');
  s.lines[0].at = 1;
  s.flush();
  assert.deepEqual([s.database.load().groups[0].name, s.log().length], ['lost?', 1]);
  s.close();
});

test('store: a power failure in the middle of writing undoes only the half that was not finished', () => {
  const dir = tmp();
  const file = path.join(dir, 'tablora.db');
  const store = new Store(dir);
  store.audit('admin', 'Before');
  store.close();
  // Another process that stops halfway through a transaction, of which a part is already in the file.
  const stop = () => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.env.FILE);
    db.exec('PRAGMA cache_size = 5; BEGIN IMMEDIATE');
    const add = db.prepare("INSERT INTO audit (at, user, action, target) VALUES (1, 'x', 'Half', ?)");
    for (let i = 0; i < 2000; i++) add.run('y'.repeat(500));
    process.kill(process.pid, 'SIGKILL');`], { env: { ...process.env, FILE: file } });
  stop();
  assert.ok(fs.existsSync(`${file}-journal`), 'something was interrupted');
  const again = new Store(dir);
  assert.deepEqual(again.log().map((x) => x.action), ['Before']);
  again.close();
  stop();
  assert.deepEqual(readBackup(file).audit.map((x) => x.action), ['Before'], 'also for reset.js');
});

test('store: a damaged database stops the server instead of starting an empty one', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'tablora.db'), 'this is not a database, but it is long enough to look at'.repeat(50));
  assert.throws(() => new Store(dir), /is damaged/);
});

test('backup: one of 0.9, with a JSON file and a separate database, can still be restored', async () => {
  const s = await createApp({ dataDir: tmp(), adminPassword: 'secret123' });
  const old = path.join(tmp(), 'metrics.db');
  const db = new DatabaseSync(old);
  db.exec('CREATE TABLE measurements (device TEXT, at INTEGER, battery REAL)');
  db.exec("INSERT INTO measurements VALUES ('a', 5, 80), ('gone', 5, 1)");
  db.close();
  const json = Buffer.from(JSON.stringify({ version: 6, users: [user], releases: [], profiles: [{ id: 'default', name: 'Default', config: {} }], audit: [{ at: 1, user: 'x', action: 'Logged in', target: '' }], devices: { a: { id: 'a', name: 'A', profileIds: ['default'], overrides: {}, info: {}, state: {} } } }));
  const record = (name, data) => [Buffer.from(`${JSON.stringify({ name, size: data.length })}\n`), data];
  const body = Buffer.concat([...record('db.json', json), ...record('metrics.db', fs.readFileSync(old)), Buffer.from('{"end":true}\n')]);
  const file = path.join(s.backups.dir, 'tablora-old.backup');
  fs.writeFileSync(file, Buffer.concat([Buffer.from('TABLORA-BACKUP 1 {}\n'), zlib.gzipSync(body)]));
  const safety = await s.backups.restore(file);
  assert.deepEqual([Object.keys(s.store.data.devices), s.store.log().map((x) => x.action), s.history.get('a', 0).length], [['a'], ['Logged in'], 1]);
  await s.backups.restore(s.backups.path(safety));
  assert.deepEqual([Object.keys(s.store.data.devices), s.store.data.users[0].username, s.history.get('a', 0).length], [[], 'admin', 0]);
  s.server.emit('close');
});
