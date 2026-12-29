import { useState } from 'react';
import { Box, Button, Card, CardActionArea, CardContent, Checkbox, Chip, Stack, Typography } from '@mui/material';
import BatteryFull from '@mui/icons-material/BatteryFull';
import BatteryCharging from '@mui/icons-material/BatteryChargingFull';
import { act, api, reload, useRun } from '../api.js';
import { newestApps } from '../bulk.js';
import { BulkDialog } from '../components/BulkDialog.jsx';
import { Check, Dim, Dot, Field, Page, PageTitle, Row, Section } from '../components/ui.jsx';
import { msg, t, when } from '../i18n.js';
import { ask, askText, byName, groupNames, may, profileNames, toast, useDb } from '../store.js';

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

function Tile({ d, db, selected, onSelect }) {
  const queued = d.queue.filter((q) => !q.confirmedAt).length;
  const problem = (text, key) => <Typography key={key} variant="body2" color="error">{text}</Typography>;
  return (
    <Card sx={{ display: 'flex', alignItems: 'stretch' }}>
      {onSelect && <Box sx={{ pt: 1 }}><Checkbox size="small" checked={selected} onChange={(e) => onSelect(e.target.checked)} slotProps={{ input: { 'aria-label': t('Select {name}', { name: d.name }) } }} /></Box>}
      <CardActionArea href={`#/device/${d.id}`} sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'flex-start' }}>
        <CardContent sx={{ width: '100%', ...(onSelect && { pl: 1 }) }}>
          <Stack spacing={0.75}>
            <Box sx={{ display: 'flex', alignItems: 'center' }}><Dot on={d.online} /><Typography variant="subtitle1" component="h2" sx={{ fontWeight: 500, overflowWrap: 'anywhere' }}>{d.name}</Typography></Box>
            <Dim small>{d.info.manufacturer} {d.info.model}</Dim>
            {d.online ? (
              <Row>
                <Chip size="small" variant="outlined" icon={d.state.charging ? <BatteryCharging /> : <BatteryFull />} label={`${d.state.battery ?? '?'}%${d.state.charging ? `, ${t('charging')}` : ''}`} />
                <Chip size="small" variant="outlined" label={d.state.screen ? t('screen on') : t('screen off')} />
              </Row>
            ) : <Typography variant="body2">{t('Offline, last seen {time}', { time: when(d.lastSeen) })}</Typography>}
            {d.lost && problem(d.lost.confirmed ? t('Lost mode is on') : t('Lost mode requested'), 'lost')}
            {d.lostEnding && problem(t('Lost mode is ending'), 'lost')}
            <Dim small>{t('Profiles: {names}', { names: profileNames(db, d.profileIds) })}</Dim>
            {d.groups.length > 0 && <Dim small>{t('Groups: {names}', { names: groupNames(db, d.groups) })}</Dim>}
            {d.alerts.map((a, i) => problem(t(a.msg ?? a.text, a.params), i))}
            {d.compliance?.length > 0 && problem(t('Not compliant: {count} problem(s)', { count: d.compliance.length }))}
            {queued > 0 && <Typography variant="body2">{t('{count} command(s) in the queue', { count: queued })}</Typography>}
            {queued < d.queue.length && <Typography variant="body2">{t('Factory reset confirmed by the tablet')}</Typography>}
            {d.update && <Typography variant="body2" color="primary">{t('Update {version} available', { version: d.update.versionName })}</Typography>}
          </Stack>
        </CardContent>
      </CardActionArea>
    </Card>
  );
}

export function Tablets() {
  const db = useDb();
  const [selection, setSelection] = useState([]);
  const [action, setAction] = useState('');
  const [wanted, setWanted] = useState('');
  const [dialog, setDialog] = useState(null); // { kind, label, ids }
  const [busy, go] = useRun();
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
  // Hidden tablets keep their tick, but are left alone.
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
    ...(db.me.admin ? [['join', msg('Add to group: {name}')], ['leave', msg('Remove from group: {name}')]].flatMap(([k, text]) => byName(db.groups).map((g) => [`${k}:${g.id}`, t(text, { name: g.name })])) : []),
  ];
  const choose = bulk.length > 0 && all.length > 1;
  const chosen = bulk.find(([k]) => k === action) || bulk[0];
  const sel = ds.filter((d) => selection.includes(d.id));

  const runBulk = async () => {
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
          <Check label={t('All')} disabled={!ds.length} checked={ds.length > 0 && sel.length === ds.length} indeterminate={sel.length > 0 && sel.length < ds.length} onChange={() => setSelection(sel.length === ds.length ? [] : ds.map((d) => d.id))} />
          <Field label={t('Action for selection')} hideLabel value={chosen[0]} onChange={(e) => setAction(e.target.value)} options={bulk} sx={{ width: 280, maxWidth: '100%' }} />
          <Button loading={busy} onClick={runBulk}>{t('Run on selection')}</Button>
        </Row>
      )}
      {!ds.length && <Dim>{t('No tablets in this group.')}</Dim>}
      <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(290px, 100%), 1fr))', gap: 2 }}>
        {ds.map((d) => (
          <Tile key={d.id} d={d} db={db} selected={selection.includes(d.id)}
            onSelect={choose ? (on) => setSelection((x) => (on ? [...x, d.id] : x.filter((id) => id !== d.id))) : undefined} />
        ))}
      </Box>
      {dialog && <BulkDialog {...dialog} onClose={() => setDialog(null)} />}
    </Page>
  );
}
