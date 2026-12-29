import fs from 'node:fs';
import path from 'node:path';
import { RESET_FILE, hash } from './auth.js';
import { DB_FILE, readBackup } from './database.js';
import { randomToken } from './store.js';
import { Vault } from './vault.js';

/**
 * Lost the password or the phone with the authenticator app?
 *   docker compose exec tablora node src/reset.js [user name]
 *   docker compose restart tablora
 * The running server keeps its data in memory, so it applies the new password when it starts.
 */
const dir = process.env.DATA_DIR || './data';
const { users = [] } = readBackup(path.join(dir, DB_FILE), Vault.read(process.env.SECRET_KEY_FILE));
const admins = users.filter((u) => u.admin).map((u) => u.username);
const username = process.argv[2]?.toLowerCase() || admins[0];
if (!users.some((u) => u.username === username)) {
  console.error(username ? `There is no user "${username}". Administrators: ${admins.join(', ')}` : 'This server has not been set up yet; open the admin page.');
  process.exit(1);
}
const password = randomToken(12);
fs.writeFileSync(path.join(dir, RESET_FILE), JSON.stringify({ username, password: await hash(password) }), { mode: 0o600 });
console.log(`New password for "${username}": ${password}\nIt works after a restart: docker compose restart tablora`);
