import { useEffect, useId, useState } from 'react';
import { Box, Button } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api } from '../api.js';
import { msg, t } from '../i18n.js';
import { byLabel, byName, useDb } from '../store.js';
import { Dim, Field, IconAction, Note, Page, Row } from './ui.jsx';

const TEXT = [['is', msg('is')], ['contains', msg('contains')], ['starts', msg('starts with')]];
const VERSION = [['is', msg('is')], ['min', msg('is at least')], ['below', msg('is lower than')]];
/** What a rule can be about: [name, ways to compare, known values of a tablet]. The server checks everything, see groupRules.js. */
const FIELDS = {
  model: [msg('Model'), TEXT, (d) => [d.info.model]],
  manufacturer: [msg('Manufacturer'), TEXT, (d) => [d.info.manufacturer]],
  name: [msg('Name of the tablet'), TEXT, (d) => [d.name]],
  android: [msg('Android version'), VERSION, (d) => [d.info.android]],
  patch: [msg('Age of the security patch (days)'), [['older', msg('is more than')], ['newer', msg('is at most')]], () => []],
  version: [msg('Version of the MDM app'), VERSION, (d) => [d.info.versionName]],
  app: [msg('Installed app'), [['is', msg('is')]], (d) => Object.keys(d.info.packages || {})],
  serial: [msg('Serial number'), TEXT, (d) => [d.info.serial]],
  place: [msg('Place'), TEXT, (d) => [d.inventory?.place]],
  owner: [msg('Owner'), TEXT, (d) => [d.inventory?.owner]],
  note: [msg('Note'), TEXT, () => []],
  warranty: [msg('Days until the warranty ends'), [['within', msg('is at most')], ['later', msg('is more than')]], () => []],
};
const DAYS = ['patch', 'warranty'];
export const emptyRule = () => ({ field: 'model', op: 'is', value: '' });
/** The rules as the server wants them: a number of days is a number. */
export const readRules = ({ match, list }) => ({ match, list: list.map((r) => ({ ...r, value: DAYS.includes(r.field) ? Number(r.value) : r.value })) });

export const groupLabel = (g) => (g.rules ? t('{name} (by rules)', { name: g.name }) : g.name);

/** For wherever a group decides who gets access. */
export const ByRulesWarning = ({ groups }) => groups.some((g) => g.rules) && (
  <Note severity="warning">{t('A group with rules relies on what a tablet says about itself. Somebody who controls a tablet can change that. The tablet then gets the profiles of the group, and the users of the group get access to it. If that matters, choose the tablets by hand.')}</Note>
);

function Rule({ rule, onChange, onRemove }) {
  const { devices } = useDb();
  const id = useId();
  const [, ops, values] = FIELDS[rule.field];
  const known = [...new Set(devices.flatMap(values).filter(Boolean))].sort();
  return (
    <Row>
      <Field label={t('Property')} hideLabel value={rule.field} onChange={(e) => onChange({ field: e.target.value, op: FIELDS[e.target.value][1][0][0], value: '' })} options={byLabel(Object.entries(FIELDS).map(([k, [label]]) => [k, t(label)]))} sx={{ flex: '2 1 200px', width: 'auto' }} />
      <Field label={t('Comparison')} hideLabel value={rule.op} onChange={(e) => onChange({ ...rule, op: e.target.value })} options={ops.map(([k, label]) => [k, t(label)])} sx={{ flex: '1 1 140px', width: 'auto' }} />
      <Field label={t('Value')} hideLabel required value={rule.value} onChange={(e) => onChange({ ...rule, value: e.target.value })} type={DAYS.includes(rule.field) ? 'number' : 'text'} htmlInput={DAYS.includes(rule.field) ? { min: 1, max: 3650 } : { maxLength: rule.field === 'app' ? 255 : 100, list: id, autoCapitalize: 'none' }} sx={{ flex: '2 1 200px' }} />
      <datalist id={id}>{known.map((v) => <option key={v} value={v} />)}</datalist>
      <IconAction icon={Delete} label={t('Remove rule')} onClick={onRemove} disabled={!onRemove} />
    </Row>
  );
}

/** Editor for the rules of a group, with the tablets that fit right now. */
export function GroupRules({ value, onChange }) {
  const db = useDb();
  const [found, setFound] = useState(null); // ids, or { error }
  const { match, list } = value;
  const query = list.every((r) => String(r.value).trim()) ? JSON.stringify(readRules(value)) : '';
  useEffect(() => {
    let old = false;
    setFound(null);
    const timer = query && setTimeout(() => api('GET', `groups/preview?rules=${encodeURIComponent(query)}`).then((r) => r.devices, (e) => ({ error: e.message })).then((r) => old || setFound(r)), 300);
    return () => { old = true; clearTimeout(timer); };
  }, [query]);
  const set = (next) => onChange({ match, list: next });
  const names = Array.isArray(found) && byName(db.devices.filter((d) => found.includes(d.id))).map((d) => d.name);
  return (
    <Page>
      <Field label={t('A tablet is in the group if')} value={match} onChange={(e) => onChange({ match: e.target.value, list })} options={[['all', t('all rules fit')], ['any', t('at least one rule fits')]]} />
      {list.map((r, i) => <Rule key={i} rule={r} onChange={(next) => set(list.map((x, j) => (j === i ? next : x)))} onRemove={list.length > 1 ? () => set(list.filter((_, j) => j !== i)) : undefined} />)}
      <Box><Button disabled={list.length >= 20} onClick={() => set([...list, emptyRule()])}>{t('Add rule')}</Button></Box>
      {found?.error ? <Note severity="error">{found.error}</Note> : (
        <Dim small role="status">{!query ? t('Fill in the rules to see which tablets fit.') : !names ? t('Searching…') : names.length ? t('{count} tablet(s) fit now: {names}', { count: names.length, names: names.join(', ') }) : t('No tablet fits now.')}</Dim>
      )}
      <Dim small>{t('Capitals make no difference. A tablet that did not report something yet does not fit. An offline tablet keeps the last known values.')}</Dim>
    </Page>
  );
}
