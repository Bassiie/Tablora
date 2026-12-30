import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { once } from 'node:events';
import WebSocket from 'ws';
import { createApp } from '../src/app.js';
import { chooseVariant, readRelease } from '../src/bundle.js';
import { LANGUAGES, translate } from '../src/i18n.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-bundle-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const until = async (f, what) => { for (let i = 0; i < 300; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail(`takes too long: ${what}`); };
const u16 = (...n) => Buffer.concat(n.map((x) => { const b = Buffer.alloc(2); b.writeUInt16LE(x); return b; }));
const u32 = (...n) => Buffer.concat(n.map((x) => { const b = Buffer.alloc(4); b.writeUInt32LE(x >>> 0); return b; }));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** `files` is [[name, content, { deflate, flags, size }]]; `block` goes before the central directory, like the signature of an APK. */
function zip(files, block = Buffer.alloc(0)) {
  const body = [], central = [];
  let at = 0;
  for (const [name, content, { deflate = false, flags = 0, size = content.length } = {}] of files) {
    const data = deflate ? zlib.deflateRawSync(content) : content;
    const n = Buffer.from(name);
    const head = Buffer.concat([u16(20, flags, deflate ? 8 : 0, 0, 0), u32(zlib.crc32(content), data.length, size), u16(n.length, 0)]);
    body.push(u32(0x04034b50), head, n, data);
    central.push(u32(0x02014b50), u16(20), head, u16(0, 0, 0), u32(0, at), n);
    at += 30 + n.length + data.length;
  }
  const dir = Buffer.concat(central);
  return Buffer.concat([...body, block, dir, u32(0x06054b50), u16(0, 0, files.length, files.length), u32(dir.length, at + block.length), u16(0)]);
}

/** AndroidManifest.xml in the binary form of an APK, with only the attributes of the root element. */
function manifest(attributes) {
  const strings = ['manifest', ...Object.entries(attributes).flatMap(([k, v]) => (typeof v === 'string' ? [k, v] : [k]))];
  const index = (s) => strings.indexOf(s);
  const texts = strings.map((s) => Buffer.concat([u16(s.length), Buffer.from(s, 'utf16le'), u16(0)]));
  let offset = 0;
  const offsets = texts.map((x) => (offset += x.length) - x.length);
  const data = Buffer.concat([...texts, Buffer.alloc((4 - (offset % 4)) % 4)]);
  const start = 28 + 4 * strings.length;
  const pool = Buffer.concat([u16(1, 28), u32(start + data.length, strings.length, 0, 0, start, 0), u32(...offsets), data]);
  const attrs = Object.entries(attributes).map(([k, v]) => (typeof v === 'string'
    ? Buffer.concat([u32(-1, index(k), index(v)), u16(8), Buffer.from([0, 3]), u32(index(v))]) : Buffer.concat([u32(-1, index(k), -1), u16(8), Buffer.from([0, 16]), u32(v)])));
  const open = Buffer.concat([u16(0x102, 16), u32(36 + 20 * attrs.length, 1, -1, -1, 0), u16(20, 20, attrs.length, 0, 0, 0), ...attrs]);
  const close = Buffer.concat([u16(0x103, 16), u32(24, 1, -1, -1, 0)]);
  return Buffer.concat([u16(3, 8), u32(8 + pool.length + open.length + close.length), pool, open, close]);
}

/** Signature block with only the certificate, which is all that the server looks at. */
function signature(cert) {
  const len = (b) => Buffer.concat([u32(b.length), b]);
  const signer = len(len(len(Buffer.concat([len(Buffer.alloc(0)), len(len(Buffer.from(cert)))]))));
  const u64 = (n) => u32(n, 0);
  const pair = Buffer.concat([u64(4 + signer.length), u32(0x7109871a), signer]);
  return Buffer.concat([u64(pair.length + 24), pair, u64(pair.length + 24), Buffer.from('APK Sig Block 42')]);
}

const apk = (split, { pkg = 'com.example.app', code = 5, cert = 'key', extra = {} } = {}) => zip([
  ['AndroidManifest.xml', manifest({ package: pkg, versionCode: code, ...(split ? { split } : { versionName: '5.0' }), ...extra }), { deflate: true }], ['data', crypto.randomBytes(2000)],
], cert ? signature(cert) : undefined);
const base = apk(''), arm = apk('config.arm64_v8a'), nl = apk('config.nl');

let n = 0;
async function read(content) {
  const dir = path.join(root, `r${n++}`);
  fs.mkdirSync(dir);
  const file = path.join(dir, 'upload.apk');
  fs.writeFileSync(file, content);
  try {
    return { ...(await readRelease(file, (i) => path.join(dir, `t${i}`))), file };
  } finally {
    assert.deepEqual(fs.readdirSync(dir), ['upload.apk'], 'nothing is left behind');
  }
}

test('bundle: the APKs are kept one after another, the base first', async () => {
  const single = await read(base);
  assert.deepEqual([single.package, single.versionCode, single.versionName, single.parts, single.split], ['com.example.app', 5, '5.0', undefined, undefined]);
  assert.deepEqual(fs.readFileSync(single.file), base, 'a single APK stays as it is');

  const r = await read(zip([['manifest.json', Buffer.from('{}')], ['config.arm64_v8a.apk', arm, { deflate: true }], ['com.example.app.apk', base], ['icon.png', Buffer.from('x')], ['config.nl.apk', nl]]));
  assert.deepEqual([r.package, r.versionCode, r.versionName, r.cert], ['com.example.app', 5, '5.0', single.cert]);
  assert.deepEqual(r.parts, [
    { name: '', size: base.length, sha256: sha256(base), offset: 0 }, { name: 'config.arm64_v8a', size: arm.length, sha256: sha256(arm), offset: base.length },
    { name: 'config.nl', size: nl.length, sha256: sha256(nl), offset: base.length + arm.length },
  ]);
  assert.equal(r.sha256, undefined, 'the hash of the upload stays with the release');
  assert.deepEqual(fs.readFileSync(r.file), Buffer.concat([base, arm, nl]));
  assert.equal(r.size, base.length + arm.length + nl.length);

  const alone = await read(zip([['universal.apk', base, { deflate: true }]]));
  assert.deepEqual([alone.parts, alone.size, alone.sha256], [undefined, base.length, sha256(base)]);
  assert.deepEqual(fs.readFileSync(alone.file), base, 'a bundle with one APK becomes a normal one');
});

test('bundle: refuses what cannot be installed or is not safe', async () => {
  const with_ = (...more) => zip([['base.apk', base], ...more]);
  const other = (name, options) => with_(['x.apk', apk(name, options)]);
  const damaged = with_(['x.apk', nl]);
  damaged[damaged.indexOf(nl) + nl.length - 40] ^= 1;
  for (const [content, why] of [
    [Buffer.from('no apk'), /not a valid APK/], [zip([['readme.txt', Buffer.from('x')]]), /not a valid APK/],
    [with_(['../x.apk', nl]), /not a valid APK/], [with_(['/etc/x.apk', nl]), /not a valid APK/], [with_(['C:/x.apk', nl]), /not a valid APK/],
    [with_(['x.apk', Buffer.from('no apk')]), /not a valid APK/], [damaged, /not a valid APK/],
    [with_(['x.apk', nl, { deflate: true, size: 10 }]), /not a valid APK/],
    [with_(['Android/obb/com.example.app/main.5.com.example.app.obb', Buffer.from('x')]), /OBB/],
    [with_(['x.apk', nl, { flags: 1, deflate: true }]), /encrypted/],
    [other('config.nl', { pkg: 'com.example.other' }), /same package name and version/], [other('config.nl', { code: 6 }), /same package name and version/],
    [other('config.nl', { cert: 'other' }), /different keys/], [other('config.nl', { cert: null }), /different keys/],
    [zip([['base.apk', apk('', { cert: null })], ['x.apk', apk('config.nl', { cert: null })]]), /not signed/],
    [other(''), /more than one complete/], [zip([['a.apk', arm], ['b.apk', nl]]), /no base/], [nl, /only a part/],
    [with_(['a.apk', nl], ['b.apk', nl]), /do not fit/], [other('../x'), /do not fit/],
    [with_(['x.apk', Buffer.alloc(5_000_000), { deflate: true }]), /too large/], [with_(['x.apk', nl, { deflate: true, size: 2 ** 32 - 2 }]), /too large/],
    [with_(...Array.from({ length: 501 }, (_, i) => [`${i}.apk`, Buffer.from('x')])), /too many/],
    [with_(...Array.from({ length: 5001 }, (_, i) => [`${i}.txt`, Buffer.from('x')])), /too many/],
    [zip([['AndroidManifest.xml', Buffer.alloc(17 * 1024 ** 2), { deflate: true }]]), /not a valid APK/],
  ]) await assert.rejects(read(content), (e) => e.status === 400 && why.test(e.message), String(why));
});

test('bundle: takes one set of splits from a file of bundletool', async () => {
  const field = (number, content) => (typeof content === 'number' ? Buffer.from([number << 3, content]) : Buffer.concat([Buffer.from([(number << 3) | 2, content.length & 127 | 128, content.length >> 7]), content]));
  const message = (...fields) => Buffer.concat(fields.map(([k, v]) => field(k, typeof v === 'string' ? Buffer.from(v) : v)));
  const file = (name, kind = 3) => message([2, name], [kind, message([1, 'x'])]);
  const variant = (min, ...files) => [1, message([1, message([1, message([1, message([1, message([1, min])])])])], [2, message(...files.map((f) => [2, f]))])];
  const assets = (delivery, name) => [3, message([1, message([1, 'pack'], [4, delivery])], [2, file(name, 7)])];
  const toc = message(
    variant(1, file('standalones/standalone.apk', 4)), variant(21, file('splits/base-master.apk')),
    variant(30, file('splits/base-master_2.apk'), file('splits/base-nl_2.apk')), variant(34, file('splits/base-master_3.apk')), assets(1, 'asset-slices/a.apk'), assets(2, 'asset-slices/b.apk'),
  );
  assert.deepEqual(chooseVariant(toc), ['splits/base-master_2.apk', 'splits/base-nl_2.apk', 'asset-slices/a.apk']);
  assert.equal(chooseVariant(toc, 5), null);
  const files = [['toc.pb', toc], ['splits/base-master.apk', base], ['splits/base-master_2.apk', base], ['splits/base-master_3.apk', base], ['standalones/standalone.apk', base], ['splits/base-nl_2.apk', nl], ['asset-slices/a.apk', apk('a')]];
  assert.deepEqual((await read(zip(files))).parts.map((p) => p.name), ['', 'config.nl', 'a']);
  await assert.rejects(read(zip(files.slice(0, -1))), /asset-slices\/a\.apk is missing/);
  await assert.rejects(read(zip([['toc.pb', Buffer.from([0xff, 0xff])], ...files.slice(1)])), /not a valid APK/);
});

test('bundle: only goes to tablets with an app that can install it', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(root, 'x'));
  const a = await createApp({ dataDir, adminPassword: 'secret123' });
  const sockets = [];
  t.after(async () => { sockets.forEach((ws) => ws.terminate()); a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const url = `http://127.0.0.1:${a.server.address().port}`;
  const cookie = `mdm_sid=${a.auth.session(a.auth.users[0]).sid}`;
  const api = async (method, to, body) => {
    const r = await fetch(`${url}/api/${to}`, { method, headers: { 'X-MDM': '1', cookie, ...(!Buffer.isBuffer(body) && { 'content-type': 'application/json' }) }, body: Buffer.isBuffer(body) ? body : body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const tablet = async (name, features) => {
    const code = await a.enrollments.create({ name, server: 'http://10.0.0.2:8080' }, 'test');
    const { deviceId: id, deviceToken } = a.devices.enroll({ token: code.token });
    const authorization = `Bearer ${id}:${deviceToken}`;
    const ws = new WebSocket(`${url.replace('http', 'ws')}/device/ws`, { headers: { authorization } });
    sockets.push(ws);
    const installs = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.cmd === 'install') installs.push(m.args);
      ws.send(JSON.stringify({ type: 'result', id: m.id, ok: true, data: m.cmd === 'sync' ? { problems: [] } : undefined }));
    });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'hello', info: { versionCode: 1, versionName: '1', deviceOwner: true, remote: true, files: true, packages: {}, features } }));
    await until(() => a.devices.get(id).info.versionCode, 'hello');
    return { id, installs, get: (to) => fetch(`${url}/device/${to}`, { headers: { authorization } }) };
  };
  const old = await tablet('Old', ['sync']), now = await tablet('New', ['sync', 'splitApks']);

  assert.equal((await api('PUT', 'releases', zip([['a.apk', apk('', { pkg: 'nl.tablora.agent' })], ['b.apk', apk('config.nl', { pkg: 'nl.tablora.agent' })]]))).status, 400, 'the MDM app is one APK');
  assert.deepEqual(fs.readdirSync(a.store.apkDir), []);
  await api('PATCH', 'profiles/default', { name: 'Default', config: { requiredApps: ['com.example.app'] } });
  const { status, body: r } = await api('PUT', 'releases', zip([['base.apk', base], ['config.nl.apk', nl]]));
  assert.equal(status, 200);
  assert.equal((await api('GET', 'overview')).body.releases[0].parts, 2);
  assert.equal(fs.readdirSync(dataDir).filter((f) => f.startsWith('upload-')).length, 0);

  await until(() => now.installs.length, 'automatic installation');
  assert.deepEqual(now.installs[0], { releaseId: r.id, package: 'com.example.app', parts: [{ name: '', size: base.length, sha256: sha256(base) }, { name: 'config.nl', size: nl.length, sha256: sha256(nl) }] });
  const part = async (i) => { const x = await now.get(`releases/${r.id}/parts/${i}`); return [x.status, sha256(Buffer.from(await x.arrayBuffer()))]; };
  assert.deepEqual(await part(0), [200, sha256(base)]);
  assert.deepEqual(await part(1), [200, sha256(nl)]);
  for (const i of [2, 'x', '-1', '__proto__']) assert.equal((await part(i))[0], 404, String(i));
  assert.equal((await fetch(`${url}/device/releases/${r.id}/parts/0`)).status, 401);
  assert.equal((await old.get(`releases/${r.id}/apk`)).status, 409);

  assert.deepEqual(a.devices.compliance(old.id), [{ msg: 'The MDM app is too old for {package}, which consists of several APKs', params: { package: 'com.example.app' } }]);
  const direct = await api('POST', `devices/${old.id}/install/${r.id}`);
  assert.equal(direct.status, 400);
  assert.match(direct.body.error, /too old for apps that consist of several APKs/);
  const { body: rollout } = await api('POST', 'rollouts', { releaseId: r.id, percents: [100], waitHours: 0 });
  await until(() => a.store.data.rollouts[0].tablets[old.id].state === 'failed', 'rollout');
  assert.match(a.store.data.rollouts.find((x) => x.id === rollout.id).tablets[old.id].reason, /too old for apps/);
  assert.match(a.devices.view(old.id).install.params.$reason, /too old for apps/);
  assert.deepEqual(old.installs, []);

  const source = fs.readFileSync(path.join(import.meta.dirname, '../../android/app/src/main/java/nl/tablora/agent/Splits.kt'), 'utf8');
  const [, text] = /"(This app[^"]*)"/.exec(source);
  for (const l of LANGUAGES.filter((x) => x !== 'en')) assert.notEqual(translate(l, text), text, l);
});
