import { randomToken } from './store.js';
import { AGENT_PACKAGE } from './devices.js';
import { HttpError } from './errors.js';

const HOUR = 3600_000;
const SILENT = 30 * 60_000;
const OPEN = new Set(['scheduled', 'running', 'paused']);
/** A start time that is only just over, for example while filling in the form, means right away. */
const JUST_NOW = 10 * 60_000;
const YEAR = 366 * 24 * HOUR;

/** Minutes since midnight on the clock of that time zone, so daylight saving time needs no further attention. */
function clock(now, timeZone) {
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now).split(':');
  return h * 60 + Number(m);
}

/** Whether new installations may begin; a window can run past midnight. */
export function windowOpen(w, now) {
  if (!w) return true;
  const [from, until] = [w.from, w.until].map((x) => x.slice(0, 2) * 60 + Number(x.slice(3)));
  const at = clock(now, w.zone);
  return from < until ? at >= from && at < until : at >= from || at < until;
}

/** Validates when a rollout starts and at what times of the day; a start of null means right away. */
function timing({ startAt = null, window = null }, now = Date.now()) {
  if (startAt !== null) {
    if (!Number.isInteger(startAt) || startAt > now + YEAR) throw new HttpError(400, 'Invalid start time');
    if (startAt < now - JUST_NOW) throw new HttpError(400, 'The start time is in the past');
  }
  if (!window || (!window.from && !window.until)) return { startAt, window: null };
  const { from, until, zone } = window;
  if (![from, until].every((x) => /^([01]\d|2[0-3]):[0-5]\d$/.test(x))) throw new HttpError(400, 'Fill in both times of the daily window, or neither');
  if (from === until) throw new HttpError(400, 'Start and end of the daily window must differ');
  try {
    if (typeof zone !== 'string' || !zone) throw new RangeError();
    clock(now, zone);
  } catch {
    throw new HttpError(400, 'Unknown time zone');
  }
  return { startAt, window: { from, until, zone } };
}

/**
 * For restoring a backup: a scheduled rollout in it may have been cancelled or finished since, and its start may be long past. So it only
 * stays if it is still scheduled on this server, with the current times. Returns the names of the rollouts that were stopped instead.
 */
export function keepScheduled(db, current) {
  const dropped = [];
  for (const r of db.rollouts || []) {
    if (r.status !== 'scheduled') continue;
    const now = current.rollouts.find((x) => x.id === r.id && x.status === 'scheduled');
    if (now) Object.assign(r, { startAt: now.startAt, window: now.window });
    else {
      r.status = 'stopped';
      dropped.push(`${r.package} ${r.versionName}`);
    }
  }
  return dropped;
}

/**
 * Staged rollout: a few tablets first, the rest only after they run the new version without problems.
 * Too many failures, or a tablet that stays silent after the update, pauses the rollout.
 * Until a scheduled rollout starts, its version is held back; other versions of the app are installed as usual.
 */
export class Rollouts {
  /** `notify` gets the text, its parameters, and whether it is only news. */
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

  /** Once a rollout has started it alone decides when these tablets get the app. */
  holds(pkg, deviceId) {
    return this.open.some((r) => r.status !== 'scheduled' && r.package === pkg && deviceId in r.tablets);
  }

  uses(releaseId) {
    return this.open.some((r) => r.releaseId === releaseId);
  }

  version(d, pkg) {
    return (pkg === AGENT_PACKAGE ? d.info.versionCode : d.info.packages?.[pkg]) || 0;
  }

  /** Tablets that need this version, in the order in which they get it, and how many per stage. */
  plan({ versionCode, package: pkg, profileId, first, percents }) {
    const targets = Object.values(this.store.data.devices).filter((d) => (!profileId || this.devices.profileIds(d).includes(profileId)) && this.version(d, pkg) < versionCode);
    const tests = targets.filter((d) => first.includes(d.id)).length;
    const rank = (d) => (first.includes(d.id) ? 0 : this.devices.conns.has(d.id) ? 1 : 2);
    targets.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    const counts = [...(tests ? [tests] : []), ...percents.map((p) => Math.ceil((targets.length * p) / 100)), targets.length];
    return {
      stages: counts.filter((n, i) => n > Math.max(0, ...counts.slice(0, i))), stage: 0,
      order: targets.map((d) => d.id), tablets: Object.fromEntries(targets.map((d) => [d.id, { state: 'waiting' }])),
    };
  }

  create({ releaseId, profileId, first = [], percents = [10, 50, 100], waitHours = 24, maxFailures = 0, startAt, window }, by) {
    const release = this.store.data.releases.find((r) => r.id === releaseId);
    if (!release) throw new HttpError(404, 'APK not found');
    if (this.open.some((r) => r.package === release.package)) throw new HttpError(409, 'There is already a rollout of this app; stop it first');
    if (profileId) this.devices.profile(profileId);
    if (!Array.isArray(percents) || !percents.length || percents.length > 10 || !percents.every((p, i) => Number.isInteger(p) && p > (percents[i - 1] || 0) && p <= 100)) {
      throw new HttpError(400, 'Stages: rising percentages up to 100, for example 10, 50, 100');
    }
    if (!Number.isFinite(waitHours) || waitHours < 0 || waitHours > 720) throw new HttpError(400, 'Waiting time: 0 to 720 hours');
    if (!Number.isInteger(maxFailures) || maxFailures < 0 || maxFailures > 500) throw new HttpError(400, 'Invalid number of failures');
    const times = timing({ startAt, window });
    if (!Array.isArray(first)) throw new HttpError(400, 'A test tablet is not part of this rollout or already has this version');
    const r = {
      id: randomToken(6), releaseId, package: release.package, versionName: release.versionName, versionCode: release.versionCode, profileId: profileId || null,
      first, percents, waitHours, maxFailures, ...times, status: times.startAt > Date.now() ? 'scheduled' : 'running', by, createdAt: Date.now(),
    };
    Object.assign(r, this.plan(r));
    if (!r.order.length) throw new HttpError(400, 'All tablets already have this version');
    if (!first.every((id) => Object.hasOwn(r.tablets, id))) throw new HttpError(400, 'A test tablet is not part of this rollout or already has this version');
    // Held back from now on, also for tablets that are added before the start. It stays that way if the rollout is cancelled.
    if (r.status === 'scheduled') release.held = true;
    this.list.unshift(r);
    this.list.splice(50);
    this.tick();
    this.store.flush();
    return r;
  }

  control(id, action, body) {
    const r = this.get(id);
    if (!OPEN.has(r.status)) throw new HttpError(409, 'This rollout has already ended');
    const scheduled = r.status === 'scheduled';
    if (['start', 'schedule'].includes(action) && !scheduled) throw new HttpError(409, 'This rollout has already started');
    if (['pause', 'resume', 'next'].includes(action) && scheduled) throw new HttpError(409, 'This rollout has not started yet');
    if (action === 'pause') r.status = 'paused';
    else if (action === 'stop') r.status = 'stopped';
    else if (action === 'start') r.startAt = Date.now();
    else if (action === 'schedule') {
      const times = timing(body || {});
      Object.assign(r, times, { startAt: times.startAt ?? Date.now() });
    }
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

  /** The tablets are chosen now, because they may have changed since the rollout was scheduled. */
  begin(r, now) {
    const plan = this.plan(r);
    const name = { package: r.package, version: r.versionName };
    if (plan.order.length) {
      Object.assign(r, plan, { status: 'running', startedAt: now });
      return this.notify('Scheduled rollout of {package} {version} started', name, true);
    }
    // Finishing would release the version for all tablets, although nobody has tried it.
    r.status = 'stopped';
    this.notify('Scheduled rollout of {package} {version} was not started: no tablet needs this version', name);
  }

  step(r, now) {
    const release = this.store.data.releases.find((x) => x.id === r.releaseId);
    if (!release) return void (r.status = 'stopped');
    if (r.status === 'scheduled') {
      if (now < r.startAt) return;
      this.begin(r, now);
    }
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
    const open = windowOpen(r.window, now);
    for (const [id, t] of active) {
      if (!open || t.state !== 'waiting' || !this.devices.conns.has(id)) continue;
      Object.assign(t, { state: 'sent', at: now });
      this.devices.install(id, release).catch(() => {}); // handled by 'installFailed'
    }
    const last = r.stage === r.stages.length - 1;
    if (last && !count('waiting') && !count('sent')) {
      r.status = 'done';
      delete release.held;
      release.released = true; // it was tried out, so the cooldown adds nothing
      this.notify('Rollout of {package} {version} finished', { package: r.package, version: r.versionName }, true);
      return;
    }
    // Offline tablets do not hold up the next stage, but at least one must have proved the new version.
    const proved = Math.max(0, ...active.filter(([, t]) => t.state === 'ok').map(([, t]) => t.at));
    r.nextAt = !last && proved && !count('sent') ? proved + r.waitHours * HOUR : null;
    // Outside the window nothing is sent, so the stages would follow each other without anyone trying the new version.
    if (r.nextAt && now >= r.nextAt && open) {
      r.stage++;
      r.nextAt = null;
      this.step(r, now);
    }
  }
}
