import { Box, Button, Stack, Tab, Tabs, Typography } from '@mui/material';
import Check from '@mui/icons-material/Check';
import HomeIcon from '@mui/icons-material/HomeOutlined';
import Power from '@mui/icons-material/PowerSettingsNew';
import Refresh from '@mui/icons-material/Refresh';
import Warning from '@mui/icons-material/WarningAmber';
import { act, api } from '../../api.js';
import { SystemUpdateNote } from '../../components/SystemUpdate.jsx';
import { Note, OnlinePill, Page, PageTitle, Pill, Row, RunButton } from '../../components/ui.jsx';
import { msg, t, when } from '../../i18n.js';
import { may, useDb, useRoute } from '../../store.js';
import { Apps } from './Apps.jsx';
import { Config } from './Config.jsx';
import { Diagnostics } from './Diagnostics.jsx';
import { Files } from './Files.jsx';
import { Location } from './Location.jsx';
import { LostNotes } from './Lost.jsx';
import { Logs } from './Logs.jsx';
import { Overview, restartQuestion } from './Overview.jsx';
import { Screen } from './Screen.jsx';
import { Shell } from './Shell.jsx';
import { Usage, UsageAccess } from './Usage.jsx';

/** Names for commands in the queue. */
const COMMANDS = {
  message: msg('Show message'), loadUrl: msg('Open page'), clearWebData: msg('Clear website data'), relock: msg('Lock again'), volume: msg('Volume'), brightness: msg('Brightness'),
  'apps.uninstall': msg('Uninstall app'), install: msg('Install app'), reboot: msg('Restart'), wipe: msg('Factory reset'),
};

const NoteButton = (props) => <RunButton size="small" color="inherit" variant="text" {...props} />;

/** What is used most. The tab with the screen has its own buttons for this. */
const Actions = ({ d }) => (
  <Row>
    <RunButton startIcon={<Refresh />} onRun={() => act(d.id, 'reload')}>{t('Reload page')}</RunButton>
    <RunButton startIcon={<HomeIcon />} onRun={() => act(d.id, 'home')}>{t('To start screen')}</RunButton>
    <RunButton danger startIcon={<Power />} confirm={restartQuestion(d)} ok={t('Tablet is restarting')} onRun={() => act(d.id, 'reboot')}>{t('Restart tablet')}</RunButton>
  </Row>
);

function Head({ d, actions }) {
  const db = useDb();
  const up = d.online;
  const config = may(db, 'config');
  return (
    <Stack spacing={1.5}>
      <PageTitle action={actions && may(db, 'control') && <Actions d={d} />} note={(
        <Row sx={{ mt: 0.5 }}>
          <OnlinePill on={up} />
          {d.compliance && (d.compliance.length ? <Pill tone="warn" icon={Warning}>{t('Not compliant')}</Pill> : <Pill tone="ok" icon={Check}>{t('Compliant')}</Pill>)}
          <span>{[`${d.info.manufacturer || ''} ${d.info.model || ''}`.trim(), d.info.android && `Android ${d.info.android}`, !up && t('Last seen: {time}', { time: when(d.lastSeen) })].filter(Boolean).join(', ')}</span>
        </Row>
      )}>{d.name}</PageTitle>
      <LostNotes d={d} />
      <SystemUpdateNote d={d} />
      {d.install && <Note>{t(d.install.msg, d.install.params)}</Note>}
      {d.alerts.map((a, i) => <Note key={i} severity="error">{t(a.msg ?? a.text, a.params)} ({t('since {time}', { time: when(a.at) })})</Note>)}
      {d.compliance?.length > 0 && (
        <Note severity="error" action={up && config && <NoteButton ok={t('Checked')} onRun={() => api('POST', `devices/${d.id}/sync`)}>{t('Check again')}</NoteButton>}>
          {t('Not compliant:')} {d.compliance.map((c) => t(c.msg, c.params)).join('; ')}
        </Note>
      )}
      {d.queue.map((q) => (
        <Note key={q.id} severity={q.action === 'wipe' ? 'warning' : undefined} action={(q.action !== 'wipe' || db.me.admin) && <NoteButton ok={t('Cancelled')} confirm={q.action === 'wipe' && (q.confirmedAt ? t('{name} has already confirmed the factory reset, so it may no longer be possible to stop it. Take it off the list and no longer check whether it succeeded?', { name: d.name }) : t('Cancel the factory reset of {name}? The tablet will then not be erased.', { name: d.name }))} onRun={() => api('DELETE', `devices/${d.id}/queue/${q.id}`)}>{t('Cancel')}</NoteButton>}>
          {q.confirmedAt
            ? t('The tablet confirmed the factory reset at {time}. If it connects again after this, it was not erased; you then get a warning and it is tried again.', { time: when(q.confirmedAt) })
            : <>{t('In the queue:')} {t(COMMANDS[q.action] || q.action)}{q.package ? ` ${q.package}` : ''}, {q.by}, {when(q.at)}</>}
          {q.action === 'wipe' && !q.confirmedAt && `. ${t('Waits without an end date until the tablet is erased.')}`}{q.error && ` ${t('Last attempt failed: {reason}', { reason: t(q.error) })}`}
        </Note>
      ))}
      {up && d.state.motionError && <Note severity="warning">{t('Motion detection does not work:')} {t(d.state.motionError)}</Note>}
      {up && d.state.proximityError && <Note severity="warning">{t('Turning the screen on by proximity does not work:')} {t(d.state.proximityError)}</Note>}
      {up && d.secure === false && db.me.admin && db.httpsUrl && (
        <Note severity="warning" action={<NoteButton ok={t('The tablet is moving')} onRun={() => api('POST', `devices/${d.id}/move`)}>{t('Move to https')}</NoteButton>}>{t('This tablet still uses unencrypted http.')}</Note>
      )}
      {up && !d.info.deviceOwner && <Note severity="warning">{t('The app is not Device Owner. Kiosk mode and silent updates do not fully work now.')}</Note>}
      {up && !d.info.remote && <Note severity="warning">{t('The accessibility service is off, so the remote screen does not work. Turn it on in the Android settings under Accessibility, or from the admin menu after unlocking.')}</Note>}
      {up && d.state.setupDone === false && <Note severity="warning">{t('Permissions still have to be granted on the tablet. Kiosk mode starts after that.')}</Note>}
      {d.config?.usageScreen && <UsageAccess d={d} />}
      {d.config?.kiosk && d.state.lockSecure && <Note severity="warning">{t('This kiosk tablet has a lock code. After a restart it is unreachable until somebody enters the code, so remove it from the tablet.')}</Note>}
      {up && d.state.unlocked && (
        <Note severity="warning" action={config && <NoteButton ok={t('Locked')} onRun={() => act(d.id, 'relock')}>{t('Lock again')}</NoteButton>}>
          {d.state.unlockedRemotely ? t('The kiosk was unlocked remotely.') : t('The kiosk was unlocked on the tablet with the PIN.')}
          {d.state.relockAt > 0 && ` ${t('It locks again at {time}.', { time: when(d.state.relockAt) })}`}
        </Note>
      )}
    </Stack>
  );
}

export function Device() {
  const db = useDb();
  const [, id, wanted] = useRoute();
  const d = db.devices.find((x) => x.id === id);
  if (!d) return <Page><Typography>{t('This tablet no longer exists.')}</Typography><Box><Button href="#/">{t('Tablets')}</Button></Box></Page>;
  const tabs = [
    ['overview', t('Overview'), null, Overview], ['screen', t('Screen'), 'remote', Screen], ['files', t('Files'), 'files', Files],
    ['apps', t('Apps'), 'apps', Apps], ['location', t('Location'), 'location', Location], ['usage', t('Usage'), 'usage', Usage], ['logs', t('Logs'), 'logs', Logs], ['diagnostics', t('Diagnostics'), null, Diagnostics], ['shell', t('Script'), 'admin', Shell], ['settings', t('Settings'), 'config', Config],
  ].filter(([, , need]) => !need || may(db, need)); // 'admin' is no permission, so only administrators have it
  const [tab, , , Shown] = tabs.find(([k]) => k === wanted) || tabs[0];
  return (
    <Page>
      <Head d={d} actions={tab !== 'screen'} />
      <Box component="nav" sx={{ borderBottom: 1, borderColor: 'divider' }}>
        <Tabs value={tab} variant="scrollable" allowScrollButtonsMobile>{tabs.map(([k, label]) => <Tab key={k} value={k} label={label} component="a" href={`#/device/${d.id}/${k}`} />)}</Tabs>
      </Box>
      <Shown key={d.id} d={d} />
    </Page>
  );
}
