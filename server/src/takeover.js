import { parseArgs } from 'node:util';
import { readConfig } from './ha.js';
import { Link } from './haLink.js';

/**
 * With two servers: shows how the server on which this runs is doing, or makes it the active one.
 *   docker compose exec tablora node src/takeover.js --status
 *   docker compose exec tablora node src/takeover.js
 * If the active server cannot be reached, make sure that it is really off and add --force.
 */
const { values } = parseArgs({ options: { status: { type: 'boolean' }, force: { type: 'boolean' } } });
const config = readConfig(process.env);
if (!config) {
  console.error('There is no other server: HA_PARTNER is not set');
  process.exit(1);
}
const link = new Link(config.secret, () => null);
try {
  const r = await link.ask(`https://127.0.0.1:${process.env.HTTPS_PORT || 8443}`, values.status ? '/ha/view' : '/ha/takeover', { force: !!values.force }, { idle: 180_000 });
  const ago = (at) => (at ? `${Math.round((Date.now() - at) / 1000)} seconds ago` : 'never');
  console.log(`Role: ${r.role}${r.serving ? '' : ' (not in use)'}, epoch ${r.epoch}, version ${r.version}`);
  if (r.held) console.log(r.held);
  console.log(`Last contact with the other server: ${ago(r.contact)}`);
  if (r.role === 'standby') console.log(`Data up to date: ${ago(r.syncedAt)}${r.missing ? `, ${r.missing} file(s) still have to be copied` : ''}`);
  for (const x of [r.problem, r.obstacle]) if (x) console.log(x.msg.replace(/\{(\w+)\}/g, (all, k) => x.params?.[k] ?? all));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  link.close();
}
