import { useEffect, useState } from 'react';
import { Box, LinearProgress } from '@mui/material';
import { act, api, run } from '../../api.js';
import { Chart } from '../../components/Charts.jsx';
import { Collapsible } from '../../components/Collapsible.jsx';
import { DataTable, Dim, Facts, Field, Note, RunButton, Section } from '../../components/ui.jsx';
import { date, msg, size, t, when } from '../../i18n.js';
import { may, useDb } from '../../store.js';

const PERIODS = [1, 7, 30, 90];
const DAY = 86400_000;
const APPS = { system: msg('Android itself'), removed: msg('Apps that were removed'), tethering: msg('Hotspot and tethering') };
const pad = (n) => String(n).padStart(2, '0');
/** Day of the calendar, `back` days ago. The tablet can be in another time zone, so the end is a day further. */
const day = (back) => { const d = new Date(); d.setDate(d.getDate() - back); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const time = (text) => { const [y, m, d] = text.split('-').map(Number); return +new Date(y, m - 1, d); };
const minutes = (s) => (s === null ? '' : s >= 3600 ? t('{hours} h {minutes} min', { hours: Math.floor(s / 3600), minutes: Math.floor((s % 3600) / 60) }) : t('{minutes} min', { minutes: s && s < 60 ? '< 1' : Math.floor(s / 60) }));
const bytes = (n) => (n === null ? '' : size(n));
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(320px, 100%), 1fr))', gap: 3 };

/** Only the user of the tablet or adb can give this permission. */
export const UsageAccess = ({ d }) => d.info.usageAccess === false && (
  <Note severity="warning">{t('Screen time per app is not reported yet: Android only lets somebody at the tablet allow this, once. On the tablet, unlock the kiosk, open the admin menu and choose "Allow seeing the screen time of apps", or find Tablora in the Android settings under Usage access. With a USB cable: {command}. Everything else already works.', { command: 'adb shell appops set nl.tablora.agent GET_USAGE_STATS allow' })}</Note>
);

/** Without Device Owner nothing is blocked any more, whatever the last report said. */
function Limit({ limit: l, owner }) {
  const part = l.start && Math.min(100, (l.bytes / (l.mb * 1e6)) * 100);
  return (
    <Section title={t('Limit for mobile data')}>
      {!l.start ? <Dim>{t('The tablet has not reported this month yet.')}</Dim> : (
        <>
          <Box>
            <Dim small>{t('{used} of {total} since {day}', { used: size(l.bytes), total: size(l.mb * 1e6), day: date(time(l.start)) })}</Dim>
            <LinearProgress variant="determinate" value={part} color={part >= 100 ? 'error' : 'primary'} aria-label={t('Limit for mobile data')} sx={{ height: 8, borderRadius: 1, mt: 0.5 }} />
          </Box>
          {owner && (l.blocked ? <Note severity="warning">{t('Mobile data is blocked for apps until the new month. This also applies to metered wifi. Tablora itself keeps working.')}</Note>
            : l.action === 'block' && part >= 100 && <Note severity="warning">{t('The limit is reached, but the tablet has not confirmed yet that mobile data is blocked.')}</Note>)}
          <Dim small>{t('Reported at {time}', { time: when(l.at) })}</Dim>
        </>
      )}
    </Section>
  );
}

/** A chart per kind, because they have different units or sizes. Days without a report are a hole in the line. */
function PerDay({ days, kinds }) {
  if (days.length < 2) return null;
  const rows = days.map((x) => [time(x.day), x.mobile === null ? null : Math.round(x.mobile / 1e5) / 10, x.wifi === null ? null : Math.round(x.wifi / 1e5) / 10, x.seconds === null ? null : Math.round(x.seconds / 360) / 10]);
  const series = [[1, t('Mobile data'), 'MB', null], [2, t('Data over wifi'), 'MB', null], [3, t('Screen time'), t('hours'), null]];
  return <Box sx={grid}>{series.filter(([c]) => kinds[c - 1] && rows.some((r) => r[c] !== null)).map((s) => <Chart key={s[0]} rows={rows} series={s} gap={1.5 * DAY} show={date} />)}</Box>;
}

export function Usage({ d }) {
  const db = useDb();
  const [period, setPeriod] = useState(7);
  const [data, setData] = useState(null);
  const changed = db.used?.[d.id];
  useEffect(() => {
    let current = true;
    run(async () => {
      const r = await api('GET', `devices/${d.id}/usage?from=${day(period - 1)}&to=${day(-1)}`);
      if (current) setData(r);
    });
    return () => { current = false; };
  }, [d.id, period, changed]);
  if (!data) return <Dim>{t('Loading')}</Dim>;
  const { reporting, limit, days, apps } = data;
  const old = d.info.versionCode && !d.info.features?.includes('usage');
  const known = (key) => days.some((x) => x[key] !== null);
  const kinds = [reporting.data || known('mobile'), reporting.data || known('wifi'), reporting.screen || known('seconds')];
  const total = (key, show) => { const list = days.map((x) => x[key]).filter((x) => x !== null); return list.length ? show(list.reduce((a, b) => a + b, 0)) : t('Not known yet'); };
  const columns = [[t('Mobile data'), 'mobile', bytes], [t('Data over wifi'), 'wifi', bytes], [t('Screen time'), 'seconds', minutes]].filter((_, i) => kinds[i]);
  const table = (first, list, name) => <DataTable sx={{ maxHeight: 480 }} head={[first, ...columns.map(([title]) => title)]} rows={list.map((x) => ({ key: x.app ?? x.day, cells: [name(x), ...columns.map(([, key, show]) => show(x[key]))] }))} />;
  return (
    <>
      {old && <Note severity="warning">{t('The MDM app on this tablet is too old to report the usage of apps. Update the app.')}</Note>}
      {/* Whoever may change settings already sees this above the tabs. */}
      {reporting.screen && !may(db, 'config') && <UsageAccess d={d} />}
      {limit && <Limit limit={limit} owner={d.info.deviceOwner} />}
      <Section title={t('Usage of apps')} action={(
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap' }}>
          <Field label={t('Period')} hideLabel value={period} onChange={(e) => setPeriod(e.target.value)} options={PERIODS.map((n) => [n, n === 1 ? t('Today') : t('Past {count} days', { count: n })])} sx={{ width: 180 }} />
          <RunButton disabled={!d.online || old || !(reporting.data || reporting.screen || limit)} ok={t('The usage was received')} onRun={() => act(d.id, 'usage')}>{t('Update now')}</RunButton>
        </Box>
      )}>
        {!reporting.data && !reporting.screen && <Note>{t('This tablet does not report the usage of apps. Turn that on in the settings of the tablet or a profile, under Usage and mobile data.')}</Note>}
        {days.length > 0 ? (
          <>
            <Facts rows={columns.map(([title, key, show]) => [title, total(key, show)])} />
            <PerDay days={days} kinds={kinds} />
            {table(t('App'), apps, (x) => (Object.hasOwn(APPS, x.app) ? t(APPS[x.app]) : x.app))}
            <Collapsible title={t('Per day')}>{table(t('Day'), [...days].reverse(), (x) => date(time(x.day)))}</Collapsible>
            <Dim small>{t('Days are those of the tablet. The tablet reports about every hour while it is awake. Android counts data in blocks of two hours, so around midnight a small part can end up in the other day. The total data can be more than that of the apps together.')}</Dim>
          </>
        ) : <Dim>{t('Nothing was reported in this period.')}</Dim>}
        {db.me.admin && <Box><RunButton danger confirm={t('Delete the stored usage of apps on {name}?', { name: d.name })} ok={t('Usage history deleted')} onRun={() => api('DELETE', `devices/${d.id}/usage`)}>{t('Delete history')}</RunButton></Box>}
      </Section>
    </>
  );
}
