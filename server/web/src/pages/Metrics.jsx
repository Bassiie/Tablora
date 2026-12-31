import { useState } from 'react';
import { Button, FormGroup, Link, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { Check, DataTable, Dim, Field, Fields, Form, IconAction, Note, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { byLabel, byName, go, groupNames, useDb, useRoute } from '../store.js';

const sourceName = ({ msg, unit }) => (unit ? `${t(msg)} (${unit})` : t(msg));

function MetricForm({ m }) {
  const db = useDb();
  const [source, setSource] = useState(m?.source || 'wifiRssi');
  const [script, setScript] = useState(m?.scriptId || byName(db.scripts)[0]?.id || '');
  const [all, setAll] = useState(!m || m.groups === 'all');
  const [groups, setGroups] = useState(m && m.groups !== 'all' ? m.groups : []);
  const [minutes, setMinutes] = useState(m?.minutes ?? 15);
  const [days, setDays] = useState(m?.days ?? 90);
  const custom = source === 'script';
  const save = async (f) => {
    await api(m ? 'PATCH' : 'POST', m ? `metrics/${m.id}` : 'metrics', {
      name: f.get('metric-name'), source, ...(custom && { scriptId: script, unit: f.get('unit') }), minutes: Number(minutes), days: Number(days), groups: all ? 'all' : groups, enabled: f.has('enabled'),
    });
    await reload();
    go('#/metrics');
  };
  const tablets = db.devices.filter((d) => all || d.groups.some((g) => groups.includes(g))).length;
  const rows = Math.round((1440 / Math.max(1, Number(minutes) || 1)) * (Number(days) || 0) * tablets);
  return (
    <Page>
      <PageTitle>{m ? t('Edit measurement') : t('New measurement')}</PageTitle>
      <Section>
        <Form onSend={save} ok={t('Saved')}>
          {(busy) => (
            <Page>
              <Fields>
                <Field label={t('Name')} name="metric-name" required defaultValue={m?.name} htmlInput={{ maxLength: 60 }} />
                <Field label={t('Value')} value={source} disabled={!!m} onChange={(e) => setSource(e.target.value)} options={byLabel([...db.sources.map((s) => [s.key, sourceName(s)]), ['script', t('Output of a script')]])} help={m ? t('Create a new measurement to save another value') : undefined} />
                {custom && <Field label={t('Script')} value={script} disabled={!!m} onChange={(e) => setScript(e.target.value)} options={byName(db.scripts).map((s) => [s.id, s.name])} help={db.scripts.length ? t('The first line that it prints is saved: a number or a text. Everybody who may see the tablet can see it.') : t('There are no scripts yet. Make one first, under Scripts.')} />}
                {custom && <Field label={t('Unit')} name="unit" defaultValue={m?.unit} htmlInput={{ maxLength: 12 }} />}
                <Field label={t('Save every (minutes)')} type="number" required value={minutes} onChange={(e) => setMinutes(e.target.value)} htmlInput={{ min: 1, max: 1440 }} />
                <Field label={t('Keep for (days)')} type="number" required value={days} onChange={(e) => setDays(e.target.value)} htmlInput={{ min: 1, max: 1095 }} help={t('Older values are deleted, also after lowering this.')} />
              </Fields>
              <div>
                <Check label={t('For all tablets')} checked={all} onChange={(e) => setAll(e.target.checked)} />
                {!all && (db.groups.length ? <FormGroup row>{byName(db.groups).map((g) => <Check key={g.id} label={g.name} checked={groups.includes(g.id)} onChange={(e) => setGroups(e.target.checked ? [...groups, g.id] : groups.filter((x) => x !== g.id))} />)}</FormGroup> : <Dim small>{t('No groups yet.')}</Dim>)}
                <Check label={t('Switched on')} name="enabled" defaultChecked={m?.enabled ?? true} />
              </div>
              <Dim small>{t('At most {rows} values for {count} tablet(s).', { rows: rows.toLocaleString(), count: tablets })} {t('Nothing is saved while a tablet has no connection.')}</Dim>
              <Row><Submit busy={busy} disabled={custom && !script}>{t('Save')}</Submit><Button href="#/metrics">{t('Cancel')}</Button></Row>
            </Page>
          )}
        </Form>
      </Section>
    </Page>
  );
}

export function Metrics() {
  const db = useDb();
  const [, sel] = useRoute();
  const m = db.metrics.find((x) => x.id === sel);
  if (sel && (m || sel === 'new')) return <MetricForm key={sel} m={m} />;
  const what = (x) => {
    const s = db.sources.find((y) => y.key === x.source);
    return s ? sourceName(s) : t('Script: {name}', { name: db.scripts.find((y) => y.id === x.scriptId)?.name || '' });
  };
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/metrics/new">{t('New measurement')}</Button>}>{t('Measurements')}</PageTitle>
      <Typography color="textSecondary">{t('Values of tablets that are saved again and again, for example the wifi signal every 5 minutes. You find them on the page of a tablet under Diagnostics, as a column in the table of tablets and as CSV under Reports.')}</Typography>
      {db.metrics.filter((x) => x.problem).map((x) => (
        <Note key={x.id} severity="warning">{x.name}, {x.problem.tablet}, {when(x.problem.at)}: {t(x.problem.msg, x.problem.params)}</Note>
      ))}
      <Section>
        {db.metrics.length ? (
          <DataTable head={[t('Name'), t('Value'), t('Interval'), t('Kept for'), t('For'), '']} rows={byName(db.metrics).map((x) => ({
            key: x.id,
            cells: [<><Link href={`#/metrics/${x.id}`}>{x.name}</Link>{!x.enabled && <Dim small>{t('Switched off')}</Dim>}</>, what(x), t('{count} minutes', { count: x.minutes }), t('{count} days', { count: x.days }), x.groups === 'all' ? t('All tablets') : groupNames(db, x.groups),
              <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete the measurement {name} and all values that were saved for it?', { name: x.name })} onRun={async () => { await api('DELETE', `metrics/${x.id}`); await reload(); }} />],
          }))} />
        ) : <Dim>{t('No measurements yet. Battery, temperature, wifi, storage and memory are always saved every 15 minutes, for 90 days.')}</Dim>}
      </Section>
    </Page>
  );
}
