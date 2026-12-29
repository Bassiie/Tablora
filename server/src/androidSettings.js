import { HttpError } from './errors.js';

const MAX = 100;
const NAME = /^[\w.:-]{1,100}$/;
const TABLES = new Set(['global', 'system']);
/** Tablora sets these itself, so a rule would fight with the setting in that module. */
const OWN = {
  screen_brightness_mode: 'Screen', screen_off_timeout: 'Screen', accelerometer_rotation: 'Screen', user_rotation: 'Screen',
  private_dns_mode: 'Network', private_dns_specifier: 'Network', wifi_device_owner_configs_lockdown: 'Network',
  http_proxy: 'Network', global_http_proxy_host: 'Network', global_http_proxy_port: 'Network', global_http_proxy_exclusion_list: 'Network', global_proxy_pac_url: 'Network',
};
/** Android would start its setup wizard, or wait for it. */
const NEVER = new Set(['device_provisioned']);
const bad = (message, params) => { throw new HttpError(400, message, { params }); };

/** What makes a rule unique; of two profiles with the same setting, the highest one wins. */
export const settingKey = (r) => `${r.table} ${r.name}`;

/** [{ table, name, value }] for the tables "global" and "system" of Android. Values are always texts there. */
export function validAndroidSettings(list) {
  if (!Array.isArray(list)) return false;
  if (list.length > MAX) bad('At most {max} rules are possible', { max: MAX });
  for (const r of list) {
    if (!r || typeof r !== 'object' || Object.keys(r).sort().join() !== 'name,table,value' || !TABLES.has(r.table)) return false;
    if (typeof r.name !== 'string' || !NAME.test(r.name)) bad('Invalid name of an Android setting');
    if (Object.hasOwn(OWN, r.name)) bad('Tablora sets {name} itself. Use the settings under {$module}', { name: r.name, $module: OWN[r.name] });
    if (NEVER.has(r.name)) bad('The Android setting {name} cannot be changed', { name: r.name });
    if (typeof r.value !== 'string' || r.value.length > 1000 || /[\0-\x1f]/.test(r.value)) bad('Invalid value for the Android setting {name}', { name: r.name });
  }
  if (new Set(list.map(settingKey)).size !== list.length) bad('The same rule is in the list twice');
  return true;
}
