import { useEffect, useState } from 'react';
import { Autocomplete, Box, Button, Stack, TextField, Typography, createFilterOptions } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { act } from '../api.js';
import { msg, t } from '../i18n.js';
import { sortBy, useDb } from '../store.js';
import { Dim, Field, IconAction, Note, Row, useVersion } from './ui.jsx';

/** Permissions that Android asks the user for. The tablet names the ones that are not here. */
const P = 'android.permission.';
const PERMISSIONS = {
  [`${P}CAMERA`]: msg('Camera'), [`${P}RECORD_AUDIO`]: msg('Microphone'), [`${P}POST_NOTIFICATIONS`]: msg('Notifications'),
  [`${P}ACCESS_FINE_LOCATION`]: msg('Location, precise'), [`${P}ACCESS_COARSE_LOCATION`]: msg('Location, approximate'), [`${P}ACCESS_BACKGROUND_LOCATION`]: msg('Location, also in the background'),
  [`${P}BLUETOOTH_CONNECT`]: msg('Bluetooth: use connected devices'), [`${P}BLUETOOTH_SCAN`]: msg('Bluetooth: find devices'), [`${P}BLUETOOTH_ADVERTISE`]: msg('Bluetooth: be visible to devices'), [`${P}NEARBY_WIFI_DEVICES`]: msg('Find wifi devices nearby'),
  [`${P}READ_MEDIA_IMAGES`]: msg('Photos'), [`${P}READ_MEDIA_VIDEO`]: msg('Videos'), [`${P}READ_MEDIA_AUDIO`]: msg('Music and other audio'), [`${P}READ_EXTERNAL_STORAGE`]: msg('Read files (older apps)'), [`${P}WRITE_EXTERNAL_STORAGE`]: msg('Change files (older apps)'),
  [`${P}READ_CONTACTS`]: msg('Read contacts'), [`${P}WRITE_CONTACTS`]: msg('Change contacts'), [`${P}GET_ACCOUNTS`]: msg('See the accounts on the tablet'), [`${P}READ_CALENDAR`]: msg('Read the calendar'), [`${P}WRITE_CALENDAR`]: msg('Change the calendar'),
  [`${P}ACTIVITY_RECOGNITION`]: msg('Physical activity'), [`${P}BODY_SENSORS`]: msg('Body sensors'), [`${P}READ_PHONE_STATE`]: msg('Phone status'), [`${P}CALL_PHONE`]: msg('Make phone calls'),
};
const STATES = { grant: msg('Allow'), deny: msg('Refuse'), ask: msg('The user decides') };
const TYPES = { string: msg('Text'), bool: msg('Yes or no'), int: msg('Whole number'), list: msg('List of texts'), bundle: msg('Group of settings'), bundles: msg('List of groups') };
const EMPTY = { string: '', bool: false, int: 0, list: [], bundle: [], bundles: [] };
const isNested = (s) => s.type === 'bundle' || s.type === 'bundles';
/** The server accepts groups inside each other up to this depth. */
const MAX_DEPTH = 8;

/** Answers of tablets are kept for a minute, because several fields need them. */
const answers = new Map();
function describe(id, pkg) {
  const key = `${id} ${pkg || ''}`;
  if (!(answers.get(key)?.at > Date.now() - 60_000)) answers.set(key, { at: Date.now(), data: act(id, 'apps.describe', pkg ? { package: pkg } : {}).then((r) => r.data).catch(() => null) });
  return answers.get(key).data;
}

/**
 * What is known about apps: `apps` to choose from, `about` per app of `packages` as a tablet describes it, and the tablets that are too old for this.
 * `tablets` are the ones that this form is about; if none of them can answer, another one may know the app as well.
 */
export function useApps(tablets, packages) {
  const db = useDb();
  const [names, setNames] = useState({});
  const [about, setAbout] = useState({});
  const mine = (d) => tablets.includes(d.id);
  const able = db.devices.filter((d) => d.online && d.info.features?.includes('appPolicy')).sort((a, b) => mine(b) - mine(a));
  const ids = able.map((d) => d.id).join();
  const wanted = [...new Set(packages)].filter((p) => !about[p]).join();
  useEffect(() => {
    let gone = false;
    if (ids) describe(able[0].id).then((list) => !gone && list && setNames(Object.fromEntries(list.map((a) => [a.package, a.label]))));
    return () => { gone = true; };
  }, [ids]);
  useEffect(() => {
    let gone = false;
    const has = (d, p) => p in (d.info.packages || {});
    if (ids) for (const p of wanted.split(',').filter(Boolean)) {
      (async () => {
        for (const d of [...able].sort((a, b) => has(b, p) - has(a, p)).slice(0, 3)) {
          const data = await describe(d.id, p);
          if (gone) return;
          if (data) return setAbout((x) => ({ ...x, [p]: data }));
        }
      })();
    }
    return () => { gone = true; };
  }, [ids, wanted]);
  const known = new Set([...Object.keys(names), ...db.releases.map((r) => r.package), ...db.devices.flatMap((d) => Object.keys(d.info.packages || {}))]);
  known.delete(db.agentPackage);
  const label = (p) => about[p]?.label || names[p] || p;
  /** The tablets of this form with an MDM app that does not have this feature yet. */
  const without = (feature) => db.devices.filter((d) => mine(d) && d.info.versionCode && !d.info.features?.includes(feature)).map((d) => d.name);
  return {
    about, label, live: able.length > 0,
    apps: [...known].map((p) => ({ value: p, label: label(p) })),
    old: without('appPolicy'), without,
  };
}

const filter = createFilterOptions({ stringify: (o) => `${o.label} ${o.value}` });

/** Text field with suggestions as { value, label }; anything else can be typed. `error` refuses to send the form. */
export function Pick({ label, value, onChange, options, error = '', ...props }) {
  return (
    <Autocomplete freeSolo openOnFocus sx={{ flex: '1 1 260px' }} value={null} inputValue={value} onInputChange={(_, v, why) => why !== 'reset' && onChange(v)}
      options={sortBy(options, (o) => o.label)} filterOptions={filter} getOptionLabel={(o) => o.value ?? o} getOptionKey={(o) => o.value ?? o}
      renderOption={({ key, ...props }, o) => <li key={key} {...props}><Box sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>{o.label}{o.label !== o.value && <Dim small>{o.value}</Dim>}</Box></li>}
      renderInput={(params) => <TextField {...params} label={label} {...props} inputRef={(el) => el?.setCustomValidity(error)} />} />
  );
}

/** A line to add a rule. Enter must not send the form around it. */
export const AddLine = ({ children, disabled, onAdd }) => (
  <Row sx={{ alignItems: 'center' }}>
    <Box sx={{ display: 'contents' }} onKeyDown={(e) => e.key === 'Enter' && e.target.tagName === 'INPUT' && e.preventDefault()}>{children}</Box>
    <Button disabled={disabled} onClick={onAdd}>{t('Add')}</Button>
  </Row>
);

export const Rule = ({ title, name, help, onDelete, children }) => (
  <Row sx={{ alignItems: 'flex-start', flexWrap: { xs: 'wrap', sm: 'nowrap' } }}>
    <Box sx={{ flex: '1 1 260px', minWidth: 0, overflowWrap: 'anywhere' }}>
      <Typography variant="body2">{title}</Typography>
      {name !== title && <Dim small>{name}</Dim>}
      {help && <Dim small>{help}</Dim>}
    </Box>
    <Box sx={{ flex: '1 1 260px', minWidth: 0 }}>{children}</Box>
    <IconAction icon={Delete} danger label={t('Delete')} onClick={onDelete} />
  </Row>
);

/** The rules per app, with their place in the whole list. */
function Rules({ title, help, list, known, render, children }) {
  const groups = Object.entries(Object.groupBy(list.map((r, i) => ({ r, i })), ({ r }) => r.package));
  return (
    <Stack spacing={1.5} role="group" aria-label={title}>
      <div>
        <Typography variant="subtitle2" component="h3">{title}</Typography>
        {help && <Dim small>{help}</Dim>}
      </div>
      {list.length > 0 && known.old.length > 0 && <Note severity="warning">{t('The MDM app on these tablets has to be updated first: {names}', { names: known.old.join(', ') })}</Note>}
      {groups.map(([pkg, rows]) => (
        <Stack key={pkg} spacing={1.5} sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 1.5 }}>
          <Typography component="h4" sx={{ fontWeight: 500, overflowWrap: 'anywhere' }}>{known.label(pkg)}{known.label(pkg) !== pkg && <Dim small component="span"> {pkg}</Dim>}</Typography>
          {rows.map(render)}
        </Stack>
      ))}
      {children}
    </Stack>
  );
}

export const useList = (list, onChange) => ({
  add: (r) => onChange([...list, r]),
  change: (i, patch) => onChange(list.map((r, n) => (n === i ? { ...r, ...patch } : r))),
  remove: (i) => onChange(list.filter((_, n) => n !== i)),
});
export const unfinished = (text) => (text ? t('Choose "Add" first, or clear this field') : '');
const choose = (live) => !live && <Dim small>{t('No tablet can tell now what an app offers. You can still type the names.')}</Dim>;

export function AppPermissions({ label, help, value: list, onChange, tablets }) {
  const { add, change, remove } = useList(list, onChange);
  const [app, setApp] = useState('');
  const [permission, setPermission] = useState('');
  const pkg = app.trim(), name = permission.trim();
  const known = useApps(tablets, [...list.map((r) => r.package), pkg].filter((p) => p.includes('.')));
  const title = (p, x) => (PERMISSIONS[x] ? t(PERMISSIONS[x]) : known.about[p]?.permissions.find((k) => k.name === x)?.label || x);
  const taken = (x) => list.some((r) => r.package === pkg && r.permission === x);
  const offered = known.about[pkg]?.permissions.map((x) => x.name) || Object.keys(PERMISSIONS);
  return (
    <Rules title={label} help={help} list={list} known={known} render={({ r, i }) => (
      <Rule key={r.permission} title={title(r.package, r.permission)} name={r.permission} onDelete={() => remove(i)}>
        <Field label={title(r.package, r.permission)} hideLabel value={r.state} onChange={(e) => change(i, { state: e.target.value })} options={Object.entries(STATES).map(([k, l]) => [k, t(l)])} />
      </Rule>
    )}>
      <AddLine disabled={!pkg || !name || taken(name)} onAdd={() => { add({ package: pkg, permission: name, state: 'grant' }); setPermission(''); }}>
        <Pick label={t('App')} value={app} onChange={setApp} options={known.apps} />
        <Pick label={t('Permission')} value={permission} onChange={setPermission} error={unfinished(name)} options={offered.filter((x) => !taken(x)).map((x) => ({ value: x, label: title(pkg, x) }))} />
      </AddLine>
      {choose(known.live)}
      {known.about[pkg]?.permissions.length === 0 && <Dim small>{t('This app does not ask for permissions.')}</Dim>}
    </Rules>
  );
}

/** The settings in a group, which can be groups themselves. `offered` are the ones that the app describes. */
function Parts({ label, value: list, onChange, offered = [], depth }) {
  const { add, change, remove } = useList(list, onChange);
  const [key, setKey] = useState('');
  const [type, setType] = useState('string');
  const name = key.trim();
  const taken = (k) => list.some((r) => r.key === k);
  const offer = offered.find((x) => x.key === name);
  const kind = offer?.type || type;
  const types = Object.entries(TYPES).filter(([k]) => depth < MAX_DEPTH || !isNested({ type: k }));
  const start = () => {
    add({ key: name, type: kind, value: offer?.value ?? EMPTY[kind] });
    setKey('');
  };
  return (
    <Stack spacing={1.5} role="group" aria-label={label} sx={{ borderLeft: 2, borderColor: 'divider', pl: 1.5 }}>
      {list.map((r, i) => <Setting key={r.key} r={r} offer={offered.find((x) => x.key === r.key)} depth={depth} onChange={(value) => change(i, { value })} onDelete={() => remove(i)} />)}
      <AddLine disabled={!name || taken(name) || (depth >= MAX_DEPTH && isNested({ type: kind }))} onAdd={start}>
        <Pick label={t('Setting')} value={key} onChange={setKey} error={unfinished(name)} options={offered.filter((x) => !taken(x.key)).map((x) => ({ value: x.key, label: x.title || x.key }))} />
        {!offer && <TypeField types={types} value={type} onChange={setType} />}
      </AddLine>
    </Stack>
  );
}

/** A list of groups that have the same settings. */
function Groups({ label, value: list, onChange, offered, depth }) {
  const { add, remove } = useList(list, onChange);
  const [version, renew] = useVersion(); // the fields keep their own text, so they start again when the groups move
  const title = (i) => t('{name}, number {number}', { name: label, number: i + 1 });
  return (
    <Stack spacing={1.5} role="group" aria-label={label}>
      {list.map((parts, i) => (
        <Box key={`${version} ${i}`}>
          <Row between><Dim small>{title(i)}</Dim><IconAction icon={Delete} danger label={t('Delete')} onClick={() => { remove(i); renew(); }} /></Row>
          <Parts label={title(i)} value={parts} onChange={(x) => onChange(list.map((r, n) => (n === i ? x : r)))} offered={offered} depth={depth} />
        </Box>
      ))}
      <Box><Button onClick={() => add([])}>{t('Add group')}</Button></Box>
    </Stack>
  );
}

const TypeField = ({ types, value, onChange }) => <TextField select label={t('Type')} value={value} onChange={(e) => onChange(e.target.value)} sx={{ flex: '0 1 170px' }} slotProps={{ select: { native: true } }}>{types.map(([k, l]) => <option key={k} value={k}>{t(l)}</option>)}</TextField>;

/** One setting with its value; `offer` is how the app describes it. */
function Setting({ r, offer: x, depth = 0, onChange, onDelete }) {
  const wrong = x && x.type !== r.type;
  const title = x?.title || r.key;
  const help = [x?.description, wrong ? t('The app expects another type: {type}', { type: t(TYPES[x.type]) }) : !x && t(TYPES[r.type])].filter(Boolean).join(' ');
  const Nested = r.type === 'bundle' ? Parts : Groups;
  if (isNested(r)) {
    return (
      <Stack spacing={1}>
        <Row sx={{ alignItems: 'flex-start', flexWrap: 'nowrap' }}>
          <Box sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
            <Typography variant="body2">{title}</Typography>
            {r.key !== title && <Dim small>{r.key}</Dim>}
            {help && <Dim small>{help}</Dim>}
          </Box>
          <IconAction icon={Delete} danger label={t('Delete')} onClick={onDelete} />
        </Row>
        <Nested label={title} value={r.value} onChange={onChange} offered={wrong ? [] : x?.parts} depth={depth + 1} />
      </Stack>
    );
  }
  return (
    <Rule title={title} name={r.key} help={help} onDelete={onDelete}>
      <Value label={title} type={r.type} value={r.value} choices={wrong ? [] : x?.choices} onChange={onChange} />
    </Rule>
  );
}

/** Field for a value; `choices` are the ones that the app offers. */
function Value({ label, type, value, choices = [], onChange }) {
  const [text, setText] = useState(() => (type === 'list' ? value.join('\n') : String(value)));
  const common = { label, hideLabel: true };
  const names = (v) => choices.filter(([c]) => v.includes(c)).map(([, l]) => l).join(', ');
  // Values that the app does not know (any more) stay visible.
  const all = (now) => [...choices, ...now.filter((v) => !choices.some(([c]) => c === v)).map((v) => [v, v])];
  if (type === 'bool') return <Field {...common} value={String(value)} onChange={(e) => onChange(e.target.value === 'true')} options={[['true', t('Yes')], ['false', t('No')]]} />;
  if (type === 'string' && choices.length) return <Field {...common} value={value} onChange={(e) => onChange(e.target.value)} options={all([value])} />;
  if (type === 'list' && choices.length) return <Field {...common} multiple value={value} renderValue={names} onChange={(e) => onChange(e.target.value)} options={all(value)} />;
  const change = (e) => {
    setText(e.target.value);
    onChange(type === 'int' ? Number(e.target.value) : type === 'list' ? e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) : e.target.value);
  };
  return (
    <Field {...common} value={text} onChange={change} autoComplete="off" {...(type === 'int' ? { type: 'number', required: true, htmlInput: { min: -(2 ** 31), max: 2 ** 31 - 1, step: 1 } } : { multiline: true, maxRows: 8 })}
      help={type === 'list' ? t('One per line') : undefined} />
  );
}

export function AppSettings({ label, help, value: list, onChange, tablets }) {
  const { add, change, remove } = useList(list, onChange);
  const [app, setApp] = useState('');
  const [key, setKey] = useState('');
  const [type, setType] = useState('string');
  const pkg = app.trim(), name = key.trim();
  const known = useApps(tablets, [...list.map((r) => r.package), pkg].filter((p) => p.includes('.')));
  const all = (p) => [...(known.about[p]?.settings || []), ...(known.about[p]?.bundles || [])];
  const about = (p, k) => all(p).find((x) => x.key === k);
  const taken = (k) => list.some((r) => r.package === pkg && r.key === k);
  const offer = about(pkg, name);
  const offered = all(pkg);
  // The app on the tablet that describes it can be too old to tell more than how many there are.
  const nested = known.about[pkg]?.bundles ? 0 : known.about[pkg]?.nested;
  const old = list.some(isNested) ? known.without('nestedSettings') : [];
  const start = () => {
    const kind = offer?.type || type;
    add({ package: pkg, key: name, type: kind, value: offer?.value ?? EMPTY[kind] });
    setKey('');
  };
  return (
    <Rules title={label} help={help} list={list} known={known} render={({ r, i }) => <Setting key={r.key} r={r} offer={about(r.package, r.key)} onChange={(value) => change(i, { value })} onDelete={() => remove(i)} />}>
      {old.length > 0 && <Note severity="warning">{t('The MDM app on these tablets is too old for groups of settings: {names}. They do not get them until the app is updated.', { names: old.join(', ') })}</Note>}
      <AddLine disabled={!pkg || !name || taken(name)} onAdd={start}>
        <Pick label={t('App')} value={app} onChange={setApp} options={known.apps} />
        <Pick label={t('Setting')} value={key} onChange={setKey} error={unfinished(name)} options={offered.filter((x) => !taken(x.key)).map((x) => ({ value: x.key, label: x.title || x.key }))} />
        {!offer && <TypeField types={Object.entries(TYPES)} value={type} onChange={setType} />}
      </AddLine>
      {choose(known.live)}
      {known.about[pkg] && !offered.length && <Dim small>{t('This app does not say which settings it has.')}</Dim>}
      {nested > 0 && <Dim small>{t('{count} setting(s) of this app consist of several parts. Update the MDM app on the tablet to choose from them.', { count: nested })}</Dim>}
    </Rules>
  );
}
