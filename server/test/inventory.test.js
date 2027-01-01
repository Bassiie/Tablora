import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../src/app.js';
import { cleanRules, fits } from '../src/groupRules.js';
import { cleanInventory } from '../src/inventory.js';
import { cleanInfo } from '../src/tabletData.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-inventory-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  t.after(async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  const as = (user) => async (method, url, body) => {
    const r = await fetch(`http://127.0.0.1:${a.server.address().port}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie: `mdm_sid=${a.auth.session(user).sid}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const tablet = async (name, info = {}) => {
    const { token } = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId } = a.devices.enroll({ token });
    a.devices.get(deviceId).info = cleanInfo(info);
    return deviceId;
  };
  return { ...a, as, api: as(a.auth.users[0]), tablet };
}

test('inventory: only known fields, real dates, and an empty text removes a field', () => {
  assert.deepEqual(cleanInventory({ place: 'Hall', note: 'x' }, { owner: ' Ann ', note: ' ', warranty: '2028-02-29' }), { place: 'Hall', owner: 'Ann', warranty: '2028-02-29' });
  for (const bad of [null, [], 'x', { other: 'x' }, { constructor: 'x' }, { place: 5 }, { place: 'x'.repeat(101) }, { warranty: '2027-02-29' }, { warranty: '31-12-2027' }]) assert.throws(() => cleanInventory({}, bad), undefined, JSON.stringify(bad));
});

test('inventory: rules about the serial number and what was written down', () => {
  const now = Date.parse('2027-01-01');
  const d = { name: 'A', info: { serial: 'R52X' }, inventory: { place: 'Hall 2', owner: 'Ann', warranty: '2027-01-31' } };
  const rule = (field, op, value) => fits(cleanRules({ match: 'all', list: [{ field, op, value }] }), d, now);
  assert.deepEqual([rule('serial', 'starts', 'r52'), rule('place', 'contains', 'hall'), rule('owner', 'is', 'bob'), rule('note', 'contains', 'x')], [true, true, false, false]);
  assert.deepEqual([rule('warranty', 'within', 30), rule('warranty', 'within', 29), rule('warranty', 'later', 29)], [true, false, true]);
  assert.equal(fits(cleanRules({ match: 'all', list: [{ field: 'warranty', op: 'within', value: 30 }] }), { name: 'x', info: {} }, now), false, 'unknown is not ended');
  d.inventory.warranty = '2020-01-01';
  assert.equal(rule('warranty', 'within', 1), true, 'already ended');
});

test('inventory: saved per field, in a report, and it fills groups', async (t) => {
  const s = await start(t);
  const id = await s.tablet('Kitchen', { manufacturer: 'Acme', model: 'T1', serial: 'S1', wifiMac: '02:00:00:00:00:01', imei: '350000000000001' });
  const group = (await s.api('POST', 'groups', { name: 'Upstairs', rules: { match: 'all', list: [{ field: 'place', op: 'is', value: 'upstairs' }] } })).body.id;
  assert.equal((await s.api('PATCH', `devices/${id}`, { inventory: { place: 'Upstairs', owner: 'Ann' } })).status, 200);
  assert.deepEqual(s.devices.get(id).groups, [group]);
  const r = await s.api('PATCH', `devices/${id}`, { inventory: { warranty: '2030-01-01' } });
  assert.deepEqual([r.body.name, r.body.inventory], ['Kitchen', { place: 'Upstairs', owner: 'Ann', warranty: '2030-01-01' }], 'the rest stays');
  assert.equal((await s.api('PATCH', `devices/${id}`, { name: 'New', inventory: { warranty: 'soon' } })).status, 400);
  assert.equal(s.devices.get(id).name, 'Kitchen', 'all or nothing');
  const report = (await s.api('GET', 'reports/inventory')).body.rows;
  assert.deepEqual(report[0].slice(0, 11), ['Kitchen', 'Upstairs', 'Acme', 'T1', 'S1', '02:00:00:00:00:01', '350000000000001', 'Upstairs', 'Ann', '2030-01-01', '']);

  // Somebody who does not manage groups cannot get a tablet into one this way.
  const make = (username, permissions) => s.auth.create({ username, password: 'secret123', permissions, devices: 'all' }).then(() => s.as(s.auth.users.find((u) => u.username === username)));
  const helper = await make('helper', ['config']);
  assert.equal((await helper('PATCH', `devices/${id}`, { inventory: { place: 'Cellar' } })).status, 403);
  assert.equal((await helper('PATCH', `devices/${id}`, { inventory: { note: 'Cracked' } })).status, 200);
  assert.equal((await (await make('viewer', []))('PATCH', `devices/${id}`, { inventory: { note: '' } })).status, 403);
  assert.deepEqual(s.devices.get(id).inventory, { place: 'Upstairs', owner: 'Ann', warranty: '2030-01-01', note: 'Cracked' });
});
