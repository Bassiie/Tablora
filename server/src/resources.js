import crypto from 'node:crypto';
import fs from 'node:fs';
import { randomToken } from './store.js';
import { HttpError } from './errors.js';
import { readProblems } from './compliance.js';
import { SCHEMA, ssidOk } from './schema.js';
import { readScripts } from './scripts.js';

const SECURITY = new Set(['open', 'wpa2', 'wpa3']);
const HOUR = 3600_000;
const IMAGES = SCHEMA.filter((f) => f.type === 'image').map((f) => f.key);
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const bad = (message, params) => { throw new HttpError(400, message, { params }); };

/** Accepts PEM text or base64 of DER; only certificate authorities are useful as a trusted certificate. */
function readCert(text) {
  let c;
  try {
    c = new crypto.X509Certificate(/BEGIN CERTIFICATE/.test(text) ? text : Buffer.from(String(text), 'base64'));
  } catch {
    bad('This is not a valid certificate (PEM or DER)');
  }
  if (!c.ca) bad('This is not a certificate of a certificate authority (CA)');
  return { id: c.fingerprint256.replaceAll(':', '').toLowerCase(), subject: c.subject.replaceAll('\n', ', '), validTo: Date.parse(c.validTo), der: c.raw.toString('base64') };
}

/** Files, wifi networks, certificates and scripts that belong to a profile. */
export class Resources {
  constructor(store, devices) {
    Object.assign(this, { store, devices, busy: new Map() });
    for (const e of ['hello', 'applied']) devices.on(e, (id) => this.sync(id));
  }

  /** Validates what the browser sent; returns the values to store in the profile. */
  read({ files, wifi, certs, scripts }, old = {}) {
    const out = {};
    if (files !== undefined) {
      if (!Array.isArray(files) || files.length > 200) bad('Invalid list of files');
      const seen = new Set();
      out.files = files.map(({ fileId, path }) => {
        if (!this.store.data.files.some((f) => f.id === fileId)) bad('File not found');
        const clean = String(path || '').trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
        if (!clean || clean.length > 300 || /[\0-\x1f:*?"<>|]/.test(clean) || clean.split('/').some((p) => !p || p === '.' || p === '..')) bad('Invalid path on the tablet: {path}', { path: String(path || '') });
        if (seen.has(clean.toLowerCase())) bad('Two files have the same path: {path}', { path: clean });
        seen.add(clean.toLowerCase());
        return { fileId, path: clean };
      });
    }
    if (wifi !== undefined) {
      if (!Array.isArray(wifi) || wifi.length > 20) bad('Invalid list of wifi networks');
      out.wifi = wifi.map(({ ssid, security, password, hidden }) => {
        if (!ssidOk(ssid)) bad('Invalid name of a wifi network');
        if (!SECURITY.has(security)) bad('Invalid security for wifi network {ssid}', { ssid });
        const pw = security === 'open' ? '' : password || old.wifi?.find((w) => w.ssid === ssid)?.password || '';
        if (security !== 'open' && (typeof pw !== 'string' || !/^[\x20-\x7e]{8,63}$/.test(pw))) bad('The password of wifi network {ssid} must have 8 to 63 characters', { ssid });
        return { ssid, security, password: pw, hidden: hidden === true };
      });
      if (new Set(out.wifi.map((w) => w.ssid)).size !== out.wifi.length) bad('A wifi network is in the list twice');
    }
    if (certs !== undefined) {
      if (!Array.isArray(certs) || certs.length > 20) bad('Invalid list of certificates');
      out.certs = [...new Map(certs.map((c) => old.certs?.find((o) => o.id === c.id) || readCert(c.data)).map((c) => [c.id, c])).values()];
    }
    if (scripts !== undefined) out.scripts = readScripts(this.store, scripts);
    return out;
  }

  /** Passwords never go back to the browser. */
  static view(p) {
    return {
      ...p,
      files: p.files || [],
      wifi: (p.wifi || []).map(({ password, ...w }) => ({ ...w, passwordSet: !!password })),
      certs: (p.certs || []).map(({ der, ...c }) => c),
      scripts: p.scripts || [],
    };
  }

  images() {
    return this.store.data.files.filter((f) => IMAGE.test(f.name)).map(({ id, name }) => ({ id, name }));
  }

  /** Settings can point to an uploaded image. */
  checkImages(config) {
    for (const k of IMAGES) if (config?.[k] && !this.images().some((f) => f.id === config[k])) bad('Choose an uploaded image (PNG, JPG, WebP or GIF)');
  }

  payload(id) {
    const d = this.devices.get(id);
    const p = this.devices.merged(d);
    const config = this.devices.config(d);
    // The app looks for them under this name.
    const images = [...new Set(IMAGES.map((k) => config[k]).filter(Boolean))].map((fileId) => ({ fileId, path: `.tablora/${fileId}` }));
    return {
      certs: p.certs.map((c) => ({ id: c.id, der: c.der })),
      wifi: p.wifi,
      files: [...p.files, ...images].flatMap(({ fileId, path }) => {
        const f = this.store.data.files.find((x) => x.id === fileId);
        return f ? [{ id: f.id, path, size: f.size, sha256: f.sha256 }] : [];
      }),
      scripts: p.scripts.flatMap(({ scriptId, when }) => {
        const s = this.store.data.scripts.find((x) => x.id === scriptId);
        return s ? [{ id: s.id, name: s.name, text: s.text, when }] : [];
      }),
    };
  }

  /** A tablet may only download files from its own profiles. */
  allowed(deviceId, fileId) {
    const f = this.payload(deviceId).files.some((x) => x.id === fileId) && this.store.data.files.find((x) => x.id === fileId);
    if (!f) throw new HttpError(404, 'File not found');
    return f;
  }

  /** The tablet compares and only changes what differs, so calling this often is harmless. */
  async sync(id) {
    if (this.busy.has(id)) return void this.busy.set(id, true);
    const d = this.store.data.devices[id];
    // Older versions of the app do not know this command.
    if (!d?.info.features?.includes('sync') || !this.devices.conns.has(id)) return;
    this.busy.set(id, false);
    let r;
    try {
      r = await this.devices.send(id, 'sync', this.payload(id), HOUR);
    } catch (e) {
      r = { problems: [{ msg: e.template || e.message, params: e.params }] };
    }
    const again = this.busy.get(id);
    this.busy.delete(id);
    if (!this.store.data.devices[id]) return;
    d.sync = { at: Date.now(), problems: readProblems(r?.problems) };
    this.store.save();
    this.devices.emit('change', id);
    if (again) await this.sync(id);
  }

  syncAll(maxAge = 6 * HOUR) {
    for (const id of this.devices.conns.keys()) if (Date.now() - (this.store.data.devices[id]?.sync?.at || 0) > maxAge) this.sync(id);
  }

  addFile(file) {
    this.store.data.files.push(file);
    this.store.flush();
  }

  removeFile(id) {
    const f = this.store.data.files.find((x) => x.id === id);
    if (!f) throw new HttpError(404, 'File not found');
    const shows = (config) => IMAGES.some((k) => config[k] === id);
    const used = [...this.store.data.profiles.filter((p) => p.files?.some((x) => x.fileId === id) || shows(p.config)), ...Object.values(this.store.data.devices).filter((d) => shows(d.overrides))];
    if (used.length) throw new HttpError(409, 'Still in use by {names}', { params: { names: used.map((p) => p.name).join(', ') } });
    this.store.data.files = this.store.data.files.filter((x) => x !== f);
    this.store.flush();
    fs.rmSync(this.store.filePath(f), { force: true });
    return f;
  }

  newId() {
    return randomToken(9);
  }
}
