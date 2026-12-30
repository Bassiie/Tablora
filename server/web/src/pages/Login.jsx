import { useEffect, useRef, useState } from 'react';
import Key from '@mui/icons-material/Key';
import LoginIcon from '@mui/icons-material/Login';
import { api } from '../api.js';
import { Field, Form, Page, PageTitle, RunButton, Section, Submit } from '../components/ui.jsx';
import { PlainLayout } from '../components/Layout.jsx';
import { t } from '../i18n.js';
import { canPasskey, usePasskey } from '../passkey.js';
import { start, toProvider } from '../session.js';

export function Login() {
  const [needCode, setNeedCode] = useState(false);
  const [provider, setProvider] = useState(null);
  const code = useRef(null);
  useEffect(() => { api('GET', 'login/oidc').then((r) => setProvider(r.name), () => {}); }, []);
  useEffect(() => { if (needCode) code.current.focus(); }, [needCode]);
  const login = async (f) => {
    try {
      await api('POST', 'login', { username: f.get('user'), password: f.get('pw'), code: (f.get('code') || '').trim() });
    } catch (e) {
      if (!e.needCode) throw e;
      if (!needCode) return setNeedCode(true);
      code.current.value = '';
      code.current.focus();
      throw e;
    }
    await start();
  };
  const passkey = async () => {
    await api('POST', 'login/passkey', { credential: await usePasskey('login/passkey/options') });
    await start();
  };
  return (
    <PlainLayout width={400}>
      <Section sx={{ mt: { sm: 8 } }}>
        <Form onSend={login}>
          {(busy) => (
            <Page>
              <PageTitle>{t('Log in')}</PageTitle>
              <Field label={t('User name')} name="user" autoComplete="username" autoFocus required htmlInput={{ autoCapitalize: 'none' }} />
              <Field label={t('Password')} name="pw" type="password" autoComplete="current-password" required />
              {needCode && <Field label={t('Code from your authenticator app, or a recovery code')} name="code" inputRef={code} autoComplete="one-time-code" required htmlInput={{ autoCapitalize: 'none' }} />}
              <Submit busy={busy}>{t('Log in')}</Submit>
              {canPasskey() && <RunButton startIcon={<Key />} onRun={passkey}>{t('Log in with a passkey')}</RunButton>}
              {provider && <RunButton startIcon={<LoginIcon />} onRun={() => toProvider('login/oidc')}>{t('Log in with {name}', { name: provider })}</RunButton>}
            </Page>
          )}
        </Form>
      </Section>
    </PlainLayout>
  );
}
