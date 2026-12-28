import { $, LANGUAGES, S, T, act, api, byName, esc, language, languageSelect, may, on, profileNames, reload, root, run, send, setLanguage, t, toast, when } from './core.js';
import { device, drawFrame, headHtml, statusHtml, watch } from './device.js';
import { account, add, auditLog, settingsPage, twofa, users } from './admin.js';
import { profiles } from './profiles.js';
import { setupAccount, setupSteps } from './setup.js';
import { releases, rolloutsHtml } from './releases.js';

const pickLanguage = (sel) => on(sel, 'change', (s) => run(null, async () => {
  await setLanguage(s.value);
  if (S.db) S.db.me = await api('PATCH', 'me', { language: s.value });
  S.db ? render() : S.nav.home ? S.nav.home() : login();
}));

function login() {
  S.ws?.close();
  S.db = null;
  root.innerHTML = `<form class="card login stack"><div class="row between"><h1>Tablora</h1><div>${languageSelect('lang')}</div></div>
    <label><span>${T('User name')}</span><input name="user" autocomplete="username" autocapitalize="none" autofocus required></label>
    <label><span>${T('Password')}</span><input type="password" name="pw" autocomplete="current-password" required></label>
    <label id="code" hidden><span>${T('Code from your authenticator app, or a recovery code')}</span><input name="code" autocomplete="one-time-code" autocapitalize="none"></label>
    <button class="primary">${T('Log in')}</button></form>`;
  pickLanguage('#lang');
  on('form', 'submit', (f, e) => {
    e.preventDefault();
    run($('button', f), async () => {
      try {
        await api('POST', 'login', { username: f.user.value, password: f.pw.value, code: f.code.value.trim() });
      } catch (err) {
        if (!err.needCode) throw err;
        const first = $('#code').hidden;
        $('#code').hidden = false;
        f.code.value = '';
        setTimeout(() => f.code.focus());
        if (!first) throw err;
        return;
      }
      await start();
    });
  });
}

async function start() {
  S.db = await api('GET', 'overview');
  const mine = S.db.me.language;
  if (mine && mine !== language) await setLanguage(mine);
  if (!S.db.mustSetup2fa) connect();
  render();
}

function connect() {
  if (S.ws && S.ws.readyState <= 1) return;
  const sock = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/api/ws`);
  S.ws = sock;
  sock.binaryType = 'arraybuffer';
  sock.onopen = () => { if (S.renderedFor.endsWith('/screen')) watch(); };
  sock.onmessage = (e) => {
    if (typeof e.data !== 'string') return drawFrame(e.data);
    const m = JSON.parse(e.data);
    if (m.type === 'error') return toast(t(m.message, m.params));
    if (!S.db) return;
    if (m.type === 'rollouts') {
      S.db.rollouts = m.rollouts;
      if ($('#rollouts')) $('#rollouts').innerHTML = rolloutsHtml();
      return;
    }
    S.db.devices = S.db.devices.filter((d) => d.id !== (m.id || m.device.id));
    if (m.device) S.db.devices.push(m.device);
    refresh();
  };
  sock.onclose = () => {
    if (S.db && S.ws === sock) setTimeout(() => S.db && start().catch(() => {}), 1500);
  };
}

/** Live updates must not overwrite forms, the file list or the remote screen. */
function refresh() {
  if (S.db.setup) return;
  const [, page, id, tab = 'overview'] = location.hash.split('/');
  if (page === 'device') {
    const d = S.db.devices.find((x) => x.id === id);
    if (!d) return render();
    if ($('#head')) $('#head').innerHTML = headHtml(d);
    if (tab === 'overview' && $('#status')) $('#status').innerHTML = statusHtml(d);
  } else if (page === 'compliance' || (!page && !root.querySelector('[data-sel]:checked'))) render();
}

const PAGES = { apps: releases, account, compliance: compliancePage };
const ADMIN_PAGES = { setup: setupSteps, add, profiles, users, log: auditLog, settings: settingsPage };

function render() {
  const { db } = S;
  if (!db) return;
  if (db.setup && !db.mustSetup2fa) return setupSteps();
  const out = () => on('#logout', 'click', () => run(null, async () => { await api('POST', 'logout'); login(); }));
  if (db.mustSetup2fa) {
    root.innerHTML = `<header><strong>Tablora</strong><span class="spacer"></span><button id="logout">${T('Log out')}</button></header><main></main>`;
    out();
    return twofa($('main'), true);
  }
  const [, page = '', , tab = 'overview'] = location.hash.split('/');
  if (S.renderedFor.endsWith('/screen')) send({ type: 'unwatch' });
  S.renderedFor = location.hash;
  const link = (h, label) => `<a href="#/${h}" class="${page === h || (page === 'device' && !h) ? 'on' : ''}">${T(label)}</a>`;
  const { admin } = db.me;
  root.innerHTML = `<header><strong>Tablora</strong><nav>${link('', 'Tablets')}${link('compliance', 'Compliance')}${may('apps') ? link('apps', 'Updates & apps') : ''}${admin ? link('profiles', 'Profiles') + link('add', 'Add tablet') + link('users', 'Users') + link('log', 'Log') + link('settings', 'Settings') : ''}${link('account', 'Account')}</nav>
    <span class="tools">${languageSelect('lang')}<span class="dim small">${esc(db.me.username)}</span><button id="logout">${T('Log out')}</button></span></header><main></main>`;
  out();
  pickLanguage('#lang');
  const main = $('main');
  if (page === 'device') device(main, tab);
  else if (page === 'apps' && !may('apps')) list(main);
  else (PAGES[page] || (admin && ADMIN_PAGES[page]) || list)(main);
}

/** A profile that is added gets the highest priority. */
const setProfile = async (d, how, id) => {
  const rest = d.profileIds.filter((x) => x !== id);
  if (d.profileIds.includes(id) !== (how === 'add')) await api('PATCH', `devices/${d.id}`, { profileIds: how === 'add' ? [id, ...rest] : rest });
};

function list(main) {
  const { db } = S;
  const ds = byName(db.devices);
  const agent = db.releases.filter((r) => r.package === db.agentPackage && !r.held).sort((a, b) => b.versionCode - a.versionCode)[0];
  const bulk = [
    ...(may('control') ? [['reload', t('Reload page')], ['screenOn', t('Screen on')], ['screenOff', t('Screen off')], ['message', t('Show message')], ['speak', t('Speak text')], ['reboot', t('Restart')]] : []),
    ...(may('apps') && agent ? [['update', t('Update MDM app to {version}', { version: agent.versionName })]] : []),
    ...(may('config') ? ['add', 'drop'].flatMap((k) => db.profiles.map((p) => [`${k}:${p.id}`, t(k === 'add' ? 'Add profile: {name}' : 'Remove profile: {name}', { name: p.name })])) : []),
  ];
  const choose = bulk.length && ds.length > 1;
  const stateText = (d) => (d.online ? `${d.state.battery ?? '?'}%${d.state.charging ? `, ${t('charging')}` : ''}, ${d.state.screen ? t('screen on') : t('screen off')}` : t('Offline, last seen {time}', { time: when(d.lastSeen) }));
  main.innerHTML = ds.length ? `${choose ? `<div class="row bulk"><label class="check"><input type="checkbox" id="all"><span>${T('All')}</span></label>
      <select id="bulk" aria-label="${T('Action for selection')}">${bulk.map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`).join('')}</select><button id="do">${T('Run on selection')}</button></div>` : ''}
    <div class="grid">${ds.map((d) => `<div class="card tile">${choose ? `<input type="checkbox" data-sel="${d.id}" aria-label="${T('Select {name}', { name: d.name })}">` : ''}<a href="#/device/${d.id}">
      <div><span class="dot ${d.online ? 'on' : ''}"></span><strong>${esc(d.name)}</strong></div>
      <div class="dim">${esc(d.info.manufacturer)} ${esc(d.info.model)}</div>
      <div class="small">${esc(stateText(d))}</div>
      <div class="small dim">${T('Profiles: {names}', { names: profileNames(d.profileIds) })}</div>
      ${d.alerts.map((a) => `<div class="small bad">${T(a.msg ?? a.text, a.params)}</div>`).join('')}
      ${d.compliance?.length ? `<div class="small bad">${T('Not compliant: {count} problem(s)', { count: d.compliance.length })}</div>` : ''}
      ${d.queue.length ? `<div class="small">${T('{count} command(s) in the queue', { count: d.queue.length })}</div>` : ''}
      <div class="small">${d.update ? T('Update {version} available', { version: d.update.versionName }) : ''}</div></a></div>`).join('')}</div>`
    : `<div class="card"><h2>${T('No tablets')}</h2>${db.me.admin ? `<p>${T('Create a QR code to set up a tablet after a factory reset.')}</p><a class="btn" href="#/add">${T('Add tablet')}</a>` : `<p>${T('Ask an administrator to give you access to a tablet.')}</p>`}</div>`;
  on('#all', 'change', (c) => root.querySelectorAll('[data-sel]').forEach((x) => (x.checked = c.checked)));
  on('#do', 'click', (b) => {
    const sel = ds.filter((d) => $(`[data-sel="${d.id}"]`)?.checked);
    if (!sel.length) return toast(t('Select one or more tablets first'));
    const k = $('#bulk').value;
    let text;
    if ((k === 'message' || k === 'speak') && !(text = prompt(t('Text')))) return;
    if ((k === 'reboot' || k === 'update') && !confirm(`${$('#bulk').selectedOptions[0].text}: ${sel.map((d) => d.name).join(', ')}?`)) return;
    const one = (d) => k === 'screenOn' || k === 'screenOff' ? act(d.id, 'screen', { on: k === 'screenOn' })
      : k === 'update' ? api('POST', `devices/${d.id}/install/${agent.id}`)
        : /^(add|drop):/.test(k) ? setProfile(d, ...k.split(':')) : act(d.id, k, { text });
    run(b, async () => {
      const res = await Promise.allSettled(sel.map(one));
      await reload();
      const bad = res.flatMap((x, i) => (x.status === 'rejected' ? [`${sel[i].name}: ${x.reason.message}`] : []));
      if (bad.length) throw new Error(bad.join('; '));
    }, t('Done on {count} tablet(s)', { count: sel.length }));
  });
}

function compliancePage(main) {
  const ds = byName(S.db.devices);
  const wrong = ds.filter((d) => d.compliance?.length).length;
  const status = (d) => (!d.compliance ? T('Not checked') : d.compliance.length ? d.compliance.map((c) => `<div class="bad">${T(c.msg, c.params)}</div>`).join('') : T('Compliant'));
  main.innerHTML = `<div class="stack"><h1>${T('Compliance')}</h1>
    <p class="dim">${T('Every tablet is compared with the rules in its profiles, under Compliance.')} ${wrong ? T('{count} of {total} tablets are not compliant.', { count: wrong, total: ds.length }) : ''}</p>
    <section class="card scroll">${ds.length ? `<table class="top"><tr><th>${T('Tablet')}</th><th>${T('Profiles')}</th><th>${T('Result')}</th><th>${T('Last seen')}</th></tr>${ds.map((d) => `<tr><td><a href="#/device/${d.id}">${esc(d.name)}</a></td><td class="wrap">${esc(profileNames(d.profileIds))}</td><td class="wrap">${status(d)}</td><td>${d.online ? T('Online') : esc(when(d.lastSeen))}</td></tr>`).join('')}</table>` : `<p class="dim">${T('No tablets')}</p>`}</section></div>`;
}

S.nav = { render, login, start, pickLanguage, home: null };
addEventListener('hashchange', render);
await setLanguage(Object.hasOwn(LANGUAGES, localStorage.getItem('language')) ? localStorage.getItem('language') : 'en');
const { needed, allowed } = await api('GET', 'setup').catch(() => ({}));
if (needed) setupAccount(allowed);
else start().catch(() => S.db || login());
