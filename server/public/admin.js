import { $, LANGUAGES, S, T, api, enc, esc, on, pickFile, profileNames, reload, run, size, t, toast, when } from './core.js';
import { box, field, homeAssistantPanel, names, select, serverPanel } from './connect.js';
import { profilePicker } from './picker.js';

const refetch = async () => { S.db = await api('GET', 'overview'); };
const local = /^(localhost|127\.|\[)/.test(location.hostname);

// ---------- users ----------
export function users(main) {
  const { db } = S;
  const sel = location.hash.split('/')[2];
  const u = db.users.find((x) => x.id === sel);
  if (sel && (u || sel === 'new')) {
    const v = u || { admin: false, permissions: ['control'], devices: 'all' };
    const box = (name, value, label, checked) => `<label class="check"><input type="checkbox" name="${name}" value="${esc(value)}" ${checked ? 'checked' : ''}><span>${esc(label)}</span></label>`;
    main.innerHTML = `<form class="card stack" id="uf"><h1>${u ? esc(u.username) : T('New user')}</h1>
      ${u ? '' : `<label><span>${T('User name')}</span><input name="username" required autocapitalize="none" autocomplete="off"></label>`}
      <label><span>${u ? T('New password (empty keeps the current one)') : T('Password, at least 8 characters')}</span><input type="password" name="password" minlength="8" autocomplete="new-password" ${u ? '' : 'required'}></label>
      ${u?.twofa ? box('reset2fa', '1', t('Turn off two-factor authentication (phone lost)'), false) : ''}
      ${box('admin', '1', t('Administrator: may do everything, including users, profiles and new tablets'), v.admin)}
      <fieldset id="rights" class="stack"><legend>${T('Permissions')}</legend>${Object.entries(db.permissions).map(([k, l]) => box('perm', k, t(l), v.permissions.includes(k))).join('')}</fieldset>
      <fieldset id="access" class="stack"><legend>${T('Tablets')}</legend>${box('all', '1', t('All tablets, future ones included'), v.devices === 'all')}<div id="each" class="stack">${db.devices.map((d) => box('dev', d.id, d.name, v.devices !== 'all' && v.devices.includes(d.id))).join('')}</div></fieldset>
      <div class="row"><button class="primary">${T('Save')}</button><a class="btn" href="#/users">${T('Cancel')}</a></div></form>`;
    const form = $('#uf');
    const sync = () => {
      $('#rights').hidden = $('#access').hidden = form.elements.admin.checked;
      $('#each').hidden = form.elements.all.checked;
    };
    form.addEventListener('change', sync);
    sync();
    on('#uf', 'submit', (f, e) => {
      e.preventDefault();
      const values = (n) => [...f.querySelectorAll(`[name=${n}]:checked`)].map((x) => x.value);
      const body = { admin: f.elements.admin.checked, permissions: values('perm'), devices: f.elements.all.checked ? 'all' : values('dev'), ...(f.password.value && { password: f.password.value }), ...(f.elements.reset2fa?.checked && { reset2fa: true }), ...(!u && { username: f.username.value }) };
      run($('.primary', f), async () => { await api(u ? 'PATCH' : 'POST', u ? `users/${u.id}` : 'users', body); await refetch(); location.hash = '#/users'; }, t('Saved'));
    });
    return;
  }
  const short = { control: 'Control', remote: 'Screen', files: 'Files', apps: 'Apps', config: 'Settings' };
  const names = (x) => (x.admin ? t('Everything') : x.permissions.length ? x.permissions.map((p) => t(short[p])).join(', ') : t('View only'));
  main.innerHTML = `<div class="stack"><div class="row between"><h1>${T('Users')}</h1><a class="btn" href="#/users/new">${T('New user')}</a></div>
    <section class="card scroll"><table><tr><th>${T('Name')}</th><th>${T('Permissions')}</th><th>${T('Tablets')}</th><th></th></tr>${db.users.map((x) => `<tr><td><a href="#/users/${x.id}">${esc(x.username)}</a></td><td>${esc(names(x))}</td>
      <td>${x.admin || x.devices === 'all' ? T('All') : esc(db.devices.filter((d) => x.devices.includes(d.id)).map((d) => d.name).join(', ')) || T('None')}</td><td>${x.id === db.me.id ? '' : `<button class="danger" data-d="${x.id}">${T('Delete')}</button>`}</td></tr>`).join('')}</table></section></div>`;
  on('[data-d]', 'click', (b) => confirm(t('Delete this user?')) && run(b, async () => { await api('DELETE', `users/${b.dataset.d}`); await reload(); }));
}

export function account(main) {
  const { me } = S.db;
  main.innerHTML = `<div class="stack"><form class="card stack narrow" id="pw"><h1>${esc(me.username)}</h1><h2>${T('Change password')}</h2><input type="text" name="u" value="${esc(me.username)}" autocomplete="username" hidden>
    <label><span>${T('Current password')}</span><input type="password" name="current" autocomplete="current-password" required></label>
    <label><span>${T('New password, at least 8 characters')}</span><input type="password" name="next" minlength="8" autocomplete="new-password" required></label><button class="primary">${T('Change')}</button></form><div id="tfa"></div></div>`;
  twofa($('#tfa'));
  on('#pw', 'submit', (f, e) => { e.preventDefault(); run($('button', f), async () => { await api('POST', 'me/password', { current: f.current.value, next: f.next.value }); f.reset(); }, t('Password changed')); });
}

export function auditLog(main) {
  main.innerHTML = `<div class="stack"><h1>${T('Log')}</h1><section class="card scroll" id="log"></section></div>`;
  run(null, async () => {
    const rows = await api('GET', 'audit');
    if ($('#log')) $('#log').innerHTML = `<table><tr><th>${T('Time')}</th><th>${T('Who')}</th><th>${T('What')}</th><th>${T('On what')}</th></tr>${rows.map((a) => `<tr><td>${esc(when(a.at))}</td><td>${esc(a.user)}</td><td>${T(a.action, a.params)}</td><td class="wrap">${esc(a.target)}</td></tr>`).join('')}</table>`;
  });
}

// ---------- add a tablet ----------
export function add(main) {
  const { db } = S;
  const agent = db.releases.some((r) => r.package === db.agentPackage && r.cert && !r.held);
  main.innerHTML = `<div class="stack"><h1>${T('Add tablet')}</h1>${agent ? '' : `<p class="note">${T('First upload the MDM app (dist\\tablora.apk). Without an APK no QR code can be made.')} <a href="#/apps">${T('Updates & apps')}</a></p>`}
    <form class="card stack" id="en"><div class="fields">
      <div><label for="e-server"><span>${T('Address of this server as the tablet sees it')}</span></label><input id="e-server" name="server" type="url" required value="${db.httpsUrl ? esc(db.httpsUrl) : local ? '' : esc(location.origin)}" placeholder="https://192.168.1.10:8443">${db.httpsUrl ? '' : `<small class="dim">${T('For an encrypted connection, first fill in the addresses under Settings.')}</small>`}</div>
      <div><label for="e-name"><span>${T('Name of the tablet')}</span></label><input id="e-name" name="name" maxlength="50" placeholder="${T('Living room')}"></div>
      <div><label><span>${T('Profiles')}</span></label><div id="picks"></div></div>
      <div><label for="e-uses"><span>${T('Number of tablets with this code')}</span></label><input id="e-uses" name="uses" type="number" min="1" max="500" value="1" required></div>
      <div><label for="e-hours"><span>${T('Valid for (hours)')}</span></label><input id="e-hours" name="hours" type="number" min="1" max="720" value="24" required></div>
      <div><label for="e-ssid"><span>${T('Wifi network (optional)')}</span></label><input id="e-ssid" name="ssid" maxlength="32" autocomplete="off"></div>
      <div><label for="e-wpw"><span>${T('Wifi password')}</span></label><input id="e-wpw" name="wpw" type="password" maxlength="63" autocomplete="off"></div>
      <label class="check"><input type="checkbox" name="hidden"><span>${T('Hidden network')}</span></label>
      <label class="check"><input type="checkbox" name="quoted"><span>${T('Network name in quotes (only if connecting to wifi fails)')}</span></label></div>
      <button class="primary">${T('Create QR code')}</button></form>
    <div id="result"></div>
    <div id="codes"></div></div>`;
  const show = (r) => {
    const steps = ['Reset the tablet to factory settings.', 'Tap the same empty spot on the first welcome screen 6 times. The QR scanner opens.', 'Scan this code and follow the steps. The app is loaded from this server.', 'Grant the last permissions that Tablora asks for on the tablet.'];
    $('#result').dataset.id = r.id;
    $('#result').innerHTML = `<section class="card stack"><h2>${esc(r.name)}</h2>${r.qr ? `<div class="qr"><img alt="${T('QR code for setting up a tablet')}" src="data:image/svg+xml,${enc(r.qr)}"><ol>${steps.map((x) => `<li>${T(x)}</li>`).join('')}</ol></div>
      ${r.wifiPassword ? `<p class="note">${T('This QR code contains your wifi password. Do not share it or take a picture of it.')}</p>` : ''}` : `<p class="note">${T('No QR code: upload the MDM app first. The code below does work over USB.')}</p>`}
      <details><summary>${T('Set up over USB instead')}</summary><p>${T('Reset the tablet without a Google account, turn on USB debugging and run this in the project folder:')}</p><pre>.\\scripts\\provision.ps1 -Server ${esc(r.server)} -Token ${esc(r.token)}${r.pin ? ` -Pin ${esc(r.pin)}` : ''}</pre></details></section>`;
    $('#result').scrollIntoView({ behavior: 'smooth' });
  };
  const codes = () => {
    const list = S.db.enrollments;
    $('#codes').innerHTML = list.length ? `<section class="card scroll"><h2>${T('Open codes')}</h2><table><tr><th>${T('Name')}</th><th>${T('Profiles')}</th><th>${T('Used')}</th><th>${T('Valid until')}</th><th></th></tr>${list.map((x) => `<tr><td>${esc(x.name)}</td><td>${esc(profileNames(x.profileIds))}</td><td>${T('{uses} of {max}', { uses: x.uses, max: x.maxUses })}</td><td>${esc(when(x.expiresAt))}</td><td>${x.canShow ? `<button data-show="${x.id}">${T('Show QR code')}</button>` : `<span class="small dim">${T('Cannot be shown again')}</span>`} <button class="danger" data-d="${x.id}">${T('Withdraw')}</button></td></tr>`).join('')}</table></section>` : '';
    on('[data-show]', 'click', (b) => run(b, async () => show(await api('GET', `enrollments/${b.dataset.show}`))));
    on('[data-d]', 'click', (b) => run(b, async () => {
      await api('DELETE', `enrollments/${b.dataset.d}`);
      if ($('#result').dataset.id === b.dataset.d) $('#result').innerHTML = '';
      await refetch();
      codes();
    }));
  };
  codes();
  const picked = profilePicker($('#picks'), ['default']);
  on('#en', 'submit', (f, e) => {
    e.preventDefault();
    const v = f.elements;
    run($('.primary', f), async () => {
      const r = await api('POST', 'enrollments', { server: v.server.value, name: v.name.value, profileIds: picked(), maxUses: +v.uses.value, hours: +v.hours.value, wifi: { ssid: v.ssid.value, password: v.wpw.value, hidden: v.hidden.checked, quoted: v.quoted.checked } });
      await refetch();
      codes();
      show(r);
    });
  });
}

// ---------- two-factor authentication ----------
export function twofa(el, must) {
  const active = S.db.me.twofa;
  el.innerHTML = `<form class="card stack narrow" id="tf"><h2>${T('Two-factor authentication')}</h2>
    <p>${active ? T('This is on. Logging in also needs a code from your authenticator app.') : `${must ? `${T('An administrator has made this mandatory.')} ` : ''}${T('Log in with your password and a code from an app on your phone, such as Google Authenticator or Aegis.')}`}</p>
    <label><span>${T('Password')}</span><input type="password" name="pw" autocomplete="current-password" required></label>
    ${active ? `<label><span>${T('Code from the app, or a recovery code')}</span><input name="code" autocomplete="one-time-code" required></label>` : ''}
    <button class="${active ? 'danger' : 'primary'}">${active ? T('Turn off') : T('Set up')}</button></form>`;
  const again = async () => { if (must) await S.nav.start(); else await reload(); };
  on('#tf', 'submit', (f, e) => {
    e.preventDefault();
    if (active) return run($('button', f), async () => { await api('POST', 'me/2fa/stop', { password: f.pw.value, code: f.code.value }); await again(); }, t('Two-factor authentication is off'));
    run($('button', f), async () => {
      const r = await api('POST', 'me/2fa/begin', { password: f.pw.value });
      el.innerHTML = `<form class="card stack narrow" id="tg"><h2>${T('Link your authenticator app')}</h2><div class="qr"><img alt="${T('QR code for your authenticator app')}" src="data:image/svg+xml,${enc(r.qr)}"></div>
        <p class="small dim">${T('Cannot scan? Type this key:')} <code>${esc(r.secret.match(/.{4}/g).join(' '))}</code></p>
        <label><span>${T('Code from the app')}</span><input name="code" inputmode="numeric" autocomplete="one-time-code" required></label><button class="primary">${T('Confirm')}</button></form>`;
      on('#tg', 'submit', (g, ev) => {
        ev.preventDefault();
        run($('button', g), async () => {
          const { recovery } = await api('POST', 'me/2fa/finish', { code: g.code.value });
          el.innerHTML = `<section class="card stack narrow"><h2>${T('Keep your recovery codes')}</h2><p>${T('They let you in when your phone is lost. Every code works once. You only see them now.')}</p>
            <pre>${recovery.map(esc).join('\n')}</pre><button class="primary" id="saved">${T('I have saved them')}</button></section>`;
          on('#saved', 'click', (b) => run(b, again));
        });
      });
    });
  });
}

// ---------- server settings ----------
export async function settingsPage(main) {
  main.innerHTML = `<p>${T('Loading')}</p>`;
  let s;
  try { s = await api('GET', 'settings'); } catch (e) { main.textContent = e.message; return; }
  if (S.renderedFor !== location.hash) return;
  const kept = T('Set; leave empty to keep it');
  const m = s.smtp, b = s.backup, st = s.backupStatus;
  const kind = (n) => (n.includes('-auto.') ? T('Automatic') : n.includes('-before-restore.') ? T('Before restore') : T('Manual'));
  main.innerHTML = `<div class="stack"><h1>${T('Settings')}</h1>
    <form class="card stack" id="s-gen"><h2>${T('General')}</h2><div class="fields">${select('language', 'Language of e-mails and names in Home Assistant', Object.entries(LANGUAGES), s.language)}</div>
      ${box('require2fa', 'Two-factor authentication mandatory for all users', s.require2fa)}
      <div class="row"><button class="primary">${T('Save')}</button><a class="btn" href="#/setup">${T('Open the setup again')}</a></div></form>
    <div id="s-net"></div><div id="s-ha"></div>

    <form class="card stack" id="s-mail"><h2>${T('E-mail alerts')}</h2>${box('enabled', 'E-mail alerts on', m.enabled)}<div class="fields">
      ${field('host', 'SMTP server', m.host, 'maxlength="253" placeholder="smtp.example.com" autocomplete="off"')}
      ${select('security', 'Security', [['starttls', t('STARTTLS (usually port 587)')], ['tls', t('TLS (usually port 465)')], ['none', t('None (only within your own network)')]], m.security)}
      ${field('port', 'Port', m.port, 'type="number" min="1" max="65535" required')}
      ${field('user', 'User name', m.user, 'autocomplete="off"')}
      ${field('password', 'Password', '', `type="password" autocomplete="new-password" placeholder="${m.passwordSet ? kept : ''}"`, 'Gmail and Outlook often need an app password')}
      ${field('from', 'Sender', m.from, 'type="email"')}
      ${field('to', 'Recipients', m.to.join(', '), 'placeholder="you@example.com"', 'Separated by commas')}</div>
      ${box('recovery', 'Also mail when a problem is over', m.recovery)}${box('insecure', 'Do not check the certificate of the mail server', m.insecure)}
      <div class="row"><button class="primary">${T('Save')}</button><button type="button" id="testmail">${T('Send test message')}</button></div>
      <p class="small dim">${T('What you get alerts about is set per profile or tablet, under E-mail alerts.')}${s.mail.lastSent ? ` ${T('Last sent: {time}.', { time: when(s.mail.lastSent) })}` : ''}</p>
      ${s.mail.lastError ? `<p class="note bad">${T('Sending failed: {reason}', { reason: s.mail.lastError })}. ${T('{count} message(s) wait for another attempt.', { count: s.mail.waiting })}</p>` : ''}</form>

    <form class="card stack" id="s-back"><h2>${T('Backup')}</h2>${box('enabled', 'Automatically every day', b.enabled)}<div class="fields">
      ${field('time', 'Time', b.time, 'type="time" required')}${field('keep', 'Number of automatic backups to keep', b.keep, 'type="number" min="1" max="365" required')}
      ${field('passphrase', 'Passphrase for new backups', '', `type="password" minlength="8" autocomplete="new-password" placeholder="${b.passphraseSet ? kept : T('Not encrypted')}"`, 'Keep it somewhere else: without this passphrase a backup cannot be restored.')}</div>
      ${b.passphraseSet ? box('clear', 'Turn off encryption', false) : `<p class="note">${T('Backups are not encrypted. They contain PINs, wifi passwords and keys of your tablets.')}</p>`}
      <div class="row"><button class="primary">${T('Save')}</button><button type="button" id="now">${T('Create a backup now')}</button><button type="button" id="up">${T('Upload and restore a backup')}</button><input type="file" id="bfile" accept=".backup" hidden></div>
      ${st.error ? `<p class="note bad">${T('The last automatic backup failed on {time}: {reason}', { time: when(st.failedAt), reason: t(st.error) })}</p>` : ''}
      ${s.backups.length ? `<div class="scroll"><table><tr><th>${T('Created')}</th><th>${T('Kind')}</th><th>${T('Size')}</th><th></th></tr>${s.backups.map((x) => `<tr><td>${esc(when(x.at))}</td><td>${kind(x.name)}</td><td>${size(x.size)}</td>
        <td><a href="/api/backups/${enc(x.name)}" download>${T('Download')}</a> <button type="button" data-restore="${esc(x.name)}">${T('Restore')}</button> <button type="button" class="danger" data-del="${esc(x.name)}">${T('Delete')}</button></td></tr>`).join('')}</table></div>` : `<p class="dim">${T('No backups yet.')}</p>`}</form></div>`;

  const save = (sel, read) => on(sel, 'submit', (f, e) => {
    e.preventDefault();
    run($('.primary', f), async () => { await api('PATCH', 'settings', read(f.elements)); await refetch(); await settingsPage(main); }, t('Saved'));
  });
  const readMail = (v) => ({ host: v.host.value.trim(), port: +v.port.value, security: v.security.value, insecure: v.insecure.checked, user: v.user.value.trim(), from: v.from.value.trim(), to: names(v.to.value), recovery: v.recovery.checked, ...(v.password.value && { password: v.password.value }) });
  save('#s-gen', (v) => ({ language: v.language.value, require2fa: v.require2fa.checked }));
  const done = async () => { await refetch(); await settingsPage(main); };
  serverPanel($('#s-net'), s, { done });
  homeAssistantPanel($('#s-ha'), s, { done });
  save('#s-mail', (v) => ({ smtp: { enabled: v.enabled.checked, ...readMail(v) } }));
  save('#s-back', (v) => ({ backup: { enabled: v.enabled.checked, time: v.time.value, keep: +v.keep.value, ...(v.clear?.checked ? { passphrase: '' } : v.passphrase.value && { passphrase: v.passphrase.value }) } }));
  on('#testmail', 'click', (x) => run(x, () => api('POST', 'settings/testmail', readMail($('#s-mail').elements)), t('Test message sent')));
  on('#now', 'click', (x) => run(x, async () => { await api('POST', 'backups'); await settingsPage(main); }, t('Backup created')));
  on('[data-del]', 'click', (x) => confirm(t('Delete this backup?')) && run(x, async () => { await api('DELETE', `backups/${enc(x.dataset.del)}`); await settingsPage(main); }));

  /** Only asks for a passphrase when the server says it is needed. */
  const restore = (x, call) => {
    if (!confirm(t('Everything on the server is replaced by the backup, users and settings included. The current state is saved first. Continue?'))) return;
    run(x, async () => {
      try { await call(''); } catch (e) {
        if (!e.needPassphrase) throw e;
        const pw = prompt(t('Passphrase of this backup'));
        if (!pw) return;
        await call(pw);
      }
      S.nav.login();
      toast(t('Backup restored. Log in again with an account from the backup.'));
    });
  };
  on('[data-restore]', 'click', (x) => restore(x, (passphrase) => api('POST', `backups/${enc(x.dataset.restore)}/restore`, { passphrase })));
  on('#up', 'click', () => pickFile('#bfile'));
  on('#bfile', 'change', (f) => f.files[0] && restore($('#up'), (pw) => api('PUT', 'restore', f.files[0], { 'X-Passphrase': enc(pw) })));
}
