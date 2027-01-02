import { useEffect, useRef, useState } from 'react';
import { Box, FormGroup, Link, Typography } from '@mui/material';
import { api, reload } from '../api.js';
import { Collapsible } from '../components/Collapsible.jsx';
import { ProfilePicker } from '../components/ProfilePicker.jsx';
import { Check, Code, DataTable, Dim, Field, Fields, Form, LABEL, Note, Page, PageTitle, Row, RunButton, Section, Submit } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { byName, profileNames, useDb } from '../store.js';
import { QrImage } from './TwoFactor.jsx';

const local = /^(localhost|127\.|\[)/.test(window.location.hostname);

function Enrollment({ r }) {
  const box = useRef(null);
  useEffect(() => { box.current.scrollIntoView({ behavior: 'smooth' }); }, [r]);
  const steps = [t('Reset the tablet to factory settings.'), t('Tap the same empty spot on the first welcome screen 6 times. The QR scanner opens.'), t('Scan this code and follow the steps. The app is loaded from this server.'), t('Grant the last permissions that Tablora asks for on the tablet.')];
  return (
    <Box ref={box} sx={{ scrollMarginTop: 80 }}>
      <Section title={r.name}>
        {r.qr ? (
          <Row sx={{ gap: 3 }}>
            <QrImage svg={r.qr} alt={t('QR code for setting up a tablet')} />
            <Box component="ol" sx={{ flex: 1, minWidth: 260 }}>{steps.map((x) => <Typography key={x} component="li" sx={{ mb: 1 }}>{x}</Typography>)}</Box>
          </Row>
        ) : <Note severity="warning">{t('No QR code: upload the MDM app first. The code below does work over USB.')}</Note>}
        {r.qr && r.wifiPassword && <Note severity="warning">{t('This QR code contains your wifi password. Do not share it or take a picture of it.')}</Note>}
        <Collapsible title={t('Set up over USB instead')}>
          <Typography>{t('Reset the tablet without a Google account, turn on USB debugging and run this in the project folder:')}</Typography>
          <Typography variant="body2">Windows (PowerShell)</Typography>
          <Code>{`.\\scripts\\provision.ps1 -Server ${r.server} -Token ${r.token}${r.pin ? ` -Pin ${r.pin}` : ''}`}</Code>
          <Typography variant="body2">{t('Linux or macOS')}</Typography>
          <Code>{`./scripts/provision.sh --server ${r.server} --token ${r.token}${r.pin ? ` --pin ${r.pin}` : ''}`}</Code>
        </Collapsible>
      </Section>
    </Box>
  );
}

export function AddTablet() {
  const db = useDb();
  const [picked, setPicked] = useState(() => db.profiles.filter((p) => p.id === 'default').map((p) => p.id));
  const [shown, setShown] = useState(null);
  const agent = db.releases.some((r) => r.package === db.agentPackage && r.cert && !r.held);
  const create = async (f) => {
    const r = await api('POST', 'enrollments', {
      server: f.get('server'), name: f.get('name'), profileIds: picked, groups: f.getAll('group'), maxUses: Number(f.get('uses')), hours: Number(f.get('hours')),
      wifi: { ssid: f.get('ssid'), password: f.get('wpw'), hidden: f.has('hidden'), quoted: f.has('quoted') },
    });
    await reload();
    setShown(r);
  };
  const withdraw = async (id) => {
    await api('DELETE', `enrollments/${id}`);
    if (shown?.id === id) setShown(null);
    await reload();
  };
  return (
    <Page>
      <PageTitle>{t('Add tablet')}</PageTitle>
      {!agent && <Note severity="warning">{t('First upload the MDM app (dist\\tablora.apk). Without an APK no QR code can be made.')} <Link href="#/apps">{t('Updates & apps')}</Link></Note>}
      <Section>
        <Form onSend={create}>
          {(busy) => (
            <Page>
              <Fields>
                <Field label={t('Address of this server as the tablet sees it')} name="server" type="url" required defaultValue={db.httpsUrl || (local ? '' : window.location.origin)} placeholder="https://192.168.1.10:8443" help={db.httpsUrl ? undefined : t('For an encrypted connection, first fill in the addresses under Settings.')} />
                <Field label={t('Name of the tablet')} name="name" placeholder={t('Living room')} htmlInput={{ maxLength: 50 }} />
                <ProfilePicker ids={picked} onChange={setPicked} />
                {db.groups.some((g) => !g.rules) && <Box><Typography variant="body2" sx={LABEL}>{t('Groups')}</Typography><FormGroup>{byName(db.groups.filter((g) => !g.rules)).map((g) => <Check key={g.id} name="group" value={g.id} label={g.name} />)}</FormGroup></Box>}
                <Page>
                  <Field label={t('Number of tablets with this code')} name="uses" type="number" defaultValue="1" required htmlInput={{ min: 1, max: 500 }} />
                  <Field label={t('Valid for (hours)')} name="hours" type="number" defaultValue="24" required htmlInput={{ min: 1, max: 720 }} />
                </Page>
                <Field label={t('Wifi network (optional)')} name="ssid" autoComplete="off" htmlInput={{ maxLength: 32 }} />
                <Field label={t('Wifi password')} name="wpw" type="password" autoComplete="off" htmlInput={{ maxLength: 63 }} />
                <Check label={t('Hidden network')} name="hidden" />
                <Check label={t('Network name in quotes (only if connecting to wifi fails)')} name="quoted" />
              </Fields>
              <Box><Submit busy={busy}>{t('Create QR code')}</Submit></Box>
            </Page>
          )}
        </Form>
      </Section>
      {shown && <Enrollment r={shown} />}
      {db.enrollments.length > 0 && (
        <Section title={t('Open codes')}>
          <DataTable head={[t('Name'), t('Profiles'), t('Used'), t('Valid until'), '']} rows={db.enrollments.map((x) => ({
            key: x.id,
            cells: [x.name, profileNames(db, x.profileIds), t('{uses} of {max}', { uses: x.uses, max: x.maxUses }), when(x.expiresAt),
              <Row sx={{ justifyContent: 'flex-end' }}>
                {x.canShow ? <RunButton size="small" onRun={async () => setShown(await api('GET', `enrollments/${x.id}`))}>{t('Show QR code')}</RunButton> : <Dim small>{t('Cannot be shown again')}</Dim>}
                <RunButton size="small" danger onRun={() => withdraw(x.id)}>{t('Withdraw')}</RunButton>
              </Row>],
          }))} />
        </Section>
      )}
    </Page>
  );
}
