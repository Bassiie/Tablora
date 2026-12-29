import { useEffect, useState } from 'react';
import { Button, FormGroup, Link, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload, run } from '../api.js';
import { TileMap, corners } from '../components/TileMap.jsx';
import { Check, DataTable, Dim, Field, Fields, Form, IconAction, Note, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { byName, go, groupNames, useDb, useRoute } from '../store.js';
import { position } from './device/Location.jsx';

/** Reads "52.37306, 4.89222", as other maps write it as well; null if it is something else. */
const parse = (text) => {
  const m = /^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(text);
  const p = m && { lat: Number(m[1]), lon: Number(m[2]) };
  return p && Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180 ? p : null;
};

function AreaForm({ a }) {
  const db = useDb();
  const [name, setName] = useState(a?.name || '');
  const [center, setCenter] = useState(a ? `${a.lat}, ${a.lon}` : '');
  const [radius, setRadius] = useState(String(a?.radius || 200));
  const [all, setAll] = useState(!a || a.groups === 'all');
  const [groups, setGroups] = useState(a && a.groups !== 'all' ? a.groups : []);
  const others = db.areas.filter((x) => x !== a);
  const read = (text) => { const p = parse(text); return p && { ...p, radius: Number(radius) || 0 }; };
  const circle = read(center);
  // What the map shows. Not while typing, because every step would ask for other pieces of the map.
  const [focus, setFocus] = useState(() => (a ? corners(a) : others.flatMap(corners)));
  const show = (c) => c && setFocus(corners(c));

  const take = (id) => run(async () => {
    const { latest } = await api('GET', `devices/${id}/location?from=0&to=0`);
    if (!latest) throw new Error(t('No position is known yet.'));
    setCenter(position(latest));
    show(read(position(latest)));
  });
  const save = async () => {
    if (!circle) throw new Error(t('Fill in the centre as latitude and longitude'));
    await api(a ? 'PATCH' : 'POST', a ? `areas/${a.id}` : 'areas', { name, ...circle, groups: all ? 'all' : groups });
    await reload();
    go('#/areas');
  };
  return (
    <Page>
      <PageTitle>{a ? t('Edit area') : t('New area')}</PageTitle>
      <Form onSend={save} ok={t('Saved')}>
        {(busy) => (
          <Page>
            <Section>
              <Field label={t('Name')} required value={name} onChange={(e) => setName(e.target.value)} htmlInput={{ maxLength: 60 }} />
              <Fields>
                <Field label={t('Centre')} name="center" required value={center} onChange={(e) => setCenter(e.target.value)} onBlur={() => show(circle)} help={t('Latitude and longitude, for example {example}. You can copy them from a map.', { example: '52.37306, 4.89222' })} />
                <Field label={t('Use the last position of a tablet')} value="" onChange={(e) => take(e.target.value)} options={[['', t('Choose a tablet')], ...byName(db.devices).map((d) => [d.id, d.name])]} />
                <Field label={t('Radius (metres)')} name="radius" type="number" required value={radius} onChange={(e) => setRadius(e.target.value)} onBlur={() => show(circle)} htmlInput={{ min: 100, max: 100000, step: 1 }} help={t('Indoors a position is often not accurate. A radius of 200 metres or more works best.')} />
              </Fields>
              {db.map && (
                <>
                  <Dim small>{t('Click on the map to choose the centre.')}</Dim>
                  <TileMap key={JSON.stringify(focus)} focus={focus} areas={[...others, ...(circle ? [{ id: 'new', name, ...circle }] : [])]} onPick={(p) => setCenter(position(p))} label={t('Map with the areas')} />
                </>
              )}
            </Section>
            <Section title={t('Which tablets')}>
              <Field label={t('Tablets')} hideLabel value={all ? 'all' : 'groups'} onChange={(e) => setAll(e.target.value === 'all')} options={[['all', t('All tablets, future ones included')], ['groups', t('Only tablets in these groups')]]} />
              {!all && (db.groups.length ? (
                <FormGroup>{byName(db.groups).map((g) => <Check key={g.id} label={g.name} checked={groups.includes(g.id)} onChange={(e) => setGroups(e.target.checked ? [...groups, g.id] : groups.filter((x) => x !== g.id))} />)}</FormGroup>
              ) : <Dim>{t('No groups yet.')}</Dim>)}
            </Section>
            <Row><Submit busy={busy}>{t('Save')}</Submit><Button href="#/areas">{t('Cancel')}</Button></Row>
          </Page>
        )}
      </Form>
    </Page>
  );
}

export function Areas() {
  const db = useDb();
  const [, sel] = useRoute();
  const [tablets, setTablets] = useState({});
  useEffect(() => {
    let current = true;
    run(async () => { const r = await api('GET', 'areas'); if (current) setTablets(r); });
    return () => { current = false; };
  }, [db.areas, db.located, sel]);
  const a = db.areas.find((x) => x.id === sel);
  if (sel && (a || sel === 'new')) return <AreaForm key={sel} a={a} />;
  const names = (x, inside) => byName(db.devices.filter((d) => tablets[x.id]?.[d.id] === inside)).map((d) => d.name).join(', ');
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/areas/new">{t('New area')}</Button>}>{t('Areas')}</PageTitle>
      <Typography color="textSecondary">{t('An area is a circle around a place, such as a building. A workflow can do something when a tablet enters or leaves it.')}</Typography>
      <Note>{t('This only works for tablets that report their location. Turn that on in the profile or the tablet, under Location. How often a tablet reports decides how quickly Tablora notices something.')}</Note>
      <Section>
        {db.areas.length ? (
          <DataTable top head={[t('Name'), t('Radius'), t('Inside'), t('Outside'), t('Not known yet'), '']} rows={byName(db.areas).map((x) => ({
            key: x.id,
            cells: [
              <><Link href={`#/areas/${x.id}`}>{x.name}</Link><Dim small>{x.groups === 'all' ? t('All tablets') : groupNames(db, x.groups)}</Dim></>,
              `${x.radius} m`, names(x, true), names(x, false), names(x, null),
              <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete the area {name}?', { name: x.name })} onRun={async () => { await api('DELETE', `areas/${x.id}`); await reload(); }} />,
            ],
          }))} />
        ) : <Dim>{t('No areas yet.')}</Dim>}
      </Section>
    </Page>
  );
}
