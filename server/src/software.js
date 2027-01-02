import { AGENT_PACKAGE } from './devices.js';

const HOUR = 3600_000;
const WAIT = [1, 6, 24].map((h) => h * HOUR);

/** Keeps the apps on every tablet in line with its profile, and the MDM app itself when automatic updates are on. */
export class Software {
  constructor(store, devices, rollouts) {
    Object.assign(this, { store, devices, rollouts, busy: new Set(), tries: new Map() });
    for (const e of ['hello', 'applied']) devices.on(e, (id) => this.sync(id));
    devices.on('removed', (id) => {
      for (const k of this.tries.keys()) if (k.startsWith(`${id} `)) this.tries.delete(k);
    });
  }

  /** Every minute. When the cooldown of a version ends, what tablets should have changes without anybody doing something. */
  tick(now = Date.now()) {
    const cooling = this.store.data.releases.filter((r) => this.store.cooling(r, now)).map((r) => r.id);
    const ended = this.cooling?.some((id) => !cooling.includes(id));
    this.cooling = cooling;
    if (ended) {
      for (const id of Object.keys(this.store.data.devices)) this.devices.emit('change', id);
      this.devices.emit('appSources');
    }
    this.syncAll();
  }

  syncAll() {
    for (const id of this.devices.conns.keys()) this.sync(id);
  }

  /** What still has to happen; the MDM app comes last because it restarts itself. */
  jobs(id) {
    const d = this.devices.get(id);
    const c = this.devices.config(d);
    const have = d.info.packages;
    const jobs = [];
    const install = (pkg, version) => {
      const release = this.store.latest(pkg, true);
      if (release && release.versionCode > version && this.devices.canInstall(id, release) && !this.rollouts.holds(pkg, id)) jobs.push({ key: `${id} ${release.id}`, release });
    };
    if (have) {
      for (const p of c.removedApps) if (p in have && p !== AGENT_PACKAGE) jobs.push({ key: `${id} -${p}`, remove: p });
      for (const p of c.requiredApps) if (p !== AGENT_PACKAGE) install(p, have[p] || 0);
    }
    if (c.autoUpdate && d.info.versionCode) install(AGENT_PACKAGE, d.info.versionCode);
    return jobs;
  }

  async sync(id) {
    if (this.busy.has(id) || !this.devices.conns.has(id)) return;
    this.busy.add(id);
    try {
      for (const j of this.jobs(id)) {
        // Do not keep repeating something that just failed.
        const t = this.tries.get(j.key);
        if (t && Date.now() - t.at < WAIT[Math.min(t.n, WAIT.length) - 1]) continue;
        this.tries.set(j.key, { at: Date.now(), n: (t?.n || 0) + 1 });
        if (j.release) await this.devices.install(id, j.release);
        else await this.devices.send(id, 'apps.uninstall', { package: j.remove });
      }
    } catch (e) {
      console.warn(`[${id}] apps: ${e.message}`);
    } finally {
      this.busy.delete(id);
    }
  }
}
