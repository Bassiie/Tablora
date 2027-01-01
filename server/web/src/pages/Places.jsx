import { List, ListItemButton, ListItemText } from '@mui/material';
import ChevronRight from '@mui/icons-material/ChevronRight';
import { Dim, Page, PageTitle, Section } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { placesOf, useDb } from '../store.js';

/** For somebody who works in several organizations, but not in the main one. */
export function Places() {
  const places = placesOf(useDb());
  return (
    <Page sx={{ maxWidth: 560 }}>
      <PageTitle>{t('Choose an organization')}</PageTitle>
      <Section>
        {!places.length && <Dim>{t('You cannot work in any organization yet. Ask the administrator of the server for access.')}</Dim>}
        <List disablePadding>{places.map((p) => <ListItemButton key={p.path} component="a" href={`${p.path}/`} sx={{ borderRadius: 1 }}><ListItemText primary={p.name} /><ChevronRight /></ListItemButton>)}</List>
      </Section>
    </Page>
  );
}
