import { useEffect, useState } from 'react';
import { Box, Step, StepLabel, Stepper, Typography } from '@mui/material';
import { api, reload } from '../api.js';
import { PlainLayout } from '../components/Layout.jsx';
import { Dim, Field, Form, Note, Page, PageTitle, Row, RunButton, Section, Submit } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { start } from '../session.js';
import { go, useStore } from '../store.js';
import { HomeAssistantPanel, ServerPanel } from './Connect.jsx';

const Frame = ({ step, children }) => (
  <PlainLayout width={860}>
    <Page sx={{ gap: 1 }}>
      <PageTitle>{t('Set up Tablora')}</PageTitle>
      <Stepper activeStep={step} alternativeLabel>
        {[t('Account'), t('Address'), t('Home Assistant'), t('Done')].map((x, i) => <Step key={i}><StepLabel>{x}</StepLabel></Step>)}
      </Stepper>
      {children}
    </Page>
  </PlainLayout>
);

/** Step 1, before anyone can log in. */
export function SetupAccount() {
  const { setupAllowed, language } = useStore();
  if (!setupAllowed) return <Frame step={0}><Note severity="error">{t('The first setup is only possible from your own network')}</Note></Frame>;
  const create = async (f) => {
    if (f.get('pw') !== f.get('pw2')) throw new Error(t('The passwords are not the same'));
    await api('POST', 'setup', { username: f.get('user'), password: f.get('pw'), code: f.get('code'), language });
    await start();
  };
  return (
    <Frame step={0}>
      <Section title={t('Create the administrator')} sx={{ width: '100%', maxWidth: 460, alignSelf: 'center' }}>
        <Form onSend={create}>
          {(busy) => (
            <Page>
              <Dim>{t('With this account you manage everything. You can add other users later.')}</Dim>
              <Field label={t('Setup code')} name="code" autoComplete="off" autoFocus required htmlInput={{ autoCapitalize: 'characters', maxLength: 20 }}
                help={t('It is in the log of the server. In Docker: docker compose logs tablora')} />
              <Field label={t('User name')} name="user" autoComplete="username" required htmlInput={{ autoCapitalize: 'none', pattern: '[A-Za-z0-9._\\-]{2,40}', title: t('User name: 2 to 40 letters, digits, dots or dashes') }} />
              <Field label={t('Password (at least 8 characters)')} name="pw" type="password" autoComplete="new-password" required htmlInput={{ minLength: 8, maxLength: 200 }} />
              <Field label={t('Repeat password')} name="pw2" type="password" autoComplete="new-password" required />
              <Box><Submit busy={busy}>{t('Create account')}</Submit></Box>
            </Page>
          )}
        </Form>
      </Section>
    </Frame>
  );
}

/** The other steps, for a logged-in administrator. They can be skipped and opened again from Settings. */
export function SetupSteps() {
  const [step, setStep] = useState(1);
  const [s, setS] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { if (step < 3) api('GET', 'settings').then(setS, (e) => setError(e.message)); }, [step]);
  const next = () => { setS(null); setStep(step + 1); };
  if (step < 3) {
    const Panel = step === 1 ? ServerPanel : HomeAssistantPanel;
    return <Frame step={step}>{error ? <Note severity="error">{error}</Note> : s ? <Panel s={s} label={t('Save and continue')} skip={next} done={next} /> : <Dim>{t('Loading')}</Dim>}</Frame>;
  }
  const finish = (to) => async () => {
    await api('POST', 'setup/finish');
    go(to);
    await reload();
  };
  return (
    <Frame step={3}>
      <Section title={t('Tablora is ready')}>
        <Typography>{t('What to do next:')}</Typography>
        <Box component="ol" sx={{ my: 0 }}>
          <li>{t('Upload the MDM app (dist\\tablora.apk) under Updates & apps.')}</li>
          <li>{t('Create a profile with the start page and the kiosk settings.')}</li>
          <li>{t('Add a tablet with a QR code.')}</li>
          <li>{t('Choose a passphrase for the backups under Settings. Until then none are made.')}</li>
        </Box>
        <Dim>{t('Moving from another server? Restore its backup under Settings.')}</Dim>
        <Row>
          <RunButton variant="contained" onRun={finish('#/apps')}>{t('Upload the app')}</RunButton>
          <RunButton onRun={finish('#/')}>{t('To the overview')}</RunButton>
        </Row>
      </Section>
    </Frame>
  );
}
