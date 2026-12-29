import { useEffect, useState } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { act, api, run } from '../../api.js';
import { Chart, Charts } from '../../components/Charts.jsx';
import { Collapsible } from '../../components/Collapsible.jsx';
import { metricText } from '../../components/TabletGrid.jsx';
import { Code, DataTable, Dim, Facts, Field, Row, RunButton, Section } from '../../components/ui.jsx';
import { t, when } from '../../i18n.js';
import { may, useDb } from '../../store.js';

function download(d, report) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([JSON.stringify({ name: d.name, info: d.info, state: d.state, compliance: d.compliance, ...report }, null, 2)], { type: 'application/json' }));
  a.download = `tablora-${d.name.replace(/[^\w-]+/g, '-')}-diagnostics.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

const Report = ({ data }) => (
  <>
    <DataTable top head={[t('Check'), t('Result')]} rows={data.checks.map((c) => ({ key: c.name, cells: [t(c.name), <Typography variant="body2" color={c.ok ? undefined : 'error'}>{c.ok ? t('OK') : t('Problem')}{c.detail ? `: ${t(c.detail)}` : ''}</Typography>] }))} />
    <Facts rows={Object.entries(data.facts).map(([k, v]) => [t(k), v])} />
    {data.exits.length > 0 && (
      <>
        <Typography variant="subtitle1" component="h3">{t('Recent stops of the app')}</Typography>
        <DataTable top head={[t('Time'), t('Reason')]} rows={data.exits.map((x, i) => ({ key: i, cells: [when(x.at), x.reason] }))} />
      </>
    )}
    <div><Collapsible title={t('Log of the app')}><Code sx={{ maxHeight: 360, overflow: 'auto' }}>{data.log}</Code></Collapsible></div>
  </>
);

const PERIODS = [1, 7, 30, 90, 365];

/** The value and when it began, the newest first; a value that stays the same is one row. */
const changes = (points) => points.filter(([, v], i) => !i || v !== points[i - 1][1]).reverse();

/** The values that administrators chose to save, see the page Measurements. */
function Saved({ d }) {
  const db = useDb();
  const [days, setDays] = useState(7);
  const [list, setList] = useState(null);
  useEffect(() => {
    let current = true;
    run(async () => {
      const next = await api('GET', `devices/${d.id}/metrics?days=${days}`);
      if (current) setList(next);
    });
    return () => { current = false; };
  }, [d.id, days]);
  const shown = (list || []).flatMap((x) => { const m = db.metrics.find((y) => y.id === x.id); return m ? [{ ...x, m }] : []; });
  const isLine = ({ m, points }) => m.kind !== 'bool' && points.length > 1 && points.every(([, v]) => typeof v === 'number');
  const wide = (x) => Math.max(x.m.minutes * 60_000 * 2.5, x.averaged ? (days * 86400_000) / 200 : 0);
  return (
    <Section title={t('Saved values')} action={<Field label={t('Period')} hideLabel value={days} onChange={(e) => setDays(e.target.value)} options={PERIODS.map((n) => [n, n === 1 ? t('Past 24 hours') : t('Past {count} days', { count: n })])} sx={{ width: 180 }} />}>
      {!list ? <Dim>{t('Loading')}</Dim> : !shown.length && <Dim>{t('Nothing was saved in this period.')}</Dim>}
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))', gap: 3 }}>
        {shown.map((x) => (isLine(x) ? <Chart key={x.id} rows={x.points} series={[1, x.m.name, x.m.unit, null]} gap={wide(x)} /> : (
          <div key={x.id}>
            <Typography variant="body2" color="textSecondary">{x.m.name}</Typography>
            <DataTable sx={{ maxHeight: 200 }} rows={changes(x.points).map(([at, v]) => ({ key: at, cells: [when(at), metricText(x.m, v)] }))} />
          </div>
        )))}
      </Box>
    </Section>
  );
}

export function Diagnostics({ d }) {
  const db = useDb();
  const [rows, setRows] = useState(null);
  const [report, setReport] = useState(null);
  useEffect(() => { run(async () => setRows(await api('GET', `devices/${d.id}/history`))); }, [d.id]);
  return (
    <>
      {may(db, 'config') && (
        <Section title={t('Diagnostics')} action={(
          <Row>
            <RunButton variant="contained" onRun={async () => setReport((await act(d.id, 'diagnostics')).data)}>{t('Run diagnostics')}</RunButton>
            {report && <Button onClick={() => download(d, report)}>{t('Download report')}</Button>}
          </Row>
        )}>
          {report ? <Report data={report} /> : <Dim>{t('Checks the connection, permissions, storage and recent errors on the tablet.')}</Dim>}
        </Section>
      )}
      <Section title={t('Past week')}>{rows ? <Charts rows={rows} /> : <Dim>{t('Loading')}</Dim>}</Section>
      {db.metrics.length > 0 && <Saved d={d} />}
    </>
  );
}
