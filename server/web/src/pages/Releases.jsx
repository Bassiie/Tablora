import { useState } from 'react';
import { Box, Chip, FormControl, FormGroup, FormLabel, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload, useRun } from '../api.js';
import { Collapsible } from '../components/Collapsible.jsx';
import { Check, DataTable, Dim, Field, Fields, FileButton, Form, IconAction, Page, PageTitle, Row, RunButton, Section, Submit, useVersion } from '../components/ui.jsx';
import { msg, size, t, when } from '../i18n.js';
import { byName, useDb } from '../store.js';

const STATUS = { scheduled: msg('Scheduled'), running: msg('In progress'), paused: msg('Paused'), done: msg('Finished'), stopped: msg('Stopped') };
const TABLET = { waiting: msg('Waiting'), sent: msg('Installing'), ok: msg('Installed'), failed: msg('Failed') };

/** Value for a field with date and time, which works in local time. */
const local = (at) => new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** When a rollout starts, and at what times of the day it installs. */
const TimeFields = ({ r }) => (
  <Fields>
    <Field label={t('Start at')} name="start" type="datetime-local" required={!!r} defaultValue={r ? local(r.startAt) : ''} help={r ? undefined : t('Empty starts right away')} />
    <Field label={t('Install daily from')} name="from" type="time" defaultValue={r?.window?.from ?? ''} help={t('Fill in both times, or leave them empty for the whole day. Time zone: {zone}.', { zone })} />
    <Field label={t('Install daily until')} name="until" type="time" defaultValue={r?.window?.until ?? ''} />
  </Fields>
);
const times = (f) => ({ startAt: f.get('start') ? new Date(f.get('start')).getTime() : null, window: { from: f.get('from'), until: f.get('until'), zone } });

function Rollout({ r, devices }) {
  const all = r.order.map((id) => r.tablets[id]);
  const n = (s) => all.filter((x) => x.state === s).length;
  const scheduled = r.status === 'scheduled';
  const open = scheduled || r.status === 'running' || r.status === 'paused';
  const command = (action, body) => async () => { await api('POST', `rollouts/${r.id}/${action}`, body); await reload(); };
  const state = ({ state: s, reason }) => <Typography variant="body2" color={s === 'failed' ? 'error' : undefined}>{t(TABLET[s])}{reason && s !== 'ok' ? `: ${t(reason)}` : ''}</Typography>;
  return (
    <Collapsible title={`${r.package} ${r.versionName}: ${t(STATUS[r.status])}`} open={open}>
      <Typography>
        {scheduled ? t('Starts at {time}. The tablets are chosen at that moment; now there would be {count}.', { time: when(r.startAt), count: r.order.length }) : t('Stage {stage} of {stages}: {active} of {total} tablets. Installed: {ok}, failed: {failed}.', { stage: r.stage + 1, stages: r.stages.length, active: r.stages[r.stage], total: r.order.length, ok: n('ok'), failed: n('failed') })}
        {r.status === 'running' && r.nextAt ? ` ${t('Next stage: {time}.', { time: when(r.nextAt) })}` : ''}
        {open && r.window ? ` ${t('New installations only between {from} and {until} ({zone}).', r.window)}` : ''}
      </Typography>
      {scheduled && (
        <Form key={JSON.stringify([r.startAt, r.window])} onSend={(f) => command('schedule', times(f))()} ok={t('Saved')}>
          {(busy) => <Page><TimeFields r={r} /><Row>
            <Submit busy={busy}>{t('Change times')}</Submit>
            <RunButton confirm={t('Start this rollout now?')} onRun={command('start')}>{t('Start now')}</RunButton>
            <RunButton danger confirm={t('Cancel this rollout? The version stays held back until you release it.')} onRun={command('stop')}>{t('Cancel rollout')}</RunButton>
          </Row></Page>}
        </Form>
      )}
      {open && !scheduled && (
        <Row>
          {r.status === 'running' ? <RunButton onRun={command('pause')}>{t('Pause')}</RunButton> : <RunButton onRun={command('resume')}>{t('Resume and retry')}</RunButton>}
          {r.stage < r.stages.length - 1 && <RunButton onRun={command('next')}>{t('Start next stage now')}</RunButton>}
          <RunButton danger confirm={t('Stop this rollout? Tablets that already have the new version keep it.')} onRun={command('stop')}>{t('Stop')}</RunButton>
        </Row>
      )}
      <DataTable top rows={r.order.map((id, i) => ({ key: id, cells: [devices.find((d) => d.id === id)?.name || id, t('Stage {stage}', { stage: r.stages.findIndex((c) => i < c) + 1 }), state(r.tablets[id])] }))} />
    </Collapsible>
  );
}

function NewRollout({ releases, onDone }) {
  const db = useDb();
  const start = async (f) => {
    await api('POST', 'rollouts', {
      releaseId: f.get('release'), profileId: f.get('profile') || null, percents: f.get('percents').split(/[\s,%]+/).filter(Boolean).map(Number),
      waitHours: Number(f.get('wait')), maxFailures: Number(f.get('fail')), first: f.getAll('first'), ...times(f),
    });
    await reload();
    onDone();
  };
  return (
    <Collapsible title={t('New rollout')}>
      <Form onSend={start} ok={t('Rollout created')}>
        {(busy) => (
          <Page>
            <Fields>
              <Field label={t('App')} name="release" defaultValue={releases[0].id} options={releases.map((r) => [r.id, `${r.package} ${r.versionName}`])} />
              <Field label={t('For tablets with profile')} name="profile" defaultValue="" options={[['', t('All profiles')], ...db.profiles.map((p) => [p.id, p.name])]} />
              <Field label={t('Stages (% of the tablets)')} name="percents" defaultValue="10, 50, 100" required help={t('Separated by commas')} />
              <Field label={t('Wait between stages (hours)')} name="wait" type="number" defaultValue="24" required htmlInput={{ min: 0, max: 720 }} />
              <Field label={t('Pause after more than this many failures')} name="fail" type="number" defaultValue="0" required htmlInput={{ min: 0, max: 500 }} />
            </Fields>
            <TimeFields />
            <FormControl component="fieldset">
              <FormLabel component="legend">{t('Test tablets that go first (optional)')}</FormLabel>
              <FormGroup row>{byName(db.devices).map((d) => <Check key={d.id} name="first" value={d.id} label={d.name} />)}</FormGroup>
            </FormControl>
            <Dim small>{t('The next stage starts when at least one tablet runs the new version, none is busy and the waiting time is over. A tablet that does not come back within 30 minutes counts as failed.')}</Dim>
            <Box><Submit busy={busy}>{t('Create rollout')}</Submit></Box>
          </Page>
        )}
      </Form>
    </Collapsible>
  );
}

export function Releases() {
  const db = useDb();
  const { admin } = db.me;
  const [hold, setHold] = useState(false);
  const [adding, addRun] = useRun();
  const [uploading, uploadRun] = useRun();
  const [version, renew] = useVersion();
  const rs = [...db.releases].sort((a, b) => a.package.localeCompare(b.package) || b.versionCode - a.versionCode);
  const targets = byName(db.devices);

  const addApk = ([file]) => addRun(async () => { await api('PUT', `releases${hold ? '?hold=1' : ''}`, file); await reload(); }, t('APK added'));
  const addFiles = (files) => uploadRun(async () => {
    for (const f of files) await api('PUT', `files?name=${encodeURIComponent(f.name)}`, f);
    await reload();
  }, t('Upload finished'));
  const install = async (id) => {
    const r = await Promise.allSettled(db.devices.map((d) => api('POST', `devices/${d.id}/install/${id}`)));
    const bad = r.filter((x) => x.status === 'rejected');
    if (bad.length) throw new Error(t('{count} failed: {reason}', { count: bad.length, reason: bad[0].reason.message }));
  };
  const label = (r) => (
    <Row>{r.package}
      {r.package === db.agentPackage && <Chip size="small" color="primary" variant="outlined" label={t('MDM app')} />}
      {r.held && <Chip size="small" variant="outlined" label={t('Held back')} />}
    </Row>
  );
  const buttons = (r) => (
    <Row sx={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
      <RunButton size="small" disabled={!targets.length} confirm={t('Install on: {names}?', { names: targets.map((d) => d.name).join(', ') })} ok={t('Installation sent; offline tablets follow later')} onRun={() => install(r.id)}>{t('Install on all tablets')}</RunButton>
      {admin && r.held && <RunButton size="small" ok={t('Released')} onRun={async () => { await api('PATCH', `releases/${r.id}`, { held: false }); await reload(); }}>{t('Release')}</RunButton>}
      {admin && <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this APK from the server?')} onRun={async () => { await api('DELETE', `releases/${r.id}`); await reload(); }} />}
    </Row>
  );
  const shows = (config, f) => db.schema.some((s) => s.type === 'image' && config?.[s.key] === f.id);
  const usedBy = (f) => [...db.profiles.filter((p) => p.files?.some((x) => x.fileId === f.id) || shows(p.config, f)), ...db.devices.filter((d) => shows(d.overrides, f))].map((x) => x.name).join(', ');

  return (
    <Page>
      <PageTitle>{t('Updates & apps')}</PageTitle>
      <Section title={t('Upload a new version or app')}>
        {admin ? (
          <Row>
            <FileButton variant="contained" accept=".apk" loading={adding} onFiles={addApk}>{t('Choose APK')}</FileButton>
            <Check label={t('Hold back for a staged rollout')} checked={hold} onChange={(e) => setHold(e.target.checked)} />
          </Row>
        ) : <Typography>{t('Only administrators can upload.')}</Typography>}
        <Dim small>{t('Tablets install new versions by themselves if their profile says so, under Apps. A version that is held back is only installed by a rollout or by hand.')}</Dim>
      </Section>
      <Section title={t('Available APKs')}>
        {rs.length ? <DataTable head={[t('Package'), t('Version'), t('Size'), t('Uploaded'), '']} rows={rs.map((r) => ({ key: r.id, cells: [label(r), `${r.versionName} (${r.versionCode})`, size(r.size), when(r.uploadedAt), buttons(r)] }))} />
          : <Dim>{t('Nothing uploaded yet.')}</Dim>}
      </Section>
      {admin && (
        <Section title={t('Staged rollouts')}>
          <div>
            {db.rollouts?.length ? db.rollouts.map((r) => <Rollout key={r.id} r={r} devices={db.devices} />) : <Dim>{t('No rollouts yet.')}</Dim>}
          </div>
          {rs.length > 0 && <div><NewRollout key={version} releases={rs} onDone={renew} /></div>}
        </Section>
      )}
      {admin && (
        <Section title={t('Files for profiles')} action={<FileButton multiple loading={uploading} onFiles={addFiles}>{t('Upload file')}</FileButton>}>
          {db.files.length ? (
            <DataTable head={[t('Name'), t('Size'), t('Uploaded'), t('Used by'), '']} rows={byName(db.files).map((f) => ({
              key: f.id,
              cells: [f.name, size(f.size), when(f.uploadedAt), usedBy(f),
                <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this file from the server?')} onRun={async () => { await api('DELETE', `files/${f.id}`); await reload(); }} />],
            }))} />
          ) : <Dim>{t('Upload files here and add them to a profile to put them on tablets.')}</Dim>}
        </Section>
      )}
    </Page>
  );
}
