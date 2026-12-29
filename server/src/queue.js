import { randomToken } from './store.js';
import { ACTIONS } from './actions.js';
import { HttpError } from './errors.js';

const KEEP = 7 * 24 * 3600_000;
const MAX = 50;
/** Only commands that still make sense when they arrive later. Never `unlock`: nobody expects the kiosk to open days later. */
export const QUEUEABLE = new Set(['message', 'loadUrl', 'clearWebData', 'relock', 'volume', 'brightness', 'apps.uninstall', 'install', 'reboot', 'wipe']);
/** Repeating these after a lost answer could restart or wipe a tablet twice. */
export const ONCE = new Set(['reboot', 'wipe']);

/** Commands for tablets that are offline; they run as soon as the tablet connects again. */
export class Queue {
  constructor(store, devices) {
    Object.assign(this, { store, devices, busy: new Set() });
    devices.on('hello', (id) => this.flush(id));
  }

  /** Expired commands are dropped here, so an old restart never surprises anyone. */
  list(id) {
    const d = this.devices.get(id);
    d.queue = (d.queue || []).filter((q) => q.expiresAt > Date.now());
    return d.queue;
  }

  add(id, action, args, by) {
    const list = this.list(id);
    const same = (q) => action !== 'message' && q.action === action && q.args.package === args.package;
    const queue = list.filter((q) => !same(q));
    if (queue.length >= MAX) throw new HttpError(409, 'The queue of this tablet is full');
    queue.push({ id: randomToken(6), action, args, by, at: Date.now(), expiresAt: Date.now() + KEEP });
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

  async flush(id) {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    try {
      while (this.store.data.devices[id] && this.devices.conns.has(id)) {
        const list = this.list(id);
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
          } else await this.devices.send(id, q.action, q.args);
          this.store.audit(q.by, 'Queued command executed: {command}', target, { command: q.action });
        } catch (e) {
          const lost = e.status === 504 || e.status === 409;
          const tries = (q.tries || 0) + 1;
          if (lost && !ONCE.has(q.action) && tries < 3 && this.store.data.devices[id]) {
            this.devices.get(id).queue = [{ ...q, tries }, ...this.list(id)];
            this.store.save();
            return;
          }
          this.store.audit(q.by, 'Queued command failed: {command}', `${target}: ${e.message}`, { command: q.action });
        }
      }
    } finally {
      this.busy.delete(id);
    }
  }
}
