import { useId, useRef, useState } from 'react';
import { Alert, Box, Button, Card, CardContent, Checkbox, FormControl, FormControlLabel, FormHelperText, IconButton, MenuItem, Select, Stack, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Tooltip, Typography } from '@mui/material';
import { useRun } from '../api.js';
import { ask } from '../store.js';

/** Click that asks first if needed, runs, and shows the result. */
function useAction({ onRun, ok, confirm, danger, label }) {
  const [busy, go] = useRun();
  return [busy, async () => {
    if (confirm && !(await ask(confirm, { action: label, danger }))) return;
    await go(onRun, ok);
  }];
}

export function RunButton({ onRun, ok, confirm, danger, children, ...props }) {
  const [busy, click] = useAction({ onRun, ok, confirm, danger, label: children });
  return <Button color={danger ? 'error' : 'primary'} loading={busy} onClick={click} {...props}>{children}</Button>;
}

/** Icon button for in a table; `label` is the tooltip. Give `onRun`, `onClick` or `href`. */
export function IconAction({ icon: Icon, label, onRun, ok, confirm, danger, onClick, ...props }) {
  const [busy, click] = useAction({ onRun, ok, confirm, danger, label });
  return (
    <Tooltip title={label}>
      <span><IconButton size="small" aria-label={label} color={danger ? 'error' : 'default'} loading={busy} onClick={onRun ? click : onClick} {...props}><Icon fontSize="small" /></IconButton></span>
    </Tooltip>
  );
}

/** Button that opens the file dialog. `onFiles` gets a list of files. */
export function FileButton({ accept, multiple, onFiles, children, ...props }) {
  const input = useRef(null);
  return (
    <>
      <Button onClick={() => input.current.click()} {...props}>{children}</Button>
      <input ref={input} type="file" hidden accept={accept} multiple={multiple} onChange={(e) => {
        const files = [...e.target.files];
        e.target.value = ''; // so that choosing the same file again after an error counts as a change
        if (files.length) onFiles(files);
      }} />
    </>
  );
}

/** Form that is disabled for sending while it runs. `onSend` gets the FormData; children may be a function of `busy`. */
export function Form({ onSend, ok, children, ...props }) {
  const [busy, go] = useRun();
  return (
    <Box component="form" onSubmit={(e) => {
      e.preventDefault();
      if (busy) return;
      const data = new FormData(e.currentTarget);
      go(() => onSend(data), ok);
    }} {...props}>{typeof children === 'function' ? children(busy) : children}</Box>
  );
}
export const Submit = ({ busy, children, ...props }) => <Button type="submit" variant="contained" loading={busy} {...props}>{children}</Button>;

export const PageTitle = ({ children, action }) => (
  <Row between><Typography variant="h5" component="h1">{children}</Typography>{action}</Row>
);
export const Row = ({ between, children, sx }) => <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', justifyContent: between ? 'space-between' : undefined, ...sx }}>{children}</Box>;
export const Page = ({ children, sx }) => <Stack spacing={2} sx={sx}>{children}</Stack>;
export const Dim = ({ children, small, ...props }) => <Typography variant={small ? 'body2' : 'body1'} color="textSecondary" {...props}>{children}</Typography>;

export const Section = ({ title, action, children, sx }) => (
  <Card component="section" sx={sx}>
    <CardContent>
      <Stack spacing={2}>
        {(title || action) && <Row between>{title && <Typography variant="h6" component="h2">{title}</Typography>}{action}</Row>}
        {children}
      </Stack>
    </CardContent>
  </Card>
);
/** Message; on a small screen its button moves below the text. */
export const Note = ({ severity = 'info', ...props }) => <Alert severity={severity} sx={{ flexWrap: { xs: 'wrap', sm: 'nowrap' }, '& .MuiAlert-message': { flex: '1 1 0', minWidth: 0, overflowWrap: 'anywhere' }, '& .MuiAlert-action': { flexBasis: { xs: '100%', sm: 'auto' }, justifyContent: 'flex-end' } }} {...props} />;

/** Fields next to each other as far as they fit. */
export const Fields = ({ children }) => <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(300px, 100%), 1fr))', gap: 2, alignItems: 'start' }}>{children}</Box>;

const hidden = { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' };

/** Text field, or a list to choose from with `options` ([value, text]). The label stands above it, because many labels are long. */
export function Field({ label, help, options, hideLabel, htmlInput, end, sx, ...props }) {
  const id = useId();
  const labelId = `${id}-label`;
  const caption = <Typography component="label" id={labelId} htmlFor={options ? undefined : id} variant="body2" color="textSecondary" sx={hideLabel ? hidden : { display: 'block', mb: 0.5 }}>{label}</Typography>;
  if (options) {
    return (
      <FormControl fullWidth size="small" sx={sx}>
        {caption}
        <Select displayEmpty labelId={labelId} aria-describedby={help ? `${id}-help` : undefined} {...props}>{options.map(([k, v]) => <MenuItem key={k} value={k}>{v}</MenuItem>)}</Select>
        {help && <FormHelperText id={`${id}-help`} sx={{ mx: 0 }}>{help}</FormHelperText>}
      </FormControl>
    );
  }
  return (
    <Box sx={{ minWidth: 0, ...sx }}>
      {caption}
      <TextField id={id} helperText={help} slotProps={{ htmlInput, input: end && { endAdornment: end }, formHelperText: { sx: { mx: 0 } } }} {...props} />
    </Box>
  );
}

export function Check({ label, help, sx, ...props }) {
  const id = useId();
  return (
    <Box sx={sx}>
      <FormControlLabel control={<Checkbox size="small" slotProps={{ input: { 'aria-describedby': help ? id : undefined } }} {...props} />} label={label} />
      {help && <FormHelperText id={id} sx={{ mt: 0, ml: '30px' }}>{help}</FormHelperText>}
    </Box>
  );
}

/** Table with `head` as texts and `rows` as { key, cells }. The last column holds the buttons if its head is empty. */
export function DataTable({ head, rows, top, sx }) {
  const last = head && !head.at(-1);
  return (
    <TableContainer sx={sx}>
      <Table>
        {head && <TableHead><TableRow>{head.map((h, i) => <TableCell key={i}>{h}</TableCell>)}</TableRow></TableHead>}
        <TableBody>
          {rows.map(({ key, cells }) => (
            <TableRow key={key} hover>
              {cells.map((c, i) => (
                <TableCell key={i} sx={{ verticalAlign: top ? 'top' : undefined, overflowWrap: 'anywhere', ...(last && i === cells.length - 1 && { textAlign: 'right', whiteSpace: 'nowrap' }) }}>{c}</TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </TableContainer>
  );
}

/** List of properties with their values. */
export const Facts = ({ rows }) => (
  <Box component="dl" sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, max-content) minmax(45%, 1fr)', gap: '5px 18px', m: 0 }}>
    {rows.map(([k, v]) => [
      <Typography key={k} component="dt" variant="body2" color="textSecondary">{k}</Typography>,
      <Typography key={`${k}-value`} component="dd" variant="body2" sx={{ m: 0, overflowWrap: 'anywhere' }}>{String(v)}</Typography>,
    ])}
  </Box>
);

export const Code = ({ children, sx }) => <Box component="pre" sx={{ m: 0, p: 1.5, border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'background.default', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 13, ...sx }}>{children}</Box>;

export const Dot = ({ on }) => <Box component="span" sx={{ display: 'inline-block', flexShrink: 0, width: 10, height: 10, borderRadius: '50%', mr: 1, bgcolor: on ? 'success.main' : 'action.disabled' }} />;

/** Bar with the save button that stays in view under a long form. */
export const StickyBar = ({ children }) => <Row sx={{ position: 'sticky', bottom: 0, zIndex: 2, py: 1.5, bgcolor: 'background.default' }}>{children}</Row>;

/** Counts up after a change, to use as key: the form then starts again with the new values. */
export function useVersion() {
  const [version, setVersion] = useState(0);
  return [version, () => setVersion((v) => v + 1)];
}
