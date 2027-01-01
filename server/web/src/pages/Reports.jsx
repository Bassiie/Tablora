import { useEffect, useState } from 'react';
import { Box, Button } from '@mui/material';
import Download from '@mui/icons-material/Download';
import { api, run } from '../api.js';
import { server } from '../base.js';
import { Check, DataTable, Dim, Field, Fields, Page, PageTitle, Row, Section } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { byLabel, byName, may, useDb, useStore } from '../store.js';

const FIRST = 200; // more rows make the page slow
const PERIODS = [1, 7, 30, 90];

const show = (v, { time }) => (time ? when(v) : v?.msg ? t(v.msg, v.params) : v);

function Result({ url }) {
  const [data, setData] = useState(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    let current = true;
    run(async () => {
      const next = await api('GET', url);
      if (current) setData(next);
    });
    return () => { current = false; };
  }, [url]);
  if (!data) return <Dim>{t('Loading')}</Dim>;
  const { columns, rows } = data;
  if (!rows.length) return <Dim>{t('Nothing to show.')}</Dim>;
  return (
    <>
      <DataTable top sx={{ '& td.MuiTableCell-root': { overflowWrap: 'break-word' } }} head={columns.map((c) => t(c.msg) + (c.unit ? ` (${c.unit})` : ''))}
        rows={(all ? rows : rows.slice(0, FIRST)).map((r, i) => ({ key: i, cells: r.map((v, c) => show(v, columns[c])) }))} />
      {!all && rows.length > FIRST && <Box><Button onClick={() => setAll(true)}>{t('Show all {count} rows', { count: rows.length })}</Button></Box>}
    </>
  );
}

export function Reports() {
  const db = useDb();
  const { language } = useStore();
  const [wanted, setWanted] = useState('tablets');
  const [days, setDays] = useState(7);
  const [wantedGroup, setGroup] = useState('');
  const [skipped, setSkipped] = useState([]);
  // [name, title, explanation, has a period]
  const reports = [
    ['tablets', t('Tablets'), t('Battery and storage of a tablet that is offline are the last known values.')],
    ['inventory', t('Inventory'), t('What the tablets say about themselves, and what was written down about them on the page of the tablet.')],
    ['availability', t('Availability and battery'), t('Based on a measurement every 15 minutes, kept for 90 days. While this server is off there are no measurements.'), true],
    ...(may(db, 'apps') ? [['apps', t('Apps'), t('Apps that came with the tablet are only included if they were updated or are in a profile. The name of a version is known if its APK was uploaded.')]] : []),
    ...(may(db, 'usage') ? [
      ['usage', t('Usage'), t('Mobile data, data over wifi and screen time of the tablets that report these. A day is that of the tablet itself.'), true],
      ['usageApps', t('Usage per app'), t('Only as CSV, with a row for every app, tablet and day.'), true],
    ] : []),
    ...(may(db, 'logs') ? [
      ['security', t('Security log'), t('What Android wrote down about the security of the tablets. Only as CSV.'), true],
      ['network', t('Network log'), t('Which apps used which addresses, per hour. Only as CSV.'), true],
    ] : []),
    ['compliance', t('Compliance'), t('Every tablet is compared with the rules in its profiles, under Compliance.')],
    ...(db.me.admin ? [['log', t('Log'), t('How long the log is kept is set under Settings.'), true]] : []),
    ['measurements', t('All measurements'), t('Only as CSV, because there are up to 96 rows per tablet per day.'), true],
    ...(db.metrics.length ? [['metrics', t('Saved values'), t('The values that administrators chose to save, under Measurements. Only as CSV.'), true]] : []),
  ];
  const [report, , help, period] = reports.find(([k]) => k === wanted) || reports[0];
  const grouped = report !== 'log' && db.groups.length > 0;
  const group = grouped && (wantedGroup === 'none' || db.groups.some((g) => g.id === wantedGroup)) ? wantedGroup : '';
  const raw = ['measurements', 'metrics', 'usageApps', 'security', 'network'].includes(report);
  const tablets = byName(db.devices).filter((d) => !group || (group === 'none' ? !d.groups.length : d.groups.includes(group)));
  const chosen = tablets.filter((d) => !skipped.includes(d.id));
  const query = String(new URLSearchParams({ ...(period && { days }), ...(group && { group }), ...(raw && chosen.length < tablets.length && { tablets: chosen.map((d) => d.id) }) }));
  const empty = raw && !chosen.length;
  return (
    <Page>
      <PageTitle action={<Button variant="contained" startIcon={<Download />} disabled={empty} href={server(`reports/${report}/csv?${query}&language=${language}`)} download>{t('Download CSV')}</Button>}>{t('Reports')}</PageTitle>
      <Section>
        <Fields>
          <Field label={t('Report')} value={report} onChange={(e) => setWanted(e.target.value)} options={byLabel(reports)} />
          {period && <Field label={t('Period')} value={days} onChange={(e) => setDays(e.target.value)} options={PERIODS.map((n) => [n, n === 1 ? t('Past 24 hours') : t('Past {count} days', { count: n })])} />}
          {grouped && <Field label={t('Group')} value={group} onChange={(e) => setGroup(e.target.value)} options={[['', t('All groups')], ...byName(db.groups).map((g) => [g.id, g.name]), ['none', t('Without a group')]]} />}
        </Fields>
        <Dim small>{help}</Dim>
        {raw ? (
          <>
            <Row>
              <Check label={t('All')} disabled={!tablets.length} checked={tablets.length > 0 && chosen.length === tablets.length} indeterminate={chosen.length > 0 && chosen.length < tablets.length} onChange={() => setSkipped(chosen.length === tablets.length ? tablets.map((d) => d.id) : [])} />
              {tablets.map((d) => <Check key={d.id} label={d.name} checked={!skipped.includes(d.id)} onChange={(e) => setSkipped((x) => (e.target.checked ? x.filter((id) => id !== d.id) : [...x, d.id]))} />)}
            </Row>
            {!tablets.length && <Dim>{t('No tablets')}</Dim>}
          </>
        ) : <Result key={`${report}?${query}`} url={`reports/${report}?${query}`} />}
      </Section>
    </Page>
  );
}
