import { useState } from 'react';
import { Stack, TextField, Typography } from '@mui/material';
import { t } from '../i18n.js';
import { AddLine, Pick, Rule, unfinished, useList } from './AppRules.jsx';
import { Dim, Field } from './ui.jsx';

/** Names to choose from; anything else can be typed. */
const KNOWN = {
  global: ['adb_enabled', 'animator_duration_scale', 'auto_time', 'auto_time_zone', 'data_roaming', 'development_settings_enabled', 'heads_up_notifications_enabled', 'stay_on_while_plugged_in', 'transition_animation_scale', 'window_animation_scale'],
  system: ['dtmf_tone', 'font_scale', 'haptic_feedback_enabled', 'screen_brightness', 'sound_effects_enabled', 'time_12_24', 'vibrate_when_ringing'],
};

/** Form for a list of { table, name, value }. */
export function AndroidSettings({ label, help, value: list, onChange }) {
  const { add, change, remove } = useList(list, onChange);
  const [table, setTable] = useState('global');
  const [typed, setTyped] = useState('');
  const name = typed.trim();
  const taken = (x) => list.some((r) => r.table === table && r.name === x);
  return (
    <Stack spacing={1.5} role="group" aria-label={label}>
      <div>
        <Typography variant="subtitle2" component="h3">{label}</Typography>
        {help && <Dim small>{help}</Dim>}
        <Dim small>{t('Android decides which settings an app may change. Most of them need a permission that a tablet only gets when it is set up over USB. The page of the tablet shows what was refused.')}</Dim>
      </div>
      {list.map((r, i) => (
        <Rule key={`${r.table} ${r.name}`} title={r.name} name={r.table} onDelete={() => remove(i)}>
          <Field label={r.name} hideLabel placeholder={t('Value')} value={r.value} onChange={(e) => change(i, { value: e.target.value })} autoComplete="off" htmlInput={{ maxLength: 1000 }} />
        </Rule>
      ))}
      <AddLine disabled={!name || taken(name)} onAdd={() => { add({ table, name, value: '' }); setTyped(''); }}>
        <TextField select label={t('Kind')} value={table} onChange={(e) => setTable(e.target.value)} sx={{ flex: '0 1 130px' }} slotProps={{ select: { native: true } }}>
          {Object.keys(KNOWN).map((k) => <option key={k} value={k}>{k}</option>)}
        </TextField>
        <Pick label={t('Setting')} value={typed} onChange={setTyped} error={unfinished(name)} options={KNOWN[table].filter((x) => !taken(x)).map((x) => ({ value: x, label: x }))} />
      </AddLine>
    </Stack>
  );
}
