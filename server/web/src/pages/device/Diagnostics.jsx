import { useEffect, useState } from 'react';
import { Button, Typography } from '@mui/material';
import { act, api, run } from '../../api.js';
import { Charts } from '../../components/Charts.jsx';
import { Collapsible } from '../../components/Collapsible.jsx';
import { Code, DataTable, Dim, Facts, Row, RunButton, Section } from '../../components/ui.jsx';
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
    </>
  );
}
