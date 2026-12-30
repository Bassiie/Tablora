import { settingKey } from './androidSettings.js';
import { ruleKey } from './appPolicy.js';
import { HttpError } from './errors.js';
import { DEFAULTS, LISTS, validateCombination } from './schema.js';

/** Keeps the first item with the same key. */
export const unique = (items, key) => {
  const seen = new Set();
  return items.filter((x) => !seen.has(key(x)) && seen.add(key(x)));
};
const text = (x) => (typeof x === 'string' ? x : x.table ? settingKey(x) : ruleKey(x));

/** What a tablet gets if nothing else is chosen: the default profile, or no profile if an administrator deleted that one. */
export const fallbackIds = (store) => (store.data.profiles.some((p) => p.id === 'default') ? ['default'] : []);

/** Checks a list of profile ids from outside; the order is the priority, highest first. It can only be empty if there is no default profile. */
export function checkIds(store, ids) {
  if (!Array.isArray(ids) || (!ids.length && fallbackIds(store).length)) throw new HttpError(400, 'Choose at least one profile');
  if (new Set(ids).size !== ids.length || !ids.every((id) => store.data.profiles.some((p) => p.id === id))) throw new HttpError(400, 'Profile not found');
  return [...ids];
}

/**
 * All profiles of a tablet (or of an enrollment code), highest priority first: its own, and those that it gets through its groups.
 * Those of the groups come after its own ones, in the order of the list of profiles. Only the default profile comes after them, if it is the lowest
 * one of the tablet; otherwise it would overrule every group.
 */
export function activeIds(profiles, { id, profileIds, groups = [] }) {
  const through = profiles.filter((p) => !profileIds.includes(p.id) && p.groups?.some((g) => groups.includes(g)) && !p.except?.includes(id)).map((p) => p.id);
  const own = profileIds.at(-1) === 'default' ? profileIds.slice(0, -1) : profileIds;
  return [...own, ...through.filter((x) => x !== 'default'), ...(own !== profileIds || through.includes('default') ? ['default'] : [])];
}

/**
 * Combines profiles, highest priority first. A profile only stores the settings it takes care of, also when the value is the default.
 * Lists (apps, websites, permissions and settings of apps, Android settings, files, wifi, APNs, certificates, client certificates, scripts) are added together, the highest profile first; for anything else the highest profile that sets it wins.
 * `from` tells per setting which profiles set it.
 */
export function merge(profiles) {
  const config = {};
  const from = {};
  for (const p of profiles) {
    for (const [k, v] of Object.entries(p.config)) {
      if (!Object.hasOwn(DEFAULTS, k)) continue;
      (from[k] ??= []).push(p.id);
      if (!Object.hasOwn(config, k)) config[k] = v;
      else if (LISTS.has(k)) config[k] = unique([...config[k], ...v], text);
    }
  }
  const all = (k) => profiles.flatMap((p) => p[k] || []);
  return {
    config, from,
    files: unique(all('files'), (f) => f.path.toLowerCase()),
    wifi: unique(all('wifi'), (w) => w.ssid),
    apns: unique(all('apns'), (a) => a.name),
    certs: unique(all('certs'), (c) => c.id),
    clientCerts: unique(all('clientCerts'), (c) => c.name),
    scripts: unique(all('scripts'), (s) => s.scriptId),
  };
}

/** Profiles that are fine by themselves can still contradict each other on a tablet. `wifi` is a network that it gets in another way. */
export function checkTogether(name, profiles, overrides = {}, wifi = []) {
  try {
    const all = merge(profiles);
    validateCombination({ ...DEFAULTS, ...all.config, ...overrides }, [...all.wifi, ...wifi]);
  } catch (e) {
    if (e.params?.package) throw new HttpError(400, 'Tablet {name}: {package} is both installed and removed or hidden by its profiles and settings', { params: { name, package: e.params.package } });
    throw new HttpError(400, 'Tablet {name}: the profiles and settings do not fit together. {$reason}', { params: { ...e.params, name, $reason: e.template || e.message } });
  }
}
