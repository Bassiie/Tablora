import http from 'node:http';
import https from 'node:https';
import nodemailer from 'nodemailer';
import { translate } from './i18n.js';
import { alertMail } from './mail.js';
import { AGENT_PACKAGE } from './devices.js';
import { dataUsed } from './usage.js';
import { PRIVATE } from './outbound.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const RETRY = [1, 5, 15, 60].map((m) => m * MIN);
const KEEP = 24 * 60 * MIN;
const LATE = 5 * MIN;
const WEBHOOK_WAIT = 15_000;
const PIN_FAILS = 5;
const NON_COMPLIANT_AFTER = 10 * MIN;

/** The kinds of problems, with the setting of the tablet that turns each of them on. */
export const PROBLEMS = {
  offline: 'alertOfflineMin', battery: 'alertBatteryLow', unplugged: 'alertUnpluggedMin', temp: 'alertBatteryTemp', storage: 'alertStorageFree',
  compliance: 'alertCompliance', unlocked: 'alertUnlocked', pin: 'alertPinFails', update: 'alertUpdateFailed',
  clientCertificate: 'alertCertDays', dataWarning: 'dataWarnPercent', dataLimit: 'dataLimitMb',
};

/** Every kind of alert that can be turned off per channel: the problems of a tablet, and what happens on the server. */
export const EVENTS = [...Object.keys(PROBLEMS), 'workflow', 'wipe', 'rollout', 'source', 'login', 'token', 'unused', 'backup', 'ending', 'quota', 'certificate', 'standby'];

/** One way to send alerts, with a queue of its own. Messages are kept until they are sent, for a day at most. */
class Channel {
  /** `name` is the group in the settings, `box` the place of the queue in the database. */
  constructor(store, settings, name, box, delay = 15_000, outbound = null) {
    Object.assign(this, { store, settings, name, box, delay, outbound, tries: 0, lastError: '', lastSent: null });
    if (this.queue.length) this.plan(delay);
  }

  get queue() {
    return (this.store.data[this.box] ||= []);
  }

  get config() {
    return this.settings.all[this.name];
  }

  get status() {
    return { lastError: this.lastError, lastSent: this.lastSent, waiting: this.queue.length };
  }

  /** Whether this kind of alert is sent here. */
  sends(event) {
    return this.config.enabled && !this.config.skip.includes(event);
  }

  add(item) {
    if (!this.sends(item.event) || (item.recovery && !this.config.recovery)) return;
    this.queue.push(item);
    if (this.queue.length > 200) this.queue.shift();
    this.store.save();
    if (!this.timer) this.plan(this.delay); // waiting a moment bundles alerts that arrive together
  }

  plan(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), ms);
    this.timer.unref();
  }

  time(at, language = this.settings.all.language) {
    return new Date(at).toLocaleString(language === 'en' ? 'en-GB' : language, { dateStyle: 'short', timeStyle: 'short' });
  }

  async flush() {
    this.timer = null;
    const s = this.config;
    this.store.data[this.box] = this.queue.filter((m) => Date.now() - m.at < KEEP);
    const batch = [...this.queue];
    if (!s.enabled || !batch.length) return;
    this.timer = setTimeout(() => {}, 0); // busy: new alerts wait for the next round
    try {
      await this.send(s, batch, (sent) => { this.store.data[this.box] = this.queue.filter((m) => !sent.includes(m)); });
      Object.assign(this, { tries: 0, lastError: '', lastSent: Date.now(), timer: null });
      if (this.queue.length) this.plan(this.delay);
    } catch (e) {
      this.lastError = e.message;
      console.warn(`Sending alerts failed (${this.name}): ${e.message}`);
      this.plan(RETRY[Math.min(this.tries++, RETRY.length - 1)]);
    }
    this.store.save();
  }

  close() {
    clearTimeout(this.timer);
  }
}

/** Sends alerts by e-mail, several in one message. */
export class Mailer extends Channel {
  constructor(store, settings, delay, outbound) {
    super(store, settings, 'smtp', 'outbox', delay, outbound);
  }

  transport(s, connection) {
    return nodemailer.createTransport({
      host: s.host, port: s.port, secure: s.security === 'tls', requireTLS: s.security === 'starttls', ignoreTLS: s.security === 'none',
      tls: { rejectUnauthorized: !s.insecure }, ...(s.user && { auth: { user: s.user, pass: s.password } }),
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
      disableFileAccess: true, disableUrlAccess: true, ...(connection && { connection }),
    });
  }

  /** `items` are the alerts that the message shows; `text` is for programs without HTML. */
  async deliver(s, subject, text, items) {
    const { language, logo } = this.settings.all;
    await this.mail(s, { subject, text, ...alertMail(items, { language, logo, url: this.settings.page, time: (at) => this.time(at) }) });
  }

  /** Sends one message right away: { subject, text, html, attachments }, to the recipients in `s`. */
  async mail(s, message) {
    const t = this.transport(s, await this.outbound?.socket(s.host, s.port));
    try {
      await t.sendMail({ from: { name: 'Tablora', address: s.from }, to: s.to, ...message });
    } finally {
      t.close();
    }
  }

  async send(s, batch, done) {
    const subject = `Tablora: ${batch.length === 1 ? batch[0].text : translate(this.settings.all.language, '{count} alerts', { count: batch.length })}`;
    await this.deliver(s, subject, `${batch.map((m) => `${this.time(m.at)}  ${m.text}`).join('\n')}\n`, batch);
    done(batch);
  }
}

/** Sends every alert to an address of the administrator, as JSON or in the way ntfy expects. */
export class Webhook extends Channel {
  constructor(store, settings, delay, outbound) {
    super(store, settings, 'webhook', 'webhookBox', delay, outbound);
  }

  request(s, m) {
    if (s.format === 'json') {
      const { at, event, recovery, tablet, message, text } = m;
      return ['application/json', JSON.stringify({ time: new Date(at).toISOString(), event, recovery, tablet, message, text })];
    }
    // Encoded, because a header can only hold ASCII. A message that arrives late says when it happened.
    const title = `=?UTF-8?B?${Buffer.from(`Tablora${m.tablet ? `: ${m.tablet}` : ''}`).toString('base64')}?=`;
    const text = `${m.message}${Date.now() - m.at > LATE ? ` (${this.time(m.at)})` : ''}`;
    return ['text/plain; charset=utf-8', text, { Title: title, Tags: m.recovery ? 'white_check_mark' : 'warning' }];
  }

  /** Follows no redirects, so the token only goes to this address. Errors never contain the address, because it can hold a secret too. */
  deliver(s, m) {
    const [type, text, extra] = this.request(s, m);
    const body = Buffer.from(text);
    const headers = { 'Content-Type': type, 'Content-Length': body.length, ...extra, ...(s.token && { Authorization: `Bearer ${s.token}` }) };
    return new Promise((resolve, reject) => {
      const signal = AbortSignal.timeout(WEBHOOK_WAIT);
      const req = (/^https:/i.test(s.url) ? https : http).request(s.url, { method: 'POST', headers, signal, agent: false, rejectUnauthorized: !s.insecure, ...this.outbound?.options(new URL(s.url).hostname) }, (res) => {
        const { statusCode: code } = res;
        if (code >= 200 && code < 300) resolve();
        else reject(new Error(`HTTP ${code}`));
        res.on('error', () => {});
        res.destroy(); // the content does not matter
      });
      req.on('error', (e) => reject(new Error(signal.aborted ? 'ETIMEDOUT' : e.code === PRIVATE ? e.message : e.code || 'ECONNRESET')));
      req.end(body);
    });
  }

  /** One by one, and each leaves the queue right away, so a failure halfway repeats nothing. */
  async send(s, batch, done) {
    for (const m of batch) {
      await this.deliver(s, m);
      done([m]);
    }
  }
}

/** Watches the tablets and reports every problem once, and once more when it is over. */
export class Alerts {
  constructor(store, devices, channels, settings) {
    Object.assign(this, { store, devices, channels, settings, started: Date.now(), unplugged: new Map(), failing: new Map() });
    devices.on('change', (id) => this.check(id));
    devices.on('removed', (id) => delete this.active[id]);
    devices.on('installFailed', (id, pkg, reason) => {
      if (!devices.config(devices.get(id)).alertUpdateFailed) return;
      this.set(id, 'update', true, 'installation of {package} failed: {reason}', { package: pkg, reason });
    });
    devices.on('installed', (id, pkg) => this.active[id]?.update?.params?.package === pkg && this.clear(id, 'update'));
    this.timer = setInterval(() => this.checkAll(), 30_000);
    this.timer.unref();
  }

  get active() {
    return (this.store.data.alerts ||= {});
  }

  checkAll() {
    for (const id of Object.keys(this.store.data.devices)) {
      try {
        this.check(id);
      } catch (e) {
        console.error(`[${id}] checking for alerts failed`, e); // the other tablets still have to be watched
      }
    }
  }

  /**
   * Alerts are stored as template with parameters; messages use the language of the server. `event` is the fixed name of the kind of
   * alert for programs that receive the webhook. `id` is the tablet that an e-mail links to, and `info` means that nothing is wrong.
   */
  event(msg, params, name, { event = 'other', recovery = false, id, info } = {}) {
    this.store.audit('Tablora', msg, name, params);
    const message = translate(this.settings.all.language, msg, params);
    for (const c of this.channels) c.add({ at: Date.now(), event, recovery, id, info, tablet: name ?? null, message, text: (name ? `${name}: ` : '') + message });
  }

  clear(id, key) {
    delete this.active[id]?.[key];
    this.store.save();
    this.devices.emit('alerts', id);
    this.devices.emit('problem', id, key);
  }

  set(id, key, on, msg, params) {
    const a = (this.active[id] ||= {});
    if (on === !!a[key]) return;
    const { name } = this.store.data.devices[id];
    if (on) {
      a[key] = { at: Date.now(), msg, params };
      this.event(msg, params, name, { event: key, id });
    } else {
      delete a[key];
      if (msg) this.event(msg, params, name, { event: key, recovery: true, id });
    }
    this.store.save();
    this.devices.emit('alerts', id);
    this.devices.emit('problem', id, key);
  }

  check(id, now = Date.now()) {
    const d = this.store.data.devices[id];
    if (!d) return;
    const c = this.devices.config(d);
    const s = d.state;
    const online = this.devices.conns.has(id);
    const a = (this.active[id] ||= {});
    /** Without a connection the rest is unknown, so the last state stays. A margin on the limit prevents flapping. */
    const rule = (key, limit, bad, ok, msg, good, params) => {
      if (!limit) return void delete a[key];
      if (a[key] ? ok : bad) this.set(id, key, !a[key], a[key] ? good : msg, params);
    };
    const since = Math.max(d.lastSeen || d.enrolledAt || 0, this.started);
    rule('offline', c.alertOfflineMin, !online && now - since >= c.alertOfflineMin * MIN, online, 'offline, no connection for {minutes} minutes', 'online again', { minutes: c.alertOfflineMin });

    // Installing apps makes a tablet non-compliant for a moment; only report what lasts.
    const wrong = this.devices.compliance(id) || [];
    if (!wrong.length) this.failing.delete(id);
    else if (!this.failing.has(id)) this.failing.set(id, now);
    rule('compliance', c.alertCompliance, wrong.length && now - this.failing.get(id) >= NON_COMPLIANT_AFTER, !wrong.length, 'not compliant ({count} problem(s))', 'compliant again', { count: wrong.length });
    const [first] = this.devices.resources.clientCerts(d).sort((x, y) => x.validTo - y.validTo);
    const soon = !!first && first.validTo - now < c.alertCertDays * DAY;
    rule('clientCertificate', c.alertCertDays, soon, !soon, 'client certificate {certificate} expires on {date}', 'the client certificates are valid again', { certificate: first?.name, date: first && new Date(first.validTo).toISOString().slice(0, 10) });
    // The amount itself is only for users who may see it, so it is not in these texts.
    const used = c.dataLimitMb ? dataUsed(d, c) : null;
    const over = (key, limit, msg, params) => rule(key, limit, used && used.bytes >= limit, used && (used.bytes < limit || a[key]?.params?.start !== used.start), msg, 'mobile data is below the limit again', { ...params, start: used?.start });
    over('dataWarning', c.dataLimitMb * 1e4 * c.dataWarnPercent, '{percent}% of the monthly limit for mobile data is used', { percent: c.dataWarnPercent });
    over('dataLimit', c.dataLimitMb * 1e6, 'the monthly limit for mobile data was reached (month from {start})');
    if (!online || s.battery == null) return;

    const battery = { percent: s.battery };
    rule('battery', c.alertBatteryLow, s.battery <= c.alertBatteryLow && !s.charging, s.charging || s.battery >= c.alertBatteryLow + 5, 'battery almost empty ({percent}%)', 'battery is fine again ({percent}%)', battery);
    const heat = { degrees: s.batteryTemp };
    rule('temp', c.alertBatteryTemp, s.batteryTemp >= c.alertBatteryTemp, s.batteryTemp <= c.alertBatteryTemp - 3, 'battery too warm ({degrees} °C)', 'battery has cooled down ({degrees} °C)', heat);
    if (s.storageTotal) {
      const free = (s.storageFree / s.storageTotal) * 100;
      rule('storage', c.alertStorageFree, free < c.alertStorageFree, free >= c.alertStorageFree + 2, 'storage almost full ({percent}% free)', 'enough free storage again', { percent: free.toFixed(1) });
    }
    if (s.charging) this.unplugged.delete(id);
    else if (!this.unplugged.has(id)) this.unplugged.set(id, now);
    rule('unplugged', c.alertUnpluggedMin, !s.charging && now - this.unplugged.get(id) >= c.alertUnpluggedMin * MIN, s.charging, 'not charging for {minutes} minutes', 'charging again', { minutes: c.alertUnpluggedMin });
    rule('unlocked', c.alertUnlocked, s.unlocked === true && !s.unlockedRemotely, !s.unlocked, 'kiosk unlocked with the PIN', 'kiosk locked again');
    rule('pin', c.alertPinFails, s.pinFails >= PIN_FAILS, !s.pinFails, 'wrong PIN entered {count} times', 'the right PIN was entered', { count: s.pinFails });
    if (a.update) {
      const agent = a.update.params?.package === AGENT_PACKAGE;
      if (!c.alertUpdateFailed || (agent ? !this.devices.view(id).update : now - a.update.at > KEEP)) delete a.update;
    }
  }

  close() {
    clearInterval(this.timer);
    for (const c of this.channels) c.close();
  }
}
