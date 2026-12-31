/** Texts of the workflows without the browser, so the tests can compare them with the server. */
import { msg } from './i18n.js';

/** Problems that can start a workflow: [when it begins, when it is over, setting that turns it on]. */
export const PROBLEMS = {
  offline: [msg('The tablet goes offline'), msg('The tablet is online again'), 'alertOfflineMin'],
  battery: [msg('The battery is almost empty'), msg('The battery is fine again'), 'alertBatteryLow'],
  unplugged: [msg('The tablet has not been charging for a while'), msg('The tablet is charging again'), 'alertUnpluggedMin'],
  temp: [msg('The battery is too warm'), msg('The battery has cooled down'), 'alertBatteryTemp'],
  storage: [msg('The storage is almost full'), msg('There is enough free storage again'), 'alertStorageFree'],
  compliance: [msg('The tablet is not compliant'), msg('The tablet is compliant again'), 'alertCompliance'],
  unlocked: [msg('The kiosk is unlocked with the PIN'), msg('The kiosk is locked again'), 'alertUnlocked'],
  pin: [msg('A wrong PIN is entered 5 times or more'), msg('The right PIN was entered'), 'alertPinFails'],
  clientCertificate: [msg('A client certificate expires soon'), msg('The client certificates are valid again'), 'alertCertDays'],
  dataWarning: [msg('The warning for mobile data is reached'), msg('Mobile data is below the warning again'), 'dataWarnPercent'],
  dataLimit: [msg('The monthly limit for mobile data is reached'), msg('Mobile data is below the limit again'), 'dataLimitMb'],
  update: [msg('Installing an app fails'), msg('The failed app is installed after all'), 'alertUpdateFailed'],
};

/** Crossing the edge of an area can start a workflow as well. */
export const CROSSINGS = { enter: msg('The tablet enters an area'), leave: msg('The tablet leaves an area') };

/** Also a start, without a setting that turns it on. */
export const RESTART = msg('The tablet has restarted');

/** Units for a workflow that repeats: [minutes, name]. */
export const UNITS = [[1, msg('minutes')], [60, msg('hours')], [1440, msg('days')]];

/** Actions in the order of the list. `online`: a tablet that is offline cannot do this, and it does not wait either. */
export const STEPS = {
  message: { label: msg('Show message') },
  speak: { label: msg('Speak text'), online: true },
  screenOn: { label: msg('Screen on'), online: true },
  screenOff: { label: msg('Screen off'), online: true },
  reload: { label: msg('Reload page'), online: true },
  appOpen: { label: msg('Start app'), online: true },
  volume: { label: msg('Change volume') },
  brightness: { label: msg('Change brightness') },
  profileAdd: { label: msg('Add profile') },
  profileRemove: { label: msg('Remove profile') },
  lost: { label: msg('Turn on lost mode') },
  alert: { label: msg('Send an alert') },
  reboot: { label: msg('Restart tablet'), online: true },
};
