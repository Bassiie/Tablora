import { isIP } from 'node:net';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const MAX_ROWS = 2000; // per message; the app sends at most 500
const CLOCK = 60_000;
/** Most rows in one answer to the web UI. */
export const SHOWN = 300;

/** The kinds of security events, to choose from. */
export const KINDS = {
  lock: { msg: 'Lock screen' }, adb: { msg: 'USB debugging' }, app: { msg: 'Apps' }, system: { msg: 'System' }, storage: { msg: 'Storage media' },
  certificate: { msg: 'Certificates and keys' }, network: { msg: 'Wifi and Bluetooth' }, policy: { msg: 'Policies' },
};
const policy = { kind: 'policy', msg: 'Security policy set by {app}', names: ['app'] };
const wifi = { kind: 'network', msg: 'Wifi: {details}' };
const bluetooth = { kind: 'network', msg: 'Bluetooth: {details}' };
/** Numbers of SecurityLog in Android. `names` are the names of the first values, and {details} is all of them. */
const TAGS = {
  210001: { kind: 'adb', msg: 'Shell opened over USB debugging' }, 210002: { kind: 'adb', msg: 'Command over USB debugging: {command}', names: ['command'] },
  210003: { kind: 'adb', msg: 'File taken from the tablet: {path}', names: ['path'] }, 210004: { kind: 'adb', msg: 'File put on the tablet: {path}', names: ['path'] },
  210005: { kind: 'app', msg: 'App started: {app}', names: ['app'] },
  210006: { kind: 'lock', msg: 'Lock screen opened' }, 210007: { kind: 'lock', msg: 'Unlocked with a lock code or fingerprint' }, 210008: { kind: 'lock', msg: 'Locked' },
  210009: { kind: 'system', msg: 'Android started: {state}', names: ['state'] }, 210010: { kind: 'system', msg: 'Android shut down' },
  210011: { kind: 'system', msg: 'Security log turned on' }, 210012: { kind: 'system', msg: 'Security log turned off' },
  210013: { kind: 'storage', msg: 'Storage connected: {path} {label}', names: ['path', 'label'] }, 210014: { kind: 'storage', msg: 'Storage removed: {path} {label}', names: ['path', 'label'] },
  210015: { kind: 'system', msg: 'The security log is almost full', bad: true },
  210016: policy, 210017: policy, 210018: policy, 210019: policy, 210020: policy, 210021: policy, 210034: policy, 210035: policy,
  210022: { kind: 'lock', msg: 'Locked from a distance by {app}', names: ['app'] }, 210023: { kind: 'system', msg: 'Erasing the tablet failed', bad: true },
  210024: { kind: 'certificate', msg: 'Key made: {details}' }, 210025: { kind: 'certificate', msg: 'Key imported: {details}' }, 210026: { kind: 'certificate', msg: 'Key deleted: {details}' },
  210027: { kind: 'policy', msg: 'Restriction turned on: {details}' }, 210028: { kind: 'policy', msg: 'Restriction turned off: {details}' },
  210029: { kind: 'certificate', msg: 'Certificate authority installed: {details}' }, 210030: { kind: 'certificate', msg: 'Certificate authority removed: {details}' },
  210031: { kind: 'system', msg: 'Self-test of the encryption: {details}' }, 210032: { kind: 'certificate', msg: 'A key was damaged: {details}', bad: true },
  210033: { kind: 'certificate', msg: 'A certificate was not accepted: {details}', bad: true },
  210036: { kind: 'lock', msg: 'Lock code changed' },
  210037: wifi, 210038: wifi, 210039: bluetooth, 210040: bluetooth,
  210041: { kind: 'app', msg: 'App installed: {app}', names: ['app'] }, 210042: { kind: 'app', msg: 'App updated: {app}', names: ['app'] }, 210043: { kind: 'app', msg: 'App uninstalled: {app}', names: ['app'] },
  210044: { kind: 'policy', msg: 'Backup service of Android changed: {details}' }, 210045: { kind: 'network', msg: 'NFC turned on' }, 210046: { kind: 'network', msg: 'NFC turned off' },
};
const UNLOCK = 210007;
const FAILED = { kind: 'lock', msg: 'Failed attempt to unlock', bad: true };
const OTHER = { kind: 'system', msg: 'Event {tag}: {details}' };

/** An event as an English template with its values: { kind, msg, params, bad }. */
export function describe(tag, data) {
  const known = tag === UNLOCK && data[0] !== '1' ? FAILED : Object.hasOwn(TAGS, tag) ? TAGS[tag] : OTHER;
  const { kind, msg, names = [], bad = false } = known;
  return { kind, msg, params: { ...Object.fromEntries(names.map((n, i) => [n, data[i] ?? ''])), details: data.join(', '), tag }, bad };
}

const short = (v, max) => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '').slice(0, max);
const isPackage = (v) => typeof v === 'string' && /^[\w.:-]{1,255}$/.test(v);
const isHost = (v) => typeof v === 'string' && v.length <= 255 && (isIP(v) > 0 || /^[\w.-]+$/.test(v));

/**
 * What Android writes down about the security of a tablet, and which addresses its apps use. Both are off by default. Only for users with the permission
 * "logs", so none of this belongs in the view of a tablet. Network events are added up per hour, because there can be many thousands of them a day.
 */
export class TabletLogs {
  constructor(database, devices, settings) {
    Object.assign(this, { database, devices, settings, last: 0 });
    const sql = (text) => database.prepare(text);
    this.sql = {
      batch: sql('INSERT OR IGNORE INTO log_batches (device, id, at) VALUES (?, ?, ?)'),
      event: sql('INSERT OR IGNORE INTO security_events (device, at, id, tag, level, data) VALUES (?, ?, ?, ?, ?, ?)'),
      events: sql('SELECT at, id, tag, level, data FROM security_events WHERE device = ? AND at >= ? AND at <= ? AND (? IS NULL OR tag IN (SELECT value FROM json_each(?))) ORDER BY at DESC, id DESC LIMIT ? OFFSET ?'),
      after: sql('SELECT at, id, tag, data FROM security_events WHERE device = ? AND (at > ? OR (at = ? AND id > ?)) ORDER BY at, id LIMIT ?'),
      count: sql('INSERT INTO network_events (device, hour, app, host, port, count) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET count = count + excluded.count'),
      hosts: sql("SELECT app, host, port, sum(count) AS count, max(hour) AS hour FROM network_events WHERE device = ? AND hour >= ? AND hour <= ? AND (instr(lower(host), ?) OR instr(lower(app), ?)) GROUP BY app, host, port ORDER BY count DESC, host LIMIT ? OFFSET ?"),
      hours: sql('SELECT hour, app, host, port, count FROM network_events WHERE device = ? AND hour >= ? AND hour < ? ORDER BY hour, app, host, port'),
    };
    devices.on('logs', (id, m) => this.receive(id, m));
  }

  get oldest() {
    return Date.now() - this.settings.all.tabletLogs.days * DAY;
  }

  reporting(id) {
    const c = this.devices.config(this.devices.get(id));
    return { security: c.securityLog, network: c.networkLog };
  }

  /**
   * The tablet repeats a batch until we confirm it; its id prevents counting it twice. What we refuse is confirmed as well, otherwise it comes back
   * forever. Turning a log off works right away, also for a tablet that does not know it yet.
   */
  receive(id, m) {
    if (typeof m.id !== 'string' || !/^[\w-]{1,60}$/.test(m.id) || !['security', 'network'].includes(m.kind)) return;
    const now = Date.now();
    const off = Number.isFinite(m.now) ? now - m.now : 0;
    const shift = Math.abs(off) > CLOCK ? off : 0;
    const rows = (Array.isArray(m.rows) ? m.rows : []).slice(0, MAX_ROWS).filter((r) => Array.isArray(r) && Number.isFinite(r[0]));
    const { oldest } = this;
    const fresh = [];
    if (this.reporting(id)[m.kind]) this.database.transaction(() => {
      if (!this.sql.batch.run(id, m.id, now).changes) return;
      rows.forEach(([time, ...r], i) => {
        const at = Math.min(now, Math.round(time + shift));
        if (at < oldest) return;
        if (m.kind === 'network') {
          const [app, host, port, count] = r;
          if (!isPackage(app) || !isHost(host) || !Number.isInteger(port) || port < 0 || port > 65535 || !Number.isInteger(count) || count < 1 || count > 1e6) return;
          this.sql.count.run(id, at - (at % HOUR), app, host.toLowerCase(), port, count);
          return fresh.push({ at, app, host, port, count });
        }
        const [tag, level, list] = r;
        if (!Number.isInteger(tag) || tag < 0 || tag > 1e9 || !Array.isArray(list)) return;
        const data = list.slice(0, 10).map((x) => short(x, 190));
        if (this.sql.event.run(id, at, `${m.id}:${String(i).padStart(4, '0')}`, tag, Number.isInteger(level) ? level : 0, JSON.stringify(data)).changes) fresh.push({ at, ...describe(tag, data) });
      });
    });
    this.devices.cast(id, 'logs.ack', { id: m.id });
    if (fresh.length) this.devices.emit('logged', id, m.kind, fresh);
  }

  /** Newest first. */
  security(id, { from, to, kind = '', offset = 0 }) {
    const tags = Object.hasOwn(KINDS, kind) ? JSON.stringify(Object.keys(TAGS).filter((x) => TAGS[x].kind === kind).map(Number)) : null;
    const rows = this.sql.events.all(id, from, to, tags, tags, SHOWN + 1, offset);
    return { more: rows.length > SHOWN, rows: rows.slice(0, SHOWN).map((r) => ({ key: r.id, at: r.at, ...describe(r.tag, JSON.parse(r.data)) })) };
  }

  /** Per app and address, the most used first. Port 0 means that only the name was looked up. */
  network(id, { from, to, text = '', offset = 0 }) {
    const find = text.trim().toLowerCase();
    const rows = this.sql.hosts.all(id, from - HOUR, to, find, find, SHOWN + 1, offset);
    return { more: rows.length > SHOWN, rows: rows.slice(0, SHOWN).map((r) => ({ ...r })) };
  }

  /** For reports, in parts. */
  *events(id, since, size) {
    let rows, at = since - 1, last = '';
    do {
      rows = this.sql.after.all(id, at, at, last, size);
      yield rows.map((r) => ({ at: r.at, ...describe(r.tag, JSON.parse(r.data)) }));
      if (rows.length) ({ at, id: last } = rows.at(-1));
    } while (rows.length === size);
  }

  *connections(id, since) {
    for (let day = since - (since % HOUR); day <= Date.now(); day += DAY) yield this.sql.hours.all(id, day, day + DAY);
  }

  clear(id) {
    for (const name of ['security_events', 'network_events']) this.database.prepare(`DELETE FROM ${name} WHERE device = ?`).run(id);
    this.devices.emit('logged', id, null, []);
  }

  tick(now = Date.now()) {
    if (now - this.last < HOUR) return;
    this.last = now;
    const oldest = now - this.settings.all.tabletLogs.days * DAY;
    for (const [name, column] of [['security_events', 'at'], ['network_events', 'hour'], ['log_batches', 'at']]) this.database.prepare(`DELETE FROM ${name} WHERE ${column} < ?`).run(oldest);
  }
}
