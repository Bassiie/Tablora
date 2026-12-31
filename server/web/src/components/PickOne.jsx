import { useId } from 'react';
import { Autocomplete, Box, FormHelperText, TextField, Typography } from '@mui/material';
import { t } from '../i18n.js';
import { LABEL } from './ui.jsx';

/** Every word has to be somewhere in the text, in any order and with or without accents. */
const plain = (text) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const matcher = (text) => {
  const words = plain(text).split(/\s+/).filter(Boolean);
  return (label) => words.every((w) => plain(label).includes(w));
};

/** One choice from a long list, with searching. `options` are [value, text], like those of Field. */
export function PickOne({ label, hideLabel, help, options, value, onChange, sx }) {
  const id = useId();
  // The field works with the values themselves. With a new object on every drawing, such as when a tablet reports something, it would clear what was typed.
  const labels = new Map(options);
  return (
    <Box sx={{ flex: 1, minWidth: 0, ...sx }}>
      {!hideLabel && <Typography component="label" htmlFor={id} variant="body2" sx={LABEL}>{label}</Typography>}
      <Autocomplete id={id} size="small" fullWidth disableClearable autoHighlight options={[...labels.keys()]} value={value} onChange={(_, k) => onChange(k)}
        getOptionLabel={(k) => labels.get(k) ?? ''} getOptionKey={(k) => k} filterOptions={(list, { inputValue }) => { const fits = matcher(inputValue); return list.filter((k) => fits(labels.get(k))); }}
        noOptionsText={t('Nothing found')} openText={t('Open')} closeText={t('Close')}
        renderInput={(params) => <TextField {...params} slotProps={{ ...params.slotProps, htmlInput: { ...params.slotProps?.htmlInput, ...(hideLabel && { 'aria-label': label }) } }} />} />
      {help && <FormHelperText sx={{ mx: 0 }}>{help}</FormHelperText>}
    </Box>
  );
}
