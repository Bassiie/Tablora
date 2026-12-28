import { randomToken } from './store.js';
import { AGENT_PACKAGE } from './devices.js';
import { HttpError } from './errors.js';

const HOUR = 3600_000;
const SILENT = 30 * 60_000;
const OPEN = new Set(['running', 'paused']);

/**
 * Staged rollout: a few tablets first, the rest only after they run the new version without problems.
 * Too many failures, or a tablet that stays silent after the update, pauses the rollout.
 */
export class Rollouts {
  constructor(store, devices, notify = () => {}) {
    Object.assign(this, { store, devices, notify });
    devices.on('hello', () => this.tick());
    devices.on('removed', () => this.tick());
    devices.on('installFailed', (id, pkg, reason, status) => {
      for (const r of this.open.filter((x) => x.package === pkg)) {
        const t = r.tablets[id];
        if (t?.state !== 'sent') continue;
        t.tries = (t.tries || 0) + 1;
        // A lost connection is not the fault of the update.
        const again = (status === 409 || status === 504) && t.tries < 3;
        Object.assign(t, { state: again ? 'waiting' : 'failed', at: Date.now(), reason });
      }
      this.tick();
    });
  }

  get list() {
    return this.store.data.rollouts;
  }

  get open() {
    return this.list.filter((r) => OPEN.has(r.status));
  }

  get(id) {
    const r = this.list.find((x) => x.id === id);
    if (!r) throw new HttpError(404, 'Rollout not found');
    return r;
  }

  /** While a rollout is open it alone decides when these tablets get the app. */
  holds(pkg, deviceId) {
    return this.open.some((r) => r.package === pkg && deviceId in r.tablets);
  }

  uses(releaseId) {
    return this.open.some((r) => r.releaseId === releaseId);
  }

  version(d, pkg) {
    return (pkg === AGENT_PACKAGE ? d.info.versionCode : d.info.packages?.[pkg]) || 0;
  }

  create({ releaseId, profileId, first = [], percents = [10, 50, 100], waitHours = 24, maxFailures = 0 }, by) {
    const release = this.store.data.releases.find((r) => r.id === releaseId);
    if (!release) throw new HttpError(404, 'APK not found');
    if (this.open.some((r) => r.package === release.package)) throw new HttpError(409, 'There is already a rollout of this app; stop it first');
    if (profileId) this.devices.profile(profileId);
    if (!Array.isArray(percents) || !percents.length || percents.length > 10 || !percents.every((p, i) => Number.isInteger(p) && p > (percents[i - 1] || 0) && p <= 100)) {
      throw new HttpError(400, 'Stages: rising percentages up to 100, for example 10, 50, 100');
    }
    if (!Number.isFinite(waitHours) || waitHours < 0 || waitHours > 720) throw new HttpError(400, 'Waiting time: 0 to 720 hours');
    if (!Number.isInteger(maxFailures) || maxFailures < 0 || maxFailures > 500) throw new HttpError(400, 'Invalid number of failures');
    const targets = Object.values(this.store.data.devices).filter((d) => (!profileId || d.profileIds.includes(profileId)) && this.version(d, release.package) < release.versionCode);
    if (!targets.length) throw new HttpError(400, 'All tablets already have this version');
    if (!Array.isArray(first) || !first.every((id) => targets.some((d) => d.id === id))) throw new HttpError(400, 'A test tablet is not part of this rollout or already has this version');
    const rank = (d) => (first.includes(d.id) ? 0 : this.devices.conns.has(d.id) ? 1 : 2);
    targets.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    const counts = [...(first.length ? [first.length] : []), ...percents.map((p) => Math.ceil((targets.length * p) / 100)), targets.length];
    const r = {
      id: randomToken(6), releaseId, package: release.package, versionName: release.versionName, versionCode: release.versionCode, profileId: profileId || null,
      stages: counts.filter((n, i) => n > Math.max(0, ...counts.slice(0, i))), stage: 0, waitHours, maxFailures, status: 'running', by, createdAt: Date.now(),
      order: targets.map((d) => d.id), tablets: Object.fromEntries(targets.map((d) => [d.id, { state: 'waiting' }])),
    };
    this.list.unshift(r);
    this.list.splice(50);
    this.tick();
    this.store.flush();
    return r;
  }

  control(id, action) {
    const r = this.get(id);
    if (!OPEN.has(r.status)) throw new HttpError(409, 'This rollout has already ended');
    if (action === 'pause') r.status = 'paused';
    else if (action === 'stop') r.status = 'stopped';
    else if (action === 'resume') {
      for (const t of Object.values(r.tablets)) if (t.state === 'failed') Object.assign(t, { state: 'waiting', tries: 0 });
      r.status = 'running';
    } else if (action === 'next') {
      r.maxFailures = Math.max(r.maxFailures, Object.values(r.tablets).filter((t) => t.state === 'failed').length);
      r.stage = Math.min(r.stage + 1, r.stages.length - 1);
      r.status = 'running';
    } else throw new HttpError(400, 'Unknown command');
    this.tick();
    this.store.flush();
    return r;
  }

  tick(now = Date.now()) {
    const before = JSON.stringify(this.list);
    for (const r of this.open) this.step(r, now);
    if (JSON.stringify(this.list) === before) return;
    this.store.save();
    this.devices.emit('rollouts');
  }

  step(r, now) {
    const release = this.store.data.releases.find((x) => x.id === r.releaseId);
    if (!release) return void (r.status = 'stopped');
    for (const id of r.order) if (!this.store.data.devices[id]) delete r.tablets[id];
    r.order = r.order.filter((id) => r.tablets[id]);
    for (const id of r.order) {
      const t = r.tablets[id];
      if (t.state !== 'ok' && this.version(this.devices.get(id), r.package) >= r.versionCode) r.tablets[id] = { state: 'ok', at: now };
      else if (t.state === 'sent' && now - t.at > SILENT) Object.assign(t, { state: 'failed', at: now, reason: 'No sign of life after the update' });
    }
    const active = r.order.slice(0, r.stages[r.stage]).map((id) => [id, r.tablets[id]]);
    const count = (s) => active.filter(([, t]) => t.state === s).length;
    if (r.status !== 'running') return;
    if (count('failed') > r.maxFailures) {
      r.status = 'paused';
      this.notify('Rollout of {package} {version} paused: {count} tablet(s) failed', { package: r.package, version: r.versionName, count: count('failed') });
      return;
    }
    for (const [id, t] of active) {
      if (t.state !== 'waiting' || !this.devices.conns.has(id)) continue;
      Object.assign(t, { state: 'sent', at: now });
      this.devices.install(id, release).catch(() => {}); // handled by 'installFailed'
    }
    const last = r.stage === r.stages.length - 1;
    if (last && !count('waiting') && !count('sent')) {
      r.status = 'done';
      delete release.held;
      this.notify('Rollout of {package} {version} finished', { package: r.package, version: r.versionName });
      return;
    }
    // Offline tablets do not hold up the next stage, but at least one must have proved the new version.
    const proved = Math.max(0, ...active.filter(([, t]) => t.state === 'ok').map(([, t]) => t.at));
    r.nextAt = !last && proved && !count('sent') ? proved + r.waitHours * HOUR : null;
    if (r.nextAt && now >= r.nextAt) {
      r.stage++;
      r.nextAt = null;
      this.step(r, now);
    }
  }
}
