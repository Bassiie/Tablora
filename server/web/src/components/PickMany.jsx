import { useId, useMemo } from 'react';
import { Autocomplete, Box, FormHelperText, TextField, Typography } from '@mui/material';
import { t } from '../i18n.js';
import { byName } from '../store.js';
import { LABEL } from './ui.jsx';

/** Several tablets or groups from a long list, with searching. `options` are { id, name }; `value` are ids. */
export function PickMany({ label, help, options, value, onChange }) {
  const id = useId();
  const names = new Map(byName(options).map((x) => [x.id, x.name]));
  const ids = [...names.keys()];
  // A new list on every drawing, such as when a tablet reports something, would clear what was typed.
  const known = ids.filter((x) => value.includes(x)).join();
  const chosen = useMemo(() => (known ? known.split(',') : []), [known]);
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography component="label" htmlFor={id} variant="body2" sx={LABEL}>{label}</Typography>
      <Autocomplete multiple disableCloseOnSelect size="small" id={id} options={ids} value={chosen} onChange={(_, next) => onChange(next)}
        getOptionLabel={(x) => names.get(x) ?? ''} getOptionKey={(x) => x} noOptionsText={t('Nothing found')} clearText={t('Clear')} openText={t('Open')} closeText={t('Close')}
        renderInput={(params) => <TextField {...params} placeholder={value.length ? '' : t('Choose')} />} />
      {help && <FormHelperText sx={{ mx: 0 }}>{help}</FormHelperText>}
    </Box>
  );
}
