import crypto from 'node:crypto';
import fs from 'node:fs';

const PREFIX = 'sealed:1:';
const [IV, TAG] = [12, 16];
export const isSealed = (text) => typeof text === 'string' && text.startsWith(PREFIX);

/**
 * Encrypts what the server stores with a key that an administrator keeps outside the data folder, so a copy of that folder alone is worthless.
 * AES-256-GCM. `place` says where the text belongs, so an encrypted text cannot be moved to another place.
 */
export class Vault {
  constructor(secret, purpose = 'tablora database') {
    this.key = Buffer.from(crypto.hkdfSync('sha256', secret, '', purpose, 32));
    // A key of its own for every organization, so what was encrypted for one can never be opened in another.
    this.derive = (id) => new Vault(secret, `tablora database ${id}`);
  }

  /** From a file with at least 32 characters, or null without a file name. */
  static read(file) {
    if (!file) return null;
    let secret;
    try {
      secret = fs.readFileSync(file, 'utf8').trim();
    } catch (e) {
      throw new Error(`The key file ${file} cannot be read: ${e.message}`);
    }
    if (secret.length < 32) throw new Error(`The key file ${file} must contain at least 32 characters, for example from: openssl rand -base64 32`);
    return new Vault(secret);
  }

  seal(text, place) {
    const iv = crypto.randomBytes(IV);
    const c = crypto.createCipheriv('aes-256-gcm', this.key, iv).setAAD(Buffer.from(place));
    return PREFIX + Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]).toString('base64url');
  }

  open(sealed, place) {
    const all = Buffer.from(sealed.slice(PREFIX.length), 'base64url');
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', this.key, all.subarray(0, IV), { authTagLength: TAG }).setAAD(Buffer.from(place));
      d.setAuthTag(all.subarray(-TAG));
      return Buffer.concat([d.update(all.subarray(IV, -TAG)), d.final()]).toString('utf8');
    } catch {
      throw new Error('The data was encrypted with a different key than the one in SECRET_KEY_FILE, or it is damaged');
    }
  }
}

/** What is stored as `text`: decrypted if needed. */
export function unseal(vault, text, place) {
  if (!isSealed(text)) return text;
  if (!vault) throw new Error('The data is encrypted. Set SECRET_KEY_FILE to the file with the key');
  return vault.open(text, place);
}
