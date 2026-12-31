import { useState } from 'react';
import { Accordion, AccordionDetails, AccordionSummary, Box, Stack, Typography } from '@mui/material';
import ExpandMore from '@mui/icons-material/ExpandMore';

/** Part of a page that folds; with `lazy` the contents only start once it is opened. Opens by itself for an invalid field, because the browser cannot point at a hidden one. `action` is a small button in the bar. */
export function Collapsible({ title, icon: Icon, note, open: start = false, lazy, action, children }) {
  const [open, setOpen] = useState(start);
  const invalid = (e) => {
    if (open) return;
    const { form } = e.target;
    setOpen(true);
    setTimeout(() => form?.reportValidity(), 400); // after the animation
  };
  const part = (
    <Accordion expanded={open} onChange={(_, v) => setOpen(v)} onInvalidCapture={invalid} slotProps={{ transition: { mountOnEnter: !!lazy } }}>
      <AccordionSummary expandIcon={<ExpandMore />}>
        {Icon && <Icon sx={{ mr: 1.75, alignSelf: 'center', color: 'primary.main' }} />}
        <Box component="span" sx={{ minWidth: 0, pr: action ? 5 : 0 }}>
          <Typography component="span" sx={{ display: 'block', fontWeight: 600 }}>{title}</Typography>
          {note && <Typography component="span" variant="body2" color="textSecondary" sx={{ display: 'block' }}>{note}</Typography>}
        </Box>
      </AccordionSummary>
      <AccordionDetails><Stack spacing={2}>{children}</Stack></AccordionDetails>
    </Accordion>
  );
  // Next to the bar instead of in it, because that is a button itself.
  return action ? <Box sx={{ position: 'relative' }}>{part}<Box sx={{ position: 'absolute', top: note ? 16 : 8, right: 48, zIndex: 1 }}>{action}</Box></Box> : part;
}
