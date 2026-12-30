import { useState } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { gridExpandedSortedRowIdsSelector, useGridApiRef } from '@mui/x-data-grid';
import { act, api, reload, useRun } from '../api.js';
import { newestApps } from '../bulk.js';
import { BulkDialog } from '../components/BulkDialog.jsx';
import { TabletGrid } from '../components/TabletGrid.jsx';
import { Dim, Field, Page, PageTitle, Row, Section } from '../components/ui.jsx';
import { msg, t } from '../i18n.js';
import { ask, askText, byName, may, toast, useDb } from '../store.js';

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

export function Tablets() {
  const db = useDb();
  const [selection, setSelection] = useState([]);
  const [action, setAction] = useState('');
  const [wanted, setWanted] = useState('');
  const [dialog, setDialog] = useState(null); // { kind, label, ids }
  const [busy, go] = useRun();
  const table = useGridApiRef();
  const all = byName(db.devices);
  if (!all.length) {
    return (
      <Section title={t('No tablets')}>
        <Typography>{db.me.admin ? t('Create a QR code to set up a tablet after a factory reset.') : t('Ask an administrator to give you access to a tablet.')}</Typography>
        {db.me.admin && <Box><Button variant="contained" href="#/add">{t('Add tablet')}</Button></Box>}
      </Section>
    );
  }
  const group = db.groups.some((g) => g.id === wanted) || wanted === 'none' ? wanted : '';
  const ds = all.filter((d) => !group || (group === 'none' ? !d.groups.length : d.groups.includes(group)));
  const agent = db.releases.filter((r) => r.package === db.agentPackage && !r.held).sort((a, b) => b.versionCode - a.versionCode)[0];
  const bulk = [
    ...(may(db, 'control') ? [['reload', t('Reload page')], ['screenOn', t('Screen on')], ['screenOff', t('Screen off')], ['message', t('Show message')], ['speak', t('Speak text')], ['reboot', t('Restart')]] : []),
    ...(may(db, 'apps') && agent ? [['update', t('Update MDM app to {version}', { version: agent.versionName })]] : []),
    ...(may(db, 'apps') && newestApps(db.releases, db.agentPackage).length ? [['install', t('Install app')]] : []),
    ...(may(db, 'apps') ? [['uninstall', t('Uninstall app')]] : []),
    ...(may(db, 'files') ? [['file', t('Send file')]] : []),
    ...(db.scripts?.length ? [['script', t('Run script')]] : []),
    ...(may(db, 'config') ? [['rename', t('Rename')]] : []),
    ...(may(db, 'config') ? [...db.profiles.map((p) => [`add:${p.id}`, t('Add profile: {name}', { name: p.name })]), ...db.profiles.map((p) => [`drop:${p.id}`, t('Remove profile: {name}', { name: p.name })])] : []),
    ...(db.me.admin ? [['join', msg('Add to group: {name}')], ['leave', msg('Remove from group: {name}')]].flatMap(([k, text]) => byName(db.groups.filter((g) => !g.rules)).map((g) => [`${k}:${g.id}`, t(text, { name: g.name })])) : []),
  ];
  const choose = bulk.length > 0;
  const chosen = bulk.find(([k]) => k === action) || bulk[0];

  const runBulk = async () => {
    // In the order of the table. A tablet that is filtered out is left alone.
    const shown = ds.length ? gridExpandedSortedRowIdsSelector(table) : [];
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

  return (
    <Page>
      <PageTitle action={db.groups.length > 0 && <Field label={t('Group')} hideLabel value={group} onChange={(e) => setWanted(e.target.value)} options={[['', t('All groups')], ...byName(db.groups).map((g) => [g.id, g.name]), ['none', t('Without a group')]]} sx={{ width: 220, maxWidth: '100%' }} />}>{t('Tablets')}</PageTitle>
      {choose && (
        <Row>
          <Field label={t('Action for selection')} hideLabel value={chosen[0]} onChange={(e) => setAction(e.target.value)} options={bulk} sx={{ width: 280, maxWidth: '100%' }} />
          <Button loading={busy} onClick={runBulk}>{t('Run on selection')}</Button>
        </Row>
      )}
      {ds.length ? <TabletGrid apiRef={table} tablets={ds} selection={selection} onSelect={choose ? setSelection : undefined} /> : <Dim>{t('No tablets in this group.')}</Dim>}
      {dialog && <BulkDialog {...dialog} onClose={() => setDialog(null)} />}
    </Page>
  );
}
