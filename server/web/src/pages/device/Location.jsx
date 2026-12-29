import { useEffect, useState } from 'react';
import { Box, Link } from '@mui/material';
import { act, api, run } from '../../api.js';
import { TileMap } from '../../components/TileMap.jsx';
import { DataTable, Dim, Facts, Field, Fields, Note, RunButton, Section } from '../../components/ui.jsx';
import { t, when } from '../../i18n.js';
import { may, useDb } from '../../store.js';

const pad = (n) => String(n).padStart(2, '0');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
/** Start of a day in the time zone of the browser; `plus` counts days further. */
const start = (date, plus = 0) => { const [y, m, d] = date.split('-').map(Number); return +new Date(y, m - 1, d + plus); };

export const position = (p) => `${p.lat.toFixed(5)}, ${p.lon.toFixed(5)}`;
const meters = (p) => `${Math.round(p.accuracy)} m`;
const osm = (p) => `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=17/${p.lat}/${p.lon}`;
const Outside = ({ p, children }) => <Link href={osm(p)} target="_blank" rel="noopener noreferrer">{children}</Link>;

export function Location({ d }) {
  const db = useDb();
  const [day, setDay] = useState(today);
  const [until, setUntil] = useState(''); // empty: only the first day
  const [data, setData] = useState(null);
  const changed = db.located?.[d.id];
  useEffect(() => {
    if (!day) return undefined;
    let current = true;
    run(async () => {
      const r = await api('GET', `devices/${d.id}/location?from=${start(day)}&to=${start(until || day, 1) - 1}`);
      if (current) setData(r);
    });
    return () => { current = false; };
  }, [d.id, day, until, changed]);
  if (!data) return <Dim>{t('Loading')}</Dim>;
  const { latest, points } = data;
  const old = d.info.versionCode && !d.info.features?.includes('location');
  return (
    <>
      <Section title={t('Last position')} action={may(db, 'control') && <RunButton variant="contained" disabled={!d.online || old} ok={t('The position was received')} onRun={() => act(d.id, 'locate')}>{t('Locate now')}</RunButton>}>
        {old && <Note severity="warning">{t('The MDM app on this tablet is too old to report its location. Update the app.')}</Note>}
        {!data.reporting && <Note>{t('This tablet does not report its location by itself. Turn that on in the settings of the tablet or a profile, under Location.')}</Note>}
        {latest ? (
          <>
            <Facts rows={[[t('Time'), when(latest.at)], [t('Position'), position(latest)], [t('Accuracy'), meters(latest)]]} />
            <Box><Outside p={latest}>{t('Open in OpenStreetMap')}</Outside></Box>
          </>
        ) : <Dim>{t('No position is known yet.')}</Dim>}
      </Section>
      {data.areas.length > 0 && (
        <Section title={t('Areas')}>
          <Facts rows={data.areas.map((a) => [a.name, a.inside === null ? t('Not known yet') : a.inside ? t('Inside') : t('Outside')])} />
          <Dim small>{t('Follows the reported positions. A position close to the edge, or one that is not accurate enough, changes nothing.')}</Dim>
        </Section>
      )}
      <Section title={t('Location history')} action={db.me.admin && latest && (
        <RunButton danger confirm={t('Delete all stored locations of {name}?', { name: d.name })} ok={t('Location history deleted')} onRun={() => api('DELETE', `devices/${d.id}/location`)}>{t('Delete history')}</RunButton>
      )}>
        <Fields>
          <Field label={t('Day')} type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          <Field label={t('Until (optional)')} type="date" value={until} htmlInput={{ min: day }} onChange={(e) => setUntil(e.target.value)} />
        </Fields>
        {data.more && <Note>{t('Only the newest {count} positions are shown. Choose a shorter period.', { count: points.length })}</Note>}
        {points.length ? (
          <>
            {db.map && <TileMap key={`${day}/${until}`} points={points} areas={data.areas} />}
            <DataTable sx={{ maxHeight: 360 }} head={[t('Time'), t('Position'), t('Accuracy')]} rows={points.map((p, i) => ({ key: `${p.at}-${i}`, cells: [when(p.at), <Outside p={p}>{position(p)}</Outside>, meters(p)] }))} />
          </>
        ) : <Dim>{t('No positions in this period.')}</Dim>}
      </Section>
    </>
  );
}
