import { $, S, T, api, esc, run, t, toast, when } from './core.js';

/** Forms for the address, the certificate and Home Assistant; used on the setup page and under Settings. */
export const names = (v) => v.split(/[\s,;]+/).filter(Boolean);
export const field = (name, label, value, attrs = '', help = '') => `<div><label for="s-${name}"><span>${T(label)}</span></label><input id="s-${name}" name="${name}" value="${esc(value)}" ${attrs}>${help ? `<small class="dim">${T(help)}</small>` : ''}</div>`;
export const select = (name, label, options, value) => `<div><label for="s-${name}"><span>${T(label)}</span></label><select id="s-${name}" name="${name}">${options.map(([k, l]) => `<option value="${k}" ${k === value ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select></div>`;
export const box = (name, label, checked) => `<label class="check"><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}><span>${T(label)}</span></label>`;

const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const clean = (el) => el.value.trim().replace(/\/+$/, '');

/** `done` runs after saving; `skip` adds a button to go on without saving. */
const buttons = ({ label = t('Save'), skip }, extra = '') => `<div class="row"><button class="primary">${esc(label)}</button>${extra}${skip ? `<button type="button" data-skip>${T('Skip')}</button>` : ''}</div>`;
const bindSkip = (el, skip) => $('[data-skip]', el)?.addEventListener('click', skip);

export function serverPanel(el, s, opts) {
  const guess = !isLocalhost && location.protocol === 'https:';
  const { custom } = s.tls || {};
  const mode = s.trustProxy ? 'proxy' : custom ? 'upload' : 'own';
  el.innerHTML = `<form class="card stack"><h2>${T('Address and certificate')}</h2>
    ${isLocalhost && !s.httpsUrl ? `<p class="note">${T('You opened this page through localhost. Tablets cannot use that; fill in the IP address or the name of this server in your network.')}</p>` : ''}
    <div class="fields">
      ${field('httpsUrl', 'Https address of this server', s.httpsUrl || (guess ? location.origin : ''), `type="url" placeholder="https://192.168.1.10:8443" ${opts.skip ? 'required' : ''}`, 'IP address or domain name, as the tablets see it. Give the server a fixed IP address.')}
      ${select('cert', 'Certificate', [['own', t('Create one automatically')], ['upload', t('Upload my own certificate')], ['proxy', t('A reverse proxy takes care of it')]], mode)}</div>
    <div data-mode="own" class="stack"><div class="fields">
        ${field('httpUrl', 'Http address of this server', s.httpUrl || (guess ? `http://${location.hostname}:8080` : ''), 'type="url" placeholder="http://192.168.1.10:8080"', 'Only used to download the app when setting up with a QR code.')}
        ${field('names', 'Extra names in the certificate', s.names.join(', '), 'placeholder="mdm.local"', 'Separated by commas')}</div>
      <p class="small dim">${T('Your browser shows a warning until you install this certificate with the trusted root certificate authorities of your PC or phone. Tablets do not need this.')}</p>
      ${s.tls?.ca ? `<a class="btn" href="/api/settings/ca.crt">${T('Download certificate')}</a>` : ''}</div>
    <div data-mode="upload" class="stack">${custom ? `<p>${T('In use: {names}, valid until {time}', { names: custom.names.replaceAll('DNS:', '') || custom.subject, time: when(custom.validTo) })}</p>` : ''}
      <div class="fields">${field('crt', 'Certificate with chain (PEM)', '', 'type="file" accept=".pem,.crt,.cer"', 'For example fullchain.pem')}${field('key', 'Private key (PEM)', '', 'type="file" accept=".pem,.key"', 'For example privkey.pem, without a passphrase')}</div>
      <p class="small dim">${T('Android has to trust this certificate, as with Let’s Encrypt. Upload a new one before it expires; you get an alert by e-mail two weeks in advance.')}</p></div>
    <div data-mode="proxy"><p class="small dim">${T('For example Nginx Proxy Manager. Forward to port 8080 of this server over http, turn on websockets and allow large uploads. Only let the proxy reach port 8080.')}</p></div>
    ${buttons(opts)}</form>`;
  const f = $('form', el);
  const show = () => el.querySelectorAll('[data-mode]').forEach((x) => (x.hidden = x.dataset.mode !== f.cert.value));
  f.cert.addEventListener('change', show);
  show();
  // The address without a port belongs to the http address as well.
  f.httpsUrl.addEventListener('change', () => { if (!f.httpUrl.value && URL.canParse(f.httpsUrl.value)) f.httpUrl.value = `http://${new URL(f.httpsUrl.value).hostname}:8080`; });
  bindSkip(el, opts.skip);
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    const to = f.cert.value;
    const [crt, key] = [f.crt.files[0], f.key.files[0]];
    if (to === 'upload' && !(crt && key) && (crt || key || !custom)) return toast(t('Choose both the certificate and the key'));
    if (to !== mode && S.db.devices.length && !confirm(t('Tablets that are already set up may lose their connection when the kind of certificate changes, and then have to be set up again. Continue?'))) return;
    run($('.primary', f), async () => {
      const certificate = to === 'upload' ? crt && { cert: await crt.text(), key: await key.text() } : to === 'own' && custom ? null : undefined;
      await api('PATCH', 'settings', { httpsUrl: clean(f.httpsUrl), trustProxy: to === 'proxy', ...(to === 'own' && { httpUrl: clean(f.httpUrl), names: names(f.names.value) }), ...(certificate !== undefined && { certificate }) });
      await opts.done();
    }, t('Saved'));
  });
}

const STATES = { off: 'Off', connecting: 'Connecting…', connected: 'Connected', error: 'Not connected' };
const haStatus = (h) => `<p class="note ${h.state === 'error' ? 'bad' : ''}"><strong>${T(STATES[h.state])}</strong>${h.state === 'connected' ? ` ${T('since {time}', { time: when(h.since) })}` : ''}${h.error ? `. ${T(h.error.msg, h.error.params)}` : ''}
  ${h.state === 'connected' ? `<br><span class="small">${h.seen ? T('Last heard from Home Assistant: {time}', { time: when(h.seen) }) : T('The broker works. Home Assistant itself is only heard when it restarts or sends a command.')}</span>` : ''}</p>`;

export function homeAssistantPanel(el, s, opts) {
  const m = s.mqtt;
  el.innerHTML = `<form class="card stack"><h2>${T('Home Assistant')}</h2>
    <p class="small dim">${T('Every tablet appears in Home Assistant as a device by itself. This needs an MQTT broker, for example the Mosquitto add-on, and the MQTT integration in Home Assistant.')}</p>
    ${box('enabled', 'Connect to Home Assistant', m.enabled)}
    <div data-on class="stack"><div class="fields">
      ${field('host', 'Address of the MQTT broker', m.host, 'maxlength="253" placeholder="192.168.1.20" autocomplete="off" autocapitalize="none"', 'Usually the IP address of Home Assistant. Names ending in .local do not work from Docker.')}
      ${field('port', 'Port', m.port, 'type="number" min="1" max="65535" required')}
      ${field('user', 'User name', m.user, 'autocomplete="off" autocapitalize="none"')}
      ${field('password', 'Password', '', `type="password" autocomplete="new-password" placeholder="${m.passwordSet ? T('Set; leave empty to keep it') : ''}"`)}</div>
      ${box('tls', 'Encrypted connection (usually port 8883)', m.tls)}<div data-tls>${box('insecure', 'Do not check the certificate of the broker', m.insecure)}</div></div>
    <p class="small dim" data-off>${T('When this is off, the tablets are removed from Home Assistant.')}</p>
    <div data-status>${opts.skip && !m.enabled ? '' : haStatus(s.homeAssistant)}</div>
    ${buttons(opts, `<button type="button" data-test>${T('Test connection')}</button>`)}</form>`;
  const f = $('form', el);
  const show = () => {
    const on = f.enabled.checked;
    $('[data-on]', el).hidden = $('[data-test]', el).hidden = !on;
    $('[data-off]', el).hidden = on || !m.enabled;
    $('[data-tls]', el).hidden = !f.tls.checked;
    f.host.required = on;
  };
  f.enabled.addEventListener('change', show);
  f.tls.addEventListener('change', () => { if (['1883', '8883'].includes(f.port.value)) f.port.value = f.tls.checked ? 8883 : 1883; show(); });
  show();
  bindSkip(el, opts.skip);
  const read = () => ({ host: f.host.value.trim(), port: +f.port.value, tls: f.tls.checked, insecure: f.insecure.checked, user: f.user.value.trim(), ...(f.password.value && { password: f.password.value }) });
  $('[data-test]', el).addEventListener('click', (e) => f.reportValidity() && run(e.target, () => api('POST', 'settings/testmqtt', read()), t('The connection works')));
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    run($('.primary', f), async () => {
      const mqtt = { enabled: f.enabled.checked, ...read() };
      // In the setup nobody looks at the status afterwards, so check first.
      if (mqtt.enabled && opts.skip) await api('POST', 'settings/testmqtt', read());
      await api('PATCH', 'settings', { mqtt });
      await opts.done();
    }, t('Saved'));
  });
  const timer = setInterval(async () => {
    if (!f.isConnected) return clearInterval(timer);
    if (opts.skip && !m.enabled) return;
    const h = await api('GET', 'settings/mqtt').catch(() => null);
    if (h && f.isConnected) $('[data-status]', el).innerHTML = haStatus(h);
  }, 3000);
}
