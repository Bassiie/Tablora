const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** The tablet keeps at most this many points while it has no connection. */
const BATCH = 1000;
/** Smaller differences are the network; from here on the clock of the tablet is wrong. */
const CLOCK = 60_000;
/** Most points in one answer to the web UI. */
export const SHOWN = 1500;

const within = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;

/** Where the tablets are and were. Only for users with the permission "location", so none of this belongs in the view of a tablet. */
export class Locations {
  constructor(database, devices, settings) {
    Object.assign(this, { database, devices, settings, last: 0 });
    this.insert = database.prepare('INSERT OR IGNORE INTO locations (device, at, id, lat, lon, accuracy) VALUES (?, ?, ?, ?, ?, ?)');
    this.select = database.prepare('SELECT at, lat, lon, accuracy FROM locations WHERE device = ? AND at >= ? AND at <= ? ORDER BY at DESC LIMIT ?');
    devices.on('points', (id, m) => this.receive(id, m));
  }

  get oldest() {
    return Date.now() - this.settings.all.location.days * DAY;
  }

  /** Whether this tablet has to report its location. A lost tablet always does. */
  wanted(id) {
    const d = this.devices.get(id);
    return !!d.lost || this.devices.config(d).locationEnabled;
  }

  /**
   * The tablet repeats its points until we confirm them; their ids prevent duplicates. What we refuse is confirmed as well, otherwise it comes
   * back forever. A tablet that does not know yet that reporting is off can still send points; `asked` are answers to "Locate now".
   */
  receive(id, m) {
    if (!Array.isArray(m.points)) return;
    const now = Date.now();
    const off = Number.isFinite(m.now) ? now - m.now : 0;
    const shift = Math.abs(off) > CLOCK ? off : 0;
    const wanted = this.wanted(id);
    const { oldest } = this;
    const points = m.points.slice(0, BATCH).filter((p) => typeof p?.id === 'string' && /^[\w-]{1,40}$/.test(p.id));
    const fresh = [];
    this.database.transaction(() => {
      for (const p of points) {
        if (!wanted && p.asked !== true) continue;
        if (!within(p.lat, -90, 90) || !within(p.lon, -180, 180) || !within(p.accuracy, 0, 100_000) || !Number.isFinite(p.at)) continue;
        const point = { at: Math.min(now, Math.round(p.at + shift)), lat: p.lat, lon: p.lon, accuracy: p.accuracy };
        if (point.at < oldest) continue;
        if (this.insert.run(id, point.at, p.id, p.lat, p.lon, p.accuracy).changes) fresh.push(point);
      }
    });
    this.devices.cast(id, 'location.ack', { ids: points.map((p) => p.id) });
    if (!fresh.length) return;
    this.devices.emit('located', id);
    for (const point of fresh.sort((a, b) => a.at - b.at)) this.devices.emit('location', id, point);
  }

  /** Newest first. */
  list(id, from, to) {
    return this.select.all(id, from, to, SHOWN + 1).map((p) => ({ ...p }));
  }

  latest(id) {
    return this.select.all(id, 0, Number.MAX_SAFE_INTEGER, 1)[0] || null;
  }

  view(id, from, to) {
    const points = this.list(id, from, to);
    return { reporting: this.wanted(id), latest: this.latest(id), points: points.slice(0, SHOWN), more: points.length > SHOWN };
  }

  clear(id) {
    this.database.prepare('DELETE FROM locations WHERE device = ?').run(id);
    this.devices.emit('located', id);
  }

  tick(now = Date.now()) {
    if (now - this.last < HOUR) return;
    this.last = now;
    this.database.prepare('DELETE FROM locations WHERE at < ?').run(now - this.settings.all.location.days * DAY);
  }
}
