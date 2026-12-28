import QRCode from 'qrcode';
import { randomToken, sha256 } from './store.js';
import { AGENT_PACKAGE } from './devices.js';
import { HttpError } from './errors.js';
import { checkIds, checkTogether } from './profiles.js';

const X = 'android.app.extra.PROVISIONING_';

/** Content of the QR code that the Android setup wizard scans after a factory reset. */
export function qrPayload({ server, apkServer = server, pin, token, cert, wifi }) {
  return {
    [`${X}DEVICE_ADMIN_COMPONENT_NAME`]: `${AGENT_PACKAGE}/${AGENT_PACKAGE}.AdminReceiver`,
    [`${X}DEVICE_ADMIN_SIGNATURE_CHECKSUM`]: cert,
    [`${X}DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION`]: `${apkServer}/enroll/${token}/tablora.apk`,
    [`${X}LEAVE_ALL_SYSTEM_APPS_ENABLED`]: true,
    ...(wifi?.ssid && {
      // Some devices expect quotes around the name, Google's wizard does not.
      [`${X}WIFI_SSID`]: wifi.quoted === true ? `"${wifi.ssid}"` : wifi.ssid,
      [`${X}WIFI_HIDDEN`]: wifi.hidden === true,
      [`${X}WIFI_SECURITY_TYPE`]: wifi.password ? 'WPA' : 'NONE',
      ...(wifi.password && { [`${X}WIFI_PASSWORD`]: wifi.password }),
    }),
    [`${X}ADMIN_EXTRAS_BUNDLE`]: { server, token, ...(pin && { pin }) },
  };
}

export class Enrollments {
  /** `trust(url)` returns the fingerprint and the http address if that address uses our own certificate. */
  constructor(store, trust = () => ({})) {
    this.store = store;
    this.trust = trust;
  }

  get list() {
    return this.store.data.enrollments;
  }

  valid(token) {
    const h = sha256(String(token || ''));
    return this.list.find((e) => e.tokenHash === h && e.expiresAt > Date.now() && e.uses < e.maxUses);
  }

  views() {
    return this.list.filter((e) => e.expiresAt > Date.now() && e.uses < e.maxUses).map(({ tokenHash, ...e }) => e);
  }

  async create({ name, profileIds = ['default'], hours = 24, maxUses = 1, server, wifi }, createdBy) {
    const url = String(server || '').replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s'"/]+$/.test(url)) throw new HttpError(400, 'Enter the address of the server, for example http://192.168.1.10:8080');
    if (/^https?:\/\/(localhost|127\.|\[::1\])/.test(url)) throw new HttpError(400, 'The tablet cannot reach "localhost"; enter the IP address of the server');
    checkIds(this.store, profileIds);
    checkTogether(String(name || 'Tablet'), profileIds.map((id) => this.store.data.profiles.find((p) => p.id === id)));
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw new HttpError(400, 'Validity: 1 to 720 hours');
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 500) throw new HttpError(400, 'Number of tablets: 1 to 500');
    if (wifi?.ssid && (typeof wifi.ssid !== 'string' || wifi.ssid.length > 32 || String(wifi.password || '').length > 63)) throw new HttpError(400, 'Invalid wifi details');

    const { pin, httpUrl } = this.trust(url);
    if (pin && !httpUrl) throw new HttpError(400, 'Also fill in the http address under Settings: Android downloads the app there');
    const token = randomToken();
    const now = Date.now();
    this.store.data.enrollments = this.list.filter((e) => e.expiresAt > now && e.uses < e.maxUses);
    const e = {
      id: randomToken(6), tokenHash: sha256(token), name: String(name || '').trim().slice(0, 50) || 'Tablet',
      profileIds, maxUses, uses: 0, expiresAt: now + hours * 3600_000, createdBy,
    };
    this.list.push(e);
    this.store.flush();
    // The wifi password only ends up in the QR code and is not stored.
    const cert = this.store.latest(AGENT_PACKAGE, true)?.cert;
    const qr = cert
      ? await QRCode.toString(JSON.stringify(qrPayload({ server: url, apkServer: pin ? httpUrl : url, pin, token, cert, wifi })), { type: 'svg', errorCorrectionLevel: 'L', margin: 3 })
      : null;
    return { id: e.id, token, server: url, pin, name: e.name, qr };
  }

  remove(id) {
    this.store.data.enrollments = this.list.filter((e) => e.id !== id);
    this.store.flush();
  }
}
