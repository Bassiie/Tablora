import { useState } from 'react';
import { Box, Button } from '@mui/material';
import { api, reload } from '../../api.js';
import { Dim, Facts, Field, Fields, Form, Page, Row, Section, Submit } from '../../components/ui.jsx';
import { t } from '../../i18n.js';
import { may, useDb } from '../../store.js';

/** What people write down about a tablet. Whoever sees the tablet sees this too. */
export function Inventory({ d }) {
  const db = useDb();
  const [open, setOpen] = useState(false);
  const values = d.inventory || {};
  const mayEdit = may(db, 'config');
  const rows = [[t('Place'), values.place], [t('Owner'), values.owner], [t('Warranty until'), values.warranty], [t('Note'), values.note]].filter(([, v]) => v);
  if (!rows.length && !mayEdit) return null;
  const save = async (f) => {
    await api('PATCH', `devices/${d.id}`, { inventory: Object.fromEntries(['place', 'owner', 'warranty', 'note'].map((k) => [k, f.get(k)])) });
    await reload();
    setOpen(false);
  };
  return (
    <Section title={t('Inventory')} action={mayEdit && !open && <Button onClick={() => setOpen(true)}>{t('Edit')}</Button>}>
      {!open ? (rows.length ? <Facts rows={rows} /> : <Dim>{t('Nothing was written down about this tablet yet.')}</Dim>) : (
        <Form onSend={save} ok={t('Saved')}>
          {(busy) => (
            <Page>
              <Fields>
                <Field label={t('Place')} name="place" defaultValue={values.place} htmlInput={{ maxLength: 100 }} />
                <Field label={t('Owner')} name="owner" defaultValue={values.owner} htmlInput={{ maxLength: 100 }} />
                <Field label={t('Warranty until')} name="warranty" type="date" defaultValue={values.warranty} />
              </Fields>
              <Field label={t('Note')} name="note" multiline minRows={2} defaultValue={values.note} htmlInput={{ maxLength: 1000 }} />
              <Dim small>{t('Everyone who sees this tablet can read this. Groups can use it in their rules.')}</Dim>
              <Box><Row><Submit busy={busy}>{t('Save')}</Submit><Button onClick={() => setOpen(false)}>{t('Cancel')}</Button></Row></Box>
            </Page>
          )}
        </Form>
      )}
    </Section>
  );
}
