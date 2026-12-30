import { isDeepStrictEqual } from 'node:util';
import { AGENT_PACKAGE, isNested, usesAppPolicy } from './appPolicy.js';
import { SCHEMA } from './schema.js';

const DAY = 86400_000;
const PROOF_DAYS = 30; // checks are weekly, so this leaves room for a tablet that was off or had a failure

/** What the hardware itself says about the tablet, see attestation.js. */
function authentic({ info, attestation: a }, fail, now) {
  if (!info.features?.includes('attestation')) return fail('Update the MDM app to check whether the tablet is unmodified');
  if (!a) return fail('It has not been checked yet whether the tablet is unmodified');
  if (a.status === 'custom') return fail('The tablet runs a system that is not from the manufacturer');
  if (a.status === 'modified') return fail('The bootloader is unlocked or Android was modified');
  if (a.status !== 'verified') return fail('Not proven that the tablet is unmodified: {$reason}', { $reason: a.reason?.msg });
  if (now - a.at > PROOF_DAYS * DAY) fail('The proof that the tablet is unmodified is older than {days} days', { days: PROOF_DAYS });
}

/** Problems as a tablet reports them. */
export const readProblems = (list) => (Array.isArray(list) ? list : []).slice(0, 20).map((x) => ({ msg: String(x?.msg ?? x).slice(0, 300), params: Object.fromEntries(Object.entries(x?.params || {}).map(([k, v]) => [k, String(v).slice(0, 300)])) }));

/** Compares the last known state of a tablet with the rules in its profiles. Returns what is wrong; null means not checked. */
export function compliance(d, c, store, online, profileIds = d.profileIds, now = Date.now()) {
  if (!c.complyEnabled) return null;
  const out = [];
  const fail = (msg, params) => out.push({ msg, ...(params && { params }) });
  const { info, state } = d;
  if (c.complySeenDays && !online && now - (d.lastSeen || d.enrolledAt || 0) > c.complySeenDays * DAY) fail('Not online for more than {days} days', { days: c.complySeenDays });
  if (!info.versionCode) return out.length ? out : null; // never connected, so nothing is known
  if (c.complyAgent) {
    const r = store.latest(AGENT_PACKAGE, true);
    if (r && r.versionCode > info.versionCode) fail('MDM app is outdated: {have}, available is {want}', { have: info.versionName, want: r.versionName });
  }
  if (c.complyPermissions) {
    if (!info.deviceOwner) fail('The app is not Device Owner');
    if (c.remoteEnabled && !info.remote) fail('Permission for the remote screen is missing');
    if (c.filesEnabled && !info.files) fail('Permission for file management is missing');
  }
  if (c.complyApps) {
    if (info.packages) {
      for (const p of c.requiredApps) {
        const want = store.latest(p, true);
        if (want?.parts && !(info.packages[p] >= want.versionCode) && !info.features?.includes('splitApks')) fail('The MDM app is too old for {package}, which consists of several APKs', { package: p });
        else if (!(p in info.packages)) fail(want ? 'App is missing: {package}' : 'App is missing and no APK was uploaded: {package}', { package: p });
        else if (want && want.versionCode > info.packages[p]) fail('App is outdated: {package}', { package: p });
      }
      for (const p of c.removedApps) if (p in info.packages) fail('Unwanted app is installed: {package}', { package: p });
    }
    if (!info.features?.includes('scripts') && store.data.profiles.some((p) => p.scripts?.length && profileIds.includes(p.id))) fail('The MDM app is too old for scripts');
    if (usesAppPolicy(c) && !info.features?.includes('appPolicy')) fail('The MDM app is too old for app permissions and app settings');
    else if (c.appSettings.some(isNested) && !info.features?.includes('nestedSettings')) fail('The MDM app is too old for settings of apps that consist of several parts');
    for (const x of d.sync?.problems || []) fail(x.msg, x.params);
    for (const x of [...readProblems(state.policyProblems), ...readProblems(state.lockProblems)]) fail(x.msg, x.params);
    if (info.features?.includes('network')) for (const x of readProblems(state.networkProblems)) fail(x.msg, x.params);
    else if (SCHEMA.some((f) => f.group === 'Network' && !isDeepStrictEqual(c[f.key], f.def))) fail('The MDM app is too old for the settings under Network. Update the app.');
  }
  if (c.complyKiosk && c.kiosk && state.locked === false) fail('The kiosk is not locked');
  if (c.complySecure && d.secure === false) fail('The connection is not encrypted');
  if (c.complyDebugging && info.adb) fail('USB debugging is on');
  if (c.complyLock && c.lockComplexity !== 'none') {
    if (!info.features?.includes('screenLock')) fail('The MDM app is too old for the settings under Screen lock. Update the app.');
    else if (state.lockSufficient === false) fail('The lock code is missing or too simple');
  }
  if (c.complyAuthentic) authentic(d, fail, now);
  if (c.complyMinSdk !== 'any' && info.sdk && info.sdk < Number(c.complyMinSdk.slice(3))) fail('Android version is too old: {have}', { have: info.android });
  if (c.complyPatchDays && info.patch && now - Date.parse(info.patch) > c.complyPatchDays * DAY) fail('Security patch is too old: {date}', { date: info.patch });
  return out;
}
