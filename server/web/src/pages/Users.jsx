import { useState } from 'react';
import { Box, Button, FormControl, FormGroup, FormLabel, Link } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { Check, DataTable, Dim, Field, Form, IconAction, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { msg, t } from '../i18n.js';
import { byName, go, groupNames, useDb, useRoute } from '../store.js';

const SHORT = { control: msg('Control'), remote: msg('Screen'), files: msg('Files'), apps: msg('Apps'), config: msg('Settings') };

function UserForm({ u }) {
  const db = useDb();
  const v = u || { admin: false, permissions: ['control'], devices: 'all', groups: [] };
  const [admin, setAdmin] = useState(v.admin);
  const [all, setAll] = useState(v.devices === 'all');
  const save = async (f) => {
    await api(u ? 'PATCH' : 'POST', u ? `users/${u.id}` : 'users', {
      admin, permissions: f.getAll('perm'), devices: all ? 'all' : f.getAll('dev'), groups: all ? [] : f.getAll('group'),
      ...(f.get('password') && { password: f.get('password') }), ...(f.get('reset2fa') && { reset2fa: true }), ...(!u && { username: f.get('username') }),
    });
    await reload();
    go('#/users');
  };
  // Hidden parts stay in the form, so that their choices are kept.
  const hide = (yes) => (yes ? { display: 'none' } : undefined);
  return (
    <Section>
      <Form onSend={save} ok={t('Saved')}>
        {(busy) => (
          <Page>
            <PageTitle>{u ? u.username : t('New user')}</PageTitle>
            {!u && <Field label={t('User name')} name="username" required autoComplete="off" htmlInput={{ autoCapitalize: 'none' }} />}
            <Field label={u ? t('New password (empty keeps the current one)') : t('Password, at least 8 characters')} name="password" type="password" autoComplete="new-password" required={!u} htmlInput={{ minLength: 8 }} />
            {u?.twofa && <Check name="reset2fa" label={t('Turn off two-factor authentication (phone lost)')} />}
            <Check label={t('Administrator: may do everything, including users, profiles and new tablets')} checked={admin} onChange={(e) => setAdmin(e.target.checked)} />
            <FormControl component="fieldset" sx={hide(admin)}>
              <FormLabel component="legend">{t('Permissions')}</FormLabel>
              <FormGroup>{Object.entries(db.permissions).map(([k, l]) => <Check key={k} name="perm" value={k} label={t(l)} defaultChecked={v.permissions.includes(k)} />)}</FormGroup>
            </FormControl>
            <FormControl component="fieldset" sx={hide(admin)}>
              <FormLabel component="legend">{t('Tablets')}</FormLabel>
              <Check label={t('All tablets, future ones included')} checked={all} onChange={(e) => setAll(e.target.checked)} />
              {db.groups.length > 0 && (
                <Box sx={hide(all)}>
                  <Dim small>{t('All tablets in these groups, future ones included')}</Dim>
                  <FormGroup>{byName(db.groups).map((g) => <Check key={g.id} name="group" value={g.id} label={g.name} defaultChecked={v.groups?.includes(g.id)} />)}</FormGroup>
                  <Dim small>{t('These tablets as well')}</Dim>
                </Box>
              )}
              <FormGroup sx={hide(all)}>{db.devices.map((d) => <Check key={d.id} name="dev" value={d.id} label={d.name} defaultChecked={v.devices !== 'all' && v.devices.includes(d.id)} />)}</FormGroup>
            </FormControl>
            <Row><Submit busy={busy}>{t('Save')}</Submit><Button href="#/users">{t('Cancel')}</Button></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

export function Users() {
  const db = useDb();
  const [, sel] = useRoute();
  const u = db.users.find((x) => x.id === sel);
  if (sel && (u || sel === 'new')) return <UserForm key={sel} u={u} />;
  const rights = (x) => (x.admin ? t('Everything') : x.permissions.length ? x.permissions.map((p) => t(SHORT[p])).join(', ') : t('View only'));
  const tablets = (x) => (x.admin || x.devices === 'all' ? t('All') : [x.groups?.length && t('Groups: {names}', { names: groupNames(db, x.groups) }), ...db.devices.filter((d) => x.devices.includes(d.id)).map((d) => d.name)].filter(Boolean).join(', ') || t('None'));
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/users/new">{t('New user')}</Button>}>{t('Users')}</PageTitle>
      <Section>
        <DataTable head={[t('Name'), t('Permissions'), t('Tablets'), '']} rows={db.users.map((x) => ({
          key: x.id,
          cells: [<Link href={`#/users/${x.id}`}>{x.username}</Link>, rights(x), tablets(x),
            x.id !== db.me.id && <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this user?')} onRun={async () => { await api('DELETE', `users/${x.id}`); await reload(); }} />],
        }))} />
      </Section>
    </Page>
  );
}
