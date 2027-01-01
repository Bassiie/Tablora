import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';
import { readApk } from './apk.js';
import { writer } from './disk.js';
import { HttpError } from './errors.js';

const MAX_ENTRIES = 5000;
const MAX_APKS = 500;
const MAX_BYTES = 4 * 1024 ** 3;
/** APKs are compressed themselves, so a bundle that becomes much larger than this is not a real one. */
const MAX_RATIO = 100;
const MAX_TOC = 16 * 1024 ** 2;
const MANIFEST = 'AndroidManifest.xml';
/** The oldest Android that the MDM app runs on (minSdk). Tablets with a newer one can use the same APKs. */
const SDK = 33;
const bad = (message, params) => { throw new HttpError(400, message, { params }); };

/** The fields of a protocol buffer message as number -> values. */
export function fields(buf) {
  const out = {};
  let p = 0;
  const varint = () => {
    for (let n = 0, shift = 0; shift < 64; shift += 7) {
      if (p >= buf.length) break;
      const b = buf[p++];
      n += (b & 127) * 2 ** shift;
      if (b < 128) return n;
    }
    throw new Error('varint');
  };
  while (p < buf.length) {
    const tag = varint();
    const kind = tag % 8;
    let value;
    if (kind === 0) value = varint();
    else {
      const len = kind === 2 ? varint() : { 1: 8, 5: 4 }[kind];
      if (!len && len !== 0) throw new Error('type');
      if (p + len > buf.length) throw new Error('length');
      value = buf.subarray(p, (p += len));
    }
    (out[Math.floor(tag / 8)] ??= []).push(value);
  }
  return out;
}

/**
 * The APKs that belong together according to toc.pb, or null if there are no split APKs in it. bundletool puts several variants of the same splits in
 * one file, for different versions of Android. See commands.proto and targeting.proto of bundletool for the numbers.
 */
export function chooseVariant(toc, sdk = SDK) {
  const one = (m, ...path) => path.reduce((x, n) => x && fields(x)[n]?.[0], m);
  const all = (m, n) => fields(m)[n] || [];
  const top = fields(toc);
  const variants = (top[1] || []).map((v) => {
    const min = one(v, 1, 1, 1, 1); // targeting, SDK version, value, min
    const apks = all(v, 2).flatMap((set) => all(set, 2));
    return { min: min ? all(min, 1)[0] || 0 : 0, split: apks.length > 0 && apks.every((a) => all(a, 3).length), paths: apks.map((a) => String(one(a, 2))) };
  }).filter((v) => v.split && v.min <= sdk).sort((a, b) => b.min - a.min);
  if (!variants.length) return null;
  // Asset packs that the app downloads later (on demand or right after the installation) come from the store.
  const assets = (top[3] || []).filter((set) => { const m = one(set, 1); return ((m && all(m, 4)[0]) || 1) === 1; });
  return [...variants[0].paths, ...assets.flatMap((set) => all(set, 2)).map((a) => String(one(a, 2)))];
}

/** Writes a file from the zip to `target`; returns its size and hash. The size cannot get larger than the zip says. */
async function extract(zip, entry, target, room) {
  const hash = crypto.createHash('sha256');
  let crc = 0;
  const out = await writer(target); // before the source, which can fail as soon as it is open
  await pipeline(await zip.openReadStreamPromise(entry), async function* (src) {
    for await (const chunk of src) {
      room(chunk.length);
      hash.update(chunk);
      crc = zlib.crc32(chunk, crc);
      yield chunk;
    }
  }, out);
  if (crc !== entry.crc32) throw new Error('crc');
  return { size: entry.uncompressedSize, sha256: hash.digest('hex') };
}

/** The entries that matter. Names with a path outside the zip are refused by yauzl. */
async function scan(zip) {
  const found = { apks: [], toc: null, single: false };
  let obb = false, locked = false;
  for await (const e of zip.eachEntry()) {
    if (e.fileName === MANIFEST) return { ...found, single: true };
    if (/\.obb$/i.test(e.fileName)) obb = true;
    else if (/\.apk$/i.test(e.fileName)) {
      locked ||= e.isEncrypted();
      if (found.apks.length <= MAX_APKS) found.apks.push(e);
    } else if (e.fileName === 'toc.pb') found.toc = e;
  }
  if (!found.apks.length) throw new Error('no apk');
  if (locked) bad('This bundle is encrypted. Export the app again without encryption.');
  if (obb) bad('This bundle has extra data files (OBB), which Tablora cannot install');
  if (zip.entryCount > MAX_ENTRIES || found.apks.length > MAX_APKS) bad('This bundle has too many files');
  return found;
}

/**
 * Reads an uploaded app. Of a bundle (.apks, .xapk, .apkm) only the APKs are kept: `file` is replaced by those APKs one after another, and
 * `parts` tells where each of them is, the base first. `tmp` gives the path of a temporary file by number, and `room` is told how much is written.
 */
export async function readRelease(file, tmp, room = () => {}) {
  const temporary = [];
  const temp = () => { temporary.push(tmp(temporary.length)); return temporary.at(-1); };
  let zip;
  try {
    zip = await yauzl.openPromise(file, { autoClose: false });
    const { apks, toc, single } = await scan(zip);
    if (single) {
      const { split, ...apk } = await readApk(file);
      if (split) bad('This APK is only a part of an app. Upload the whole bundle.');
      return apk;
    }
    let chosen = apks;
    if (toc) {
      if (toc.uncompressedSize > MAX_TOC) throw new Error('toc');
      const target = temp();
      await extract(zip, toc, target, room);
      const paths = chooseVariant(fs.readFileSync(target));
      if (paths) {
        const byName = new Map(apks.map((e) => [e.fileName, e]));
        chosen = [...new Set(paths)].map((p) => byName.get(p) || bad('This bundle is not complete: {file} is missing', { file: p }));
      }
    }
    const total = chosen.reduce((n, e) => n + e.uncompressedSize, 0);
    if (total > MAX_BYTES || total > MAX_RATIO * fs.statSync(file).size) bad('This bundle becomes too large when it is unpacked');

    const parts = [];
    for (const e of chosen) {
      const path = temp();
      const stored = await extract(zip, e, path, room);
      parts.push({ ...(await readApk(path)), ...stored, path });
    }
    const bases = parts.filter((p) => !p.split);
    if (bases.length !== 1) bad(bases.length ? 'This bundle has more than one complete APK. Upload the APK that you need by itself.' : 'This bundle has no base APK');
    const [base] = bases;
    if (!base.cert) bad('The APKs in this bundle are not signed in a way that Tablora can check');
    const names = new Set();
    for (const p of parts) {
      if (p.package !== base.package || p.versionCode !== base.versionCode) bad('The APKs in this bundle do not have the same package name and version');
      if (p.cert !== base.cert) bad('The APKs in this bundle are signed with different keys');
      if (!/^[\w.]{0,200}$/.test(p.split) || names.has(p.split)) bad('The APKs in this bundle do not fit together');
      names.add(p.split);
    }
    zip.close();
    zip = null;
    const { split, path, ...release } = base;
    if (parts.length === 1) {
      fs.renameSync(path, file);
      return release;
    }
    const ordered = [base, ...parts.filter((p) => p !== base)];
    const joined = temp();
    room(total);
    await pipeline(Readable.from((async function* () { for (const p of ordered) yield* fs.createReadStream(p.path); })()), await writer(joined));
    fs.renameSync(joined, file);
    let offset = 0;
    const { sha256, ...rest } = release;
    return {
      ...rest, size: ordered.reduce((n, p) => n + p.size, 0),
      parts: ordered.map((p) => ({ name: p.split, size: p.size, sha256: p.sha256, offset: (offset += p.size) - p.size })),
    };
  } catch (e) {
    if (e instanceof HttpError || e.syscall) throw e;
    throw new HttpError(400, 'This is not a valid APK file or bundle. An encrypted bundle, such as some .apkm files, cannot be used.');
  } finally {
    zip?.close();
    for (const f of temporary) fs.rmSync(f, { force: true });
  }
}
