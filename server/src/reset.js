import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { RESET_FILE, hash } from './auth.js';
import { DB_FILE, readBackup } from './database.js';
import { randomToken } from './store.js';
import { Vault } from './vault.js';

/**
 * Lost the password or the phone with the authenticator app?
 *   docker compose exec tablora node src/reset.js [user name]
 *   docker compose restart tablora
 * For another organization than the main one, add its short name: --organization north
 * The running server keeps its data in memory, so it applies the new password when it starts.
 */
const { values: { organization }, positionals: [asked] } = parseArgs({ allowPositionals: true, options: { organization: { type: 'string' } } });
let dir = process.env.DATA_DIR || './data';
let vault = Vault.read(process.env.SECRET_KEY_FILE);
if (organization) {
  const { organizations = [] } = readBackup(path.join(dir, DB_FILE), vault);
  const found = organizations.find((r) => [r.code, r.id].includes(organization.toLowerCase()));
  if (!found) {
    console.error(`There is no organization "${organization}". Short names: ${organizations.map((r) => r.code).join(', ')}`);
    process.exit(1);
  }
  dir = path.join(dir, 'orgs', found.id);
  vault = vault?.derive(found.id);
}
const { users = [] } = readBackup(path.join(dir, DB_FILE), vault);
const admins = users.filter((u) => u.admin).map((u) => u.username);
const username = asked?.toLowerCase() || admins[0];
if (!users.some((u) => u.username === username)) {
  console.error(username ? `There is no user "${username}". Administrators: ${admins.join(', ')}` : 'This server has not been set up yet; open the admin page.');
  process.exit(1);
}
const password = randomToken(12);
fs.writeFileSync(path.join(dir, RESET_FILE), JSON.stringify({ username, password: await hash(password) }), { mode: 0o600 });
console.log(`New password for "${username}": ${password}\nIt works after a restart: docker compose restart tablora`);
