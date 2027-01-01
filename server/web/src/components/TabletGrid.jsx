import { Box, InputAdornment, Link, TextField, Tooltip, Typography } from '@mui/material';
import Bolt from '@mui/icons-material/Bolt';
import Columns from '@mui/icons-material/ViewColumnOutlined';
import Download from '@mui/icons-material/FileDownloadOutlined';
import FilterList from '@mui/icons-material/FilterList';
import Notifications from '@mui/icons-material/NotificationsOutlined';
import Search from '@mui/icons-material/Search';
import { ColumnsPanelTrigger, DataGrid, ExportCsv, FilterPanelTrigger, QuickFilter, QuickFilterControl, Toolbar, ToolbarButton, gridExpandedSortedRowIdsSelector, useGridApiContext, useGridSelector } from '@mui/x-data-grid';
import { deDE, esES, frFR, nlNL } from '@mui/x-data-grid/locales';
import { api, run } from '../api.js';
import { size, t, when } from '../i18n.js';
import { nonce } from '../nonce.js';
import { go, groupNames, profileNames, setDb, useStore } from '../store.js';
import { OnlinePill, Pill } from './ui.jsx';

/** Texts of the table itself; English is built in. */
const LOCALES = { nl: nlNL, de: deDE, fr: frFR, es: esES };
const texts = (language) => LOCALES[language]?.components.MuiDataGrid.defaultProps.localeText;

/** Shown until somebody chooses other columns. */
const STANDARD = ['name', 'status', 'battery', 'lastSeen', 'profiles', 'groups', 'notes'];

/** What needs attention or is going on, the most important first: [text, whether it is a problem]. */
export function notes(d) {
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
      {bad ? <Box component="span" sx={{ display: 'inline-flex', maxWidth: '100%', verticalAlign: 'middle' }}><Pill tone="bad" icon={Notifications}>{first}{list.length > 1 && ` (+${list.length - 1})`}</Pill></Box>
        : <Typography component="span" variant="body2" noWrap color="textSecondary">{first}{list.length > 1 && ` (+${list.length - 1})`}</Typography>}
    </Tooltip>
  );
}

/** A value that was saved, see the page Measurements. */
export function metricText({ kind, unit }, value) {
  if (value === undefined || value === null) return '';
  if (kind === 'bool') return value ? t('Yes') : t('No');
  return unit && typeof value === 'number' ? `${value} ${unit}` : String(value);
}

/** How full the battery is, as a bar and a number. */
const Battery = ({ percent, charging, low }) => (
  <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75, fontVariantNumeric: 'tabular-nums' }}>
    <Box sx={{ width: 34, height: 6, borderRadius: 3, overflow: 'hidden', bgcolor: 'track.main' }}><Box sx={{ width: `${percent}%`, height: '100%', bgcolor: low ? 'error.main' : 'primary.main' }} /></Box>
    <span>{percent}%</span>
    <Box component="span" sx={{ display: 'inline-flex', width: 16 }}>{charging && <Bolt color="primary" sx={{ fontSize: 16 }} titleAccess={t('charging')} />}</Box>
  </Box>
);

/** Searching, choosing columns, filtering and downloading, with `start` next to the search field. `below` gets the ids of the tablets that searching and filtering leave, and returns what is under it. */
function GridToolbar({ start, below }) {
  const api = useGridApiContext();
  const shown = useGridSelector(api, gridExpandedSortedRowIdsSelector);
  const text = (k) => api.current.getLocaleText(k);
  const button = (Icon, label) => (props) => <Tooltip title={label}><ToolbarButton {...props} aria-label={label}><Icon fontSize="small" /></ToolbarButton></Tooltip>;
  return (
    <Box>
      <Toolbar render={<Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, p: 1.5 }} />}>
        <QuickFilter expanded render={<Box sx={{ flex: '1 1 200px', maxWidth: { sm: 340 } }} />}>
          <QuickFilterControl render={({ ref, slotProps, size: _, ...props }) => (
            <TextField {...props} inputRef={ref} type="search" placeholder={text('toolbarQuickFilterPlaceholder')} slotProps={{ htmlInput: { ...slotProps?.htmlInput, 'aria-label': text('toolbarQuickFilterLabel') }, input: { startAdornment: <InputAdornment position="start"><Search fontSize="small" /></InputAdornment> } }} />
          )} />
        </QuickFilter>
        {start}
        <Box sx={{ display: 'flex', ml: 'auto' }}>
          <ColumnsPanelTrigger render={button(Columns, text('toolbarColumns'))} />
          <FilterPanelTrigger render={button(FilterList, text('toolbarFilters'))} />
          <ExportCsv options={{ fileName: 'tablora-tablets' }} render={button(Download, text('toolbarExportCSV'))} />
        </Box>
      </Toolbar>
      {below?.(shown)}
    </Box>
  );
}

/** All columns that can be shown. `read` gives the value for sorting, searching and exporting. */
function columns(db) {
  const yes = (v) => (v === true ? t('Yes') : v === false ? t('No') : '');
  const column = (field, headerName, read, more) => ({ field, headerName, valueGetter: (_, d) => read(d) ?? '', width: 140, ...more });
  const number = (field, headerName, read, show, more) => ({ ...column(field, headerName, read), type: 'number', valueGetter: (_, d) => read(d) ?? null, valueFormatter: (v) => (v === null ? '' : show(v)), ...more });
  const time = (field, headerName, read) => ({ ...column(field, headerName, read), type: 'dateTime', valueGetter: (_, d) => (read(d) ? new Date(read(d)) : null), width: 150, valueFormatter: (v) => when(v) });
  return [
    column('name', t('Name'), (d) => d.name, {
      flex: 1, minWidth: 150, hideable: false,
      renderCell: ({ row: d }) => <Link href={`#/device/${d.id}`} color="textPrimary" sx={{ fontWeight: 600 }}>{d.name}</Link>,
    }),
    column('status', t('Status'), (d) => (d.online ? t('Online') : t('Offline')), { width: 110, renderCell: ({ row: d }) => <OnlinePill on={d.online} /> }),
    number('battery', t('Battery'), (d) => d.state.battery, (v) => `${v}%`, {
      width: 125, align: 'left', headerAlign: 'left',
      renderCell: ({ row: d }) => d.state.battery != null && <Battery percent={d.state.battery} charging={d.state.charging} low={!d.state.charging && d.state.battery <= (d.config?.alertBatteryLow || 20)} />,
    }),
    { ...time('lastSeen', t('Last seen'), (d) => d.lastSeen), renderCell: ({ row: d }) => (d.online ? t('Just now') : when(d.lastSeen)) },
    column('profiles', t('Profiles'), (d) => profileNames(db, d.activeProfileIds), { flex: 1, minWidth: 120 }),
    column('groups', t('Groups'), (d) => groupNames(db, d.groups), { flex: 0.8, minWidth: 110 }),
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
    column('serial', t('Serial number'), (d) => d.info.serial),
    column('wifiMac', t('Wifi MAC address'), (d) => d.info.wifiMac, { width: 150 }),
    column('imei', t('IMEI'), (d) => d.info.imei, { width: 150 }),
    column('place', t('Place'), (d) => d.inventory?.place),
    column('owner', t('Owner'), (d) => d.inventory?.owner),
    column('warranty', t('Warranty until'), (d) => d.inventory?.warranty),
    column('note', t('Note'), (d) => d.inventory?.note, { width: 200 }),
    // Values can be numbers and texts at the same time, if they come from a script.
    ...db.metrics.map((m) => {
      const read = (d) => d.metrics[m.id]?.value;
      return m.kind === 'number' ? number(`metric:${m.id}`, m.name, read, (v) => metricText(m, v)) : column(`metric:${m.id}`, m.name, read, { valueFormatter: (v) => metricText(m, v === '' ? null : v), description: t('Saved value') });
    }),
  ];
}

const SLOTS = { toolbar: GridToolbar };

/** Table of tablets. `start` and `below` are parts of its toolbar. Which columns there are and the order of the rows is remembered per user. */
export function TabletGrid({ apiRef, tablets, selection, onSelect, start, below }) {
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
      showToolbar slots={SLOTS} disableRowSelectionOnClick hideFooterSelectedRowCount rowHeight={48} columnHeaderHeight={42} pageSizeOptions={[25, 50, 100]} initialState={{ pagination: { paginationModel: { pageSize: 50 } } }}
      columnVisibilityModel={Object.fromEntries(all.map((c) => [c.field, c.hideable === false || grid.columns.includes(c.field)]))}
      onColumnVisibilityModelChange={(model) => keep({ columns: all.filter((c) => model[c.field] !== false).map((c) => c.field) })}
      sortModel={sort} onSortModelChange={([s]) => keep({ sort: s ? [s.field, s.sort] : null })}
      checkboxSelection={!!onSelect} disableRowSelectionExcludeModel rowSelectionModel={{ type: 'include', ids: new Set(selection) }} onRowSelectionModelChange={({ ids }) => onSelect?.([...ids])}
      onCellClick={({ field, id }, e) => { if (field !== '__check__' && !e.target.closest('a')) go(`#/device/${id}`); }}
      slotProps={{ columnsManagement: { sort: 'asc', getTogglableColumns: (list) => list.map((c) => c.field).filter((f) => f !== '__check__') }, toolbar: { start, below } }}
      sx={{ bgcolor: 'background.paper', borderRadius: '10px', '& .MuiDataGrid-columnHeaderTitle': { fontWeight: 600, fontSize: '0.8125rem', color: 'text.secondary' }, '& .MuiDataGrid-columnSeparator': { opacity: 0 }, '& .MuiDataGrid-columnHeaders:hover .MuiDataGrid-columnSeparator': { opacity: 1 }, '& .MuiDataGrid-row': { cursor: 'pointer' }, '& .MuiDataGrid-row.Mui-selected, & .MuiDataGrid-row.Mui-selected:hover': { bgcolor: 'soft.main' }, '& .MuiDataGrid-cell:focus:not(:focus-visible)': { outline: 'none' } }} />
  );
}
