import net from 'node:net';
import { HttpError } from './errors.js';
import { LANGUAGES } from './i18n.js';
import { COMMANDS } from './mqtt.js';
import { isRange } from './network.js';

const DEFAULTS = {
  language: 'en', httpsUrl: '', httpUrl: '', names: [], require2fa: false, trustProxy: false, proxies: [], httpsOnly: false,
  mqtt: { enabled: false, host: '', port: 1883, tls: false, insecure: false, user: '', password: '', commands: Object.keys(COMMANDS) },
  smtp: { enabled: false, host: '', port: 587, security: 'starttls', insecure: false, user: '', password: '', from: '', to: [], recovery: true },
  webhook: { enabled: false, url: '', format: 'json', token: '', insecure: false, recovery: true },
  backup: { enabled: true, time: '03:30', keep: 14, passphrase: '', plain: false },
  location: { days: 30, map: false },
  attestation: { revocation: false },
  log: { days: 365 },
};
const GROUPS = ['mqtt', 'smtp', 'webhook', 'backup', 'location', 'attestation', 'log'];
const SECRETS = [['mqtt', 'password'], ['smtp', 'password'], ['webhook', 'token'], ['backup', 'passphrase']];

const text = (max) => (v) => typeof v === 'string' && v.length <= max && !/[\r\n]/.test(v);
const bool = (v) => typeof v === 'boolean';
const int = (a, b) => (v) => Number.isInteger(v) && v >= a && v <= b;
const mail = (v) => typeof v === 'string' && /^[^\s@<>,;"]+@[^\s@<>,;"]+$/.test(v) && v.length < 255;
const origin = (scheme) => (v) => v === '' || (typeof v === 'string' && new RegExp(`^${scheme}://[^\\s'"/?#@]+$`).test(v) && URL.canParse(v));
/** Without a name and password in it: those belong in the token, which is kept secret. */
const webAddress = (v) => v === '' || (typeof v === 'string' && v.length <= 2000 && /^https?:\/\/[^\s]+$/i.test(v) && URL.canParse(v) && !new URL(v).username && !new URL(v).password);
const RULES = {
  language: [(v) => LANGUAGES.includes(v), 'Language'],
  httpsUrl: [origin('https'), 'Address with https, for example https://192.168.1.10:8443'],
  httpUrl: [origin('http'), 'Address with http, for example http://192.168.1.10:8080'],
  names: [(v) => Array.isArray(v) && v.length <= 20 && v.every((x) => typeof x === 'string' && (net.isIP(x) || /^[a-z0-9]([a-z0-9.-]{0,250}[a-z0-9])?$/i.test(x))), 'Extra names'],
  require2fa: [bool, 'Two-factor authentication required'],
  trustProxy: [bool, 'Behind a reverse proxy'],
  proxies: [(v) => Array.isArray(v) && v.length <= 20 && v.every((x) => typeof x === 'string' && isRange(x)), 'Address of the proxy'],
  httpsOnly: [bool, 'Tablets over https only'],
  mqtt: {
    commands: [(v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && Object.hasOwn(COMMANDS, x)), 'What Home Assistant may do'],
    enabled: [bool, 'Home Assistant on'], port: [int(1, 65535), 'Port'], tls: [bool, 'Encrypted connection'], insecure: [bool, 'Certificate check'],
    host: [(v) => v === '' || (typeof v === 'string' && v.length <= 253 && (net.isIP(v) > 0 || /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/i.test(v))), 'Address of the MQTT broker'],
    user: [text(255), 'User name'], password: [text(500), 'Password'],
  },
  smtp: {
    enabled: [bool, 'E-mail on'], host: [text(253), 'SMTP server'], port: [int(1, 65535), 'Port'],
    security: [(v) => ['tls', 'starttls', 'none'].includes(v), 'Security'], insecure: [bool, 'Certificate check'],
    user: [text(255), 'User name'], password: [text(500), 'Password'], from: [(v) => v === '' || mail(v), 'Sender'],
    to: [(v) => Array.isArray(v) && v.length <= 20 && v.every(mail), 'Recipients'], recovery: [bool, 'Recovery messages'],
  },
  webhook: {
    enabled: [bool, 'Webhook on'], url: [webAddress, 'Address of the webhook'], format: [(v) => ['json', 'ntfy'].includes(v), 'Format'],
    token: [(v) => typeof v === 'string' && /^[\x21-\x7e]{0,500}$/.test(v), 'Token'], insecure: [bool, 'Certificate check'], recovery: [bool, 'Recovery messages'],
  },
  backup: {
    enabled: [bool, 'Daily backup'], time: [(v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v), 'Time'],
    plain: [bool, 'Without encryption'], keep: [int(1, 365), 'Number to keep'], passphrase: [(v) => v === '' || (text(200)(v) && v.length >= 8), 'Passphrase of at least 8 characters'],
  },
  location: { days: [int(1, 3650), 'Keep locations for (days)'], map: [bool, 'Show locations on a map'] },
  attestation: { revocation: [bool, 'Check for revoked keys'] },
  log: { days: [int(1, 3650), 'Keep the log for (days)'] },
};

function check(rules, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new HttpError(400, 'Invalid settings');
  for (const [k, v] of Object.entries(patch)) {
    if (!Object.hasOwn(rules, k)) throw new HttpError(400, 'Unknown setting: {key}', { params: { key: k } });
    const r = rules[k];
    if (!Array.isArray(r)) check(r, v);
    else if (!r[0](v)) throw new HttpError(400, 'Invalid value for "{$field}"', { params: { $field: r[1] } });
  }
}

/** Settings of the server itself (not of the tablets). */
export class Settings {
  constructor(store) {
    this.store = store;
  }

  get all() {
    const s = this.store.data.system || {};
    return { ...DEFAULTS, ...s, ...Object.fromEntries(GROUPS.map((g) => [g, { ...DEFAULTS[g], ...s[g] }])) };
  }

  /** Secrets never go back to the browser; only whether they are filled in. */
  view() {
    const s = structuredClone(this.all);
    for (const [g, k] of SECRETS) {
      s[g][`${k}Set`] = !!s[g][k];
      delete s[g][k];
    }
    return s;
  }

  merged(patch) {
    check(RULES, patch);
    const s = this.all;
    const next = { ...s, ...patch, ...Object.fromEntries(GROUPS.map((g) => [g, { ...s[g], ...patch[g] }])) };
    if (patch.backup?.passphrase) next.backup.plain = false;
    const moved = (g) => patch[g] && patch[g].password === undefined && s[g].password && (next[g].host !== s[g].host || next[g].port !== s[g].port);
    // Otherwise someone could have the stored password sent to a server of their own.
    if (moved('smtp')) throw new HttpError(400, 'Enter the SMTP password again for a different server');
    if (moved('mqtt')) throw new HttpError(400, 'Enter the MQTT password again for a different broker');
    const site = (x) => x.webhook.url && new URL(x.webhook.url).origin;
    if (patch.webhook && patch.webhook.token === undefined && s.webhook.token && site(next) !== site(s)) throw new HttpError(400, 'Enter the token of the webhook again for a different address');
    if (next.webhook.enabled && !next.webhook.url) throw new HttpError(400, 'Fill in the address of the webhook');
    if (next.mqtt.enabled && !next.mqtt.host) throw new HttpError(400, 'Fill in the address of the MQTT broker');
    if (next.smtp.enabled && !(next.smtp.host && next.smtp.from && next.smtp.to.length)) throw new HttpError(400, 'Fill in the server, the sender and at least one recipient');
    return next;
  }

  save(patch) {
    this.store.data.system = this.merged(patch);
    this.store.flush();
  }

  /** Names and addresses that belong in our own certificate. */
  certNames() {
    const { httpsUrl, httpUrl, names } = this.all;
    return [...[httpsUrl, httpUrl].filter(Boolean).map((u) => new URL(u).hostname.replace(/^\[|\]$/g, '')), ...names];
  }
}
