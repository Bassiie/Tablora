import nodemailer from 'nodemailer';
import { translate } from './i18n.js';
import { AGENT_PACKAGE } from './devices.js';

const MIN = 60_000;
const RETRY = [1, 5, 15, 60].map((m) => m * MIN);
const KEEP = 24 * 60 * MIN;
const NON_COMPLIANT_AFTER = 10 * MIN;

/** Sends alerts by e-mail. Messages are kept until they are sent, for a day at most. */
export class Mailer {
  constructor(store, settings, delay = 15_000) {
    Object.assign(this, { store, settings, delay, tries: 0, lastError: '', lastSent: null });
    if (this.queue.length) this.plan(delay);
  }

  get queue() {
    return (this.store.data.outbox ||= []);
  }

  transport(s) {
    return nodemailer.createTransport({
      host: s.host, port: s.port, secure: s.security === 'tls', requireTLS: s.security === 'starttls', ignoreTLS: s.security === 'none',
      tls: { rejectUnauthorized: !s.insecure }, ...(s.user && { auth: { user: s.user, pass: s.password } }),
      connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
      disableFileAccess: true, disableUrlAccess: true,
    });
  }

  async deliver(s, subject, text) {
    const t = this.transport(s);
    try {
      await t.sendMail({ from: { name: 'Tablora', address: s.from }, to: s.to, subject, text });
    } finally {
      t.close();
    }
  }

  add(text) {
    if (!this.settings.all.smtp.enabled) return;
    this.queue.push({ at: Date.now(), text });
    if (this.queue.length > 200) this.queue.shift();
    this.store.save();
    if (!this.timer) this.plan(this.delay); // waiting a moment bundles alerts that arrive together
  }

  plan(ms) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), ms);
    this.timer.unref();
  }

  async flush() {
    this.timer = null;
    const { smtp: s, language } = this.settings.all;
    this.store.data.outbox = this.queue.filter((m) => Date.now() - m.at < KEEP);
    const batch = [...this.queue];
    if (!s.enabled || !batch.length) return;
    const time = (t) => new Date(t).toLocaleString(language === 'en' ? 'en-GB' : language, { dateStyle: 'short', timeStyle: 'short' });
    this.timer = setTimeout(() => {}, 0); // busy: new alerts wait for the next round
    try {
      const subject = `Tablora: ${batch.length === 1 ? batch[0].text : translate(language, '{count} alerts', { count: batch.length })}`;
      await this.deliver(s, subject, `${batch.map((m) => `${time(m.at)}  ${m.text}`).join('\n')}\n`);
      this.store.data.outbox = this.queue.filter((m) => !batch.includes(m));
      Object.assign(this, { tries: 0, lastError: '', lastSent: Date.now(), timer: null });
      if (this.queue.length) this.plan(this.delay);
    } catch (e) {
      this.lastError = e.message;
      console.warn(`Sending e-mail failed: ${e.message}`);
      this.plan(RETRY[Math.min(this.tries++, RETRY.length - 1)]);
    }
    this.store.save();
  }

  close() {
    clearTimeout(this.timer);
  }
}

/** Watches the tablets and reports every problem once, and once more when it is over. */
export class Alerts {
  constructor(store, devices, mailer, settings) {
    Object.assign(this, { store, devices, mailer, settings, started: Date.now(), unplugged: new Map(), failing: new Map() });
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
    for (const id of Object.keys(this.store.data.devices)) this.check(id);
  }

  /** Alerts are stored as template with parameters; the e-mail uses the language of the server. */
  event(msg, params, name) {
    this.store.audit('Tablora', msg, name, params);
    this.mailer.add((name ? `${name}: ` : '') + translate(this.settings.all.language, msg, params));
  }

  clear(id, key) {
    delete this.active[id]?.[key];
    this.store.save();
    this.devices.emit('alerts', id);
  }

  set(id, key, on, msg, params) {
    const a = (this.active[id] ||= {});
    if (on === !!a[key]) return;
    const { name } = this.store.data.devices[id];
    if (on) {
      a[key] = { at: Date.now(), msg, params };
      this.event(msg, params, name);
    } else {
      delete a[key];
      if (msg && this.settings.all.smtp.recovery) this.event(msg, params, name);
    }
    this.store.save();
    this.devices.emit('alerts', id);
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
    if (a.update) {
      const agent = a.update.params?.package === AGENT_PACKAGE;
      if (!c.alertUpdateFailed || (agent ? !this.devices.view(id).update : now - a.update.at > KEEP)) delete a.update;
    }
  }

  close() {
    clearInterval(this.timer);
    this.mailer.close();
  }
}
