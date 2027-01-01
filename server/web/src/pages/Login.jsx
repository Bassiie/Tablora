import { useEffect, useRef, useState } from 'react';
import { Box, Link, Typography } from '@mui/material';
import Key from '@mui/icons-material/Key';
import LoginIcon from '@mui/icons-material/Login';
import { api, organization } from '../api.js';
import { base, named } from '../base.js';
import { Dim, Field, Form, Note, Page, PageTitle, RunButton, Submit } from '../components/ui.jsx';
import { LanguageMenu } from '../components/Layout.jsx';
import { CompanyLogo, Logo } from '../components/Logo.jsx';
import { t } from '../i18n.js';
import { canPasskey, usePasskey } from '../passkey.js';
import { entered, toProvider } from '../session.js';
import { useStore } from '../store.js';
import picture from '../login.svg';

export function Login() {
  const [needCode, setNeedCode] = useState(false);
  const [provider, setProvider] = useState(null);
  const [canForget, setCanForget] = useState(false);
  const [forgot, setForgot] = useState(null); // null, 'ask' or 'sent'
  const code = useRef(null);
  const { organizations, logo } = useStore();
  const [org, setOrg] = useState(organization.get);
  const choose = () => organizations && organization.set(org.trim().toLowerCase());
  const askProvider = () => { choose(); api('GET', 'login/oidc').then((r) => { setProvider(r.name); setCanForget(r.forgot); }, () => { setProvider(null); setCanForget(false); }); };
  useEffect(askProvider, []);
  useEffect(() => { if (needCode) code.current.focus(); }, [needCode]);
  const login = async (f) => {
    choose();
    try {
      await api('POST', 'login', { username: f.get('user'), password: f.get('pw'), code: (f.get('code') || '').trim() });
    } catch (e) {
      if (!e.needCode) throw e;
      if (!needCode) return setNeedCode(true);
      code.current.value = '';
      code.current.focus();
      throw e;
    }
    await entered();
  };
  const ask = async (f) => { choose(); await api('POST', 'login/forgot', { name: f.get('name') }); setForgot('sent'); };
  const passkey = async () => {
    choose();
    await api('POST', 'login/passkey', { credential: await usePasskey('login/passkey/options') });
    await entered();
  };
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'repeat(2, minmax(0, 1fr))' }, minHeight: '100vh', bgcolor: 'background.paper' }}>
      <Box component="main" sx={{ display: 'flex', flexDirection: 'column', p: { xs: 2, sm: 3 } }}>
        <Box sx={{ alignSelf: 'flex-end', color: 'text.secondary' }}><LanguageMenu /></Box>
        {forgot && (
          <Box component={Form} onSend={ask} sx={{ width: '100%', maxWidth: 360, m: 'auto', py: 4 }}>
            {(busy) => (
              <Page>
                <PageTitle>{t('Forgot password')}</PageTitle>
                {base && named && <Dim>{t('Organization')}: {named}</Dim>}
                {!base && organizations && org && <Dim>{t('Organization')}: {org}</Dim>}
                {forgot === 'sent' ? <Note severity="success">{t('If this account exists, has an e-mail address and may do this, a message with a link is on its way. The link works for an hour. Did you get nothing? Ask an administrator.')}</Note> : (
                  <>
                    <Typography>{t('You get a message with a link to choose a new password.')}</Typography>
                    <Field label={t('User name or e-mail address')} name="name" autoComplete="username" autoFocus required htmlInput={{ autoCapitalize: 'none', maxLength: 254 }} />
                    <Submit busy={busy}>{t('Send the link')}</Submit>
                  </>
                )}
                <Link component="button" type="button" variant="body2" onClick={() => setForgot(null)} sx={{ alignSelf: 'flex-start' }}>{t('Back to logging in')}</Link>
              </Page>
            )}
          </Box>
        )}
        {!forgot && <Box component={Form} onSend={login} sx={{ width: '100%', maxWidth: 360, m: 'auto', py: 4 }}>
          {(busy) => (
            <Page>
              {logo ? <CompanyLogo src={logo} height={80} width="100%" sx={{ alignSelf: 'flex-start', maxWidth: '100%' }} />
                : <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}><Logo size={40} /><Typography component="strong" sx={{ fontSize: '1.375rem', fontWeight: 700 }}>Tablora</Typography></Box>}
              <PageTitle>{t('Log in')}</PageTitle>
              {base && named && <Dim>{t('Organization')}: {named}</Dim>}
              {organizations && <Field label={t('Organization')} name="organization" value={org} onChange={(e) => { setOrg(e.target.value); setNeedCode(false); }} onBlur={() => org.trim().toLowerCase() !== organization.get() && askProvider()} autoComplete="organization" help={t('The short name of your organization. Leave it empty for the main one.')} htmlInput={{ autoCapitalize: 'none', maxLength: 40 }} />}
              <Field label={t('User name')} name="user" autoComplete="username" autoFocus required htmlInput={{ autoCapitalize: 'none' }} />
              <Field label={t('Password')} name="pw" type="password" autoComplete="current-password" required />
              {needCode && <Field label={t('Code from your authenticator app, or a recovery code')} name="code" inputRef={code} autoComplete="one-time-code" required htmlInput={{ autoCapitalize: 'none' }} />}
              <Submit busy={busy}>{t('Log in')}</Submit>
              {canPasskey() && <RunButton startIcon={<Key />} onRun={passkey}>{t('Log in with a passkey')}</RunButton>}
              {provider && <RunButton startIcon={<LoginIcon />} onRun={() => { choose(); return toProvider('login/oidc'); }}>{t('Log in with {name}', { name: provider })}</RunButton>}
              {canForget && <Link component="button" type="button" variant="body2" onClick={() => setForgot('ask')} sx={{ alignSelf: 'flex-start' }}>{t('Forgot password')}</Link>}
              {base && <Link href="/" variant="body2">{t('Log in to another organization')}</Link>}
            </Page>
          )}
        </Box>}
      </Box>
      <Box sx={{ display: { xs: 'none', md: 'block' }, position: 'relative', bgcolor: '#10241f' }}>
        <Box component="img" src={picture} alt="" sx={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover' }} />
      </Box>
    </Box>
  );
}
