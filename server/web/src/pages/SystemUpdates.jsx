import { useEffect, useState } from 'react';
import { Typography } from '@mui/material';
import { api, confirmFirst, reload, run, useRun } from '../api.js';
import { Collapsible } from '../components/Collapsible.jsx';
import { updateStatus } from '../components/SystemUpdate.jsx';
import { DataTable, Dim, Facts, FileButton, Note, Page, PageTitle, Row, RunButton, Section } from '../components/ui.jsx';
import { size, t, when } from '../i18n.js';
import { byName, useDb } from '../store.js';

/** The tablets that can install this update, and why the others cannot. */
function Tablets({ u }) {
  const db = useDb();
  const [fits, setFits] = useState(null);
  const known = db.devices.map((d) => `${d.id} ${d.info.fingerprint} ${d.info.versionCode}`).sort().join();
  useEffect(() => {
    let current = true;
    run(async () => {
      const next = await api('GET', `updates/${u.id}/tablets`);
      if (current) setFits(new Map(next.map((x) => [x.id, x.problem])));
    });
    return () => { current = false; };
  }, [u.id, known]);
  if (!fits) return <Dim>{t('Loading')}</Dim>;
  const busy = (d) => d.systemUpdate && d.systemUpdate.status !== 'failed';
  const shown = byName(db.devices).filter((d) => fits.has(d.id));
  const ready = shown.filter((d) => !fits.get(d.id) && !busy(d));
  const install = async (list) => {
    const r = await Promise.allSettled(list.map((d) => api('POST', `devices/${d.id}/system-update`, { updateId: u.id })));
    const bad = r.filter((x) => x.status === 'rejected');
    if (bad.length) throw new Error(t('{count} failed: {reason}', { count: bad.length, reason: bad[0].reason.message }));
  };
  const button = (list, label, props) => (
    <RunButton {...props} confirm={t('Install this Android update on: {names}? The tablets restart by themselves when it is ready, also while somebody uses them. A tablet with a lock code then stays offline until somebody enters that.', { names: list.map((d) => d.name).join(', ') })} ok={t('Update sent')} onRun={() => install(list)}>{label}</RunButton>
  );
  const state = (d) => {
    const problem = fits.get(d.id);
    if (d.systemUpdate?.id === u.id) return updateStatus(d.systemUpdate);
    if (busy(d)) return t('Busy with another update');
    return problem ? t(problem.msg, problem.params) : t('Can be installed');
  };
  return (
    <Page>
      {ready.length > 1 && <Row>{button(ready, t('Install on {count} tablets', { count: ready.length }), { variant: 'contained' })}</Row>}
      <DataTable head={[t('Tablet'), t('Security patch'), t('Status'), '']} rows={[...shown.filter((d) => !fits.get(d.id)), ...shown.filter((d) => fits.get(d.id))].map((d) => ({
        key: d.id, cells: [d.name, d.info.patch, state(d), ready.includes(d) && button([d], t('Install'), { size: 'small' })],
      }))} />
    </Page>
  );
}

export function SystemUpdates() {
  const db = useDb();
  const [adding, addRun] = useRun();
  const add = ([file]) => addRun(async () => { await confirmFirst(); await api('PUT', `updates?name=${encodeURIComponent(file.name)}`, file); await reload(); }, t('Update added'));
  return (
    <Page>
      <PageTitle action={<FileButton variant="contained" accept=".zip" loading={adding} onFiles={add}>{t('Upload update')}</FileButton>}>{t('Android updates')}</PageTitle>
      <Typography color="textSecondary">{t('Install a new version of Android from a file. This only works if the manufacturer of the tablet supplies separate update files (OTA).')}</Typography>
      <Note>{t('These files are not in the backups, because they are very large. Try an update on one tablet first.')}</Note>
      {!db.updates?.length && <Dim>{t('Nothing uploaded yet.')}</Dim>}
      {[...db.updates || []].reverse().map((u) => (
        <Section key={u.id} title={u.name} action={<RunButton danger confirm={t('Delete this file from the server?')} onRun={async () => { await api('DELETE', `updates/${u.id}`); await reload(); }}>{t('Delete')}</RunButton>}>
          <Facts rows={[
            [t('For model'), u.devices.join(', ') || t('Unknown')], [t('Build'), u.build], [t('Security patch'), u.patch], [t('Size'), size(u.size)], [t('Uploaded'), when(u.uploadedAt)],
            [t('Kind'), u.from.length ? t('Only from one version of Android to the next') : t('Complete')],
          ].filter(([, v]) => v)} />
          <div><Collapsible title={t('Tablets')}><Tablets u={u} /></Collapsible></div>
        </Section>
      ))}
    </Page>
  );
}
