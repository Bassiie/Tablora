import { Box } from '@mui/material';
import { api, reload } from '../api.js';
import { Dim, Field, Form, Page, PageTitle, RunButton, Section, Submit, useVersion } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { toProvider } from '../session.js';
import { useDb } from '../store.js';
import { Security } from './Security.jsx';
import { TwoFactor } from './TwoFactor.jsx';

/** The account at the OpenID Connect provider. */
function Provider({ me, name }) {
  if (!name && !me.provider) return null;
  const unlink = async () => { await api('DELETE', 'me/oidc'); await reload(); };
  return (
    <Section title={t('Log in with {name}', { name: name || 'OpenID Connect' })}>
      <Dim small>{me.provider ? t('Linked with {account}. A login through the provider ends after 12 hours at most.', { account: me.provider }) : t('Link your account at the provider, and you can log in with it. The provider then also takes care of two-factor authentication.')}</Dim>
      <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
        {name && <RunButton onRun={() => toProvider('me/oidc')}>{me.provider ? t('Link another account') : t('Link account')}</RunButton>}
        {me.provider && me.hasPassword && <RunButton danger confirm={t('Remove the link? You then log in with your password again.')} onRun={unlink}>{t('Remove link')}</RunButton>}
      </Box>
    </Section>
  );
}

export function Account() {
  const { me, provider } = useDb();
  const [version, renew] = useVersion();
  return (
    <Page sx={{ maxWidth: 720 }}>
      <PageTitle>{me.username}</PageTitle>
      <Provider me={me} name={provider} />
      {me.hasPassword && <Section title={t('Change password')}>
        <Form key={version} ok={t('Password changed')} onSend={async (f) => { await api('POST', 'me/password', { current: f.get('current'), next: f.get('next') }); renew(); }}>
          {(busy) => (
            <Page>
              <input type="text" name="u" defaultValue={me.username} autoComplete="username" hidden />
              <Field label={t('Current password')} name="current" type="password" autoComplete="current-password" required />
              <Field label={t('New password, at least 8 characters')} name="next" type="password" autoComplete="new-password" required htmlInput={{ minLength: 8 }} />
              <Box><Submit busy={busy}>{t('Change')}</Submit></Box>
            </Page>
          )}
        </Form>
      </Section>}
      {me.hasPassword && <TwoFactor />}
      <Security />
    </Page>
  );
}
