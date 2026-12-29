import '../src/tls.js'; // prepares @peculiar/x509
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import * as x509 from '@peculiar/x509';
import { createApp } from '../src/app.js';
import { compliance } from '../src/compliance.js';
import { GOOGLE_ROOTS, keyHash, verify } from '../src/keyattestation.js';
import { DEFAULTS } from '../src/schema.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-attestation-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 500; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const DAY = 86400_000;
const AGENT = 'nl.tablora.agent';
const SIGNER = crypto.createHash('sha256').update('signer').digest();

// ---------- a tablet with hardware of our own ----------
const ALG = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
const newKeys = () => crypto.webcrypto.subtle.generateKey(ALG, true, ['sign', 'verify']);
const len = (n) => (n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : [0x82, n >> 8, n & 0xff]);
const der = (first, ...content) => { const b = Buffer.concat(content.map((c) => Buffer.from(c))); return Buffer.concat([Buffer.from([first, ...len(b.length)]), b]); };
const int = (n, first = 2) => { let h = n.toString(16); if (h.length % 2) h = `0${h}`; if (parseInt(h.slice(0, 2), 16) > 0x7f) h = `00${h}`; return der(first, Buffer.from(h, 'hex')); };
const tagged = (num, content) => { const b = der(0xa0, content).subarray(1); return Buffer.concat([Buffer.from(num < 31 ? [0xa0 + num] : [0xbf, ...(num > 127 ? [0x80 | (num >> 7)] : []), num & 0x7f]), b]); };
const KEY_DESCRIPTION = '1.3.6.1.4.1.11129.2.1.17', PROVISIONING = '1.3.6.1.4.1.11129.2.1.30';

function statement({ challenge, level = 1, keyLevel = level, locked = 0xff, boot = 0, origin = 0, os = 160000, patch = 202612, packages = [AGENT], signer = SIGNER, rot = true, software = [] }) {
  const app = der(0x30, der(0x31, ...packages.map((p) => der(0x30, der(4, Buffer.from(p)), int(1)))), der(0x31, der(4, signer)));
  const rootOfTrust = der(0x30, der(4, Buffer.alloc(32, 7)), der(1, [locked]), int(boot, 0x0a), der(4, Buffer.alloc(32, 9)));
  return der(0x30, int(400), int(level, 0x0a), int(400), int(keyLevel, 0x0a), der(4, challenge), der(4),
    der(0x30, tagged(701, int(Date.now())), ...software, tagged(709, der(4, app))),
    der(0x30, tagged(1, der(0x31, int(2))), tagged(702, int(origin)), ...(rot ? [tagged(704, rootOfTrust)] : []), tagged(705, int(os)), tagged(706, int(patch)), tagged(718, int(20261205))));
}

let serial = 0x1000;
const certificate = async ({ subject, issuer, keys, signer, from = -DAY, to = 10 * DAY, extensions = [] }) => ({
  keys, subject, cert: await x509.X509CertificateGenerator.create({
    serialNumber: `0${(++serial).toString(16)}`.slice(-4), subject, issuer: issuer.subject, publicKey: keys.publicKey, signingKey: (signer || issuer).keys.privateKey, signingAlgorithm: ALG,
    notBefore: new Date(Date.now() + from), notAfter: new Date(Date.now() + to), extensions: extensions.map(([oid, value]) => new x509.Extension(oid, false, value)),
  }),
});
const ours = { subject: 'CN=Test root', keys: await newKeys() };
ours.cert = (await certificate({ subject: ours.subject, issuer: ours, keys: ours.keys, to: 3650 * DAY })).cert;
const base64 = (c) => Buffer.from(c.cert.rawData).toString('base64');
const roots = new Set([keyHash(new crypto.X509Certificate(Buffer.from(ours.cert.rawData)).publicKey)]);

/** Chain from the tablet to the root, as certificates that can still sign. */
async function hardware({ factory = false, middle = {}, batch = {}, leaf = {}, under = ours, ...said }) {
  const a = await certificate({ subject: factory ? '2.5.4.5=abc123' : 'CN=Droid CA2', issuer: under, keys: await newKeys(), ...middle });
  const b = await certificate({ subject: 'CN=batch', issuer: a, keys: await newKeys(), ...batch });
  const c = await certificate({ subject: 'CN=Android Keystore Key', issuer: b, keys: await newKeys(), extensions: [[KEY_DESCRIPTION, statement(said)]], ...leaf });
  return [c, b, a, under];
}
const challenge = crypto.randomBytes(32);
const app = { package: AGENT, cert: SIGNER.toString('hex') };
const check = (chain, extra) => verify(chain.map((c) => (typeof c === 'string' ? c : base64(c))), { challenge, app, roots, ...extra });
const judged = async (said, extra) => check(await hardware({ challenge, ...said }), extra);
const says = (r) => `${r.status}: ${r.reason?.msg}`;

test('attestation: what the hardware says about Android and the bootloader', async () => {
  assert.deepEqual(await judged({}), {
    app: 'signed', status: 'verified', level: 'tee', locked: true, boot: 'verified', android: '16', patch: '2026-12', vendorPatch: '2026-12-05', bootPatch: null,
  });
  assert.equal((await judged({ level: 2 })).level, 'strongbox');
  assert.equal((await judged({ os: 80100 })).android, '8.1');
  assert.equal((await judged({ os: 0 })).android, null);
  const custom = await judged({ boot: 1 });
  assert.deepEqual([custom.status, custom.bootKey], ['custom', '07'.repeat(32)]);
  for (const said of [{ locked: 0 }, { locked: 0, boot: 1 }, { boot: 2 }, { boot: 3 }]) assert.equal((await judged(said)).status, 'modified', JSON.stringify(said));
  assert.equal(says(await judged({ rot: false })), 'unsupported: The hardware does not say whether the bootloader is locked');
  // The system fills in the other list, so what it says there about the bootloader does not count.
  const lie = der(0x30, der(4, Buffer.alloc(32)), der(1, [0xff]), int(0, 0x0a), der(4, Buffer.alloc(32)));
  assert.equal((await judged({ rot: false, software: [tagged(704, lie)] })).status, 'unsupported');
});

test('attestation: only Google can vouch for a tablet', async () => {
  const chain = await hardware({ challenge });
  assert.equal(says(check(chain, { roots: undefined })), 'unsupported: The proof does not come from hardware that Google vouches for');
  assert.equal(GOOGLE_ROOTS.size, 2);
  assert.ok(![...roots].some((r) => GOOGLE_ROOTS.has(r)));
  // The name of the root is not enough, and neither is the real root on top of other certificates.
  const fake = { subject: ours.subject, keys: await newKeys() };
  fake.cert = (await certificate({ ...fake, issuer: fake })).cert;
  const forged = await hardware({ challenge, under: fake });
  assert.equal(check(forged).status, 'unsupported');
  assert.equal(says(check([...forged.slice(0, 3), ours])), 'failed: A signature in the proof is wrong');
  assert.equal(says(check([chain[0], chain[2], chain[3]])), 'failed: A signature in the proof is wrong');
  assert.equal(check(chain.slice(0, 3)).status, 'unsupported', 'without the root');
  for (const said of [{ level: 0 }, { level: 1, keyLevel: 0 }]) assert.equal(says(await judged(said)), 'unsupported: The proof comes from software, not from the hardware');
  assert.equal((await judged({ level: 2, keyLevel: 1 })).status, 'failed');
  assert.equal((await judged({ origin: 2 })).status, 'failed', 'imported key');
});

test('attestation: every changed byte of a signed certificate is noticed', async () => {
  const chain = (await hardware({ challenge })).map((c) => Buffer.from(c.cert.rawData));
  for (const n of [0, 1, 2]) {
    for (let at = 0; at < chain[n].length; at += 7) {
      const changed = Buffer.from(chain[n]);
      changed[at] ^= 1;
      const r = check(chain.map((c, i) => (i === n ? changed : c).toString('base64')));
      assert.notEqual(r.status, 'verified', `certificate ${n}, byte ${at}`);
    }
  }
});

test('attestation: an old answer or a longer chain is refused', async () => {
  const chain = await hardware({ challenge });
  assert.equal(says(check(chain, { challenge: crypto.randomBytes(32) })), 'failed: The proof does not belong to this check');
  // Somebody with a real key in an unlocked tablet signs a nicer statement with it.
  const real = await hardware({ challenge: crypto.randomBytes(32), locked: 0, boot: 2 });
  const extra = await certificate({ subject: 'CN=Android Keystore Key', issuer: real[0], keys: await newKeys(), extensions: [[KEY_DESCRIPTION, statement({ challenge })]] });
  assert.equal(says(check([extra, ...real])), 'failed: Certificates were added to the proof');
  const plain = await certificate({ subject: 'CN=x', issuer: chain[0], keys: await newKeys() });
  assert.equal(says(check([plain, ...chain])), 'failed: Certificates were added to the proof');
  assert.equal(says(await judged({ leaf: { extensions: [] } })), 'failed: The proof says nothing about the tablet');
  // The certificate that Google gave to the tablet comes right before the statement.
  assert.equal((await judged({ batch: { extensions: [[PROVISIONING, Buffer.from([0xa0])]] } })).status, 'verified');
  assert.equal((await judged({ middle: { extensions: [[PROVISIONING, Buffer.from([0xa0])]] } })).status, 'failed');
});

test('attestation: expired and revoked keys', async () => {
  const old = { from: -20 * DAY, to: -DAY };
  assert.equal(says(await judged({ batch: old })), 'failed: The certificate in the proof has expired');
  assert.equal(says(await judged({ middle: old })), 'failed: The certificate in the proof has expired');
  assert.equal((await judged({ batch: old, factory: true })).status, 'verified', 'keys from the factory stay valid');
  assert.equal((await judged({ batch: { from: DAY }, factory: true })).status, 'failed', 'not valid yet');
  assert.equal((await judged({ leaf: { extensions: [[KEY_DESCRIPTION, statement({ challenge })]], from: -20 * DAY, to: -DAY } })).status, 'verified', 'these dates come from the tablet');
  const chain = await hardware({ challenge });
  for (const n of [1, 2]) {
    const revoked = new Set([BigInt(`0x${chain[n].cert.serialNumber}`).toString(16)]);
    assert.equal(says(check(chain, { revoked })), 'failed: Google has revoked the key of this tablet, for example because it leaked');
  }
  assert.equal(check(chain, { revoked: new Set(['abc']) }).status, 'verified');
});

test('attestation: the app that asked for the proof', async () => {
  assert.equal(says(await judged({ packages: ['com.example.other'] })), 'failed: The proof was made by a different app');
  assert.equal(says(await judged({ signer: Buffer.alloc(32) })), 'failed: The MDM app on the tablet is signed with a different key than the APK on this server');
  assert.equal((await judged({ signer: Buffer.alloc(32) }, { app: { package: AGENT } })).app, 'package');
  assert.equal((await judged({ packages: ['UnknownPackage'], os: 150000 })).app, 'unnamed');
  assert.equal((await judged({ packages: ['UnknownPackage'] })).status, 'failed', 'fixed in Android 16');
});

test('attestation: garbage never crashes the server', async () => {
  const chain = (await hardware({ challenge })).map(base64);
  const garbage = [undefined, null, {}, 'x', [], [1], [null], [''], ['AAAA'], ['x'.repeat(20_000)], Array(11).fill(chain[0]), [chain[3]], [...chain].reverse(), [Buffer.from(chain[0], 'base64').subarray(0, 100).toString('base64'), ...chain.slice(1)]];
  for (const g of garbage) assert.match(verify(g, { challenge, app, roots }).status, /^(failed|unsupported)$/, JSON.stringify(g)?.slice(0, 60));
  // Signed correctly, but with a strange statement.
  const good = statement({ challenge });
  const strange = [Buffer.alloc(0), Buffer.from([0x30]), Buffer.from([0x30, 0x80]), Buffer.from([0x30, 0x84, 0xff, 0xff, 0xff, 0xff]), Buffer.concat([good, Buffer.from([0])]), good.subarray(0, -1),
    der(0x30), der(0x30, ...Array(8).fill(int(1))), Buffer.alloc(3000, 0x30), Buffer.from([0xbf, 0xff, 0xff, 0xff, 0xff, 0x7f, 0]), statement({ challenge, locked: 1 }), statement({ challenge, boot: 9 }),
    statement({ challenge, software: [tagged(709, der(4))] })];
  for (const s of strange) assert.equal(says(await judged({ leaf: { extensions: [[KEY_DESCRIPTION, s]] } })), 'failed: The proof cannot be read', s.toString('hex').slice(0, 40));
  for (let i = 0; i < 300; i++) {
    const s = Buffer.from(good);
    s[crypto.randomInt(s.length)] = crypto.randomInt(256);
    assert.ok((await judged({ leaf: { extensions: [[KEY_DESCRIPTION, s]] } })).status);
  }
});

// ---------- the server ----------
async function start(t, dataDir = fs.mkdtempSync(path.join(root, 'x'))) {
  const a = await createApp({ dataDir, adminPassword: 'secret123' });
  a.attestation.roots = roots;
  const sockets = [];
  t.after(async () => { sockets.forEach((ws) => ws.terminate()); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const base = `http://127.0.0.1:${a.server.address().port}`;
  const as = (username) => async (method, url, body) => {
    const cookie = `mdm_sid=${a.auth.session(a.auth.users.find((u) => u.username === username)).sid}`;
    const r = await fetch(`${base}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const tablet = async (features = ['attestation'], answer = async (c) => ({ chain: (await hardware({ challenge: c })).map(base64) })) => {
    const code = await a.enrollments.create({ name: 'Hall', server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
    const v = { id, answer, asked: [] };
    v.ws = new WebSocket(`${base.replace('http', 'ws')}/device/ws`, { headers: { authorization: `Bearer ${id}:${deviceToken}` } });
    sockets.push(v.ws);
    v.ws.on('message', async (raw) => {
      const m = JSON.parse(raw);
      if (!m.id) return;
      let reply = { ok: true };
      if (m.cmd === 'attest') {
        v.asked.push(m.args.challenge);
        try { reply.data = await v.answer(Buffer.from(m.args.challenge, 'base64')); } catch (e) { reply = { ok: false, error: e.message }; }
      }
      v.ws.send(JSON.stringify({ type: 'result', id: m.id, ...reply }));
    });
    await once(v.ws, 'open');
    v.hello = (info) => v.ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 5, versionName: '1', android: '16 (API 36)', patch: '2026-12-05', features, ...info } }));
    v.result = () => a.devices.view(id).attestation;
    v.idle = (n) => until(() => v.asked.length === n && !a.attestation.busy.has(id), `check ${n}`);
    v.hello();
    return v;
  };
  return { ...a, as, tablet, dataDir };
}

test('attestation: by itself after connecting, after an update and every week', async (t) => {
  const s = await start(t);
  const v = await s.tablet();
  await v.idle(1);
  assert.equal(v.result().status, 'verified');
  assert.deepEqual(v.result().differs, {});
  v.hello();
  s.attestation.tick();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(v.asked.length, 1, 'not again');
  // The app now claims an Android that the hardware does not know.
  v.hello({ android: '17 (API 37)', patch: '2027-01-05' });
  await v.idle(2);
  assert.deepEqual(v.result().differs, { android: '17 (API 37)', patch: '2027-01-05' });
  s.devices.get(v.id).attestation.at -= 7 * DAY;
  s.attestation.tick();
  await v.idle(3);
  assert.equal(new Set(v.asked).size, 3, 'a new challenge every time');
  assert.ok(v.asked.every((c) => Buffer.from(c, 'base64').length === 32));
  assert.ok(!JSON.stringify(v.result()).includes('0707'), 'no key or other identifier is kept');
});

test('attestation: a used proof, and a proof from another tablet, are refused', async (t) => {
  const s = await start(t);
  const v = await s.tablet();
  await v.idle(1);
  const old = await hardware({ challenge: Buffer.from(v.asked[0], 'base64') });
  v.answer = async () => ({ chain: old.map(base64) });
  await s.attestation.check(v.id);
  assert.equal(says(v.result()), 'failed: The proof does not belong to this check');
  // Not again right away, but later it is.
  s.attestation.tick();
  await v.idle(2);
  s.attestation.tries.get(v.id).at -= 2 * 3600_000;
  v.answer = async () => ({ chain: 'nonsense' });
  s.attestation.tick();
  await v.idle(3);
  assert.equal(says(v.result()), 'failed: The proof cannot be read');
});

test('attestation: a tablet that gives no answer keeps its last result for a while', async (t) => {
  const s = await start(t);
  const v = await s.tablet();
  s.devices.setConfig(v.id, { complyAuthentic: true, complyPermissions: false });
  await v.idle(1);
  assert.deepEqual(s.devices.compliance(v.id), []);
  v.answer = async () => { throw new Error('No certificate'); };
  await s.attestation.check(v.id);
  assert.deepEqual([v.result().status, v.result().error.msg], ['verified', 'No certificate']);
  assert.deepEqual(s.devices.compliance(v.id), []);
  s.devices.get(v.id).attestation.at -= 31 * DAY;
  assert.deepEqual(s.devices.compliance(v.id).map((c) => c.msg), ['The proof that the tablet is unmodified is older than {days} days']);
  v.answer = async () => ({ unsupported: 'No hardware' });
  await s.attestation.check(v.id);
  assert.equal(says(v.result()), 'unsupported: No hardware');
  assert.deepEqual(s.devices.compliance(v.id), [{ msg: 'Not proven that the tablet is unmodified: {$reason}', params: { $reason: 'No hardware' } }]);
});

test('attestation: compliance only looks at it when asked', () => {
  const d = (attestation, features = ['attestation']) => ({ info: { versionCode: 1, features }, state: {}, attestation });
  const c = { ...DEFAULTS, complyAgent: false, complyApps: false, complyPermissions: false, complySeenDays: 0 };
  const count = (x, complyAuthentic) => compliance(x, { ...c, complyAuthentic }, null, true).length;
  assert.equal(DEFAULTS.complyAuthentic, false);
  for (const x of [d(), d({ status: 'modified', at: Date.now() }), d(undefined, [])]) assert.deepEqual([count(x, false), count(x, true)], [0, 1]);
  for (const status of ['custom', 'modified', 'unsupported', 'failed']) assert.equal(count(d({ status, at: Date.now() }), true), 1, status);
  assert.equal(count(d({ status: 'verified', at: Date.now() }), true), 0);
});

test('attestation: old apps, permissions and one check at a time', async (t) => {
  const s = await start(t);
  const old = await s.tablet(['sync']);
  const admin = s.as('admin');
  await until(() => s.devices.get(old.id).info.versionCode, 'connected');
  assert.equal((await admin('POST', `devices/${old.id}/attestation`)).body.msg, 'Update the MDM app on this tablet first');
  const v = await s.tablet();
  await v.idle(1);
  for (const [username, permissions] of [['helper', ['control']], ['manager', ['config']]]) await s.auth.create({ username, password: 'secret123', permissions, devices: 'all' });
  assert.equal((await s.as('helper')('POST', `devices/${v.id}/attestation`)).status, 403);
  assert.equal((await s.as('helper')('GET', 'overview')).body.devices.find((d) => d.id === v.id).attestation.status, 'verified');
  let go;
  const wait = new Promise((r) => { go = r; });
  const { answer } = v;
  v.answer = async (c) => { await wait; return answer(c); };
  const first = s.as('manager')('POST', `devices/${v.id}/attestation`);
  await until(() => v.asked.length === 2, 'asked');
  assert.equal((await admin('POST', `devices/${v.id}/attestation`)).status, 409);
  go();
  assert.equal((await first).status, 200);
  assert.equal(old.asked.length, 0);
  v.ws.close();
  await until(() => !s.devices.conns.has(v.id), 'closed');
  assert.equal((await admin('POST', `devices/${v.id}/attestation`)).status, 409);
  const report = (await admin('GET', 'reports/compliance')).body;
  const column = report.columns.findIndex((c) => c.msg === 'Authenticity');
  assert.deepEqual([...new Set(report.rows.map((r) => r[column].msg))].sort(), ['Not checked', 'Proven unmodified']);
});

test('attestation: the list of revoked keys is only fetched when that is on', async (t) => {
  let asked = 0, body = '{}';
  const google = http.createServer((req, res) => { asked++; res.end(body); }).listen(0, '127.0.0.1');
  await once(google, 'listening');
  t.after(() => { google.close(); google.closeAllConnections(); });
  const dataDir = fs.mkdtempSync(path.join(root, 'x'));
  const s = await start(t, dataDir);
  const at = s.attestation;
  at.url = `http://127.0.0.1:${google.address().port}/`;
  let chain;
  const v = await s.tablet(undefined, async (c) => { chain = await hardware({ challenge: c }); return { chain: chain.map(base64) }; });
  await v.idle(1);
  at.tick();
  assert.equal(asked, 0);
  assert.equal(v.result().listAt, undefined);

  // An answer that is not the list changes nothing, and is not asked for again right away.
  const admin = s.as('admin');
  assert.equal((await admin('PATCH', 'settings', { attestation: { revocation: true } })).status, 200);
  await until(() => at.error, 'error');
  at.tick();
  assert.deepEqual([asked, at.list], [1, null]);
  at.asked = 0;
  body = JSON.stringify({ entries: { abc: { status: 'REVOKED' } } });
  await at.refresh();
  assert.deepEqual([asked, at.status.count, at.status.error], [2, 1, '']);
  at.asked = 0;
  await at.refresh();
  assert.equal(asked, 2, 'once a day');
  at.tick();
  await v.idle(2);
  assert.deepEqual([v.result().status, v.result().listAt], ['verified', at.list.at], 'checked again with the list');

  // The next day the key of the tablet is on it.
  const batch = chain[1];
  v.answer = async (c) => ({ chain: [await certificate({ subject: 'CN=Android Keystore Key', issuer: batch, keys: await newKeys(), extensions: [[KEY_DESCRIPTION, statement({ challenge: c })]] }), ...chain.slice(1)].map(base64) });
  body = JSON.stringify({ entries: { [BigInt(`0x${batch.cert.serialNumber}`).toString(16)]: { status: 'SUSPENDED' } } });
  await at.refresh(Date.now() + DAY + 1000);
  await at.check(v.id);
  assert.match(says(v.result()), /revoked/);
  assert.equal((await admin('GET', 'settings')).body.attestationStatus.count, 1);
  const again = await start(t, dataDir);
  assert.equal(again.attestation.status.count, 1, 'kept after a restart');
});

test('the key with which a tablet logs in is proven by the hardware', async (t) => {
  const s = await start(t);
  const { keys } = s.devices;
  /** Registers a new key as the app does; `said` and `other` change what the hardware says. */
  const register = async (said = {}, other) => {
    const code = await s.enrollments.create({ name: 'Hall', server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id } = s.devices.enroll({ token: code.token });
    const { nonce } = keys.challenge(id);
    const text = `tablora-key\n${id}\n${nonce}`;
    const chain = await hardware({ challenge: crypto.createHash('sha256').update(text).digest(), ...said });
    const pair = other || chain[0].keys;
    const der = Buffer.from(await crypto.webcrypto.subtle.exportKey('pkcs8', pair.privateKey));
    const signature = crypto.sign('sha256', Buffer.from(text), crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })).toString('base64');
    keys.register(id, { key: Buffer.from(await crypto.webcrypto.subtle.exportKey('spki', pair.publicKey)).toString('base64'), nonce, signature, chain: said.chain === null ? undefined : chain.map(base64) });
    const v = s.devices.view(id);
    assert.equal(v.ownKey, true, 'the tablet can log in anyway');
    return v.keyProof;
  };
  const good = await register();
  assert.deepEqual([good.status, good.level], ['verified', 'tee']);
  assert.equal((await register({ level: 2 })).level, 'strongbox');
  const bad = async (...args) => { const p = await register(...args); assert.equal(p.level, undefined); return says(p); };
  assert.equal(await bad({ challenge }), 'failed: The proof does not belong to this check');
  assert.equal(await bad({}, await newKeys()), 'failed: The proof is about a different key');
  assert.equal(await bad({ level: 0 }), 'unsupported: The proof comes from software, not from the hardware');
  assert.equal(await register({ chain: null }), undefined);
});
