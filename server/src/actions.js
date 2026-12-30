import { HttpError } from './errors.js';
import { lockCode } from './screenLock.js';

const pct = (v) => {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n) || n < 0 || n > 100) throw new HttpError(400, 'Value must be between 0 and 100');
  return n;
};
const text = (v) => {
  if (typeof v !== 'string' || !v.trim()) throw new HttpError(400, 'Text is missing');
  return v.slice(0, 1000);
};
/** Required, so that a remote unlock always ends by itself. */
const minutes = (v) => {
  if (!Number.isInteger(v) || v < 1 || v > 1440) throw new HttpError(400, 'Choose a time from 1 to 1440 minutes');
  return v;
};
const pkg = (v) => {
  if (!/^[\w.]+$/.test(v || '')) throw new HttpError(400, 'Invalid package name');
  return v;
};
const clip = (v) => {
  if (typeof v !== 'string' || !v || v.length > 50_000) throw new HttpError(400, 'Enter a text of at most {max} characters', { params: { max: 50000 } });
  return v;
};
const httpUrl = (v) => {
  if (!/^https?:\/\/\S+$/i.test(v || '')) throw new HttpError(400, 'Only http(s) addresses are allowed');
  return v;
};

/** The only commands the web UI and Home Assistant can give: [required permission, arguments]. */
const none = () => ({});
export const ACTIONS = {
  reload: ['control', none],
  home: ['control', none],
  screen: ['control', (a) => ({ on: a.on === true })],
  'screen.black': ['remote', (a) => ({ on: a.on === true })], // only while someone is watching
  'screen.video': ['remote', none], // Android asks whoever is at the tablet
  'clipboard.get': ['remote', none],
  'clipboard.set': ['remote', (a) => ({ text: clip(a.text) })],
  brightness: ['control', (a) => ({ value: pct(a.value) })],
  volume: ['control', (a) => ({ value: pct(a.value) })],
  speak: ['control', (a) => ({ text: text(a.text) })],
  message: ['control', (a) => ({ text: text(a.text), top: a.top === true })], // top: over everything, instead of a notification
  reboot: ['control', none],
  lock: ['control', none],
  'lock.code': ['admin', (a) => ({ code: lockCode(a.code) })],
  'lock.clear': ['admin', none],
  locate: ['control', none], // the position arrives separately, for users who may see it
  usage: ['usage', none], // the same
  loadUrl: ['config', (a) => ({ url: httpUrl(a.url) })],
  clearWebData: ['config', none],
  relock: ['config', none],
  unlock: ['config', (a) => ({ minutes: minutes(a.minutes) })],
  releaseOwner: ['admin', none],
  wipe: ['admin', none],
  diagnostics: ['config', none],
  'apps.list': ['apps', none],
  'apps.describe': ['config', (a) => (a.package === undefined ? {} : { package: pkg(a.package) })],
  'apps.open': ['apps', (a) => ({ package: pkg(a.package) })],
  'apps.uninstall': ['apps', (a) => ({ package: pkg(a.package) })],
  'fs.list': ['files', (a) => ({ path: String(a.path || '') })],
  'fs.mkdir': ['files', (a) => ({ path: text(a.path) })],
  'fs.delete': ['files', (a) => ({ path: text(a.path) })],
  'fs.rename': ['files', (a) => ({ path: text(a.path), to: text(a.to) })],
};
export const QUIET = new Set(['apps.list', 'apps.describe', 'fs.list', 'diagnostics']); // read only, not in the log

const TIMEOUTS = { diagnostics: 45000, locate: 50000, usage: 60000, 'lock.code': 30000, 'lock.clear': 30000, 'apps.describe': 30000 };

export function actionPermission(action) {
  if (!Object.hasOwn(ACTIONS, action)) throw new HttpError(400, 'Unknown command');
  return ACTIONS[action][0];
}

/** Checks the arguments, also before a command goes into the queue. */
export const actionArgs = (action, args) => ACTIONS[action][1](args || {});

export function runAction(devices, id, action, args = {}) {
  actionPermission(action);
  return devices.send(id, action, actionArgs(action, args), TIMEOUTS[action]);
}
