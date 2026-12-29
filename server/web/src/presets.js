/** Settings that a new profile can start with. Here they are without the browser, so the tests can check them with the server. */
export const SECURE_KIOSK = {
  kiosk: true, powerMenu: false, unlockMinutes: 15, unlockPersistent: false,
  blockDebugging: true, blockSafeBoot: true, blockFactoryReset: true, blockUsbTransfer: true, blockExternalMedia: true,
  blockInstall: true, blockUninstall: true, blockUnknownSources: true, blockTethering: true, blockAirplaneMode: true,
  complyKiosk: true, complySecure: true, complyDebugging: true, alertUnlocked: true, alertPinFails: true, alertCompliance: true,
};
