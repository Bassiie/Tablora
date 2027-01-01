import { useEffect, useState } from 'react';
import { Button, Typography } from '@mui/material';
import Download from '@mui/icons-material/Download';
import { api, run } from '../api.js';
import { server } from '../base.js';
import { Check, DataTable, Dim, Field, Page, PageTitle, Section } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { useDb, useStore } from '../store.js';

const one = (v) => (v?.msg ? t(v.msg, v.params) : v);
const show = (v, { time }) => (v === null ? '-' : time ? when(v) : Array.isArray(v) ? v.map(one).join(', ') : one(v));
const isUnused = (row) => row.at(-1).msg === 'Not used for {count} days';

/** Who can do what, also in the other organizations for who manages the server. */
export function Access() {
  const db = useDb();
  const { language } = useStore();
  const [data, setData] = useState(null);
  const [text, setText] = useState('');
  const [unused, setUnused] = useState(false);
  useEffect(() => { run(async () => setData(await api('GET', 'reports/access'))); }, []);
  const rows = data?.rows.filter((r) => !unused || isUnused(r)).map((r) => r.map((v, i) => show(v, data.columns[i]))).filter((cells) => cells.join('\n').toLowerCase().includes(text.trim().toLowerCase()));
  return (
    <Page>
      <PageTitle action={<Button startIcon={<Download />} href={server(`reports/access/csv?language=${language}`)} download>{t('Download CSV')}</Button>}>{t('Who has access')}</PageTitle>
      <Typography color="textSecondary">{t('Users, service accounts and API tokens, and what they can do.')} {db.others?.length > 0 && t('Of other organizations you only see the access of users of this one. What is in them stays closed.')}</Typography>
      <Section>
        <Field label={t('Search')} type="search" autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} />
        {data?.rows.some(isUnused) && <Check label={t('Only what has not been used for a long time')} checked={unused} onChange={(e) => setUnused(e.target.checked)} />}
        {!data ? <Dim>{t('Loading')}</Dim> : rows.length ? <DataTable top sx={{ '& td.MuiTableCell-root': { overflowWrap: 'break-word' } }} head={data.columns.map((c) => t(c.msg))} rows={rows.map((cells, i) => ({ key: i, cells }))} /> : <Dim>{t('Nothing to show.')}</Dim>}
      </Section>
    </Page>
  );
}
