/** Logic of the bulk actions without the browser, so the tests can use it. */
import { msg } from './i18n.js';

/** Same limit as Devices.rename on the server, which cuts off longer names. */
export const NAME_MAX = 60;

/** New names for a number of tablets; {n} is the number. `error` is an English key for t(), with `params`. */
export function newNames(pattern, start, count) {
  const names = Array.from({ length: count }, (_, i) => pattern.replaceAll('{n}', String(start + i)).trim());
  const long = names.find((n) => n.length > NAME_MAX);
  const error = !pattern.trim() ? msg('The name cannot be empty')
    : !Number.isInteger(start) || start < 0 ? msg('The first number must be a whole number from 0')
      : count > 1 && !pattern.includes('{n}') ? msg('Use {n} for the number, otherwise all tablets get the same name')
        : long ? msg('This name is longer than {max} characters: {name}') : '';
  return { names, error, params: { max: NAME_MAX, name: long } };
}

/** The versions of every app together, the newest one first. */
export const byPackage = (releases) => Object.values(Object.groupBy(releases, (r) => r.package))
  .map((versions) => versions.sort((a, b) => b.versionCode - a.versionCode)).sort(([a], [b]) => a.package.localeCompare(b.package));

/** Whether a version is not installed by itself yet: it is held back or still in the cooldown. */
export const waits = (r) => !!r.held || r.coolingUntil > Date.now();

/** Newest version of every app that is not held back or in the cooldown, without the MDM app: that one has its own action. */
export function newestApps(releases, agentPackage) {
  const newest = new Map();
  for (const r of releases) if (!waits(r) && r.package !== agentPackage && !(newest.get(r.package)?.versionCode >= r.versionCode)) newest.set(r.package, r);
  return [...newest.values()].sort((a, b) => a.package.localeCompare(b.package));
}

/** Apps on these tablets as [package, number of tablets]. */
export function knownApps(tablets, agentPackage) {
  const count = new Map();
  for (const d of tablets) for (const p of Object.keys(d.info.packages || {})) if (p !== agentPackage) count.set(p, (count.get(p) || 0) + 1);
  return [...count].sort(([a], [b]) => a.localeCompare(b));
}

/** Path on the tablet for a file in a folder of the shared storage. */
export const filePath = (folder, name) => [...folder.replaceAll('\\', '/').split('/').map((p) => p.trim()).filter(Boolean), name].join('/');

/** Like Promise.allSettled, but with at most `limit` at the same time. */
export async function settle(items, limit, fn) {
  const results = [];
  let next = 0;
  const work = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await Promise.resolve().then(() => fn(items[i], i)).then((value) => ({ status: 'fulfilled', value }), (reason) => ({ status: 'rejected', reason }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
  return results;
}
