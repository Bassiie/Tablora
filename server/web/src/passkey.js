import { api } from './api.js';
import { t } from './i18n.js';

const decode = (s) => Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
const encode = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const known = (list = []) => list.map((c) => ({ ...c, id: decode(c.id) }));

/** Browsers refuse passkeys for an IP address, over http and with a certificate that they do not trust. */
export const canPasskey = () => window.isSecureContext && !!window.PublicKeyCredential && !/^[\d.]+$|^\[/.test(window.location.hostname);

/** Runs the dialog of the browser. */
async function dialog(open) {
  try {
    return await open();
  } catch (e) {
    if (e.name === 'InvalidStateError') throw new Error(t('This device already has a passkey for your account'));
    if (e.name === 'NotAllowedError' || e.name === 'AbortError') throw new Error(t('The passkey was not used. Try again, or use your password'));
    if (e.name === 'SecurityError') throw new Error(t('The browser does not allow passkeys on this address. The certificate has to be trusted'));
    throw e;
  }
}

/** Signs with a passkey. `options` is the address that gives the challenge. */
export async function usePasskey(options) {
  const o = await api('POST', options);
  const c = await dialog(() => navigator.credentials.get({ publicKey: { ...o, challenge: decode(o.challenge), allowCredentials: known(o.allowCredentials) } }));
  const { clientDataJSON, authenticatorData, signature } = c.response;
  return { id: c.id, response: { clientDataJSON: encode(clientDataJSON), authenticatorData: encode(authenticatorData), signature: encode(signature) } };
}

export async function createPasskey(name) {
  const o = await api('POST', 'me/passkeys/options');
  const c = await dialog(() => navigator.credentials.create({ publicKey: { ...o, challenge: decode(o.challenge), user: { ...o.user, id: decode(o.user.id) }, excludeCredentials: known(o.excludeCredentials) } }));
  const { response: r } = c;
  return api('POST', 'me/passkeys', { name, credential: { id: c.id, response: { clientDataJSON: encode(r.clientDataJSON), authenticatorData: encode(r.getAuthenticatorData()), publicKey: encode(r.getPublicKey()) } } });
}
