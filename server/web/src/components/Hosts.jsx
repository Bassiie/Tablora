import { useState } from 'react';
import { Alert, Box, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogContentText, LinearProgress, Paper, Snackbar, Stack, TextField, Typography } from '@mui/material';
import { t } from '../i18n.js';
import { OTHER, setState, useStore } from '../store.js';

/** Messages at the bottom of the screen, see toast(). */
export function ToastHost() {
  const { toast, uploads } = useStore();
  if (!toast) return null;
  const close = (_, reason) => reason !== 'clickaway' && setState((s) => ({ toast: { ...s.toast, open: false } }));
  return (
    <Snackbar key={toast.id} open={toast.open} onClose={close} autoHideDuration={toast.severity === 'error' ? 8000 : 4000}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }} sx={uploads.length ? { mb: 10 } : undefined}>
      <Alert severity={toast.severity} variant="filled" onClose={close} closeText={t('Close')}>{toast.text}</Alert>
    </Snackbar>
  );
}

/** Progress of uploads. It stands outside the pages, so it stays when another page is opened. */
export function UploadHost() {
  const { uploads } = useStore();
  return (
    <Stack spacing={1} sx={{ position: 'fixed', bottom: 24, left: '50%', transform: 'translateX(-50%)', width: 'min(420px, 92vw)', zIndex: 'snackbar' }}>
      {uploads.map((u) => {
        const text = u.processing ? t('Processing {name}', { name: u.name }) : t('Uploading {name}', { name: u.name });
        return (
          <Paper key={u.id} elevation={6} sx={{ p: 2, display: 'flex', gap: 2, alignItems: 'center' }}>
            <CircularProgress size={22} aria-hidden />
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography role="status" noWrap>{text}</Typography>
              <LinearProgress aria-label={text} variant={u.progress == null ? 'indeterminate' : 'determinate'} value={u.progress ?? undefined} />
            </Box>
            {u.progress != null && <Typography sx={{ minWidth: '2.6em', textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{Math.floor(u.progress)}%</Typography>}
          </Paper>
        );
      })}
    </Stack>
  );
}

function DialogBody({ dialog, close }) {
  const [value, setValue] = useState(dialog.value ?? '');
  return (
    <form onSubmit={(e) => { e.preventDefault(); close(dialog.input ? value : true); }}>
      <DialogContent>
        <DialogContentText id="dialog-text" sx={{ color: 'text.primary', overflowWrap: 'anywhere' }}>{dialog.text}</DialogContentText>
        {dialog.input && (
          <TextField autoFocus sx={{ mt: 2 }} type={dialog.type} value={value} onChange={(e) => setValue(e.target.value)}
            slotProps={{ htmlInput: { 'aria-labelledby': 'dialog-text', autoComplete: 'off' } }} />
        )}
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button variant="text" onClick={() => close(dialog.input ? null : false)}>{t('Cancel')}</Button>
        {dialog.other && <Button onClick={() => close(OTHER)}>{dialog.other}</Button>}
        {dialog.action !== null && <Button type="submit" variant="contained" color={dialog.danger ? 'error' : 'primary'} autoFocus={!dialog.input}>{dialog.action || t('OK')}</Button>}
      </DialogActions>
    </form>
  );
}

/** Questions, see ask() and askText(). */
export function DialogHost() {
  const { dialog } = useStore();
  if (!dialog) return null;
  const close = (answer) => {
    dialog.resolve(answer);
    setState({ dialog: { ...dialog, open: false } });
  };
  return (
    <Dialog open={dialog.open} onClose={() => close(dialog.input ? null : false)} fullWidth maxWidth="xs" aria-labelledby="dialog-text">
      <DialogBody key={dialog.id} dialog={dialog} close={close} />
    </Dialog>
  );
}
