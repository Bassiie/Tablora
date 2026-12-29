import { useEffect, useState } from 'react';
import { api, run } from '../api.js';
import { DataTable, Dim, Page, PageTitle, Section } from '../components/ui.jsx';
import { t, when } from '../i18n.js';

export function AuditLog() {
  const [rows, setRows] = useState(null);
  useEffect(() => { run(async () => setRows(await api('GET', 'audit'))); }, []);
  return (
    <Page>
      <PageTitle>{t('Log')}</PageTitle>
      <Section>
        {rows ? <DataTable head={[t('Time'), t('Who'), t('What'), t('On what')]} rows={rows.map((a, i) => ({ key: i, cells: [when(a.at), a.user, t(a.action, a.params), a.target] }))} /> : <Dim>{t('Loading')}</Dim>}
      </Section>
    </Page>
  );
}
