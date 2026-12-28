import { $, S, T, act, api, enc, esc, may, on, profileNames, reload, run, send, size, t, toast, when } from './core.js';
import { charts } from './charts.js';
import { profilePicker } from './picker.js';
import { configFields, defaults, openInvalid, readConfig } from './fields.js';

const current = () => S.db.devices.find((d) => d.id === location.hash.split('/')[2]);
/** Names for commands in the queue. */
const COMMANDS = { message: 'Show message', loadUrl: 'Open page', clearWebData: 'Clear website data', relock: 'Lock again', volume: 'Volume', brightness: 'Brightness', 'apps.uninstall': 'Uninstall app', install: 'Install app', reboot: 'Restart', wipe: 'Factory reset' };

const note = (html, bad) => `<p class="note ${bad ? 'bad' : ''}">${html}</p>`;
export function headHtml(d) {
  const { db } = S;
  const up = d.online;
  return `<div class="row between"><h1><span class="dot ${up ? 'on' : ''}"></span>${esc(d.name)}</h1>
  <span class="dim">${up ? T('Online') : T('Offline, last seen {time}', { time: when(d.lastSeen) })}</span></div>
  ${d.install ? note(T(d.install.msg, d.install.params)) : ''}
  ${d.alerts.map((a) => note(`${T(a.msg ?? a.text, a.params)} (${T('since {time}', { time: when(a.at) })})`, true)).join('')}
  ${d.compliance?.length ? note(`${T('Not compliant:')} ${d.compliance.map((c) => T(c.msg, c.params)).join('; ')}${up && may('config') ? ` <button data-sync>${T('Check again')}</button>` : ''}`, true) : ''}
  ${d.queue.map((q) => note(`${T('In the queue:')} ${T(COMMANDS[q.action] || q.action)}${q.package ? ` ${esc(q.package)}` : ''}, ${esc(q.by)}, ${esc(when(q.at))} <button data-cancel="${esc(q.id)}">${T('Cancel')}</button>`)).join('')}
  ${up && d.state.motionError ? note(`${T('Motion detection does not work:')} ${T(d.state.motionError)}`) : ''}
  ${up && d.state.proximityError ? note(`${T('Turning the screen on by proximity does not work:')} ${T(d.state.proximityError)}`) : ''}
  ${up && d.secure === false && db.me.admin && db.httpsUrl ? note(`${T('This tablet still uses unencrypted http.')} <button data-move>${T('Move to https')}</button>`) : ''}
  ${up && !d.info.deviceOwner ? note(T('The app is not Device Owner. Kiosk mode and silent updates do not fully work now.')) : ''}
  ${up && !d.info.remote ? note(T('The accessibility service is off, so the remote screen does not work. Turn it on in the Android settings under Accessibility, or from the admin menu after unlocking.')) : ''}
  ${up && d.state.setupDone === false ? note(T('Permissions still have to be granted on the tablet. Kiosk mode starts after that.')) : ''}
  ${up && d.state.unlocked ? note(`${T('The kiosk was unlocked on the tablet with the PIN.')} ${may('config') ? `<button data-relock>${T('Lock again')}</button>` : ''}`) : ''}`;
}

export const statusHtml = (d) => {
  const s = d.state, i = d.info;
  const yes = (v) => (v ? t('Yes') : t('No'));
  const free = (a, b) => b && t('{free} of {total}', { free: size(a), total: size(b) });
  const rows = [
    ['Battery', s.battery != null && `${s.battery}%${s.charging ? `, ${t('charging')}` : ''}`],
    ['Screen', s.screen != null && (s.screen ? t('On') : t('Off'))],
    ['Kiosk', s.locked != null && (s.locked ? t('Locked') : t('Not locked'))],
    ['Motion', d.config?.motionEnabled && !s.motionError && yes(s.motion)], ['Proximity', d.config?.proximityWake && !s.proximityError && yes(s.near)],
    ['Proximity sensor', i.proximity != null && (i.proximity ? t('Present') : t('Not present'))], ['Connection', d.secure != null && (d.secure ? t('Encrypted (https)') : t('Unencrypted (http)'))],
    ['Page', s.currentUrl], ['IP address', s.ip], ['Wifi', s.wifiRssi > -127 && s.wifiRssi && `${s.wifiRssi} dBm`],
    ['Free storage', free(s.storageFree, s.storageTotal)], ['Free memory', free(s.ramFree, s.ramTotal)],
    ['Device', `${i.manufacturer || ''} ${i.model || ''}`.trim()], ['Android', i.android], ['Security patch', i.patch], ['Android update', s.pendingUpdate && t('Waiting since {time}', { time: when(s.pendingUpdate) })],
    ['WebView', i.webview], ['MDM app', i.versionName], ['Compliance', d.compliance && (d.compliance.length ? t('Not compliant') : t('Compliant'))],
    ['Profile items checked', d.sync && when(d.sync.at)],
  ];
  return `<dl>${rows.filter((r) => r[1]).map(([k, v]) => `<dt>${T(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
    ${d.update && may('apps') ? `<p><button data-update="${d.update.id}">${T('Update to {version}', { version: d.update.versionName })}</button></p>` : ''}`;
};

export function device(main, wanted) {
  const d = current();
  if (!d) { main.innerHTML = `<p>${T('This tablet no longer exists.')}</p>`; return; }
  const tabs = {
    overview: ['Overview', null, tabOverview], screen: ['Screen', 'remote', tabScreen], files: ['Files', 'files', tabFiles],
    apps: ['Apps', 'apps', tabApps], diagnostics: ['Diagnostics', null, tabDiagnostics], settings: ['Settings', 'config', tabConfig],
  };
  const usable = Object.entries(tabs).filter(([, [, need]]) => !need || may(need));
  const tab = usable.some(([k]) => k === wanted) ? wanted : 'overview';
  main.innerHTML = `<div id="head">${headHtml(d)}</div>
    <div class="tabs">${usable.map(([k, [label]]) => `<a href="#/device/${d.id}/${k}" class="${k === tab ? 'on' : ''}">${T(label)}</a>`).join('')}</div>
    <div id="tab" class="stack"></div>`;
  $('#head').addEventListener('click', (e) => {
    const b = e.target;
    if ('move' in b.dataset) run(b, () => api('POST', `devices/${d.id}/move`), t('The tablet is moving'));
    if ('relock' in b.dataset) run(b, () => act(d.id, 'relock'), t('Locked'));
    if ('sync' in b.dataset) run(b, () => api('POST', `devices/${d.id}/sync`), t('Checked'));
    if (b.dataset.cancel) run(b, () => api('DELETE', `devices/${d.id}/queue/${b.dataset.cancel}`), t('Cancelled'));
  });
  tabs[tab][2]($('#tab'), d);
}

function tabOverview(el, d) {
  el.innerHTML = `<div class="grid"><section class="card"><h2>${T('Status')}</h2><div id="status">${statusHtml(d)}</div></section>
    ${may('control') ? `<section class="card stack"><h2>${T('Control')}</h2>
      <div class="row"><button data-a="screen" data-args='{"on":true}'>${T('Screen on')}</button><button data-a="screen" data-args='{"on":false}'>${T('Screen off')}</button>
      <button data-a="home">${T('To start screen')}</button><button data-a="reload">${T('Reload page')}</button></div>
      <label><span>${T('Brightness')}</span><input type="range" min="0" max="100" value="${esc(d.state.brightness ?? 50)}" data-r="brightness"></label>
      <label><span>${T('Volume')}</span><input type="range" min="0" max="100" value="${esc(d.state.volume ?? 50)}" data-r="volume"></label>
      <button class="danger" id="reboot">${T('Restart tablet')}</button></section>
    <section class="card stack"><h2>${T('Message')}</h2><label><span>${T('Text')}</span><input id="msg" maxlength="1000"></label>
      <div class="row"><button data-m="message">${T('Show')}</button><button data-m="speak">${T('Speak')}</button></div></section>` : ''}</div>`;
  on('[data-a]', 'click', (b) => run(b, () => act(d.id, b.dataset.a, JSON.parse(b.dataset.args || '{}'))));
  on('[data-r]', 'change', (r) => run(null, () => act(d.id, r.dataset.r, { value: +r.value })));
  on('[data-m]', 'click', (b) => run(b, () => act(d.id, b.dataset.m, { text: $('#msg').value }), t('Sent')));
  on('#reboot', 'click', (b) => confirm(t('Restart {name} now?', { name: d.name })) && run(b, () => act(d.id, 'reboot'), t('Tablet is restarting')));
  on('#status', 'click', (_, e) => {
    const id = e.target.dataset.update;
    if (id) run(e.target, () => api('POST', `devices/${d.id}/install/${id}`), t('Update sent'));
  });
}

// ---------- remote screen ----------
export const watch = () => send({ type: 'watch', device: location.hash.split('/')[2] });

export async function drawFrame(buf) {
  const c = $('#screen');
  if (!c) return;
  const img = await createImageBitmap(new Blob([buf], { type: 'image/jpeg' }));
  if (c.width !== img.width || c.height !== img.height) { c.width = img.width; c.height = img.height; }
  c.getContext('2d').drawImage(img, 0, 0);
  img.close();
}

function tabScreen(el, d) {
  el.innerHTML = `<div class="row"><button data-k="back">${T('Back key')}</button><button data-k="home">${T('Home key')}</button><button data-k="recents">${T('Recent apps')}</button>
      <button id="wake">${T('Screen on')}</button><span class="dim small">${T('Click, drag or hold. You can type once a text field on the tablet is active.')}</span></div>
    <canvas id="screen" tabindex="0" width="1280" height="800" aria-label="${T('Screen of {name}', { name: d.name })}"></canvas>`;
  watch();
  on('[data-k]', 'click', (b) => send({ type: 'input.key', args: { key: b.dataset.k } }));
  on('#wake', 'click', (b) => run(b, () => act(d.id, 'screen', { on: true })));
  const c = $('#screen');
  let pts = null, t0 = 0;
  const pos = (e) => {
    const r = c.getBoundingClientRect();
    const clamp = (v) => Math.min(1, Math.max(0, v));
    return [clamp((e.clientX - r.left) / r.width), clamp((e.clientY - r.top) / r.height)];
  };
  c.addEventListener('pointerdown', (e) => { c.setPointerCapture(e.pointerId); c.focus(); pts = [pos(e)]; t0 = e.timeStamp; });
  c.addEventListener('pointermove', (e) => pts && pts.length < 200 && pts.push(pos(e)));
  c.addEventListener('pointercancel', () => (pts = null));
  c.addEventListener('pointerup', (e) => {
    if (!pts) return;
    pts.push(pos(e));
    const [a, b] = [pts[0], pts.at(-1)];
    const ms = Math.round(e.timeStamp - t0);
    const moved = pts.some((p) => Math.hypot(p[0] - a[0], p[1] - a[1]) > 0.01);
    if (!moved && ms < 350) send({ type: 'input.tap', args: { x: b[0], y: b[1] } });
    else send({ type: 'input.path', args: { points: moved ? pts : [a], ms: Math.min(5000, Math.max(80, ms)) } });
    pts = null;
  });
  c.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const k = { Enter: 'enter', Backspace: 'backspace', Delete: 'delete', Tab: 'tab', Escape: 'back', ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }[e.key];
    if (k) send({ type: 'input.key', args: { key: k } });
    else if ([...e.key].length === 1) send({ type: 'input.text', args: { text: e.key } });
    else return;
    e.preventDefault();
  });
  c.addEventListener('paste', (e) => send({ type: 'input.text', args: { text: e.clipboardData.getData('text') } }));
}

// ---------- files ----------
function tabFiles(el, d) {
  let path = '';
  el.innerHTML = `<section class="card"><div class="row between"><div id="crumbs" class="row"></div>
    <div class="row"><button id="mkdir">${T('New folder')}</button><button id="up" class="primary">${T('Upload file')}</button><input type="file" id="file" multiple hidden></div></div>
    <div class="scroll" id="files"></div></section>`;
  const join = (n) => (path ? `${path}/${n}` : n);
  const go = (p) => run(null, async () => {
    const { data } = await act(d.id, 'fs.list', { path: p });
    path = p;
    if (!$('#files')) return;
    const parts = p ? p.split('/') : [];
    $('#crumbs').innerHTML = [t('Storage'), ...parts].map((n, i) => `<button class="link" data-p="${esc(parts.slice(0, i).join('/'))}">${esc(n)}</button>`).join('<span class="dim">/</span>');
    $('#files').innerHTML = data.length ? `<table><tr><th>${T('Name')}</th><th>${T('Size')}</th><th>${T('Changed')}</th><th></th></tr>${data.map((f) => `<tr data-n="${esc(f.name)}">
      <td>${f.dir ? `<button class="link" data-p="${esc(join(f.name))}">${esc(f.name)}/</button>` : esc(f.name)}</td><td>${f.dir ? '' : size(f.size)}</td><td>${esc(when(f.modified))}</td>
      <td>${f.dir ? '' : `<a class="btn small" download href="/api/devices/${d.id}/file?path=${enc(join(f.name))}">${T('Download')}</a> `}<button data-f="rename">${T('Rename')}</button> <button data-f="delete" class="danger">${T('Delete')}</button></td></tr>`).join('')}</table>`
      : `<p class="dim">${T('This folder is empty.')}</p>`;
  });
  el.addEventListener('click', (e) => {
    const { p, f } = e.target.dataset;
    if (p !== undefined) return go(p);
    if (!f) return;
    const name = e.target.closest('tr').dataset.n;
    if (f === 'delete' && confirm(t('Permanently delete {name} from the tablet?', { name }))) run(e.target, async () => { await act(d.id, 'fs.delete', { path: join(name) }); await go(path); });
    if (f === 'rename') {
      const to = prompt(t('New name'), name);
      if (to && to !== name) run(e.target, async () => { await act(d.id, 'fs.rename', { path: join(name), to: join(to) }); await go(path); });
    }
  });
  on('#mkdir', 'click', (b) => {
    const n = prompt(t('Name of the folder'));
    if (n) run(b, async () => { await act(d.id, 'fs.mkdir', { path: join(n) }); await go(path); });
  });
  on('#up', 'click', () => $('#file').click());
  on('#file', 'change', (inp) => run($('#up'), async () => {
    for (const f of inp.files) {
      toast(t('Uploading {name}', { name: f.name }));
      await api('PUT', `devices/${d.id}/file?path=${enc(join(f.name))}`, f);
    }
    inp.value = '';
    await go(path);
  }, t('Upload finished')));
  go('');
}

// ---------- apps on the tablet ----------
function tabApps(el, d) {
  el.innerHTML = `<section class="card scroll" id="apps"><p class="dim">${T('Loading')}</p></section>`;
  const load = () => run(null, async () => {
    const { data } = await act(d.id, 'apps.list');
    if (!$('#apps')) return;
    $('#apps').innerHTML = `<table><tr><th>${T('App')}</th><th>${T('Package')}</th><th>${T('Version')}</th><th></th></tr>${data.sort((a, b) => a.label.localeCompare(b.label)).map((a) => `<tr data-pkg="${esc(a.package)}">
      <td>${esc(a.label)}${a.hidden ? ` <span class="dim small">${T('Hidden')}</span>` : ''}</td><td class="small">${esc(a.package)}</td><td>${esc(a.version)}</td>
      <td><button data-x="open">${T('Open')}</button> ${a.system || a.package === S.db.agentPackage ? '' : `<button data-x="uninstall" class="danger">${T('Delete')}</button>`}</td></tr>`).join('')}</table>`;
  });
  el.addEventListener('click', (e) => {
    const { x } = e.target.dataset;
    if (!x) return;
    const p = e.target.closest('tr').dataset.pkg;
    if (x === 'open') run(e.target, () => act(d.id, 'apps.open', { package: p }), t('App opened'));
    else if (confirm(t('Uninstall {name} from the tablet?', { name: p }))) run(e.target, () => act(d.id, 'apps.uninstall', { package: p }).then(() => setTimeout(load, 2000)), t('Uninstalling'));
  });
  load();
}

// ---------- diagnostics ----------
function tabDiagnostics(el, d) {
  el.innerHTML = `${may('config') ? `<section class="card stack"><div class="row between"><h2>${T('Diagnostics')}</h2><div class="row"><button class="primary" id="diag">${T('Run diagnostics')}</button><button id="save" hidden>${T('Download report')}</button></div></div><div id="report"><p class="dim">${T('Checks the connection, permissions, storage and recent errors on the tablet.')}</p></div></section>` : ''}
    <section class="card stack"><h2>${T('Past week')}</h2><div id="history"><p class="dim">${T('Loading')}</p></div></section>`;
  run(null, async () => {
    const rows = await api('GET', `devices/${d.id}/history`);
    if ($('#history')) charts($('#history'), rows);
  });
  let report;
  on('#diag', 'click', (b) => run(b, async () => {
    const { data } = await act(d.id, 'diagnostics');
    report = data;
    if (!$('#report')) return;
    $('#save').hidden = false;
    $('#report').innerHTML = `<table class="top"><tr><th>${T('Check')}</th><th>${T('Result')}</th></tr>${data.checks.map((c) => `<tr><td>${T(c.name)}</td><td class="wrap ${c.ok ? '' : 'bad'}">${c.ok ? T('OK') : T('Problem')}${c.detail ? `: ${T(c.detail)}` : ''}</td></tr>`).join('')}</table>
      <dl class="spaced">${Object.entries(data.facts).map(([k, v]) => `<dt>${T(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl>
      ${data.exits.length ? `<h2>${T('Recent stops of the app')}</h2><table class="top"><tr><th>${T('Time')}</th><th>${T('Reason')}</th></tr>${data.exits.map((x) => `<tr><td>${esc(when(x.at))}</td><td class="wrap">${esc(x.reason)}</td></tr>`).join('')}</table>` : ''}
      <details><summary>${T('Log of the app')}</summary><pre class="log">${esc(data.log)}</pre></details>`;
  }));
  on('#save', 'click', () => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ name: d.name, info: d.info, state: d.state, compliance: d.compliance, ...report }, null, 2)], { type: 'application/json' }));
    a.download = `tablora-${d.name.replace(/[^\w-]+/g, '-')}-diagnostics.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  });
}

// ---------- settings of one tablet ----------
function tabConfig(el, d) {
  const { db } = S;
  const base = { ...defaults(), ...d.base };
  // Settings where the order of the profiles matters.
  const value = (id, k) => JSON.stringify(db.profiles.find((p) => p.id === id)?.config[k]);
  const clash = db.schema.filter((f) => !Array.isArray(f.def) && new Set(d.from[f.key]?.map((id) => value(id, f.key))).size > 1);
  const own = Object.keys(d.overrides).filter((k) => k !== 'pin').length;
  const danger = (id, label, help) => `<div><button class="danger" id="${id}">${T(label)}</button> <span class="dim small">${help ? T(help) : ''}</span></div>`;
  el.innerHTML = `<form class="stack" id="cfg"><section class="card fields"><div><label for="f-name"><span>${T('Name')}</span></label><input id="f-name" name="name" value="${esc(d.name)}" required maxlength="60"></div>
      <div><label><span>${T('Profiles')}</span></label><div id="picks"></div>
      ${clash.length ? `<details class="small"><summary>${T('{count} setting(s) differ between the profiles', { count: clash.length })}</summary>${clash.map((f) => `<div>${T(f.label)}: ${esc(profileNames(d.from[f.key]))}</div>`).join('')}</details>` : ''}
      <small class="dim">${own ? T('{count} setting(s) differ from the profiles.', { count: own }) : T('This tablet follows its profiles.')} ${T('Changes below apply to this tablet only.')}</small></div></section>
      ${configFields(d.config, { base, from: d.from })}
      <div class="row sticky"><button class="primary">${T('Save')}</button>${own ? `<button type="button" id="follow">${T('Return everything to the profiles')}</button>` : ''}</div></form>
    <section class="card stack"><h2>${T('Management')}</h2>
      <div><button id="clear">${T('Clear website data')}</button> <span class="dim small">${T('You then have to log in to Home Assistant again.')}</span></div>
      ${db.me.admin ? danger('release', 'Give up Device Owner', 'After this you can simply uninstall the app. Undoing it requires setting up again.')
        + danger('del', 'Remove tablet from Tablora') + danger('wipe', 'Factory reset', 'Erases everything on the tablet. Afterwards you can set it up again with a QR code.') : ''}</section>`;
  const form = $('#cfg');
  openInvalid(form);
  // Send changed fields only, so simultaneous changes by someone else are kept.
  const before = readConfig(form);
  profilePicker($('#picks'), d.profileIds, (profileIds) => run(null, async () => {
    try {
      await api('PATCH', `devices/${d.id}`, { profileIds });
    } finally {
      await reload(); // also after a refusal, to show the real list again
    }
  }, t('Profiles changed')));
  on('#cfg', 'submit', (f, e) => {
    e.preventDefault();
    const now = readConfig(f);
    const config = Object.fromEntries(Object.entries(now).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k])));
    run($('.primary', f), async () => { await api('PATCH', `devices/${d.id}`, { name: f.elements.name.value, config }); await reload(); }, d.online ? t('Saved') : t('Saved, will be applied once the tablet is online'));
  });
  on('#follow', 'click', (b) => confirm(t('Drop all deviations of this tablet? The PIN stays the same.')) && run(b, async () => {
    await api('PATCH', `devices/${d.id}`, { config: { ...base, pin: d.config.pin } });
    await reload();
  }, t('The tablet follows its profiles')));
  on('#clear', 'click', (b) => confirm(t('Clear cookies and website data on the tablet?')) && run(b, () => act(d.id, 'clearWebData'), t('Cleared')));
  on('#release', 'click', (b) => confirm(t('Give up Device Owner? Kiosk mode and silent updates will stop.')) && run(b, () => act(d.id, 'releaseOwner'), t('Device Owner was given up')));
  on('#del', 'click', (b) => confirm(t('Remove {name} from Tablora? The app stays on the tablet.', { name: d.name })) && run(b, async () => { await api('DELETE', `devices/${d.id}`); location.hash = '#/'; }));
  on('#wipe', 'click', (b) => {
    const typed = prompt(t('Everything on this tablet will be erased permanently. Type "{name}" to confirm.', { name: d.name }));
    if (typed === null) return;
    if (typed !== d.name) return toast(t('The name does not match; nothing was erased'));
    run(b, () => act(d.id, 'wipe'), t('The tablet is being erased'));
  });
}
