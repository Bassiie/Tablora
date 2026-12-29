import { Box, Link, Tooltip, Typography } from '@mui/material';
import BatteryFull from '@mui/icons-material/BatteryFull';
import BatteryCharging from '@mui/icons-material/BatteryChargingFull';
import { DataGrid } from '@mui/x-data-grid';
import { deDE, esES, frFR, nlNL } from '@mui/x-data-grid/locales';
import { api, run } from '../api.js';
import { size, t, when } from '../i18n.js';
import { nonce } from '../nonce.js';
import { go, groupNames, profileNames, setDb, useStore } from '../store.js';
import { Dot } from './ui.jsx';

/** Texts of the table itself; English is built in. */
const LOCALES = { nl: nlNL, de: deDE, fr: frFR, es: esES };
const texts = (language) => LOCALES[language]?.components.MuiDataGrid.defaultProps.localeText;

/** Shown until somebody chooses other columns. */
const STANDARD = ['name', 'status', 'battery', 'lastSeen', 'profiles', 'groups', 'notes'];

/** What needs attention or is going on, the most important first: [text, whether it is a problem]. */
function notes(d) {
  const waiting = d.queue.filter((q) => !q.confirmedAt).length;
  return [
    d.lost && [d.lost.confirmed ? t('Lost mode is on') : t('Lost mode requested'), true],
    d.lostEnding && [t('Lost mode is ending'), true],
    ...d.alerts.map((a) => [t(a.msg ?? a.text, a.params), true]),
    d.compliance?.length > 0 && [t('Not compliant: {count} problem(s)', { count: d.compliance.length }), true],
    waiting > 0 && [t('{count} command(s) in the queue', { count: waiting }), false],
    waiting < d.queue.length && [t('Factory reset confirmed by the tablet'), false],
    d.update && [t('Update {version} available', { version: d.update.versionName }), false],
  ].filter(Boolean);
}

function Notes({ list }) {
  if (!list.length) return null;
  const [[first, bad]] = list;
  return (
    <Tooltip title={<Box>{list.map(([text], i) => <div key={i}>{text}</div>)}</Box>}>
      <Typography variant="body2" noWrap color={bad ? 'error' : undefined}>{first}{list.length > 1 && ` (+${list.length - 1})`}</Typography>
    </Tooltip>
  );
}

/** A value that was saved, see the page Measurements. */
export function metricText({ kind, unit }, value) {
  if (value === undefined || value === null) return '';
  if (kind === 'bool') return value ? t('Yes') : t('No');
  return unit && typeof value === 'number' ? `${value} ${unit}` : String(value);
}

/** All columns that can be shown. `read` gives the value for sorting, searching and exporting. */
function columns(db) {
  const yes = (v) => (v === true ? t('Yes') : v === false ? t('No') : '');
  const column = (field, headerName, read, more) => ({ field, headerName, valueGetter: (_, d) => read(d) ?? '', width: 140, ...more });
  const number = (field, headerName, read, show, more) => ({ ...column(field, headerName, read), type: 'number', valueGetter: (_, d) => read(d) ?? null, valueFormatter: (v) => (v === null ? '' : show(v)), ...more });
  const time = (field, headerName, read) => ({ ...column(field, headerName, read), type: 'dateTime', valueGetter: (_, d) => (read(d) ? new Date(read(d)) : null), width: 150, valueFormatter: (v) => when(v) });
  return [
    column('name', t('Name'), (d) => d.name, {
      flex: 1, minWidth: 180, hideable: false,
      renderCell: ({ row: d }) => <Box sx={{ display: 'flex', alignItems: 'center', height: '100%' }}><Dot on={d.online} /><Link href={`#/device/${d.id}`} noWrap sx={{ fontWeight: 500 }}>{d.name}</Link></Box>,
    }),
    column('status', t('Status'), (d) => (d.online ? t('Online') : t('Offline')), { width: 100 }),
    number('battery', t('Battery'), (d) => d.state.battery, (v) => `${v}%`, {
      width: 110,
      renderCell: ({ row: d }) => d.state.battery != null && (
        <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>{d.state.charging ? <BatteryCharging fontSize="small" titleAccess={t('charging')} /> : <BatteryFull fontSize="small" color="action" />}{d.state.battery}%</Box>
      ),
    }),
    time('lastSeen', t('Last seen'), (d) => d.lastSeen),
    column('profiles', t('Profiles'), (d) => profileNames(db, d.activeProfileIds), { flex: 1, minWidth: 150 }),
    column('groups', t('Groups'), (d) => groupNames(db, d.groups), { flex: 0.8, minWidth: 120 }),
    column('notes', t('Attention'), (d) => notes(d).map(([text]) => text).join('; '), { flex: 1.2, minWidth: 160, renderCell: ({ row }) => <Notes list={notes(row)} /> }),
    column('model', t('Model'), (d) => `${d.info.manufacturer || ''} ${d.info.model || ''}`.trim()),
    column('android', t('Android'), (d) => d.info.android),
    column('patch', t('Security patch'), (d) => d.info.patch),
    column('app', t('MDM app'), (d) => d.info.versionName),
    column('compliance', t('Compliance'), (d) => (!d.compliance ? t('Not checked') : d.compliance.length ? t('Not compliant') : t('Compliant'))),
    column('charging', t('Charging'), (d) => yes(d.state.charging)),
    number('batteryTemp', t('Battery temperature'), (d) => d.state.batteryTemp, (v) => `${v} °C`),
    number('wifi', t('Wifi signal'), (d) => (d.state.wifiRssi > -127 ? d.state.wifiRssi : null), (v) => `${v} dBm`),
    column('ip', t('IP address'), (d) => d.state.ip),
    column('connection', t('Connection'), (d) => (d.secure === true ? t('Encrypted (https)') : d.secure === false ? t('Unencrypted (http)') : ''), { width: 180 }),
    number('storage', t('Free storage'), (d) => d.state.storageFree, size),
    number('memory', t('Free memory'), (d) => d.state.ramFree, size),
    column('screen', t('Screen on'), (d) => yes(d.state.screen)),
    number('brightness', t('Brightness'), (d) => d.state.brightness, (v) => `${v}%`),
    number('volume', t('Volume'), (d) => d.state.volume, (v) => `${v}%`),
    column('kiosk', t('Kiosk is locked'), (d) => yes(d.state.locked)),
    column('page', t('Page'), (d) => d.state.currentUrl, { width: 220 }),
    time('enrolledAt', t('Added on'), (d) => d.enrolledAt),
    // Values can be numbers and texts at the same time, if they come from a script.
    ...db.metrics.map((m) => {
      const read = (d) => d.metrics[m.id]?.value;
      return m.kind === 'number' ? number(`metric:${m.id}`, m.name, read, (v) => metricText(m, v)) : column(`metric:${m.id}`, m.name, read, { valueFormatter: (v) => metricText(m, v === '' ? null : v), description: t('Saved value') });
    }),
  ];
}

/** Table of tablets. Which columns there are and the order of the rows is remembered per user. */
export function TabletGrid({ apiRef, tablets, selection, onSelect }) {
  const { db, language } = useStore();
  const all = columns(db);
  const grid = db.me.grid || { columns: STANDARD, sort: ['name', 'asc'] };
  const keep = (patch) => {
    const next = { ...grid, ...patch };
    setDb(({ me }) => ({ me: { ...me, grid: next } }));
    run(() => api('PATCH', 'me', { grid: next }));
  };
  const sort = grid.sort && all.some((c) => c.field === grid.sort[0]) ? [{ field: grid.sort[0], sort: grid.sort[1] }] : [];
  return (
    <DataGrid nonce={nonce} apiRef={apiRef} rows={tablets} columns={all} localeText={{ ...texts(language), noRowsLabel: t('No tablets'), paginationRowsPerPage: t('Rows per page:'), paginationDisplayedRows: ({ from, to, count }) => `${from}–${to} / ${count}` }} label={t('Tablets')}
      showToolbar disableRowSelectionOnClick density="compact" pageSizeOptions={[25, 50, 100]} initialState={{ pagination: { paginationModel: { pageSize: 50 } } }}
      columnVisibilityModel={Object.fromEntries(all.map((c) => [c.field, c.hideable === false || grid.columns.includes(c.field)]))}
      onColumnVisibilityModelChange={(model) => keep({ columns: all.filter((c) => model[c.field] !== false).map((c) => c.field) })}
      sortModel={sort} onSortModelChange={([s]) => keep({ sort: s ? [s.field, s.sort] : null })}
      checkboxSelection={!!onSelect} disableRowSelectionExcludeModel rowSelectionModel={{ type: 'include', ids: new Set(selection) }} onRowSelectionModelChange={({ ids }) => onSelect?.([...ids])}
      onCellClick={({ field, id }, e) => { if (field !== '__check__' && !e.target.closest('a')) go(`#/device/${id}`); }}
      slotProps={{ columnsManagement: { getTogglableColumns: (list) => list.map((c) => c.field).filter((f) => f !== '__check__') }, toolbar: { csvOptions: { fileName: 'tablora-tablets' }, printOptions: { disableToolbarButton: true } } }}
      sx={{ bgcolor: 'background.paper', '& .MuiDataGrid-row': { cursor: 'pointer' }, '& .MuiDataGrid-cell:focus:not(:focus-visible)': { outline: 'none' } }} />
  );
}
