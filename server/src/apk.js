import crypto from 'node:crypto';
import fs from 'node:fs';
import apkReader from '@devicefarmer/adbkit-apkreader';
import { HttpError } from './errors.js';

const ApkReader = apkReader.default || apkReader;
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

export async function readApk(file) {
  try {
    const m = await (await ApkReader.open(file)).readManifest();
    return {
      package: m.package,
      versionCode: Number(m.versionCode),
      versionName: String(m.versionName ?? m.versionCode),
      cert: certChecksum(file),
    };
  } catch {
    throw new HttpError(400, 'This is not a valid APK file');
  }
}
