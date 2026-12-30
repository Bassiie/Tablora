import crypto from 'node:crypto';
import fs from 'node:fs';
import apkReader from '@devicefarmer/adbkit-apkreader';
import yauzl from 'yauzl';

const ApkReader = apkReader.default || apkReader;
const MAX_MANIFEST = 16 * 1024 ** 2;
const SCHEMES = [0x7109871a, 0xf05368c0]; // APK Signature Scheme v2 and v3

/** Reads a block that is preceded by its length (uint32). */
const block = (b, at = 0) => b.subarray(at + 4, at + 4 + b.readUInt32LE(at));

/** SHA-256 (base64url) of the signing certificate; Android checks the QR download with it. */
export function certChecksum(file) {
  const buf = fs.readFileSync(file);
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (eocd < 0) return null;
  const cd = buf.readUInt32LE(eocd + 16);
  if (cd < 32 || buf.toString('latin1', cd - 16, cd) !== 'APK Sig Block 42') return null;
  const start = cd - Number(buf.readBigUInt64LE(cd - 24));
  for (let p = start; p < cd - 24; ) {
    const len = Number(buf.readBigUInt64LE(p));
    if (SCHEMES.includes(buf.readUInt32LE(p + 8))) {
      const signer = block(block(buf.subarray(p + 12, p + 8 + len)));
      const signed = block(signer);
      const digests = block(signed);
      const cert = block(block(signed, 4 + digests.length));
      return crypto.createHash('sha256').update(cert).digest('base64url');
    }
    p += 8 + len;
  }
  return null;
}

/** The manifest is read into memory, so its size is checked first. */
async function checkManifest(file) {
  const zip = await yauzl.openPromise(file, { autoClose: false });
  try {
    for await (const e of zip.eachEntry()) if (e.fileName === 'AndroidManifest.xml') {
      if (e.uncompressedSize > MAX_MANIFEST) throw new Error('size');
      return;
    }
  } finally {
    zip.close();
  }
}

/** `split` is the name of a part of an app, or empty for a complete or base APK. Fails if this is not an APK. */
export async function readApk(file) {
  await checkManifest(file);
  const m = await (await ApkReader.open(file)).readManifest();
  if (typeof m.package !== 'string' || !Number.isSafeInteger(Number(m.versionCode))) throw new Error('manifest');
  return {
    package: m.package,
    versionCode: Number(m.versionCode),
    versionName: String(m.versionName ?? m.versionCode),
    cert: certChecksum(file),
    split: String(m.split ?? ''),
  };
}
