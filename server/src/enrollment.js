import QRCode from 'qrcode';
import { randomToken, safeEqual, sha256 } from './store.js';
import { AGENT_PACKAGE } from './devices.js';
import { HttpError } from './errors.js';
import { activeIds, checkIds, checkTogether, fallbackIds } from './profiles.js';
import { byRule, checkGroups } from './groups.js';

const X = 'android.app.extra.PROVISIONING_';

/**
 * Content of the QR code that the Android setup wizard scans after a factory reset. The app is often downloaded over http, where others in the
 * network can read the address. So that address holds `apkToken`, which is good for nothing else; `token` only goes to the app itself.
 */
export function qrPayload({ server, apkServer = server, pin, token, apkToken, cert, wifi }) {
  return {
    [`${X}DEVICE_ADMIN_COMPONENT_NAME`]: `${AGENT_PACKAGE}/${AGENT_PACKAGE}.AdminReceiver`,
    [`${X}DEVICE_ADMIN_SIGNATURE_CHECKSUM`]: cert,
    [`${X}DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION`]: `${apkServer}/enroll/${apkToken}/tablora.apk`,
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

const network = (wifi) => (wifi?.ssid ? [{ ssid: wifi.ssid, security: wifi.password ? 'wpa2' : 'open' }] : []);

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

  /** Whether the app may be downloaded with this token. Codes from older versions have one token for everything, until they expire. */
  mayDownload(token) {
    const old = this.valid(token);
    return (!!old && !old.apkToken) || this.list.some((e) => e.apkToken && safeEqual(e.apkToken, token) && e.expiresAt > Date.now() && e.uses < e.maxUses);
  }

  /** Drops codes that are used up or expired, along with the secrets in them. */
  purge() {
    const open = this.list.filter((e) => e.expiresAt > Date.now() && e.uses < e.maxUses);
    if (open.length === this.list.length) return;
    this.store.data.enrollments = open;
    this.store.flush();
  }

  /** The wifi network in an open code, in the form of a network in a profile. */
  network(id) {
    return network(this.list.find((e) => e.id === id)?.wifi);
  }

  /** For the web UI, without secrets. Codes from before 0.8.2 were not kept and cannot be shown again. */
  views() {
    this.purge();
    return this.list.map(({ tokenHash, token, apkToken, wifi, ...e }) => ({ ...e, canShow: !!token }));
  }

  /** The QR code of an open code. Made anew each time, so it fits the current certificate and address settings. */
  async show(id) {
    this.purge();
    const e = this.list.find((x) => x.id === id);
    if (!e) throw new HttpError(404, 'This code has expired or was already used');
    if (!e.token) throw new HttpError(409, 'This code cannot be shown again. Withdraw it and create a new one.');
    const { token, apkToken = token, server, wifi, name } = e;
    const { pin, httpUrl } = this.trusted(server);
    const cert = this.store.latest(AGENT_PACKAGE, true)?.cert;
    const qr = cert
      ? await QRCode.toString(JSON.stringify(qrPayload({ server, apkServer: pin ? httpUrl : server, pin, token, apkToken, cert, wifi })), { type: 'svg', errorCorrectionLevel: 'L', margin: 3 })
      : null;
    return { id, token, server, pin, name, qr, wifiPassword: !!wifi?.password };
  }

  trusted(url) {
    const r = this.trust(url);
    if (r.pin && !r.httpUrl) throw new HttpError(400, 'Also fill in the http address under Settings: Android downloads the app there');
    return r;
  }

  async create({ name, profileIds = fallbackIds(this.store), groups = [], hours = 24, maxUses = 1, server, wifi }, createdBy) {
    const url = String(server || '').replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s'"/]+$/.test(url)) throw new HttpError(400, 'Enter the address of the server, for example http://192.168.1.10:8080');
    if (/^https?:\/\/(localhost|127\.|\[::1\])/.test(url)) throw new HttpError(400, 'The tablet cannot reach "localhost"; enter the IP address of the server');
    checkIds(this.store, profileIds);
    const inGroups = checkGroups(this.store, groups);
    if (this.store.data.groups.some((g) => g.rules && inGroups.includes(g.id))) throw byRule();
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) throw new HttpError(400, 'Validity: 1 to 720 hours');
    if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 500) throw new HttpError(400, 'Number of tablets: 1 to 500');
    if (wifi?.ssid && (typeof wifi.ssid !== 'string' || wifi.ssid.length > 32 || String(wifi.password || '').length > 63)) throw new HttpError(400, 'Invalid wifi details');
    // Leaving the network of the QR code would cut off a tablet that was just set up.
    const { profiles } = this.store.data;
    const ids = activeIds(profiles, { profileIds, groups: inGroups });
    checkTogether(String(name || 'Tablet'), ids.map((id) => profiles.find((p) => p.id === id)), {}, network(wifi));

    this.trusted(url);
    this.purge();
    const token = randomToken();
    const e = {
      id: randomToken(6), tokenHash: sha256(token), name: String(name || '').trim().slice(0, 50) || 'Tablet',
      profileIds, groups: inGroups, maxUses, uses: 0, expiresAt: Date.now() + hours * 3600_000, createdBy,
      // Kept only as long as the code is open, to be able to show the QR code again.
      token, apkToken: randomToken(), server: url, ...(wifi?.ssid && { wifi: { ssid: wifi.ssid, password: String(wifi.password || ''), hidden: wifi.hidden === true, quoted: wifi.quoted === true } }),
    };
    this.list.push(e);
    this.store.flush();
    return this.show(e.id);
  }

  remove(id) {
    this.store.data.enrollments = this.list.filter((e) => e.id !== id);
    this.store.flush();
  }
}
