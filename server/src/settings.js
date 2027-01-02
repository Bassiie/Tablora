import net from 'node:net';
import { EVENTS } from './alerts.js';
import { HttpError } from './errors.js';
import { checkGroups } from './groups.js';
import { LANGUAGES } from './i18n.js';
import { isEmail } from './mail.js';
import { COMMANDS } from './mqtt.js';
import { isRanges } from './network.js';
import { isMultiTenant } from './oidc.js';
import { sha256 } from './store.js';

const DEFAULTS = {
  language: 'en', logo: '', httpsUrl: '', httpUrl: '', names: [], require2fa: false, force2fa: false, requireEmail: false, forgot: false, trustProxy: false, proxies: [], httpsOnly: false, adminNetworks: [],
  session: { hours: 168, idle: 0 }, unused: { days: 90 },
  mqtt: { enabled: false, host: '', port: 1883, tls: false, insecure: false, user: '', password: '', commands: Object.keys(COMMANDS) },
  smtp: { enabled: false, host: '', port: 587, security: 'starttls', insecure: false, user: '', password: '', from: '', to: [], recovery: true, skip: [] },
  webhook: { enabled: false, url: '', format: 'json', token: '', insecure: false, recovery: true, skip: [] },
  oidc: { enabled: false, name: 'OpenID Connect', issuer: '', clientId: '', clientSecret: '', scopes: 'openid profile email', only: false, create: false, claim: 'groups', rules: [] },
  backup: { enabled: true, time: '03:30', keep: 14, passphrase: '', plain: false },
  location: { days: 30, map: false },
  usage: { days: 90 },
  tabletLogs: { days: 30 },
  attestation: { revocation: false },
  log: { days: 365 },
  cooldown: { days: 0 },
  syslog: { enabled: false, host: '', port: 6514, protocol: 'tls', insecure: false, format: 'text', tablets: false },
};
/** What belongs to the whole server: only the main organization can change it. */
export const SERVER = ['httpsUrl', 'httpUrl', 'names', 'trustProxy', 'proxies', 'httpsOnly', 'force2fa'];
const GROUPS = ['session', 'unused', 'mqtt', 'smtp', 'webhook', 'oidc', 'backup', 'location', 'usage', 'tabletLogs', 'attestation', 'log', 'cooldown', 'syslog'];
const SECRETS = [['mqtt', 'password'], ['smtp', 'password'], ['webhook', 'token'], ['oidc', 'clientSecret'], ['backup', 'passphrase']];

const text = (max) => (v) => typeof v === 'string' && v.length <= max && !/[\r\n]/.test(v);
const bool = (v) => typeof v === 'boolean';
const int = (a, b) => (v) => Number.isInteger(v) && v >= a && v <= b;
const origin = (scheme) => (v) => v === '' || (typeof v === 'string' && new RegExp(`^${scheme}://[^\\s'"/?#@]+$`).test(v) && URL.canParse(v));
const hostName = (v) => v === '' || (typeof v === 'string' && v.length <= 253 && (net.isIP(v) > 0 || /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/i.test(v)));
/** Without a name and password in it: those belong in the token, which is kept secret. */
const webAddress = (v) => v === '' || (typeof v === 'string' && v.length <= 2000 && /^https?:\/\/[^\s]+$/i.test(v) && URL.canParse(v) && !new URL(v).username && !new URL(v).password);
/** The kinds of alerts that are not sent. What is not in the list is, so a kind that a later version adds starts turned on. */
const skip = [(v) => Array.isArray(v) && v.length <= EVENTS.length && v.every((x) => EVENTS.includes(x)), 'Which alerts are sent'];
/** An image as a data URL. The browser makes it small first. No SVG, because that can contain scripts. */
const image = (v) => v === '' || (typeof v === 'string' && v.length <= 200_000 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v));
/** In which other organizations a rule gives the role; only in the main one. */
const otherPlaces = (v) => v === 'all' || (Array.isArray(v) && v.length <= 1000 && v.every((x) => typeof x === 'string'));
/** For which value of the claim a new user gets which role and tablets. */
const loginRule = (r) => r && typeof r === 'object' && Object.keys(r).length === (r.organizations === undefined ? 4 : 5) && (r.organizations === undefined || otherPlaces(r.organizations)) && text(200)(r.value) && r.value !== '' && typeof r.role === 'string' && bool(r.all)
  && Array.isArray(r.groups) && r.groups.length <= 200 && r.groups.every((g) => typeof g === 'string');
const RULES = {
  language: [(v) => LANGUAGES.includes(v), 'Language'],
  logo: [image, 'Company logo'],
  httpsUrl: [origin('https'), 'Address with https, for example https://192.168.1.10:8443'],
  httpUrl: [origin('http'), 'Address with http, for example http://192.168.1.10:8080'],
  names: [(v) => Array.isArray(v) && v.length <= 20 && v.every((x) => typeof x === 'string' && (net.isIP(x) || /^[a-z0-9]([a-z0-9.-]{0,250}[a-z0-9])?$/i.test(x))), 'Extra names'],
  require2fa: [bool, 'Two-factor authentication required'],
  force2fa: [bool, 'Two-factor authentication required in all organizations'],
  requireEmail: [bool, 'E-mail address required'],
  forgot: [bool, 'Forgot password on the login page'],
  trustProxy: [bool, 'Behind a reverse proxy'],
  proxies: [isRanges, 'Address of the proxy'],
  httpsOnly: [bool, 'Tablets over https only'],
  adminNetworks: [isRanges, 'Addresses for administrators'],
  session: { hours: [int(1, 720), 'A login ends after'], idle: [(v) => v === 0 || int(5, 1440)(v), 'Log out without activity'] }, // idle in minutes, 0 is off
  unused: { days: [int(0, 3650), 'Alert about accounts that are not used for (days)'] }, // 0 is off
  mqtt: {
    commands: [(v) => Array.isArray(v) && v.every((x) => typeof x === 'string' && Object.hasOwn(COMMANDS, x)), 'What Home Assistant may do'],
    enabled: [bool, 'Home Assistant on'], port: [int(1, 65535), 'Port'], tls: [bool, 'Encrypted connection'], insecure: [bool, 'Certificate check'],
    host: [hostName, 'Address of the MQTT broker'],
    user: [text(255), 'User name'], password: [text(500), 'Password'],
  },
  smtp: {
    enabled: [bool, 'E-mail on'], host: [text(253), 'SMTP server'], port: [int(1, 65535), 'Port'],
    security: [(v) => ['tls', 'starttls', 'none'].includes(v), 'Security'], insecure: [bool, 'Certificate check'],
    user: [text(255), 'User name'], password: [text(500), 'Password'], from: [(v) => v === '' || isEmail(v), 'Sender'],
    to: [(v) => Array.isArray(v) && v.length <= 20 && v.every(isEmail), 'Recipients'], recovery: [bool, 'Recovery messages'], skip,
  },
  webhook: {
    enabled: [bool, 'Webhook on'], url: [webAddress, 'Address of the webhook'], format: [(v) => ['json', 'ntfy'].includes(v), 'Format'],
    token: [(v) => typeof v === 'string' && /^[\x21-\x7e]{0,500}$/.test(v), 'Token'], insecure: [bool, 'Certificate check'], recovery: [bool, 'Recovery messages'], skip,
  },
  oidc: {
    enabled: [bool, 'Log in through a provider'], name: [(v) => text(40)(v) && v.trim() !== '', 'Name on the button'],
    issuer: [(v) => v === '' || (webAddress(v) && /^https:/i.test(v) && !/[?#]/.test(v)), 'Address of the provider (issuer)'],
    clientId: [text(300), 'Client ID'], clientSecret: [text(500), 'Client secret'],
    scopes: [(v) => typeof v === 'string' && v.length <= 300 && /^[\x21\x23-\x5b\x5d-\x7e]+( [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(v) && v.split(' ').includes('openid'), 'Scopes'],
    only: [bool, 'Linked users only through the provider'], create: [bool, 'Create users automatically'],
    claim: [(v) => text(200)(v) && v.trim() !== '', 'Claim that decides'], rules: [(v) => Array.isArray(v) && v.length <= 50 && v.every(loginRule), 'Who gets what'],
  },
  backup: {
    enabled: [bool, 'Daily backup'], time: [(v) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v), 'Time'],
    plain: [bool, 'Without encryption'], keep: [int(1, 365), 'Number to keep'], passphrase: [(v) => v === '' || (text(200)(v) && v.length >= 8), 'Passphrase of at least 8 characters'],
  },
  location: { days: [int(1, 3650), 'Keep locations for (days)'], map: [bool, 'Show locations on a map'] },
  usage: { days: [int(1, 3650), 'Keep the usage of apps for (days)'] },
  tabletLogs: { days: [int(1, 3650), 'Keep the security log and network log of tablets for (days)'] },
  attestation: { revocation: [bool, 'Check for revoked keys'] },
  log: { days: [int(1, 3650), 'Keep the log for (days)'] },
  cooldown: { days: [int(0, 365), 'Cooldown (days)'] }, // 0 is off
  syslog: {
    enabled: [bool, 'Forward the log'], host: [hostName, 'Address of the syslog server'], port: [int(1, 65535), 'Port'], protocol: [(v) => ['tls', 'tcp', 'udp'].includes(v), 'Connection'],
    insecure: [bool, 'Certificate check'], format: [(v) => ['text', 'json'].includes(v), 'Format'], tablets: [bool, 'Also the security log and network log of tablets'],
  },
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
  /** `organization` is only there for another organization than the main one; that follows the server in SERVER. */
  constructor(store, organization = null) {
    Object.assign(this, { store, organization });
  }

  /** For a backup that somebody else can have made: leaves out what would be refused here. */
  static clean(system) {
    const ok = (rules, patch) => {
      try {
        check(rules, patch);
        return true;
      } catch {
        return false;
      }
    };
    const list = (rules, all) => Object.fromEntries(Object.entries(all && typeof all === 'object' ? all : {}).filter(([k, v]) => ok(rules, { [k]: v })));
    return Object.fromEntries(Object.entries(system && typeof system === 'object' ? system : {}).filter(([k]) => Object.hasOwn(RULES, k) && !SERVER.includes(k))
      .map(([k, v]) => (GROUPS.includes(k) ? [k, list(RULES[k], v)] : [k, v])).filter(([k, v]) => ok(RULES, { [k]: v })));
  }

  /** The address of the web UI for in an e-mail, or empty if it is not known. */
  get page() {
    const { httpsUrl, httpUrl } = this.all;
    const url = httpsUrl || httpUrl;
    return url && `${url}${this.organization?.path ?? ''}`;
  }

  get all() {
    const s = this.store.data.system || {};
    return { ...DEFAULTS, ...s, ...Object.fromEntries(GROUPS.map((g) => [g, { ...DEFAULTS[g], ...s[g] }])), ...this.organization?.server };
  }

  /** Changes with the logo of the company, or null without one. */
  get logoId() {
    const { logo } = this.all;
    return logo ? sha256(logo).slice(0, 16) : null;
  }

  /** Secrets never go back to the browser; only whether they are filled in. */
  view() {
    const s = structuredClone(this.all);
    for (const [g, k] of SECRETS) {
      s[g][`${k}Set`] = !!s[g][k];
      delete s[g][k];
    }
    // Which proxy and which other names the server has is none of their business.
    if (this.organization) for (const k of ['names', 'proxies', 'trustProxy']) delete s[k];
    return s;
  }

  merged(patch) {
    check(RULES, patch);
    if (this.organization && SERVER.some((k) => Object.hasOwn(patch, k))) throw new HttpError(403, 'Only the administrators of the server can change this');
    const s = this.all;
    const next = { ...s, ...patch, ...Object.fromEntries(GROUPS.map((g) => [g, { ...s[g], ...patch[g] }])) };
    if (patch.backup?.passphrase) next.backup.plain = false;
    const moved = (g) => patch[g] && patch[g].password === undefined && s[g].password && (next[g].host !== s[g].host || next[g].port !== s[g].port);
    // Otherwise someone could have the stored password sent to a server of their own.
    if (moved('smtp')) throw new HttpError(400, 'Enter the SMTP password again for a different server');
    if (moved('mqtt')) throw new HttpError(400, 'Enter the MQTT password again for a different broker');
    const site = (x) => x.webhook.url && new URL(x.webhook.url).origin;
    if (patch.webhook && patch.webhook.token === undefined && s.webhook.token && site(next) !== site(s)) throw new HttpError(400, 'Enter the token of the webhook again for a different address');
    if (patch.oidc && patch.oidc.clientSecret === undefined && s.oidc.clientSecret && next.oidc.issuer !== s.oidc.issuer) throw new HttpError(400, 'Enter the client secret again for a different provider');
    if (next.oidc.issuer && isMultiTenant(next.oidc.issuer)) throw new HttpError(400, 'This address lets in accounts of every organization. Use the one with the ID of your own tenant: https://login.microsoftonline.com/<tenant ID>/v2.0');
    if (next.oidc.enabled && !(next.oidc.issuer && next.oidc.clientId)) throw new HttpError(400, 'Fill in the address of the provider and the client ID');
    if (next.oidc.enabled && !next.httpsUrl) throw new HttpError(400, 'Logging in through a provider needs the https address of this server. Fill it in under Settings first');
    for (const r of patch.oidc?.rules || []) {
      if (!this.store.data.roles.some((x) => x.id === r.role)) throw new HttpError(400, 'Role not found');
      checkGroups(this.store, r.groups);
      if (r.organizations !== undefined && this.organization) throw new HttpError(403, 'Only the administrators of the server can change this');
      if (Array.isArray(r.organizations) && !r.organizations.every((id) => this.store.data.organizations?.some((x) => x.id === id))) throw new HttpError(400, 'Organization not found');
    }
    if (patch.forgot && !next.smtp.enabled) throw new HttpError(400, 'Set up e-mail under Settings > Alerts first');
    // The link never uses the address of a request: whoever sends that chooses what is in it.
    if (patch.forgot && !next.httpsUrl && !next.httpUrl) throw new HttpError(400, 'Fill in the address of this server first');
    if (next.webhook.enabled && !next.webhook.url) throw new HttpError(400, 'Fill in the address of the webhook');
    if (next.syslog.enabled && !next.syslog.host) throw new HttpError(400, 'Fill in the address of the syslog server');
    if (next.mqtt.enabled && !next.mqtt.host) throw new HttpError(400, 'Fill in the address of the MQTT broker');
    if (next.smtp.enabled && !(next.smtp.host && next.smtp.from && next.smtp.to.length)) throw new HttpError(400, 'Fill in the server, the sender and at least one recipient');
    return next;
  }

  save(patch) {
    const next = this.merged(patch);
    if (this.organization) for (const k of SERVER) delete next[k];
    this.store.data.system = next;
    this.store.flush();
  }

  /** Names and addresses that belong in our own certificate. */
  certNames() {
    const { httpsUrl, httpUrl, names } = this.all;
    return [...[httpsUrl, httpUrl].filter(Boolean).map((u) => new URL(u).hostname.replace(/^\[|\]$/g, '')), ...names];
  }
}
