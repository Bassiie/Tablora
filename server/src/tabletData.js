/**
 * What a tablet says about itself. The rest of the server builds on these types, so a value of another type is left out here, once,
 * instead of being checked everywhere. Fields that are not known yet are kept if they are simple values: a newer app can send more.
 */
const LONG = 2000;
const MAX_FIELDS = 100;
const MAX_PACKAGES = 5000;

const text = (v) => (typeof v === 'string' ? v.slice(0, LONG) : undefined);
const bool = (v) => (typeof v === 'boolean' ? v : undefined);
const number = (v) => (Number.isFinite(v) ? v : undefined);
const simple = (v) => text(v) ?? bool(v) ?? number(v);
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const features = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, MAX_FIELDS).map((x) => x.slice(0, 60)) : undefined);
const packages = (v) => (isObject(v) ? Object.fromEntries(Object.entries(v).filter(([k, n]) => /^[\w.]{1,255}$/.test(k) && Number.isFinite(n)).slice(0, MAX_PACKAGES)) : undefined);

const kinds = (kind, keys) => keys.split(' ').map((k) => [k, kind]);
const INFO = new Map([
  ...kinds(text, 'manufacturer model android versionName webview patch keyLevel serial wifiMac imei device fingerprint'),
  ...kinds(number, 'versionCode sdk buildTime'),
  ...kinds(bool, 'deviceOwner remote files proximity adb usageAccess'),
  ['features', features], ['packages', packages],
]);
/** Whether the tablet can send its screen as video, or what is missing. */
const VIDEO = new Set(['ready', 'permission', 'asking', 'refused', 'failed', 'off']);
const STATE = new Map([
  ...kinds(text, 'motionError proximityError currentUrl ip videoError apn'),
  ...kinds(number, 'battery batteryTemp batteryVoltage brightness volume lostAt relockAt wifiRssi wifiSpeed wifiFrequency storageFree storageTotal ramFree ramTotal pendingUpdate uptime pinFails pinBlockedUntil'),
  ...kinds(bool, 'charging screen locked lostAlarm unlocked unlockedRemotely setupDone motion near black networkTrial lockSecure lockSufficient lockToken'),
  ['video', (v) => (VIDEO.has(v) ? v : undefined)],
  ['networkProblems', (v) => v], ['policyProblems', (v) => v], ['lockProblems', (v) => v], // always read through readProblems, which accepts anything
]);

const clean = (rules, data) => (isObject(data) ? Object.fromEntries(Object.entries(data).slice(0, MAX_FIELDS)
  .map(([k, v]) => [k.slice(0, 60), (rules.get(k) || simple)(v)]).filter(([, v]) => v !== undefined)) : {});

export const cleanInfo = (data) => clean(INFO, data);
export const cleanState = (data) => clean(STATE, data);
