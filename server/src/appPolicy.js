import { HttpError } from './errors.js';

export const AGENT_PACKAGE = 'nl.tablora.agent';
const MAX = 200;
const MAX_BYTES = 64 * 1024;
const NAME = /^\w+(\.\w+)+$/;
const STATES = new Set(['grant', 'deny', 'ask']);
/** Android stores these texts as XML, which cannot hold other control characters. */
const clean = (v, max) => typeof v === 'string' && v.length <= max && !/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(v);
const VALUES = {
  bool: (v) => typeof v === 'boolean',
  int: (v) => Number.isInteger(v) && v >= -(2 ** 31) && v < 2 ** 31,
  string: (v) => clean(v, 10_000),
  list: (v) => Array.isArray(v) && v.length <= 100 && v.every((x) => clean(x, 1000)),
};
const bad = (message, params) => { throw new HttpError(400, message, { params }); };

/** What makes a rule unique; of two profiles with the same rule, the highest one wins. */
export const ruleKey = (r) => `${r.package} ${r.permission ?? r.key}`;

/** The checks that both lists share. Never puts a value in a message, because it can be a secret. */
function rules(list, fields, valid) {
  if (!Array.isArray(list)) return false;
  if (list.length > MAX) bad('At most {max} rules are possible', { max: MAX });
  for (const r of list) {
    if (!r || typeof r !== 'object' || Object.keys(r).sort().join() !== fields) return false;
    if (typeof r.package !== 'string' || r.package.length > 255 || !NAME.test(r.package)) bad('Invalid package name');
    if (r.package === AGENT_PACKAGE) bad('The permissions and settings of the MDM app itself cannot be changed');
    valid(r);
  }
  if (new Set(list.map(ruleKey)).size !== list.length) bad('The same rule is in the list twice');
  return true;
}

/** [{ package, permission, state }]; `ask` leaves it to the user, also if a lower profile says something else. */
export const validPermissions = (list) => rules(list, 'package,permission,state', (r) => {
  if (typeof r.permission !== 'string' || r.permission.length > 255 || !NAME.test(r.permission)) bad('Invalid name of a permission for {package}', { package: r.package });
  if (!STATES.has(r.state)) bad('Choose what happens with the permission {permission} of {package}', { package: r.package, permission: r.permission });
});

/** [{ package, key, type, value }] */
export const validSettings = (list) => rules(list, 'key,package,type,value', (r) => {
  if (!clean(r.key, 200) || !r.key.trim() || /[\r\n]/.test(r.key)) bad('Invalid name of a setting for {package}', { package: r.package });
  if (typeof r.type !== 'string' || !Object.hasOwn(VALUES, r.type) || !VALUES[r.type](r.value)) bad('Invalid value for the setting {key} of {package}', { package: r.package, key: r.key });
}) && (Buffer.byteLength(JSON.stringify(list)) <= MAX_BYTES || bad('The settings for apps are too large together'));

export const usesAppPolicy = (c) => c.permissionPolicy !== 'ask' || c.appPermissions.length > 0 || c.appSettings.length > 0;
