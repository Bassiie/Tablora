import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import { once } from 'node:events';
import { format } from './i18n.js';
import { PRIVATE } from './outbound.js';

const BATCH = 200;
/** Events of tablets that wait in memory; lines of the log itself are never lost, because they are in the database. */
const MAX_EVENTS = 5000;
const SOON = 1000;
const RETRY = [5, 30, 120, 300].map((s) => s * 1000);
const WAIT = 10_000;
const AUDIT = 13; // the facility for a log of who did what
const INFO = 6, WARNING = 4;
const BAD = /\b(failed|refused|wrong|blocked|too many)\b/i;

const plain = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');
/** A name in the header can only have visible ASCII. */
const word = (v) => String(v).replace(/[^\x21-\x7e]/g, '').slice(0, 255) || '-';

/** One message as RFC 5424 describes it: { at, source, bad, text, fields }. */
export const message = (m, { host, json }) => `<${AUDIT * 8 + (m.bad ? WARNING : INFO)}>1 ${new Date(m.at).toISOString()} ${word(host)} tablora - ${word(m.source)} - ${json ? JSON.stringify({ time: new Date(m.at).toISOString(), source: m.source, ...m.fields, message: m.text }) : plain(m.text)}`;

const fromLog = ({ id, at, user, action, target, params }) => {
  const what = format(action, params);
  return { at, source: 'audit', bad: BAD.test(action), text: `${user}: ${what}${target ? ` (${target})` : ''}`, fields: { id, user, action, target, ...(params && { params }) } };
};
const fromTablet = (tablet, tabletId, kind, r) => (kind === 'network'
  ? { at: r.at, source: 'network', bad: false, text: `${tablet}: ${r.app} ${r.port ? `connected to ${r.host} port ${r.port}` : `looked up ${r.host}`} (${r.count}x)`, fields: { tablet, tabletId, app: r.app, host: r.host, port: r.port, count: r.count } }
  : { at: r.at, source: 'security', bad: r.bad, text: `${tablet}: ${format(r.msg, r.params)}`, fields: { tablet, tabletId, kind: r.kind, event: r.params.tag } });

/** A connection to a syslog server. Every error has a short reason as its message. */
class Connection {
  constructor(s, outbound) {
    Object.assign(this, { s, outbound, closed: false });
  }

  async open() {
    const { host, port, protocol, insecure } = this.s;
    const checked = this.outbound?.options(host) || {};
    if (protocol === 'udp') {
      const { address, family } = await new Promise((resolve, reject) => (checked.lookup || dns.lookup)(host, {}, (e, address, family) => (e ? reject(e) : resolve({ address, family }))));
      this.address = address;
      this.udp = dgram.createSocket(family === 6 ? 'udp6' : 'udp4');
      this.udp.on('error', () => this.close());
      return;
    }
    const options = { host, port, ...checked };
    this.socket = protocol === 'tls' ? tls.connect({ ...options, rejectUnauthorized: !insecure, ...(!net.isIP(host) && { servername: host }) }) : net.connect(options);
    this.socket.on('error', (e) => { this.error = e; });
    this.socket.on('close', () => { this.closed = true; });
    this.socket.on('end', () => this.close());
    this.socket.resume(); // nobody answers, but otherwise we never notice the end
    try {
      await once(this.socket, protocol === 'tls' ? 'secureConnect' : 'connect', { signal: AbortSignal.timeout(WAIT) });
    } catch (e) {
      this.close();
      throw e.name === 'AbortError' ? Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) : e;
    }
    this.socket.setKeepAlive(true, 60_000);
  }

  /** Over TCP every message has its length in front, so a strange character in it can never become a second message. */
  send(text) {
    if (this.closed) return Promise.reject(this.error || Object.assign(new Error('closed'), { code: 'ECONNRESET' }));
    const body = Buffer.from(text);
    if (this.udp) return new Promise((resolve, reject) => { this.udp.send(body, this.s.port, this.address, (e) => (e ? reject(e) : resolve())); });
    return new Promise((resolve, reject) => {
      const fail = () => done(this.error || Object.assign(new Error('closed'), { code: 'ECONNRESET' }));
      const timer = setTimeout(() => { this.error = Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }); this.close(); }, WAIT);
      const done = (e) => { clearTimeout(timer); this.socket.off('close', fail); if (e) reject(e); else resolve(); };
      this.socket.once('close', fail);
      this.socket.write(Buffer.concat([Buffer.from(`${body.length} `), body]), done);
    });
  }

  /** Waits until everything is on its way. */
  async end() {
    if (this.socket && !this.closed) await new Promise((resolve) => { this.socket.once('close', resolve); this.socket.end(); setTimeout(() => { this.close(); resolve(); }, 1000).unref(); });
    this.close();
  }

  close() {
    if (this.udp && !this.closed) this.udp.close();
    this.closed = true;
    this.socket?.destroy();
  }
}

const reason = (e) => (e.code === PRIVATE ? e.message : e.code || e.message);

/**
 * Sends the log to another system, such as a SIEM, always in English. `store.data.syslog` is the last line that was sent, so after a failure or a
 * restart it goes on where it was. Syslog has no confirmation: what was on its way when a connection broke can be lost.
 */
export class Syslog {
  constructor(store, settings, devices, outbound = null, { soon = SOON } = {}) {
    Object.assign(this, { store, settings, outbound, soon, events: [], tries: 0, lastError: '', lastSent: null, timer: null, busy: null });
    store.onAudit = () => this.plan();
    devices.on('logged', (id, kind, rows) => {
      const { enabled, tablets } = settings.all.syslog;
      if (!enabled || !tablets || !kind) return;
      const { name } = devices.get(id);
      this.events = [...this.events, ...rows.map((r) => fromTablet(name, id, kind, r))].slice(-MAX_EVENTS);
      this.plan();
    });
  }

  get last() {
    return this.store.database.prepare('SELECT coalesce(max(id), 0) AS n FROM audit').get().n;
  }

  get status() {
    const { enabled } = this.settings.all.syslog;
    return { lastError: this.lastError, lastSent: this.lastSent, waiting: enabled ? Math.max(0, this.last - (this.store.data.syslog ?? 0)) + this.events.length : 0 };
  }

  /** After a change of the settings. Only what happens from the moment of turning it on is sent. */
  apply() {
    const s = this.settings.all.syslog;
    const key = JSON.stringify(s);
    if (key === this.key) return;
    this.key = key;
    this.drop();
    Object.assign(this, { tries: 0, lastError: '' });
    clearTimeout(this.timer);
    this.timer = null;
    if (!s.enabled) {
      this.events = [];
      delete this.store.data.syslog;
      return;
    }
    this.store.flush(); // lines that still have to be written belong to the time before
    const { last } = this;
    if (!(this.store.data.syslog <= last)) this.store.data.syslog = last;
    this.plan();
  }

  plan(ms = this.soon) {
    if (this.timer || this.busy || this.closed || !this.settings.all.syslog.enabled) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.busy = this.flush().catch((e) => { console.warn(`Sending the log failed: ${e.message}`); return RETRY[0]; }).then((next) => {
        this.busy = null;
        if (next !== null) this.plan(next);
      });
    }, ms);
    this.timer.unref();
  }

  get options() {
    const { httpsUrl, httpUrl, syslog } = this.settings.all;
    const url = httpsUrl || httpUrl;
    return { host: url ? new URL(url).hostname : os.hostname(), json: syslog.format === 'json' };
  }

  /** Returns when to go on, or null if everything was sent. */
  async flush() {
    const { key } = this;
    try {
      for (;;) {
        if (this.closed || key !== this.key) return this.soon;
        if (this.store.lines.length) this.store.flush();
        const rows = this.store.database.prepare('SELECT id, at, user, action, target, params FROM audit WHERE id > ? ORDER BY id LIMIT ?').all(this.store.data.syslog ?? 0, BATCH);
        const events = this.events.slice(0, BATCH);
        if (!rows.length && !events.length) break;
        if (!this.connection || this.connection.closed) {
          this.connection = new Connection(this.settings.all.syslog, this.outbound);
          await this.connection.open();
        }
        const { connection, options } = this;
        for (const r of rows) {
          await connection.send(message(fromLog({ ...r, params: r.params ? JSON.parse(r.params) : undefined }), options));
          if (key !== this.key) return this.soon;
          this.store.data.syslog = r.id;
        }
        for (const e of events) {
          await connection.send(message(e, options));
          this.events = this.events.filter((x) => x !== e);
        }
        this.lastSent = Date.now();
        this.store.save();
      }
      Object.assign(this, { tries: 0, lastError: '' });
      return null;
    } catch (e) {
      if (this.closed || key !== this.key) return this.soon;
      this.drop();
      this.lastError = reason(e);
      console.warn(`Sending the log failed: ${this.lastError}`);
      return RETRY[Math.min(this.tries++, RETRY.length - 1)];
    }
  }

  /** One message with settings that were not saved yet. */
  async test(s, text) {
    const connection = new Connection(s, this.outbound);
    try {
      await connection.open();
      await connection.send(message({ at: Date.now(), source: 'test', bad: false, text, fields: {} }, { ...this.options, json: s.format === 'json' }));
      await connection.end();
    } catch (e) {
      throw new Error(reason(e));
    } finally {
      connection.close();
    }
  }

  drop() {
    this.connection?.close();
    this.connection = null;
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.drop();
  }
}
