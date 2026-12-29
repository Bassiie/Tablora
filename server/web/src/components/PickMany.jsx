import { useId } from 'react';
import { Autocomplete, Box, FormHelperText, TextField, Typography } from '@mui/material';
import { t } from '../i18n.js';
import { byName } from '../store.js';

/** Several tablets or groups from a long list, with searching. `options` are { id, name }; `value` are ids. */
export function PickMany({ label, help, options, value, onChange }) {
  const id = useId();
  const sorted = byName(options);
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography component="label" htmlFor={id} variant="body2" color="textSecondary" sx={{ display: 'block', mb: 0.5 }}>{label}</Typography>
      <Autocomplete multiple disableCloseOnSelect size="small" id={id} options={sorted} value={sorted.filter((x) => value.includes(x.id))} onChange={(_, chosen) => onChange(chosen.map((x) => x.id))}
        getOptionLabel={(x) => x.name} getOptionKey={(x) => x.id} isOptionEqualToValue={(a, b) => a.id === b.id} noOptionsText={t('Nothing found')} clearText={t('Clear')} openText={t('Open')} closeText={t('Close')}
        renderInput={(params) => <TextField {...params} placeholder={value.length ? '' : t('Choose')} />} />
      {help && <FormHelperText sx={{ mx: 0 }}>{help}</FormHelperText>}
    </Box>
  );
}
