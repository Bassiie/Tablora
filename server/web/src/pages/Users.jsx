import { useState } from 'react';
import { Box, Button, FormControl, FormGroup, FormLabel, Link, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { ByRulesWarning, groupLabel } from '../components/GroupRules.jsx';
import { Check, DataTable, Dim, Field, Form, IconAction, Note, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { msg, t } from '../i18n.js';
import { byLabel, byName, go, groupNames, sortBy, useDb, useRoute } from '../store.js';

const SHORT = { control: msg('Control'), remote: msg('Screen'), files: msg('Files'), apps: msg('Apps'), config: msg('Settings'), location: msg('Location'), usage: msg('Usage'), manage: msg('Tablet management') };

const MANAGE = msg('Managing tablets, profiles and groups only works with access to all tablets, and not for API tokens and service accounts. It does not include users, server settings, backups, scripts and the factory reset.');

export const rights = (list) => (list.length ? sortBy(list.map((p) => t(SHORT[p])), (x) => x).join(', ') : t('View only'));
/** `api`: for another system, which cannot manage tablets, profiles and groups. */
export const Permissions = ({ all, chosen, api: system }) => <FormGroup>{byLabel(Object.entries(all).filter(([k]) => !system || k !== 'manage').map(([k, l]) => [k, t(l)])).map(([k, l]) => <Check key={k} name="perm" value={k} label={l} defaultChecked={chosen.includes(k)} />)}</FormGroup>;

function RoleForm({ r }) {
  const db = useDb();
  const save = async (f) => {
    await api(r ? 'PATCH' : 'POST', r ? `roles/${r.id}` : 'roles', { name: f.get('name'), permissions: f.getAll('perm') });
    await reload();
    go('#/roles');
  };
  return (
    <Section>
      <Form onSend={save} ok={t('Saved')}>
        {(busy) => (
          <Page>
            <PageTitle>{r ? r.name : t('New role')}</PageTitle>
            <Field label={t('Name')} name="name" defaultValue={r?.name} required htmlInput={{ maxLength: 60 }} />
            <FormControl component="fieldset">
              <FormLabel component="legend">{t('Permissions')}</FormLabel>
              <Permissions all={db.permissions} chosen={r?.permissions || []} />
              <Dim small>{t(MANAGE)}</Dim>
            </FormControl>
            {r && <Dim small>{t('A change applies right away to all users with this role.')}</Dim>}
            <Row><Submit busy={busy}>{t('Save')}</Submit><Button href="#/roles">{t('Cancel')}</Button></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function UserForm({ u }) {
  const db = useDb();
  const v = u || { admin: false, permissions: ['control'], devices: 'all', groups: [] };
  const [admin, setAdmin] = useState(v.admin);
  const [all, setAll] = useState(v.devices === 'all');
  const [role, setRole] = useState(v.role || '');
  const save = async (f) => {
    await api(u ? 'PATCH' : 'POST', u ? `users/${u.id}` : 'users', {
      admin, ...(role ? { role } : { role: null, permissions: f.getAll('perm') }), devices: all ? 'all' : f.getAll('dev'), groups: all ? [] : f.getAll('group'),
      ...(f.get('password') && { password: f.get('password') }), ...(f.get('reset2fa') && { reset2fa: true }), ...(f.get('unlink') && { unlink: true }), ...(!u && { username: f.get('username') }),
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
            {u?.provider && !u.hasPassword && <Note>{t('Logs in as {account} at the provider and has no password. The role and tablets follow the rules under Settings at every login. With a password, what you choose here applies.', { account: u.provider })}</Note>}
            {u?.provider && <Check name="unlink" label={t('Remove the link with {account} at the provider', { account: u.provider })} />}
            {(u?.twofa || u?.passkeys.length > 0) && <Check name="reset2fa" label={t('Turn off two-factor authentication and remove the passkeys (phone lost)')} />}
            <Check label={t('Administrator: may do everything, including users, profiles and new tablets')} checked={admin} onChange={(e) => setAdmin(e.target.checked)} />
            <FormControl component="fieldset" sx={hide(admin)}>
              <FormLabel component="legend">{t('Permissions')}</FormLabel>
              {db.roles.length > 0 && <Field label={t('Role')} value={role} onChange={(e) => setRole(e.target.value)} options={[['', t('Own permissions')], ...byName(db.roles).map((r) => [r.id, `${r.name} (${rights(r.permissions)})`])]} sx={{ my: 1 }} />}
              <Box sx={hide(role)}><Permissions all={db.permissions} chosen={v.permissions} /></Box>
              <Dim small>{t(MANAGE)}</Dim>
            </FormControl>
            <FormControl component="fieldset" sx={hide(admin)}>
              <FormLabel component="legend">{t('Tablets')}</FormLabel>
              <Check label={t('All tablets, future ones included')} checked={all} onChange={(e) => setAll(e.target.checked)} />
              {db.groups.length > 0 && (
                <Box sx={hide(all)}>
                  <Dim small>{t('All tablets in these groups, future ones included')}</Dim>
                  <FormGroup>{byName(db.groups).map((g) => <Check key={g.id} name="group" value={g.id} label={groupLabel(g)} defaultChecked={v.groups?.includes(g.id)} />)}</FormGroup>
                  <ByRulesWarning groups={db.groups} />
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
  const role = (id) => db.roles.find((r) => r.id === id);
  if (sel && (u || sel === 'new')) return <UserForm key={sel} u={u} />;
  const may = (x) => (x.admin ? t('Everything') : x.role ? `${role(x.role)?.name}: ${rights(x.permissions)}` : rights(x.permissions));
  const tablets = (x) => (x.admin || x.devices === 'all' ? t('All') : [x.groups?.length && t('Groups: {names}', { names: groupNames(db, x.groups) }), ...db.devices.filter((d) => x.devices.includes(d.id)).map((d) => d.name)].filter(Boolean).join(', ') || t('None'));
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/users/new">{t('New user')}</Button>}>{t('Users')}</PageTitle>
      <Section>
        <DataTable head={[t('Name'), t('Permissions'), t('Tablets'), '']} rows={sortBy(db.users, (x) => x.username).map((x) => ({
          key: x.id,
          cells: [<Link href={`#/users/${x.id}`}>{x.username}</Link>, may(x), tablets(x),
            x.id !== db.me.id && <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this user?')} onRun={async () => { await api('DELETE', `users/${x.id}`); await reload(); }} />],
        }))} />
      </Section>
    </Page>
  );
}

export function Roles() {
  const db = useDb();
  const [, sel] = useRoute();
  const r = db.roles.find((x) => x.id === sel);
  if (sel && (r || sel === 'new')) return <RoleForm key={sel} r={r} />;
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/roles/new">{t('New role')}</Button>}>{t('Roles')}</PageTitle>
      <Typography color="textSecondary">{t('A role is a set of permissions that you can give to several users.')}</Typography>
      <Section>
        {db.roles.length > 0 ? <DataTable head={[t('Name'), t('Permissions'), t('Users'), '']} rows={byName(db.roles).map((x) => ({
          key: x.id,
          cells: [<Link href={`#/roles/${x.id}`}>{x.name}</Link>, rights(x.permissions), db.users.filter((u) => u.role === x.id).map((u) => u.username).join(', ') || t('None'),
            <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this role?')} onRun={async () => { await api('DELETE', `roles/${x.id}`); await reload(); }} />],
        }))} /> : <Dim>{t('No roles yet.')}</Dim>}
      </Section>
    </Page>
  );
}
