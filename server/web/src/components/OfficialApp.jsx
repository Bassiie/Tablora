import { CircularProgress, Link, Typography } from '@mui/material';
import { api, confirmFirst, reload } from '../api.js';
import { waits } from '../bulk.js';
import { t } from '../i18n.js';
import { useDb } from '../store.js';
import { Dim, Note, Row, RunButton, Section } from './ui.jsx';

/** Lets the server fetch our own MDM app from GitHub, now and for new versions. */
export const fetchOfficialApp = async () => {
  await confirmFirst();
  await api('POST', 'app-sources', { kind: 'agent' });
  await reload();
};

const state = (db) => {
  const versions = db.releases.filter((r) => r.package === db.agentPackage);
  return { versions, source: db.appSources?.find((s) => s.kind === 'agent'), own: versions.some((r) => r.cert !== db.officialCert) };
};
const UseIt = () => <RunButton variant="contained" ok={t('The MDM app is being fetched from GitHub')} onRun={fetchOfficialApp}>{t('Use the app from GitHub')}</RunButton>;
const Choice = () => <Typography>{t('Tablora can fetch the MDM app from GitHub, and new versions after that. You can also build it yourself and upload it. Choose once: a tablet refuses an app with another signature until you reset it.')}</Typography>;

/** Whether there is an MDM app, or one on its way. */
export const hasApp = (db) => { const { versions, source } = state(db); return !!source || versions.length > 0; };

/** Where the MDM app comes from, as long as that is not in the list of sources. */
export function OfficialApp() {
  const { source, own } = state(useDb());
  if (source) return null;
  return (
    <Section title={t('MDM app')}>
      {own ? <Dim>{t('The MDM app here is signed with your own key. Upload new versions yourself.')}</Dim> : <><Choice /><Row><UseIt /></Row></>}
    </Section>
  );
}

/** For the page to add a tablet: without the MDM app there is no QR code. */
export function MissingApp() {
  const db = useDb();
  const { versions, source } = state(db);
  if (versions.some((r) => r.cert && !waits(r))) return null;
  if (source?.busy) return <Note><Row><CircularProgress size={16} />{t('The MDM app is being fetched from GitHub')}</Row></Note>;
  return (
    <Note severity="warning">
      {t('Without the MDM app no QR code can be made.')} {versions.length > 0 && `${t('The one that is here is held back or still in the cooldown. Release it first.')} `}<Link href="#/apps">{t('Updates & apps')}</Link>
      {source?.error && <Typography variant="body2">{t(source.error.msg, source.error.params)}</Typography>}
      {db.me.admin && !source && !versions.length && <><Choice /><Row sx={{ mt: 1 }}><UseIt /></Row></>}
    </Note>
  );
}
