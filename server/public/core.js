/** Shared state and helpers for all pages. */
export const S = { db: null, ws: null, renderedFor: '', nav: {} };
export const root = document.querySelector('#app');
export const $ = (s, el = document) => el.querySelector(s);
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const enc = encodeURIComponent;

// ---------- languages: the English text is the key, see i18n/*.json ----------
export const LANGUAGES = { en: 'English', nl: 'Nederlands', de: 'Deutsch', fr: 'Français', es: 'Español' };
let words = {};
export let language = 'en';
export async function setLanguage(code) {
  const next = Object.hasOwn(LANGUAGES, code) ? code : 'en';
  words = next === 'en' ? {} : await (await fetch(`/i18n/${next}.json`)).json();
  language = next;
  document.documentElement.lang = next;
  localStorage.setItem('language', next);
}
const look = (s) => (Object.hasOwn(words, s) ? words[s] : s);
/** Translates and fills in {name}; {$name} is itself translated first. */
export const t = (text, params = {}) => look(String(text ?? '')).replace(/\{(\$?\w+)\}/g, (all, k) => (params[k] === undefined ? all : k[0] === '$' ? look(String(params[k])) : String(params[k])));
/** The same, safe to put in HTML. */
export const T = (text, params) => esc(t(text, params));
export const languageSelect = (id) => `<select id="${id}" aria-label="${T('Language')}">${Object.entries(LANGUAGES).map(([k, v]) => `<option value="${k}" ${k === language ? 'selected' : ''}>${v}</option>`).join('')}</select>`;

const locale = () => (language === 'en' ? 'en-GB' : language);
export const when = (at) => (at ? new Date(at).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : t('never'));
export const day = (at) => new Date(at).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric' });
export const size = (n) => {
  if (n == null) return '';
  const u = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < 4) { n /= 1000; i++; }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
};

export function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.remove('show'), 4000);
}

/** Sends a file and shows how far it is; fetch cannot report that. The bar is outside the page, so it stays when the page is drawn again. */
function upload(method, url, file, headers) {
  const el = document.createElement('div');
  el.className = 'upload';
  el.innerHTML = '<span class="spinner"></span><div><span role="status"></span><progress max="1"></progress></div><span class="percent"></span>';
  const [text, bar, percent] = [$('[role=status]', el), $('progress', el), $('.percent', el)];
  const name = file.name || '';
  text.textContent = bar.ariaLabel = t('Uploading {name}', { name });
  $('#uploads').append(el);
  const stay = (e) => e.preventDefault(); // the browser asks before leaving the page
  addEventListener('beforeunload', stay);
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open(method, url);
    for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
    x.upload.addEventListener('progress', (e) => {
      if (!e.lengthComputable) return;
      bar.value = e.loaded / e.total;
      percent.textContent = `${Math.floor((e.loaded / e.total) * 100)}%`;
    });
    // Everything is sent; the server (or a proxy in between) is still working on it.
    x.upload.addEventListener('load', () => {
      bar.removeAttribute('value');
      percent.textContent = '';
      text.textContent = bar.ariaLabel = t('Processing {name}', { name });
    });
    x.addEventListener('load', () => resolve(new Response(x.response, { status: x.status })));
    x.addEventListener('error', () => reject(new Error(t('The upload failed. Check the connection and try again.'))));
    x.addEventListener('abort', () => reject(new Error(t('The upload failed. Check the connection and try again.'))));
    x.send(file);
  }).finally(() => {
    removeEventListener('beforeunload', stay);
    el.remove();
  });
}

export async function api(method, url, body, headers) {
  const raw = body instanceof Blob;
  const all = { 'X-MDM': '1', ...(body && !raw && { 'Content-Type': 'application/json' }), ...headers };
  const res = raw ? await upload(method, `/api/${url}`, body, all) : await fetch(`/api/${url}`, { method, headers: all, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && url !== 'login') { S.nav.login(); throw new Error(t('Log in again')); }
  if (!res.ok) throw Object.assign(new Error(data.msg ? t(data.msg, data.params) : t('Error {status}', { status: res.status })), data);
  return data;
}

/** Runs a click: button disabled meanwhile, errors on screen. `ok` is a text that is already translated. */
export async function run(el, fn, ok) {
  if (el) el.disabled = true;
  try {
    const r = await fn();
    if (r?.queued) toast(t('The tablet is offline. The command is in the queue and runs once it connects.'));
    else if (ok) toast(ok);
  } catch (e) {
    toast(e.message);
  } finally {
    if (el) el.disabled = false;
  }
}
/** The server queues commands for an offline tablet if they still make sense later. */
export const act = (id, action, args) => api('POST', `devices/${id}/actions/${action}?queue=1`, args || {});
export const on = (sel, ev, fn) => root.querySelectorAll(sel).forEach((el) => el.addEventListener(ev, (e) => fn(el, e)));
/** Emptied first, so that choosing the same file again after an error counts as a change. */
export const pickFile = (sel) => { const el = $(sel); el.value = ''; el.click(); };
export const send = (m) => S.ws?.readyState === 1 && S.ws.send(JSON.stringify(m));
export const may = (p) => S.db.me.admin || S.db.me.permissions.includes(p);
export const profileNames = (ids) => ids.map((id) => S.db.profiles.find((p) => p.id === id)?.name).filter(Boolean).join(', ');
export const profileOptions = (sel) => S.db.profiles.map((p) => `<option value="${esc(p.id)}" ${p.id === sel ? 'selected' : ''}>${esc(p.name)}</option>`).join('');
export const byName = (list) => [...list].sort((a, b) => a.name.localeCompare(b.name));
export const reload = async () => { S.db = await api('GET', 'overview'); S.nav.render(); };
