import { useEffect, useState } from 'react';
import { Box } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import Logout from '@mui/icons-material/Logout';
import { api, reload } from '../api.js';
import { DataTable, Dim, Field, Form, IconAction, Note, RunButton, Section, Submit, useVersion } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { canPasskey, createPasskey } from '../passkey.js';
import { useDb } from '../store.js';

/** Name of a browser and a system, from what the browser says about itself. */
export function browserName(agent = '') {
  const first = (list) => list.find(([re]) => re.test(agent))?.[1];
  const browser = first([[/Edg/, 'Edge'], [/OPR\//, 'Opera'], [/SamsungBrowser/, 'Samsung Internet'], [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']]);
  const system = first([[/Windows/, 'Windows'], [/Android/, 'Android'], [/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Mac OS/, 'macOS'], [/Linux/, 'Linux']]);
  return [browser, system].filter(Boolean).join(', ') || t('Unknown browser');
}

/** How long a login lasts, in hours. */
export const lasts = (hours) => (hours % 24 || hours === 24 ? t('{count} hours', { count: hours }) : t('{count} days', { count: hours / 24 }));

function Sessions({ list, hours, idle, change }) {
  return (
    <Section title={t('Logged-in browsers')} action={list.length > 1 && <RunButton size="small" ok={t('All other browsers are logged out')} onRun={() => change('DELETE', 'me/sessions')}>{t('Log out all others')}</RunButton>}>
      <Dim small>{t('A login ends after {time}, and when the server restarts.', { time: lasts(hours) })} {idle > 0 && t('Without activity it ends after {count} minutes.', { count: idle })} {t('Do you not recognize a browser? Log it out and change your password.')}</Dim>
      <DataTable head={[t('Browser'), t('IP address'), t('Last used'), '']} rows={list.map((s) => ({
        key: s.id,
        cells: [browserName(s.agent), s.ip, s.current ? t('This browser') : when(s.seenAt), s.current ? '' : <IconAction icon={Logout} label={t('Log out')} onRun={() => change('DELETE', `me/sessions/${s.id}`)} />],
      }))} />
    </Section>
  );
}

/** `must`: in the page where two-factor authentication has to be set up; `onAdded` then goes on. */
export function PasskeyList({ list, change, set, must, onAdded }) {
  const [version, renew] = useVersion();
  const add = async (f) => { const made = await createPasskey(f.get('name')); set?.(made); await (onAdded || reload)(); renew(); };
  return (
    <Section title={must ? t('Or use a passkey') : t('Passkeys')} sx={must && { maxWidth: 480 }}>
      <Dim small>{t('Log in with your fingerprint, face or PIN instead of your password and code. A passkey only works on the real address of this server, so a fake website cannot use it.')}</Dim>
      {list.length > 0 && (
        <DataTable head={[t('Name'), t('Address'), t('Last used'), '']} rows={list.map((p) => ({
          key: p.id,
          cells: [p.name, p.site, when(p.usedAt), <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Remove this passkey? You can then no longer log in with it.')} onRun={async () => { await change('DELETE', `me/passkeys/${p.id}`); await reload(); }} />],
        }))} />
      )}
      {canPasskey() ? (
        <Form key={version} onSend={add} ok={t('Passkey added')}>
          {(busy) => (
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <Field label={t('Name of the device')} name="name" required htmlInput={{ maxLength: 60 }} sx={{ flex: 1, minWidth: 200 }} />
              <Submit busy={busy}>{t('Add a passkey')}</Submit>
            </Box>
          )}
        </Form>
      ) : <Note>{t('Browsers only allow passkeys on an https address with a name, such as https://mdm.example.com, and a certificate that they trust. They do not work on an IP address.')}</Note>}
    </Section>
  );
}

/** The browsers and passkeys of the user. */
export function Security() {
  const { me } = useDb();
  const [s, setS] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { api('GET', 'me/security').then(setS, (e) => setError(e.message)); }, []);
  if (!s) return error ? <Note severity="error">{error}</Note> : null;
  const change = async (method, url) => setS(await api(method, url));
  return (
    <>
      {me.hasPassword && <PasskeyList list={s.passkeys} change={change} set={setS} />}
      <Sessions list={s.sessions} hours={s.hours} idle={s.idle} change={change} />
    </>
  );
}
