import { randomToken } from './store.js';
import { ACTIONS } from './actions.js';
import { HttpError } from './errors.js';

const KEEP = 7 * 24 * 3600_000;
const MAX = 50;
/** Android needs a moment to restart and erase. Whoever still connects with the old key after this was not erased. */
const ERASING = 3 * 60_000;
/** Only commands that still make sense when they arrive later. Never `unlock`: nobody expects the kiosk to open days later. */
export const QUEUEABLE = new Set(['message', 'loadUrl', 'clearWebData', 'relock', 'volume', 'brightness', 'apps.uninstall', 'install', 'reboot', 'wipe']);
/** Repeating this after a lost answer could restart a tablet twice. */
export const ONCE = new Set(['reboot']);

/** Without an end date a command waits until it runs or is cancelled. */
export const waiting = (q) => q.expiresAt === null || q.expiresAt > Date.now();

/**
 * For restoring a backup: a factory reset in it may have been cancelled since, and erasing cannot be undone. So only what is waiting
 * on this server right now counts. Returns the names of the tablets whose factory reset was left out.
 */
export function keepWipes(db, current) {
  const dropped = [];
  for (const [id, d] of Object.entries(db.devices)) {
    const old = (d.queue || []).filter((q) => q.action === 'wipe' && waiting(q));
    const now = (Object.hasOwn(current.devices, id) && current.devices[id].queue || []).filter((q) => q.action === 'wipe');
    if (old.length && !now.length) dropped.push(d.name);
    if (d.queue || now.length) d.queue = [...now, ...(d.queue || []).filter((q) => q.action !== 'wipe')];
  }
  return dropped;
}

/** Commands for tablets that are offline; they run as soon as the tablet connects again. */
export class Queue {
  /** `notify` reports a factory reset that did not succeed. */
  constructor(store, devices, notify = () => {}, erasing = ERASING) {
    Object.assign(this, { store, devices, notify, erasing, busy: new Set() });
    devices.on('hello', (id) => this.flush(id));
  }

  /** Expired commands are dropped here, so an old restart never surprises anyone. */
  list(id) {
    const d = this.devices.get(id);
    d.queue = (d.queue || []).filter(waiting);
    return d.queue;
  }

  add(id, action, args, by) {
    const list = this.list(id);
    const same = (q) => action !== 'message' && q.action === action && q.args.package === args.package;
    const queue = list.filter((q) => !same(q));
    const wipe = action === 'wipe';
    if (queue.length >= MAX && !wipe) throw new HttpError(409, 'The queue of this tablet is full');
    queue.push({ id: randomToken(6), action, args, by, at: Date.now(), expiresAt: wipe ? null : Date.now() + KEEP });
    this.devices.get(id).queue = queue;
    this.store.flush();
    this.devices.emit('change', id);
  }

  remove(id, item) {
    const list = this.list(id);
    const q = list.find((x) => x.id === item);
    if (!q) throw new HttpError(404, 'This command is no longer in the queue');
    this.devices.get(id).queue = list.filter((x) => x !== q);
    this.store.flush();
    this.devices.emit('change', id);
    return q;
  }

  permission(q) {
    return q.action === 'install' ? 'apps' : ACTIONS[q.action][0];
  }

  /** The tablet says that it starts erasing. That can still fail, so the command stays in the list to see whether the tablet returns. */
  confirmed(id, by) {
    if (!this.store.data.devices[id]) return;
    if (!this.list(id).some((q) => q.action === 'wipe')) this.add(id, 'wipe', {}, by);
    const q = this.list(id).find((x) => x.action === 'wipe');
    q.confirmedAt = Date.now();
    delete q.error;
    this.store.audit(q.by, 'Factory reset confirmed by the tablet', this.devices.get(id).name);
    this.store.flush();
    this.devices.emit('change', id);
  }

  /** Whether a confirmed factory reset may still be going on. If the tablet is still there afterwards, it goes back to waiting. */
  erasingNow(id, q) {
    if (!q.confirmedAt) return false;
    if (Date.now() - q.confirmedAt < this.erasing) return true;
    delete q.confirmedAt;
    q.error = 'The tablet confirmed the factory reset, but was not erased';
    if (!q.failed) this.notify('the factory reset did not succeed: the tablet confirmed it, but is still in use', {}, this.devices.get(id).name, id);
    q.failed = true;
    this.store.flush();
    this.devices.emit('change', id);
    return false;
  }

  /** A factory reset is tried again, also when the tablet stays connected without answering. */
  tick() {
    for (const id of this.devices.conns.keys()) if (this.list(id).some((q) => q.action === 'wipe')) this.flush(id);
  }

  /**
   * Erases the tablet. The command is repeated until the tablet confirms it and stays away. Repeating it is safe: erasing also destroys the key
   * of the tablet, and setting it up again creates a new tablet with an empty queue. Returns whether the other commands may run.
   */
  async wipe(id, q) {
    if (this.erasingNow(id, q)) return false;
    const { name } = this.devices.get(id);
    const find = () => this.store.data.devices[id]?.queue?.find((x) => x.id === q.id);
    try {
      await this.devices.send(id, 'wipe');
      if (find()) this.confirmed(id, q.by);
      return false;
    } catch (e) {
      if (e.status === 504 || e.status === 409) return false;
      const item = find();
      if (item && item.error !== e.message) {
        item.error = e.message;
        this.store.audit(q.by, 'Queued command failed: {command}', `${name}: ${e.message}`, { command: 'wipe' });
        this.devices.emit('change', id);
      }
      return true;
    }
  }

  async flush(id) {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    let refused = false;
    try {
      while (this.store.data.devices[id] && this.devices.conns.has(id)) {
        const wipe = !refused && this.list(id).find((x) => x.action === 'wipe');
        if (wipe) {
          if (!(await this.wipe(id, wipe))) return;
          refused = true;
          continue;
        }
        const list = this.list(id).filter((x) => x.action !== 'wipe');
        const q = list.find((x) => !ONCE.has(x.action)) || list[0];
        if (!q) return;
        this.remove(id, q.id);
        const { name } = this.devices.get(id);
        const target = [name, q.args.package].filter(Boolean).join(', ');
        try {
          if (q.action === 'install') {
            const r = this.store.data.releases.find((x) => x.id === q.args.releaseId);
            if (!r) throw new HttpError(404, 'APK not found');
            await this.devices.install(id, r);
          } else if (q.action === 'message' && q.args.id) await this.devices.messages.deliver(id, q.args);
          else await this.devices.send(id, q.action, q.args);
          this.store.audit(q.by, 'Queued command executed: {command}', target, { command: q.action });
        } catch (e) {
          const lost = e.status === 504 || e.status === 409;
          const tries = (q.tries || 0) + 1;
          if (lost && !ONCE.has(q.action) && tries < 3 && this.store.data.devices[id]) {
            this.devices.get(id).queue = [{ ...q, tries }, ...this.list(id)];
            this.store.save();
            return;
          }
          if (q.args.id) this.devices.messages.failed(id, q.args.id, e.message);
          this.store.audit(q.by, 'Queued command failed: {command}', `${target}: ${e.message}`, { command: q.action });
        }
      }
    } finally {
      this.busy.delete(id);
    }
  }
}
