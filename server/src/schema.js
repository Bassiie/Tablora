import { validAndroidSettings } from './androidSettings.js';
import { validPermissions, validSettings } from './appPolicy.js';
import { HttpError } from './errors.js';
import { RULE, covers } from './webrules.js';

/**
 * Single source of all tablet settings. The web UI builds its forms from it and the server validates input with it.
 * Keys and defaults must match Prefs in App.kt. Labels are English keys for the dictionaries in public/i18n.
 * `feature`: older versions of the app ignore this setting, unless they report that feature.
 */
const G = (group, fields) => fields.map((f) => ({ group, ...f }));
export const SCHEMA = [
  ...G('Browser', [
    { key: 'url', type: 'url', def: '', label: 'Start page', help: 'For example http://homeassistant.local:8123' },
    { key: 'zoom', type: 'int', def: 100, min: 25, max: 400, label: 'Zoom (%)' },
    { key: 'idleReturnSec', type: 'int', def: 0, min: 0, max: 86400, label: 'Return to the start screen after inactivity (seconds)', help: '0 is off. Also returns from other apps in the kiosk.' },
    { key: 'autoReloadMin', type: 'int', def: 0, min: 0, max: 10080, label: 'Reload the page periodically (minutes)', help: '0 is off' },
    { key: 'loadTimeoutSec', type: 'int', def: 20, min: 5, max: 300, label: 'Maximum load time (seconds)' },
    { key: 'retrySec', type: 'int', def: 10, min: 2, max: 600, label: 'Wait before retrying (seconds)' },
    { key: 'allowedHosts', type: 'hosts', def: [], label: 'Allowed websites', help: 'Host names, separated by commas. Empty allows everything; the start page is always allowed.' },
    { key: 'userAgent', type: 'text', def: '', max: 500, label: 'User agent', help: 'Empty uses the Android default' },
    { key: 'autoplay', type: 'bool', def: true, label: 'Play audio and video automatically' },
    { key: 'webCamera', type: 'bool', def: true, label: 'Start page may use the camera (https only)' },
    { key: 'webMicrophone', type: 'bool', def: true, label: 'Start page may use the microphone (https only)' },
  ]),
  ...G('Browser rules', [
    { key: 'allowedUrls', type: 'rules', def: [], label: 'Allowed web addresses', help: 'One per line, such as example.com or example.com/shop, subdomains included. If filled in, only these, "Allowed websites" and the start page open.' },
    { key: 'blockedUrls', type: 'rules', def: [], label: 'Blocked web addresses', help: 'Written in the same way. Blocking always wins. This is about opening pages, not about images, frames and scripts inside a page.' },
    { key: 'blockedMessage', type: 'text', def: '', max: 300, label: 'Message for a page that is not allowed', help: 'Empty shows the standard text' },
    { key: 'offlineMessage', type: 'text', def: '', max: 300, label: 'Message when a page cannot be reached', help: 'Empty shows the standard text with the reason' },
    { key: 'browserBar', type: 'choice', def: 'off', options: { off: 'Off', buttons: 'Buttons', address: 'Buttons and address' }, label: 'Bar with back, forward, reload and start screen', help: 'The address can be read, but not changed' },
    { key: 'pinchZoom', type: 'bool', def: false, label: 'Allow zooming with two fingers' },
    { key: 'webSelection', type: 'bool', def: true, label: 'Allow selecting text by pressing long' },
    { key: 'webDialogs', type: 'bool', def: true, label: 'Pages may show dialogs', help: 'When off, questions of a page are answered with Cancel' },
    { key: 'clearOnIdle', type: 'bool', def: false, label: 'Clear browsing data after inactivity', help: 'Clears cookies, logins, storage, cache and history. Uses the time under "Return to the start screen after inactivity", so that must not be 0.' },
    { key: 'clearAt', type: 'time', def: '', label: 'Clear browsing data daily at', help: 'Empty is off. The browser then returns to the start screen, also when someone is using it.' },
  ].map((f) => ({ ...f, feature: 'look' }))),
  ...G('Kiosk', [
    { key: 'kiosk', type: 'bool', def: false, label: 'Kiosk mode on' },
    { key: 'kioskMode', type: 'choice', def: 'page', options: { page: 'Start page only', launcher: 'Menu with several apps' }, label: 'Kiosk shows' },
    { key: 'allowedApps', type: 'packages', def: [], label: 'Apps in the kiosk', help: 'Package names, separated by commas. They appear in the menu in this order.' },
    { key: 'launcherLinks', type: 'links', def: [], label: 'Web pages in the menu', help: 'One per line: Name | https://address' },
    { key: 'launcherTitle', type: 'text', def: '', max: 60, label: 'Title above the menu' },
    { key: 'pin', type: 'pin', def: '', label: 'PIN for the admin menu', help: '4 to 12 digits. Empty follows the profiles; without a PIN there, every tablet has its own.' },
    { key: 'unlockTaps', type: 'int', def: 7, min: 3, max: 15, label: 'Number of taps that opens the admin menu' },
    { key: 'unlockCorner', type: 'choice', def: 'tl', options: { tl: 'Top left', tr: 'Top right', bl: 'Bottom left', br: 'Bottom right' }, label: 'Corner for the admin menu' },
    { key: 'unlockMinutes', type: 'int', def: 0, min: 0, max: 1440, label: 'Lock again after unlocking (minutes)', help: '0 never locks automatically' },
    { key: 'unlockPersistent', type: 'bool', def: false, label: 'Stay unlocked after a restart' },
    { key: 'showStatusBar', type: 'bool', def: false, label: 'Show status bar with clock and battery' },
    { key: 'powerMenu', type: 'bool', def: false, label: 'Allow the power menu' },
  ]),
  ...G('Look of the menu', [
    { key: 'menuBackground', type: 'color', def: '', label: 'Background colour', help: 'Only for the menu with several apps. Empty is dark.' },
    { key: 'menuImage', type: 'image', def: '', label: 'Background image', help: 'Fills the screen; the edges can fall off. The tablet needs the permission for file management.' },
    { key: 'menuLogo', type: 'image', def: '', label: 'Logo' },
    { key: 'menuText', type: 'text', def: '', max: 300, label: 'Text under the title' },
    { key: 'menuTextColor', type: 'color', def: '', label: 'Text colour', help: 'Empty chooses black or white, whichever is easier to read' },
    { key: 'menuIconSize', type: 'choice', def: 'normal', options: { small: 'Small', normal: 'Normal', large: 'Large' }, label: 'Size of the icons', help: 'Small fits several next to each other on a phone' },
    { key: 'menuClock', type: 'bool', def: false, label: 'Show the time and date' },
  ].map((f) => ({ ...f, feature: 'look' }))),
  ...G('Apps', [
    { key: 'requiredApps', type: 'packages', def: [], label: 'Apps to install and keep up to date', help: 'Package names of APKs that you uploaded under Updates & apps' },
    { key: 'removedApps', type: 'packages', def: [], label: 'Apps to uninstall', help: 'Package names. Apps that came with the tablet can only be hidden.' },
    { key: 'hiddenApps', type: 'packages', def: [], label: 'Apps to hide', help: 'Package names. Hidden apps cannot be started and keep their data.' },
    { key: 'autoUpdate', type: 'bool', def: false, label: 'Update the MDM app automatically' },
  ]),
  ...G('App permissions and app settings', [
    { key: 'permissionPolicy', type: 'choice', def: 'ask', options: { ask: 'Ask the user', grant: 'Always allow', deny: 'Always refuse' }, label: 'When an app asks for a permission', help: 'Applies to new questions from all apps without a rule below. Earlier answers stay.' },
    { key: 'appPermissions', type: 'appPermissions', def: [], label: 'Permissions per app' },
    { key: 'appSettings', type: 'appSettings', def: [], label: 'Settings of apps', help: 'For apps that can be set up by an organization. Everyone who may change settings sees these values, passwords included.' },
  ]),
  ...G('Screen', [
    { key: 'keepScreenOn', type: 'bool', def: true, label: 'Keep the screen on' },
    { key: 'screenTimeoutSec', type: 'int', def: 0, min: 0, max: 86400, label: 'Screen off after (seconds)', help: '0 keeps the setting of the tablet. Only works when "Keep the screen on" is off.' },
    { key: 'screenOnAt', type: 'time', def: '', label: 'Turn the screen on daily at', help: 'Empty is off' },
    { key: 'screenOffAt', type: 'time', def: '', label: 'Turn the screen off daily at', help: 'Empty is off' },
    { key: 'orientation', type: 'choice', def: 'auto', options: { auto: 'Automatic', landscape: 'Landscape', portrait: 'Portrait', landscapeFlip: 'Landscape, upside down', portraitFlip: 'Portrait, upside down' }, label: 'Orientation' },
    { key: 'autoBrightness', type: 'bool', def: false, label: 'Automatic brightness', help: 'Setting the brightness by hand only works when this is off' },
  ]),
  ...G('Screen lock', [
    { key: 'lockComplexity', type: 'choice', def: 'none', options: { none: 'No lock code required', low: 'Low: a pattern or any PIN', medium: 'Medium: a PIN of 4 digits without a simple sequence, or a password', high: 'High: a PIN of 8 digits without a simple sequence, or a password of 6 characters' }, label: 'Lock code', help: 'Not together with kiosk mode: after every restart, a tablet with a lock code is unreachable and without Tablora until somebody enters the code on the tablet' },
    { key: 'lockTimeoutSec', type: 'int', def: 0, min: 0, max: 86400, label: 'Lock after at most (seconds)', help: '0 is off; otherwise at least 10. Does nothing while Tablora itself keeps the screen on, see "Keep the screen on".' },
    { key: 'lockWipeFails', type: 'int', def: 0, min: 0, max: 100, label: 'Erase the tablet after this many wrong lock codes', help: 'Careful: anybody at the tablet, a child too, can then erase EVERYTHING on it by guessing. It cannot be undone. 0 is off; otherwise at least 5.' },
    { key: 'lockNoCamera', type: 'bool', def: false, label: 'No camera on the lock screen' },
    { key: 'lockNoNotifications', type: 'bool', def: false, label: 'No notifications on the lock screen' },
    { key: 'lockNoBiometrics', type: 'bool', def: false, label: 'Do not unlock with a fingerprint or face' },
    { key: 'lockNoTrust', type: 'bool', def: false, label: 'Do not stay unlocked with Smart Lock', help: 'For example near a trusted device or in a trusted place' },
  ].map((f) => ({ ...f, feature: 'screenLock' }))),
  ...G('Motion and proximity', [
    { key: 'motionEnabled', type: 'bool', def: false, label: 'Detect motion with the camera', help: 'The tablet compares the images itself; they are not stored or sent. Does not work when the camera is disabled.' },
    { key: 'motionWake', type: 'bool', def: true, label: 'Turn the screen on when the camera sees motion' },
    { key: 'proximityWake', type: 'bool', def: false, label: 'Turn the screen on by proximity (proximity sensor)', help: 'Reacts within a few centimetres, for example to a hand in front of the screen. Not every tablet has this sensor.' },
    { key: 'motionOffSec', type: 'int', def: 0, min: 0, max: 86400, label: 'Screen off without motion, proximity or touch (seconds)', help: '0 is off; otherwise at least 10. Works when the camera or the proximity sensor is on.' },
    { key: 'motionSensitivity', type: 'int', def: 60, min: 1, max: 100, label: 'Camera sensitivity (%)', help: 'Lower this if the screen turns on for no reason' },
    { key: 'motionCamera', type: 'choice', def: 'front', options: { front: 'Front', back: 'Back' }, label: 'Camera' },
    { key: 'motionFrom', type: 'time', def: '', label: 'Only wake from', help: 'Fill in both times, or leave them empty for the whole day' },
    { key: 'motionUntil', type: 'time', def: '', label: 'Only wake until' },
    { key: 'motionOnBattery', type: 'bool', def: false, label: 'Also use the camera without a charger', help: 'Uses a lot of battery' },
  ]),
  ...G('Remote management', [
    { key: 'remoteEnabled', type: 'bool', def: true, label: 'Allow remote screen' },
    { key: 'remoteNotice', type: 'bool', def: false, label: 'Show a notice on the tablet when someone is watching' },
    { key: 'remoteClipboard', type: 'bool', def: false, feature: 'clipboard', label: 'Allow the clipboard', help: 'Whoever may use the remote screen can then read and replace the text on the clipboard while watching' },
    { key: 'remoteQuality', type: 'int', def: 65, min: 20, max: 95, label: 'Image quality (%)', help: 'Only for separate images, not for video' },
    { key: 'remoteMaxSide', type: 'int', def: 1280, min: 480, max: 2560, label: 'Maximum image width (pixels)' },
    { key: 'remoteIntervalMs', type: 'int', def: 340, min: 340, max: 10000, label: 'Time between images (milliseconds)', help: 'Only for separate images, not for video' },
    { key: 'remoteVideo', type: 'bool', def: true, feature: 'screenVideo', label: 'Smooth video if possible', help: 'Otherwise about 3 separate images per second. Video needs a permission of Android, once; the Screen tab tells how.' },
    { key: 'remoteKbps', type: 'int', def: 4000, min: 300, max: 20000, feature: 'screenVideo', label: 'Maximum for video (kilobits per second)', help: 'A slow connection gets less by itself, and a screen without changes uses almost nothing' },
    { key: 'filesEnabled', type: 'bool', def: true, label: 'Allow file management' },
  ]),
  ...G('Location', [
    { key: 'locationEnabled', type: 'bool', def: false, label: 'Report the location of the tablet', help: 'Turns on location in Android as well. Only users with permission for it see where the tablet is. A lost tablet always reports its location.' },
    { key: 'locationIntervalMin', type: 'int', def: 15, min: 1, max: 1440, label: 'Report the location every (minutes)', help: 'More often uses more battery' },
  ]),
  ...G('Usage and mobile data', [
    { key: 'usageData', type: 'bool', def: false, label: 'Report data usage per app', help: 'How much every app sends and receives per day, over mobile data and wifi. Only users with permission for it see this. Tell whoever uses the tablet.' },
    { key: 'usageScreen', type: 'bool', def: false, label: 'Report screen time per app', help: 'How long every app is in front per day. This shows how somebody uses the tablet, so only turn it on if you need it and tell them. The tablet needs a permission for it, see the page of the tablet under Usage.' },
    { key: 'dataLimitMb', type: 'int', def: 0, min: 0, max: 100_000_000, label: 'Monthly limit for mobile data (MB)', help: '0 is off. The tablet counts by itself, which can differ from what the provider counts, so stay below your subscription. Works without the reports above.' },
    { key: 'dataLimitDay', type: 'int', def: 1, min: 1, max: 28, label: 'Day on which a new month of mobile data starts' },
    { key: 'dataWarnPercent', type: 'int', def: 80, min: 0, max: 99, label: 'Warn at (% of the limit)', help: '0 is off' },
    { key: 'dataLimitAction', type: 'choice', def: 'alert', options: { alert: 'Only send an alert', block: 'Block mobile data for apps' }, label: 'When the limit is reached', help: 'Blocking lasts until the new month, also without a connection to this server. It also applies to wifi that Android sees as metered, such as a hotspot. Tablora itself, with the web pages in the kiosk, keeps working and using data.' },
    { key: 'dataLimitExcept', type: 'packages', def: [], label: 'Apps that may always use mobile data', help: 'Package names, separated by commas. VPN apps are never blocked, because the tablet may need one to reach this server.' },
  ].map((f) => ({ ...f, feature: 'usage' }))),
  ...G('Logs of the tablet', [
    { key: 'securityLog', type: 'bool', def: false, label: 'Security log', help: 'Android then writes down what matters for security, such as failed attempts to unlock, USB debugging, started and installed apps, and certificates. Only users with permission for it see this. Tell whoever uses the tablet.' },
    { key: 'networkLog', type: 'bool', def: false, label: 'Network log', help: 'Which app looks up or connects to which address, added up per hour. Not what is sent. This shows which websites somebody visits, so only turn it on if you need it and tell them. Android shows a notification about it too.' },
  ].map((f) => ({ ...f, feature: 'logs' }))),
  ...G('Network', [
    { key: 'vpnPackage', type: 'package', def: '', label: 'VPN app that is always on', help: 'Package name. The VPN has to be set up in that app, which you can install under Apps. Empty is off.' },
    { key: 'vpnLockdown', type: 'bool', def: false, label: 'No network without the VPN', help: 'Except for Tablora itself, with the web pages in the kiosk. Otherwise you could not manage the tablet when the VPN does not work.' },
    { key: 'proxyMode', type: 'choice', def: 'none', options: { none: 'No proxy', host: 'Address and port', pac: 'Automatic, with a PAC file' }, label: 'Proxy', help: 'Applies to the start page and most apps, but an app may ignore it. Tablora itself connects to this server directly, and only tries the proxy if that fails.' },
    { key: 'proxyHost', type: 'host', def: '', label: 'Address of the proxy', help: 'Host name or IP address' },
    { key: 'proxyPort', type: 'int', def: 8080, min: 1, max: 65535, label: 'Port of the proxy' },
    { key: 'proxyExclude', type: 'wildcards', def: [], label: 'Not through the proxy', help: 'Host names, separated by commas, for example *.example.com. Only for a proxy with an address and port.' },
    { key: 'proxyPac', type: 'url', def: '', label: 'Address of the PAC file' },
    { key: 'wifiMinSecurity', type: 'choice', def: 'any', options: { any: 'Any network', personal: 'Networks with a password', enterprise: 'Networks with a business login (enterprise)' }, label: 'Lowest security of wifi', help: 'The tablet does not connect to a network that is less secure' },
    { key: 'wifiPolicy', type: 'choice', def: 'any', options: { any: 'All networks', allow: 'Only the networks below', deny: 'All except the networks below' }, label: 'Wifi networks the tablet may use' },
    { key: 'wifiSsids', type: 'ssids', def: [], label: 'Names of these wifi networks', help: 'One per line, with the same capitals. Do not forget the network that the tablet uses now.' },
    { key: 'wifiKeepOn', type: 'bool', def: false, label: 'Keep wifi on', help: 'Nobody can turn off wifi on the tablet' },
    { key: 'dnsMode', type: 'choice', def: 'default', options: { default: 'Tablet decides', automatic: 'Automatic', host: 'Use the server below' }, label: 'Private DNS', help: 'Encrypts looking up addresses' },
    { key: 'dnsHost', type: 'host', def: '', label: 'Private DNS server', help: 'Host name, for example dns.example.com. The server has to support DNS over TLS and also know the names in your own network.' },
  ]),
  ...G('Tablet', [
    { key: 'timeZone', type: 'zone', def: '', label: 'Time zone', help: 'For example Europe/Amsterdam. Empty lets the tablet choose.' },
    { key: 'speechLanguage', type: 'lang', def: 'en-US', label: 'Language for spoken text', help: 'For example en-US or nl-NL' },
    { key: 'stateIntervalSec', type: 'int', def: 60, min: 10, max: 3600, label: 'Refresh status every (seconds)' },
    { key: 'stayConnected', type: 'bool', def: true, label: 'Stay reachable with the screen off while charging' },
  ]),
  ...G('Android settings', [
    { key: 'androidSettings', type: 'androidSettings', def: [], feature: 'androidSettings', label: 'Global and system settings', help: 'Android keeps these settings under a name, such as global stay_on_while_plugged_in. Taking a line away puts back the old value.' },
  ]),
  ...G('Android updates', [
    { key: 'systemUpdates', type: 'choice', def: 'default', options: { default: 'Tablet decides', automatic: 'Install as soon as possible', windowed: 'Install within the time window', postpone: 'Postpone for 30 days' }, label: 'Android updates', help: 'The tablet restarts by itself when an update needs it' },
    { key: 'updateFrom', type: 'time', def: '02:00', required: true, label: 'Time window from' },
    { key: 'updateUntil', type: 'time', def: '05:00', required: true, label: 'Time window until' },
    { key: 'freezeFrom', type: 'monthday', def: '', label: 'No updates from (month-day)', help: 'Every year, for example 12-15. At most 90 days; empty is off.' },
    { key: 'freezeUntil', type: 'monthday', def: '', label: 'No updates until (month-day)' },
  ]),
  ...G('Compliance', [
    { key: 'complyEnabled', type: 'bool', def: true, label: 'Check compliance' },
    { key: 'complyAgent', type: 'bool', def: true, label: 'MDM app must be up to date' },
    { key: 'complyApps', type: 'bool', def: true, label: 'Apps, files, wifi, certificates and network settings must match the profile' },
    { key: 'complyPermissions', type: 'bool', def: true, label: 'Device Owner and permissions must be in order' },
    { key: 'complyKiosk', type: 'bool', def: true, label: 'Kiosk must be locked when it is on' },
    { key: 'complySecure', type: 'bool', def: false, label: 'Connection must be encrypted (https)' },
    { key: 'complyDebugging', type: 'bool', def: false, label: 'USB debugging must be off' },
    { key: 'complyLock', type: 'bool', def: false, feature: 'screenLock', label: 'Lock code must be as strong as required', help: 'The strength is chosen under Screen lock' },
    { key: 'complyAuthentic', type: 'bool', def: false, label: 'Tablet must be proven unmodified', help: 'The hardware has to prove that the bootloader is locked and Android is the one of the manufacturer. Not every tablet can do this, so look at Authenticity on the page of the tablet first. A system of your own, such as GrapheneOS, does not pass.' },
    { key: 'complyMinSdk', type: 'choice', def: 'any', options: { any: 'Any version', sdk33: 'Android 13', sdk34: 'Android 14', sdk35: 'Android 15', sdk36: 'Android 16' }, label: 'Oldest allowed Android version' },
    { key: 'complyPatchDays', type: 'int', def: 0, min: 0, max: 3650, label: 'Security patch at most this old (days)', help: '0 is off' },
    { key: 'complySeenDays', type: 'int', def: 7, min: 0, max: 365, label: 'Must have been online in the last (days)', help: '0 is off' },
  ]),
  ...G('Alerts', [
    { key: 'alertOfflineMin', type: 'int', def: 15, min: 0, max: 10080, label: 'Offline longer than (minutes)', help: '0 is off, below as well. Set up e-mail or a webhook under Settings.' },
    { key: 'alertBatteryLow', type: 'int', def: 20, min: 0, max: 90, label: 'Battery below (%) and not charging' },
    { key: 'alertBatteryTemp', type: 'int', def: 45, min: 0, max: 80, label: 'Battery warmer than (°C)' },
    { key: 'alertStorageFree', type: 'int', def: 5, min: 0, max: 50, label: 'Free storage below (%)' },
    { key: 'alertUnpluggedMin', type: 'int', def: 0, min: 0, max: 10080, label: 'Not charging longer than (minutes)' },
    { key: 'alertUpdateFailed', type: 'bool', def: true, label: 'Installation or update failed' },
    { key: 'alertPinFails', type: 'bool', def: true, feature: 'pinLimit', label: 'Wrong PIN entered 5 times or more' },
    { key: 'alertUnlocked', type: 'bool', def: false, label: 'Kiosk unlocked with the PIN' },
    { key: 'alertCertDays', type: 'int', def: 30, min: 0, max: 365, label: 'Client certificate expires within (days)' },
    { key: 'alertCompliance', type: 'bool', def: false, label: 'Tablet not compliant for more than 10 minutes' },
  ]),
  ...G('Restrictions', [
    { key: 'blockCamera', type: 'bool', def: false, label: 'Disable the camera for the whole tablet' },
    { key: 'blockUsbTransfer', type: 'bool', def: false, label: 'Block file transfer over USB' },
    { key: 'blockSafeBoot', type: 'bool', def: false, label: 'Block safe mode' },
    { key: 'blockFactoryReset', type: 'bool', def: false, label: 'Block factory reset from the settings' },
    { key: 'blockInstall', type: 'bool', def: false, label: 'Block installing apps by hand' },
    { key: 'blockWifiConfig', type: 'bool', def: false, label: 'Block changing wifi by hand' },
    { key: 'blockDebugging', type: 'bool', def: false, label: 'Block USB debugging', help: 'Setting up or repairing over USB is then no longer possible' },
    { key: 'blockUninstall', type: 'bool', def: false, label: 'Block uninstalling apps by hand', help: 'Apps to uninstall in the profile are still removed' },
    { key: 'blockUnknownSources', type: 'bool', def: false, label: 'Block installing apps from unknown sources', help: 'Does not apply to USB debugging or app stores. Apps from the profile are still installed.' },
    { key: 'blockMicrophone', type: 'bool', def: false, label: 'Mute the microphone for the whole tablet', help: 'Web pages and apps, voice control included, then hear nothing' },
    { key: 'blockBluetooth', type: 'bool', def: false, label: 'Turn off Bluetooth completely', help: 'Also disconnects keyboards, speakers and scanners. Afterwards Bluetooth may have to be turned on by hand.' },
    { key: 'blockBluetoothConfig', type: 'bool', def: false, label: 'Block changing Bluetooth settings', help: 'Bluetooth itself keeps working' },
    { key: 'blockTethering', type: 'bool', def: false, label: 'Block hotspot and tethering' },
    { key: 'blockMobileConfig', type: 'bool', def: false, label: 'Block changing mobile network settings', help: 'Check first that mobile data is on if the tablet depends on it' },
    { key: 'blockRoaming', type: 'bool', def: false, label: 'Block mobile data while roaming', help: 'A tablet without wifi then loses the connection to this server while roaming' },
    { key: 'blockAirplaneMode', type: 'bool', def: false, label: 'Block airplane mode' },
    { key: 'blockVpnConfig', type: 'bool', def: false, label: 'Block VPN connections and settings', help: 'Also stops a VPN that is in use. Do not turn this on if the tablet reaches this server through a VPN. The VPN app under Network keeps working.' },
    { key: 'blockExternalMedia', type: 'bool', def: false, label: 'Block SD cards and USB storage' },
    { key: 'blockAccounts', type: 'bool', def: false, feature: 'protection', label: 'Block adding and removing accounts', help: 'Such as a Google account' },
    { key: 'blockDateTime', type: 'bool', def: false, feature: 'protection', label: 'Block changing the date and time' },
    { key: 'blockLanguage', type: 'bool', def: false, feature: 'protection', label: 'Block changing the language' },
    { key: 'blockLocationConfig', type: 'bool', def: false, feature: 'protection', label: 'Block changing location settings' },
    { key: 'blockAppControl', type: 'bool', def: false, feature: 'protection', label: 'Block changing apps in the settings', help: 'Such as clearing data, forcing to stop and choosing default apps' },
    { key: 'blockCredentials', type: 'bool', def: false, feature: 'protection', label: 'Block changing certificates and keys', help: 'Certificates from the profile are still installed' },
    { key: 'blockWallpaper', type: 'bool', def: false, feature: 'protection', label: 'Block changing the wallpaper' },
    { key: 'blockPrinting', type: 'bool', def: false, feature: 'protection', label: 'Block printing' },
    { key: 'blockBluetoothSharing', type: 'bool', def: false, feature: 'protection', label: 'Block sending files over Bluetooth' },
    { key: 'blockScreenshots', type: 'bool', def: false, feature: 'protection', label: 'Block screenshots and recording the screen', help: 'They are allowed for as long as somebody watches the remote screen, because that is made of screenshots' },
    { key: 'blockNfc', type: 'bool', def: false, feature: 'protection', label: 'Turn off NFC completely', help: 'Needs Android 15 or newer' },
    { key: 'blockCalls', type: 'bool', def: false, feature: 'protection', label: 'Block making phone calls', help: 'Emergency calls keep working' },
    { key: 'blockSms', type: 'bool', def: false, feature: 'protection', label: 'Block text messages (SMS)' },
    { key: 'block2g', type: 'bool', def: false, feature: 'protection', label: 'Block 2G networks', help: 'Needs Android 14 or newer. Old mobile networks are easy to eavesdrop on.' },
  ]),
  ...G('Factory reset protection', [
    { key: 'frpMode', type: 'choice', def: 'default', options: { default: 'Android decides', accounts: 'Only the Google accounts below', off: 'Off' }, label: 'After a reset through the recovery menu, the tablet can be set up by', help: 'Needs Google Play Services. With accounts, a stolen tablet is of no use after a reset. Try it on one tablet first: without such an account you cannot use the tablet either.' },
    { key: 'frpAccounts', type: 'accounts', def: [], label: 'Ids of the Google accounts', help: 'The long number of an account, not the e-mail address, separated by commas. The guide tells how to find it.' },
  ].map((f) => ({ ...f, feature: 'protection' }))),
  ...G('Texts of Android', [
    { key: 'lockMessage', type: 'text', def: '', max: 200, label: 'Text on the lock screen', help: 'For example whose tablet this is. In kiosk mode there is no lock screen.' },
    { key: 'supportMessage', type: 'text', def: '', max: 200, label: 'Text when something is blocked', help: 'Android shows this when somebody tries to change a blocked setting' },
    { key: 'supportDetails', type: 'text', def: '', max: 1000, label: 'Longer text about the management', help: 'Android shows this in the settings, with the app that manages the tablet' },
  ].map((f) => ({ ...f, feature: 'protection' }))),
];

const FIELDS = new Map(SCHEMA.map((f) => [f.key, f]));
/** Settings that hold a list; several profiles add to them. */
export const LISTS = new Set(SCHEMA.filter((f) => Array.isArray(f.def)).map((f) => f.key));
export const DEFAULTS = Object.fromEntries(SCHEMA.map((f) => [f.key, f.def]));

const list = (re, max = 50) => (v) => Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && re.test(x));
const str = (re) => (v, f) => typeof v === 'string' && (v === '' ? !f.required : re.test(v));
const zoneOk = (v) => {
  try {
    return typeof v === 'string' && (v === '' || !!new Intl.DateTimeFormat('en', { timeZone: v }));
  } catch {
    return false;
  }
};
/** Day of a year without 29 February, or NaN. */
const dayOfYear = (v) => {
  const [m, d] = v.split('-').map(Number);
  const t = new Date(Date.UTC(2001, m - 1, d));
  return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? (t - Date.UTC(2001, 0, 1)) / 86400_000 : NaN;
};
/** Name of a wifi network. */
export const ssidOk = (v) => typeof v === 'string' && !!v && Buffer.byteLength(v) <= 32 && !/["\0-\x1f]/.test(v);
const TYPES = {
  bool: (v) => typeof v === 'boolean',
  int: (v, f) => Number.isInteger(v) && v >= f.min && v <= f.max,
  text: (v, f) => typeof v === 'string' && v.length <= f.max && !/[\r\n]/.test(v),
  choice: (v, f) => typeof v === 'string' && Object.hasOwn(f.options, v),
  url: str(/^https?:\/\/[^\s]{1,2000}$/i),
  pin: str(/^\d{4,12}$/),
  time: str(/^([01]\d|2[0-3]):[0-5]\d$/),
  monthday: (v) => typeof v === 'string' && (v === '' || (/^\d\d-\d\d$/.test(v) && !Number.isNaN(dayOfYear(v)))),
  lang: str(/^[a-z]{2,3}(-[A-Z]{2})?$/),
  zone: zoneOk,
  package: str(/^\w+(\.\w+)+$/),
  packages: list(/^\w+(\.\w+)+$/),
  accounts: list(/^\d{10,30}$/, 20),
  host: str(/^(?=.{1,253}$)[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i),
  wildcards: list(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i),
  ssids: (v) => Array.isArray(v) && v.length <= 50 && v.every(ssidOk),
  color: str(/^#[0-9a-f]{6}$/i),
  image: str(/^[\w-]{1,40}$/), // id of an uploaded file; see Resources.checkImages
  rules: list(RULE, 200),
  hosts: list(/^[a-z0-9.-]{1,253}$/i),
  appPermissions: validPermissions,
  appSettings: validSettings,
  androidSettings: validAndroidSettings,
  links: list(/^[^|\r\n]{1,40}\|\s*https?:\/\/[^\s|]{1,1000}$/i),
};

export function validateConfig(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new HttpError(400, 'Invalid settings');
  for (const [k, v] of Object.entries(patch)) {
    const f = FIELDS.get(k);
    if (!f) throw new HttpError(400, 'Unknown setting: {key}', { params: { key: k } });
    if (!TYPES[f.type](v, f)) throw new HttpError(400, 'Invalid value for "{$field}"', { params: { $field: f.label } });
  }
  return patch;
}

/** Rules that involve more than one setting; `c` is the complete configuration, `wifi` holds the networks that the tablet gets. */
export function validateCombination(c, wifi = []) {
  if (!c.freezeFrom !== !c.freezeUntil) throw new HttpError(400, 'Fill in both dates for the period without updates');
  // Android refuses longer periods.
  if (c.freezeFrom && (dayOfYear(c.freezeUntil) - dayOfYear(c.freezeFrom) + 365) % 365 >= 90) throw new HttpError(400, 'The period without updates can be at most 90 days');
  if (c.systemUpdates === 'windowed' && c.updateFrom === c.updateUntil) throw new HttpError(400, 'Start and end of the update window must differ');
  // The tablet would never leave the page that says so.
  const pages = [c.url, ...c.launcherLinks.map((l) => l.slice(l.indexOf('|') + 1).trim())].filter(Boolean);
  if (c.blockedUrls.some((r) => pages.some((p) => covers(r, p)))) throw new HttpError(400, 'A blocked web address covers the start page or a page in the menu');
  const both = c.requiredApps.find((p) => c.removedApps.includes(p) || c.hiddenApps.includes(p));
  if (both) throw new HttpError(400, '{package} cannot be both installed and removed or hidden', { params: { package: both } });
  if (c.vpnLockdown && !c.vpnPackage) throw new HttpError(400, 'Choose a VPN app, or allow the network without the VPN');
  if (c.vpnPackage && [...c.removedApps, ...c.hiddenApps].includes(c.vpnPackage)) throw new HttpError(400, 'VPN app {app} cannot be removed or hidden', { params: { app: c.vpnPackage } });
  if (c.proxyMode === 'host' && !c.proxyHost) throw new HttpError(400, 'Fill in the address of the proxy');
  if (c.proxyMode === 'pac' && !c.proxyPac) throw new HttpError(400, 'Fill in the address of the PAC file');
  if (c.dnsMode === 'host' && !c.dnsHost) throw new HttpError(400, 'Fill in the private DNS server');
  if (c.frpMode === 'accounts' && !c.frpAccounts.length) throw new HttpError(400, 'Fill in the ids of the Google accounts that may set up the tablet after a reset');
  if (c.wifiPolicy !== 'any' && !c.wifiSsids.length) throw new HttpError(400, 'Fill in the names of the wifi networks');
  if (c.kiosk && c.lockComplexity !== 'none') throw new HttpError(400, 'Kiosk mode and a required lock code do not go together: after a restart the tablet would be unreachable until somebody enters the code');
  if (c.lockWipeFails > 0 && c.lockWipeFails < 5) throw new HttpError(400, 'Erasing after wrong lock codes needs at least 5 attempts');
  // Android also applies these rules to the networks that we add.
  for (const { ssid, security } of wifi) {
    if (c.wifiPolicy !== 'any' && c.wifiSsids.includes(ssid) !== (c.wifiPolicy === 'allow')) throw new HttpError(400, 'Wifi network {ssid} is not allowed by the settings under Network', { params: { ssid } });
    if ((c.wifiMinSecurity === 'enterprise' && security !== 'enterprise') || (c.wifiMinSecurity === 'personal' && security === 'open')) throw new HttpError(400, 'Wifi network {ssid} is less secure than the settings under Network allow', { params: { ssid } });
  }
}
