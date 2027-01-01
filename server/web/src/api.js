import { useState } from 'react';
import { server } from './base.js';
import { t } from './i18n.js';
import { canPasskey, usePasskey } from './passkey.js';
import { ask, askText, getState, newId, OTHER, setState, toast } from './store.js';

/** Sends a file and shows how far it is; fetch cannot report that. */
function upload(method, url, file, headers) {
  const id = newId();
  const show = (patch) => setState(({ uploads }) => ({ uploads: uploads.map((u) => (u.id === id ? { ...u, ...patch } : u)) }));
  setState(({ uploads }) => ({ uploads: [...uploads, { id, name: file.name || '', progress: null, processing: false }] }));
  const stay = (e) => e.preventDefault(); // the browser asks before leaving the page
  window.addEventListener('beforeunload', stay);
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, url);
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    x.upload.addEventListener('progress', (e) => e.lengthComputable && show({ progress: (e.loaded / e.total) * 100 }));
    // Everything is sent; the server (or a proxy in between) is still working on it.
    x.upload.addEventListener('load', () => show({ progress: null, processing: true }));
    x.addEventListener('load', () => resolve(new Response(x.response, { status: x.status })));
    for (const ev of ['error', 'abort']) x.addEventListener(ev, () => reject(new Error(t('The upload failed. Check the connection and try again.'))));
    x.send(file);
  }).finally(() => {
    window.removeEventListener('beforeunload', stay);
    setState(({ uploads }) => ({ uploads: uploads.filter((u) => u.id !== id) }));
  });
}

/** Name of the channel between windows, see fromProvider in session.js. */
export const CONFIRM = 'tablora-confirm';

/** Logs in again at the OpenID Connect provider, in another window, so that nothing on this page is lost. */
async function confirmAtProvider() {
  // Opened right away: later the browser no longer sees that the user asked for it.
  const other = window.open('about:blank', '_blank', 'width=520,height=720');
  if (!other) throw new Error(t('The browser blocked the window for logging in. Allow pop-ups for this address and try again'));
  other.opener = null; // the page of the provider has nothing to do with this one
  const channel = new BroadcastChannel(CONFIRM);
  try {
    const answer = new Promise((resolve) => { channel.onmessage = (e) => resolve(e.data); });
    other.location = (await api('POST', 'me/confirm/oidc')).url;
    const waiting = ask(t('Log in again in the other window. This continues by itself.'), { action: null });
    const { error } = await Promise.race([answer, waiting.then(() => ({ error: { msg: 'Not done, because it was not confirmed' } }))]);
    setState(({ dialog }) => ({ dialog: { ...dialog, open: false } }));
    if (error) throw Object.assign(new Error(t(error.msg, error.params)), error);
  } catch (e) {
    other.close();
    throw e;
  } finally {
    channel.close();
  }
}

let confirming = null;
/** Asks for the password, once for everything that waits for it, and again if it was wrong. */
const confirmIdentity = (twofa) => (confirming ??= (async () => {
  const { me, provider } = getState().db || {};
  if (me && !me.hasPassword) {
    if (!(await ask(t('Confirm that it is you by logging in again with {name}.', { name: provider }), { action: t('Continue') }))) throw new Error(t('Not done, because it was not confirmed'));
    return confirmAtProvider();
  }
  const text = twofa ? t('Confirm that it is you with your password or a code from your authenticator app.') : t('Confirm that it is you with your password.');
  const passkey = canPasskey() && !!getState().db?.me.passkeys?.includes(window.location.hostname);
  const linked = !passkey && provider && me?.provider && t('Use {name}', { name: provider });
  for (let error = ''; ;) {
    const secret = await askText(`${error}${text}`, { type: 'password', action: t('Confirm'), other: passkey ? t('Use a passkey') : linked });
    if (!secret) throw new Error(t('Not done, because it was not confirmed'));
    try {
      if (secret === OTHER && linked) return await confirmAtProvider();
      return await api('POST', 'me/confirm', secret === OTHER ? { passkey: await usePasskey('me/confirm/options') } : { secret });
    } catch (e) {
      if (getState().phase === 'login' || (!e.msg && secret !== OTHER)) throw e;
      error = `${e.message}. `;
    }
  }
})().finally(() => { confirming = null; }));

/** Before a download or an upload: those cannot ask halfway. */
export const confirmFirst = () => api('GET', 'me/recent');

/** The organization that was filled in on this browser when logging in. Only that needs it: after that the server knows it from the session. */
export const organization = {
  get: () => localStorage.getItem('organization') || '',
  set: (v) => (v ? localStorage.setItem('organization', v) : localStorage.removeItem('organization')),
};
const chosen = (url) => {
  if (!/^(login|setup)\b/.test(url)) return '';
  const { join, organizations } = getState();
  return join ? join.id : organizations ? organization.get() : ''; // a link says for which organization it is
};

let touched = Date.now();
if (typeof window !== 'undefined') for (const event of ['pointerdown', 'keydown', 'wheel', 'touchmove']) window.addEventListener(event, () => { touched = Date.now(); }, { passive: true, capture: true });
/** Whether somebody is busy on this page. The server does not count what the page asks by itself as activity. */
export const isBusy = () => Date.now() - touched < 60_000;

export async function api(method, url, body, headers) {
  const raw = body instanceof Blob;
  const org = chosen(url);
  const all = { 'X-MDM': '1', ...(!isBusy() && { 'X-Idle': '1' }), ...(org && { 'X-Organization': encodeURIComponent(org) }), ...(body && !raw && { 'Content-Type': 'application/json' }), ...headers };
  const res = raw ? await upload(method, server(url), body, all) : await fetch(server(url), { method, headers: all, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !url.startsWith('login')) {
    setState({ phase: 'login', db: null });
    throw new Error(t('Log in again'));
  }
  if (data.needConfirm) {
    await confirmIdentity(data.twofa);
    return api(method, url, body, headers);
  }
  if (!res.ok) throw Object.assign(new Error(data.msg ? t(data.msg, data.params) : t('Error {status}', { status: res.status })), data);
  return data;
}

/** The server queues commands for an offline tablet if they still make sense later. */
export const act = (id, action, args) => api('POST', `devices/${id}/actions/${action}?queue=1`, args || {});

let asked = 0, shown = 0;
/** Fetches everything again, after a change. An answer that is overtaken by a newer one is not shown. */
export const reload = async () => {
  const n = ++asked;
  const db = await api('GET', 'overview');
  if (n > shown && getState().db) {
    shown = n;
    setState({ db });
  }
  return db;
};

/** Runs a click and shows the result. `ok` is a text that is already translated; so is `queued` in the answer, if it is a text. */
export async function run(fn, ok) {
  setState(({ toast: old }) => (old?.severity === 'error' ? { toast: { ...old, open: false } } : {})); // no longer applies
  try {
    const r = await fn();
    if (r?.queued) toast(typeof r.queued === 'string' ? r.queued : t('The tablet is offline. The command is in the queue and runs once it connects.'));
    else if (ok) toast(ok, 'success');
  } catch (e) {
    toast(e.message, 'error');
  }
}

/** The same for one button or form: also tells whether it is busy. */
export function useRun() {
  const [busy, setBusy] = useState(false);
  return [busy, async (fn, ok) => {
    setBusy(true);
    await run(fn, ok);
    setBusy(false);
  }];
}
