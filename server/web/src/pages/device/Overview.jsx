import { useState } from 'react';
import { Box, Slider, Typography } from '@mui/material';
import { act, api, run } from '../../api.js';
import { ScreenLock } from '../../components/ScreenLock.jsx';
import { Facts, Field, Row, RunButton, Section } from '../../components/ui.jsx';
import { msg, size, t, when } from '../../i18n.js';
import { may, useDb } from '../../store.js';
import { Authenticity } from './Authenticity.jsx';
import { Lost } from './Lost.jsx';
import { Messages } from './Messages.jsx';

/** Where the key is with which the tablet logs in. */
const KEYS = { strongbox: msg('Key in a separate security chip'), tee: msg('Key in the secure part of the processor'), software: msg('Key protected by Android') };

/** What the security hardware says about the key, or else what the tablet says about it. */
const loginKey = (d) => {
  const p = d.keyProof;
  if (p?.level) return `${t(KEYS[p.level])} (${t('proven by the hardware')})`;
  const why = p?.status === 'failed' ? `${t('the proof was not accepted')}: ${t(p.reason?.msg)}` : t('not proven');
  return `${t(KEYS[d.info.keyLevel] || KEYS.software)} (${why})`;
};

/** What the tablet does with the APNs of its profiles. */
const APN = {
  active: msg('In use'), trial: msg('Being tried out'), waiting: msg('Set, will be tried out as soon as the tablet uses mobile data'), otherSim: msg('Not in use: there is none for this SIM card'),
  noTelephony: msg('Not applicable: this tablet has no mobile network'), failed: msg('Refused, the previous ones are in use'),
};

function Status({ d }) {
  const s = d.state, i = d.info;
  const yes = (v) => (v ? t('Yes') : t('No'));
  const free = (a, b) => b && t('{free} of {total}', { free: size(a), total: size(b) });
  const rows = [
    [t('Battery'), s.battery != null && `${s.battery}%${s.charging ? `, ${t('charging')}` : ''}`],
    [t('Screen'), s.screen != null && (s.screen ? t('On') : t('Off'))],
    [t('Kiosk'), s.locked != null && (s.locked ? t('Locked') : t('Not locked'))],
    [t('Lock code'), s.lockSecure != null && (!s.lockSecure ? t('None') : s.lockSufficient === false ? t('Too simple') : t('Set'))],
    [t('Motion'), d.config?.motionEnabled && !s.motionError && yes(s.motion)],
    [t('Proximity'), d.config?.proximityWake && !s.proximityError && yes(s.near)],
    [t('Proximity sensor'), i.proximity != null && (i.proximity ? t('Present') : t('Not present'))],
    [t('Connection'), d.secure != null && (d.secure ? t('Encrypted (https)') : t('Unencrypted (http)'))],
    [t('Login of the tablet'), i.versionCode && (d.ownKey ? loginKey(d) : t('Token in the storage of the app'))],
    [t('Wrong PIN attempts'), s.pinFails && `${s.pinFails}${s.pinBlockedUntil > Date.now() ? `, ${t('blocked until {time}', { time: when(s.pinBlockedUntil) })}` : ''}`],
    [t('Page'), s.currentUrl], [t('IP address'), s.ip], [t('Wifi'), s.wifiRssi > -127 && s.wifiRssi && `${s.wifiRssi} dBm`],
    [t('Network settings'), s.networkTrial && t('Being tried out')],
    [t('APNs'), Object.hasOwn(APN, s.apn) && t(APN[s.apn])],
    [t('Free storage'), free(s.storageFree, s.storageTotal)], [t('Free memory'), free(s.ramFree, s.ramTotal)],
    [t('Device'), `${i.manufacturer || ''} ${i.model || ''}`.trim()], [t('Android'), i.android], [t('Security patch'), i.patch],
    [t('Android update'), s.pendingUpdate && t('Waiting since {time}', { time: when(s.pendingUpdate) })],
    [t('WebView'), i.webview], [t('MDM app'), i.versionName],
    [t('Compliance'), d.compliance && (d.compliance.length ? t('Not compliant') : t('Compliant'))],
    [t('Profile items checked'), d.sync && when(d.sync.at)],
  ];
  return <Facts rows={rows.filter((r) => r[1])} />;
}

/** Follows the tablet, except while it is being dragged. */
function Level({ d, name, label }) {
  const [dragged, setDragged] = useState(null);
  const send = async (_, value) => {
    await run(() => act(d.id, name, { value }));
    setDragged(null);
  };
  return (
    <Box>
      <Typography variant="body2" color="textSecondary">{label}</Typography>
      <Box sx={{ px: 1 }}><Slider aria-label={label} min={0} max={100} valueLabelDisplay="auto" value={dragged ?? d.state[name] ?? 50} onChange={(_, v) => setDragged(v)} onChangeCommitted={send} /></Box>
    </Box>
  );
}

export function UnlockFields({ minutes, onChange }) {
  const times = [5, 15, 30, 60, 240].map((n) => [n, t('{count} minutes', { count: n })]);
  return <Field label={t('Unlock for')} value={minutes} onChange={(e) => onChange(e.target.value)} options={times} help={t('After that the kiosk locks by itself, also without a network.')} />;
}

function Unlock({ d }) {
  const [minutes, setMinutes] = useState(15);
  return (
    <Section title={t('Kiosk')}>
      <UnlockFields minutes={minutes} onChange={setMinutes} />
      <Box><RunButton disabled={!d.online} confirm={t('Unlock the kiosk of {name} for {count} minutes? Everyone at the tablet can then use all of Android.', { name: d.name, count: minutes })} ok={t('Kiosk unlocked')} onRun={() => act(d.id, 'unlock', { minutes })}>{t('Unlock kiosk')}</RunButton></Box>
    </Section>
  );
}

/** What to ask before restarting. */
export const restartQuestion = (d) => (d.state.lockSecure ? t('Restart {name} now? It has a lock code, so it stays offline until somebody enters that on the tablet.', { name: d.name }) : t('Restart {name} now?', { name: d.name }));

export function Overview({ d }) {
  const db = useDb();
  const button = (label, action, args) => <RunButton onRun={() => act(d.id, action, args)}>{label}</RunButton>;
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))', gap: 2, alignItems: 'start' }}>
      <Section title={t('Status')}>
        <Status d={d} />
        {d.update && may(db, 'apps') && <Box><RunButton variant="contained" ok={t('Update sent')} onRun={() => api('POST', `devices/${d.id}/install/${d.update.id}`)}>{t('Update to {version}', { version: d.update.versionName })}</RunButton></Box>}
      </Section>
      {may(db, 'control') && (
        <Section title={t('Control')}>
          <Row>{button(t('Screen on'), 'screen', { on: true })}{button(t('Screen off'), 'screen', { on: false })}{button(t('To start screen'), 'home')}{button(t('Reload page'), 'reload')}</Row>
          <Level d={d} name="brightness" label={t('Brightness')} />
          <Level d={d} name="volume" label={t('Volume')} />
          <Box><RunButton danger confirm={restartQuestion(d)} ok={t('Tablet is restarting')} onRun={() => act(d.id, 'reboot')}>{t('Restart tablet')}</RunButton></Box>
        </Section>
      )}
      {may(db, 'config') && d.config?.kiosk && <Unlock d={d} />}
      {may(db, 'control') && d.info.features?.includes('screenLock') && <ScreenLock d={d} admin={db.me.admin} />}
      {may(db, 'control') && <Messages d={d} />}
      <Authenticity d={d} />
      {db.me.admin && <Lost key={d.lost?.at} d={d} />}
    </Box>
  );
}
