import { Link, Typography } from '@mui/material';
import { DataTable, Dim, Page, PageTitle, Section } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { byName, profileNames, useDb } from '../store.js';

export function Compliance() {
  const db = useDb();
  const ds = byName(db.devices);
  const wrong = ds.filter((d) => d.compliance?.length).length;
  const status = (d) => {
    if (!d.compliance) return t('Not checked');
    if (!d.compliance.length) return t('Compliant');
    return d.compliance.map((c, i) => <Typography key={i} variant="body2" color="error">{t(c.msg, c.params)}</Typography>);
  };
  return (
    <Page>
      <PageTitle>{t('Compliance')}</PageTitle>
      <Dim>{t('Every tablet is compared with the rules in its profiles, under Compliance.')} {wrong > 0 && t('{count} of {total} tablets are not compliant.', { count: wrong, total: ds.length })}</Dim>
      <Section>
        {ds.length ? (
          <DataTable top head={[t('Tablet'), t('Profiles'), t('Result'), t('Last seen')]}
            rows={ds.map((d) => ({ key: d.id, cells: [<Link href={`#/device/${d.id}`}>{d.name}</Link>, profileNames(db, d.activeProfileIds), status(d), d.online ? t('Online') : when(d.lastSeen)] }))} />
        ) : <Dim>{t('No tablets')}</Dim>}
      </Section>
    </Page>
  );
}
