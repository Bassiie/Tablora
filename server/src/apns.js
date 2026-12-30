import { HttpError } from './errors.js';

const TYPES = new Set(['default', 'mms', 'supl', 'dun', 'ims', 'xcap', 'ia']);
const PROTOCOLS = new Set(['ip', 'ipv6', 'ipv4v6']);
const AUTH = new Set(['none', 'pap', 'chap', 'papchap']);
const text = (v, max) => typeof v === 'string' && v.length <= max && !/[\0-\x1f\x7f]/.test(v);
const host = (v) => typeof v === 'string' && /^([a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?|[0-9a-f:]*:[0-9a-f:.]*)?$/i.test(v);
const port = (v) => v === '' || (Number.isInteger(Number(v)) && Number(v) > 0 && Number(v) < 65536);
const url = (v) => { try { return v === '' || (text(v, 500) && /^https?:$/.test(new URL(v).protocol)); } catch { return false; } };

/** The APNs of a profile, by name. An empty password keeps the old one. Errors never contain anything secret. */
export function readApns(list, old = []) {
  if (!Array.isArray(list) || list.length > 20) throw new HttpError(400, 'Invalid list of APNs');
  const out = list.map((a) => {
    const { name, apn, mcc, mnc, types, protocol = 'ipv4v6', roaming = protocol, auth = 'none', user = '', password = '', proxy = '', proxyPort = '', mmsc = '', mmsProxy = '', mmsPort = '' } = a || {};
    if (!text(name, 60) || !name.trim()) throw new HttpError(400, 'Give every APN a name');
    const fail = (message) => { throw new HttpError(400, message, { params: { name: name.trim() } }); };
    if (typeof apn !== 'string' || !/^[\w][\w.-]{0,99}$/.test(apn)) fail('APN {name}: fill in the APN, such as internet.example.com');
    if (!/^\d{3}$/.test(mcc) || !/^\d{2,3}$/.test(mnc)) fail('APN {name}: the MCC has 3 digits and the MNC 2 or 3');
    if (!Array.isArray(types) || !types.length || !types.every((x) => TYPES.has(x))) fail('APN {name}: choose what it is for');
    if (!PROTOCOLS.has(protocol) || !PROTOCOLS.has(roaming) || !AUTH.has(auth)) fail('APN {name}: invalid protocol or login');
    if (!text(user, 100) || !text(password, 100)) fail('APN {name}: the user name or password is too long or has invalid characters');
    const mms = types.includes('mms');
    if (!host(proxy) || !port(proxyPort) || (mms && (!host(mmsProxy) || !port(mmsPort) || !url(mmsc)))) fail('APN {name}: the proxy or the address for MMS is invalid');
    const login = auth !== 'none';
    return {
      name: name.trim(), apn, mcc: String(mcc), mnc: String(mnc), types: [...TYPES].filter((x) => types.includes(x)), protocol, roaming, auth,
      user: login ? user : '', password: login ? password || old.find((x) => x.name === name.trim())?.password || '' : '',
      proxy, proxyPort: proxy && proxyPort ? Number(proxyPort) : '', mmsc: mms ? mmsc : '', mmsProxy: mms ? mmsProxy : '', mmsPort: mms && mmsProxy && mmsPort ? Number(mmsPort) : '',
    };
  });
  if (new Set(out.map((a) => a.name)).size !== out.length) throw new HttpError(400, 'Two APNs have the same name');
  // Android only uses these APNs once they are there, so without one for internet a tablet would have no mobile data at all.
  const operator = (a) => a.mcc + a.mnc;
  for (const a of out) if (!out.some((x) => operator(x) === operator(a) && x.types.includes('default'))) throw new HttpError(400, 'APN {name}: also add one for internet with the same MCC and MNC, because Android then uses no others', { params: { name: a.name } });
  return out;
}

export const viewApn = ({ password, ...a }) => ({ ...a, passwordSet: !!password });

/** What a tablet gets; an app that does not know APNs ignores them. */
export const tabletApns = (d, apns) => ({
  apns: apns.map(({ mcc, mnc, ...a }) => ({ ...a, operator: mcc + mnc })),
  problems: apns.length && !d.info.features?.includes('apn') ? [{ msg: 'The MDM app is too old for APNs. Update the app.' }] : [],
});
