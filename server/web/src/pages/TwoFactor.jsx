import { useState } from 'react';
import { Box, Typography } from '@mui/material';
import { api, reload } from '../api.js';
import { Code, Dim, Field, Form, Page, RunButton, Section, Submit } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { start } from '../session.js';
import { useDb } from '../store.js';

export const QrImage = ({ svg, alt }) => <Box component="img" alt={alt} src={`data:image/svg+xml,${encodeURIComponent(svg)}`} sx={{ width: 'min(420px, 100%)', bgcolor: '#fff', borderRadius: 1 }} />;

/** `must`: nothing else is available until this is done. */
export function TwoFactor({ must }) {
  const { me } = useDb();
  const [link, setLink] = useState(null); // { qr, secret }
  const [recovery, setRecovery] = useState(null);
  const width = must ? { maxWidth: 480 } : undefined;
  if (recovery) {
    return (
      <Section title={t('Keep your recovery codes')} sx={width}>
        <Typography>{t('They let you in when your phone is lost. Every code works once. You only see them now.')}</Typography>
        <Code>{recovery.join('\n')}</Code>
        <Box><RunButton variant="contained" onRun={async () => { await (must ? start() : reload()); setRecovery(null); setLink(null); }}>{t('I have saved them')}</RunButton></Box>
      </Section>
    );
  }
  if (link) {
    return (
      <Section title={t('Link your authenticator app')} sx={width}>
        <Form key="link" onSend={async (f) => setRecovery((await api('POST', 'me/2fa/finish', { code: f.get('code') })).recovery)}>
          {(busy) => (
            <Page>
              <QrImage svg={link.qr} alt={t('QR code for your authenticator app')} />
              <Dim small>{t('Cannot scan? Type this key:')} <code>{link.secret.match(/.{4}/g).join(' ')}</code></Dim>
              <Field label={t('Code from the app')} name="code" autoComplete="one-time-code" required autoFocus htmlInput={{ inputMode: 'numeric' }} />
              <Box><Submit busy={busy}>{t('Confirm')}</Submit></Box>
            </Page>
          )}
        </Form>
      </Section>
    );
  }
  const stop = async (f) => { await api('POST', 'me/2fa/stop', { password: f.get('pw'), code: f.get('code') }); await reload(); };
  const begin = async (f) => setLink(await api('POST', 'me/2fa/begin', { password: f.get('pw') }));
  return (
    <Section title={t('Two-factor authentication')} sx={width}>
      <Typography>{me.twofa ? t('This is on. Logging in also needs a code from your authenticator app.') : <>{must && `${t('An administrator has made this mandatory.')} `}{t('Log in with your password and a code from an app on your phone, such as Google Authenticator or Aegis.')}</>}</Typography>
      <Form key={me.twofa ? 'stop' : 'begin'} onSend={me.twofa ? stop : begin} ok={me.twofa ? t('Two-factor authentication is off') : undefined}>
        {(busy) => (
          <Page>
            <Field label={t('Password')} name="pw" type="password" autoComplete="current-password" required />
            {me.twofa && <Field label={t('Code from the app, or a recovery code')} name="code" autoComplete="one-time-code" required />}
            <Box>{me.twofa ? <Submit busy={busy} color="error">{t('Turn off')}</Submit> : <Submit busy={busy}>{t('Set up')}</Submit>}</Box>
          </Page>
        )}
      </Form>
    </Section>
  );
}
