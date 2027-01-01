import { CONFIRM, api, isBusy, organization, reload } from './api.js';
import { base, server } from './base.js';
import { LANGUAGES, setLanguage, t } from './i18n.js';
import { getState, setDb, setState, toast } from './store.js';

let socket = null;
let watching = null; // { device, video }: the tablet of which the remote screen is open
let onFrame = null;

export const send = (m) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(m));

/** Shows the screen of a tablet; `draw` gets everything it sends, which is only video if this browser can show it. Returns a function that stops it. */
export function watchScreen(device, video, draw) {
  watching = { device, video };
  onFrame = draw;
  send({ type: 'watch', ...watching });
  return () => {
    if (onFrame !== draw) return;
    watching = onFrame = null;
    send({ type: 'unwatch' });
  };
}

/** Another decoder starts, which needs a complete image. */
export const watchAgain = () => send({ type: 'watch.again' });

/** The video turned out not to work here. */
export function imagesOnly() {
  if (!watching) return;
  watching.video = false;
  send({ type: 'watch.images' });
}

function receive(m) {
  if (m.type === 'error') return toast(t(m.message, m.params), 'error');
  if (m.type === 'changed') return reload().catch(() => {}); // the next change or page tries again
  if (m.type === 'appSources') return setDb({ appSources: m.appSources, releases: m.releases });
  if (m.type === 'rollouts') return setDb({ rollouts: m.rollouts });
  if (m.type === 'workflows') return setDb({ workflows: m.workflows });
  if (m.type === 'groups') return setDb({ groups: m.groups });
  if (m.type === 'located') return setDb((db) => ({ located: { ...db.located, [m.tablet]: Date.now() } })); // the page of the tablet fetches it
  if (m.type === 'used') return setDb((db) => ({ used: { ...db.used, [m.tablet]: Date.now() } })); // the same
  if (m.type === 'logged') return setDb((db) => ({ logged: { ...db.logged, [m.tablet]: Date.now() } })); // the same
  const id = m.id || m.device.id;
  setDb((db) => ({ devices: [...db.devices.filter((d) => d.id !== id), ...(m.device ? [m.device] : [])] }));
}

function connect() {
  if (socket && socket.readyState <= WebSocket.OPEN) return;
  const sock = new WebSocket(`${window.location.origin.replace(/^http/, 'ws')}${server('ws')}`);
  socket = sock;
  sock.binaryType = 'arraybuffer';
  sock.onopen = () => watching && send({ type: 'watch', ...watching });
  sock.onmessage = (e) => (typeof e.data === 'string' ? receive(JSON.parse(e.data)) : onFrame?.(e.data));
  sock.onclose = () => { if (socket === sock) setTimeout(again, 1500); };
}

/** Keeps trying after the connection was lost, until it works or the session turns out to be over. */
const again = () => getState().db && start().catch(() => setTimeout(again, 3000));

/** After logging in: fetches everything and opens the connection for live updates. */
export async function start() {
  const db = await api('GET', 'overview');
  // Every organization has an address of its own, so that two of them can be open at the same time.
  const only = !db.organization && db.places?.length === 1 && db.places[0].path;
  const to = only || db.organization?.path;
  if (!base && to) return moveTo(to);
  const mine = db.me.language;
  if (mine && mine !== getState().language) await setLanguage(mine);
  setState({ db, phase: 'app' });
  if (!db.mustSetup2fa) connect();
}

/** Opens the same page at another address, and never comes back to this one. */
async function moveTo(path) {
  window.location.replace(`${path}/${window.location.hash}`);
  await new Promise(() => {});
}

/** After filling in who you are. With several organizations each has its own address. */
export async function entered() {
  const { organizations, join } = getState();
  const name = !base && organizations && organization.get();
  if (name) return moveTo(`/o/${encodeURIComponent(name)}`);
  if (!organizations && !join) return start();
  window.location.reload(); // what the browser allows (the map) can be different after logging in
  await new Promise(() => {});
}

export function toLogin() {
  const old = socket;
  socket = null;
  old?.close();
  setState({ phase: 'login', db: null });
}
export const logout = async () => { await api('POST', 'logout'); toLogin(); };

export async function chooseLanguage(code) {
  await setLanguage(code);
  if (getState().db) {
    await api('PATCH', 'me', { language: code });
    setDb((db) => ({ me: { ...db.me, language: code } })); // the rest can be different in this organization
  }
}

/**
 * Back from the OpenID Connect provider. The server tells once how it went; nothing of that is in the address, which anybody can make.
 * Confirming happens in a window of its own, which tells the first one.
 */
async function fromProvider() {
  const result = await api('GET', 'login/oidc/result');
  const from = sessionStorage.getItem('from');
  sessionStorage.removeItem('from');
  if (from && result.purpose !== 'confirm') { // started at the address of an organization; that page shows the rest
    sessionStorage.setItem('result', JSON.stringify(result));
    return moveTo(from);
  }
  return showResult(result);
}

async function showResult({ purpose, error }) {
  if (purpose === 'confirm') {
    const channel = new BroadcastChannel(CONFIRM);
    channel.postMessage({ error });
    channel.close();
    window.close();
    if (!error) toast(t('Confirmed. You can close this window.'), 'success');
  }
  window.history.replaceState(null, '', (purpose === 'link' && '#/account') || (!error && sessionStorage.getItem('back')) || '#/');
  sessionStorage.removeItem('back');
  if (purpose === 'login' && !error && !base && organization.get()) return entered();
  if (error) toast(t(error.msg, error.params), 'error');
  else if (purpose === 'link') toast(t('The account is linked'), 'success');
}

/** Opens the page of the provider. */
export async function toProvider(from) {
  const { url } = await api('POST', from);
  if (base && from !== 'me/confirm/oidc') sessionStorage.setItem('from', base);
  else sessionStorage.removeItem('from');
  if (from === 'login/oidc') sessionStorage.setItem('back', window.location.hash);
  window.location.assign(url);
}

/** Decides what to show first: the setup of a new server, the login page or the app. */
export async function boot() {
  // Otherwise somebody who only types or reads for a while would be logged out.
  setInterval(() => { if (getState().db && isBusy()) api('POST', 'me/active').catch(() => {}); }, 60_000);
  const known = localStorage.getItem('language');
  await setLanguage(Object.hasOwn(LANGUAGES, known) ? known : 'en');
  const { needed, allowed, organizations = false, logo = null } = await api('GET', 'setup').catch(() => ({}));
  setState({ organizations, logo });
  if (window.location.hash === '#/oidc') {
    const result = base && JSON.parse(sessionStorage.getItem('result'));
    sessionStorage.removeItem('result');
    await (result ? showResult(result) : fromProvider()).catch(() => {});
  }
  const [, id, code] = /^#\/join\/(\w+)\/([\w-]+)$/.exec(window.location.hash) || [];
  if (code) return setState({ phase: 'join', join: { id, code } });
  const [, org, invite] = /^#\/welcome\/(\w+)\/([\w-]+)$/.exec(window.location.hash) || [];
  if (invite) return setState({ phase: 'welcome', join: { id: org === '0' ? '' : org, code: invite } });
  if (needed) return setState({ phase: 'setup', setupAllowed: allowed });
  await start().catch(() => getState().db || setState({ phase: 'login' }));
}
