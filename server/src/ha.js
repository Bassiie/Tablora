import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { VERSION, createApp } from './app.js';
import { Auth } from './auth.js';
import { DB_FILE, readUsers } from './database.js';
import { HttpError } from './errors.js';
import { Link } from './haLink.js';
import { page } from './haPage.js';
import { keepWipes } from './queue.js';
import { Feed, Replica, keyProof, preserve, unitDir } from './replication.js';
import { randomToken } from './store.js';
import { Tls } from './tls.js';
import { Vault } from './vault.js';

const STATE_FILE = 'ha.json';
const PING = 2000;
/** While handing over, the active server waits this long for the other one before it goes on by itself. */
const HAND_OVER = 60_000;
/** The active server is silent while it copies a large database for us. */
const COPYING = 120_000;
/** After this the administrators get an alert that there is no standby server. */
const ALONE = 5 * 60_000;
/** Shorter than this and the active server cannot stop in time when it is the one that is cut off. */
const MIN_TAKEOVER = 15;

const seconds = (ms) => Math.round(ms / 1000);
const parts = (v) => v.split('.').map(Number);
const older = (a, b) => { const [x, y] = [parts(a), parts(b)]; const i = x.findIndex((n, k) => n !== y[k]); return i >= 0 && x[i] < y[i]; };

/** The settings, from the environment. Without HA_PARTNER there is no standby server, and null comes back. */
export function readConfig({ HA_PARTNER, HA_SECRET_FILE, HA_ROLE, HA_TAKEOVER_SECONDS, HA_WITNESS }) {
  if (!HA_PARTNER) return null;
  const stop = (text) => { throw new Error(text); };
  if (!URL.canParse(HA_PARTNER) || new URL(HA_PARTNER).protocol !== 'https:') stop('HA_PARTNER must be the https address of the other server, such as https://192.168.1.11:8443');
  if (!['active', 'standby'].includes(HA_ROLE)) stop('HA_ROLE must be active or standby');
  let secret = '';
  try {
    secret = fs.readFileSync(HA_SECRET_FILE || '', 'utf8').trim();
  } catch { /* see below */ }
  if (secret.length < 32) stop('HA_SECRET_FILE must be a file with at least 32 characters, the same on both servers, for example from: openssl rand -base64 32');
  const takeover = HA_TAKEOVER_SECONDS ? Number(HA_TAKEOVER_SECONDS) : null;
  if (takeover !== null && !(takeover >= MIN_TAKEOVER)) stop(`HA_TAKEOVER_SECONDS must be at least ${MIN_TAKEOVER}, or empty to take over by hand only`);
  const [, host, port] = /^(?:\[?)([^\]]+?)(?:\]?):(\d+)$/.exec(HA_WITNESS || '') || [];
  if (HA_WITNESS && !host) stop('HA_WITNESS must be an address with a port, such as 192.168.1.1:80');
  return { partner: new URL(HA_PARTNER).origin, secret, role: HA_ROLE, takeover, witness: host ? { host, port: Number(port) } : null };
}

/** Whether there is anything at this address. A refusal is an answer as well. */
const reachable = ({ host, port }) => new Promise((resolve) => {
  const s = net.connect({ host, port, timeout: 1500 });
  const done = (ok) => { s.destroy(); resolve(ok); };
  s.on('connect', () => done(true)).on('timeout', () => done(false)).on('error', (e) => done(e.code === 'ECONNREFUSED'));
});

/**
 * Two servers, of which one is active. The other one follows it and can take its place.
 *
 * Every takeover raises the `epoch`. Whoever sees a higher one than its own has been replaced: it stops at once, keeps its own data aside and starts to
 * follow. Two servers cannot tell a broken network from a broken partner, so for a while both can be active; the epoch settles it as soon as they
 * reach each other. With a witness, a server that lost everything around it stops by itself.
 */
export class Ha {
  /** `config` comes from readConfig; `options` are those of createApp. */
  constructor(config, options) {
    Object.assign(this, { config, options, dataDir: options.dataDir, vault: Vault.read(options.keyFile) });
    this.app = null; // only while this server is in use
    this.feed = null;
    this.replica = null;
    this.contact = 0; // when the other server last said something that was really from it
    this.other = null; // what it said
    this.problem = null; // { msg, params } why following does not work
    this.held = null; // text: why the active server is not in use
    this.answers = new Set();
    this.busy = false;
    this.startedAt = Date.now();
    this.stopped = new AbortController();
    this.link = new Link(config.secret, () => this.me(), (other) => this.hear(other));
    this.own = new Tls(path.join(this.dataDir, 'ha'), this.vault);
  }

  // ---------- state ----------

  /** The role is kept, because after a restart HA_ROLE can be out of date. */
  readState() {
    const file = path.join(this.dataDir, STATE_FILE);
    if (fs.existsSync(file)) this.state = JSON.parse(fs.readFileSync(file, 'utf8'));
    else this.save({ id: randomToken(6), role: this.config.role, epoch: this.config.role === 'active' ? 1 : 0, replica: false, synced: null });
  }

  save(patch) {
    this.state = { ...this.state, ...patch };
    const file = path.join(this.dataDir, STATE_FILE);
    const fd = fs.openSync(`${file}.tmp`, 'w', 0o600);
    fs.writeSync(fd, JSON.stringify(this.state));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fs.renameSync(`${file}.tmp`, file);
  }

  me() {
    const { id, role, epoch } = this.state;
    return { id, role, epoch, serving: !!this.app, busy: this.busy, version: VERSION };
  }

  get active() {
    return this.state.role === 'active';
  }

  // ---------- starting and stopping ----------

  async start(port, httpsPort, host) {
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.readState();
    await this.own.load([]);
    this.http = http.createServer((req, res) => this.handle(req, res));
    this.https = https.createServer(this.own.context, (req, res) => this.handle(req, res));
    for (const s of [this.http, this.https]) {
      s.requestTimeout = 0; // as in createApp
      s.on('upgrade', (req, socket, head) => {
        socket.on('error', () => socket.destroy());
        if (this.app) this.server(req).emit('upgrade', req, socket, head);
        else socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      });
    }
    await Promise.all([[this.http, port], [this.https, httpsPort]].map(([s, p]) => new Promise((resolve, reject) => { s.once('error', reject).listen(p, host, resolve); })));
    this.running = this.active ? this.lead() : this.follow();
    this.running.catch((e) => this.fail(e));
  }

  /** Something that should not happen: start again with everything, as without a standby server. */
  fail(e) {
    if (this.stopped.signal.aborted) return;
    console.error(e);
    process.exit(1);
  }

  async stop() {
    this.stopped.abort();
    this.shut();
    await this.replica?.close();
    this.link.close();
    for (const s of [this.http, this.https]) {
      s?.close();
      s?.closeAllConnections();
    }
  }

  wait(ms) {
    return sleep(ms, null, { signal: this.stopped.signal }).catch(() => {});
  }

  // ---------- the active server ----------

  /** The app answers through its own servers, which do not listen themselves. */
  server(req) {
    return req.socket.encrypted ? this.app.httpsServer : this.app.server;
  }

  async open() {
    const app = await createApp({ ...this.options, tls: true, standby: () => this.summary() });
    if (this.stopped.signal.aborted) return app.close();
    // Without knowing what was cancelled in the last moments, erasing a tablet is too much of a risk. The administrators get to know which ones.
    if (this.state.unplanned) {
      for (const a of [app, ...app.organizations.running.values()]) {
        const dropped = keepWipes(a.store.data, { devices: {} });
        for (const name of dropped) a.alerts.event('the waiting factory reset was cancelled because another server took over; start it again if it is still needed', {}, name, { event: 'wipe' });
        a.store.flush();
      }
      app.alerts.event('the standby server took over', {}, undefined, { event: 'standby' });
    }
    this.save({ unplanned: false, replica: false, synced: null });
    this.feed = new Feed(app, this.dataDir);
    app.tls.servers.add(this.https);
    this.https.setSecureContext(app.tls.context);
    this.held = null;
    this.app = app;
    this.openedAt = Date.now();
    console.log(`This server is active (epoch ${this.state.epoch})`);
    if (app.auth.needsSetup) console.log(`  New server: open https://<address of this server> to set it up.\n  Setup code: ${app.auth.setupCode}`);
  }

  /** Stops using the data. What the other server did not get yet stays available for it. */
  shut() {
    const { app, feed } = this;
    if (!app) return;
    this.app = null;
    this.https.setSecureContext(this.own.context);
    feed.finish(() => app.close());
    for (const res of this.answers) res.destroy();
    this.answers.clear();
  }

  async lead() {
    // After an interruption the other server may have taken over. It says so, if it can be reached.
    if (!this.app) this.held = 'Looking for the other server first';
    for (let i = 0; i < 3 && !this.other && !this.stopped.signal.aborted; i++) {
      await this.ping();
      if (!this.other) await this.wait(1000);
    }
    const { takeover, witness } = this.config;
    while (this.active && !this.stopped.signal.aborted) {
      const { other } = this;
      const near = !!other && Date.now() - this.contact < PING * 3;
      if (other && other.epoch > this.state.epoch) {
        if (other.role !== 'active') this.hold('The other server has newer data, but is not active. Take over there');
        else return this.replaced(other);
      } else if (near && other.role === 'active' && other.epoch === this.state.epoch) {
        this.hold('Both servers are active. Set HA_ROLE=standby for the new one and empty its data folder');
      } else if (this.handing && !(near && !other.busy) && Date.now() < this.handing + HAND_OVER) {
        if (near) this.handing = Date.now();
      } else if (this.fenced && !near) {
        // Only the other server can tell whether it took over in the meantime.
      } else if (!this.app && takeover && witness && !near && !(await reachable(witness))) {
        this.hold('Neither the other server nor the witness can be reached');
      } else {
        this.fenced = false;
        this.handing = null;
        if (!this.app) await this.open();
        const silent = Date.now() - this.contact;
        // Both gone at the same time: then this server is the one that is cut off, and the other one is about to take over.
        if (takeover && witness && silent > takeover * 600 && silent < takeover * 1600 && !(await reachable(witness)) && Date.now() - this.contact >= silent) {
          this.fenced = true;
          this.hold('Neither the other server nor the witness can be reached');
        }
      }
      this.watch();
      await this.wait(Date.now() - this.contact < PING * 2 ? PING : 500);
      if (this.active) await this.ping();
    }
  }

  hold(text) {
    if (this.held === text) return;
    this.held = text;
    console.warn(`This server is not in use: ${text}`);
    this.shut();
  }

  async ping() {
    await this.link.ask(this.config.partner, '/ha/status', {}, { idle: 2000 }).catch(() => {});
  }

  /** From every message of the other server, in both directions. */
  hear(other) {
    if (typeof other?.epoch !== 'number') return; // the command on this server itself
    this.other = other;
    this.contact = Date.now();
    // Do not wait for the next round: from here on nothing may change in the data.
    if (this.app && this.active && other.role === 'active' && other.epoch > this.state.epoch) this.hold('Another server took over');
  }

  /** The other server took over. */
  async replaced(other) {
    const clean = !!this.handing;
    this.handing = null;
    this.shut();
    this.feed?.streams.clear();
    this.save({ role: 'standby', epoch: other.epoch, replica: clean, synced: null });
    console.log(`Another server is active now (epoch ${other.epoch}); this one is the standby server`);
    return this.follow();
  }

  /** The other server asks to take over. From here on nothing changes, so it can fetch the last bit. */
  stepDown() {
    if (!this.app) throw new HttpError(409, 'The other server is not active');
    this.handing = Date.now();
    this.hold('The other server is taking over');
  }

  /** An alert if there has been nobody to take over for a while. */
  watch() {
    if (!this.app) return;
    const alone = Date.now() - Math.max(this.contact, this.openedAt) > ALONE;
    if (alone === !!this.alone) return;
    this.alone = alone;
    if (alone) this.app.alerts.event('the standby server cannot be reached', {}, undefined, { event: 'standby' });
    else this.app.alerts.event('the standby server can be reached again', {}, undefined, { event: 'standby', recovery: true });
  }

  /** For the administrators, on the page about this server. */
  summary() {
    return { contact: this.contact || null, near: Date.now() - this.contact < PING * 5, synced: !!this.other?.synced };
  }

  // ---------- the standby server ----------

  async follow() {
    if (!this.state.replica) {
      const kept = preserve(this.dataDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-epoch${this.state.epoch}`);
      if (kept) console.log(`The data of this server from before it became the standby server is in ${kept}`);
      this.save({ replica: true, synced: null });
    }
    this.held = null;
    const alive = () => { this.contact = Date.now(); };
    this.replica = new Replica(this.dataDir, (p, body) => this.link.open(this.config.partner, p, body, { alive, idle: COPYING }));
    this.login = null;
    this.since = Date.now();
    const { replica } = this;
    while (!this.active && !this.stopped.signal.aborted) {
      if (this.busy) {
        await this.wait(200);
        continue;
      }
      try {
        this.pulling = this.pull(alive);
        await this.pulling;
        this.problem = null;
      } catch (e) {
        if (this.active || this.stopped.signal.aborted) break;
        const gone = !e.refused;
        const reason = e.code || e.message;
        const problem = !gone ? { msg: e.template || e.message, params: e.params }
          : Date.now() - this.contact < PING ? { msg: 'Copying the data failed ({reason})', params: { reason } } // a full disk, for example
            : { msg: 'The active server cannot be reached ({reason})', params: { reason } };
        if (problem.msg !== this.problem?.msg) console.warn(`Following the active server does not work: ${e.message}`);
        if (e.refused) this.contact = Date.now(); // there is something, so nobody has to take over
        const stuck = e.refused ? null : await this.automatic().catch((x) => console.error(`Taking over failed: ${x.message}`));
        this.problem = stuck || problem;
        await this.wait(1000);
      }
    }
    if (this.active && !this.stopped.signal.aborted) return this.lead();
    await replica.close();
  }

  async pull(alive) {
    const { replica } = this;
    const nonce = randomToken();
    const r = await this.link.ask(this.config.partner, '/ha/pull', { nonce, at: replica.at, tag: replica.tag, synced: replica.complete }, { alive });
    if (r.key !== keyProof(this.vault, nonce)) throw Object.assign(new Error('The servers have different keys. Both need the same SECRET_KEY_FILE'), { refused: true });
    if (r.me.epoch < this.state.epoch) throw Object.assign(new Error('The other server has older data than this one'), { refused: true });
    await replica.apply(r);
    if (r.me.epoch !== this.state.epoch) this.save({ epoch: r.me.epoch });
    if (!replica.hasData) return r;
    this.syncedAt = Date.now();
    if (this.state.synced?.version !== r.me.version) this.save({ synced: { version: r.me.version } });
    return r;
  }

  /** Why this server cannot take over, or null. */
  get obstacle() {
    if (!this.state.synced) return { msg: 'This server does not have the data yet' };
    if (older(VERSION, this.state.synced.version)) return { msg: 'This server has an older version ({mine}) than the data ({theirs}). Update it first', params: { mine: VERSION, theirs: this.state.synced.version } };
    return null;
  }

  /** Takes over if it is time for that. Returns why not, if somebody should know. */
  async automatic() {
    const { takeover, witness } = this.config;
    const silent = () => Date.now() - Math.max(this.contact, this.since);
    if (!takeover || this.busy || this.obstacle || silent() < takeover * 1000) return null;
    if (witness && !(await reachable(witness))) return { msg: 'Neither the active server nor the witness can be reached, so this server does not take over by itself' };
    console.warn(`The active server has been silent for ${seconds(silent())} seconds; taking over`);
    await this.takeOver({ force: true });
    return null;
  }

  /** Makes this the active server. `force`: also if the other one cannot be reached, so nobody knows whether it is still in use. */
  async takeOver({ force = false } = {}) {
    if (this.active) {
      if (this.app || this.handing) throw new HttpError(409, 'This server is already active');
      // It holds back, and somebody decides that it should not.
      if (!force) throw new HttpError(409, 'The active server cannot be reached. Make sure that it is really off, and then confirm that');
      this.save({ epoch: Math.max(this.state.epoch, this.other?.epoch || 0) + 1 });
      this.fenced = false;
      this.other = null;
      return;
    }
    if (this.busy) throw new HttpError(409, 'This server is already taking over');
    if (this.obstacle) throw new HttpError(409, this.obstacle.msg, { params: this.obstacle.params });
    this.busy = true;
    const { replica } = this;
    let beat;
    try {
      await this.pulling?.catch(() => {});
      const { partner } = this.config;
      const other = (await this.link.ask(partner, '/ha/status', {}, { idle: 3000 }).catch(() => null))?.me;
      if (!other && !force) throw new HttpError(409, 'The active server cannot be reached. Make sure that it is really off, and then confirm that');
      const planned = !!other?.serving && other.role === 'active';
      if (planned) {
        if (!replica.complete) throw new HttpError(409, 'This server is still copying. Wait until it is up to date');
        await this.link.ask(partner, '/ha/stepdown');
        // It waits as long as it hears something.
        beat = setInterval(() => this.ping(), PING);
        for (let last = false; !last || !replica.complete;) {
          last = (await this.pull()).last;
          if (last && !replica.complete) await this.wait(200);
        }
      }
      const before = this.state;
      await replica.close();
      try {
        this.save({ unplanned: !planned });
        await this.open();
      } catch (e) {
        this.state = before;
        this.save({ replica: true });
        throw e;
      }
      // Only now is it official; until here the other server can go on.
      this.save({ role: 'active', epoch: Math.max(this.state.epoch, other?.epoch || 0) + 1 });
      console.log(`Took over ${planned ? 'from the other server' : 'without the other server'} (epoch ${this.state.epoch})`);
      if (planned) await this.ping();
    } catch (e) {
      if (!this.active) {
        this.shut();
        this.feed = null;
        if (replica.stopped) {
          // The databases may have been touched, so everything is compared again.
          this.replica = Object.assign(replica, { stopped: false, tag: null, meta: null });
        }
      }
      throw e;
    } finally {
      clearInterval(beat);
      this.busy = false;
    }
  }

  // ---------- requests ----------

  handle(req, res) {
    const [url] = req.url.split('?');
    if (url.startsWith('/ha/')) return void this.between(req, res, url);
    if (this.app) {
      this.answers.add(res);
      res.on('close', () => this.answers.delete(res));
      return this.server(req).emit('request', req, res);
    }
    const send = (status, body, type = 'application/json; charset=utf-8') => {
      res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(status === 503 && { 'Retry-After': '5' }) });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    };
    if (url === '/health') return send(200, { ok: true, standby: !this.active });
    if (url === '/ready') return send(503, { ok: false, standby: !this.active });
    if (/^\/(device|enroll|api)(\/|$)/i.test(url)) return send(503, { error: 'This server is not in use', msg: 'This server is not in use' });
    return void page(this, req, res, send).catch((e) => {
      console.error(e);
      if (!res.headersSent) send(500, 'Internal error', 'text/plain');
    });
  }

  /** From the other server, or from the command on this one; see takeover.js. */
  async between(req, res, url) {
    const send = (status, body) => {
      res.sign?.(status);
      const text = JSON.stringify(body);
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }).end(text);
    };
    let tmp;
    try {
      if (req.method !== 'POST') throw new HttpError(404, 'Not found');
      const body = await this.link.receive(req, res);
      const file = async (p, headers) => {
        const { size } = fs.statSync(p);
        res.sign(200);
        res.writeHead(200, { 'Content-Length': size, ...headers });
        const stream = fs.createReadStream(p);
        stream.on('error', () => res.destroy()).pipe(res);
        await new Promise((resolve) => { res.on('close', () => { stream.destroy(); resolve(); }); });
      };
      const feed = () => {
        if (!this.feed || !this.active) throw new HttpError(409, 'The other server is not active');
        return this.feed;
      };
      switch (url) {
        case '/ha/status': return send(200, { me: this.me() });
        case '/ha/pull': {
          if (this.other) this.other.synced = !!body.synced;
          const r = await feed().pull({ at: body.at, tag: body.tag });
          return send(200, { ...r, key: keyProof(this.vault, String(body.nonce)), me: this.me() });
        }
        case '/ha/copy': {
          const { file: p, at } = feed().copy(String(body.unit));
          tmp = p;
          return await file(p, { 'X-At': at });
        }
        case '/ha/file': return await file(feed().file(body));
        case '/ha/stepdown': this.stepDown(); return send(200, { me: this.me() });
        case '/ha/view': return send(200, this.view());
        case '/ha/takeover': await this.takeOver({ force: !!body.force }); return send(200, this.view());
        default: throw new HttpError(404, 'Not found');
      }
    } catch (e) {
      if (!e.status && !req.destroyed) console.error(e);
      if (res.headersSent) res.destroy();
      else send(e.status || 500, { msg: e.template || e.message, params: e.params });
    } finally {
      if (tmp) fs.rmSync(tmp, { force: true });
    }
  }

  /** For the status page and the command. */
  view() {
    const { replica } = this;
    return {
      ...this.me(), held: this.held, problem: this.problem, automatic: this.config.takeover, obstacle: this.active ? null : this.obstacle,
      contact: this.contact || null, syncedAt: this.syncedAt || null, complete: !this.active && !!replica?.complete, missing: replica?.missing || 0, fileError: replica?.fileError || '',
    };
  }

  /** Checks somebody who manages the server with the users from the active server. */
  async authenticate(ip, { user, password, code }) {
    let data;
    try {
      data = readUsers(path.join(unitDir(this.dataDir, ''), DB_FILE), this.vault);
    } catch {
      throw new HttpError(409, 'This server does not have the data yet');
    }
    this.login ||= Object.assign(new Auth({ data, flush() {} }), { dummy: `scrypt16:${randomToken(16)}:${randomToken(32)}` });
    // A code works once, also here.
    const last = new Map(this.login.store.data.users.map((u) => [u.id, u.totp?.last]));
    for (const u of data.users) if (u.totp && last.get(u.id) > (u.totp.last || 0)) u.totp.last = last.get(u.id);
    this.login.store.data = data;
    const { user: found } = await this.login.login(ip, user, password, code);
    if (!found.admin) throw new HttpError(403, 'Only administrators can do this');
    // With data from before 0.9.9 nobody has this right yet; see claimServer.
    if (!found.server && data.users.some((u) => u.admin && u.server)) throw new HttpError(403, 'Only for users who manage the server');
    return found.username;
  }
}
