import { useEffect, useState } from 'react';
import { Button, Typography } from '@mui/material';
import { api, organization } from '../api.js';
import { PlainLayout } from '../components/Layout.jsx';
import { Dim, Field, Form, Note, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { entered } from '../session.js';
import { useStore } from '../store.js';

/** Somebody who was invited chooses a password. */
export function Welcome() {
  const { join, language } = useStore();
  const [found, setFound] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { api('POST', 'login/invite/check', { code: join.code }).then(setFound, (e) => setError(e.message)); }, [join]);
  const accept = async (f) => {
    if (f.get('pw') !== f.get('pw2')) throw new Error(t('The passwords are not the same'));
    await api('POST', 'login/invite', { code: join.code, password: f.get('pw'), language });
    organization.set(found.organization || ''); // for the next time
    window.history.replaceState(null, '', '#/'); // the link has been used
    await entered();
  };
  const away = () => { window.history.replaceState(null, '', '#/'); window.location.reload(); };
  return (
    <PlainLayout width={460}>
      <Page>
        <PageTitle>{t('Your account for Tablora')}</PageTitle>
        {error && <><Note severity="error">{error}</Note><Row><Button onClick={away}>{t('Log in')}</Button></Row></>}
        {!error && !found && <Dim>{t('Loading')}</Dim>}
        {found && (
          <Section title={t('Choose a password')}>
            <Form onSend={accept}>
              {(busy) => (
                <Page>
                  {found.name && <Typography>{t('This is for the organization {name}.', { name: found.name })}</Typography>}
                  <Field label={t('User name')} name="user" value={found.username} autoComplete="username" htmlInput={{ readOnly: true }} />
                  <Field label={t('Password (at least 8 characters)')} name="pw" type="password" autoComplete="new-password" autoFocus required htmlInput={{ minLength: 8, maxLength: 200 }} />
                  <Field label={t('Repeat password')} name="pw2" type="password" autoComplete="new-password" required />
                  <Row><Submit busy={busy}>{t('Save and log in')}</Submit></Row>
                </Page>
              )}
            </Form>
          </Section>
        )}
      </Page>
    </PlainLayout>
  );
}
