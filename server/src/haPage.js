import crypto from 'node:crypto';
import { LANGUAGES, translate } from './i18n.js';

const MAX_FORM = 10_000;
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const STYLE = 'body{font:16px/1.5 Roboto,system-ui,sans-serif;background:#f3f5f4;color:#1c1f1e;margin:0}main{max-width:460px;margin:8vh auto;padding:24px;background:#fff;border:1px solid #dde2e0;border-radius:8px}h1{font-size:1.4rem;margin:0 0 12px}h2{font-size:1.1rem;margin:28px 0 8px}label{display:block;margin:12px 0}input:not([type=checkbox]){display:block;width:100%;box-sizing:border-box;font:inherit;padding:8px;border:1px solid #9aa5a1;border-radius:6px}button{font:inherit;font-weight:600;color:#fff;background:#0b6b57;border:0;border-radius:6px;padding:9px 18px}.bad{color:#a3231b}';

/** The page of a server that is not in use: how it is doing, and taking over. It tells nothing about the tablets or the other server. */
export async function page(ha, req, res, send) {
  const wanted = String(req.headers['accept-language'] || '').split(',').map((x) => x.trim().slice(0, 2).toLowerCase());
  const language = wanted.find((l) => LANGUAGES.includes(l)) || 'en';
  const msg = (text, params) => escape(translate(language, text, params));
  const [url] = req.url.split('?');
  let error = '';
  let done = false;
  if (req.method === 'POST' && url === '/takeover') {
    try {
      if (!req.socket.encrypted) throw Object.assign(new Error(), { template: 'Open this page over https' });
      const form = await read(req);
      const user = await ha.authenticate(req.socket.remoteAddress, { user: form.get('user') || '', password: form.get('password') || '', code: (form.get('code') || '').trim() });
      console.log(`"${user}" lets this server take over`);
      await ha.takeOver({ force: form.has('force') });
      done = true;
    } catch (e) {
      if (!e.template) console.error(e);
      error = e.template ? msg(e.template, e.params) : msg('Taking over failed. The log of this server has the reason');
    }
  } else if (req.method !== 'GET' || url !== '/') return send(req.method === 'GET' ? 404 : 405, 'Not found', 'text/plain');

  const v = ha.view();
  const ago = (at) => msg('{count} seconds ago', { count: Math.round((Date.now() - at) / 1000) });
  const lines = done ? [msg('This server is active now.')] : [
    v.held ? `<b class="bad">${msg(v.held)}</b>` : msg('Another server is in use. This one keeps a copy of the data and can take over.'),
    ...(v.role === 'standby' ? [`${msg('Last contact with the active server:')} ${v.contact ? ago(v.contact) : msg('never')}`, `${msg('Data up to date:')} ${v.syncedAt ? ago(v.syncedAt) : msg('never')}`] : []),
    ...(v.missing ? [msg('{count} file(s) still have to be copied', { count: v.missing })] : []),
    ...(v.fileError ? [`<span class="bad">${msg('Copying the data failed ({reason})', { reason: v.fileError })}</span>`] : []),
    ...(v.problem ? [`<span class="bad">${msg(v.problem.msg, v.problem.params)}</span>`] : []),
    ...(v.role === 'standby' ? [v.automatic ? msg('Takes over by itself after {count} seconds without contact.', { count: v.automatic }) : msg('Only takes over when somebody decides that.')] : []),
    ...(v.obstacle ? [msg(v.obstacle.msg, v.obstacle.params)] : []),
  ];
  const nonce = crypto.randomBytes(16).toString('base64');
  const field = (label, name, type, extra) => `<label>${msg(label)}<input name="${name}" type="${type}" ${extra}></label>`;
  const form = done || v.obstacle ? '' : !req.socket.encrypted ? `<p>${msg('Open this page over https to take over.')}</p>` : `
<h2>${msg('Take over')}</h2><p>${msg('Log in as an administrator of this server. If the other server can be reached, it hands over everything and stops.')}</p>
<form method="post" action="/takeover">${field('User name', 'user', 'text', 'required autocomplete="username" autocapitalize="none"')}${field('Password', 'password', 'password', 'required autocomplete="current-password"')}${field('Code from your authenticator app, if you use one', 'code', 'text', 'autocomplete="one-time-code"')}
<label><input name="force" type="checkbox"> ${msg('The other server is off, or cut off from the tablets. Also take over if it cannot be reached.')}</label><button>${msg('Take over')}</button></form>`;
  res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`);
  res.setHeader('Referrer-Policy', 'no-referrer');
  send(done ? 200 : error ? 409 : 503, `<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Tablora</title><style nonce="${nonce}">${STYLE}</style><main><h1>${msg(v.role === 'standby' ? 'Tablora: standby server' : 'Tablora: not in use')}</h1>${error && `<p class="bad" role="alert">${error}</p>`}${lines.map((l) => `<p>${l}</p>`).join('')}${done ? `<p><a href="/">${msg('Log in')}</a></p>` : form}</main></html>`, 'text/html; charset=utf-8');
}

async function read(req) {
  let text = '';
  for await (const c of req.setEncoding('utf8')) {
    text += c;
    if (text.length > MAX_FORM) throw Object.assign(new Error(), { template: 'Too large' });
  }
  return new URLSearchParams(text);
}
