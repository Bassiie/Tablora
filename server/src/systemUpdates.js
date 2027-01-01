import fs from 'node:fs';
import path from 'node:path';
import yauzl from 'yauzl';
import { HttpError } from './errors.js';
import { randomToken } from './store.js';

const METADATA = 'META-INF/com/android/metadata';
const MAX_METADATA = 256 * 1024;
const WEEK = 7 * 86400_000;
const bad = (msg, params) => { throw new HttpError(400, msg, { params }); };
const list = (v) => (v || '').split('|').map((x) => x.trim()).filter(Boolean);

/** Reads what an update file (OTA) says about itself. Android checks the signature of the manufacturer; this only prevents mistakes. */
export async function readUpdate(file) {
  let zip;
  try {
    zip = await yauzl.openPromise(file, { autoClose: false });
    let text = null, payload = null, script = false;
    for await (const e of zip.eachEntry()) {
      if (e.fileName === METADATA) {
        if (e.uncompressedSize > MAX_METADATA) throw new Error('size');
        const parts = [];
        for await (const chunk of await zip.openReadStreamPromise(e)) parts.push(chunk);
        text = Buffer.concat(parts).toString('utf8');
      } else if (e.fileName === 'payload.bin') payload = e;
      else if (e.fileName === 'META-INF/com/google/android/update-binary') script = true;
    }
    if (text === null || (!payload && !script)) throw new Error('no update');
    // Android reads this part straight from the file.
    if (payload?.compressionMethod) bad('This update was packed again. Use the file exactly as the manufacturer supplies it.');
    const m = new Map(text.split(/\r?\n/).flatMap((l) => { const i = l.indexOf('='); return i > 0 ? [[l.slice(0, i).trim(), l.slice(i + 1).trim().slice(0, 1000)]] : []; }));
    return {
      devices: list(m.get('pre-device')).slice(0, 50), build: m.get('post-build') || '', patch: m.get('post-security-patch-level') || '',
      sdk: Number(m.get('post-sdk-level')) || null, buildTime: Number(m.get('post-timestamp')) || null, from: list(m.get('pre-build')).slice(0, 50),
    };
  } catch (e) {
    if (e instanceof HttpError || e.syscall) throw e;
    throw new HttpError(400, 'This is not an update file for Android. You need the zip file with the complete update (OTA) from the manufacturer.');
  } finally {
    zip?.close();
  }
}

const has = ({ info }, { build, buildTime }) => (!!buildTime && info.buildTime >= buildTime) || (!!build && info.fingerprint === build);
/** A tablet that still has to fetch the file. */
const fetching = (job) => job?.status === 'waiting' || job?.status === 'downloading';

/**
 * Update files for Android and the tablets that install one. What a tablet has to do is kept in `systemUpdate` of the tablet instead of in the queue,
 * because it takes long and the tablet restarts in between: { id, name, by, at, status, percent, reason, build, buildTime }.
 */
export class SystemUpdates {
  constructor(store, devices) {
    Object.assign(this, { store, devices });
    this.load();
    devices.on('hello', (id) => this.connected(id));
    devices.on('restarted', (id) => this.restarted(id));
    devices.on('systemUpdate', (id, m) => this.report(id, m));
  }

  get list() {
    return this.store.data.updates;
  }

  /** These files are not in backups, because they are very large. So after restoring one they can be missing, or have nothing that belongs to them. */
  load() {
    const there = new Set(fs.readdirSync(this.store.updateDir));
    if (this.list.some((u) => !there.has(u.id))) {
      this.store.data.updates = this.list.filter((u) => there.has(u.id));
      this.store.save();
    }
    const known = new Set(this.list.map((u) => u.id));
    for (const f of there) if (!known.has(f)) fs.rmSync(path.join(this.store.updateDir, f), { force: true });
  }

  get(id) {
    const u = this.list.find((x) => x.id === id);
    if (!u) throw new HttpError(404, 'Update not found');
    return u;
  }

  /** `receive` writes the upload to a file and returns its size and hash. */
  async add(name, receive) {
    const u = { id: randomToken(9), name: path.basename(String(name || 'update.zip').replaceAll('\\', '/')).slice(0, 200), uploadedAt: Date.now() };
    const file = this.store.updatePath(u);
    try {
      Object.assign(u, await receive(file), await readUpdate(file));
      if (this.list.some((x) => x.sha256 === u.sha256)) throw new HttpError(409, 'This update was uploaded already');
    } catch (e) {
      fs.rmSync(file, { force: true });
      throw e;
    }
    this.list.push(u);
    this.store.flush();
    return u;
  }

  remove(id) {
    const u = this.get(id);
    if (Object.values(this.store.data.devices).some((d) => d.systemUpdate?.id === id && fetching(d.systemUpdate))) throw new HttpError(409, 'A tablet still has to fetch this update. Cancel that first.');
    this.store.data.updates = this.list.filter((x) => x !== u);
    this.store.flush();
    fs.rmSync(this.store.updatePath(u), { force: true });
    return u;
  }

  /** Why this tablet cannot install this update, or null. */
  problem(d, u) {
    const no = (msg, params) => new HttpError(409, msg, { params });
    if (!d.info.versionCode) return no('This tablet was never connected');
    if (!d.info.features?.includes('systemUpdate')) return no('The MDM app on this tablet is too old for this. Update the MDM app.');
    if (!d.info.deviceOwner) return no('The app is not Device Owner');
    if (u.devices.length && !u.devices.includes(d.info.device)) return no('This update is for another model: {models}', { models: u.devices.join(', ') });
    if (has(d, u)) return no('This tablet already has this version of Android or a newer one');
    if (u.from.length && !u.from.includes(d.info.fingerprint)) return no('This update only works on another version of Android than this tablet has');
    return null;
  }

  /** What a user has to know per tablet to choose. */
  fits(id) {
    const u = this.get(id);
    return Object.values(this.store.data.devices).map((d) => { const e = this.problem(d, u); return { id: d.id, problem: e && { msg: e.template, params: e.params } }; });
  }

  start(id, updateId, by) {
    const d = this.devices.get(id);
    const u = this.get(updateId);
    const e = this.problem(d, u);
    if (e) throw e;
    if (d.systemUpdate?.status === 'installing') throw new HttpError(409, 'This tablet is already installing an update');
    if (fetching(d.systemUpdate) && d.systemUpdate.id !== u.id) this.cancel(id);
    this.set(d, { id: u.id, name: u.name, by, at: Date.now(), status: 'waiting', build: u.build, buildTime: u.buildTime });
    this.push(id);
    return u;
  }

  /** Once Android installs the update nothing stops it any more; then this only hides the message about it. */
  cancel(id) {
    const d = this.devices.get(id);
    const job = d.systemUpdate;
    if (!job) return null;
    if (fetching(job)) this.devices.cast(id, 'systemUpdate.cancel', { id: job.id });
    this.set(d, null);
    return job;
  }

  set(d, job) {
    if (d.systemUpdate?.status === 'failed') this.devices.emit('installed', d.id, d.systemUpdate.name); // ends the alert about it
    if (job) d.systemUpdate = job;
    else delete d.systemUpdate;
    this.store.save();
    this.devices.emit('change', d.id);
  }

  fail(d, reason) {
    this.set(d, { ...d.systemUpdate, status: 'failed', reason: String(reason).slice(0, 300) });
    this.store.audit(d.name, 'The Android update failed', `${d.systemUpdate.name}: ${d.systemUpdate.reason}`);
    this.devices.emit('installFailed', d.id, d.systemUpdate.name, d.systemUpdate.reason);
  }

  /** The tablet does nothing with an update that it is already busy with, so sending it again does no harm. */
  push(id) {
    const { systemUpdate: job } = this.devices.get(id);
    const u = this.list.find((x) => x.id === job.id);
    if (!u || !this.devices.conns.has(id)) return;
    this.devices.send(id, 'systemUpdate', { id: u.id, size: u.size, sha256: u.sha256 }, 30_000).catch((e) => {
      const d = this.store.data.devices[id];
      // After a lost connection the tablet gets it again as soon as it is back.
      if (e.status === 502 && d?.systemUpdate === job) this.fail(d, e.message);
    });
  }

  connected(id) {
    const d = this.devices.get(id);
    const job = d.systemUpdate;
    if (!job || job.status === 'failed') return;
    if (has(d, job)) {
      this.store.audit(d.name, 'Android was updated', job.name);
      this.set(d, null);
    } else if (!fetching(job)) return;
    else if (this.list.some((u) => u.id === job.id)) this.push(id);
    else this.fail(d, 'The update is no longer on the server');
  }

  /** The tablet first says which Android it has, and then how long it has been running. */
  restarted(id) {
    const d = this.devices.get(id);
    if (d.systemUpdate?.status === 'installing') this.fail(d, 'The tablet restarted, but still has the old version of Android');
  }

  report(id, { id: updateId, status, percent, reason }) {
    const d = this.devices.get(id);
    const job = d.systemUpdate;
    if (!job || job.id !== updateId || job.status === 'failed') return;
    if (status === 'failed') this.fail(d, reason || 'Unknown reason');
    else if (status === 'installing' || (status === 'downloading' && job.status !== 'installing')) this.set(d, { ...job, status, percent: Number.isInteger(percent) ? Math.min(100, Math.max(0, percent)) : null });
  }

  /** The file, only for a tablet that has to install it. */
  file(id, updateId) {
    const job = this.devices.get(id).systemUpdate;
    if (!fetching(job) || job.id !== updateId) throw new HttpError(404, 'Update not found');
    return path.resolve(this.store.updatePath(this.get(updateId)));
  }

  /** A tablet should not suddenly restart weeks after somebody chose this. */
  tick(now = Date.now()) {
    for (const d of Object.values(this.store.data.devices)) if (d.systemUpdate?.status === 'waiting' && now - d.systemUpdate.at > WEEK) this.fail(d, 'The tablet did not connect within a week');
  }
}
