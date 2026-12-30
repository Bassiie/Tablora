const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** The tablet sends at most this many days at once, after a long time without a connection. */
const MAX_DAYS = 40;
const MAX_APPS = 2000;

/** What is not an app; the names have no dot, so they are never a package. */
export const APPS = { system: { msg: 'Android itself' }, removed: { msg: 'Apps that were removed' }, tethering: { msg: 'Hotspot and tethering' } };

export const isoDay = (at) => new Date(at).toISOString().slice(0, 10);
export const isDay = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && Number.isFinite(Date.parse(v)) && isoDay(Date.parse(v)) === v;
const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const amount = (v, max = 2 ** 50) => Number.isSafeInteger(v) && v >= 0 && v <= max;
/** Values per app that are right; `ok` checks one of them. */
const perApp = (v, ok) => (isObject(v) ? Object.entries(v).filter(([k, x]) => /^[\w.]{1,255}$/.test(k) && ok(x)).slice(0, MAX_APPS) : []);

/** Mobile data in the current month as the tablet counted it, or null if that is unknown or about another month. */
export const dataUsed = ({ dataUse: u }, c) => (u && Number(u.start.slice(8)) === c.dataLimitDay ? { start: u.start, bytes: u.used, blocked: u.blocked, at: u.at } : null);

/** Data usage and screen time per app and per day. Only for users with the permission "usage", so none of this belongs in the view of a tablet. */
export class Usage {
  constructor(database, devices, settings) {
    Object.assign(this, { database, devices, settings, last: 0 });
    const sql = (text) => database.prepare(text);
    const between = 'WHERE device = ? AND day >= ? AND day <= ?';
    this.sql = {
      dataDay: sql("SELECT mobile + wifi AS n FROM usage_data WHERE device = ? AND day = ? AND app = ''"),
      dropData: sql('DELETE FROM usage_data WHERE device = ? AND day = ?'),
      addData: sql('INSERT INTO usage_data (device, day, app, mobile, wifi) VALUES (?, ?, ?, ?, ?)'),
      screenDay: sql('SELECT sum(seconds) AS n FROM usage_screen WHERE device = ? AND day = ?'),
      dropScreen: sql('DELETE FROM usage_screen WHERE device = ? AND day = ?'),
      addScreen: sql('INSERT INTO usage_screen (device, day, app, seconds) VALUES (?, ?, ?, ?)'),
      data: sql(`SELECT day, mobile, wifi FROM usage_data ${between} AND app = ''`),
      screen: sql(`SELECT day, sum(seconds) AS seconds FROM usage_screen ${between} GROUP BY day`),
      dataApps: sql(`SELECT app, sum(mobile) AS mobile, sum(wifi) AS wifi FROM usage_data ${between} AND app <> '' GROUP BY app`),
      screenApps: sql(`SELECT app, sum(seconds) AS seconds FROM usage_screen ${between} GROUP BY app`),
    };
    devices.on('usage', (id, m) => this.receive(id, m));
  }

  /**
   * The tablet sends the last days again until we confirm them. A day replaces what was known about it, unless it is less: usage only grows, so
   * then the tablet lost count, for example because reporting was off for a while. What we refuse is confirmed as well, otherwise it comes back forever.
   */
  receive(id, m) {
    const d = this.devices.get(id);
    const c = this.devices.config(d);
    const now = Date.now();
    const { limit: l } = m;
    if (c.dataLimitMb && isObject(l) && isDay(l.start) && amount(l.used)) d.dataUse = { start: l.start, used: l.used, blocked: l.blocked === true, at: now };
    else delete d.dataUse;
    this.devices.store.save();

    const days = (Array.isArray(m.days) ? m.days : []).slice(0, MAX_DAYS).filter((x) => isDay(x?.day));
    const oldest = isoDay(now - this.settings.all.usage.days * DAY);
    const newest = isoDay(now + 14 * HOUR); // the first time zone to reach a new day
    const { sql } = this;
    this.database.transaction(() => {
      for (const { day, data, screen } of days) {
        if (day < oldest || day > newest) continue;
        if (c.usageData && isObject(data) && amount(data.mobile) && amount(data.wifi) && data.mobile + data.wifi >= (sql.dataDay.get(id, day)?.n || 0)) {
          sql.dropData.run(id, day);
          sql.addData.run(id, day, '', data.mobile, data.wifi);
          for (const [app, [mobile, wifi]] of perApp(data.apps, (x) => Array.isArray(x) && x.length === 2 && x.every((n) => amount(n)))) sql.addData.run(id, day, app, mobile, wifi);
        }
        if (!c.usageScreen || !isObject(screen)) continue;
        const apps = perApp(screen, (n) => amount(n, 25 * 3600)); // a day can have 25 hours
        if (apps.reduce((sum, [, n]) => sum + n, 0) < (sql.screenDay.get(id, day).n || 0)) continue;
        sql.dropScreen.run(id, day);
        for (const [app, seconds] of apps) sql.addScreen.run(id, day, app, seconds);
      }
    });
    if (Array.isArray(m.days)) this.devices.cast(id, 'usage.ack', { days: days.map((x) => x.day) });
    this.devices.emit('used', id);
  }

  /** One row per app, the largest first. What was not reported is null. */
  apps(id, from, to) {
    const apps = new Map();
    for (const rows of [this.sql.dataApps.all(id, from, to), this.sql.screenApps.all(id, from, to)]) {
      for (const r of rows) apps.set(r.app, { app: r.app, mobile: null, wifi: null, seconds: null, ...apps.get(r.app), ...r });
    }
    return [...apps.values()].sort((a, b) => b.mobile + b.wifi - a.mobile - a.wifi || b.seconds - a.seconds || a.app.localeCompare(b.app));
  }

  /** The days with something in them, oldest first. What was not reported is null. */
  perDay(id, from, to) {
    const days = new Map();
    for (const rows of [this.sql.data.all(id, from, to), this.sql.screen.all(id, from, to)]) {
      for (const r of rows) days.set(r.day, { mobile: null, wifi: null, seconds: null, ...days.get(r.day), ...r });
    }
    return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
  }

  days(id, from) {
    return this.perDay(id, from, '9999-12-31').map((x) => x.day);
  }

  /** null for what was never reported in this period. */
  total(id, from) {
    const days = this.perDay(id, from, '9999-12-31');
    const sum = (key) => days.reduce((n, x) => (x[key] === null ? n : (n || 0) + x[key]), null);
    return { days: days.length, mobile: sum('mobile'), wifi: sum('wifi'), seconds: sum('seconds') };
  }

  view(id, from, to) {
    const d = this.devices.get(id);
    const c = this.devices.config(d);
    const limit = c.dataLimitMb ? { mb: c.dataLimitMb, action: c.dataLimitAction, ...dataUsed(d, c) } : null;
    return { reporting: { data: c.usageData, screen: c.usageScreen }, limit, days: this.perDay(id, from, to), apps: this.apps(id, from, to) };
  }

  clear(id) {
    for (const name of ['usage_data', 'usage_screen']) this.database.prepare(`DELETE FROM ${name} WHERE device = ?`).run(id);
    this.devices.emit('used', id);
  }

  tick(now = Date.now()) {
    if (now - this.last < HOUR) return;
    this.last = now;
    const oldest = isoDay(now - this.settings.all.usage.days * DAY);
    for (const name of ['usage_data', 'usage_screen']) this.database.prepare(`DELETE FROM ${name} WHERE day < ?`).run(oldest);
  }
}
