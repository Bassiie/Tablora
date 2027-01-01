import { useEffect, useRef, useState } from 'react';
import { Box, Typography } from '@mui/material';
import { api, run } from '../../api.js';
import { DataTable, Dim, Field, Note, Row, RunButton, Section } from '../../components/ui.jsx';
import { msg, t, when } from '../../i18n.js';
import { byLabel, useDb } from '../../store.js';

const PERIODS = [1, 7, 30, 90];
const DAY = 86400_000;
/** The same as KINDS in tabletLogs.js. */
const KINDS = {
  lock: msg('Lock screen'), adb: msg('USB debugging'), app: msg('Apps'), system: msg('System'), storage: msg('Storage media'),
  certificate: msg('Certificates and keys'), network: msg('Wifi and Bluetooth'), policy: msg('Policies'),
};

/** Fetches one of the two logs again after a change; `more` adds the next rows. */
function useLog(d, kind, query) {
  const db = useDb();
  const [data, setData] = useState(null);
  const current = useRef(null);
  const changed = db.logged?.[d.id];
  const fetchRows = (from, offset) => api('GET', `devices/${d.id}/logs/${kind}?${new URLSearchParams({ ...query, days: '', from, to: Date.now() + DAY, offset })}`);
  const key = JSON.stringify(query);
  useEffect(() => {
    const mine = { from: Date.now() - query.days * DAY };
    current.current = mine;
    const timer = setTimeout(() => run(async () => {
      const next = await fetchRows(mine.from, 0);
      if (current.current === mine) setData(next);
    }), data ? 300 : 0);
    return () => { current.current = null; clearTimeout(timer); };
  }, [d.id, key, changed]);
  const more = async () => {
    const mine = current.current;
    const next = await fetchRows(mine.from, data.rows.length);
    if (current.current === mine) setData({ ...next, rows: [...data.rows, ...next.rows] });
  };
  return [data, more];
}

const Period = ({ value, onChange }) => <Field label={t('Period')} hideLabel value={value} onChange={(e) => onChange(e.target.value)} options={PERIODS.map((n) => [n, n === 1 ? t('Past 24 hours') : t('Past {count} days', { count: n })])} sx={{ width: 180 }} />;

/** `off` is shown while the tablet does not report this. */
const Shown = ({ data, off, more, children }) => (
  <>
    {data && !data.reporting && <Note>{off}</Note>}
    {!data ? <Dim>{t('Loading')}</Dim> : data.rows.length ? children : <Dim>{t('Nothing was reported in this period.')}</Dim>}
    {data?.more && <Box><RunButton onRun={more}>{t('Show more')}</RunButton></Box>}
  </>
);

function Security({ d }) {
  const [days, setDays] = useState(7);
  const [kind, setKind] = useState('');
  const [data, more] = useLog(d, 'security', { days, kind });
  return (
    <Section title={t('Security log')} action={(
      <Row>
        <Field label={t('Kind')} hideLabel value={kind} onChange={(e) => setKind(e.target.value)} options={[['', t('Everything')], ...byLabel(Object.entries(KINDS).map(([k, v]) => [k, t(v)]))]} sx={{ width: 200 }} />
        <Period value={days} onChange={setDays} />
      </Row>
    )}>
      <Shown data={data} more={more} off={t('The security log is off for this tablet. Turn it on in the settings of the tablet or a profile, under Logs of the tablet.')}>
        <DataTable top sx={{ maxHeight: 560 }} head={[t('Time'), t('Kind'), t('Event')]} rows={(data?.rows || []).map((r) => ({
          key: r.key, cells: [<Box key="t" component="span" sx={{ whiteSpace: 'nowrap' }}>{when(r.at)}</Box>, t(KINDS[r.kind]), <Typography variant="body2" color={r.bad ? 'error' : undefined}>{t(r.msg, r.params)}</Typography>],
        }))} />
      </Shown>
      <Dim small>{t('Android hands this over in parts, often only after one or two hours.')}</Dim>
    </Section>
  );
}

function Network({ d }) {
  const [days, setDays] = useState(7);
  const [text, setText] = useState('');
  const [data, more] = useLog(d, 'network', { days, text });
  return (
    <Section title={t('Network log')} action={(
      <Row>
        <Field label={t('Search for an app or address')} hideLabel type="search" placeholder={t('Search for an app or address')} value={text} onChange={(e) => setText(e.target.value)} htmlInput={{ maxLength: 200 }} sx={{ width: 240 }} />
        <Period value={days} onChange={setDays} />
      </Row>
    )}>
      <Shown data={data} more={more} off={t('The network log is off for this tablet. Turn it on in the settings of the tablet or a profile, under Logs of the tablet.')}>
        <DataTable sx={{ maxHeight: 560 }} head={[t('App'), t('Address'), t('Port'), t('Times'), t('Last hour with activity')]} rows={(data?.rows || []).map((r) => ({
          key: `${r.app} ${r.host} ${r.port}`, cells: [r.app, r.host, r.port || t('Name looked up'), r.count, when(r.hour)],
        }))} />
      </Shown>
    </Section>
  );
}

export function Logs({ d }) {
  const { me } = useDb();
  const old = d.info.versionCode && !d.info.features?.includes('logs');
  return (
    <>
      {old && <Note severity="warning">{t('The MDM app on this tablet is too old for these logs. Update the app.')}</Note>}
      <Security d={d} />
      <Network d={d} />
      {me.admin && <Box><RunButton danger confirm={t('Delete the stored security log and network log of {name}?', { name: d.name })} ok={t('Logs deleted')} onRun={() => api('DELETE', `devices/${d.id}/logs`)}>{t('Delete history')}</RunButton></Box>}
    </>
  );
}
