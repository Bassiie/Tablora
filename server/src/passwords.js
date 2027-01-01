import fs from 'node:fs';
import path from 'node:path';

/**
 * Passwords that many people use, of at least 8 characters. From SecLists (10k-most-common.txt, https://github.com/danielmiessler/SecLists),
 * Copyright (c) 2018 Daniel Miessler, MIT License.
 */
const COMMON = new Set(fs.readFileSync(path.join(import.meta.dirname, 'passwords.txt'), 'utf8').split(/\r?\n/).filter(Boolean));

/** Whether a password is one of the first that somebody tries: a common one, also with a few digits or signs behind it, the own user name, or a few characters over and over. */
export function isWeak(password, username = '') {
  const p = password.toLowerCase();
  const base = p.replace(/[^\p{L}]{1,4}$/u, '');
  const rest = [username, 'tablora'].reduce((s, name) => (name ? s.replaceAll(name, '') : s), p);
  return COMMON.has(p) || COMMON.has(base) || new Set(p).size < 4 || rest.length < 4;
}
