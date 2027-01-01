import { HttpError } from './errors.js';

const DAY = 86400_000;
const MAX_RULES = 20;

/** The numbers at the start of a version, such as [8, 1, 0]; null if there are none. */
const numbers = (v) => /^\d+(\.\d+)*/.exec(String(v ?? '').trim())?.[0].split('.').map(Number) || null;
const compare = (a, b) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  return 0;
};

const short = (v) => {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s || s.length > 100) throw new HttpError(400, 'Fill in a value of at most 100 characters for every rule');
  return s;
};
const lower = (test) => (have, want) => typeof have === 'string' && test(have.trim().toLowerCase(), want.toLowerCase());
const TEXT = { clean: short, ops: { is: lower((a, b) => a === b), contains: lower((a, b) => a.includes(b)), starts: lower((a, b) => a.startsWith(b)) } };

const version = (test) => (have, want) => !!numbers(have) && test(numbers(have), numbers(want));
const VERSION = {
  clean(v) {
    const s = short(v);
    if (!/^\d{1,9}(\.\d{1,9}){0,5}$/.test(s)) throw new HttpError(400, 'Fill in a version as numbers with dots, such as 14 or 8.1');
    return s;
  },
  // Version 8 is also 8.1.
  ops: { is: version((a, b) => b.every((n, i) => n === (a[i] || 0))), min: version((a, b) => compare(a, b) >= 0), below: version((a, b) => compare(a, b) < 0) },
};

const age = (test) => (have, want, now) => Number.isFinite(Date.parse(have)) && test(now - Date.parse(have), want * DAY);
const AGE = {
  clean(v) {
    if (!Number.isInteger(v) || v < 1 || v > 3650) throw new HttpError(400, 'Fill in a number of days from 1 to 3650');
    return v;
  },
  ops: { older: age((a, b) => a > b), newer: age((a, b) => a <= b) },
};

/** Days from now until a date, which is in the past when it is less than zero. */
const left = (test) => (have, want, now) => Number.isFinite(Date.parse(have)) && test(Date.parse(have) - now, want * DAY);
const LEFT = { clean: AGE.clean, ops: { within: left((a, b) => a <= b), later: left((a, b) => a > b) } };

const APP = {
  clean(v) {
    if (!/^[\w.]{1,255}$/.test(v || '')) throw new HttpError(400, 'Invalid package name');
    return v;
  },
  ops: { is: (have, want) => !!have && Object.hasOwn(have, want) },
};

/** What a rule can be about: only what stays the same until something really changes, so tablets do not go in and out all the time. */
const FIELDS = {
  name: { ...TEXT, get: (d) => d.name },
  manufacturer: { ...TEXT, get: (d) => d.info.manufacturer },
  model: { ...TEXT, get: (d) => d.info.model },
  android: { ...VERSION, get: (d) => d.info.android },
  patch: { ...AGE, get: (d) => d.info.patch },
  version: { ...VERSION, get: (d) => d.info.versionName },
  app: { ...APP, get: (d) => d.info.packages },
  serial: { ...TEXT, get: (d) => d.info.serial },
  place: { ...TEXT, get: (d) => d.inventory?.place },
  owner: { ...TEXT, get: (d) => d.inventory?.owner },
  note: { ...TEXT, get: (d) => d.inventory?.note },
  warranty: { ...LEFT, get: (d) => d.inventory?.warranty },
};
const own = (list, key) => (typeof key === 'string' && Object.hasOwn(list, key) ? list[key] : null);

/** Checks rules from outside: { match: 'all' or 'any', list: [{ field, op, value }] }. Never an empty list, because that could mean every tablet. */
export function cleanRules({ match, list } = {}) {
  if (!['all', 'any'].includes(match)) throw new HttpError(400, 'Choose whether all rules have to fit, or one of them');
  if (!Array.isArray(list) || !list.length || list.length > MAX_RULES) throw new HttpError(400, 'Add 1 to {max} rules', { params: { max: MAX_RULES } });
  return {
    match,
    list: list.map((r) => {
      const f = own(FIELDS, r?.field);
      if (!f || !own(f.ops, r.op)) throw new HttpError(400, 'Unknown rule');
      return { field: r.field, op: r.op, value: f.clean(r.value) };
    }),
  };
}

/** Whether a tablet fits. What it did not report yet never fits. Rules from a damaged backup fit nothing. */
export function fits(rules, d, now = Date.now()) {
  if (!Array.isArray(rules.list) || !rules.list.length) return false;
  const one = (r) => {
    const f = own(FIELDS, r?.field);
    const op = f && own(f.ops, r.op);
    return !!op && op(f.get(d), r.value, now);
  };
  return rules.match === 'any' ? rules.list.some(one) : rules.list.every(one);
}
