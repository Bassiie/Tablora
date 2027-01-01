import { List, ListItemButton, ListItemText } from '@mui/material';
import ChevronRight from '@mui/icons-material/ChevronRight';
import { Page, PageTitle, Section } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { placesOf, useDb } from '../store.js';

/** For somebody who works in several organizations, but not in the main one. */
export function Places() {
  return (
    <Page sx={{ maxWidth: 560 }}>
      <PageTitle>{t('Choose an organization')}</PageTitle>
      <Section>
        <List disablePadding>{placesOf(useDb()).map((p) => <ListItemButton key={p.path} component="a" href={`${p.path}/`} sx={{ borderRadius: 1 }}><ListItemText primary={p.name} /><ChevronRight /></ListItemButton>)}</List>
      </Section>
    </Page>
  );
}
