import { Typography } from '@mui/material';
import { api } from '../../api.js';
import { Dim, Facts, Note, RunButton, Section } from '../../components/ui.jsx';
import { msg, t, when } from '../../i18n.js';
import { may, useDb } from '../../store.js';

const OLD_LIST = 7 * 86400_000;

/** [severity, title, explanation] */
const RESULTS = {
  verified: ['success', msg('Proven unmodified'), msg('The hardware confirms that the bootloader is locked and that Android is the one of the manufacturer.')],
  custom: ['warning', msg('Locked, with its own system'), msg('The bootloader is locked, but the system was signed by someone other than the manufacturer. That is normal for a system such as GrapheneOS. If you did not install one, do not trust this tablet. You can compare the fingerprint below with the one that the maker of the system publishes.')],
  modified: ['error', msg('Modified or unlocked'), msg('The bootloader is unlocked or Android was modified. What this tablet reports about itself may be wrong.')],
  unsupported: ['info', msg('Cannot be proven'), msg('Many older or cheaper tablets and all emulators cannot do this, so it does not mean that something is wrong. A modified tablet can pretend the same, so it is no proof that all is well either.')],
  failed: ['warning', msg('Check failed'), msg('It is tried again by itself.')],
};
const LEVELS = { tee: msg('Secure part of the processor (TEE)'), strongbox: msg('Separate security chip (StrongBox)') };
const BOOT = { verified: msg('System of the manufacturer'), selfSigned: msg('System with its own key'), unverified: msg('Unknown, because the bootloader is unlocked'), failed: msg('Damaged or modified') };

function Result({ a }) {
  const [severity, title, text] = RESULTS[a.status];
  const { android, patch } = a.differs || {};
  const revoked = a.listAt ? t('Checked with the list of {time}', { time: when(a.listAt) }) : t('Not checked');
  const rows = [
    [t('Checked'), when(a.at)],
    ...(a.level ? [
      [t('Bootloader'), a.locked ? t('Locked') : t('Not locked')], [t('System'), t(BOOT[a.boot])], [t('Android according to the hardware'), a.android],
      [t('Security patch according to the hardware'), a.patch], [t('Proof from'), t(LEVELS[a.level])], [t('Revoked keys'), revoked], [t('Fingerprint of the system'), a.bootKey],
    ] : []),
  ].filter(([, v]) => v);
  return (
    <>
      <Note severity={severity}><Typography variant="subtitle2" component="p">{t(title)}</Typography>{a.reason && `${t(a.reason.msg)}. `}{t(text)}</Note>
      {a.error && <Note severity="warning">{t('The last attempt failed on {time}, so this is an earlier result: {reason}', { time: when(a.error.at), reason: t(a.error.msg) })}</Note>}
      {android && <Note severity="warning">{t('The app reports Android {app}, but the hardware says {hardware}.', { app: android, hardware: a.android })}</Note>}
      {patch && <Note severity="warning">{t('The app reports security patch {app}, but the hardware says {hardware}.', { app: patch, hardware: a.patch })}</Note>}
      {a.app === 'package' && <Dim small>{t('The signature of the MDM app was not compared, because no APK of it was uploaded to this server.')}</Dim>}
      {a.app === 'unnamed' && <Dim small>{t('This version of Android did not say which app asked for the proof.')}</Dim>}
      {a.listAt && a.at - a.listAt > OLD_LIST && <Note severity="warning">{t('The list of revoked keys was old at the time of this check.')}</Note>}
      <Facts rows={rows} />
    </>
  );
}

export function Authenticity({ d }) {
  const db = useDb();
  if (!d.info.versionCode) return null; // never connected
  const able = d.info.features?.includes('attestation');
  return (
    <Section title={t('Authenticity')} action={able && may(db, 'config') && <RunButton disabled={!d.online} onRun={() => api('POST', `devices/${d.id}/attestation`)}>{t('Check now')}</RunButton>}>
      {!able && <Note severity="warning">{t('Update the MDM app on this tablet to check whether the tablet is unmodified.')}</Note>}
      {d.attestation ? <Result a={d.attestation} /> : able && <Dim>{t('Not checked yet. This happens by itself once the tablet is online.')}</Dim>}
      <Dim small>{t('The security hardware of the tablet proves which Android it runs. This is checked weekly and after an update.')}</Dim>
    </Section>
  );
}
