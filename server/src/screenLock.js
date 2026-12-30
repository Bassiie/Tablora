import { HttpError } from './errors.js';

/** Whoever sets a lock code from here has to be able to type it on the tablet, so only ASCII. */
export const lockCode = (v) => {
  if (typeof v !== 'string' || !/^[\x20-\x7e]{4,16}$/.test(v) || v !== v.trim()) throw new HttpError(400, 'The lock code must have 4 to 16 letters, digits or symbols');
  return v;
};

/** Before the lock code of tablet `d` is set or removed. The code itself is never stored here, and it does not wait in the queue. */
export function checkLockAction(d, config, action) {
  if (d.info.versionCode && !d.info.features?.includes('screenLock')) throw new HttpError(409, 'The MDM app is too old for the lock code. Update the app.');
  if (action === 'lock.clear') {
    if (config.lockComplexity !== 'none') throw new HttpError(409, 'The settings require a lock code. Change that under Screen lock first.');
    return;
  }
  if (config.kiosk) throw new HttpError(409, 'Turn off kiosk mode first. After a restart, a tablet with a lock code is unreachable until somebody enters the code.');
  if (d.secure === false) throw new HttpError(409, 'A lock code is only sent over https. Move the tablet to https first.');
}
