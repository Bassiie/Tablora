import { useEffect, useRef, useState } from 'react';
import { Box, Button } from '@mui/material';
import Download from '@mui/icons-material/Download';
import { api, run } from '../api.js';
import { server } from '../base.js';
import { DataTable, Dim, Field, Fields, Page, PageTitle, RunButton, Section } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { byLabel, useStore } from '../store.js';

/** As many lines as the server gives at a time. */
const PAGE = 300;
const NOTHING = { user: '', action: '', text: '', from: '', to: '' };

/** A day in the time zone of the browser, from its first or until its last moment. */
const moment = (day, time) => (day ? new Date(`${day}T${time}`).getTime() || '' : '');
const queryOf = ({ user, action, text, from, to }) => Object.fromEntries(Object.entries({
  user, action, text: text.trim(), since: moment(from, '00:00:00'), until: moment(to, '23:59:59.999'),
}).filter(([, v]) => v !== ''));
/** An action without what was filled in, to choose from. */
const plain = (action) => t(action).replace(/\{\$?\w+\}/g, '…');

export function AuditLog() {
  const { language } = useStore();
  const [rows, setRows] = useState(null);
  const [done, setDone] = useState(false);
  const [choices, setChoices] = useState({ users: [], actions: [] });
  const [filter, setFilter] = useState(NOTHING);
  const query = String(new URLSearchParams(queryOf(filter)));
  const current = useRef(query);
  useEffect(() => { run(async () => setChoices(await api('GET', 'audit/choices'))); }, []);
  // Only the last answer counts, and while somebody types there is none yet.
  useEffect(() => {
    current.current = query;
    const timer = setTimeout(() => run(async () => {
      const found = await api('GET', `audit?${query}`);
      if (current.current !== query) return;
      setRows(found);
      setDone(false);
    }), rows ? 300 : 0);
    return () => clearTimeout(timer);
  }, [query]);
  const more = async () => {
    const next = await api('GET', `audit?${query}&before=${rows.at(-1).id}`);
    if (current.current !== query) return;
    setRows([...rows, ...next]);
    setDone(!next.length);
  };
  const field = (name) => ({ value: filter[name], onChange: (e) => setFilter({ ...filter, [name]: e.target.value }) });
  return (
    <Page>
      <PageTitle action={<Button startIcon={<Download />} href={server(`audit/csv?${query}&language=${language}`)} download>{t('Download CSV')}</Button>}>{t('Log')}</PageTitle>
      <Section>
        <Fields>
          <Field label={t('Search')} type="search" autoComplete="off" help={t('In who and on what')} {...field('text')} />
          <Field label={t('Who')} options={[['', t('Everybody')], ...byLabel(choices.users.map((x) => [x, x]))]} {...field('user')} />
          <Field label={t('What')} options={[['', t('Everything')], ...byLabel(choices.actions.map((x) => [x, plain(x)]))]} {...field('action')} />
          <Field label={t('From')} type="date" {...field('from')} />
          <Field label={t('Until')} type="date" {...field('to')} />
        </Fields>
        {query && <Box><Button onClick={() => setFilter(NOTHING)}>{t('Show everything')}</Button></Box>}
        {!rows ? <Dim>{t('Loading')}</Dim> : rows.length ? <DataTable head={[t('Time'), t('Who'), t('What'), t('On what')]} rows={rows.map((a) => ({ key: a.id, cells: [when(a.at), a.user, t(a.action, a.params), a.target] }))} /> : <Dim>{t('Nothing to show.')}</Dim>}
        {rows?.length >= PAGE && !done && <Box><RunButton onRun={more}>{t('Show older lines')}</RunButton></Box>}
      </Section>
    </Page>
  );
}
