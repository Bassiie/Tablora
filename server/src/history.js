import fs from 'node:fs';
import path from 'node:path';

const STEP = 15 * 60_000;
const KEEP = 7 * 24 * 3600_000;

/** Measurements of the past week for the diagnostics page: [time, battery %, temperature, wifi dBm, free storage %, free memory %]. */
export class History {
  constructor(dir, devices) {
    this.file = path.join(dir, 'history.json');
    this.devices = devices;
    this.last = 0;
    try {
      this.data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      this.data = {};
    }
    devices.on('removed', (id) => delete this.data[id]);
  }

  tick(now = Date.now()) {
    if (now - this.last < STEP) return;
    this.last = now;
    const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
    for (const [id, d] of Object.entries(this.devices.store.data.devices)) {
      const s = d.state;
      const known = this.devices.conns.has(id) && s.battery != null;
      const row = known ? [now, s.battery, s.batteryTemp ?? null, s.wifiRssi > -127 ? s.wifiRssi : null, pct(s.storageFree, s.storageTotal), pct(s.ramFree, s.ramTotal)] : [now, null, null, null, null, null];
      this.data[id] = [...(this.data[id] || []), row].filter((r) => now - r[0] < KEEP);
    }
    this.save();
  }

  get(id) {
    return this.data[id] || [];
  }

  save() {
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
}
