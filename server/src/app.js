import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';
import { Store, randomToken } from './store.js';
import { Auth, Limiter, NO_INVITE, PERMISSIONS, permissionsOf } from './auth.js';
import { AGENT_PACKAGE, Devices } from './devices.js';
import { writer } from './disk.js';
import { Enrollments } from './enrollment.js';
import { Invitations } from './invitations.js';
import { Notices } from './notices.js';
import { HttpError } from './errors.js';
import { AccessReview } from './accessReview.js';
import { Accounts } from './accounts.js';
import { Events } from './events.js';
import { readRelease } from './bundle.js';
import { SCHEMA } from './schema.js';
import { Settings } from './settings.js';
import { Tls } from './tls.js';
import { Backups } from './backup.js';
import { Alerts, Mailer, Webhook } from './alerts.js';
import { QUIET, actionArgs, actionPermission, runAction } from './actions.js';
import { ONCE, QUEUEABLE, Queue } from './queue.js';
import { Rollouts } from './rollouts.js';
import { Software } from './software.js';
import { AppSources, OFFICIAL_CERT } from './appSources.js';
import { Syslog } from './syslog.js';
import { SystemUpdates } from './systemUpdates.js';
import { Resources } from './resources.js';
import { History } from './history.js';
import { Locations } from './locations.js';
import { TabletLogs } from './tabletLogs.js';
import { Usage, isDay } from './usage.js';
import { Groups } from './groups.js';
import { Metrics, SOURCES } from './metrics.js';
import { Reports } from './reports.js';
import { Router } from './router.js';
import { Scripts } from './scripts.js';
import { Workflows } from './workflows.js';
import { Areas } from './areas.js';
import { checkLockAction } from './screenLock.js';
import { Attestation } from './attestation.js';
import { LANGUAGES, translate } from './i18n.js';
import { COMMANDS, HomeAssistant, baseOf, testMqtt } from './mqtt.js';
import { forwardedHttps, fromLocalNetwork, inRanges, suggestRange } from './network.js';
import { FLOW, Oidc, flowId } from './oidc.js';
import { Organizations, pathOf } from './organizations.js';
import { Outbound } from './outbound.js';
import { Tokens } from './tokens.js';
import { Vault } from './vault.js';
import { csp, webui } from './webui.js';

export const { version: VERSION } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url)));
const TRANSFER_WAIT = 20000;
const TRANSFER_MAX = 60 * 60 * 1000;
/** Lines of the log per page. */
const LINES = 300;
const HTTPS_ONLY = 'This server only accepts tablets over https';
const FORWARDED = ['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host'];
const INPUTS = new Set(['input.tap', 'input.path', 'input.down', 'input.move', 'input.up', 'input.key', 'input.text']);

const NOT_HERE = 'Administrators cannot log in from this address';
const SERVER_ONLY = 'Only for users who manage the server';
/** How a user wants to see the table of tablets: { columns: [names], sort: [name, 'asc' or 'desc'] or null }, or null for the standard. */
const validGrid = (grid) => {
  const name = (x) => typeof x === 'string' && /^[\w:-]{1,60}$/.test(x);
  return grid === null || (Array.isArray(grid.columns) && grid.columns.length <= 150 && grid.columns.every(name)
    && (grid.sort === null || (Array.isArray(grid.sort) && grid.sort.length === 2 && name(grid.sort[0]) && ['asc', 'desc'].includes(grid.sort[1]))));
};

/**
 * `tls`: also serve https. `httpsPort` is the port as browsers see it. `allowHttp`: allow management over unencrypted http.
 * `standby`: tells how the standby server is doing, if there is one; see Ha.
 * `keyFile`: file with the key that encrypts the database. `adminPassword`: create the account "admin" and skip the setup page.
 */
export async function createApp({ dataDir, adminPassword, backupDir = path.join(dataDir, 'backups'), tls: useTls, httpsPort = 8443, allowHttp = !useTls, keyFile, mailDelay, standby = null }) {
  const vault = Vault.read(keyFile);
  const shared = { httpsPort, allowHttp, mailDelay };
  const organizations = new Organizations({ dataDir, backupDir, vault, make: (own) => createOrganization({ ...shared, ...own }) });
  const main = await createOrganization({ ...shared, dataDir, backupDir, vault, adminPassword, useTls, standby, others: organizations.others(null), organizations });
  await organizations.start(main);
  const { tls } = main;
  if (tls && organizations.hosts.length) await main.applySettings(); // now with the names of the others in the certificate
  const router = new Router(main, organizations, answerError);
  const server = http.createServer((req, res) => router.handle(req, res));
  const httpsServer = tls && https.createServer(tls.context, (req, res) => router.handle(req, res));
  if (httpsServer) tls.servers.add(httpsServer);
  for (const s of [server, httpsServer].filter(Boolean)) {
    s.requestTimeout = 0; // large files over slow wifi
    s.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      router.upgrade(req, socket, head);
    });
  }
  const close = () => {
    organizations.closeAll();
    main.close();
  };
  server.on('close', () => {
    close();
    httpsServer?.close();
    httpsServer?.closeAllConnections();
  });
  return { ...main, server, httpsServer, organizations, close };
}

function answerError(err, req, res) {
  const status = err.status || 500;
  if (status === 500) console.error(err);
  if (res.headersSent) return res.destroy();
  res.removeHeader('Content-Length');
  res.removeHeader('Content-Disposition');
  const internal = status === 500 && !err.extra?.shown;
  const message = internal ? 'Internal error' : err.message;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: message, msg: (!internal && err.template) || message, params: err.params, ...err.extra }));
}

/**
 * Everything of one organization. The main one is the server as it is without others: it has `useTls` and `organizations`, and manages what belongs to
 * the whole server. Another one has `organization`, which tells about itself and the server; see Organizations. `others` has the checks against the
 * other organizations, `disk` the room that this one may use.
 */
async function createOrganization(options) {
  const store = new Store(options.dataDir, options.vault);
  const started = [];
  try {
    return await build(store, started, options);
  } catch (e) {
    // The rest of the server can go on without this one, so nothing of it may stay behind.
    for (const x of [...started, store]) x.close();
    throw e;
  }
}

async function build(store, started, { dataDir, backupDir, vault, adminPassword, useTls, httpsPort, allowHttp, mailDelay, standby = null, organizations = null, organization = null, others, disk = null }) {
  const { database } = store;
  const auth = new Auth(store, organization);
  const can = auth.can.bind(auth);
  await auth.init(adminPassword);
  const accounts = new Accounts(store, auth);
  const tokens = new Tokens(store, auth, accounts);
  const settings = new Settings(store, organization);
  auth.limits = () => settings.all.session;
  const outbound = organization && new Outbound(() => organization.local);
  const oidc = new Oidc(auth, settings, outbound);
  const tls = useTls ? new Tls(dataDir, vault) : null;
  const serverTls = tls || organization?.tls;
  /** Fingerprint only if the address leads straight to us and uses our own certificate. */
  const ownCert = () => !!serverTls?.own && !settings.all.trustProxy; // behind a proxy, tablets see the certificate of the proxy
  const trust = (url) => (ownCert() && url === settings.all.httpsUrl ? { pin: serverTls.pin, httpUrl: settings.all.httpUrl } : {});
  const enrollments = new Enrollments(store, trust);
  const devices = new Devices(store, enrollments, others.taken);
  devices.max = () => organization?.maxTablets ?? null;
  const mailer = new Mailer(store, settings, mailDelay, outbound);
  const invitations = new Invitations(store, settings, auth, mailer, organization);
  const notices = new Notices(settings, mailer);
  oidc.central = organizations?.central;
  oidc.onLink = (user) => notices.tell(user, 'An account at the provider was linked: {name}.', { name: user.oidc.name });
  const webhook = new Webhook(store, settings, mailDelay, outbound);
  const alerts = new Alerts(store, devices, [mailer, webhook], settings);
  started.push(alerts);
  const queue = new Queue(store, devices, (msg, params, name, id) => alerts.event(msg, params, name, { event: 'wipe', id }));
  const rollouts = new Rollouts(store, devices, (msg, params, info) => alerts.event(msg, params, undefined, { event: 'rollout', info }));
  const software = new Software(store, devices, rollouts);
  const { resources } = devices;
  const events = new Events(store, devices, tokens, can);
  const groups = new Groups(store, devices);
  const scripts = new Scripts(store, devices);
  const workflows = new Workflows(store, devices, queue, alerts);
  const broker = { outbound, base: baseOf(organization) };
  const homeAssistant = new HomeAssistant(devices, store, settings, broker);
  const history = new History(database, devices, dataDir);
  const locations = new Locations(database, devices, settings);
  const usage = new Usage(database, devices, settings);
  const tabletLogs = new TabletLogs(database, devices, settings);
  const syslog = new Syslog(store, settings, devices, outbound);
  const systemUpdates = new SystemUpdates(store, devices);
  const metrics = new Metrics(store, devices, scripts);
  const areas = new Areas(store, devices, locations, workflows);
  const attestation = new Attestation(store, devices, settings, dataDir);
  const backups = new Backups(store, settings, tls, backupDir, { organization, others, disk });
  const transfers = new Map();
  const app = express();
  app.disable('x-powered-by');
  // Attempts are limited, but somebody with many addresses must not be able to fill the log.
  const failLog = new Limiter(200, 60), failAlerts = new Limiter(10, 60);
  const within = (limiter, fn) => {
    try {
      limiter.hit('all');
    } catch { return; }
    fn();
  };
  auth.onFail = (user, ip, last, why) => {
    // What was typed can be a password in the wrong field, so an unknown name is not stored.
    if (why) within(failLog, () => store.audit(user?.username || 'Tablora', 'Login through the provider failed: {$reason}', ip, why));
    else within(failLog, () => (user ? store.audit(user.username, 'Login failed', ip) : store.audit('Tablora', 'Login failed: unknown user name', ip)));
    if (last) within(failAlerts, () => (user ? alerts.event('too many failed logins for {name}, last from {ip}', { name: user.username, ip }, undefined, { event: 'login' })
      : alerts.event('too many failed logins from {ip}', { ip }, undefined, { event: 'login' })));
  };
  // Something that keeps trying with an old token must not use up the room for other failures.
  const tokenLog = new Limiter(20, 60), tokenAlerts = new Limiter(1, 60);
  tokens.onFail = (token, ip, last) => {
    within(tokenLog, () => (token ? store.audit(tokens.nameOf(token), 'API token has expired', ip) : store.audit('Tablora', 'Unknown API token', ip)));
    if (last) within(tokenAlerts, () => alerts.event('too many attempts with an invalid API token from {ip}', { ip }, undefined, { event: 'login' }));
  };
  tokens.onElsewhere = (token, ip) => within(tokenLog, () => store.audit(tokens.nameOf(token), 'API token was refused: it may not be used from this address', ip));
  /** Administrators can be limited to some addresses. A user of the server also has to follow what counts for the account itself. */
  const mayFrom = (user, ip) => {
    const { adminNetworks } = settings.all;
    return !(user.admin && adminNetworks.length && !inRanges(ip, adminNetworks)) && (!user.central || organization.central.mayFrom(user, ip));
  };
  /** Without a list of addresses any machine that connects to us directly counts as the proxy. */
  const isProxy = (address) => settings.all.trustProxy && (!settings.all.proxies.length || inRanges(address, settings.all.proxies));
  app.set('trust proxy', (address, hop) => hop === 0 && isProxy(address));
  const certNames = () => [...settings.certNames(), ...(organizations?.hosts || [])];
  /** Puts the settings of the server into effect, at the start and after every change. */
  const applySettings = async () => {
    await tls?.load(certNames());
    locations.last = usage.last = tabletLogs.last = 0; // the number of days can be different
    store.trim(Date.now() - settings.all.log.days * 86400_000);
    attestation.refresh();
    syslog.apply();
    homeAssistant.apply().catch((e) => console.error('MQTT', e));
  };
  await applySettings();
  /** A new server, which does not know its proxy yet. Another organization is only made on a server that is ready. */
  const fresh = () => !organization && auth.needsSetup;
  app.use((req, res, next) => {
    // A proxy uses the http port. Whoever comes in over our own https is a visitor, who could otherwise pretend to have any address.
    if (req.socket.encrypted && !fresh()) for (const h of FORWARDED) delete req.headers[h];
    next();
  });
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': csp(),
    });
    next();
  });
  // For Docker, from inside the container; see health.js.
  app.get('/health', (req, res) => {
    database.prepare('SELECT 1').get();
    res.json({ ok: true });
  });
  // For a load balancer: with a standby server only the active one says yes; see Ha.
  app.get('/ready', (req, res) => res.json({ ok: true }));
  // Management over https only; tablets and the setup wizard may use http as well.
  app.use((req, res, next) => {
    // The setup page of a new server may be opened through it; without users there is nothing else to reach.
    if (fresh() && forwardedHttps(req)) return next();
    if (req.secure || allowHttp || /^\/(device|enroll)\//.test(req.path)) return next();
    if (req.path.startsWith('/api/') || req.method !== 'GET') throw new HttpError(403, 'Open the admin page over https');
    const host = req.hostname?.includes(':') && !req.hostname.startsWith('[') ? `[${req.hostname}]` : req.hostname;
    res.redirect(302, `https://${host}:${httpsPort}${req.originalUrl}`);
  });
  app.use(webui(() => settings.all.location.map, organizations && (() => [settings, ...[...organizations.running.values()].map((a) => a.settings)].some((s) => s.all.location.map))));
  const json = express.json({ limit: '256kb' });
  // The setup wizard still gets the app over http (see enrollment.js); it checks the signature.
  app.use('/device', (req, res, next) => next(settings.all.httpsOnly && !req.secure ? new HttpError(403, HTTPS_ONLY) : undefined));

  // ---------- tablet side ----------
  app.post('/device/enroll', json, (req, res) => {
    res.json(devices.enroll(req.body || {}));
    changed(); // the code was used
  });

  // Logging in with the key of the tablet; see TabletKeys.
  app.post('/device/challenge', json, (req, res) => res.json(devices.keys.challenge(req.body?.id)));
  app.post('/device/session', json, (req, res) => res.json(devices.keys.login(req.body)));

  // The setup wizard cannot log in: the token in the address gives access to the MDM app only, and does not enroll a tablet.
  app.get('/enroll/:token/tablora.apk', (req, res) => {
    const r = enrollments.mayDownload(req.params.token) && store.latest(AGENT_PACKAGE, true);
    if (!r) throw new HttpError(404, 'Not found');
    res.type('application/vnd.android.package-archive').sendFile(path.resolve(store.apkPath(r)));
  });

  const deviceAuth = (req, res, next) => {
    req.deviceId = devices.authenticate(req);
    next(req.deviceId ? undefined : new HttpError(401, 'Unknown tablet'));
  };
  app.post('/device/key', deviceAuth, json, (req, res) => {
    devices.keys.register(req.deviceId, req.body);
    res.json({ ok: true });
  });
  app.get('/device/ping', deviceAuth, (req, res) => res.json({ ok: true }));
  const release = (id) => {
    const r = store.data.releases.find((x) => x.id === id);
    if (!r) throw new HttpError(404, 'APK not found');
    return r;
  };
  const takeTransfer = (req, kind) => {
    const t = transfers.get(req.params.id);
    if (!t || t.kind !== kind || t.deviceId !== req.deviceId) throw new HttpError(404, 'Transfer not found');
    transfers.delete(req.params.id);
    clearTimeout(t.timer);
    return t;
  };
  app.get('/device/releases/:id/apk', deviceAuth, (req, res) => {
    const r = release(req.params.id);
    if (r.parts) throw new HttpError(409, 'The MDM app on this tablet is too old for apps that consist of several APKs. Update the MDM app.');
    res.sendFile(path.resolve(store.apkPath(r)));
  });
  /** One of the APKs of a bundle; they are stored one after another in a single file. */
  app.get('/device/releases/:id/parts/:n', deviceAuth, (req, res) => {
    const r = release(req.params.id);
    const part = /^\d{1,3}$/.test(req.params.n) && r.parts?.[req.params.n];
    if (!part) throw new HttpError(404, 'APK not found');
    res.sendFile(path.resolve(store.apkPath(r)), { start: part.offset, end: part.offset + part.size - 1, acceptRanges: false, etag: false, lastModified: false });
  });
  app.get('/device/files/:id', deviceAuth, (req, res) =>
    res.sendFile(path.resolve(store.filePath(resources.allowed(req.deviceId, req.params.id)))));

  app.get('/device/updates/:id', deviceAuth, (req, res) => res.sendFile(systemUpdates.file(req.deviceId, req.params.id)));

  // Tablet delivers a file; it streams straight to the browser.
  app.put('/device/transfers/:id', deviceAuth, async (req, res) => {
    const { peer } = takeTransfer(req, 'download');
    if (req.headers['content-length']) peer.set('Content-Length', req.headers['content-length']);
    peer.attachment(req.query.name || 'file');
    await pipeline(req, peer);
    res.sendStatus(204);
  });
  // Tablet fetches a file that the browser is uploading.
  app.get('/device/transfers/:id', deviceAuth, async (req, res) => {
    const { peer } = takeTransfer(req, 'upload');
    if (peer.headers['content-length']) res.set('Content-Length', peer.headers['content-length']);
    await pipeline(peer, res);
  });

  // ---------- management ----------
  // Another system: its token decides who this is, whatever cookies came along. A browser never sends this header by itself, so CSRF is not possible.
  app.use('/api', (req, res, next) => {
    const user = tokens.user(req);
    if (user) {
      req.user = user;
      delete req.headers.cookie;
    }
    next();
  });
  // Changes need our own header: together with SameSite=Strict this prevents CSRF.
  app.use('/api', (req, res, next) => {
    if (!req.user && req.method !== 'GET' && req.headers['x-mdm'] !== '1') throw new HttpError(403, 'Request refused');
    res.set('Cache-Control', 'no-store'); // nothing of this belongs in a browser that somebody else uses later
    next();
  });
  /** Somebody filled in an organization that is not there. The answers are those of one where this user is unknown, so nobody finds out which there are. */
  const nobody = express.Router();
  /** Each has its own count of attempts, as one that exists. */
  const unknown = (req) => String(req.headers['x-organization'] || req.base?.slice(3) || req.headers.host || '').toLowerCase().replace(/[^\w.-]/g, '').slice(0, 40);
  const forgotten = new Limiter(5, 15);
  nobody.get('/login/oidc', (req, res) => res.json({ name: null, forgot: !!req.chosen }));
  nobody.get('/setup', (req, res) => res.json({ needed: false }));
  nobody.post('/login', json, async (req) => {
    const name = unknown(req);
    await auth.login(`${req.ip} ${name}`, `\0${name}`, req.body?.password);
  });
  nobody.post('/login/oidc', () => { throw new HttpError(404, 'Logging in through a provider is off'); });
  nobody.post('/login/passkey/options', (req, res) => res.json(auth.passkeys.request(req.headers.origin)));
  nobody.post('/login/passkey', (req) => void auth.loginWithPasskey(req.ip, null));
  nobody.post('/login/forgot', (req, res) => {
    forgotten.hit(`${req.ip} ${unknown(req)}`);
    res.json({ ok: true });
  });
  nobody.use(() => { throw new HttpError(403, NO_INVITE); });
  app.use('/api', (req, res, next) => {
    if (!/^\/(login|setup)(\/|$)/i.test(req.path)) return next();
    if (req.chosen) (organizations || organization).attempt(req, res);
    return req.nobody ? nobody(req, res, next) : next();
  });
  const rememberBrowser = (req, res, user) => {
    if (user.password) res.cookie('mdm_known', auth.knownBrowser(user), { httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: 365 * 86400_000, path: `${req.base || ''}/api/login` });
  };
  /** A new login from an address where this user may not be ends right away. Returns whether it may stay. */
  const admitted = ({ sid }, ip) => {
    const user = auth.user(sid);
    if (user && mayFrom(user, ip)) return true;
    if (user) store.audit(user.username, 'Login refused: administrators cannot log in from this address', ip);
    auth.sessions.delete(sid);
    organization?.central.endSession(sid);
    return false;
  };
  const admit = (...args) => { if (!admitted(...args)) throw new HttpError(403, NOT_HERE); };
  const startSession = (req, res, { sid, user, maxAge }) => {
    auth.seen(sid, req.ip, req.headers['user-agent']);
    const options = { httpOnly: true, sameSite: 'strict', secure: req.secure };
    res.cookie('mdm_sid', sid, { ...options, maxAge });
    rememberBrowser(req, res, user);
  };
  const logins = new Limiter(5, 60);
  const loggedIn = ({ user, known }, action, ip, central) => {
    if (central) organization.central.loggedIn(user, action, ip);
    else store.audit(user.username, action, ip);
    if (known) return;
    try {
      logins.hit(user.id);
    } catch { return; } // nobody can fill a mailbox with this
    const notice = [user, 'Somebody logged in with your account in a browser that was not used for it before. The IP address is {ip}.', { ip }];
    if (central) organization.central.tell(...notice);
    else notices.tell(...notice);
  };
  const knownCookie = (req) => /(?:^|;\s*)mdm_known=([\w.-]+)/.exec(req.headers.cookie || '')?.[1];
  app.post('/api/login', json, async (req, res) => {
    const given = [req.ip, req.body?.username, req.body?.password, req.body?.code, knownCookie(req)];
    // A user of the organization itself goes first if both have the same name.
    const central = !auth.users.some((u) => u.username === String(given[1]).trim().toLowerCase()) && await organization?.central.login(...given);
    const r = central || await auth.login(...given);
    admit(r, req.ip);
    loggedIn(r, 'Logged in', req.ip, central);
    startSession(req, res, r);
    res.json({ ok: true });
  });
  app.post('/api/login/passkey/options', (req, res) => res.json(auth.passkeys.request(req.headers.origin)));
  app.post('/api/login/passkey', json, (req, res) => {
    const central = organization?.central.passkey(req.ip, req.body?.credential, auth.passkeys.nonces, knownCookie(req));
    const r = central || auth.loginWithPasskey(req.ip, req.body?.credential, undefined, knownCookie(req));
    admit(r, req.ip);
    loggedIn(r, 'Logged in with a passkey', req.ip, central);
    startSession(req, res, r);
    res.json({ ok: true });
  });
  // Logging in with OpenID Connect.
  const flowOptions = { httpOnly: true, sameSite: 'lax', secure: true, path: '/' };
  const startFlow = async (purpose, req, res) => {
    const { id, url, maxAge } = await oidc.start(purpose, { ip: req.ip, origin: req.headers.origin, user: req.user, sid: auth.sid(req) });
    res.cookie(FLOW, id, { ...flowOptions, maxAge }).json({ url });
  };
  // For an organization that was typed in `forgot` is always true, as for one that is not there.
  app.get('/api/login/oidc', (req, res) => res.json({ name: oidc.name, forgot: !!req.chosen || invitations.canForget }));
  // The answer is always the same, and comes before anything is looked up.
  app.post('/api/login/forgot', json, (req, res) => {
    forgotten.hit(`${req.ip} `);
    const name = req.body?.name;
    res.json({ ok: true });
    setImmediate(() => {
      const wanted = String(name ?? '').trim().toLowerCase();
      const own = auth.users.some((u) => u.username === wanted || u.email?.toLowerCase() === wanted);
      if (organization && !own) organization.central.forgot(req.ip, wanted);
      else invitations.forgot(req.ip, wanted);
    });
  });
  app.post('/api/login/oidc', (req, res) => startFlow('login', req, res));
  app.get('/api/login/oidc/callback', async (req, res) => {
    const made = await oidc.finish(req.ip, flowId(req), new URL(req.originalUrl, 'http://x').searchParams);
    const session = made && admitted(made, req.ip) ? made : null;
    if (made && !session) oidc.flows.get(flowId(req)).error = { msg: NOT_HERE };
    if (session) startSession(req, res, session);
    kick((c) => !auth.user(c.sid) || c.userId === session?.user.id);
    if (session) changed();
    res.redirect(302, '/#/oidc'); // the page asks for the result
  });
  app.get('/api/login/oidc/result', (req, res) => {
    const result = oidc.result(flowId(req));
    res.clearCookie(FLOW, flowOptions).json(result);
  });
  // A new server has no users yet: whoever is on the home network and can read the log of the server creates the first administrator.
  // Another organization has a link instead, that says where it is for. `organizations` lets the login page ask for the name of one.
  // The login page shows the logo. Not for an organization that was typed in: that would tell that it exists.
  app.get('/api/setup', (req, res) => {
    const { logo } = settings.all;
    res.json({
      ...(organization ? { needed: false } : { needed: auth.needsSetup, allowed: fromLocalNetwork(req), ...(organizations.list.length && { organizations: true }) }),
      ...(logo && !req.chosen && { logo }),
    });
  });
  const maySetup = (req, code) => {
    if (!auth.needsSetup) throw organization ? new HttpError(403, NO_INVITE) : new HttpError(409, 'This server has already been set up');
    if (!organization && !fromLocalNetwork(req)) throw new HttpError(403, 'The first setup is only possible from your own network');
    auth.checkSetupCode(req.ip, code);
  };
  /** Set up through an https proxy: from now on that proxy is trusted, and its address is the address of this server. */
  const setupProxy = (req) => {
    if (organization || req.socket.encrypted || !forwardedHttps(req)) return {};
    const from = URL.canParse(req.headers.origin) && new URL(req.headers.origin);
    // Proxies often leave the port out of Host; the browser does mention it.
    return { trustProxy: true, httpsUrl: from && from.protocol === 'https:' && from.hostname === req.hostname ? from.origin : `https://${req.headers.host}` };
  };
  app.post('/api/setup', json, async (req, res) => {
    maySetup(req, req.body?.code);
    const { language } = req.body || {};
    const patch = { ...setupProxy(req), ...(language !== undefined && { language }) };
    settings.merged(patch);
    const user = await auth.first(req.body || {});
    if (language !== undefined) user.language = language;
    settings.save(patch);
    await applySettings();
    organization?.joined();
    store.data.setup = true; // the other steps follow; see /api/setup/finish
    store.audit(user.username, 'Set up this server', req.ip);
    store.flush();
    startSession(req, res, auth.session(user));
    res.json({ ok: true });
  });
  // Before a large file is sent: a refusal halfway through an upload does not reach the browser.
  app.post('/api/setup/check', json, (req, res) => {
    maySetup(req, req.body?.code);
    res.json({ ok: true, ...(organization && { name: organization.name, code: organization.code }) });
  });
  /** Instead of creating an administrator: take over everything from a backup, users included. */
  app.put('/api/setup/restore', async (req, res) => {
    maySetup(req, headerText(req, 'x-setup-code'));
    const proxy = setupProxy(req);
    // Not in the backup folder: on a new server that may not be writable yet.
    await receiveBackup(req, store.dir, (file, passphrase) => auth.once(async () => {
      await backups.restore(file, passphrase, { empty: true });
      // The backup may come from a server without this proxy, or with another one. Then nobody could open the admin page.
      organization?.joined();
      if (proxy.trustProxy && !isProxy(req.socket.remoteAddress)) settings.save(settings.all.trustProxy ? { proxies: [] } : { ...proxy, proxies: [] });
      await afterRestore('Tablora', req.ip);
    }));
    res.json({ ok: true });
  });
  // Somebody who was invited chooses a password; see Invitations.
  app.post('/api/login/invite/check', json, (req, res) => {
    const { username, password } = invitations.find(req.ip, req.body?.code);
    res.json({ username, ...(password && { reset: true }), ...(organization && { name: organization.name, organization: organization.code }) });
  });
  app.post('/api/login/invite', json, async (req, res) => {
    const { code, password, language } = req.body || {};
    if (language !== undefined && !LANGUAGES.includes(language)) throw new HttpError(400, 'Unknown language');
    const r = await invitations.accept(req.ip, { code, password, language });
    store.audit(r.user.username, r.reset ? 'Chose a new password with a link' : 'Accepted the invitation', req.ip);
    if (r.reset) notices.tell(r.user, 'Your password was changed with a link.');
    kickEnded();
    const enter = !!r.sid && admitted(r, req.ip);
    if (enter) startSession(req, res, r);
    changed();
    res.json({ ok: true, ...(!enter && { login: true }) });
  });
  app.use('/api', (req, res, next) => {
    if (req.user) return next(); // an API token
    const sid = auth.sid(req);
    req.user = auth.user(sid);
    if (req.user && !mayFrom(req.user, req.ip) && req.path !== '/logout') throw new HttpError(401, NOT_HERE);
    if (req.user) auth.seen(sid, req.ip, req.headers['user-agent'], req.headers['x-idle'] === '1');
    next(req.user ? undefined : new HttpError(401, 'Not logged in'));
  });

  // Other open screens fetch the overview again after a change. What only concerns one tablet or the own account is sent in another way.
  app.use('/api', (req, res, next) => {
    if (!['GET', 'HEAD'].includes(req.method) && !/^\/(me|logout|devices\/[^/]+\/.+)(\/|$)/.test(req.path)) res.on('finish', () => res.statusCode < 400 && changed());
    next();
  });

  /** Here, or for a user of the server in the organization where the account is. */
  const require2fa = (user) => settings.all.force2fa || settings.all.require2fa || (user.central && organization.central.require2fa);
  /** Whoever logged in through the provider has two-factor authentication there. An API token cannot have it. */
  const mustSetup = (user, sid) => require2fa(user) && !user.token && !auth.hasFactor(user, sid);
  /**
   * Where a second factor is mandatory, somebody who only knows the password cannot add one to an account that has a passkey: that would be a way
   * around the passkey. Also for a user of the server, if another organization asks for it.
   */
  const passkeyFirst = (req, res, next) => {
    const { user } = req;
    const wanted = require2fa(user) || organizations?.central.wants2fa(user);
    next(wanted && user.passkeys?.length && !auth.hasFactor(user, auth.sid(req)) ? new HttpError(403, 'Show that it is you with your passkey first') : undefined);
  };
  // Required two-factor authentication: until it is set up, only the own account is available.
  app.use('/api', (req, res, next) => {
    if (!mustSetup(req.user, auth.sid(req)) || req.path === '/logout' || req.path.startsWith('/me/')) return next();
    if (req.path === '/overview') return res.json({ me: auth.view(req.user), mustSetup2fa: true });
    throw new HttpError(403, 'Set up two-factor authentication first');
  });

  /** For what does the most damage: whoever takes over an open browser or a session still has to know the password. */
  const mustBeRecent = (req) => {
    if (req.user.token) throw new HttpError(403, 'Not possible with an API token');
    if (!auth.recent(auth.sid(req))) throw new HttpError(403, 'Confirm that it is you', { needConfirm: true, twofa: !!req.user.totp });
  };
  const recent = (req, res, next) => {
    mustBeRecent(req);
    next();
  };
  const adminOnly = (req, res, next) => next(req.user.admin ? undefined : new HttpError(403, 'Administrators only'));
  /**
   * The settings and backups of an organization are for its administrators. Those of the main one are also of the server, and give access to everything,
   * the accounts that reach other organizations included. So there they are only for who manages the server.
   */
  const serverOnly = (req, res, next) => next(req.user.admin && (organization || auth.isServer(req.user)) ? undefined : new HttpError(403, organization || !req.user.admin ? 'Administrators only' : SERVER_ONLY));
  /** Administrators, and users who manage other users; those only reach who `covers` in Auth allows. */
  const managesUsers = (user) => user.admin || (!organizations?.manageOnly && auth.has(user, 'users'));
  const usersOnly = (req, res, next) => next(managesUsers(req.user) ? undefined : new HttpError(403, 'You do not have permission for this'));
  /** Administrators, and users who manage tablets, profiles and groups. */
  const manages = (user) => auth.has(user, 'manage');
  const managerOnly = (req, res, next) => next(manages(req.user) ? undefined : new HttpError(403, 'You do not have permission for this'));
  groups.manages = manages;
  /** A tablet that is not assigned gives the same answer as an unknown one. */
  const allow = (req, permission) => {
    const { id } = req.params;
    const d = devices.get(id);
    if (!can(req.user, id)) throw new HttpError(404, 'Tablet not found');
    if (permission && !can(req.user, id, permission)) throw new HttpError(403, 'You do not have permission for this');
    return d;
  };
  const allowed = (permission) => (req, res, next) => {
    allow(req, permission);
    next();
  };
  const log = (req, action, target, params) => store.audit(req.user.username, action, target, params);

  /** The configuration contains the PIN, so it only goes to people who may change it. */
  const deviceView = (user, id) => {
    const v = devices.view(id);
    const known = groups.visible(user);
    v.groups = v.groups.filter((g) => known.some((x) => x.id === g));
    if (!can(user, id, 'config')) {
      delete v.config;
      delete v.overrides;
      delete v.base;
      delete v.from;
      delete v.clientCerts;
    }
    if (!can(user, id, 'control')) delete v.messages;
    v.metrics = metrics.of(id);
    return v;
  };
  const review = new AccessReview({ store, auth, tokens, accounts, settings, organizations, organization });
  const reports = new Reports(store, auth, groups, deviceView, usage, review, tabletLogs);

  app.post('/api/logout', (req, res) => {
    const sid = auth.sid(req);
    auth.sessions.delete(sid);
    kick((c) => c.sid === sid);
    res.clearCookie('mdm_sid').json({ ok: true });
  });
  app.patch('/api/me', json, (req, res) => {
    const { language, grid } = req.body || {};
    if (language !== undefined && !LANGUAGES.includes(language)) throw new HttpError(400, 'Unknown language');
    if (grid !== undefined && !validGrid(grid)) throw new HttpError(400, 'Invalid settings');
    if (language !== undefined) req.user.language = language;
    if (grid !== undefined) req.user.grid = grid && { columns: grid.columns, sort: grid.sort };
    store.flush();
    res.json(auth.view(req.user));
  });
  // The page sends this now and then while somebody is busy on it, such as with a long form; the request itself is what counts.
  app.post('/api/me/active', (req, res) => res.json({ ok: true }));
  // Answers only if no confirmation is needed; for the browser to ask before a download or an upload starts.
  app.get('/api/me/recent', recent, (req, res) => res.json({ ok: true }));
  app.post('/api/me/confirm', json, async (req, res) => {
    try {
      await auth.prove(req.user, auth.sid(req), req.body);
    } catch (e) {
      if (e.status === 400) log(req, 'Confirmation failed', req.ip);
      throw e;
    }
    res.json({ ok: true });
  });
  app.post('/api/me/confirm/options', (req, res) => res.json(auth.passkeys.request(req.headers.origin, req.user)));
  app.post('/api/me/confirm/oidc', (req, res) => startFlow('confirm', req, res));
  const accountView = (req) => ({ ...settings.all.session, sessions: auth.sessionsOf(req.user, auth.sid(req)), passkeys: auth.passkeys.view(req.user) });
  app.get('/api/me/security', (req, res) => res.json(accountView(req)));
  /** Closes the screens that belong to a session that was ended. */
  const kickEnded = () => kick((c) => !auth.user(c.sid));
  app.delete('/api/me/sessions', (req, res) => {
    auth.endSessions(req.user.id, auth.sid(req));
    kickEnded();
    log(req, 'Logged out all other browsers');
    res.json(accountView(req));
  });
  app.delete('/api/me/sessions/:id', (req, res) => {
    auth.endSession(req.user, req.params.id);
    kickEnded();
    log(req, 'Logged out another browser');
    res.json(accountView(req));
  });
  app.use(['/api/me/passkeys', '/api/me/2fa', '/api/me/oidc'], passkeyFirst);
  app.post('/api/me/passkeys/options', recent, (req, res) => res.json(auth.passkeys.creation(req.headers.origin, req.user)));
  app.post('/api/me/passkeys', recent, json, (req, res) => {
    const { name } = auth.passkeys.add(req.headers.origin, req.user, req.body);
    auth.sessionOf(auth.sid(req)).passkey = true; // the device just proved it
    log(req, 'Added a passkey', name);
    notices.tell(req.user, 'A passkey was added: {name}.', { name });
    res.json(accountView(req));
  });
  app.delete('/api/me/passkeys/:id', recent, (req, res) => {
    const { name } = auth.passkeys.remove(req.user, req.params.id);
    log(req, 'Removed a passkey', name);
    notices.tell(req.user, 'A passkey was removed: {name}.', { name });
    res.json(accountView(req));
  });
  app.post('/api/me/oidc', recent, (req, res) => startFlow('link', req, res));
  app.delete('/api/me/oidc', recent, (req, res) => {
    oidc.unlink(req.user, auth.sid(req));
    kickEnded();
    log(req, 'Unlinked the account at the provider');
    res.json({ ok: true });
  });
  app.post('/api/me/password', json, async (req, res) => {
    await auth.changeOwn(req.user, auth.sid(req), req.body?.current, req.body?.next);
    log(req, 'Changed own password');
    rememberBrowser(req, res, req.user);
    kickEnded();
    notices.tell(req.user, 'Your password was changed.');
    res.json({ ok: true });
  });
  app.post('/api/me/2fa/begin', json, async (req, res) => {
    const { secret, uri } = await auth.begin2fa(req.user, req.body?.password);
    res.json({ secret, qr: await QRCode.toString(uri, { type: 'svg', margin: 3 }) });
  });
  app.post('/api/me/2fa/finish', json, (req, res) => {
    const recovery = auth.finish2fa(req.user, auth.sid(req), req.body?.code);
    log(req, 'Turned on two-factor authentication');
    notices.tell(req.user, 'Two-factor authentication was turned on.');
    res.json({ recovery });
  });
  app.post('/api/me/2fa/stop', json, async (req, res) => {
    await auth.stop2fa(req.user, req.body?.password, req.body?.code);
    log(req, 'Turned off two-factor authentication');
    notices.tell(req.user, 'Two-factor authentication was turned off.');
    res.json({ ok: true });
  });
  /** The profiles on the tablets of this user. Others can hold PINs and settings of tablets that are none of their business. */
  const knownProfiles = (user) => new Set(manages(user) ? store.data.profiles.map((p) => p.id)
    : Object.values(store.data.devices).filter((d) => can(user, d.id)).flatMap((d) => devices.profileIds(d)));
  /** To whom a profile is assigned mentions other groups and tablets, so only who manages them sees that. */
  const profileView = (user, p) => {
    if (!auth.has(user, 'config')) return { id: p.id, name: p.name };
    const { groups: inGroups = [], except = [], ...v } = Resources.view(p);
    return manages(user) ? { ...v, groups: inGroups, except } : v;
  };
  /** At an own address of an organization the others cannot be reached. */
  const placesOf = (user, atHost) => {
    if (user.token || atHost) return [];
    if (user.central) return organization.central.places(user);
    return organizations ? organizations.central.places(user) : [];
  };
  /** The versions of apps for the browser: how many parts they have, and until when they are in the cooldown. */
  const releaseViews = () => store.data.releases.map((r) => ({ ...r, ...(r.parts && { parts: r.parts.length }), coolingUntil: store.cooling(r) }));
  app.get('/api/overview', (req, res) => {
    const { user } = req;
    const atHost = !!organization?.host && req.hostname === organization.host;
    const { admin } = user;
    const known = knownProfiles(user);
    res.json({
      me: auth.view(user),
      devices: Object.keys(store.data.devices).filter((id) => can(user, id)).map((id) => deviceView(user, id)),
      profiles: store.data.profiles.filter((p) => known.has(p.id)).map((p) => profileView(user, p)),
      groups: groups.visible(user),
      releases: auth.has(user, 'apps') || manages(user) ? releaseViews() : [],
      cooldown: settings.all.cooldown.days,
      images: auth.has(user, 'config') ? resources.images() : [],
      schema: SCHEMA,
      permissions: PERMISSIONS,
      metrics: metrics.view(admin),
      agentPackage: AGENT_PACKAGE,
      officialCert: OFFICIAL_CERT,
      httpsUrl: settings.all.httpsUrl,
      ...(organization && { organization: { name: organization.name, path: atHost ? '' : pathOf(organization) } }),
      places: placesOf(user, atHost),
      ...(organizations?.manageOnly && { manageOnly: true }),
      ...(organizations && auth.isServer(user) && { organizations: organizations.list.length, others: organizations.list.map(({ id, name }) => ({ id, name })) }),
      ...(organization && admin && { central: organization.central.users() }),
      logo: settings.logoId,
      map: settings.all.location.map,
      provider: user.central ? organization.central.provider : oidc.name,
      ...(admin && (organization || auth.isServer(user)) && store.data.setup && { setup: true }),
      // To choose from in a profile. What is in a script is only for administrators.
      ...(manages(user) && { enrollments: enrollments.views(), files: store.data.files, scripts: admin ? scripts.list : scripts.list.map(({ id, name }) => ({ id, name })) }),
      ...(managesUsers(user) && {
        inviting: { mail: settings.all.smtp.enabled, required: settings.all.requireEmail },
        users: auth.users.filter((u) => auth.covers(user, u)).map((u) => ({ ...auth.view(u), sessions: auth.sessionsOf(u).length, idleDays: review.idle(u.loginAt || u.createdAt) })),
        roles: auth.roles.filter((r) => admin || r.permissions.every((p) => p !== 'users' && auth.has(user, p))),
      }),
      ...(admin && { tokens: tokens.view(), accounts: accounts.list.map((a) => ({ ...a, tokens: tokens.view(a.id) })), rollouts: store.data.rollouts, updates: store.data.updates, appSources: appSources.view(), workflows: workflows.view(), areas: areas.list, sources: Object.entries(SOURCES).map(([key, { msg, unit = '', kind }]) => ({ key, msg, unit, kind })) }),
    });
  });

  // The id in the address makes browsers fetch a new logo; the answer is always the logo of now.
  app.get('/api/logo/:id', (req, res) => {
    const [, type, data] = /^data:(image\/\w+);base64,(.+)$/.exec(settings.all.logo) || [];
    if (!type) throw new HttpError(404, 'Not found');
    res.type(type).send(Buffer.from(data, 'base64'));
  });

  const startedAt = Date.now();
  app.get('/api/about', ({ user }, res) => res.json({
    version: VERSION,
    // For a program to find out who it is, and whether there are live updates.
    ...(user.token && { token: { name: user.username, serviceAccount: user.id.startsWith('account '), id: user.id.split(' ')[1], permissions: permissionsOf(user, auth.roles), events: true } }),
    ...(user.admin && { app: store.latest(AGENT_PACKAGE)?.versionName, ...(!organization && { node: process.versions.node, startedAt }), ...(standby && { standby: standby() }), ...(organization && { limits: { ...organization.limits(), tablets: Object.keys(store.data.devices).length, maxTablets: organization.maxTablets } }) }),
  }));

  // ---------- administrators only ----------
  app.post('/api/setup/finish', serverOnly, (req, res) => {
    delete store.data.setup;
    store.flush();
    res.json({ ok: true });
  });
  /** What somebody looks for in the log. */
  const logFilter = ({ user, action, text, since, until }) => {
    const at = (v) => {
      if (!v) return undefined;
      if (!Number.isSafeInteger(Number(v))) throw new HttpError(400, 'Invalid request');
      return Number(v);
    };
    const one = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 300) : undefined);
    return { user: one(user), action: one(action), text: one(text), since: at(since), until: at(until) };
  };
  app.get('/api/audit', adminOnly, (req, res) => res.json(store.log({ ...logFilter(req.query), limit: LINES, before: Number(req.query.before) || undefined })));
  app.get('/api/audit/choices', adminOnly, (req, res) => res.json(store.logChoices()));
  app.get('/api/audit/csv', adminOnly, (req, res) => sendCsv(req, res, 'log', reports.found(logFilter(req.query))));
  const settingsView = (req) => ({
    ...settings.view(),
    proxySeen: !organization && !req.socket.encrypted && req.headers['x-forwarded-proto'] ? suggestRange(req.socket.remoteAddress) : null,
    tls: tls && { own: ownCert(), ca: ownCert() && !!tls.ca, fingerprint: ownCert() && tls.ca ? new crypto.X509Certificate(tls.ca).fingerprint256 : null, custom: tls.custom && { subject: tls.custom.subject, names: tls.custom.names, validTo: tls.custom.validTo } },
    onHttp: Object.values(store.data.devices).filter((d) => d.secure === false).map((d) => d.name),
    homeAssistant: homeAssistant.view(), commands: COMMANDS,
    oidcRedirect: oidc.redirect,
    mail: mailer.status, webhookStatus: webhook.status, syslogStatus: syslog.status,
    attestationStatus: attestation.status, backupStatus: backups.status, backups: backups.list(),
  });
  app.get('/api/settings', serverOnly, (req, res) => res.json(settingsView(req)));
  app.patch('/api/settings', serverOnly, recent, json, async (req, res) => {
    const { certificate, ...patch } = req.body || {}; // certificate: { cert, key } as PEM text, or null to go back to our own
    if ((patch.require2fa || patch.force2fa) && !req.user.totp && !(req.user.passkeys?.length && auth.hasFactor(req.user, auth.sid(req)))) throw new HttpError(400, 'Turn on two-factor authentication for your own account first, or log in with a passkey');
    const next = settings.merged(patch);
    if (patch.httpsUrl) organizations.checkAddress(patch.httpsUrl);
    // Whoever is here through the proxy would lock themselves out.
    if (isProxy(req.socket.remoteAddress) && !req.socket.encrypted && forwardedHttps(req) && next.trustProxy && next.proxies.length && !inRanges(req.socket.remoteAddress, next.proxies)) {
      throw new HttpError(400, 'You opened this page through {address}, which is not in the list of proxies', { params: { address: suggestRange(req.socket.remoteAddress) } });
    }
    if (patch.adminNetworks?.length && !inRanges(req.ip, patch.adminNetworks)) throw new HttpError(400, 'Your own address {address} is not in the list, so you would lock yourself out', { params: { address: suggestRange(req.ip) } });
    if (patch.httpsOnly && !tls && !next.trustProxy) throw new HttpError(400, 'This server does not use https');
    if (certificate !== undefined) {
      if (!tls) throw new HttpError(400, 'This server does not use https');
      if (certificate) tls.checkNew(certificate, next.httpsUrl && new URL(next.httpsUrl).hostname.replace(/^\[|\]$/g, ''));
      tls.setCustom(certificate);
    }
    const { map } = settings.all.location;
    settings.save(patch);
    oidc.apply(auth.sid(req));
    kickEnded();
    await applySettings();
    if (patch.cooldown) released();
    if (next.httpsOnly) devices.disconnectInsecure();
    organizations?.serverChanged();
    log(req, 'Changed server settings', Object.keys(req.body || {}).join(', '));
    if (patch.language) devices.emit('reset'); // names in Home Assistant
    kick((c) => { // open pages fetch the overview again and follow the map
      const user = auth.user(c.sid);
      return map !== next.location.map || !user || mustSetup(user, c.sid) || !mayFrom(user, c.ip);
    });
    res.json(settingsView(req));
  });
  app.post('/api/settings/testmail', serverOnly, json, async (req, res) => {
    const { smtp } = settings.merged({ smtp: { ...req.body, enabled: true } });
    try {
      const text = (s) => translate(settings.all.language, s);
      const message = text('The e-mail settings of Tablora work.');
      await mailer.deliver(smtp, `Tablora: ${text('test message')}`, `${message}\n`, [{ at: Date.now(), event: 'test', info: true, message, text: message }]);
    } catch (e) {
      throw new HttpError(502, 'Sending failed: {reason}', { params: { reason: e.message } });
    }
    res.json({ ok: true });
  });
  app.post('/api/settings/testwebhook', serverOnly, json, async (req, res) => {
    const next = settings.merged({ webhook: { ...req.body, enabled: true } });
    const message = translate(settings.all.language, 'The webhook of Tablora works.');
    try {
      await webhook.deliver(next.webhook, { at: Date.now(), event: 'test', recovery: false, tablet: null, message, text: message });
    } catch (e) {
      throw new HttpError(502, 'Sending failed: {reason}', { params: { reason: e.message } });
    }
    res.json({ ok: true });
  });
  app.post('/api/settings/testsyslog', serverOnly, json, async (req, res) => {
    const next = settings.merged({ syslog: { ...req.body, enabled: true } });
    try {
      await syslog.test(next.syslog, 'Forwarding the log of Tablora works.');
    } catch (e) {
      throw new HttpError(502, 'Sending failed: {reason}', { params: { reason: e.message } });
    }
    res.json({ ok: true });
  });
  app.post('/api/settings/testoidc', serverOnly, json, async (req, res) => {
    await oidc.test(settings.merged({ oidc: { ...req.body, enabled: true } }).oidc);
    res.json({ ok: true });
  });
  app.get('/api/settings/mqtt', serverOnly, (req, res) => res.json(homeAssistant.view()));
  app.post('/api/settings/testmqtt', serverOnly, json, async (req, res) => {
    await testMqtt(settings.merged({ mqtt: { ...req.body, enabled: true } }).mqtt, undefined, broker);
    res.json({ ok: true });
  });
  app.get('/api/settings/ca.crt', adminOnly, (req, res) => {
    if (!serverTls?.ca) throw new HttpError(404, 'There is no certificate of our own');
    res.type('application/x-x509-ca-cert').attachment('tablora-ca.crt').send(serverTls.ca);
  });

  if (organizations) {
    const here = (req) => String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    app.get('/api/organizations', serverOnly, (req, res) => res.json(organizations.view(req.user)));
    app.post('/api/organizations', serverOnly, recent, json, async (req, res) => {
      const { mine, ...body } = req.body || {}; // whether this user becomes an administrator of it, instead of somebody with a link
      if (body.copy?.parts?.length && !organizations.mayCopy(req.user, body.copy.from)) throw new HttpError(403, 'Only an administrator of that organization can copy from it');
      const made = await organizations.add(body, req.user.username, here(req));
      log(req, 'Created organization', made.name);
      // Who may work everywhere can already be in it.
      for (const u of auth.users) {
        if (mine === true && u === req.user) continue;
        const after = organizations.central.snapshot(u);
        organizations.central.report(req.user, u, { ...after, [made.id]: undefined }, after);
      }
      if (mine !== true) return res.json(made);
      const { user } = req;
      const before = { ...organizations.central.snapshot(user), [made.id]: undefined };
      user.organizations = organizations.central.clean({ [made.id]: { admin: true } }, user.organizations);
      organizations.get(made.id).invite = null;
      store.flush();
      organizations.central.report(user, user, before, organizations.central.snapshot(user));
      res.json({ id: made.id, name: made.name, mine: true });
    });
    app.put('/api/manage-only', serverOnly, recent, json, (req, res) => {
      const { on } = req.body || {};
      if (typeof on !== 'boolean') throw new HttpError(400, 'Invalid request');
      if (on !== organizations.manageOnly) {
        organizations.manageOnly = on;
        log(req, on ? 'The main organization only manages the server from now on' : 'The main organization can have tablets again');
      }
      res.json({ ok: true });
    });
    app.patch('/api/organizations/:id', serverOnly, recent, json, async (req, res) => {
      const before = organizations.get(req.params.id).suspended;
      const r = await organizations.update(req.params.id, req.body || {}, here(req));
      if (r.suspended && !before) log(req, 'Suspended organization', r.name);
      else if (!r.suspended && before) log(req, 'Opened organization again', r.name);
      else log(req, 'Changed organization', r.name);
      res.json({ ok: true });
    });
    app.post('/api/organizations/:id/invite', serverOnly, recent, (req, res) => {
      const made = organizations.invite(req.params.id);
      log(req, 'Created a link for the first administrator of an organization', made.name);
      res.json(made);
    });
    app.delete('/api/organizations/:id', serverOnly, recent, json, async (req, res) => {
      const { name } = organizations.get(req.params.id);
      const backup = await organizations.remove(req.params.id, req.body || {});
      log(req, 'Removed organization', [name, backup].filter(Boolean).join(', '));
      res.json({ backup });
    });
  }

  app.post('/api/backups', serverOnly, recent, async (req, res) => {
    log(req, 'Created backup', await backups.create());
    res.json(settingsView(req));
  });
  app.get('/api/backups/:name', serverOnly, recent, (req, res) => {
    const file = backups.path(req.params.name);
    log(req, 'Downloaded backup', req.params.name);
    res.download(path.resolve(file), req.params.name, { dotfiles: 'allow' });
  });
  app.delete('/api/backups/:name', serverOnly, recent, (req, res) => {
    fs.rmSync(backups.path(req.params.name));
    log(req, 'Deleted backup', req.params.name);
    res.json(settingsView(req));
  });
  /** Everything was replaced, users included: everyone has to log in again. */
  async function afterRestore(username, source) {
    workflows.load();
    areas.load();
    metrics.load();
    systemUpdates.load();
    groups.refresh();
    await applySettings();
    auth.claimServer();
    auth.sessions.clear();
    auth.pending.clear();
    oidc.reset();
    devices.disconnectAll();
    kick(() => true);
    events.restart();
    devices.emit('reset');
    store.audit(username, 'Restored backup', source);
    store.flush();
    organizations?.serverChanged();
  }
  /** A header with text that was encoded, because a header cannot hold every character. */
  function headerText(req, name) {
    try {
      return decodeURIComponent(req.headers[name] || '');
    } catch {
      throw new HttpError(400, name === 'x-passphrase' ? 'Invalid passphrase' : 'Invalid request');
    }
  }
  /** Passes on an upload as long as there is room for it. Looks at the size first: once the upload is broken off, the answer often gets lost. */
  const measured = (req, extra) => {
    disk?.meter(extra)(Number(req.headers['content-length']) || 0);
    const room = disk?.meter(extra);
    return async function* (src) {
      for await (const chunk of src) {
        room?.(chunk.length);
        yield chunk;
      }
    };
  };
  /** Keeps an uploaded backup in `dir` for as long as `use` needs it. */
  async function receiveBackup(req, dir, use) {
    const file = backups.uploadPath(dir);
    try {
      await pipeline(req, measured(req, 2), await writer(file, 0o600));
      await use(file, headerText(req, 'x-passphrase'));
    } finally {
      fs.rmSync(file, { force: true });
    }
  }
  const restore = async (req, res, file, passphrase, source) => {
    const { username } = req.user;
    const safety = await backups.restore(file, passphrase);
    await afterRestore(username, source);
    if (!req.user.central) res.clearCookie('mdm_sid'); // that session is of the main organization, and goes on
    res.json({ ok: true, safety });
  };
  app.post('/api/backups/:name/restore', serverOnly, recent, json, (req, res) =>
    restore(req, res, backups.path(req.params.name), String(req.body?.passphrase || ''), req.params.name));
  app.put('/api/restore', serverOnly, recent, (req, res) =>
    receiveBackup(req, backups.dir, (file, passphrase) => restore(req, res, file, passphrase, 'upload')));

  /** As the administrator sees this server; only a browser sends Origin. */
  const browserAddress = (req) => (URL.canParse(req.headers.origin) ? new URL(req.headers.origin).origin : `${req.protocol}://${req.headers.host}`);
  /** Whoever can change the account of somebody who manages the server, or works in other organizations, can use it. */
  const guarded = (req, u) => {
    if (!organization && (u.server || u.organizations || u.everywhere) && !auth.isServer(req.user)) throw new HttpError(403, SERVER_ONLY);
    if (!auth.covers(req.user, u)) throw new HttpError(403, 'Only for users with at most your own permissions and tablets');
  };
  /** For Auth: how a user will be. Nobody gives more than they have. */
  const asItWillBe = (req) => (next) => guarded(req, next);
  /** For Auth: the access to other organizations after this change. `seen` remembers what it was before, for the log. */
  const centralOf = (req, seen) => (u) => {
    guarded(req, u);
    seen.before = organizations?.central.snapshot(u);
    const { server, organizations: wanted, everywhere } = req.body || {};
    if (organization || [server, wanted, everywhere].every((x) => x === undefined)) return {};
    if (!auth.isServer(req.user)) throw new HttpError(403, SERVER_ONLY);
    return {
      ...(wanted !== undefined && { organizations: organizations.central.clean(wanted, u.organizations) }),
      ...(everywhere !== undefined && { everywhere: organizations.central.cleanEverywhere(everywhere) }),
    };
  };
  app.post('/api/users', usersOnly, recent, json, async (req, res) => {
    const seen = {};
    const { invite, ...body } = req.body || {}; // 'mail' or 'link' instead of a password
    const emailRequired = settings.all.requireEmail;
    if (invite) invitations.check(invite, String(body.email ?? '').trim());
    const u = await auth.create(body, { invited: !!invite, emailRequired, central: centralOf(req, seen), check: asItWillBe(req) });
    log(req, 'Created user', u.username);
    organizations?.central.report(req.user, u, {}, organizations.central.snapshot(u));
    const sent = invite && await invitations.send(u, invite, browserAddress(req));
    res.json({ ...auth.view(u), ...(sent && { invitation: sent }) });
  });
  app.post('/api/users/:id/invite', usersOnly, recent, json, async (req, res) => {
    const u = auth.get(req.params.id);
    guarded(req, u);
    const sent = await invitations.send(u, req.body?.how, browserAddress(req));
    log(req, 'Created a new invitation', u.username);
    res.json({ username: u.username, invitation: sent });
  });
  app.delete('/api/users/:id/invite', usersOnly, (req, res) => {
    const u = auth.get(req.params.id);
    guarded(req, u);
    invitations.withdraw(u);
    log(req, 'Withdrew the invitation', u.username);
    res.json({ ok: true });
  });
  app.post('/api/users/:id/reset', usersOnly, recent, json, async (req, res) => {
    const u = auth.get(req.params.id);
    guarded(req, u);
    const sent = await invitations.reset(u, req.body?.how, browserAddress(req));
    log(req, 'Created a link to choose a new password', u.username);
    res.json({ username: u.username, invitation: { ...sent, reset: true } });
  });
  app.delete('/api/users/:id/reset', usersOnly, (req, res) => {
    const u = auth.get(req.params.id);
    guarded(req, u);
    invitations.withdraw(u, 'reset');
    log(req, 'Withdrew the link to choose a new password', u.username);
    res.json({ ok: true });
  });
  app.delete('/api/users/:id/sessions', usersOnly, recent, (req, res) => {
    const u = auth.get(req.params.id);
    guarded(req, u);
    auth.endSessions(u.id, u.id === req.user.id ? auth.sid(req) : undefined);
    kickEnded();
    log(req, 'Logged out a user everywhere', u.username);
    res.json({ ok: true });
  });
  app.patch('/api/users/:id', usersOnly, recent, json, async (req, res) => {
    const seen = {};
    const { blocked, until } = req.body || {};
    if (req.params.id === req.user.id && (blocked || until)) throw new HttpError(400, 'You cannot block yourself');
    const before = { ...auth.get(req.params.id) };
    const u = await auth.update(req.params.id, req.body || {}, { emailRequired: settings.all.requireEmail, central: centralOf(req, seen), check: asItWillBe(req) });
    log(req, !!u.blocked === !!before.blocked ? 'Changed user' : u.blocked ? 'Blocked user' : 'Unblocked user', u.username);
    notices.changed(u, before);
    organizations?.central.report(req.user, u, seen.before, organizations.central.snapshot(u));
    kick((c) => c.userId === u.id);
    res.json(auth.view(u));
  });
  app.delete('/api/users/:id', usersOnly, recent, (req, res) => {
    guarded(req, auth.get(req.params.id));
    const u = auth.remove(req.params.id);
    log(req, 'Deleted user', u.username);
    organizations?.central.report(req.user, u, organizations.central.snapshot(u), {});
    kick((c) => c.userId === u.id);
    res.json({ ok: true });
  });
  app.post('/api/roles', adminOnly, recent, json, (req, res) => {
    const r = auth.saveRole(null, req.body || {});
    log(req, 'Created role', r.name);
    res.json(r);
  });
  app.patch('/api/roles/:id', adminOnly, recent, json, (req, res) => {
    const central = organizations?.central;
    if (central?.reaches(req.params.id) && !auth.isServer(req.user)) throw new HttpError(403, SERVER_ONLY);
    const elsewhere = (central?.usersOf(req.params.id) || []).map((u) => [u, central.snapshot(u)]);
    const r = auth.saveRole(req.params.id, req.body || {});
    log(req, 'Changed role', r.name);
    for (const [u, before] of elsewhere) central.report(req.user, u, before, central.snapshot(u));
    kick((c) => auth.users.find((u) => u.id === c.userId)?.role === r.id || elsewhere.some(([u]) => u.id === c.userId));
    events.check();
    res.json(r);
  });
  app.delete('/api/roles/:id', adminOnly, recent, (req, res) => {
    log(req, 'Deleted role', auth.removeRole(req.params.id).name);
    res.json({ ok: true });
  });
  app.post('/api/tokens', adminOnly, recent, json, (req, res) => {
    const t = tokens.create(req.body || {}, req.user.username);
    log(req, 'Created API token', t.name);
    res.json(t);
  });
  app.delete('/api/tokens/:id', adminOnly, (req, res) => {
    const t = tokens.list.find((x) => x.id === req.params.id);
    const name = t && tokens.nameOf(t);
    tokens.remove(req.params.id);
    log(req, 'Revoked API token', name);
    events.check();
    res.json({ ok: true });
  });
  app.post('/api/accounts', adminOnly, recent, json, (req, res) => {
    const a = accounts.save(null, req.body || {}, req.user.username);
    log(req, 'Created service account', a.name);
    res.json(a);
  });
  app.patch('/api/accounts/:id', adminOnly, recent, json, (req, res) => {
    const before = accounts.get(req.params.id).enabled;
    const a = accounts.save(req.params.id, req.body || {});
    if (before === a.enabled) log(req, 'Changed service account', a.name);
    else if (a.enabled) log(req, 'Switched on service account', a.name);
    else log(req, 'Switched off service account', a.name);
    events.check();
    res.json(a);
  });
  app.delete('/api/accounts/:id', adminOnly, (req, res) => {
    log(req, 'Deleted service account', accounts.remove(req.params.id).name);
    events.check();
    res.json({ ok: true });
  });
  app.post('/api/accounts/:id/tokens', adminOnly, recent, json, (req, res) => {
    const a = accounts.get(req.params.id);
    const t = tokens.create(req.body || {}, req.user.username, a);
    log(req, 'Created API token', `${a.name}: ${t.name}`);
    res.json(t);
  });
  app.post('/api/enrollments', managerOnly, recent, json, async (req, res) => {
    if (organizations?.manageOnly) throw new HttpError(409, 'This address only manages the server. Add the tablet in an organization');
    devices.checkRoom();
    if (settings.all.httpsOnly && !/^https:/i.test(req.body?.server)) throw new HttpError(400, HTTPS_ONLY);
    const e = await enrollments.create(req.body || {}, req.user.username);
    log(req, 'Created enrollment code', e.name);
    res.json(e);
  });
  app.get('/api/enrollments/:id', managerOnly, recent, async (req, res) => res.json(await enrollments.show(req.params.id)));
  app.delete('/api/enrollments/:id', managerOnly, (req, res) => {
    enrollments.remove(req.params.id);
    log(req, 'Withdrew enrollment code');
    res.json({ ok: true });
  });
  /** A script has the rights of the app, so only administrators decide which ones run. Others can change the rest of such a profile. */
  const checkScripts = (req, old = []) => {
    const wanted = req.body?.scripts;
    const text = (list) => JSON.stringify(list.map((x) => [x?.scriptId, x?.when]));
    if (!req.user.admin && wanted !== undefined && !(Array.isArray(wanted) && text(wanted) === text(old))) throw new HttpError(403, 'Only administrators can change the scripts of a profile');
  };
  app.post('/api/profiles', managerOnly, recent, json, (req, res) => {
    checkScripts(req);
    const p = devices.saveProfile(null, req.body || {});
    log(req, 'Created profile', p.name);
    res.json(Resources.view(p));
  });
  app.patch('/api/profiles/:id', managerOnly, recent, json, (req, res) => {
    checkScripts(req, devices.profile(req.params.id).scripts);
    const p = devices.saveProfile(req.params.id, req.body || {});
    log(req, 'Changed profile', p.name);
    res.json(Resources.view(p));
  });
  app.put('/api/profiles/order', managerOnly, json, (req, res) => {
    devices.orderProfiles(req.body?.ids);
    log(req, 'Changed the order of the profiles');
    res.json({ ok: true });
  });
  app.delete('/api/profiles/:id', managerOnly, (req, res) => {
    workflows.checkUnused({ profile: req.params.id });
    log(req, 'Deleted profile', devices.removeProfile(req.params.id).name);
    res.json({ ok: true });
  });

  /** Changing groups can take away access: those screens connect again, so the tablets disappear and watching stops. */
  const regroup = (change) => {
    const access = () => new Map([...uiClients].map(([ws, { sid }]) => {
      const user = auth.user(sid);
      return [ws, Object.keys(store.data.devices).filter((id) => user && can(user, id))];
    }));
    const before = access();
    const result = change();
    const after = access();
    for (const [ws, ids] of before) if (ids.some((id) => !after.get(ws).includes(id))) ws.close(4003, 'permissions changed');
    broadcast((u) => ({ type: 'groups', groups: groups.visible(u) }));
    events.check();
    return result;
  };
  groups.around = regroup;
  /** Which tablets fit rules that are not saved yet. */
  app.get('/api/groups/preview', managerOnly, (req, res) => {
    let rules;
    try {
      rules = JSON.parse(req.query.rules);
    } catch {
      throw new HttpError(400, 'Invalid request');
    }
    res.json({ devices: groups.preview(rules || {}) });
  });
  app.post('/api/groups', managerOnly, json, (req, res) => {
    const g = regroup(() => groups.save(null, req.body || {}));
    log(req, 'Created group', g.name);
    res.json(g);
  });
  app.patch('/api/groups/:id', managerOnly, json, (req, res) => {
    const g = regroup(() => groups.save(req.params.id, req.body || {}));
    log(req, 'Changed group', g.name);
    res.json(g);
  });
  app.delete('/api/groups/:id', managerOnly, (req, res) => {
    workflows.checkUnused({ group: req.params.id });
    areas.checkUnused(req.params.id);
    metrics.checkUnused({ group: req.params.id });
    log(req, 'Deleted group', regroup(() => groups.remove(req.params.id)).name);
    res.json({ ok: true });
  });

  app.post('/api/workflows', adminOnly, recent, json, (req, res) => {
    const w = workflows.save(null, req.body || {}, req.user.username);
    log(req, 'Created workflow', w.name);
    res.json({ id: w.id });
  });
  app.patch('/api/workflows/:id', adminOnly, recent, json, (req, res) => {
    const before = workflows.get(req.params.id).enabled;
    const w = workflows.save(req.params.id, req.body || {}, req.user.username);
    if (before === w.enabled) log(req, 'Changed workflow', w.name);
    else if (w.enabled) log(req, 'Switched on workflow', w.name);
    else log(req, 'Switched off workflow', w.name);
    res.json({ id: w.id });
  });
  app.delete('/api/workflows/:id', adminOnly, (req, res) => {
    log(req, 'Deleted workflow', workflows.remove(req.params.id).name);
    res.json({ ok: true });
  });

  app.post('/api/scripts', adminOnly, recent, json, (req, res) => {
    const s = scripts.save(null, req.body || {});
    log(req, 'Created script', s.name);
    res.json(s);
  });
  app.patch('/api/scripts/:id', adminOnly, recent, json, (req, res) => {
    const s = scripts.save(req.params.id, req.body || {});
    log(req, 'Changed script', s.name);
    res.json(s);
  });
  app.delete('/api/scripts/:id', adminOnly, (req, res) => {
    metrics.checkUnused({ script: req.params.id });
    log(req, 'Deleted script', scripts.remove(req.params.id).name);
    res.json({ ok: true });
  });

  app.post('/api/metrics', adminOnly, json, (req, res) => {
    const m = metrics.save(null, req.body || {});
    log(req, 'Created measurement', m.name);
    res.json(m);
  });
  app.patch('/api/metrics/:id', adminOnly, json, (req, res) => {
    const m = metrics.save(req.params.id, req.body || {});
    log(req, 'Changed measurement', m.name);
    res.json(m);
  });
  app.delete('/api/metrics/:id', adminOnly, (req, res) => {
    log(req, 'Deleted measurement', metrics.remove(req.params.id).name);
    res.json({ ok: true });
  });

  /** Which tablets are in which area. Not in the overview, because this is location data. */
  app.get('/api/areas', adminOnly, (req, res) => res.json(areas.tablets()));
  app.post('/api/areas', adminOnly, json, (req, res) => {
    const a = areas.save(null, req.body || {});
    log(req, 'Created area', a.name);
    res.json(a);
  });
  app.patch('/api/areas/:id', adminOnly, json, (req, res) => {
    const a = areas.save(req.params.id, req.body || {});
    log(req, 'Changed area', a.name);
    res.json(a);
  });
  app.delete('/api/areas/:id', adminOnly, (req, res) => {
    log(req, 'Deleted area', areas.remove(req.params.id).name);
    res.json({ ok: true });
  });

  // ---------- tablets ----------
  app.get('/api/devices', ({ user }, res) => res.json(Object.keys(store.data.devices).filter((id) => can(user, id)).map((id) => deviceView(user, id))));
  app.get('/api/devices/:id', allowed(), (req, res) => res.json(deviceView(req.user, req.params.id)));
  /** Not for everybody who may change settings, because a group can give users access to the tablet. */
  app.put('/api/devices/:id/groups', managerOnly, json, (req, res) => {
    const d = devices.get(req.params.id);
    regroup(() => groups.assign(d.id, req.body?.groups));
    log(req, 'Changed groups of tablet', [d.name, ...d.groups.map((g) => groups.get(g).name)].join(', '));
    res.json(deviceView(req.user, d.id));
  });
  app.patch('/api/devices/:id', json, (req, res) => {
    const d = allow(req, 'config');
    const { name, config, profileIds, inventory } = req.body || {};
    // Assigning a profile shows its contents, so that is only possible with profiles that this user already sees.
    const known = knownProfiles(req.user);
    if (Array.isArray(profileIds) && profileIds.some((p) => !known.has(p) && store.data.profiles.some((x) => x.id === p))) throw new HttpError(403, 'Only administrators can assign a profile that is on none of your tablets');
    const described = name !== undefined || inventory !== undefined;
    if (described) groups.checkChange(req.user, d, devices.changed(d.id, { name, inventory }));
    if (config || profileIds !== undefined) devices.setConfig(d.id, config, profileIds);
    if (described) devices.describe(d.id, { name, inventory });
    log(req, 'Changed settings', d.name);
    res.json(deviceView(req.user, d.id));
  });
  app.delete('/api/devices/:id', managerOnly, (req, res) => {
    const d = devices.get(req.params.id);
    // Without its enrollment the tablet would never hear that it may unlock.
    if (d.lost) throw new HttpError(409, 'End lost mode first');
    if (!req.user.admin && queue.list(d.id).some((q) => q.action === 'wipe')) throw new HttpError(403, 'A factory reset is waiting for this tablet. Only administrators can delete it now');
    log(req, 'Deleted tablet', d.name);
    devices.remove(req.params.id);
    res.json({ ok: true });
  });
  app.put('/api/devices/:id/lost', adminOnly, json, (req, res) => {
    const d = devices.get(req.params.id);
    const before = d.lost;
    devices.setLost(d.id, req.body || {}, req.user.username);
    if (before) log(req, 'Changed lost mode', d.name);
    else log(req, 'Turned on lost mode', d.name);
    res.json(deviceView(req.user, d.id));
  });
  app.delete('/api/devices/:id/lost', adminOnly, (req, res) => {
    const d = devices.get(req.params.id);
    if (d.lost) {
      devices.setLost(d.id, null);
      log(req, 'Ended lost mode', d.name);
    }
    res.json(deviceView(req.user, d.id));
  });
  /** Moves a tablet to the https address; it tests the address first and otherwise stays on the old one. */
  app.post('/api/devices/:id/move', adminOnly, recent, async (req, res) => {
    const d = devices.get(req.params.id);
    const url = settings.all.httpsUrl;
    if (!url) throw new HttpError(400, 'Fill in the https address under Settings first');
    log(req, 'Moved tablet to https', d.name);
    await devices.send(d.id, 'server', { url, pin: trust(url).pin || '' }, 30000);
    res.json({ ok: true });
  });
  app.post('/api/devices/:id/actions/:action', json, async (req, res) => {
    const { action } = req.params;
    const permission = actionPermission(action);
    const d = allow(req, permission === 'admin' ? undefined : permission);
    if (permission === 'admin' && !req.user.admin) throw new HttpError(403, 'Administrators only');
    if (permission === 'admin') mustBeRecent(req);
    if (action === 'releaseOwner' && d.lost) throw new HttpError(409, 'End lost mode first');
    if (action.startsWith('lock.')) checkLockAction(d, devices.config(d), action);
    const duration = action === 'unlock' && Number.isInteger(req.body?.minutes) && `${req.body.minutes} min`;
    const target = [d.name, req.body?.path || req.body?.package || duration].filter(Boolean).join(', ');
    const message = action === 'message' && devices.messages.add(d.id, actionArgs(action, req.body), req.user.username);
    const offline = () => req.query.queue && QUEUEABLE.has(action) && !devices.conns.has(d.id);
    const enqueue = () => {
      queue.add(d.id, action, message || actionArgs(action, req.body), req.user.username);
      log(req, 'Command queued: {command}', target, { command: action });
      res.json({ queued: true });
    };
    try {
      if (offline()) return enqueue();
    } catch (e) {
      if (message) devices.messages.failed(d.id, message.id, e.message);
      throw e;
    }
    if (!QUIET.has(action)) log(req, 'Command: {command}', target, { command: action });
    try {
      const data = message ? (await devices.messages.deliver(d.id, message)) ?? null : await runAction(devices, d.id, action, req.body);
      if (action === 'wipe') queue.confirmed(d.id, req.user.username);
      res.json({ data });
    } catch (e) {
      // Without confirmation a factory reset stays in the queue, even if the tablet seems connected; repeating it is safe.
      if (action === 'wipe' && req.query.queue && (e.status === 504 || e.status === 409) && store.data.devices[d.id]) return enqueue();
      // It takes a while to notice that a tablet is gone; the command may then be lost halfway.
      if (e.status !== 504 || ONCE.has(action) || !store.data.devices[d.id] || !offline()) {
        if (message) devices.messages.failed(d.id, message.id, e.message);
        throw e;
      }
      enqueue();
    }
  });
  app.post('/api/devices/:id/install/:release', async (req, res) => {
    const d = allow(req, 'apps');
    const r = release(req.params.release);
    if (devices.conns.has(d.id)) devices.checkRelease(d.id, r);
    log(req, 'Installation of {package} {version}', d.name, { package: r.package, version: r.versionName });
    if (!devices.conns.has(d.id)) {
      queue.add(d.id, 'install', { releaseId: r.id, package: r.package }, req.user.username);
      return res.json({ queued: true });
    }
    devices.install(d.id, r).catch(() => {}); // can take minutes; the result is shown with the tablet
    res.json({ ok: true });
  });

  /** Only administrators: a script can read everything that the app knows, secrets included. It never waits in the queue. */
  app.post('/api/devices/:id/script', adminOnly, recent, json, async (req, res) => {
    const d = devices.get(req.params.id);
    const script = scripts.choose(req.body || {});
    if (!devices.conns.has(d.id)) throw new HttpError(409, 'Tablet is offline');
    log(req, 'Ran script', [d.name, script.name].filter(Boolean).join(', '));
    res.json(await scripts.run(d.id, script));
  });

  /** Registers the transfer, instructs the tablet and always cleans up, also after an error. */
  const transfer = async (req, kind, cmd, peer) => {
    const transferId = randomToken(18);
    const timer = setTimeout(() => transfers.delete(transferId), TRANSFER_WAIT);
    transfers.set(transferId, { deviceId: req.params.id, kind, peer, timer });
    try {
      await devices.send(req.params.id, cmd, { path: String(req.query.path || ''), transferId }, TRANSFER_MAX);
    } finally {
      clearTimeout(timer);
      transfers.delete(transferId);
    }
  };
  app.get('/api/devices/:id/file', allowed('files'), (req, res) => {
    log(req, 'Downloaded file', `${devices.get(req.params.id).name}, ${req.query.path}`);
    return transfer(req, 'download', 'fs.send', res);
  });
  app.put('/api/devices/:id/file', allowed('files'), async (req, res) => {
    log(req, 'Uploaded file', `${devices.get(req.params.id).name}, ${req.query.path}`);
    await transfer(req, 'upload', 'fs.receive', req);
    res.json({ ok: true });
  });

  /** Stores an upload and returns its size and hash. */
  const receive = async (req, file) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    await pipeline(req, measured(req), async function* (src) {
      for await (const chunk of src) {
        hash.update(chunk);
        size += chunk.length;
        yield chunk;
      }
    }, await writer(file));
    return { size, sha256: hash.digest('hex') };
  };
  /** Stores an app. `write` puts it in a file and returns its size and hash; `check` can refuse it, or return false to do nothing with it. */
  const addRelease = async (write, check, hold) => {
    const id = randomToken(9);
    const file = store.apkPath({ id });
    try {
      const r = { id, ...(await write(file)), uploadedAt: Date.now(), ...(await readRelease(file, (n) => path.join(dataDir, `upload-${id}-${n}.part`), disk?.meter(2))), ...(hold && { held: true }) };
      if (check?.(r) === false) {
        fs.rmSync(file, { force: true });
        return r;
      }
      if (r.package === AGENT_PACKAGE && r.parts) throw new HttpError(400, 'The MDM app has to be a single APK');
      const known = store.data.releases.find((x) => x.package === r.package);
      if (r.package === AGENT_PACKAGE && known && known.cert !== r.cert) {
        throw new HttpError(409, 'This MDM app is signed with a different key; tablets would refuse the update');
      }
      if (store.data.releases.some((x) => x.package === r.package && x.versionCode === r.versionCode)) {
        throw new HttpError(409, '{package} version {code} already exists; raise the versionCode', { params: { package: r.package, code: r.versionCode } });
      }
      // Without any version of the MDM app no tablet can be added, so the first one skips the cooldown.
      if (r.package === AGENT_PACKAGE && !known) r.released = true;
      store.data.releases.push(r);
      store.flush();
      released();
      return r;
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw e;
    }
  };
  app.put('/api/releases', adminOnly, recent, async (req, res) => {
    const r = await addRelease((file) => receive(req, file), null, req.query.hold);
    log(req, 'Added APK', `${r.package} ${r.versionName}`);
    res.json(r);
  });
  const appSources = new AppSources(store, {
    add: addRelease, version: VERSION, outbound, disk, alerts, changed: () => devices.emit('appSources'),
  });
  const sourceName = (s) => s.repo || `${s.package} (${s.url})`;
  const checkSources = (list) => { appSources.check(list).catch((e) => console.error('Checking the sources of apps failed', e)); };
  app.post('/api/app-sources', adminOnly, recent, json, (req, res) => {
    const s = appSources.create(req.body);
    log(req, 'Added source of an app', sourceName(s));
    checkSources([s]);
    res.json({ id: s.id });
  });
  app.post('/api/app-sources/:id/check', adminOnly, (req, res) => {
    checkSources([appSources.get(req.params.id)]);
    res.json({ ok: true });
  });
  app.patch('/api/app-sources/:id', adminOnly, recent, json, (req, res) => {
    const s = appSources.hold(req.params.id, req.body?.hold);
    log(req, 'Changed source of an app', sourceName(s));
    res.json({ ok: true });
  });
  app.delete('/api/app-sources/:id', adminOnly, (req, res) => {
    log(req, 'Deleted source of an app', sourceName(appSources.remove(req.params.id)));
    res.json({ ok: true });
  });
  /** After a change in the available apps: refresh the screens and bring tablets up to date. */
  const released = () => {
    Object.keys(store.data.devices).forEach((id) => devices.emit('change', id));
    software.syncAll();
  };
  app.patch('/api/releases/:id', adminOnly, json, (req, res) => {
    const r = release(req.params.id);
    if (req.body?.held === false) {
      if (rollouts.uses(r.id)) throw new HttpError(409, 'This APK is part of a rollout; stop it first');
      delete r.held;
      r.released = true; // also ends the cooldown
      log(req, 'Released APK for automatic installation', `${r.package} ${r.versionName}`);
      store.flush();
      released();
    }
    res.json(r);
  });
  app.delete('/api/releases/:id', adminOnly, (req, res) => {
    const r = release(req.params.id);
    if (rollouts.uses(r.id)) throw new HttpError(409, 'This APK is part of a rollout; stop it first');
    store.data.releases = store.data.releases.filter((x) => x !== r);
    log(req, 'Deleted APK', `${r.package} ${r.versionName}`);
    store.flush();
    fs.rmSync(store.apkPath(r), { force: true });
    released();
    res.json({ ok: true });
  });

  app.post('/api/rollouts', adminOnly, json, (req, res) => {
    const r = rollouts.create(req.body || {}, req.user.username);
    if (r.status === 'scheduled') log(req, 'Scheduled rollout', `${r.package} ${r.versionName}`);
    else log(req, 'Started rollout', `${r.package} ${r.versionName}`);
    res.json(r);
  });
  app.post('/api/rollouts/:id/:action', adminOnly, json, (req, res) => {
    const r = rollouts.control(req.params.id, req.params.action, req.body);
    log(req, 'Rollout: {command}', `${r.package} ${r.versionName}`, { command: req.params.action });
    res.json(r);
  });

  app.put('/api/files', adminOnly, async (req, res) => {
    const f = { id: resources.newId(), name: path.basename(String(req.query.name || 'file').replaceAll('\\', '/')).slice(0, 200), uploadedAt: Date.now() };
    try {
      Object.assign(f, await receive(req, store.filePath(f)));
      if (!f.size) throw new HttpError(400, 'The file is empty');
    } catch (e) {
      fs.rmSync(store.filePath(f), { force: true });
      throw e;
    }
    resources.addFile(f);
    log(req, 'Added file', f.name);
    res.json(f);
  });
  app.delete('/api/files/:id', adminOnly, (req, res) => {
    log(req, 'Deleted file', resources.removeFile(req.params.id).name);
    res.json({ ok: true });
  });

  app.put('/api/updates', adminOnly, recent, async (req, res) => {
    const u = await systemUpdates.add(req.query.name, (file) => receive(req, file));
    log(req, 'Added Android update', u.name);
    res.json(u);
  });
  app.delete('/api/updates/:id', adminOnly, (req, res) => {
    log(req, 'Deleted Android update', systemUpdates.remove(req.params.id).name);
    res.json({ ok: true });
  });
  app.get('/api/updates/:id/tablets', adminOnly, (req, res) => res.json(systemUpdates.fits(req.params.id)));
  app.post('/api/devices/:id/system-update', adminOnly, json, (req, res) => {
    const u = systemUpdates.start(req.params.id, req.body?.updateId, req.user.username);
    log(req, 'Started Android update', `${devices.get(req.params.id).name}: ${u.name}`);
    res.json(deviceView(req.user, req.params.id));
  });
  app.delete('/api/devices/:id/system-update', adminOnly, (req, res) => {
    const job = systemUpdates.cancel(req.params.id);
    if (job) log(req, 'Cancelled Android update', `${devices.get(req.params.id).name}: ${job.name}`);
    res.json(deviceView(req.user, req.params.id));
  });

  app.get('/api/devices/:id/history', allowed(), (req, res) => res.json(history.get(req.params.id)));
  app.get('/api/devices/:id/metrics', allowed(), (req, res) => res.json(metrics.history(req.params.id, Number(req.query.days ?? 7))));
  app.get('/api/reports/:report', async (req, res) => res.json(await reports.table(req.user, req.params.report, req.query)));
  app.get('/api/reports/:report/csv', (req, res) => sendCsv(req, res, req.params.report, reports.open(req.user, req.params.report, req.query)));
  async function sendCsv(req, res, report, opened) {
    const language = LANGUAGES.includes(req.query.language) ? req.query.language : req.user.language;
    log(req, 'Downloaded report', report);
    res.set('Cache-Control', 'no-store').attachment(`tablora-${report}-${new Date().toISOString().slice(0, 10)}.csv`);
    await pipeline(reports.csv(opened, language), res).catch((e) => {
      if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw e; // the browser cancelled the download
    });
  }
  app.get('/api/devices/:id/location', allowed('location'), (req, res) => {
    const [from, to] = [req.query.from, req.query.to].map(Number);
    if (!Number.isFinite(from) || !Number.isFinite(to)) throw new HttpError(400, 'Choose a period');
    res.set('Cache-Control', 'no-store').json({ ...locations.view(req.params.id, from, to), areas: areas.of(req.params.id) });
  });
  app.delete('/api/devices/:id/location', adminOnly, (req, res) => {
    const d = devices.get(req.params.id);
    areas.forget(d.id);
    locations.clear(d.id);
    log(req, 'Deleted location history', d.name);
    res.json({ ok: true });
  });
  app.get('/api/devices/:id/usage', allowed('usage'), (req, res) => {
    const { from, to } = req.query;
    if (!isDay(from) || !isDay(to)) throw new HttpError(400, 'Choose a period');
    res.json(usage.view(req.params.id, from, to));
  });
  app.get('/api/devices/:id/logs/:kind', allowed('logs'), (req, res) => {
    const { kind } = req.params;
    if (!['security', 'network'].includes(kind)) throw new HttpError(404, 'Not found');
    const [from, to, offset] = [req.query.from, req.query.to, req.query.offset ?? 0].map(Number);
    if (!Number.isFinite(from) || !Number.isFinite(to) || !Number.isSafeInteger(offset) || offset < 0) throw new HttpError(400, 'Choose a period');
    const text = (v) => (typeof v === 'string' ? v.slice(0, 200) : '');
    res.set('Cache-Control', 'no-store').json({ reporting: tabletLogs.reporting(req.params.id)[kind], ...tabletLogs[kind](req.params.id, { from, to, offset, kind: text(req.query.kind), text: text(req.query.text) }) });
  });
  app.delete('/api/devices/:id/logs', adminOnly, (req, res) => {
    const d = devices.get(req.params.id);
    tabletLogs.clear(d.id);
    log(req, 'Deleted the security log and network log', d.name);
    res.json({ ok: true });
  });
  app.delete('/api/devices/:id/usage', adminOnly, (req, res) => {
    const d = devices.get(req.params.id);
    usage.clear(d.id);
    log(req, 'Deleted usage history', d.name);
    res.json({ ok: true });
  });
  app.delete('/api/devices/:id/queue/:item', (req, res) => {
    const d = allow(req);
    const q = queue.list(d.id).find((x) => x.id === req.params.item);
    if (q && queue.permission(q) !== 'admin') allow(req, queue.permission(q));
    else if (q && !req.user.admin) throw new HttpError(403, 'Administrators only');
    log(req, 'Command cancelled: {command}', d.name, { command: queue.remove(d.id, req.params.item).action });
    res.json({ ok: true });
  });
  /** The certificate of one tablet; the private key goes in, but never out again. */
  app.put('/api/devices/:id/certificates', recent, json, (req, res) => {
    const d = allow(req, 'config');
    const { name } = resources.addClientCert(d.id, req.body || {});
    log(req, 'Added client certificate', [d.name, name].join(', '));
    res.json(deviceView(req.user, d.id));
  });
  app.delete('/api/devices/:id/certificates/:name', (req, res) => {
    const d = allow(req, 'config');
    resources.removeClientCert(d.id, req.params.name);
    log(req, 'Removed client certificate', [d.name, req.params.name].join(', '));
    res.json(deviceView(req.user, d.id));
  });
  app.post('/api/devices/:id/sync', async (req, res) => {
    const d = allow(req, 'config');
    if (!devices.conns.has(d.id)) throw new HttpError(409, 'Tablet is offline');
    software.tries.clear();
    software.sync(d.id);
    await resources.sync(d.id);
    res.json({ ok: true });
  });

  app.post('/api/devices/:id/attestation', async (req, res) => {
    const d = allow(req, 'config');
    await attestation.check(d.id);
    log(req, 'Checked authenticity', d.name);
    res.json({ ok: true });
  });

  app.use((err, req, res, next) => {
    answerError(err, req, res);
  });

  // ---------- websockets ----------
  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  const uiClients = new Map(); // ws -> { sid, userId }
  /** Closes screens of users whose permissions or session changed; the web UI connects again. */
  function kick(match) {
    for (const [ws, c] of uiClients) if (match(c)) ws.close(4003, 'permissions changed');
    organizations?.kick(match);
  }
  /** The same for users of the server who work here; `match` is about their own account. */
  function kickCentral(match) {
    for (const [ws, { sid, central, ip }] of uiClients) if (central && match({ sid, userId: central, ip })) ws.close(4003, 'permissions changed');
  }
  /** Since two-factor authentication became mandatory. */
  const kickWithoutFactor = () => kick((c) => {
    const user = auth.user(c.sid);
    return !user || mustSetup(user, c.sid);
  });
  const deny = (socket, status = '401 Unauthorized') => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);

  const upgrade = (req, socket, head) => {
    // Not every path that a client can send is a valid address; an error here would stop the server.
    if (!URL.canParse(req.url, 'http://x')) return deny(socket);
    const { pathname } = new URL(req.url, 'http://x');
    const { remoteAddress } = socket;
    const secure = !!socket.encrypted || (isProxy(remoteAddress) && forwardedHttps(req));
    // As for other requests: only a proxy may tell the address of the visitor.
    const ip = !socket.encrypted && isProxy(remoteAddress) ? String(req.headers['x-forwarded-for'] || '').split(',').pop().trim() || remoteAddress : remoteAddress;
    if (pathname === '/device/ws') {
      if (settings.all.httpsOnly && !secure) return deny(socket, '403 Forbidden');
      const id = devices.authenticate(req);
      if (!id) return deny(socket);
      return wss.handleUpgrade(req, socket, head, (ws) => devices.attach(id, ws, secure));
    }
    if (pathname === '/api/events') {
      if (!(secure || allowHttp)) return deny(socket, '403 Forbidden');
      let user;
      try {
        user = tokens.check(req.headers.authorization, ip);
      } catch (e) {
        return deny(socket, { 403: '403 Forbidden', 429: '429 Too Many Requests' }[e.status]);
      }
      if (!user) return deny(socket);
      if (events.full(user)) return deny(socket, '429 Too Many Requests');
      return wss.handleUpgrade(req, socket, head, (ws) => events.attach(ws, user));
    }
    if (pathname === '/api/ws') {
      let sameOrigin = false;
      try {
        sameOrigin = new URL(req.headers.origin).host === req.headers.host;
      } catch { /* no valid Origin */ }
      const sid = auth.sid(req);
      const user = auth.user(sid);
      if (!sameOrigin || !user || mustSetup(user, sid) || !mayFrom(user, ip) || !(secure || allowHttp)) return deny(socket);
      return wss.handleUpgrade(req, socket, head, (ws) => attachUi(ws, sid, user, ip));
    }
    deny(socket);
  };

  function attachUi(ws, sid, { id: userId, central }, ip) {
    uiClients.set(ws, { sid, userId, central, ip });
    let watching = null;
    const stop = () => {
      if (watching) devices.screens.unwatch(watching, ws);
      watching = null;
    };
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      stop();
      uiClients.delete(ws);
    });
    ws.on('message', async (data) => {
      try {
        const m = JSON.parse(data.toString());
        const user = auth.user(sid);
        if (!user || mustSetup(user, sid)) return ws.close(4003, 'session expired');
        if (m.type === 'watch') {
          stop();
          const d = devices.get(m.device);
          if (!can(user, d.id, 'remote')) throw new HttpError(403, 'You do not have permission for the remote screen');
          store.audit(user.username, 'Opened remote screen', d.name);
          watching = m.device;
          await devices.screens.watch(m.device, ws, m.video === true);
        } else if (m.type === 'unwatch') stop();
        else if (m.type === 'watch.seen') watching && devices.screens.seen(watching, ws, m.n);
        else if (m.type === 'watch.again') watching && devices.screens.again(watching, ws);
        else if (m.type === 'watch.images') watching && devices.screens.imagesOnly(watching, ws);
        else if (watching && INPUTS.has(m.type) && can(user, watching, 'remote')) {
          auth.active(sid);
          devices.cast(watching, m.type, m.args);
        }
      } catch (e) {
        if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'error', message: e.template || e.message, params: e.params }));
      }
    });
  }

  const broadcast = (make) => {
    for (const [ws, { sid }] of uiClients) {
      const user = auth.user(sid);
      const m = user && ws.readyState === ws.OPEN && make(user);
      if (m) ws.send(JSON.stringify(m));
    }
  };
  let changing = null;
  /** Tells the open screens that the overview is different; several changes in a row count as one. */
  function changed() {
    changing ??= setTimeout(() => {
      changing = null;
      broadcast(() => ({ type: 'changed' }));
    }, 100).unref();
  }
  devices.on('change', (id) => broadcast((u) => can(u, id) && { type: 'device', device: deviceView(u, id) }));
  for (const event of ['alerts', 'measured']) devices.on(event, (id) => broadcast((u) => can(u, id) && { type: 'device', device: deviceView(u, id) }));
  // Without the position itself: the page fetches that.
  devices.on('located', (id) => broadcast((u) => can(u, id, 'location') && { type: 'located', tablet: id }));
  devices.on('used', (id) => {
    alerts.check(id);
    broadcast((u) => can(u, id, 'usage') && { type: 'used', tablet: id });
  });
  devices.on('logged', (id) => broadcast((u) => can(u, id, 'logs') && { type: 'logged', tablet: id }));
  devices.on('removed', (id) => broadcast(() => ({ type: 'removed', id })));
  devices.on('rollouts', () => broadcast((u) => u.admin && { type: 'rollouts', rollouts: store.data.rollouts }));
  // A new version is in the list of apps, which everybody fetches again.
  devices.on('appSources', () => broadcast((u) => u.admin && { type: 'appSources', appSources: appSources.view(), releases: releaseViews() }));
  devices.on('workflows', () => broadcast((u) => u.admin && { type: 'workflows', workflows: workflows.view() }));
  const beat = setInterval(() => {
    devices.heartbeat();
    kick((c) => !auth.user(c.sid));
    events.beat();
  }, 25000);
  const minute = setInterval(async () => {
    enrollments.purge();
    try {
      history.tick();
      locations.tick();
      usage.tick();
      systemUpdates.tick();
      tabletLogs.tick();
      metrics.tick();
    } catch (e) {
      console.error('Saving measurements failed', e); // a full disk, for example; the rest has to go on
    }
    groups.refresh();
    workflows.tick();
    rollouts.tick();
    queue.tick();
    software.tick();
    resources.syncAll();
    attestation.tick();
    appSources.tick();
    organizations?.tick().catch((e) => console.error('Checking the organizations failed', e));
    for (const account of review.forgotten()) alerts.event('the account {name} has not been used for {days} days', account, undefined, { event: 'unused' });
    for (const end of tokens.ending()) alerts.event('the API token {name} ends in {days} day(s), and then whatever uses it stops working', end, undefined, { event: 'token' });
    const r = await backups.tick();
    if (r?.error) alerts.event('daily backup failed: {reason}', { reason: r.error }, undefined, { event: 'backup' });
  }, 60_000);
  const daily = setInterval(() => {
    store.trim(Date.now() - settings.all.log.days * 86400_000);
    tls?.load(certNames()).catch((e) => console.error('Renewing the certificate failed', e));
    const days = tls?.custom && !settings.all.trustProxy && Math.floor((tls.custom.validTo - Date.now()) / 86400_000);
    if (typeof days === 'number' && days < 14) alerts.event('the certificate of the server expires in {days} day(s)', { days: Math.max(0, days) }, undefined, { event: 'certificate' });
  }, 24 * 3600_000);
  const requests = new Set(); // answers that are still being sent, of another organization; see Router
  const close = () => {
    [beat, minute, daily].forEach(clearInterval);
    alerts.close();
    syslog.close();
    appSources.close();
    workflows.close();
    homeAssistant.close();
    for (const res of requests) res.destroy();
    wss.clients.forEach((c) => c.terminate());
    store.close();
  };
  groups.refresh(); // what became too old while the server was off
  return { id: organization?.id ?? null, app, systemUpdates, tabletLogs, syslog, appSources, upgrade, requests, kickCentral, kickWithoutFactor, mayFrom, review, close, store, groups, accounts, tokens, events, database, devices, scripts, auth, oidc, invitations, notices, enrollments, settings, mailer, webhook, alerts, backups, tls, queue, rollouts, software, resources, history, metrics, locations, usage, workflows, areas, attestation, homeAssistant, applySettings };
}
