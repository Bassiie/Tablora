import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { Database } from '../src/database.js';
import { History } from '../src/history.js';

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
  const file = s.backups.path(await s.backups.create());
  const b = await add('Hall');
  for (const id of [a, b]) s.history.insert.run(id, Date.now() + 1, 10, null, null, null, null);
  const safety = await s.backups.restore(file);
  assert.deepEqual([s.history.get(a).map((r) => r[1]), s.history.get(b)], [[80], []]);
  await s.backups.restore(s.backups.path(safety));
  assert.deepEqual([s.history.get(a).map((r) => r[1]), s.history.get(b).length], [[80, 10], 1]);
  assert.deepEqual(fs.readdirSync(s.store.dir).filter((f) => f.startsWith('metrics')), ['metrics.db'], 'no copies are left');

  // Without measurements in the backup, those of tablets that still exist stay.
  s.history.insert.run('unknown', Date.now(), 1, null, null, null, null);
  s.database.restore(null, [a]);
  assert.deepEqual([s.history.get(a).length, s.history.get(b).length, s.history.get('unknown').length], [2, 0, 0]);
  s.server.emit('close');
});
