import { useEffect, useState } from 'react';
import { Box } from '@mui/material';
import { api, run } from '../api.js';
import { DataTable, Dim, Page, PageTitle, RunButton, Section } from '../components/ui.jsx';
import { t, when } from '../i18n.js';

/** As many lines as the server gives at a time. */
const PAGE = 300;

export function AuditLog() {
  const [rows, setRows] = useState(null);
  const [done, setDone] = useState(false);
  const more = async () => {
    const next = await api('GET', `audit?before=${rows.at(-1).id}`);
    setRows([...rows, ...next]);
    setDone(!next.length);
  };
  useEffect(() => { run(async () => setRows(await api('GET', 'audit'))); }, []);
  return (
    <Page>
      <PageTitle>{t('Log')}</PageTitle>
      <Section>
        {rows ? <DataTable head={[t('Time'), t('Who'), t('What'), t('On what')]} rows={rows.map((a) => ({ key: a.id, cells: [when(a.at), a.user, t(a.action, a.params), a.target] }))} /> : <Dim>{t('Loading')}</Dim>}
        {rows?.length >= PAGE && !done && <Box><RunButton onRun={more}>{t('Show older lines')}</RunButton></Box>}
      </Section>
    </Page>
  );
}
