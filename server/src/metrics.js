import { randomToken } from './store.js';
import { HttpError } from './errors.js';
import { checkGroups } from './groups.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const MAX = 50;
const MAX_TEXT = 200;
/** Most points in one answer; with more, the points close to each other are taken together. */
const SHOWN = 600;
const MAX_DAYS = 1095;

const num = (v, factor = 1, digits = 2) => (Number.isFinite(v) ? Number((v * factor).toFixed(digits)) : null);
const share = (a, b) => (b ? num(a / b, 100, 1) : null);
const bool = (v) => (typeof v === 'boolean' ? Number(v) : null);
const text = (v) => (typeof v === 'string' && v ? v.slice(0, MAX_TEXT) : null);

/**
 * What can be saved without a script: the values that every tablet reports by itself. `kind` is number, bool (saved as 0 or 1) or text.
 * Values come from the tablet, so they can be anything; null is not saved.
 */
export const SOURCES = {
  online: { msg: 'Connected to the server', kind: 'bool', offline: true, get: (s, online) => Number(online) },
  battery: { msg: 'Battery', unit: '%', kind: 'number', get: (s) => num(s.battery) },
  charging: { msg: 'Charging', kind: 'bool', get: (s) => bool(s.charging) },
  batteryTemp: { msg: 'Battery temperature', unit: '°C', kind: 'number', get: (s) => num(s.batteryTemp) },
  batteryVoltage: { msg: 'Battery voltage', unit: 'mV', kind: 'number', get: (s) => num(s.batteryVoltage) },
  wifiRssi: { msg: 'Wifi signal (RSSI)', unit: 'dBm', kind: 'number', get: (s) => (s.wifiRssi > -127 ? num(s.wifiRssi) : null) },
  wifiSpeed: { msg: 'Wifi speed', unit: 'Mbps', kind: 'number', get: (s) => (s.wifiSpeed > 0 ? num(s.wifiSpeed) : null) },
  wifiFrequency: { msg: 'Wifi frequency', unit: 'MHz', kind: 'number', get: (s) => (s.wifiFrequency > 0 ? num(s.wifiFrequency) : null) },
  ip: { msg: 'IP address', kind: 'text', get: (s) => text(s.ip) },
  storageFree: { msg: 'Free storage', unit: 'GB', kind: 'number', get: (s) => num(s.storageFree, 1e-9) },
  storageShare: { msg: 'Free storage', unit: '%', kind: 'number', get: (s) => share(s.storageFree, s.storageTotal) },
  ramFree: { msg: 'Free memory', unit: 'MB', kind: 'number', get: (s) => num(s.ramFree, 1e-6, 0) },
  ramShare: { msg: 'Free memory', unit: '%', kind: 'number', get: (s) => share(s.ramFree, s.ramTotal) },
  screen: { msg: 'Screen on', kind: 'bool', get: (s) => bool(s.screen) },
  brightness: { msg: 'Brightness', unit: '%', kind: 'number', get: (s) => num(s.brightness) },
  volume: { msg: 'Volume', unit: '%', kind: 'number', get: (s) => num(s.volume) },
  locked: { msg: 'Kiosk is locked', kind: 'bool', get: (s) => bool(s.locked) },
  motion: { msg: 'Motion', kind: 'bool', get: (s) => bool(s.motion) },
  near: { msg: 'Proximity', kind: 'bool', get: (s) => bool(s.near) },
  currentUrl: { msg: 'Page', kind: 'text', get: (s) => text(s.currentUrl) },
  uptime: { msg: 'Running since restart', unit: 'h', kind: 'number', get: (s) => num(s.uptime, 1 / 60, 1) },
};

const bad = (message, params) => { throw new HttpError(400, message, { params }); };
const whole = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** The first line that a script printed, as a number if it is one. */
export function readOutput(output) {
  const line = String(output).split('\n').map((x) => x.trim()).find(Boolean) ?? '';
  if (!line) return null;
  return Number.isFinite(Number(line)) ? Number(line) : line.slice(0, MAX_TEXT);
}

/** Values of tablets that administrators choose to save: { id, name, source, scriptId, unit, minutes, days, groups, enabled }. */
export class Metrics {
  constructor(store, devices, scripts) {
    Object.assign(this, { store, devices, scripts, database: store.database, slots: new Map(), busy: new Set(), problems: new Map(), cleaned: 0 });
    this.insert = this.database.prepare('INSERT OR REPLACE INTO samples (metric, device, at, value) VALUES (?, ?, ?, ?)');
    devices.on('removed', (id) => this.latest.delete(id));
    this.load();
  }

  /** At the start and after restoring a backup: the last value of everything, and when it was saved. */
  load() {
    this.latest = new Map(); // tablet -> { metric: { at, value } }
    this.slots.clear();
    this.problems.clear();
    this.database.transaction(() => this.database.prepare('DELETE FROM samples WHERE metric NOT IN (SELECT value FROM json_each(?))').run(JSON.stringify(this.list.map((m) => m.id))));
    for (const r of this.database.prepare('SELECT metric, device, max(at) AS at, value FROM samples GROUP BY metric, device').all()) {
      this.keep(r.metric, r.device, r.at, r.value);
      const m = this.list.find((x) => x.id === r.metric);
      this.slots.set(m.id, Math.max(this.slots.get(m.id) ?? 0, Math.floor(r.at / (m.minutes * MIN))));
    }
  }

  get list() {
    return this.store.data.metrics;
  }

  get(id) {
    const m = this.list.find((x) => x.id === id);
    if (!m) throw new HttpError(404, 'Measurement not found');
    return m;
  }

  /** For everybody who sees a tablet: what the values mean. Administrators also get how they are made. */
  view(admin) {
    return this.list.map((m) => ({
      ...(admin ? { ...m, problem: this.problems.get(m.id) || null } : { id: m.id, name: m.name, unit: m.unit, minutes: m.minutes }), kind: SOURCES[m.source]?.kind || 'script',
    }));
  }

  /** The last values of one tablet. */
  of(device) {
    return this.latest.get(device) || {};
  }

  keep(metric, device, at, value) {
    this.latest.set(device, { ...this.latest.get(device), [metric]: { at, value } });
  }

  /** Creates a measurement without `id`. */
  save(id, body) {
    const old = id && this.get(id);
    const { name, source, scriptId, unit = '', minutes, days, groups = 'all', enabled = true } = { ...old, ...body };
    const title = String(name ?? '').trim();
    if (!title) bad('The name cannot be empty');
    if (title.length > 60) bad('The name can be at most 60 characters');
    if (this.list.some((m) => m !== old && m.name.toLowerCase() === title.toLowerCase())) throw new HttpError(409, 'This measurement already exists');
    if (!old && this.list.length >= MAX) throw new HttpError(409, 'There can be at most {max} measurements', { params: { max: MAX } });
    if (source !== 'script' && !Object.hasOwn(SOURCES, source)) bad('Choose a value to save');
    if (source === 'script') this.scripts.get(scriptId);
    // The values that are already there would mean something else.
    if (old && (old.source !== source || (source === 'script' && old.scriptId !== scriptId))) bad('Create a new measurement to save another value');
    if (typeof unit !== 'string' || unit.length > 12) bad('The unit can be at most 12 characters');
    if (!whole(minutes, 1, 1440)) bad('Save a value every 1 to 1440 minutes');
    if (!whole(days, 1, MAX_DAYS)) bad('Values can be kept for 1 to {max} days', { max: MAX_DAYS });
    if (typeof enabled !== 'boolean') bad('Invalid settings');
    if (groups !== 'all') {
      checkGroups(this.store, groups);
      if (!groups.length) bad('Choose at least one group');
    }
    const m = {
      id: old?.id || randomToken(6), name: title, source, ...(source === 'script' && { scriptId }), unit: source === 'script' ? unit.trim() : SOURCES[source].unit || '',
      minutes, days, groups: groups === 'all' ? 'all' : [...new Set(groups)], enabled,
    };
    this.store.data.metrics = old ? this.list.map((x) => (x === old ? m : x)) : [...this.list, m];
    this.slots.delete(m.id); // starts right away
    this.problems.delete(m.id);
    this.store.flush();
    this.tick();
    return m;
  }

  remove(id) {
    const m = this.get(id);
    this.store.data.metrics = this.list.filter((x) => x !== m);
    this.database.prepare('DELETE FROM samples WHERE metric = ?').run(id);
    for (const values of this.latest.values()) delete values[id];
    this.store.flush();
    return m;
  }

  /** Refuses to delete a script or group that a measurement needs. */
  checkUnused({ script, group }) {
    const names = this.list.filter((m) => (script && m.scriptId === script) || (group && m.groups.includes(group))).map((m) => m.name).join(', ');
    if (names) throw new HttpError(409, 'Still used by these measurements: {names}. Change or delete them first.', { params: { names } });
  }

  applies(m, d) {
    return m.groups === 'all' || d.groups.some((g) => m.groups.includes(g));
  }

  /** Every measurement runs at fixed times, such as each quarter of an hour, so the values of different tablets can be compared. */
  tick(now = Date.now()) {
    const changed = new Set();
    const due = this.list.filter((m) => m.enabled && this.slots.get(m.id) !== Math.floor(now / (m.minutes * MIN)));
    this.database.transaction(() => {
      for (const m of due) {
        this.slots.set(m.id, Math.floor(now / (m.minutes * MIN)));
        for (const [id, d] of Object.entries(this.store.data.devices)) {
          const online = this.devices.conns.has(id);
          if (!this.applies(m, d)) continue;
          if (m.source === 'script') {
            if (online) this.ask(m, id);
            continue;
          }
          const source = SOURCES[m.source];
          const value = online || source.offline ? source.get(d.state, online) : null;
          if (value === null) continue;
          this.insert.run(m.id, id, now, value);
          this.keep(m.id, id, now, value);
          changed.add(id);
        }
      }
      if (now - this.cleaned > HOUR) {
        this.cleaned = now;
        for (const m of this.list) this.database.prepare('DELETE FROM samples WHERE metric = ? AND at < ?').run(m.id, now - m.days * DAY);
      }
    });
    for (const id of changed) this.devices.emit('measured', id);
  }

  /** Runs the script of a measurement; a tablet that is still busy with the last one skips a turn. */
  async ask(m, id) {
    const key = `${m.id} ${id}`;
    if (this.busy.has(key)) return;
    const { name, info } = this.store.data.devices[id];
    const fail = (msg, params) => this.problems.set(m.id, { at: Date.now(), tablet: name, msg, params });
    if (!info.features?.includes('scripts')) return fail('The MDM app is too old for scripts');
    this.busy.add(key);
    try {
      const { code, output, timedOut } = await this.scripts.run(id, this.scripts.get(m.scriptId));
      if (!this.store.data.devices[id] || !this.list.some((x) => x.id === m.id)) return;
      const value = readOutput(output);
      if (timedOut) return fail('The script took too long');
      if (code !== 0) return fail('The script ended with exit code {code}', { code });
      if (value === null) return fail('The script printed nothing.');
      const at = Date.now();
      this.insert.run(m.id, id, at, value);
      this.keep(m.id, id, at, value);
      if (this.problems.get(m.id)?.tablet === name) this.problems.delete(m.id);
      this.devices.emit('measured', id);
    } catch (e) {
      fail(e.template || e.message, e.params);
    } finally {
      this.busy.delete(key);
    }
  }

  /**
   * The saved values of a tablet over a period, oldest first, per measurement: { id, points: [[at, value]], averaged }. Too many numbers are
   * averaged per piece of time; of texts and of yes and no only the newest ones are given.
   */
  history(device, days, now = Date.now()) {
    if (!whole(days, 1, MAX_DAYS)) bad('Choose a period from 1 to {max} days', { max: MAX_DAYS });
    const since = now - days * DAY;
    const count = this.database.prepare("SELECT count(*) AS n, sum(typeof(value) = 'text') AS texts FROM samples WHERE metric = ? AND device = ? AND at >= ?");
    const newest = this.database.prepare('SELECT at, value FROM samples WHERE metric = ? AND device = ? AND at >= ? ORDER BY at DESC LIMIT ?');
    const average = this.database.prepare('SELECT max(at) AS at, avg(value) AS value FROM samples WHERE metric = ? AND device = ? AND at >= ? GROUP BY at / CAST(? AS INTEGER) ORDER BY 1');
    return this.list.flatMap((m) => {
      const { n, texts } = count.get(m.id, device, since);
      if (!n) return [];
      const averaged = n > SHOWN && !texts && SOURCES[m.source]?.kind !== 'bool';
      const rows = averaged ? average.all(m.id, device, since, Math.ceil((days * DAY) / SHOWN)) : newest.all(m.id, device, since, SHOWN).reverse();
      return [{ id: m.id, averaged, points: rows.map((r) => [r.at, averaged ? num(r.value) : r.value]) }];
    });
  }
}
