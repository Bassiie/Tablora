import fs from 'node:fs';
import { readApns, tabletApns, viewApn } from './apns.js';
import { randomToken } from './store.js';
import { HttpError } from './errors.js';
import { readCert, readClientCert, readClientCerts, readEnterprise, tabletSecrets, viewClientCert } from './certificates.js';
import { readProblems } from './compliance.js';
import { unique } from './profiles.js';
import { SCHEMA, ssidOk } from './schema.js';
import { readScripts } from './scripts.js';

const SECURITY = new Set(['open', 'wpa2', 'wpa3']);
const HOUR = 3600_000;
const IMAGES = SCHEMA.filter((f) => f.type === 'image').map((f) => f.key);
const IMAGE = /\.(png|jpe?g|webp|gif)$/i;
const bad = (message, params) => { throw new HttpError(400, message, { params }); };

/** Files, wifi networks, APNs, certificates and scripts that belong to a profile. */
export class Resources {
  constructor(store, devices) {
    Object.assign(this, { store, devices, busy: new Map() });
    for (const e of ['hello', 'applied']) devices.on(e, (id) => this.sync(id));
  }

  /** Validates what the browser sent; returns the values to store in the profile. */
  read({ files, wifi, apns, certs, clientCerts, scripts }, old = {}) {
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
      out.wifi = wifi.map((w) => {
        const { ssid, security, password, hidden } = w;
        if (!ssidOk(ssid)) bad('Invalid name of a wifi network');
        const before = old.wifi?.find((x) => x.ssid === ssid);
        if (security === 'enterprise') return readEnterprise(w, before);
        if (!SECURITY.has(security)) bad('Invalid security for wifi network {ssid}', { ssid });
        const pw = security === 'open' ? '' : password || (before?.security !== 'enterprise' && before?.password) || '';
        if (security !== 'open' && (typeof pw !== 'string' || !/^[\x20-\x7e]{8,63}$/.test(pw))) bad('The password of wifi network {ssid} must have 8 to 63 characters', { ssid });
        return { ssid, security, password: pw, hidden: hidden === true };
      });
      if (new Set(out.wifi.map((w) => w.ssid)).size !== out.wifi.length) bad('A wifi network is in the list twice');
    }
    if (apns !== undefined) out.apns = readApns(apns, old.apns);
    if (certs !== undefined) {
      if (!Array.isArray(certs) || certs.length > 20) bad('Invalid list of certificates');
      out.certs = [...new Map(certs.map((c) => old.certs?.find((o) => o.id === c.id) || readCert(c.data)).map((c) => [c.id, c])).values()];
    }
    if (clientCerts !== undefined) out.clientCerts = readClientCerts(clientCerts, old.clientCerts);
    if (scripts !== undefined) out.scripts = readScripts(this.store, scripts);
    return out;
  }

  /** Passwords never go back to the browser. */
  static view(p) {
    return {
      ...p,
      files: p.files || [],
      wifi: (p.wifi || []).map(({ password, ca, ...w }) => ({ ...w, passwordSet: !!password, ...(ca && { ca: { id: ca.id, subject: ca.subject, validTo: ca.validTo } }) })),
      apns: (p.apns || []).map(viewApn),
      certs: (p.certs || []).map(({ der, ...c }) => c),
      clientCerts: (p.clientCerts || []).map(viewClientCert),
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

  /** Client certificates by name; one of the tablet itself goes before one of a profile. */
  clientCerts(d, p = this.devices.merged(d)) {
    return unique([...(d.clientCerts || []), ...p.clientCerts], (c) => c.name);
  }

  /** The same for the browser. `own`: of the tablet itself. `missing`: a wifi network needs it, but the tablet does not have it. */
  clientCertView(d) {
    const p = this.devices.merged(d);
    const certs = this.clientCerts(d, p);
    const missing = new Set(p.wifi.map((w) => w.clientCert).filter((name) => name && !certs.some((c) => c.name === name)));
    return [...certs.map((c) => ({ ...viewClientCert(c), own: !!d.clientCerts?.includes(c) })), ...[...missing].map((name) => ({ name, missing: true }))];
  }

  /** Adds a certificate to one tablet, or replaces the one with the same name. */
  addClientCert(id, input) {
    const d = this.devices.get(id);
    const cert = readClientCert(input);
    const rest = (d.clientCerts || []).filter((c) => c.name !== cert.name);
    if (rest.length >= 20) bad('Invalid list of certificates');
    d.clientCerts = [...rest, cert];
    this.store.flush();
    this.devices.applied(id);
    return cert;
  }

  removeClientCert(id, name) {
    const d = this.devices.get(id);
    if (!d.clientCerts?.some((c) => c.name === name)) throw new HttpError(404, 'Certificate not found');
    d.clientCerts = d.clientCerts.filter((c) => c.name !== name);
    this.store.flush();
    this.devices.applied(id);
  }

  payload(id) {
    const d = this.devices.get(id);
    const p = this.devices.merged(d);
    const config = this.devices.config(d);
    const secrets = tabletSecrets(d, p.wifi, this.clientCerts(d, p));
    const { apns, problems } = tabletApns(d, p.apns);
    // The app looks for them under this name.
    const images = [...new Set(IMAGES.map((k) => config[k]).filter(Boolean))].map((fileId) => ({ fileId, path: `.tablora/${fileId}` }));
    return {
      certs: p.certs.map((c) => ({ id: c.id, der: c.der })),
      ...secrets, apns, problems: [...secrets.problems, ...problems],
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
    let r, missing = [];
    try {
      const { problems, ...want } = this.payload(id);
      missing = problems;
      r = await this.devices.send(id, 'sync', want, HOUR);
    } catch (e) {
      r = { problems: [{ msg: e.template || e.message, params: e.params }] };
    }
    const again = this.busy.get(id);
    this.busy.delete(id);
    if (!this.store.data.devices[id]) return;
    d.sync = { at: Date.now(), problems: readProblems([...missing, ...(Array.isArray(r?.problems) ? r.problems : [])]) };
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
