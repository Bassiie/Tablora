import { useEffect, useRef, useState } from 'react';
import { Box, Button, Card, Checkbox, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import Download from '@mui/icons-material/Download';
import MailIcon from '@mui/icons-material/MailOutlined';
import WebhookIcon from '@mui/icons-material/WebhookOutlined';
import Restore from '@mui/icons-material/SettingsBackupRestore';
import { NOTICES, watches } from '../alerts.js';
import { api, confirmFirst, reload, useRun } from '../api.js';
import { server } from '../base.js';
import { Check, DataTable, Dim, Field, Fields, FileButton, Form, IconAction, Note, Page, PageTitle, Pill, Row, RunButton, Section, Submit } from '../components/ui.jsx';
import { LANGUAGES, msg, size, t, when } from '../i18n.js';
import { CompanyLogo } from '../components/Logo.jsx';
import { toLogo } from '../logo.js';
import { toLogin } from '../session.js';
import { ask, askText, sortBy, toast, useDb, useRoute } from '../store.js';
import { PROBLEMS } from '../workflows.js';
import { HomeAssistantPanel, ServerPanel, names } from './Connect.jsx';
import { ProviderPanel } from './Provider.jsx';
import { lasts } from './Security.jsx';

const enc = encodeURIComponent;
const kept = () => t('Set; leave empty to keep it');

function General({ s, save }) {
  const { organization, organizations } = useDb();
  const forced = !!organization && s.force2fa;
  return (
    <Section title={t('General')}>
      <Form ok={t('Saved')} onSend={(f) => save({ language: f.get('language'), ...(!forced && { require2fa: f.has('require2fa') }), ...(organizations > 0 && { force2fa: f.has('force2fa') }), requireEmail: f.has('requireEmail'), forgot: f.has('forgot') })}>
        {(busy) => (
          <Page>
            <Fields><Field label={t('Language of alerts and names in Home Assistant')} name="language" defaultValue={s.language} options={Object.entries(LANGUAGES)} /></Fields>
            <Check label={t('Two-factor authentication mandatory for all users')} name="require2fa" defaultChecked={s.require2fa || forced} disabled={forced} help={forced ? t('The administrators of the server made this mandatory in every organization.') : t('With a code from an app, or a passkey.')} />
            {organizations > 0 && <Check label={t('Also mandatory in all other organizations')} name="force2fa" defaultChecked={s.force2fa} help={t('For this organization as well. Their administrators see it and cannot turn it off.')} />}
            <Check label={t('E-mail address required for users')} name="requireEmail" defaultChecked={s.requireEmail} help={t('For new users, and for others as soon as you change them. Everybody can still log in.')} />
            <Check label={t('Forgot password on the login page')} name="forgot" defaultChecked={s.forgot} help={t('Users with an e-mail address can have a link sent to choose a new password. Whoever can read that mailbox can use it, so two-factor authentication is still asked. This needs e-mail under Alerts and the address of this server.')} />
            <Row><Submit busy={busy}>{t('Save')}</Submit><Button href="#/setup">{t('Open the setup again')}</Button></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function Company({ s, save }) {
  const [busy, go] = useRun();
  return (
    <Section title={t('Company logo')}>
      <Dim small>{t('Shown at the top of every page and on the login page, so also to people who have not logged in. A large image is scaled down by itself.')}</Dim>
      {s.logo && <Row><CompanyLogo src={s.logo} height={80} width={320} sx={{ border: 1, borderColor: 'divider' }} /></Row>}
      <Row>
        <FileButton accept="image/png,image/jpeg,image/webp,image/svg+xml" loading={busy} onFiles={([file]) => go(async () => save({ logo: await toLogo(file) }), t('Saved'))}>{t('Choose file')}</FileButton>
        {s.logo && <RunButton danger ok={t('Saved')} onRun={() => save({ logo: '' })}>{t('Remove')}</RunButton>}
      </Row>
    </Section>
  );
}

/** How long a login lasts, and from where administrators can log in. */
function Logins({ s, save }) {
  const { hours, idle } = s.session;
  const withOwn = (list, own) => [...new Set([...list, own])].sort((a, b) => a - b);
  return (
    <Section title={t('Logins')}>
      <Form ok={t('Saved')} onSend={(f) => save({ session: { hours: Number(f.get('hours')), idle: Number(f.get('idle')) }, unused: { days: Number(f.get('unused')) }, adminNetworks: names(f.get('networks')) })}>
        {(busy) => (
          <Page>
            <Fields>
              <Field label={t('A login ends after')} name="hours" defaultValue={hours} options={withOwn([8, 12, 24, 72, 168, 720], hours).map((h) => [h, lasts(h)])} help={t('Also for who is logged in now. Through a provider it is 12 hours at most.')} />
              <Field label={t('Log out without activity')} name="idle" defaultValue={idle} options={withOwn([0, 15, 30, 60, 240], idle).map((m) => [m, m ? t('After {count} minutes', { count: m }) : t('Off')])} help={t('A page that is only open does not count as activity, and neither does watching a screen without touching it.')} />
              <Field label={t('Alert about accounts that are not used for (days)')} name="unused" type="number" defaultValue={s.unused.days} required htmlInput={{ min: 0, max: 3650 }} help={t('Users, API tokens and service accounts. 0 is off.')} />
              <Field label={t('Administrators only from these addresses (optional)')} name="networks" defaultValue={s.adminNetworks.join(', ')} placeholder="192.168.1.0/24" autoComplete="off" help={t('Addresses or ranges, separated by commas. Empty is from everywhere. From another address an administrator cannot log in or go on with a login.')} />
            </Fields>
            <div><Submit busy={busy}>{t('Save')}</Submit></div>
          </Page>
        )}
      </Form>
    </Section>
  );
}

/** Every kind of alert, for how many tablets it is on, and which way it is sent. The server stores what is not sent. */
function Kinds({ s, save }) {
  const { devices, organization, manageOnly } = useDb();
  const channels = [['smtp', t('E-mail')], ['webhook', t('Webhook')]];
  const kinds = {
    ...(!manageOnly && { [t('Tablets')]: Object.entries(PROBLEMS).map(([kind, [label]]) => ({ kind, label, on: t('On for {count} of {total} tablets', { count: devices.filter((d) => watches(kind, d.config)).length, total: devices.length }) })) }),
    [t('Server')]: Object.entries(NOTICES).filter(([, n]) => !n.main || !organization).map(([kind, { label }]) => ({ kind, label })),
  };
  const all = Object.values(kinds).flat().map((k) => k.kind);
  return (
    <Form ok={t('Saved')} onSend={(f) => save(Object.fromEntries(channels.map(([c]) => [c, { skip: all.filter((k) => !f.has(`${c} ${k}`)) }])))}>
      {(busy) => (
        <Section title={t('Which alerts are sent')} note={t('Choose for every alert whether it is sent by e-mail and to the webhook. When a problem begins, and for which tablets it is on, is set per profile or tablet, under Alerts. An alert that is not sent is still in the log.')} action={<Submit busy={busy}>{t('Save')}</Submit>}>
          {!s.smtp.enabled && !s.webhook.enabled && <Note severity="warning">{t('E-mail and the webhook are both off')}</Note>}
          <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(420px, 100%), 1fr))', gap: 3, alignItems: 'start' }}>
            {Object.entries(kinds).map(([title, list]) => (
              <DataTable key={title} sx={{ '& th': { whiteSpace: 'nowrap' } }} head={[title, ...channels.map(([c, name]) => (s[c].enabled ? name : t('{name} (off)', { name })))]} rows={sortBy(list, (k) => t(k.label)).map(({ kind, label, on }) => ({
                key: kind,
                cells: [<>{t(label)}{on && <Dim small>{on}</Dim>}</>, ...channels.map(([c, name]) => (
                  <Checkbox size="small" name={`${c} ${kind}`} defaultChecked={!s[c].skip.includes(kind)} slotProps={{ input: { 'aria-label': `${t(label)}: ${name}` } }} sx={{ p: 0.5, ml: -0.5 }} />
                ))],
              }))} />
            ))}
          </Box>
        </Section>
      )}
    </Form>
  );
}

/** A way to send alerts, with whether it works. Its form opens below; closing that keeps what was typed. */
function Channel({ icon: Icon, name, to, on, status, open, onOpen }) {
  return (
    <Card sx={{ p: 2.5 }}>
      <Row sx={{ gap: 1.75, flexWrap: 'nowrap' }}>
        <Icon color="primary" />
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography component="h2" variant="h6">{name}</Typography>
          <Dim small sx={{ overflowWrap: 'anywhere' }}>{[to || t('Not set up yet'), status.lastSent && t('Last sent: {time}.', { time: when(status.lastSent) })].filter(Boolean).join('. ')}</Dim>
        </Box>
        {on && status.lastError ? <Pill tone="bad">{t('Failed')}</Pill> : <Pill tone={on ? 'ok' : 'off'}>{on ? t('On') : t('Off')}</Pill>}
        <Button aria-expanded={open} aria-label={`${name}: ${open ? t('Close') : t('Set up')}`} onClick={onOpen}>{open ? t('Close') : t('Set up')}</Button>
      </Row>
      {status.lastError && <Note severity="error" sx={{ mt: 2 }}>{t('Sending failed: {reason}', { reason: status.lastError })}. {t('{count} message(s) wait for another attempt.', { count: status.waiting })}</Note>}
    </Card>
  );
}

function Alerts({ s, save, keyOf }) {
  const [open, setOpen] = useState('');
  const toggle = (k) => setOpen(open === k ? '' : k);
  const site = s.webhook.url && new URL(s.webhook.url).host;
  return (
    <>
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(380px, 100%), 1fr))', gap: 2.5, alignItems: 'start' }}>
        <Channel icon={MailIcon} name={t('E-mail')} to={s.smtp.to.join(', ')} on={s.smtp.enabled} status={s.mail} open={open === 'mail'} onOpen={() => toggle('mail')} />
        <Channel icon={WebhookIcon} name={t('Webhook')} to={site} on={s.webhook.enabled} status={s.webhookStatus} open={open === 'webhook'} onOpen={() => toggle('webhook')} />
      </Box>
      <Box hidden={open !== 'mail'}><Mail key={keyOf('mail')} s={s} save={save('mail')} /></Box>
      <Box hidden={open !== 'webhook'}><Webhook key={keyOf('webhook')} s={s} save={save('webhook')} /></Box>
      <Kinds key={keyOf('kinds')} s={s} save={save('kinds')} />
    </>
  );
}

function Mail({ s, save }) {
  const m = s.smtp;
  const form = useRef(null);
  const read = (f) => ({
    host: f.get('host').trim(), port: Number(f.get('port')), security: f.get('security'), insecure: f.has('insecure'), user: f.get('user').trim(),
    from: f.get('from').trim(), to: names(f.get('to')), recovery: f.has('recovery'), ...(f.get('password') && { password: f.get('password') }),
  });
  return (
    <Section title={t('E-mail alerts')}>
      <Form ref={form} ok={t('Saved')} onSend={(f) => save({ smtp: { enabled: f.has('enabled'), ...read(f) } })}>
        {(busy) => (
          <Page>
            <Check label={t('E-mail alerts on')} name="enabled" defaultChecked={m.enabled} />
            <Fields>
              <Field label={t('SMTP server')} name="host" defaultValue={m.host} placeholder="smtp.example.com" autoComplete="off" htmlInput={{ maxLength: 253 }} />
              <Field label={t('Security')} name="security" defaultValue={m.security} options={[['starttls', t('STARTTLS (usually port 587)')], ['tls', t('TLS (usually port 465)')], ['none', t('None (only within your own network)')]]} />
              <Field label={t('Port')} name="port" type="number" defaultValue={m.port} required htmlInput={{ min: 1, max: 65535 }} />
              <Field label={t('User name')} name="user" defaultValue={m.user} autoComplete="off" />
              <Field label={t('Password')} name="password" type="password" autoComplete="new-password" placeholder={m.passwordSet ? kept() : ''} help={t('Gmail and Outlook often need an app password')} />
              <Field label={t('Sender')} name="from" type="email" defaultValue={m.from} />
              <Field label={t('Recipients')} name="to" defaultValue={m.to.join(', ')} placeholder="you@example.com" help={t('Separated by commas')} />
            </Fields>
            <div>
              <Check label={t('Also mail when a problem is over')} name="recovery" defaultChecked={m.recovery} />
              <Check label={t('Do not check the certificate of the mail server')} name="insecure" defaultChecked={m.insecure} />
            </div>
            <Row>
              <Submit busy={busy}>{t('Save')}</Submit>
              <RunButton ok={t('Test message sent')} onRun={() => api('POST', 'settings/testmail', read(new FormData(form.current)))}>{t('Send test message')}</RunButton>
            </Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function Webhook({ s, save }) {
  const w = s.webhook;
  const form = useRef(null);
  const read = (f) => ({
    url: f.get('url').trim(), format: f.get('format'), insecure: f.has('insecure'), recovery: f.has('recovery'),
    ...(f.has('clear') ? { token: '' } : f.get('token') && { token: f.get('token').trim() }),
  });
  return (
    <Section title={t('Alerts to a webhook')}>
      <Form ref={form} ok={t('Saved')} onSend={(f) => save({ webhook: { enabled: f.has('enabled'), ...read(f) } })}>
        {(busy) => (
          <Page>
            <Check label={t('Webhook on')} name="enabled" defaultChecked={w.enabled} />
            <Fields>
              <Field label={t('Address of the webhook')} name="url" type="url" defaultValue={w.url} placeholder="https://ntfy.example.com/topic" autoComplete="off" htmlInput={{ maxLength: 2000 }} help={t('Every alert is sent here with POST. An address in your own network works too.')} />
              <Field label={t('Format')} name="format" defaultValue={w.format} options={[['json', t('JSON, for example for Home Assistant')], ['ntfy', 'ntfy']]} />
              <Field label={t('Token')} name="token" type="password" autoComplete="new-password" placeholder={w.tokenSet ? kept() : ''} help={t('Only if the receiver asks for a token (Authorization: Bearer)')} />
            </Fields>
            <div>
              <Check label={t('Also send a message when a problem is over')} name="recovery" defaultChecked={w.recovery} />
              <Check label={t('Do not check the certificate of the receiver')} name="insecure" defaultChecked={w.insecure} />
              {w.tokenSet && <Check label={t('Remove the token')} name="clear" />}
            </div>
            <Row>
              <Submit busy={busy}>{t('Save')}</Submit>
              <RunButton ok={t('Test message sent')} onRun={() => api('POST', 'settings/testwebhook', read(new FormData(form.current)))}>{t('Send test message')}</RunButton>
            </Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function Location({ s, save }) {
  const l = s.location;
  return (
    <Section title={t('Location')}>
      <Form ok={t('Saved')} onSend={async (f) => {
        await save({ location: { days: Number(f.get('days')), map: f.has('map') } });
        if (f.has('map') !== l.map) window.location.reload(); // the browser only allows the map in a page that was loaded with it
      }}>
        {(busy) => (
          <Page>
            <Fields><Field label={t('Keep locations for (days)')} name="days" type="number" defaultValue={l.days} required help={t('Older locations are deleted, also after lowering this.')} htmlInput={{ min: 1, max: 3650 }} /></Fields>
            <Check label={t('Show locations on a map')} name="map" defaultChecked={l.map} help={t('The browser then gets the map from openstreetmap.org. That organization sees the IP address of the browser, the address of this server and which part of the map is shown, so roughly where your tablets are. Without the map nothing is requested.')} />
            <div><Submit busy={busy}>{t('Save')}</Submit></div>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function Usage({ s, save }) {
  return (
    <Section title={t('Usage of apps')}>
      <Form ok={t('Saved')} onSend={(f) => save({ usage: { days: Number(f.get('days')) } })}>
        {(busy) => (
          <Page>
            <Fields><Field label={t('Keep the usage of apps for (days)')} name="days" type="number" defaultValue={s.usage.days} required help={t('Data usage and screen time per app. Older days are deleted, also after lowering this.')} htmlInput={{ min: 1, max: 3650 }} /></Fields>
            <div><Submit busy={busy}>{t('Save')}</Submit></div>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function TabletLogs({ s, save }) {
  return (
    <Section title={t('Logs of the tablets')}>
      <Form ok={t('Saved')} onSend={(f) => save({ tabletLogs: { days: Number(f.get('days')) } })}>
        {(busy) => (
          <Page>
            <Fields><Field label={t('Keep the security log and network log of tablets for (days)')} name="days" type="number" defaultValue={s.tabletLogs.days} required help={t('Older events are deleted, also after lowering this.')} htmlInput={{ min: 1, max: 3650 }} /></Fields>
            <div><Submit busy={busy}>{t('Save')}</Submit></div>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function Log({ s, save }) {
  return (
    <Section title={t('Log')}>
      <Form ok={t('Saved')} onSend={(f) => save({ log: { days: Number(f.get('days')) } })}>
        {(busy) => (
          <Page>
            <Fields><Field label={t('Keep the log for (days)')} name="days" type="number" defaultValue={s.log.days} required help={t('Older lines are deleted, also after lowering this.')} htmlInput={{ min: 1, max: 3650 }} /></Fields>
            <div><Submit busy={busy}>{t('Save')}</Submit></div>
          </Page>
        )}
      </Form>
    </Section>
  );
}

/** Sends the log to another system. What was filled in can be tried out before saving. */
function Forward({ s, save }) {
  const { manageOnly } = useDb();
  const c = s.syslog, st = s.syslogStatus;
  const [protocol, setProtocol] = useState(c.protocol);
  const form = useRef(null);
  const read = (f) => ({ host: f.get('host').trim(), port: Number(f.get('port')), protocol, insecure: protocol === 'tls' ? f.has('insecure') : c.insecure, format: f.get('format'), tablets: manageOnly ? c.tablets : f.has('tablets') });
  return (
    <Section title={t('Forward the log')} action={<Pill tone={c.enabled ? (st.lastError ? 'bad' : 'ok') : 'off'}>{c.enabled ? (st.lastError ? t('Failed') : t('On')) : t('Off')}</Pill>}>
      <Form ref={form} ok={t('Saved')} onSend={(f) => save({ syslog: { ...read(f), enabled: f.has('enabled') } })}>
        {(busy) => (
          <Page>
            <Dim small>{t('Sends every new line of the log to another system, such as a SIEM, with syslog (RFC 5424). Always in English.')}</Dim>
            {c.enabled && st.lastError && <Note severity="error">{t('Sending failed: {reason}', { reason: st.lastError })}. {t('{count} message(s) wait for another attempt.', { count: st.waiting })}</Note>}
            {c.enabled && st.lastSent && <Dim small>{t('Last sent: {time}.', { time: when(st.lastSent) })}</Dim>}
            <Check label={t('Forward the log')} name="enabled" defaultChecked={c.enabled} />
            <Fields>
              <Field label={t('Address of the syslog server')} name="host" defaultValue={c.host} htmlInput={{ maxLength: 253, autoCapitalize: 'none', spellCheck: false }} />
              <Field label={t('Port')} name="port" type="number" defaultValue={c.port} required htmlInput={{ min: 1, max: 65535 }} help={t('Usually 6514 with encryption and 514 without')} />
              <Field label={t('Connection')} value={protocol} onChange={(e) => setProtocol(e.target.value)} options={[['tls', t('Encrypted (TLS)')], ['tcp', t('Unencrypted (TCP)')], ['udp', t('Unencrypted (UDP)')]]} />
              <Field label={t('Format')} name="format" defaultValue={c.format} options={[['text', t('Text')], ['json', 'JSON']]} />
            </Fields>
            {protocol !== 'tls' && <Note severity="warning">{t('Everybody on the network in between can read along.')}{protocol === 'udp' && ` ${t('With UDP nobody notices when messages get lost.')}`}</Note>}
            {protocol === 'tls' && <Check label={t('Accept any certificate')} name="insecure" defaultChecked={c.insecure} help={t('Only for a server of your own with a certificate that it made itself. The connection is then encrypted, but somebody in between can pretend to be that server.')} />}
            {!manageOnly && <Check label={t('Also the security log and network log of tablets')} name="tablets" defaultChecked={c.tablets} help={t('As far as these are on for a tablet. Whoever can read the other system then sees them too.')} />}
            <Row>
              <Submit busy={busy}>{t('Save')}</Submit>
              <RunButton ok={t('Test message sent')} onRun={() => api('POST', 'settings/testsyslog', read(new FormData(form.current)))}>{t('Send test message')}</RunButton>
            </Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function Authenticity({ s, save }) {
  const { revocation } = s.attestation, st = s.attestationStatus;
  return (
    <Section title={t('Authenticity')}>
      <Form ok={t('Saved')} onSend={(f) => save({ attestation: { revocation: f.has('revocation') } })}>
        {(busy) => (
          <Page>
            <Check label={t('Check for revoked keys')} name="revocation" defaultChecked={revocation} help={t('Tablets prove with a secret key that they are unmodified. If such a key leaks, others can forge that proof, and Google puts the key on a public list. With this on, the server fetches that list from Google (android.googleapis.com) once a day. Google then sees the IP address of the server, but nothing about your tablets. With this off, a proof with a leaked key is accepted.')} />
            {revocation && <Dim small>{st.at ? t('List of {time}, with {count} keys.', { time: when(st.at), count: st.count }) : t('The list has not been fetched yet.')}</Dim>}
            {revocation && st.error && <Note severity="warning">{t('Fetching the list failed: {reason}', { reason: st.error })}. {st.at ? t('The older list stays in use.') : t('Until then revoked keys are not noticed.')}</Note>}
            <div><Submit busy={busy}>{t('Save')}</Submit></div>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function Backup({ s, save }) {
  const b = s.backup, st = s.backupStatus;
  return (
    <Form ok={t('Saved')} onSend={(f) => save({ backup: { enabled: f.has('enabled'), time: f.get('time'), keep: Number(f.get('keep')), plain: f.has('plain'), ...(f.has('plain') ? { passphrase: '' } : f.get('passphrase') && { passphrase: f.get('passphrase') }) } })}>
      {(busy) => (
        <Page>
          <Check label={t('Automatically every day')} name="enabled" defaultChecked={b.enabled} />
          <Fields>
            <Field label={t('Time')} name="time" type="time" defaultValue={b.time} required />
            <Field label={t('Number of automatic backups to keep')} name="keep" type="number" defaultValue={b.keep} required htmlInput={{ min: 1, max: 365 }} />
            <Field label={t('Passphrase for new backups')} name="passphrase" type="password" autoComplete="new-password" placeholder={b.passphraseSet ? kept() : ''} htmlInput={{ minLength: 8 }} help={t('Keep it somewhere else: without this passphrase a backup cannot be restored.')} />
          </Fields>
          <Check label={t('Make backups without encryption')} name="plain" defaultChecked={b.plain} help={t('Whoever gets such a backup can read the PINs and wifi passwords in it and pretend to be this server.')} />
          {!b.passphraseSet && (b.plain ? <Note severity="warning">{t('Backups are not encrypted. They contain PINs, wifi passwords and keys of your tablets.')}</Note>
            : <Note severity="error">{t('No backups are made until you choose a passphrase.')}</Note>)}
          {st.error && <Note severity="error">{t('The last automatic backup failed on {time}: {reason}', { time: when(st.failedAt), reason: t(st.error) })}</Note>}
          <div><Submit busy={busy}>{t('Save')}</Submit></div>
        </Page>
      )}
    </Form>
  );
}

function BackupList({ s, refresh }) {
  const { organizations } = useDb();
  const [busy, go] = useRun();
  const kind = (n) => (n.includes('-auto.') ? t('Automatic') : n.includes('-before-restore.') ? t('Before restore') : n.includes('-before-removal.') ? t('Before removal') : t('Manual'));
  /** Only asks for a passphrase when the server says it is needed. */
  const restore = async (call) => {
    if (!(await ask(t('Everything on the server is replaced by the backup, users and settings included. The current state is saved first. Continue?'), { action: t('Restore'), danger: true }))) return;
    await go(async () => {
      await confirmFirst();
      try { await call(''); } catch (e) {
        if (!e.needPassphrase) throw e;
        const pw = await askText(t('Passphrase of this backup'), { type: 'password', action: t('Restore') });
        if (!pw) return;
        await call(pw);
      }
      toLogin();
      toast(t('Backup restored. Log in again with an account from the backup.'), 'success');
    });
  };
  return (
    <>
      {organizations > 0 && <Note>{t('The other organizations are not in these backups. Each makes its own, as soon as one of its administrators chooses a passphrase.')}</Note>}
      <Row>
        <RunButton ok={t('Backup created')} onRun={async () => { await api('POST', 'backups'); await refresh(); }}>{t('Create a backup now')}</RunButton>
        <FileButton accept=".backup" loading={busy} onFiles={([file]) => restore((pw) => api('PUT', 'restore', file, { 'X-Passphrase': enc(pw) }))}>{t('Upload and restore a backup')}</FileButton>
      </Row>
      {s.backups.length ? (
        <DataTable head={[t('Created'), t('Kind'), t('Size'), '']} rows={s.backups.map((x) => ({
          key: x.name,
          cells: [when(x.at), kind(x.name), size(x.size),
            <>
              <IconAction icon={Download} label={t('Download')} onRun={async () => { await confirmFirst(); window.location.assign(server(`backups/${enc(x.name)}`)); }} />
              <IconAction icon={Restore} label={t('Restore')} disabled={busy} onClick={() => restore((passphrase) => api('POST', `backups/${enc(x.name)}/restore`, { passphrase }))} />
              <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this backup?')} onRun={async () => { await api('DELETE', `backups/${enc(x.name)}`); await refresh(); }} />
            </>],
        }))} />
      ) : <Dim>{t('No backups yet.')}</Dim>}
    </>
  );
}

const TITLES = { server: msg('Address and certificate'), 'home-assistant': msg('Home Assistant'), alerts: msg('Alerts'), login: msg('Log in through a provider'), backup: msg('Backup') };

/** Every part has its own item in the menu: #/settings/<tab>. */
export function Settings() {
  const [, tab] = useRoute();
  const [s, setS] = useState(null);
  const [error, setError] = useState('');
  const [versions, setVersions] = useState({}); // only the form that was saved starts again; the others keep what was typed
  const refresh = async () => setS(await api('GET', 'settings'));
  useEffect(() => { refresh().catch((e) => setError(e.message)); }, []);
  if (error) return <Note severity="error">{error}</Note>;
  if (!s) return <Dim>{t('Loading')}</Dim>;
  const done = (part) => async () => {
    await reload();
    await refresh();
    setVersions((v) => ({ ...v, [part]: (v[part] || 0) + 1 }));
  };
  const save = (part) => async (patch) => { await api('PATCH', 'settings', patch); await done(part)(); };
  const key = (part) => `${part}${versions[part] || 0}`;
  const tabs = {
    server: <ServerPanel key={key('server')} s={s} done={done('server')} />,
    'home-assistant': <HomeAssistantPanel key={key('ha')} s={s} done={done('ha')} />,
    alerts: <Alerts s={s} save={save} keyOf={key} />,
    login: <ProviderPanel key={key('login')} s={s} save={save('login')} />,
    backup: (
      <Section title={t('Backup')}>
        <Backup key={key('backup')} s={s} save={save('backup')} />
        <BackupList s={s} refresh={refresh} />
      </Section>
    ),
  };
  return (
    <Page>
      <PageTitle>{t(TITLES[tab] ?? 'Settings')}</PageTitle>
      {Object.hasOwn(tabs, tab ?? '') ? tabs[tab] : (
        <>
          <General key={key('general')} s={s} save={save('general')} />
          <Logins key={key('logins')} s={s} save={save('logins')} />
          <Company s={s} save={save('company')} />
          <Location key={key('location')} s={s} save={save('location')} />
          <Usage key={key('usage')} s={s} save={save('usage')} />
          <TabletLogs key={key('tabletLogs')} s={s} save={save('tabletLogs')} />
          <Log key={key('log')} s={s} save={save('log')} />
          <Forward key={key('syslog')} s={s} save={save('syslog')} />
          <Authenticity key={key('attestation')} s={s} save={save('attestation')} />
        </>
      )}
    </Page>
  );
}
