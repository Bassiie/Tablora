import { useEffect, useState } from 'react';
import { Box, Button, Step, StepLabel, Stepper, Typography } from '@mui/material';
import { api, organization, reload } from '../api.js';
import { PlainLayout } from '../components/Layout.jsx';
import { fetchOfficialApp, hasApp } from '../components/OfficialApp.jsx';
import { Dim, Field, Fields, FileButton, Form, Note, Page, PageTitle, Row, RunButton, Section, Submit } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { entered } from '../session.js';
import { byName, go, setState, useDb, useStore } from '../store.js';
import { HomeAssistantPanel, ServerPanel } from './Connect.jsx';

/** Another organization has no address of its own to fill in. */
const Frame = ({ step, short, several, children }) => (
  <PlainLayout width={860}>
    <Page sx={{ gap: 1 }}>
      <PageTitle>{t('Set up Tablora')}</PageTitle>
      <Stepper activeStep={short && step ? step - 2 : several && step === 4 ? 3 : step} alternativeLabel>
        {[t('Account'), ...(short ? [] : [t('Address'), t('Organizations')]), ...(several ? [] : [t('Home Assistant')]), t('Done')].map((x, i) => <Step key={i}><StepLabel>{x}</StepLabel></Step>)}
      </Stepper>
      {children}
    </Page>
  </PlainLayout>
);

const card = { width: '100%', maxWidth: 460, alignSelf: 'center' };
const CodeField = () => {
  const { join } = useStore();
  if (join) return <input type="hidden" name="code" value={join.code} />;
  return (
    <Field label={t('Setup code')} name="code" autoComplete="off" autoFocus required htmlInput={{ autoCapitalize: 'characters', maxLength: 20 }}
      help={t('It is in the log of the server. In Docker: docker compose logs tablora')} />
  );
};

/** Not back to the link, which has been used. */
const leave = () => { window.history.replaceState(null, '', '#/'); window.location.reload(); };

/** Instead of a new account: everything from a backup, for example of the previous server. */
function RestoreBackup({ onBack }) {
  const [file, setFile] = useState(null);
  const [done, setDone] = useState(false);
  // Loads the page again: the certificate of the server can be a different one now, which the browser only asks about for a page.
  if (done) {
    return (
      <Section title={t('The backup was restored')} sx={card}>
        <Typography>{t('Log in with an account from the backup.')}</Typography>
        <Dim>{t('Your browser may warn about the certificate again, because it also comes from the backup.')}</Dim>
        <Note>{t('Workflows are switched off and scheduled rollouts were left out. Check them after logging in.')}</Note>
        <Box><Button variant="contained" onClick={leave}>{t('Log in')}</Button></Box>
      </Section>
    );
  }
  const restore = async (f) => {
    if (!file) throw new Error(t('Choose a backup first'));
    const code = f.get('code');
    await api('POST', 'setup/check', { code });
    await api('PUT', 'setup/restore', file, { 'X-Setup-Code': encodeURIComponent(code), 'X-Passphrase': encodeURIComponent(f.get('passphrase')) });
    setDone(true);
  };
  return (
    <Section title={t('Restore from a backup')} sx={card}>
      <Form onSend={restore}>
        {(busy) => (
          <Page>
            <Dim>{t('Everything comes from the backup: tablets, profiles, apps, settings and users. Afterwards you log in with an account from the backup.')}</Dim>
            <CodeField />
            <Row><FileButton accept=".backup" disabled={busy} onFiles={([x]) => setFile(x)}>{t('Choose file')}</FileButton>{file && <Typography sx={{ overflowWrap: 'anywhere', minWidth: 0 }}>{file.name}</Typography>}</Row>
            <Field label={t('Passphrase of this backup')} name="passphrase" type="password" autoComplete="off" help={t('Leave empty if the backup is not encrypted.')} />
            <Row><Submit busy={busy}>{t('Restore')}</Submit><Button disabled={busy} onClick={onBack}>{t('Create a new account instead')}</Button></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

/** Step 1, before anyone can log in. */
export function SetupAccount() {
  const { setupAllowed, language, join } = useStore();
  const [restoring, setRestoring] = useState(false);
  const [found, setFound] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { if (join) api('POST', 'setup/check', { code: join.code }).then((r) => { setFound(r); organization.set(r.code); }, (e) => setError(e.message)); }, [join]);
  if (error) return <Frame step={0} short><Note severity="error">{error}</Note></Frame>;
  if (join && !found) return <Frame step={0} short><Dim>{t('Loading')}</Dim></Frame>;
  if (!join && !setupAllowed) return <Frame step={0}><Note severity="error">{t('The first setup is only possible from your own network')}</Note></Frame>;
  if (restoring) return <Frame step={0} short={!!join}><RestoreBackup onBack={() => setRestoring(false)} /></Frame>;
  const create = async (f) => {
    if (f.get('pw') !== f.get('pw2')) throw new Error(t('The passwords are not the same'));
    await api('POST', 'setup', { username: f.get('user'), password: f.get('pw'), code: f.get('code'), language });
    if (join) window.history.replaceState(null, '', '#/');
    await entered();
  };
  return (
    <Frame step={0} short={!!join}>
      <Section title={t('Create the administrator')} sx={card}>
        <Form onSend={create}>
          {(busy) => (
            <Page>
              {join && <Typography>{t('This is for the organization {name}.', { name: found.name })}</Typography>}
              <Dim>{t('With this account you manage everything. You can add other users later.')}</Dim>
              <CodeField />
              <Field label={t('User name')} name="user" autoComplete="username" required htmlInput={{ autoCapitalize: 'none', pattern: '[A-Za-z0-9._\\-]{2,40}', title: t('User name: 2 to 40 letters, digits, dots or dashes') }} />
              <Field label={t('Password (at least 8 characters)')} name="pw" type="password" autoComplete="new-password" required htmlInput={{ minLength: 8, maxLength: 200 }} />
              <Field label={t('Repeat password')} name="pw2" type="password" autoComplete="new-password" required />
              <Row><Submit busy={busy}>{t('Create account')}</Submit><Button disabled={busy} onClick={() => setRestoring(true)}>{t('Restore from a backup')}</Button></Row>
            </Page>
          )}
        </Form>
      </Section>
    </Frame>
  );
}

/** A short name to start with: "School Noord" becomes school-noord. */
const shortOf = (name) => name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/** One organization, which is the server itself, or several next to it. */
function OrganizationsPanel({ next }) {
  const db = useDb();
  const [several, setSeveral] = useState(!!db.manageOnly);
  const [name, setName] = useState('');
  const [code, setCode] = useState(null); // null follows the name
  const add = async () => {
    await api('PUT', 'manage-only', { on: true });
    await api('POST', 'organizations', { name, code: code ?? shortOf(name), mine: true });
    setName('');
    setCode(null);
    setState({ organizations: true });
    await reload();
  };
  const save = async () => { await api('PUT', 'manage-only', { on: several }); await reload(); next(several); };
  return (
    <Section title={t('Organizations')}>
      <Page>
        <Field label={t('What is this server for?')} value={several ? 'several' : 'one'} onChange={(e) => setSeveral(e.target.value === 'several')} options={[['one', t('One organization')], ['several', t('Several organizations')]]}
          help={several ? t('Each organization gets its own tablets, settings and address. This address only manages the server.') : t('The simplest choice. You can still add organizations later.')} />
        {several && (
          <>
            {db.others.length > 0 && <Box component="ul" sx={{ my: 0 }}>{byName(db.others).map((o) => <li key={o.id}>{o.name}</li>)}</Box>}
            <Form onSend={add}>
              {(busy) => (
                <Page>
                  <Fields>
                    <Field label={t('Name')} value={name} onChange={(e) => setName(e.target.value)} required autoComplete="off" htmlInput={{ maxLength: 60 }} />
                    <Field label={t('Short name')} value={code ?? shortOf(name)} onChange={(e) => setCode(e.target.value)} required autoComplete="off" htmlInput={{ autoCapitalize: 'none', minLength: 3, maxLength: 40 }} help={t('Letters, digits and dashes. It is in the address of the organization: {address}', { address: `${window.location.origin}/o/${code ?? (shortOf(name) || 'north')}/` })} />
                  </Fields>
                  <Row><Submit busy={busy}>{t('Add organization')}</Submit></Row>
                </Page>
              )}
            </Form>
            <Dim small>{t('You become the administrator of what you add here. This is not needed now: you can do it later under Organizations.')}</Dim>
          </>
        )}
        <Row><RunButton variant="contained" disabled={!!name.trim() && several} onRun={save}>{t('Save and continue')}</RunButton></Row>
      </Page>
    </Section>
  );
}

/** The other steps, for a logged-in administrator. They can be skipped and opened again from Settings. */
export function SetupSteps() {
  const db = useDb();
  const short = !!db.organization, several = !!db.manageOnly;
  const [step, setStep] = useState(short ? 3 : 1);
  const [s, setS] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => { if (step === 1 || step === 3) api('GET', 'settings').then(setS, (e) => setError(e.message)); }, [step]);
  const next = () => { setS(null); setStep(step + 1); };
  if (step === 2) return <Frame step={2} several={several}><OrganizationsPanel next={(only) => { setS(null); setStep(only ? 4 : 3); }} /></Frame>;
  if (step < 4) {
    const Panel = step === 1 ? ServerPanel : HomeAssistantPanel;
    return <Frame step={step} short={short} several={several}>{error ? <Note severity="error">{error}</Note> : s ? <Panel s={s} label={t('Save and continue')} skip={next} done={next} /> : <Dim>{t('Loading')}</Dim>}</Frame>;
  }
  const finish = (to) => async () => {
    await api('POST', 'setup/finish');
    go(to);
    await reload();
  };
  return (
    <Frame step={4} short={short} several={several}>
      <Section title={t('Tablora is ready')}>
        <Typography>{t('What to do next:')}</Typography>
        <Box component="ol" sx={{ my: 0 }}>
          {several && <li>{t('Open an organization with the menu at the top, or add one under Organizations. Do the following in each of them.')}</li>}
          <li>{t('Get the MDM app: from GitHub, or upload one that you built yourself under Updates & apps.')}</li>
          <li>{t('Create a profile with the start page and the kiosk settings.')}</li>
          <li>{t('Add a tablet with a QR code.')}</li>
          <li>{t('Choose a passphrase for the backups under Settings. Until then none are made.')}</li>
        </Box>
        <Dim>{t('Moving from another server? Restore its backup under Settings.')}</Dim>
        <Row>
          {several ? <RunButton variant="contained" onRun={finish('#/organizations')}>{t('To the organizations')}</RunButton> : (
            <>
              <RunButton variant="contained" onRun={async () => { if (!hasApp(db)) await fetchOfficialApp(); await finish('#/apps')(); }}>{t('Use the app from GitHub')}</RunButton>
              <RunButton onRun={finish('#/apps')}>{t('Upload my own app')}</RunButton>
              <RunButton onRun={finish('#/')}>{t('To the overview')}</RunButton>
            </>
          )}
        </Row>
      </Section>
    </Frame>
  );
}
