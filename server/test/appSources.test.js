import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { createApp } from '../src/app.js';
import { asset, matches, newest, pick } from '../src/appSources.js';
import { Outbound } from '../src/outbound.js';
import { apk, sha256 } from './apk.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tablora-sources-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
const REPO = 'https://repo.example/fdroid/repo';
const PKG = 'com.example.app';

async function start(t) {
  const a = await createApp({ dataDir: fs.mkdtempSync(path.join(root, 'x')), adminPassword: 'secret123' });
  t.after(async () => { a.server.close(); a.server.closeAllConnections(); await once(a.server, 'close'); });
  a.server.listen(0, '127.0.0.1');
  await once(a.server, 'listening');
  const as = (username) => {
    const cookie = `mdm_sid=${a.auth.session(a.auth.users.find((u) => u.username === username)).sid}`;
    return async (method, url, body) => {
      const r = await fetch(`http://127.0.0.1:${a.server.address().port}/api/${url}`, { method, headers: { 'X-MDM': '1', cookie, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
  };
  const pages = new Map(), asked = [];
  a.appSources.fetch = async (url) => {
    asked.push(url);
    const p = pages.get(url);
    if (!p) return new Response('no', { status: 404 });
    return p.status ? new Response(null, p) : new Response(Readable.toWeb(Readable.from([Buffer.from(p).subarray(0, 50), Buffer.from(p).subarray(50)])));
  };
  /** Waits for a check like the minute does, and returns the source after that. */
  const check = async (id) => { await a.appSources.check([a.appSources.get(id)]); return a.appSources.get(id); };
  const add = async (body) => {
    const r = await as('admin')('POST', 'app-sources', body);
    if (r.status === 200) while (a.appSources.busy.size) await new Promise((done) => setTimeout(done, 5));
    return r;
  };
  const files = () => fs.readdirSync(path.dirname(a.store.apkPath({ id: 'x' }))).length;
  return { ...a, as, admin: as('admin'), pages, asked, check, add, files };
}

/** Puts a repository online with these versions: [{ code, file, more }]. */
function publish(pages, versions, name = PKG) {
  const entry = ({ code, file, abis, channels }) => {
    pages.set(`${REPO}/${name}_${code}.apk`, file);
    return [sha256(file), { file: { name: `/${name}_${code}.apk`, sha256: sha256(file), size: file.length }, manifest: { versionCode: code, nativecode: abis }, releaseChannels: channels }];
  };
  const index = JSON.stringify({ repo: { name: { en: 'x "packages": {' }, list: [{ [PKG]: {} }] }, packages: { 'org.other': { versions: {} }, [name]: { metadata: {}, versions: Object.fromEntries(versions.map(entry)) } } });
  pages.set(`${REPO}/index-v2.json`, index);
  pages.set(`${REPO}/entry.json`, JSON.stringify({ index: { name: '/index-v2.json', sha256: sha256(index), size: Buffer.byteLength(index) } }));
}

test('app sources: takes one app out of a large index, however the pieces are cut', async () => {
  const text = JSON.stringify({ repo: { a: [1, { 'b.c': '}{"\\' }], packages: { 'b.c': 0 } }, packages: { 'a.b': { x: 'é"]}\\' }, 'b.c': { deep: [{ y: [] }], 'a.b': { no: 1 } }, 'é.d': {} }, after: { 'b.c': {} } });
  for (const n of [1, 2, 3, 7, 1000]) {
    const pieces = [];
    for (let i = 0; i < Buffer.byteLength(text); i += n) pieces.push(Buffer.from(text).subarray(i, i + n));
    const found = await pick(Readable.from(pieces), ['a.b', 'b.c', 'z.z']);
    assert.deepEqual(Object.fromEntries(found), { 'a.b': { x: 'é"]}\\' }, 'b.c': { deep: [{ y: [] }], 'a.b': { no: 1 } } }, String(n));
  }
  await assert.rejects(pick(Readable.from([Buffer.from('{"packages":{"a.b":{')]), ['a.b']), /not clear/);
  await assert.rejects(pick(Readable.from([Buffer.from('}}')]), ['a.b']), /not clear/);
});

test('app sources: chooses a version or a file', () => {
  for (const [p, name, ok] of [['*.apk', 'a.APK', true], ['app-*-arm64*.apk', 'app-1.2-arm64-v8a.apk', true], ['app-*.apk', 'app.apk', false], ['a*a', 'a', false], ['a*b*c', 'abc', true], ['x', 'x', true], ['.*', 'abc', false]]) assert.equal(matches(p, name), ok, `${p} ${name}`);
  const sum = (c) => c.repeat(64);
  const v = (code, more = {}, channels) => [String(code), { file: { name: `/${code}.apk`, sha256: sum('a'), size: 1 }, manifest: { versionCode: code, signer: { sha256: [sum('b')] }, ...more }, releaseChannels: channels }];
  const app = { metadata: { preferredSigner: sum('b') }, versions: Object.fromEntries([v(1), v(2, { nativecode: ['arm64-v8a'] }), v(3, { nativecode: ['x86_64'] }), v(4, {}, ['Beta']), v(5, { signer: { sha256: [sum('c')] } })]) };
  const code = (s, cert) => newest(app, s, cert).versionCode;
  assert.deepEqual([code({ abi: 'arm64-v8a' }), code({ abi: 'x86_64' }), code({ abi: 'x86' }), code({ abi: 'x86', prerelease: true })], [2, 3, 1, 4]);
  assert.equal(code({ abi: 'x86' }, Buffer.from(sum('c'), 'hex').toString('base64url')), 5);
  assert.throws(() => code({ abi: 'x86' }, 'AAAA'), /another key/);
  const a = (id, name) => ({ id, name, size: 1, updated_at: 'u', browser_download_url: `https://x/${name}`, digest: `sha256:${sum('a')}` });
  const releases = [{ draft: true, assets: [a(1, 'x.apk')] }, { prerelease: true, assets: [a(2, 'x.apk')] }, { assets: [a(3, 'x.txt')] }, { tag_name: 'v1', assets: [a(4, 'x.apk'), a(5, 'y.apk')] }];
  assert.equal(asset(releases, { file: '*.apk', prerelease: true }).seen, '2 u');
  assert.equal(asset(releases, { file: 'y*' }).url, 'https://x/y.apk');
  assert.throws(() => asset(releases, { file: '*.apk' }), /x\.apk, y\.apk/);
  assert.throws(() => asset(releases, { file: 'z' }), /No release/);
});

test('app sources: an F-Droid repository', async (t) => {
  const s = await start(t);
  publish(s.pages, [{ code: 5, file: apk('') }, { code: 6, file: apk('', { code: 6 }), abis: ['x86'] }]);
  const r = await s.add({ kind: 'fdroid', url: `${REPO}/`, package: PKG });
  const { id } = r.body;
  let [v] = s.store.data.releases;
  assert.deepEqual([v.package, v.versionCode, v.held, s.appSources.get(id).error], [PKG, 5, true, undefined]);
  assert.ok(fs.existsSync(s.store.apkPath(v)));
  assert.ok(s.store.log().some((l) => l.action === 'a new version of {package} was fetched and is held back: {version}'));
  const view = (await s.admin('GET', 'overview')).body.appSources;
  assert.deepEqual([view.length, view[0].versionName, view[0].busy, 'cert' in view[0]], [1, '5.0', false, false]);
  assert.equal((await s.add({ kind: 'fdroid', url: REPO, package: PKG })).status, 409);

  s.asked.length = 0;
  await s.check(id);
  assert.deepEqual(s.asked, [`${REPO}/entry.json`], 'nothing changed');

  await s.admin('PATCH', `app-sources/${id}`, { hold: false });
  publish(s.pages, [{ code: 7, file: apk('', { code: 7 }) }]);
  await s.check(id);
  assert.deepEqual(s.store.data.releases.map((x) => [x.versionCode, !!x.held]), [[5, true], [7, false]]);
  // What was deleted stays away, and an older version is not fetched.
  await s.admin('DELETE', `releases/${s.store.latest(PKG).id}`);
  publish(s.pages, [{ code: 7, file: apk('', { code: 7 }) }, { code: 1, file: apk('', { code: 1 }) }]);
  assert.equal((await s.check(id)).error, undefined);
  assert.equal(s.store.data.releases.length, 1);

  const error = async (msg) => { const { error: e } = await s.check(id); assert.equal(e?.msg, msg); assert.deepEqual([s.store.data.releases.length, s.files()], [1, 1]); };
  publish(s.pages, [{ code: 8, file: apk('', { code: 8, cert: 'other' }) }]);
  await error('The source signs this app with another key than the versions that are already here, so tablets would refuse it');
  publish(s.pages, [{ code: 8, file: apk('', { code: 8, pkg: 'com.evil' }) }]);
  await error('The source gives another app: {package}');
  assert.equal(s.store.log().filter((l) => l.action.startsWith('fetching {app}')).length, 0);
  publish(s.pages, [{ code: 8, file: apk('', { code: 8 }) }]);
  s.pages.set(`${REPO}/${PKG}_8.apk`, apk('', { code: 8 }));
  await error('The file is not what the source says it is');
  assert.equal(s.store.log().filter((l) => l.action.startsWith('fetching {app}')).length, 1, 'an alert after three times');
  publish(s.pages, [{ code: 8, file: apk('', { code: 8 }) }], 'org.third');
  await error('This repository does not have this app');
  s.pages.set(`${REPO}/index-v2.json`, '{}');
  await error('The file is not what the source says it is');
  s.pages.delete(`${REPO}/entry.json`);
  await error('The source does not exist, or is not public');
  assert.equal((await s.admin('DELETE', `app-sources/${id}`)).status, 200);
  assert.equal(s.appSources.list.length, 0);
});

test('app sources: releases on GitHub, with a redirect to the file', async (t) => {
  const s = await start(t);
  const api = 'https://api.github.com/repos/owner/app/releases?per_page=30';
  const release = (id, file, more) => s.pages.set(api, JSON.stringify([{ tag_name: `v${id}`, assets: [{ id, name: 'app.apk', size: file.length, updated_at: 'u', browser_download_url: 'https://github.com/app.apk', digest: `sha256:${sha256(file)}`, ...more }] }]));
  const one = apk('');
  s.pages.set('https://github.com/app.apk', { status: 302, headers: { location: 'https://files.example/app' } });
  s.pages.set('https://files.example/app', one);
  release(1, one);
  const { id } = (await s.add({ kind: 'github', repo: 'https://github.com/owner/app/releases' })).body;
  assert.deepEqual([s.appSources.get(id).error, s.appSources.get(id).package, s.store.data.releases.length], [undefined, PKG, 1]);
  s.asked.length = 0;
  await s.check(id);
  assert.deepEqual(s.asked, [api]);
  s.pages.set('https://github.com/app.apk', { status: 302, headers: { location: 'http://files.example/app' } });
  release(2, one);
  assert.equal((await s.check(id)).error.msg, 'The source sends us to an address without https');
  s.pages.set('https://github.com/app.apk', { status: 302, headers: { location: 'https://github.com/app.apk' } });
  assert.equal((await s.check(id)).error.msg, 'The source keeps sending us to another address');
  s.pages.set(api, { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
  assert.equal((await s.check(id)).error.msg, 'The source was asked too often. Tablora tries again later.');
  // Waits longer after every failure, and a day at most.
  const at = s.appSources.get(id).checkedAt;
  const due = (hours) => { let n = 0; const { check } = s.appSources; s.appSources.check = async (l) => { n = l.length; }; s.appSources.tick(at + hours * 3600_000); s.appSources.check = check; return n; };
  assert.deepEqual([due(17), due(19)], [0, 1]);
});

test('app sources: only administrators, only https, and only public addresses without permission', async (t) => {
  const s = await start(t);
  const fdroid = { kind: 'fdroid', url: REPO, package: PKG };
  for (const body of [{}, { ...fdroid, url: 'http://repo.example' }, { ...fdroid, url: 'https://a:b@repo.example' }, { ...fdroid, package: 'x' }, { ...fdroid, package: 'nl.tablora.agent' }, { ...fdroid, abi: 'z80' },
    { kind: 'github', repo: 'owner' }, { kind: 'github', repo: '../..' }, { kind: 'github', repo: 'a/b', file: '../x' }]) assert.equal((await s.admin('POST', 'app-sources', body)).status, 400, JSON.stringify(body));
  await s.auth.create({ username: 'apps', password: 'secret123', permissions: ['apps'], devices: 'all' });
  const other = s.as('apps');
  assert.equal((await other('POST', 'app-sources', fdroid)).status, 403);
  assert.equal((await other('GET', 'overview')).body.appSources, undefined);
  const limited = new Outbound(() => false);
  s.appSources.fetch = (...args) => limited.fetch(...args);
  const { id } = (await s.add({ ...fdroid, url: 'https://127.0.0.1:9' })).body;
  assert.match(s.appSources.get(id).error.params.reason, /may not connect/);
});
