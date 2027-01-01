/** Makes apps for the tests, as small as the server accepts them. */
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const u16 = (...n) => Buffer.concat(n.map((x) => { const b = Buffer.alloc(2); b.writeUInt16LE(x); return b; }));
export const u32 = (...n) => Buffer.concat(n.map((x) => { const b = Buffer.alloc(4); b.writeUInt32LE(x >>> 0); return b; }));
export const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

/** `files` is [[name, content, { deflate, flags, size }]]; `block` goes before the central directory, like the signature of an APK. */
export function zip(files, block = Buffer.alloc(0)) {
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
export function manifest(attributes) {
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
export function signature(cert) {
  const len = (b) => Buffer.concat([u32(b.length), b]);
  const signer = len(len(len(Buffer.concat([len(Buffer.alloc(0)), len(len(Buffer.from(cert)))]))));
  const u64 = (n) => u32(n, 0);
  const pair = Buffer.concat([u64(4 + signer.length), u32(0x7109871a), signer]);
  return Buffer.concat([u64(pair.length + 24), pair, u64(pair.length + 24), Buffer.from('APK Sig Block 42')]);
}

export const apk = (split, { pkg = 'com.example.app', code = 5, cert = 'key', extra = {} } = {}) => zip([
  ['AndroidManifest.xml', manifest({ package: pkg, versionCode: code, ...(split ? { split } : { versionName: `${code}.0` }), ...extra }), { deflate: true }], ['data', crypto.randomBytes(2000)],
], cert ? signature(cert) : undefined);
