/** Texts of the alerts without the browser, so the tests can compare them with the server. */
import { msg } from './i18n.js';
import { PROBLEMS } from './workflows.js';

/** What happens on the server, and is not about the limits of a tablet. `main`: only the main organization gets it. */
export const NOTICES = {
  workflow: { label: msg('A workflow sends an alert') },
  wipe: { label: msg('A factory reset did not succeed or was cancelled') },
  rollout: { label: msg('A rollout starts, finishes or is paused') },
  source: { label: msg('A source has a new version of an app, or keeps failing') },
  login: { label: msg('Too many failed logins or wrong API tokens') },
  token: { label: msg('An API token ends soon') },
  unused: { label: msg('An account has not been used for a long time') },
  backup: { label: msg('The daily backup failed') },
  ending: { label: msg('An organization reaches its end date') },
  quota: { label: msg('The storage of an organization is almost full') },
  certificate: { label: msg('The certificate of the server expires soon'), main: true },
  standby: { label: msg('The standby server takes over or cannot be reached'), main: true },
};

/** Whether Tablora watches for this problem on a tablet with these settings. */
export const watches = (kind, config) => !!config?.[PROBLEMS[kind][2]] && (kind !== 'dataWarning' || !!config.dataLimitMb);
