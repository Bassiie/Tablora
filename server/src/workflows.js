import { isDeepStrictEqual } from 'node:util';
import { randomToken } from './store.js';
import { actionArgs } from './actions.js';
import { PROBLEMS } from './alerts.js';
import { HttpError } from './errors.js';

const MIN = 60_000;
/** How long after its time a rule with a fixed time may still run, in minutes. After that the moment has passed. */
const LATE = 10;
/** After a start of the server, tablets first get the chance to connect and tell how they are doing. */
const SETTLE = 2 * MIN;
const MAX_RULES = 100;
const MAX_ACTIONS = 10;
/** Minutes between two runs of a rule that repeats: at least this, at least that if it restarts the tablet, and at most a week. */
const EVERY = { min: 5, reboot: 60, max: 7 * 1440 };
/** For a tablet that is offline. Never a restart: it could make the tablet go offline again, over and over. */
const WAITS = new Set(['message', 'volume', 'brightness']);
/** The text of the administrator itself; there is nothing to translate. */
const OWN_TEXT = '{text}';

const own = (list, key) => (typeof key === 'string' && Object.hasOwn(list, key) ? list[key] : null);

/** `args` also drops everything that does not belong to the command. */
const command = (msg, action, fixed) => ({
  msg,
  args: (a) => actionArgs(action, fixed || { ...a, value: Number.isInteger(a.value) ? a.value : NaN }),
  run: (w, id, args, by) => w.command(id, action, args, by),
});
const profile = (msg, change) => ({
  msg,
  args: ({ profile: p }, store) => {
    if (!store.data.profiles.some((x) => x.id === p)) throw new HttpError(400, 'Profile not found');
    return { profile: p };
  },
  run({ devices }, id, args) {
    const { profileIds } = devices.get(id);
    const next = change(profileIds, args.profile);
    if (next.length !== profileIds.length) devices.setConfig(id, {}, next);
  },
});

/**
 * Everything that a rule can do; whatever is not in here is refused, also if it comes from a backup. Never add anything that cannot be undone
 * (factory reset, removing a tablet or an app, releasing Device Owner) or that gives people access (groups, unlocking, ending lost mode).
 */
export const STEPS = {
  message: command('Show message', 'message'),
  speak: command('Speak text', 'speak'),
  screenOn: command('Screen on', 'screen', { on: true }),
  screenOff: command('Screen off', 'screen', { on: false }),
  reload: command('Reload page', 'reload'),
  appOpen: command('Start app', 'apps.open'), // in kiosk mode the tablet itself refuses apps that are not in the kiosk
  volume: command('Change volume', 'volume'),
  brightness: command('Change brightness', 'brightness'),
  profileAdd: profile('Add profile', (ids, p) => (ids.includes(p) ? ids : [p, ...ids])),
  profileRemove: profile('Remove profile', (ids, p) => ids.filter((x) => x !== p)),
  lost: {
    msg: 'Turn on lost mode',
    args({ message = '', phone = '', alarm = false }) {
      if (typeof message !== 'string' || message.length > 1000) throw new HttpError(400, 'The message can be at most 1000 characters');
      if (typeof phone !== 'string' || phone.length > 40 || /[\r\n]/.test(phone)) throw new HttpError(400, 'The phone number can be at most 40 characters');
      return { message, phone, alarm: alarm === true };
    },
    // What somebody filled in by hand stays.
    run: ({ devices }, id, args, by) => void (devices.get(id).lost || devices.setLost(id, args, by)),
  },
  alert: {
    msg: 'Send an alert',
    args: (a) => actionArgs('speak', a),
    run({ alerts, devices }, id, { text }) {
      if (!alerts.channels.some((c) => c.config.enabled)) throw new HttpError(409, 'E-mail and the webhook are both off');
      if (!alerts.channels.some((c) => c.sends('workflow'))) throw new HttpError(409, 'Alerts of workflows are turned off under Settings > Alerts');
      alerts.event(OWN_TEXT, { text }, devices.get(id).name, { event: 'workflow', id });
    },
  },
  reboot: command('Restart tablet', 'reboot'),
};

/** Date and time on the clock of that time zone, such as "2026-01-31 07:30". */
const clock = (at, timeZone) => new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' }).format(at);
const weekday = (date) => new Date(date).getUTCDay() || 7;

/**
 * What can start a rule. `args` checks the input. Triggers about one tablet also have `about` (does this event concern the rule?) and `holds`
 * (is the situation of the rule there right now?); report every change with `event(type, tablet, data)` and the rest follows by itself:
 * waiting, the cool-down, restarts of the server and running only once. With `once` it is a moment instead of a situation: what happens during
 * the rest period is then skipped instead of done later.
 */
export const TRIGGERS = {
  problem: {
    args({ kind, phase }) {
      if (!own(PROBLEMS, kind) || !['start', 'end'].includes(phase)) throw new HttpError(400, 'Choose when the workflow has to run');
      return { kind, phase };
    },
    about: (t, kind) => t.kind === kind,
    holds: (t, id, store) => !!store.data.alerts?.[id]?.[t.kind] === (t.phase === 'start'),
  },
  /** The event itself comes from Areas and tells which area it is about. */
  area: {
    args({ area, phase }, store) {
      if (!['enter', 'leave'].includes(phase)) throw new HttpError(400, 'Choose when the workflow has to run');
      if (!store.data.areas.some((a) => a.id === area)) throw new HttpError(400, 'Choose an area');
      return { area, phase };
    },
    about: (t, area) => t.area === area,
    holds: (t, id, store) => store.data.areaState[id]?.inside[t.area] === (t.phase === 'enter'),
  },
  /** The event comes from Devices, as soon as the tablet reports again. */
  restart: {
    args: () => ({}),
    about: () => true,
    holds: () => true,
    once: true,
  },
  interval: {
    args({ every }) {
      if (!Number.isInteger(every) || every < EVERY.min || every > EVERY.max) throw new HttpError(400, 'Choose an interval from 5 minutes to 7 days');
      return { every };
    },
  },
  time: {
    args({ at, days, zone }) {
      if (typeof at !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw new HttpError(400, 'Fill in the time');
      if (!Array.isArray(days) || !days.length || !days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) throw new HttpError(400, 'Choose at least one day');
      try {
        if (typeof zone !== 'string' || !zone) throw new RangeError();
        clock(0, zone);
      } catch {
        throw new HttpError(400, 'Unknown time zone');
      }
      return { at, days: [...new Set(days)].sort(), zone };
    },
  },
};

const definition = ({ name, groups, trigger, minutes, cooldown, actions }) => ({ name, groups, trigger, minutes, cooldown, actions });

/**
 * For restoring a backup: a rule in it may have been switched off or changed since. So it only stays on if exactly the same rule is on in this
 * server right now, and then it also keeps what it remembers. Returns the names of the rules that were switched off.
 */
export function keepWorkflows(db, current) {
  const off = [];
  db.workflows = Array.isArray(db.workflows) ? db.workflows.filter((w) => w && typeof w === 'object') : [];
  for (const w of db.workflows) {
    const now = w.enabled && current.workflows.find((x) => x.enabled && x.id === w.id && isDeepStrictEqual(definition(x), definition(w)));
    if (w.enabled && !now) off.push(String(w.name));
    Object.assign(w, { enabled: !!now, state: now ? structuredClone(now.state) : {} });
  }
  // The problems of now, otherwise those that began after the backup would start the rules again.
  if (db.workflows.some((w) => w.enabled)) for (const id of Object.keys(db.devices)) if (Object.hasOwn(current.devices, id)) (db.alerts ||= {})[id] = current.alerts?.[id] || {};
  // The same for a restart from after the backup.
  for (const [id, d] of Object.entries(db.devices)) if (current.devices[id]?.boot) d.boot = current.devices[id].boot;
  return off;
}

/**
 * Rules of the administrators: when something happens on a tablet, do something. `state` of a rule is what it remembers: `since` (made, changed
 * or switched on), `slot` (last fixed time that was handled), `turn` (how many intervals since then were handled), `last` (last run) and per tablet `due` (runs then, if the situation is still
 * there) and `ranAt`.
 */
export class Workflows {
  constructor(store, devices, queue, alerts) {
    Object.assign(this, { store, devices, queue, alerts });
    devices.on('problem', (id, kind) => this.event('problem', id, kind));
    devices.on('restarted', (id) => this.event('restart', id));
    devices.on('removed', (id) => { for (const w of this.list) delete w.state.tablets?.[id]; });
    this.load();
  }

  get list() {
    return this.store.data.workflows;
  }

  get(id) {
    const w = this.list.find((x) => x.id === id);
    if (!w) throw new HttpError(404, 'Workflow not found');
    return w;
  }

  view() {
    return this.list.map(({ state, ...w }) => ({ ...w, last: state.last || null }));
  }

  /** For after reading the data. It can be edited by hand or come from a backup, so every rule is checked as if it were new. */
  load(now = Date.now()) {
    this.settled = now + SETTLE;
    const all = this.store.data.workflows;
    this.store.data.workflows = (Array.isArray(all) ? all : []).flatMap((w) => {
      try {
        const state = { ...w.state, tablets: { ...w.state?.tablets } };
        if (state.last?.state === 'busy') state.last.state = 'stopped';
        for (const t of Object.values(state.tablets)) if (t.due) t.due = Math.max(t.due, now + SETTLE);
        return [{ id: String(w.id), by: String(w.by || ''), ...this.clean(w), enabled: w.enabled === true, state }];
      } catch (e) {
        this.store.audit('Tablora', 'Invalid workflow was removed', `${String(w?.name).slice(0, 60)}: ${e.message}`);
        return [];
      }
    });
  }

  clean({ name, groups, trigger, minutes = 0, cooldown = 60, actions }) {
    const label = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (!label) throw new HttpError(400, 'The name cannot be empty');
    if (label.length > 60) throw new HttpError(400, 'The name can be at most 60 characters');
    // All tablets only when it says so; an empty list never means everything.
    if (groups !== 'all') {
      if (!Array.isArray(groups) || !groups.length) throw new HttpError(400, 'Choose at least one group');
      if (!groups.every((g) => this.store.data.groups.some((x) => x.id === g))) throw new HttpError(400, 'Group not found');
    }
    const kind = own(TRIGGERS, trigger?.type);
    if (!kind) throw new HttpError(400, 'Choose when the workflow has to run');
    if (kind.holds) {
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) throw new HttpError(400, 'Choose a waiting time from 0 to 1440 minutes');
      if (!Number.isInteger(cooldown) || cooldown < 5 || cooldown > 10080) throw new HttpError(400, 'Choose a rest period from 5 to 10080 minutes');
    }
    if (!Array.isArray(actions) || !actions.length || actions.length > MAX_ACTIONS) throw new HttpError(400, 'Choose 1 to {max} actions', { params: { max: MAX_ACTIONS } });
    const steps = actions.map((a) => ({ type: a?.type, ...this.args(a) }));
    if (steps.slice(0, -1).some((a) => a.type === 'reboot')) throw new HttpError(400, 'Restarting the tablet has to be the last action');
    const when = { type: trigger.type, ...kind.args(trigger, this.store) };
    if (steps.at(-1).type === 'reboot') {
      if (when.type === 'restart') throw new HttpError(400, 'A workflow that runs after a restart cannot restart the tablet, because that would never end');
      if (when.type === 'interval' && when.every < EVERY.reboot) throw new HttpError(400, 'A workflow that restarts the tablet can run every hour at most');
    }
    return {
      name: label, groups: groups === 'all' ? groups : [...new Set(groups)], trigger: when,
      ...(kind.holds ? { minutes, cooldown } : { minutes: 0, cooldown: 60 }), actions: steps,
    };
  }

  args(action) {
    const step = own(STEPS, action?.type);
    if (!step) throw new HttpError(400, 'This action is not allowed in a workflow');
    return step.args(action, this.store);
  }

  /** Creates a rule without `id`. Only what happens from now on counts, also after changing it or switching it on. */
  save(id, body, by) {
    const old = id ? this.get(id) : null;
    if (!old && this.list.length >= MAX_RULES) throw new HttpError(409, 'There can be at most {max} workflows', { params: { max: MAX_RULES } });
    const next = this.clean({ ...old, ...body });
    const { enabled = old ? old.enabled : true } = body;
    if (typeof enabled !== 'boolean') throw new HttpError(400, 'Invalid settings');
    if (this.list.some((w) => w !== old && w.name.toLowerCase() === next.name.toLowerCase())) throw new HttpError(409, 'This workflow already exists');
    if (old && old.enabled === enabled && isDeepStrictEqual(definition(old), next)) return old;
    // The rest period keeps counting, otherwise switching a rule off and on would start it again and again.
    const tablets = Object.fromEntries(Object.entries(old?.state.tablets || {}).filter(([, t]) => t.ranAt).map(([d, { ranAt }]) => [d, { ranAt }]));
    const w = { id: old?.id || randomToken(6), by: old?.by || by, ...next, enabled, state: { ...old?.state, since: Date.now(), turn: 0, tablets } };
    this.store.data.workflows = old ? this.list.map((x) => (x === old ? w : x)) : [...this.list, w];
    this.store.flush();
    this.changed();
    return w;
  }

  remove(id) {
    const w = this.get(id);
    this.store.data.workflows = this.list.filter((x) => x !== w);
    this.store.flush();
    this.changed();
    return w;
  }

  /** Refuses to delete a group, profile or area that a rule needs, because the rule would then do something else than intended. */
  checkUnused({ group, profile: p, area }) {
    const names = this.list.filter((w) => (group && w.groups.includes(group)) || (area && w.trigger.area === area) || w.actions.some((a) => p && a.profile === p)).map((w) => w.name).join(', ');
    if (names) throw new HttpError(409, 'Still used by these workflows: {names}. Change or delete them first.', { params: { names } });
  }

  changed() {
    this.devices.emit('workflows');
  }

  applies(w, id) {
    const d = this.store.data.devices[id];
    return !!d && (w.groups === 'all' || d.groups.some((g) => w.groups.includes(g)));
  }

  /** Something changed on a tablet. During the rest period a rule waits, and only runs if the situation is still there afterwards. */
  event(type, id, data, now = Date.now()) {
    for (const w of this.list) {
      const { about, holds, once } = TRIGGERS[w.trigger.type];
      if (!w.enabled || w.trigger.type !== type || !about(w.trigger, data) || !this.applies(w, id)) continue;
      const t = (w.state.tablets[id] ||= {});
      const rest = (t.ranAt || 0) + w.cooldown * MIN;
      if (once && now < rest) continue;
      if (holds(w.trigger, id, this.store)) t.due = Math.max(now + w.minutes * MIN, rest);
      else delete t.due;
    }
    this.store.save();
    if (this.soon) return;
    // Later, so that tablets with the same problem go together and an action never interrupts what caused the event.
    this.soon = setImmediate(() => {
      this.soon = null;
      this.tick();
    });
  }

  /** What still waits for this kind of event no longer runs. */
  cancel(type, data) {
    for (const w of this.list) if (w.trigger.type === type && TRIGGERS[type].about(w.trigger, data)) for (const t of Object.values(w.state.tablets)) delete t.due;
  }

  /** The tablets for which the rule has to run now, or null. Whatever is returned counts as handled. */
  due(w, now) {
    if (w.trigger.type === 'interval') {
      const turn = Math.floor((now - w.state.since) / (w.trigger.every * MIN));
      // Whatever was missed while the server was off is done once, after the tablets had the time to connect.
      if (turn < 1 || turn === w.state.turn || now < this.settled) return null;
      w.state.turn = turn;
      // The next time comes by itself, so a tablet that is offline does not fail over and over.
      return Object.keys(this.store.data.devices).filter((id) => this.applies(w, id) && this.devices.conns.has(id));
    }
    if (w.trigger.type === 'time') {
      const { at, days, zone } = w.trigger;
      for (let m = 0; m <= LATE; m++) {
        const minute = Math.floor(now / MIN) - m;
        if (minute < Math.floor(w.state.since / MIN)) return null;
        const slot = clock(minute * MIN, zone);
        if (!slot.endsWith(at) || !days.includes(weekday(slot.slice(0, 10)))) continue;
        if (w.state.slot === slot) return null;
        w.state.slot = slot;
        return Object.keys(this.store.data.devices).filter((id) => this.applies(w, id));
      }
      return null;
    }
    const ready = Object.entries(w.state.tablets).filter(([, t]) => t.due <= now);
    for (const [, t] of ready) delete t.due;
    const ids = ready.map(([id]) => id).filter((id) => this.applies(w, id) && TRIGGERS[w.trigger.type].holds(w.trigger, id, this.store));
    for (const id of ids) w.state.tablets[id].ranAt = now;
    return ids.length ? ids : null;
  }

  tick(now = Date.now()) {
    for (const w of this.list) {
      if (!w.enabled) continue;
      const failed = (e) => console.error(`Workflow "${w.name}" failed`, e);
      try {
        const ids = this.due(w, now);
        if (ids) this.run(w, ids, now).catch(failed);
      } catch (e) {
        failed(e);
      }
    }
  }

  close() {
    clearImmediate(this.soon);
  }

  /** Does the actions one after the other, for all tablets at the same time. After a failure the rest still goes on. */
  async run(w, ids, now) {
    const { devices } = this.store.data;
    const last = { at: now, state: ids.length ? 'busy' : 'none', names: ids.map((id) => devices[id].name) };
    w.state.last = last;
    this.store.flush(); // before the first action: after a crash nothing is done twice
    this.changed();
    if (!ids.length) return;
    const by = `Tablora (${w.name})`;
    // Everybody who sees the tablet can see who sent a message or command. A name such as "Left the office" would tell them where it is.
    const shown = w.trigger.type === 'area' ? 'Tablora' : by;
    const failed = new Set();
    let queued = false;
    for (const action of w.actions) {
      // Switched off, changed, deleted or replaced by a backup in the meantime.
      if (!w.enabled || !this.list.includes(w)) {
        last.state = 'stopped';
        break;
      }
      const results = await Promise.all(ids.map((id, i) => this.step(id, last.names[i], action, shown)));
      const params = { $action: own(STEPS, action.type)?.msg || String(action.type) };
      const about = action.profile ? this.store.data.profiles.find((p) => p.id === action.profile)?.name : action.package;
      const detail = about ? ` (${about})` : '';
      const names = (state) => results.filter((r) => r.state === state).map((r) => r.name).join(', ');
      if (names('ok')) this.store.audit(by, 'Workflow: {$action}', names('ok') + detail, params);
      if (names('queued')) this.store.audit(by, 'Workflow, waits for the tablet: {$action}', names('queued'), params);
      queued ||= !!names('queued');
      for (const { id, name, error } of results.filter((r) => r.error)) {
        this.store.audit(by, 'Workflow failed: {$action}', `${name}${detail}: ${error.message}`, params);
        failed.add(id);
        last.problem ||= { name, ...params, reason: error.template || error.message, params: error.params };
      }
    }
    if (last.state === 'busy') last.state = failed.size ? 'failed' : queued ? 'queued' : 'ok';
    last.failed = failed.size;
    this.store.save();
    this.changed();
  }

  async step(id, name, action, by) {
    try {
      // Checked again right before it runs.
      const args = this.args(action);
      return { id, name, state: (await STEPS[action.type].run(this, id, args, by)) === 'queued' ? 'queued' : 'ok' };
    } catch (error) {
      return { id, name, state: 'failed', error };
    }
  }

  async command(id, action, args, by) {
    const { conns, messages } = this.devices;
    const offline = () => WAITS.has(action) && !conns.has(id);
    const enqueue = () => {
      this.queue.add(id, action, args, by);
      return 'queued';
    };
    if (action === 'message') {
      // Otherwise a tablet that was off for a week shows the same message seven times.
      if (offline() && this.queue.list(id).some((q) => q.action === action && q.by === by && q.args.text === args.text)) return 'queued';
      args = messages.add(id, args, by);
    }
    try {
      if (offline()) return enqueue();
      try {
        await (action === 'message' ? messages.deliver(id, args) : this.devices.send(id, action, args));
      } catch (e) {
        // It takes a while to notice that a tablet is gone.
        if (e.status === 504 && this.store.data.devices[id] && offline()) return enqueue();
        throw e;
      }
    } catch (e) {
      if (action === 'message') messages.failed(id, args.id, e.message);
      throw e;
    }
  }
}
