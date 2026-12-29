import { Button, FormControl, FormGroup, FormLabel, Link, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { Check, DataTable, Dim, Field, Form, IconAction, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { t } from '../i18n.js';
import { byName, go, useDb, useRoute } from '../store.js';

function GroupForm({ g }) {
  const db = useDb();
  const save = async (f) => {
    await api(g ? 'PATCH' : 'POST', g ? `groups/${g.id}` : 'groups', { name: f.get('group-name'), devices: f.getAll('dev') });
    await reload();
    go('#/groups');
  };
  return (
    <Section>
      <Form onSend={save} ok={t('Saved')}>
        {(busy) => (
          <Page>
            <PageTitle>{g ? t('Edit group') : t('New group')}</PageTitle>
            <Field label={t('Name')} name="group-name" required defaultValue={g?.name} htmlInput={{ maxLength: 60 }} />
            <FormControl component="fieldset">
              <FormLabel component="legend">{t('Tablets')}</FormLabel>
              <FormGroup>{byName(db.devices).map((d) => <Check key={d.id} name="dev" value={d.id} label={d.name} defaultChecked={!!g && d.groups.includes(g.id)} />)}</FormGroup>
            </FormControl>
            <Row><Submit busy={busy}>{t('Save')}</Submit><Button href="#/groups">{t('Cancel')}</Button></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

export function Groups() {
  const db = useDb();
  const [, sel] = useRoute();
  const g = db.groups.find((x) => x.id === sel);
  if (sel && (g || sel === 'new')) return <GroupForm key={sel} g={g} />;
  /** Whoever sees all tablets anyway loses nothing. */
  const users = (x) => db.users.filter((u) => !u.admin && u.devices !== 'all' && u.groups?.includes(x.id)).map((u) => u.username).join(', ');
  const question = (x) => (users(x)
    ? t('Delete the group {name}? The tablets stay, but these users lose the access that they have through it: {users}.', { name: x.name, users: users(x) })
    : t('Delete the group {name}? The tablets stay.', { name: x.name }));
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/groups/new">{t('New group')}</Button>}>{t('Groups')}</PageTitle>
      <Typography color="textSecondary">{t('Users with access to a group get access to all tablets in it.')} {t('A profile can be assigned to a group, on the page of the profile.')}</Typography>
      <Section>
        {db.groups.length ? (
          <DataTable head={[t('Name'), t('Tablets'), t('Profiles'), t('Users'), '']} rows={byName(db.groups).map((x) => ({
            key: x.id,
            cells: [<Link href={`#/groups/${x.id}`}>{x.name}</Link>, byName(db.devices.filter((d) => d.groups.includes(x.id))).map((d) => d.name).join(', '), db.profiles.filter((p) => p.groups.includes(x.id)).map((p) => p.name).join(', '), users(x),
              <IconAction icon={Delete} danger label={t('Delete')} confirm={question(x)} onRun={async () => { await api('DELETE', `groups/${x.id}`); await reload(); }} />],
          }))} />
        ) : <Dim>{t('No groups yet.')}</Dim>}
      </Section>
    </Page>
  );
}
