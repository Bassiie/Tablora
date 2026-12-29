import { Box } from '@mui/material';
import { api } from '../api.js';
import { Field, Form, Page, PageTitle, Section, Submit, useVersion } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { useDb } from '../store.js';
import { Security } from './Security.jsx';
import { TwoFactor } from './TwoFactor.jsx';

export function Account() {
  const { me } = useDb();
  const [version, renew] = useVersion();
  return (
    <Page sx={{ maxWidth: 720 }}>
      <PageTitle>{me.username}</PageTitle>
      <Section title={t('Change password')}>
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
      </Section>
      <TwoFactor />
      <Security />
    </Page>
  );
}
