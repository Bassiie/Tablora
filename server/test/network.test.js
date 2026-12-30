import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { LANGUAGES, translate } from '../src/i18n.js';
import { DEFAULTS, SCHEMA, validateCombination, validateConfig } from '../src/schema.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-network-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };

async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  t.after(async () => {
    for (const c of a.devices.conns.values()) c.ws.terminate();
    a.server.close();
    a.server.closeAllConnections();
    await once(a.server, 'close');
  });
  const base = `127.0.0.1:${a.server.address().port}`;
  const headers = { 'X-MDM': '1', 'content-type': 'application/json' };
  const login = await fetch(`http://${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ username: 'admin', password: 'secret123' }) });
  headers.cookie = login.headers.get('set-cookie').split(';')[0];
  const api = async (method, url, body) => {
    const r = await fetch(`http://${base}/api/${url}`, { method, headers, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  const code = await a.enrollments.create({ name: 'Kitchen', server: 'http://10.0.0.2:8080' }, 'test');
  const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
  const ws = new WebSocket(`ws://${base}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
  const configs = [];
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.cmd === 'config') configs.push(m.args);
    if (m.id) ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true }));
  });
  await once(ws, 'open');
  const say = (type, data) => ws.send(JSON.stringify({ type, ...data }));
  const hello = async (features) => {
    say('hello', { info: { versionCode: 1, versionName: '1', deviceOwner: true, remote: true, files: true, packages: {}, features } });
    await until(() => String(a.devices.get(id).info.features) === String(features), 'hello');
  };
  return { ...a, api, id, say, hello, configs, problems: () => a.devices.compliance(id).map((x) => x.msg) };
}

const dutch = ({ body }) => translate('nl', body.msg, body.params);
const combine = (config, wifi) => () => validateCombination({ ...DEFAULTS, ...validateConfig(config) }, wifi);

test('network: values and combinations', () => {
  const ok = [
    {}, { vpnPackage: 'com.wireguard.android', vpnLockdown: true, blockVpnConfig: true }, { proxyMode: 'host', proxyHost: '10.0.0.5', proxyExclude: ['*.example.com', 'ha.local'] },
    { proxyMode: 'pac', proxyPac: 'http://10.0.0.5/proxy.pac' }, { wifiPolicy: 'allow', wifiSsids: ['Café, first floor'] }, { dnsMode: 'host', dnsHost: 'dns.example.com' }, { dnsMode: 'automatic' },
  ];
  for (const c of ok) assert.doesNotThrow(combine(c), JSON.stringify(c));
  const wrong = [
    { vpnPackage: 'wireguard' }, { vpnLockdown: true }, { vpnPackage: 'com.vpn', hiddenApps: ['com.vpn'] }, { vpnPackage: 'com.vpn', removedApps: ['com.vpn'] },
    { proxyMode: 'host' }, { proxyMode: 'pac' }, { proxyHost: 'http://x' }, { proxyHost: 'a b' }, { proxyPort: 0 }, { proxyExclude: ['a*b'] },
    { wifiPolicy: 'allow' }, { wifiPolicy: 'deny' }, { wifiSsids: ['x'.repeat(33)] }, { wifiSsids: [''] }, { wifiSsids: ['é'.repeat(17)] }, { dnsMode: 'host' }, { dnsHost: '-x.com' },
  ];
  for (const c of wrong) assert.throws(combine(c), { status: 400 }, JSON.stringify(c));
});

test('network: the wifi networks of a profile have to fit the rules', () => {
  const open = [{ ssid: 'Guests', security: 'open' }], safe = [{ ssid: 'Office', security: 'wpa2' }];
  const only = { wifiPolicy: 'allow', wifiSsids: ['Office'] }, not = { wifiPolicy: 'deny', wifiSsids: ['Office'] };
  assert.doesNotThrow(combine(only, safe));
  assert.throws(combine(only, open), /Guests is not allowed/);
  assert.throws(combine(only, [{ ssid: 'office', security: 'wpa2' }]), /office is not allowed/);
  assert.doesNotThrow(combine(not, open));
  assert.throws(combine(not, safe), /Office is not allowed/);
  assert.doesNotThrow(combine({ wifiMinSecurity: 'personal' }, safe));
  assert.throws(combine({ wifiMinSecurity: 'personal' }, open), /Guests is less secure/);
  assert.throws(combine({ wifiMinSecurity: 'enterprise' }, safe), /Office is less secure/);
  assert.doesNotThrow(combine({ wifiSsids: ['Office'] }, open), 'the names do nothing without the rule');
});

test('network: also checked over all profiles and settings of a tablet, and for the QR code', async (t) => {
  const s = await start(t);
  const wifi = [{ ssid: 'Guests', security: 'open', password: '', hidden: false }];
  const rules = { wifiPolicy: 'allow', wifiSsids: ['Office'] };
  const same = await s.api('POST', 'profiles', { name: 'Both', config: rules, wifi });
  assert.equal(same.status, 400);
  assert.equal(dutch(same), 'Wifi-netwerk Guests mag niet volgens de instellingen bij Netwerk');
  const guests = (await s.api('POST', 'profiles', { name: 'Guests', config: {}, wifi })).body;
  const strict = (await s.api('POST', 'profiles', { name: 'Strict', config: rules })).body;
  const id = (p, name) => p.id || s.store.data.profiles.find((x) => x.name === name).id;
  const g = id(guests, 'Guests'), r = id(strict, 'Strict');

  const both = await s.api('PATCH', `devices/${s.id}`, { profileIds: [g, r] });
  assert.equal(both.status, 400);
  assert.equal(dutch(both), 'Tablet Kitchen: de profielen en instellingen passen niet bij elkaar. Wifi-netwerk Guests mag niet volgens de instellingen bij Netwerk');
  assert.equal((await s.api('PATCH', `devices/${s.id}`, { profileIds: [g] })).status, 200);
  assert.equal((await s.api('PATCH', `devices/${s.id}`, { config: { wifiMinSecurity: 'personal' } })).status, 400, 'deviation of the tablet');
  assert.equal((await s.api('PATCH', `profiles/${g}`, { name: 'Guests', config: rules })).status, 400, 'networks that were already in the profile');
  // Names of several profiles are added together.
  assert.equal((await s.api('PATCH', `profiles/${g}`, { name: 'Guests', config: { wifiPolicy: 'allow', wifiSsids: ['Guests'] } })).status, 200);
  assert.equal((await s.api('PATCH', `devices/${s.id}`, { profileIds: [g, r] })).status, 200);
  await until(() => s.configs.at(-1).wifiSsids.length === 2, 'sent to the tablet');

  const code = (ssid) => s.api('POST', 'enrollments', { name: 'New', server: 'http://10.0.0.2:8080', profileIds: [r], wifi: { ssid, password: 'secret123' } });
  assert.equal((await code('Home')).status, 400);
  assert.equal((await code('Office')).status, 200);
});

test('network: problems of the tablet and an app that is too old count for compliance', async (t) => {
  const s = await start(t);
  const old = 'The MDM app is too old for the settings under Network. Update the app.';
  const set = (config) => s.api('PATCH', `devices/${s.id}`, { config });
  await s.hello(['sync']);
  assert.deepEqual(s.problems(), []);
  await set({ wifiKeepOn: true });
  assert.deepEqual(s.problems(), [old]);
  await s.hello(['sync', 'network']);
  assert.deepEqual(s.problems(), []);

  const report = async (networkProblems) => {
    s.say('state', { state: { networkProblems, mark: Math.random() } });
    await until(() => JSON.stringify(s.devices.get(s.id).state.networkProblems) === JSON.stringify(networkProblems), 'state');
  };
  await report([{ msg: 'VPN app {app} is not installed yet', params: { app: 'com.vpn' } }]);
  assert.deepEqual(s.devices.compliance(s.id), [{ msg: 'VPN app {app} is not installed yet', params: { app: 'com.vpn' } }]);
  await report([]);
  assert.deepEqual(s.problems(), []);
  // Whatever a tablet sends, the overview keeps working.
  for (const x of [5, null, 'x', {}, [null, 5, { msg: {}, params: 'a' }]]) {
    await report(x);
    assert.equal((await s.api('GET', 'overview')).status, 200);
  }
  await set({ complyApps: false });
  assert.deepEqual(s.problems(), []);
});

test('network: the app knows every setting, and its messages are translated', () => {
  const here = path.join(import.meta.dirname, '..');
  const source = fs.readFileSync(path.join(here, '../android/app/src/main/java/nl/tablora/agent/NetworkPolicy.kt'), 'utf8');
  assert.deepEqual(SCHEMA.filter((f) => f.group === 'Network' && !source.includes(`"${f.key}"`)).map((f) => f.key), []);
  const keys = [...source.matchAll(/problem\("([^"]+)"/g)].map((m) => m[1]);
  assert.ok(keys.length >= 5);
  for (const l of LANGUAGES.filter((x) => x !== 'en')) {
    const words = JSON.parse(fs.readFileSync(path.join(here, 'public/i18n', `${l}.json`), 'utf8'));
    assert.deepEqual(keys.filter((k) => !Object.hasOwn(words, k)), [], l);
  }
});

test('protection: needs accounts, a lost tablet keeps it when it is erased, and problems count for compliance', async (t) => {
  for (const x of [['me@example.com'], ['123'], 'x']) assert.throws(() => validateConfig({ frpAccounts: x }));
  assert.throws(() => validateCombination({ ...DEFAULTS, frpMode: 'accounts' }), /Google accounts/);
  validateCombination({ ...DEFAULTS, frpMode: 'accounts', ...validateConfig({ frpAccounts: ['123456789012345678901'] }) });

  const s = await start(t);
  await s.hello(['sync', 'network', 'protection']);
  s.say('state', { state: { policyProblems: [{ msg: 'Android refused factory reset protection: {reason}', params: { reason: 'x' } }] } });
  await until(() => s.problems().length, 'state');
  assert.deepEqual(s.problems(), ['Android refused factory reset protection: {reason}']);

  const sent = [];
  s.devices.conns.get(s.id).ws.send = (m) => sent.push(JSON.parse(m));
  for (const lost of [undefined, { at: 1 }]) {
    s.devices.get(s.id).lost = lost;
    s.devices.send(s.id, 'wipe', { lost: 'x' }, 10).catch(() => {});
  }
  assert.deepEqual(sent.map((m) => m.args), [{ lost: false }, { lost: true }]);
  await new Promise((r) => setTimeout(r, 30));

  const here = path.join(import.meta.dirname, '..');
  const source = fs.readFileSync(path.join(here, '../android/app/src/main/java/nl/tablora/agent/Protection.kt'), 'utf8');
  const keys = [...source.matchAll(/attempt\("([^"]+)"/g)].map((m) => m[1]);
  assert.equal(keys.length, 3);
  for (const l of LANGUAGES.filter((x) => x !== 'en')) for (const k of keys) assert.notEqual(translate(l, k), k);
});
