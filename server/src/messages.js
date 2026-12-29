import { randomToken } from './store.js';

const KEEP = 20;

/** The last messages of every tablet, and whether somebody there has read them. */
export class Messages {
  constructor(store, devices) {
    Object.assign(this, { store, devices, busy: new Set() });
  }

  find(id, message) {
    return this.store.data.devices[id]?.messages?.find((m) => m.id === message);
  }

  /** Returns the arguments for the command; the id stays the same if the message has to wait in the queue. */
  add(id, { text, top }, by) {
    const d = this.devices.get(id);
    const m = { id: randomToken(9), text, by, at: Date.now() };
    d.messages = [...(d.messages || []), m].slice(-KEEP);
    this.store.save();
    return { id: m.id, text, top };
  }

  async deliver(id, args) {
    this.busy.add(args.id);
    try {
      await this.devices.send(id, 'message', args);
      const m = this.find(id, args.id);
      if (!m) return;
      m.deliveredAt ??= Date.now();
      m.receipt ||= !!this.devices.get(id).info.features?.includes('messages');
      delete m.error;
    } finally {
      this.busy.delete(args.id);
      this.changed(id);
    }
  }

  /** Not delivered and not in the queue either. */
  failed(id, message, reason) {
    const m = this.find(id, message);
    if (m) m.error = reason;
    this.changed(id);
  }

  /** For senders without a queue, such as Home Assistant. */
  async send(id, content, by) {
    const args = this.add(id, content, by);
    try {
      await this.deliver(id, args);
    } catch (e) {
      this.failed(id, args.id, e.message);
      throw e;
    }
  }

  changed(id) {
    if (!this.store.data.devices[id]) return;
    this.store.save();
    this.devices.emit('change', id);
  }

  /** The tablet says what happened to a message. Its clock can be wrong, so the time has to fit in between ours. */
  report(id, { id: message, status, at }) {
    if (typeof message !== 'string') return;
    const m = this.find(id, message);
    if (m && ['read', 'dismissed'].includes(status)) {
      const now = Date.now();
      const time = Number.isFinite(at) ? Math.min(now, Math.max(m.deliveredAt || m.at, at)) : now;
      m.deliveredAt ??= time;
      m.receipt = true;
      delete m.error;
      if (!m.readAt && !m.dismissedAt) m[`${status}At`] = time;
    }
    // Also for a message that we do not keep any more, otherwise the tablet repeats it forever.
    this.devices.cast(id, 'message.ack', { id: message.slice(0, 100) });
  }

  /** Newest first. `waiting` are the commands in the queue. */
  view(id, waiting) {
    const state = (m) => (m.readAt ? 'read' : m.dismissedAt ? 'dismissed' : m.deliveredAt ? 'delivered' : this.busy.has(m.id) ? 'sending' : waiting.some((q) => q.args.id === m.id) ? 'waiting' : 'failed');
    return (this.devices.get(id).messages || []).map((m) => ({ ...m, state: state(m) })).reverse();
  }
}
