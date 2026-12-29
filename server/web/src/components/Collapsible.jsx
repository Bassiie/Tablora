import { useState } from 'react';
import { Accordion, AccordionDetails, AccordionSummary, Stack, Typography } from '@mui/material';
import ExpandMore from '@mui/icons-material/ExpandMore';

/** Part of a page that folds; with `lazy` the contents only start once it is opened. Opens by itself for an invalid field, because the browser cannot point at a hidden one. */
export function Collapsible({ title, note, open: start = false, lazy, children }) {
  const [open, setOpen] = useState(start);
  const invalid = (e) => {
    if (open) return;
    const { form } = e.target;
    setOpen(true);
    setTimeout(() => form?.reportValidity(), 400); // after the animation
  };
  return (
    <Accordion expanded={open} onChange={(_, v) => setOpen(v)} onInvalidCapture={invalid} slotProps={{ transition: { mountOnEnter: !!lazy } }}>
      <AccordionSummary expandIcon={<ExpandMore />}>
        <Typography component="span" sx={{ fontWeight: 500 }}>{title}</Typography>
        {note && <Typography component="span" variant="body2" color="textSecondary" sx={{ ml: 1, alignSelf: 'center' }}>{note}</Typography>}
      </AccordionSummary>
      <AccordionDetails><Stack spacing={2}>{children}</Stack></AccordionDetails>
    </Accordion>
  );
}
