import { useEffect, useRef, useState } from 'react';
import { Box, Button, FormControl, FormGroup, FormLabel, Typography } from '@mui/material';
import { api, useRun } from '../api.js';
import { server } from '../base.js';
import { Check, Dim, Field, Fields, Form, Note, Page, Row, Section, Submit } from '../components/ui.jsx';
import { msg, t, when } from '../i18n.js';
import { ask, useDb } from '../store.js';

/** Forms for the address, the certificate and Home Assistant; used on the setup page and under Settings. */
export const names = (v) => v.split(/[\s,;]+/).filter(Boolean);

const isLocalhost = ['localhost', '127.0.0.1', '[::1]'].includes(window.location.hostname);
const clean = (v) => v.trim().replace(/\/+$/, '');

/** `done` runs after saving; `skip` adds a button to go on without saving. */
const Buttons = ({ busy, label, skip, children }) => (
  <Row><Submit busy={busy}>{label || t('Save')}</Submit>{children}{skip && <Button variant="text" onClick={skip}>{t('Skip')}</Button>}</Row>
);

export function ServerPanel({ s, done, skip, label }) {
  const db = useDb();
  const guess = !isLocalhost && window.location.protocol === 'https:';
  const { custom } = s.tls || {};
  const mode = s.trustProxy ? 'proxy' : custom ? 'upload' : 'own';
  const [to, setTo] = useState(mode);
  const [httpsUrl, setHttpsUrl] = useState(s.httpsUrl || (guess ? window.location.origin : ''));
  const [httpUrl, setHttpUrl] = useState(s.httpUrl || (guess ? `http://${window.location.hostname}:8080` : ''));
  // The address without a port belongs to the http address as well.
  const complete = () => { if (!httpUrl && URL.canParse(httpsUrl)) setHttpUrl(`http://${new URL(httpsUrl).hostname}:8080`); };
  const [busy, go] = useRun();
  const save = async (e) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const [crt, key] = ['crt', 'key'].map((k) => (f.get(k)?.size ? f.get(k) : null));
    const only = f.has('httpsOnly');
    if (only && !s.httpsOnly && s.onHttp.length && !(await ask(t('These tablets last connected over http and will lose their connection: {names}. Move them to https first, on the page of the tablet. Continue anyway?', { names: s.onHttp.join(', ') }), { danger: true }))) return;
    if (to !== mode && db.devices.length && !(await ask(t('Tablets that are already set up may lose their connection when the kind of certificate changes, and then have to be set up again. Continue?')))) return;
    await go(async () => {
      if (to === 'upload' && !(crt && key) && (crt || key || !custom)) throw new Error(t('Choose both the certificate and the key'));
      const certificate = to === 'upload' ? crt && { cert: await crt.text(), key: await key.text() } : to === 'own' && custom ? null : undefined;
      // Without a new file the certificate that is in use stays.
      const change = to === 'upload' ? !!certificate : certificate !== undefined;
      await api('PATCH', 'settings', { httpsUrl: clean(httpsUrl), trustProxy: to === 'proxy', httpsOnly: only, ...(to === 'proxy' && { proxies: names(f.get('proxies')) }), ...(to === 'own' && { httpUrl: clean(httpUrl), names: names(f.get('names')) }), ...(change && { certificate }) });
      await done();
    }, t('Saved'));
  };
  return (
    <Section title={t('Address and certificate')}>
      <Box component="form" onSubmit={save}>
        <Page>
          {isLocalhost && !s.httpsUrl && <Note severity="warning">{t('You opened this page through localhost. Tablets cannot use that; fill in the IP address or the name of this server in your network.')}</Note>}
          <Fields>
            <Field label={t('Https address of this server')} type="url" value={httpsUrl} onChange={(e) => setHttpsUrl(e.target.value)} onBlur={complete} placeholder="https://192.168.1.10:8443" required={!!skip} help={t('IP address or domain name, as the tablets see it. Give the server a fixed IP address.')} />
            <Field label={t('Certificate')} value={to} onChange={(e) => setTo(e.target.value)} options={[['own', t('Create one automatically')], ['upload', t('Upload my own certificate')], ['proxy', t('A reverse proxy takes care of it')]]} />
          </Fields>
          {to === 'own' && (
            <>
              <Fields>
                <Field label={t('Http address of this server')} type="url" value={httpUrl} onChange={(e) => setHttpUrl(e.target.value)} placeholder="http://192.168.1.10:8080" help={t('Only used to download the app when setting up with a QR code.')} />
                <Field label={t('Extra names in the certificate')} name="names" defaultValue={s.names.join(', ')} placeholder="mdm.local" help={t('Separated by commas')} />
              </Fields>
              <Dim small>{t('Your browser shows a warning until you install this certificate with the trusted root certificate authorities of your PC or phone. Tablets do not need this.')}</Dim>
              {s.tls?.ca && <Box><Button href={server('settings/ca.crt')}>{t('Download certificate')}</Button></Box>}
              {s.tls?.fingerprint && <Dim small sx={{ overflowWrap: 'anywhere' }}>{t('Fingerprint of this certificate (SHA-256): {fingerprint}', { fingerprint: s.tls.fingerprint })}</Dim>}
            </>
          )}
          {to === 'upload' && (
            <>
              {custom && <Typography>{t('In use: {names}, valid until {time}', { names: custom.names.replaceAll('DNS:', '') || custom.subject, time: when(custom.validTo) })}</Typography>}
              <Fields>
                <Field label={t('Certificate with chain (PEM)')} name="crt" type="file" htmlInput={{ accept: '.pem,.crt,.cer' }} help={t('For example fullchain.pem')} />
                <Field label={t('Private key (PEM)')} name="key" type="file" htmlInput={{ accept: '.pem,.key' }} help={t('For example privkey.pem, without a passphrase')} />
              </Fields>
              <Dim small>{t('Android has to trust this certificate, as with Let’s Encrypt. Upload a new one before it expires; you get an alert two weeks in advance.')}</Dim>
            </>
          )}
          {to === 'proxy' && (
            <>
              <Fields><Field label={t('Address of the proxy')} name="proxies" defaultValue={(s.proxies.length ? s.proxies : [s.proxySeen].filter(Boolean)).join(', ')} placeholder="192.168.1.5, 172.16.0.0/12" help={t('IP addresses or ranges, separated by commas. Only these may tell the address of a visitor. Empty trusts every device that can reach port 8080. In Docker, use 172.16.0.0/12, because the address can change.')} /></Fields>
              {s.trustProxy && !s.proxies.length && <Note severity="warning">{t('No proxy address was saved yet. Any device that can reach port 8080 can pretend to be the proxy.')}</Note>}
              {s.proxySeen && <Dim small>{t('You opened this page through {address}.', { address: s.proxySeen })}</Dim>}
              <Dim small>{t('For example Nginx Proxy Manager. Forward to port 8080 of this server over http, turn on websockets and allow large uploads. Only let the proxy reach port 8080.')}</Dim>
            </>
          )}
          <Check label={t('Tablets may only connect over https')} name="httpsOnly" defaultChecked={s.httpsOnly} help={t('Over http others in the network can read along. The app for a new tablet is still downloaded over http; Android checks its signature.')} />
          <Buttons busy={busy} label={label} skip={skip} />
        </Page>
      </Box>
    </Section>
  );
}

const STATES = { off: msg('Off'), connecting: msg('Connecting…'), connected: msg('Connected'), error: msg('Not connected') };

function HomeAssistantStatus({ start }) {
  const [h, setH] = useState(start);
  useEffect(() => {
    const timer = setInterval(() => api('GET', 'settings/mqtt').then(setH, () => {}), 3000);
    return () => clearInterval(timer);
  }, []);
  const on = h.state === 'connected';
  return (
    <Note severity={{ error: 'error', connected: 'success' }[h.state] || 'info'}>
      <strong>{t(STATES[h.state])}</strong>{on && ` ${t('since {time}', { time: when(h.since) })}`}{h.error && `. ${t(h.error.msg, h.error.params)}`}
      {on && <Typography variant="body2">{h.seen ? t('Last heard from Home Assistant: {time}', { time: when(h.seen) }) : t('The broker works. Home Assistant itself is only heard when it restarts or sends a command.')}</Typography>}
    </Note>
  );
}

export function HomeAssistantPanel({ s, done, skip, label }) {
  const m = s.mqtt;
  const form = useRef(null);
  const [on, setOn] = useState(m.enabled);
  const [tls, setTls] = useState(m.tls);
  const [port, setPort] = useState(String(m.port));
  const [testing, test] = useRun();
  const read = (f) => ({ host: f.get('host').trim(), port: Number(port), tls, insecure: f.has('insecure'), user: f.get('user').trim(), ...(f.get('password') && { password: f.get('password') }), commands: f.getAll('command') });
  const changeTls = (e) => {
    setTls(e.target.checked);
    if (['1883', '8883'].includes(port)) setPort(e.target.checked ? '8883' : '1883');
  };
  const save = async (f) => {
    const mqtt = { enabled: on, ...read(f) };
    // In the setup nobody looks at the status afterwards, so check first.
    if (on && skip) await api('POST', 'settings/testmqtt', read(f));
    await api('PATCH', 'settings', { mqtt });
    await done();
  };
  const hide = (yes) => (yes ? { display: 'none' } : undefined);
  return (
    <Section title={t('Home Assistant')}>
      <Form ref={form} onSend={save} ok={t('Saved')}>
        {(busy) => (
          <Page>
            <Dim small>{t('Every tablet appears in Home Assistant as a device by itself. This needs an MQTT broker, for example the Mosquitto add-on, and the MQTT integration in Home Assistant.')}</Dim>
            {!skip && <Note>{t('More secure, and without a broker: the Tablora integration for Home Assistant, with a service account. The guide explains how. Do not use both, or every tablet appears twice.')}</Note>}
            <Check label={t('Connect to Home Assistant through MQTT')} checked={on} onChange={(e) => setOn(e.target.checked)} />
            <Page sx={hide(!on)}>
              <Fields>
                <Field label={t('Address of the MQTT broker')} name="host" defaultValue={m.host} required={on} placeholder="192.168.1.20" autoComplete="off" htmlInput={{ maxLength: 253, autoCapitalize: 'none' }} help={t('Usually the IP address of Home Assistant. Names ending in .local do not work from Docker.')} />
                <Field label={t('Port')} type="number" value={port} onChange={(e) => setPort(e.target.value)} required={on} htmlInput={{ min: 1, max: 65535 }} />
                <Field label={t('User name')} name="user" defaultValue={m.user} autoComplete="off" htmlInput={{ autoCapitalize: 'none' }} />
                <Field label={t('Password')} name="password" type="password" autoComplete="new-password" placeholder={m.passwordSet ? t('Set; leave empty to keep it') : ''} />
              </Fields>
              <Check label={t('Encrypted connection (usually port 8883)')} checked={tls} onChange={changeTls} />
              <Check label={t('Do not check the certificate of the broker')} name="insecure" defaultChecked={m.insecure} sx={hide(!tls)} />
              <FormControl component="fieldset">
                <FormLabel component="legend">{t('What Home Assistant may do')}</FormLabel>
                <FormGroup row>{Object.entries(s.commands).map(([k, l]) => <Check key={k} name="command" value={k} label={t(l)} defaultChecked={m.commands.includes(k)} />)}</FormGroup>
                <Dim small>{t('Everyone who can log in to the broker can do the same. Reading the state of the tablets always stays possible.')}</Dim>
              </FormControl>
            </Page>
            {!on && m.enabled && <Dim small>{t('When this is off, the tablets are removed from Home Assistant.')}</Dim>}
            {!(skip && !m.enabled) && <HomeAssistantStatus start={s.homeAssistant} />}
            <Buttons busy={busy} label={label} skip={skip}>
              {on && <Button loading={testing} onClick={() => form.current.reportValidity() && test(() => api('POST', 'settings/testmqtt', read(new FormData(form.current))), t('The connection works'))}>{t('Test connection')}</Button>}
            </Buttons>
          </Page>
        )}
      </Form>
    </Section>
  );
}
