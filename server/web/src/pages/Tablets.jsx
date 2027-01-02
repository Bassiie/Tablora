import { useState } from 'react';
import { Box, Button, ButtonBase, Typography } from '@mui/material';
import Add from '@mui/icons-material/Add';
import { gridExpandedSortedRowIdsSelector, useGridApiRef } from '@mui/x-data-grid';
import { act, api, reload, useRun } from '../api.js';
import { newestApps, waits } from '../bulk.js';
import { BulkDialog } from '../components/BulkDialog.jsx';
import { TabletGrid, notes } from '../components/TabletGrid.jsx';
import { Field, Page, PageTitle, Row, Section, Strip } from '../components/ui.jsx';
import { msg, t } from '../i18n.js';
import { ask, askText, byLabel, byName, may, toast, useDb } from '../store.js';

/** Actions that ask more in a window of their own. */
const DIALOGS = new Set(['install', 'uninstall', 'file', 'rename', 'script']);

/** A profile that is added gets the highest priority. */
const setProfile = async (d, how, id) => {
  const rest = d.profileIds.filter((x) => x !== id);
  if (d.profileIds.includes(id) !== (how === 'add')) await api('PATCH', `devices/${d.id}`, { profileIds: how === 'add' ? [id, ...rest] : rest });
};

const setGroup = async (d, how, id) => {
  if (d.groups.includes(id) !== (how === 'join')) await api('PUT', `devices/${d.id}/groups`, { groups: how === 'join' ? [...d.groups, id] : d.groups.filter((x) => x !== id) });
};

/** Which tablets the table shows: [name, whether a tablet belongs to it, color of the number]. */
const VIEWS = {
  all: [msg('All tablets'), () => true, 'text.primary'],
  online: [msg('Online'), (d) => d.online, 'tint.okText'],
  offline: [msg('Offline'), (d) => !d.online, 'text.secondary'],
  attention: [msg('Needs attention'), (d) => notes(d).some(([, bad]) => bad), 'error.main'],
};

const Views = ({ tablets, view, onChange }) => (
  <Strip min={150}>
    {Object.entries(VIEWS).map(([k, [name, fits, color]]) => (
      <ButtonBase key={k} aria-pressed={view === k} onClick={() => onChange(k)} sx={{ justifyContent: 'flex-start', alignItems: 'baseline', gap: 1.25, px: 2.25, py: 1.75, boxShadow: view === k ? 'inset 0 -3px 0 var(--mui-palette-primary-main)' : undefined, '&:hover': { bgcolor: 'action.hover' }, '&.Mui-focusVisible': { bgcolor: 'soft.main' } }}>
        <Typography component="strong" sx={{ color, fontSize: '1.625rem', lineHeight: 1.25, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>{tablets.filter(fits).length}</Typography>
        <Typography component="span" variant="body2" color="textSecondary" sx={{ fontWeight: 500 }}>{t(name)}</Typography>
      </ButtonBase>
    ))}
  </Strip>
);

export function Tablets() {
  const db = useDb();
  const [selection, setSelection] = useState([]);
  const [action, setAction] = useState('');
  const [wanted, setWanted] = useState('');
  const [view, setView] = useState('all');
  const [dialog, setDialog] = useState(null); // { kind, label, ids }
  const [busy, go] = useRun();
  const table = useGridApiRef();
  const all = byName(db.devices);
  if (!all.length) {
    return (
      <Section title={t('No tablets')}>
        <Typography>{may(db, 'manage') ? t('Create a QR code to set up a tablet after a factory reset.') : t('Ask an administrator to give you access to a tablet.')}</Typography>
        {may(db, 'manage') && <Box><Button variant="contained" href="#/add">{t('Add tablet')}</Button></Box>}
      </Section>
    );
  }
  const group = db.groups.some((g) => g.id === wanted) || wanted === 'none' ? wanted : '';
  const inGroup = all.filter((d) => !group || (group === 'none' ? !d.groups.length : d.groups.includes(group)));
  const ds = inGroup.filter(VIEWS[view][1]);
  const agent = db.releases.filter((r) => r.package === db.agentPackage && !waits(r)).sort((a, b) => b.versionCode - a.versionCode)[0];
  const bulk = [
    ...(may(db, 'control') ? [['reload', t('Reload page')], ['screenOn', t('Screen on')], ['screenOff', t('Screen off')], ['message', t('Show message')], ['speak', t('Speak text')], ['reboot', t('Restart')]] : []),
    ...(may(db, 'apps') && agent ? [['update', t('Update MDM app to {version}', { version: agent.versionName })]] : []),
    ...(may(db, 'apps') && newestApps(db.releases, db.agentPackage).length ? [['install', t('Install app')]] : []),
    ...(may(db, 'apps') ? [['uninstall', t('Uninstall app')]] : []),
    ...(may(db, 'files') ? [['file', t('Send file')]] : []),
    ...(db.me.admin && db.scripts.length ? [['script', t('Run script')]] : []),
    ...(may(db, 'config') ? [['rename', t('Rename')]] : []),
    ...(may(db, 'config') ? [...db.profiles.map((p) => [`add:${p.id}`, t('Add profile: {name}', { name: p.name })]), ...db.profiles.map((p) => [`drop:${p.id}`, t('Remove profile: {name}', { name: p.name })])] : []),
    ...(may(db, 'manage') ? [['join', msg('Add to group: {name}')], ['leave', msg('Remove from group: {name}')]].flatMap(([k, text]) => byName(db.groups.filter((g) => !g.rules)).map((g) => [`${k}:${g.id}`, t(text, { name: g.name })])) : []),
  ];
  const choose = bulk.length > 0;
  const chosen = bulk.find(([k]) => k === action) || bulk[0];

  const runBulk = async () => {
    // In the order of the table. A tablet that is filtered out is left alone.
    const shown = gridExpandedSortedRowIdsSelector(table);
    const sel = shown.filter((id) => selection.includes(id)).map((id) => ds.find((d) => d.id === id)).filter(Boolean);
    if (!sel.length) return toast(t('Select one or more tablets first'), 'warning');
    const [k, label] = chosen;
    if (DIALOGS.has(k)) return setDialog({ kind: k, label, ids: sel.map((d) => d.id) });
    let text;
    if ((k === 'message' || k === 'speak') && !(text = await askText(t('Text'), { action: label }))) return;
    if ((k === 'reboot' || k === 'update') && !(await ask(`${label}: ${sel.map((d) => d.name).join(', ')}?`, { action: label }))) return;
    const one = (d) => (k === 'screenOn' || k === 'screenOff' ? act(d.id, 'screen', { on: k === 'screenOn' })
      : k === 'update' ? api('POST', `devices/${d.id}/install/${agent.id}`)
        : /^(add|drop):/.test(k) ? setProfile(d, ...k.split(':')) : /^(join|leave):/.test(k) ? setGroup(d, ...k.split(':')) : act(d.id, k, { text }));
    await go(async () => {
      const res = await Promise.allSettled(sel.map(one));
      await reload();
      const bad = res.flatMap((x, i) => (x.status === 'rejected' ? [`${sel[i].name}: ${x.reason.message}`] : []));
      if (bad.length) throw new Error(bad.join('; '));
    }, t('Done on {count} tablet(s)', { count: sel.length }));
  };

  const selectionBar = (count) => choose && count > 0 && (
    <Row sx={{ px: 1.75, py: 1, bgcolor: 'soft.main', borderTop: 1, borderColor: 'divider' }}>
      <Typography variant="body2" role="status" sx={{ fontWeight: 600, mr: 1 }}>{t('{count} selected', { count })}</Typography>
      <Field label={t('Action for selection')} hideLabel value={chosen[0]} onChange={(e) => setAction(e.target.value)} options={byLabel(bulk)} sx={{ width: 260, maxWidth: '100%' }} />
      <Button variant="contained" loading={busy} onClick={runBulk}>{t('Run on selection')}</Button>
      <Button variant="text" onClick={() => setSelection([])}>{t('Clear selection')}</Button>
    </Row>
  );
  return (
    <Page>
      <PageTitle action={may(db, 'manage') && <Button variant="contained" startIcon={<Add />} href="#/add">{t('Add tablet')}</Button>}>{t('Tablets')}</PageTitle>
      <Views tablets={inGroup} view={view} onChange={setView} />
      <TabletGrid apiRef={table} tablets={ds} selection={selection} onSelect={choose ? setSelection : undefined}
        start={db.groups.length > 0 && <Field label={t('Group')} hideLabel value={group} onChange={(e) => setWanted(e.target.value)} options={[['', t('All groups')], ...byName(db.groups).map((g) => [g.id, g.name]), ['none', t('Without a group')]]} sx={{ width: 200, maxWidth: '100%' }} />}
        below={(shown) => selectionBar(shown.filter((id) => selection.includes(id)).length)} />
      {dialog && <BulkDialog {...dialog} onClose={() => setDialog(null)} />}
    </Page>
  );
}
