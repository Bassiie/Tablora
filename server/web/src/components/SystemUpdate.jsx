import { api } from '../api.js';
import { t } from '../i18n.js';
import { useDb } from '../store.js';
import { Note, RunButton } from './ui.jsx';

/** How far a tablet is with an update of Android. */
export function updateStatus({ status, percent, reason }) {
  if (status === 'waiting') return t('Waits for the tablet');
  if (status === 'downloading') return t('Downloading: {percent}%', { percent: percent || 0 });
  if (status === 'installing') return t('Installing; the tablet restarts by itself');
  return t('Failed: {reason}', { reason: t(reason) });
}

/** On the page of the tablet. Once Android is installing, nothing can stop that. */
export function SystemUpdateNote({ d }) {
  const { me } = useDb();
  const job = d.systemUpdate;
  if (!job) return null;
  const stop = ['waiting', 'downloading'].includes(job.status);
  const button = me.admin && <RunButton size="small" color="inherit" variant="text" onRun={() => api('DELETE', `devices/${d.id}/system-update`)}>{stop ? t('Cancel') : t('Hide')}</RunButton>;
  return <Note severity={job.status === 'failed' ? 'error' : 'info'} action={button}>{t('Android update {name}:', { name: job.name })} {updateStatus(job)}</Note>;
}
