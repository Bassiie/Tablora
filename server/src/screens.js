/** The frame is so late that this viewer waits for a complete image, in milliseconds. */
const TOO_LATE = 1000;
/** The tablet is asked for a lower bitrate. */
const LATE = 300;

const isVideo = (f) => f.length > 5 && (f[0] === 1 || f[0] === 2);

/**
 * Passes the screens of tablets on to those who watch. A tablet sends separate JPEG images, or video if every viewer can show that:
 * [1 = complete, 2 = builds on the previous one] [number, 4 bytes] [H.264]. Falling behind is worse than missing something,
 * so for a slow viewer everything is left out until a new complete image.
 */
export class Screens {
  constructor(devices) {
    this.devices = devices;
    this.viewers = new Map(); // deviceId -> Map<ws, { video, sent, best, waiting }>
  }

  /** The way that all viewers can show; an older app does not know video. */
  video(id) {
    const all = [...(this.viewers.get(id)?.values() || [])];
    return all.length > 0 && all.every((v) => v.video) && !!this.devices.store.data.devices[id]?.info.features?.includes('screenVideo');
  }

  watch(id, ws, video = false) {
    this.devices.get(id);
    const all = this.viewers.get(id) || new Map();
    this.viewers.set(id, all);
    all.set(ws, { video, sent: [], best: Infinity, waiting: true });
    return this.devices.send(id, 'screen.start', { video: this.video(id) });
  }

  unwatch(id, ws) {
    const all = this.viewers.get(id);
    const before = all && this.video(id);
    if (!all?.delete(ws)) return;
    if (!all.size) {
      this.viewers.delete(id);
      this.devices.cast(id, 'screen.stop', {});
    } else if (this.video(id) !== before) this.restart(id);
  }

  /** The video does not work in this browser after all. */
  imagesOnly(id, ws) {
    const v = this.viewers.get(id)?.get(ws);
    if (!v?.video) return;
    v.video = false;
    this.restart(id);
  }

  /** This viewer goes on with another decoder, so it needs a complete image. What went into the old one will never be shown. */
  again(id, ws) {
    const v = this.viewers.get(id)?.get(ws);
    if (!v?.video) return;
    Object.assign(v, { sent: [], best: Infinity, waiting: true });
    this.restart(id);
  }

  /** The tablet connected again, and starts counting again. */
  connected(id) {
    const all = this.viewers.get(id);
    if (!all) return;
    for (const v of all.values()) Object.assign(v, { sent: [], best: Infinity, waiting: true });
    this.devices.send(id, 'screen.start', { video: this.video(id) }).catch(() => {});
  }

  /** The way of now, beginning with a complete image. */
  restart(id) {
    this.devices.cast(id, 'screen.mode', { video: this.video(id) });
  }

  frame(id, frame) {
    const all = this.viewers.get(id);
    if (!all) return;
    if (!isVideo(frame)) {
      // Slow viewers skip images instead of falling behind.
      for (const ws of all.keys()) if (ws.readyState === ws.OPEN && ws.bufferedAmount < 500_000) ws.send(frame, { binary: true });
      return;
    }
    const n = frame.readUInt32BE(1);
    const now = Date.now();
    let slow = false;
    for (const [ws, v] of all) {
      if (!v.video || ws.readyState !== ws.OPEN) continue;
      const late = v.sent.length ? now - v.sent[0].at - (v.best === Infinity ? TOO_LATE : v.best) : 0;
      if (late > LATE) slow = true;
      if (late > TOO_LATE) v.waiting = true;
      else if (frame[0] === 1) v.waiting = false;
      if (v.waiting) continue;
      v.sent.push({ n, at: now });
      ws.send(frame, { binary: true });
    }
    this.devices.cast(id, 'screen.ack', { n, slow });
  }

  /** This viewer has shown everything up to this frame. */
  seen(id, ws, n) {
    const v = this.viewers.get(id)?.get(ws);
    const upTo = v ? v.sent.findLastIndex((s) => s.n <= n) : -1;
    if (upTo < 0) return;
    v.best = Math.min(v.best, Date.now() - v.sent[upTo].at);
    v.sent.splice(0, upTo + 1);
    if (v.waiting && !v.sent.length) this.restart(id);
  }
}
