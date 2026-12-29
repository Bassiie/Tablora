import fs from 'node:fs';
import path from 'node:path';

const STEP = 15 * 60_000;
const DAY = 24 * 3600_000;
const KEEP = 90 * DAY;
const WEEK = 7 * DAY;

/** Values come from the tablet, so they can be anything. */
const number = (v) => (Number.isFinite(v) ? v : null);
const pct = (a, b) => (b ? number(Math.round((a / b) * 1000) / 10) : null);

/** Measurements of every tablet, each quarter of an hour. Without a connection there is a row without values. */
export class History {
  constructor(database, devices, dir) {
    Object.assign(this, { database, devices, last: 0 });
    this.insert = database.prepare('INSERT OR IGNORE INTO measurements (device, at, battery, temp, wifi, storage, memory) VALUES (?, ?, ?, ?, ?, ?, ?)');
    this.select = database.prepare('SELECT at, battery, temp, wifi, storage, memory FROM measurements WHERE device = ? AND at >= ? ORDER BY at');
    this.adopt(path.join(dir, 'history.json'));
    devices.on('removed', (id) => database.remove(id));
  }

  /** Before 0.9 the measurements were in a JSON file. */
  adopt(file) {
    if (!fs.existsSync(file)) return;
    let old = {};
    try {
      old = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch {
      console.warn('The old measurements in history.json are not readable and are skipped');
    }
    this.database.transaction(() => {
      for (const [id, rows] of Object.entries(old)) {
        if (!this.devices.store.data.devices[id] || !Array.isArray(rows)) continue;
        for (const r of rows) if (Number.isInteger(r?.[0])) this.insert.run(id, ...Array.from({ length: 6 }, (_, i) => number(r[i])));
      }
    });
    fs.rmSync(file);
  }

  tick(now = Date.now()) {
    if (now - this.last < STEP) return;
    this.last = now;
    this.database.transaction(() => {
      for (const [id, d] of Object.entries(this.devices.store.data.devices)) {
        const s = d.state;
        const known = this.devices.conns.has(id) && s.battery != null;
        this.insert.run(id, now, ...(known ? [number(s.battery), number(s.batteryTemp), s.wifiRssi > -127 ? number(s.wifiRssi) : null, pct(s.storageFree, s.storageTotal), pct(s.ramFree, s.ramTotal)] : [null, null, null, null, null]));
      }
      this.database.prepare('DELETE FROM measurements WHERE at < ?').run(now - KEEP);
    });
  }

  /** For the diagnostics page: [time, battery %, temperature, wifi dBm, free storage %, free memory %]. */
  get(id, since = Date.now() - WEEK) {
    return this.select.all(id, since).map((r) => [r.at, r.battery, r.temp, r.wifi, r.storage, r.memory]);
  }
}
