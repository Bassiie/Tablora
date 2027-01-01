import { useState } from 'react';
import { Box, Button, FormControl, FormGroup, FormLabel, Link, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import LinkOff from '@mui/icons-material/LinkOff';
import Logout from '@mui/icons-material/Logout';
import { api, reload } from '../api.js';
import { ByRulesWarning, groupLabel } from '../components/GroupRules.jsx';
import { Check, Code, DataTable, Dim, Field, Form, IconAction, Note, Page, PageTitle, Row, RunButton, Section, Submit } from '../components/ui.jsx';
import { msg, onDate, t, when } from '../i18n.js';
import { byLabel, byName, go, groupNames, sortBy, useDb, useRoute } from '../store.js';

const SHORT = { control: msg('Control'), remote: msg('Screen'), files: msg('Files'), apps: msg('Apps'), config: msg('Settings'), location: msg('Location'), usage: msg('Usage'), manage: msg('Tablet management'), users: msg('User management') };
/** What another system never gets. */
export const PERSONAL = ['manage', 'users'];

const MANAGE = msg('Managing tablets, profiles and groups only works with access to all tablets, and not for API tokens and service accounts. It does not include users, server settings, backups, scripts and the factory reset.');
const USERS = msg('Managing users only reaches ordinary users with at most the same permissions and tablets, and nobody else who manages users. It is not for API tokens and service accounts.');

export const rights = (list) => (list.length ? sortBy(list.map((p) => t(SHORT[p])), (x) => x).join(', ') : t('View only'));
/** `api`: for another system, which cannot manage anything. */
export const Permissions = ({ all, chosen, api: system, name = 'perm' }) => <FormGroup>{byLabel(Object.entries(all).filter(([k]) => !system || !PERSONAL.includes(k)).map(([k, l]) => [k, t(l)])).map(([k, l]) => <Check key={k} name={name} value={k} label={l} defaultChecked={chosen.includes(k)} />)}</FormGroup>;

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
              <Dim small>{t(MANAGE)} {t(USERS)}</Dim>
            </FormControl>
            {r && <Dim small>{t('A change applies right away to all users with this role.')}</Dim>}
            <Row><Submit busy={busy}>{t('Save')}</Submit><Button href="#/roles">{t('Cancel')}</Button></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

/** What came of an invitation: the link, if it still has to be passed on. */
function Invited({ made, onClose }) {
  const { username, invitation: { link, mailed, until, error, reset } } = made;
  return (
    <Note severity={error ? 'warning' : 'success'} onClose={onClose}>
      {error && <div>{reset ? t('The link was not sent.') : t('The invitation was not sent.')} {error}</div>}
      {mailed && reset ? t('The link for {name} was sent to {email}. It works once, until {time}.', { name: username, email: mailed, time: when(until) }) : mailed ? t('The invitation for {name} was sent to {email}. The link in it works once, until {time}.', { name: username, email: mailed, time: when(until) })
        : t('Send this link to {name}. It works once, until {time}, and is not shown again. Whoever has it can use it.', { name: username, time: when(until) })}
      {link && <Code sx={{ mt: 1 }}>{link}</Code>}
    </Note>
  );
}

/** For a user who did not choose a password yet. */
function Invitation({ u, onMade }) {
  const db = useDb();
  const send = (how) => async () => { onMade(await api('POST', `users/${u.id}/invite`, { how })); await reload(); go('#/users'); };
  return (
    <Section title={t('Invitation')}>
      <Typography>{!u.invited ? t('There is no open invitation.') : u.invited > Date.now() ? t('This user has not chosen a password yet. The link works until {time}.', { time: when(u.invited) }) : t('This user has not chosen a password yet, and the link has expired.')}</Typography>
      <Row>
        {db.inviting.mail && u.email && <RunButton onRun={send('mail')}>{t('Send a new invitation by e-mail')}</RunButton>}
        <RunButton onRun={send('link')}>{t('Create a new link')}</RunButton>
        {u.invited && <RunButton danger startIcon={<LinkOff />} ok={t('Withdrawn')} onRun={async () => { await api('DELETE', `users/${u.id}/invite`); await reload(); }}>{t('Withdraw')}</RunButton>}
      </Row>
    </Section>
  );
}

/** For a user who can log in already. */
function Login({ u, onMade }) {
  const db = useDb();
  const send = (how) => async () => { onMade(await api('POST', `users/${u.id}/reset`, { how })); await reload(); go('#/users'); };
  const remove = (what) => async () => { await api('DELETE', `users/${u.id}/${what}`); await reload(); };
  const open = !u.blocked && !(u.until <= Date.now());
  return (
    <Section title={t('Log in')}>
      <Typography>{u.loginAt ? t('Last logged in: {time}.', { time: when(u.loginAt) }) : t('Has not logged in since this is kept.')} {u.sessions > 0 && t('Logged in now in {count} browser(s).', { count: u.sessions })}</Typography>
      {u.hasPassword && open && <Dim small>{t('With a link the user chooses a new password, and nobody else gets to know it. It works once, for a day. The old password works until then, and two-factor authentication stays on.')}</Dim>}
      {u.resetUntil && <Typography>{t('There is an open link for a new password, until {time}.', { time: when(u.resetUntil) })}</Typography>}
      <Row>
        {u.hasPassword && open && db.inviting.mail && u.email && <RunButton onRun={send('mail')}>{t('Send a link for a new password by e-mail')}</RunButton>}
        {u.hasPassword && open && <RunButton onRun={send('link')}>{t('Create a link for a new password')}</RunButton>}
        {u.resetUntil && <RunButton danger startIcon={<LinkOff />} ok={t('Withdrawn')} onRun={remove('reset')}>{t('Withdraw')}</RunButton>}
        {u.sessions > 0 && <RunButton danger startIcon={<Logout />} ok={t('Logged out everywhere')} onRun={remove('sessions')}>{t('Log out everywhere')}</RunButton>}
      </Row>
    </Section>
  );
}

/** For a date field, in the time zone of the browser. */
export const toField = (at) => (at ? new Date(at - new Date(at).getTimezoneOffset() * 60_000).toISOString().slice(0, 10) : '');
export const endOfDay = (text) => (text ? new Date(`${text}T23:59:59.999`).getTime() : null);

const kindOf = (a) => (!a ? '' : a.none ? 'none' : a.role ? `role:${a.role}` : a.admin ? 'admin' : 'some');
const ALL = 'all';

/** The access to the other organizations. `user` can be empty, for a new one. */
function Elsewhere({ user }) {
  const db = useDb();
  const [every, setEvery] = useState(!!user?.everywhere);
  return (
    <FormControl component="fieldset">
      <FormLabel component="legend">{t('Other organizations')}</FormLabel>
      <Dim small>{t('With the same account. The log of the organization shows that you gave access.')}</Dim>
      <Access o={{ id: ALL, name: t('All organizations, future ones included') }} access={user?.everywhere} onKind={(k) => setEvery(k !== '')} />
      {byName(db.others).map((o) => <Access key={o.id} o={o} access={user?.organizations?.[o.id]} every={every} />)}
    </FormControl>
  );
}

/** What a user may do in another organization: always with all its tablets, because this server does not show what is in it. */
function Access({ o, access, every, onKind }) {
  const db = useDb();
  const [chosen, setKind] = useState(kindOf(access));
  const kind = chosen === 'none' && !every ? '' : chosen; // an exception needs something to be an exception to
  return (
    <Box sx={{ mt: 1 }}>
      <Field label={o.name} name={`access-${o.id}`} value={kind} onChange={(e) => { setKind(e.target.value); onKind?.(e.target.value); }} options={[['', every ? t('As for all organizations') : t('No access')], ...(every ? [['none', t('No access')]] : []), ['admin', t('Administrator')], ...byName(db.roles).map((r) => [`role:${r.id}`, `${t('Role')} ${r.name} (${rights(r.permissions)})`]), ['some', t('Own permissions, for all tablets')]]} />
      {kind === 'some' && <Permissions all={db.permissions} chosen={access?.permissions || ['manage', 'control']} name={`perm-${o.id}`} />}
    </Box>
  );
}
const accessOf = (f, id) => {
  const kind = f.get(`access-${id}`);
  if (!kind) return null;
  if (kind === 'none') return { none: true };
  if (kind.startsWith('role:')) return { role: kind.slice(5) };
  return { admin: kind === 'admin', permissions: kind === 'some' ? f.getAll(`perm-${id}`) : [] };
};
const placesIn = (db, f) => ({ everywhere: accessOf(f, ALL), organizations: Object.fromEntries(db.others.map(({ id }) => [id, accessOf(f, id)])) });

function UserForm({ u, onMade }) {
  const db = useDb();
  const ways = [...(db.inviting.mail ? [['mail', t('The user chooses one, through an invitation by e-mail')]] : []), ['link', t('The user chooses one, through a link that you pass on')], ['password', t('I choose one now')]];
  const self = u?.id === db.me.id;
  // Somebody who manages users without being an administrator gives at most what they have.
  const { me } = db, chief = me.admin, everything = chief || me.devices === 'all';
  const permissions = chief ? db.permissions : Object.fromEntries(Object.entries(db.permissions).filter(([p]) => p !== 'users' && me.permissions.includes(p)));
  const groups = everything ? db.groups : db.groups.filter((g) => me.groups?.includes(g.id));
  const [how, setHow] = useState(u ? 'password' : ways[0][0]);
  const v = u || { admin: false, permissions: ['control'], devices: everything ? 'all' : [], groups: [] };
  const [admin, setAdmin] = useState(v.admin);
  const [server, setServer] = useState(!!v.server);
  const [all, setAll] = useState(v.devices === 'all');
  const [role, setRole] = useState(v.role || '');
  const save = async (f) => {
    const made = await api(u ? 'PATCH' : 'POST', u ? `users/${u.id}` : 'users', {
      email: f.get('email'), ...(how !== 'password' && { invite: how }),
      admin, ...(!self && { ...(u && { blocked: f.has('blocked') }), ...(f.get('until') !== toField(u?.until) && { until: endOfDay(f.get('until')) }) }),
      // Without tablets here there is nothing to choose; what a user had before stays.
      ...(!db.manageOnly ? { ...(role ? { role } : { role: null, permissions: f.getAll('perm') }), devices: all ? 'all' : f.getAll('dev'), groups: all ? [] : f.getAll('group') } : !u && { permissions: [], devices: [] }),
      ...(db.me.server && { server: admin && server, ...((db.others.length > 0 || db.manageOnly) && placesIn(db, f)) }),
      ...(f.get('password') && { password: f.get('password') }), ...(f.get('reset2fa') && { reset2fa: true }), ...(f.get('unlink') && { unlink: true }), ...(!u && { username: f.get('username') }),
    });
    if (made.invitation) onMade(made);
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
            <Field label={db.inviting.required || how === 'mail' ? t('E-mail address') : t('E-mail address (optional)')} name="email" type="email" defaultValue={u?.email} required={db.inviting.required || how === 'mail'} autoComplete="off" htmlInput={{ maxLength: 254 }} />
            {!u && <Field label={t('Password')} value={how} onChange={(e) => setHow(e.target.value)} options={ways} />}
            {how === 'password' && <Field label={u ? t('New password (empty keeps the current one)') : t('Password, at least 8 characters')} name="password" type="password" autoComplete="new-password" required={!u} htmlInput={{ minLength: 8 }} />}
            {u?.provider && !u.hasPassword && <Note>{t('Logs in as {account} at the provider and has no password. The role and tablets follow the rules under Settings at every login. With a password, what you choose here applies.', { account: u.provider })}</Note>}
            {u?.provider && <Check name="unlink" label={t('Remove the link with {account} at the provider', { account: u.provider })} />}
            {(u?.twofa || u?.passkeys.length > 0) && <Check name="reset2fa" label={t('Turn off two-factor authentication and remove the passkeys (phone lost)')} />}
            {!self && <Field label={t('Last day of access (optional)')} name="until" type="date" defaultValue={toField(u?.until)} help={t('After this day the user cannot log in any more. Nothing is deleted.')} />}
            {u && !self && <Check name="blocked" label={t('Blocked: cannot log in, and is logged out everywhere')} defaultChecked={!!u.blocked} />}
            {chief && <Check label={db.manageOnly ? t('Administrator: may manage users here') : t('Administrator: may do everything, including users, profiles and new tablets')} checked={admin} onChange={(e) => setAdmin(e.target.checked)} />}
            {db.me.server && admin && <Check label={t('Manages the server: settings, backups, other organizations and who has access to them')} checked={server} onChange={(e) => setServer(e.target.checked)} />}
            <FormControl component="fieldset" sx={hide(admin || db.manageOnly)}>
              <FormLabel component="legend">{t('Permissions')}</FormLabel>
              {db.roles.length > 0 && <Field label={t('Role')} value={role} onChange={(e) => setRole(e.target.value)} options={[['', t('Own permissions')], ...byName(db.roles).map((r) => [r.id, `${r.name} (${rights(r.permissions)})`])]} sx={{ my: 1 }} />}
              <Box sx={hide(role)}><Permissions all={permissions} chosen={v.permissions} /></Box>
              <Dim small>{chief ? `${t(MANAGE)} ${t(USERS)}` : t('You can give at most your own permissions and tablets.')}</Dim>
            </FormControl>
            <FormControl component="fieldset" sx={hide(admin || db.manageOnly)}>
              <FormLabel component="legend">{t('Tablets')}</FormLabel>
              {everything && <Check label={t('All tablets, future ones included')} checked={all} onChange={(e) => setAll(e.target.checked)} />}
              {groups.length > 0 && (
                <Box sx={hide(all)}>
                  <Dim small>{t('All tablets in these groups, future ones included')}</Dim>
                  <FormGroup>{byName(groups).map((g) => <Check key={g.id} name="group" value={g.id} label={groupLabel(g)} defaultChecked={v.groups?.includes(g.id)} />)}</FormGroup>
                  <ByRulesWarning groups={groups} />
                  <Dim small>{t('These tablets as well')}</Dim>
                </Box>
              )}
              {!everything && !groups.length && !db.devices.length && <Dim>{t('No tablets')}</Dim>}
              <FormGroup sx={hide(all)}>{db.devices.map((d) => <Check key={d.id} name="dev" value={d.id} label={d.name} defaultChecked={v.devices !== 'all' && v.devices.includes(d.id)} />)}</FormGroup>
            </FormControl>
            {db.me.server && (db.others.length > 0 || db.manageOnly) && <Elsewhere user={u} />}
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
  const [made, setMade] = useState(null); // only here, until the page is left
  const u = db.users.find((x) => x.id === sel);
  const role = (id) => db.roles.find((r) => r.id === id);
  // Somebody who manages the server, or works in other organizations, is only for who manages the server.
  const guarded = (x) => !db.organization && !db.me.server && (x.server || x.organizations || x.everywhere);
  const also = (x) => {
    const list = (test) => byName(db.others.filter((o) => test(x.organizations?.[o.id]))).map((o) => o.name).join(', ');
    if (!x.everywhere) return t('Also in: {names}', { names: list((a) => a && !a.none) });
    const not = list((a) => a?.none);
    return not ? t('Also in all organizations, except: {names}', { names: not }) : t('Also in all organizations');
  };
  if (sel && (sel === 'new' || (u && !guarded(u)))) return <Page><UserForm key={sel} u={u} onMade={setMade} />{u && u.invited !== undefined && <Invitation u={u} onMade={setMade} />}{u && u.invited === undefined && u.id !== db.me.id && <Login u={u} onMade={setMade} />}</Page>;
  const state = (x) => (x.blocked ? t('Blocked') : !x.until ? '' : x.until <= Date.now() ? t('Access ended on {date}', { date: onDate(x.until) }) : t('Access until {date}', { date: onDate(x.until) }));
  const may = (x) => (x.server ? t('Everything, and the server') : x.admin ? t('Everything') : db.manageOnly ? '-' : x.role ? `${role(x.role)?.name || t('Role')}: ${rights(x.permissions)}` : rights(x.permissions));
  const tablets = (x) => (x.admin || x.devices === 'all' ? t('All') : [x.groups?.length && t('Groups: {names}', { names: groupNames(db, x.groups) }), ...db.devices.filter((d) => x.devices.includes(d.id)).map((d) => d.name)].filter(Boolean).join(', ') || t('None'));
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/users/new">{t('New user')}</Button>}>{t('Users')}</PageTitle>
      {!db.me.admin && <Typography color="textSecondary">{t('You only see users with at most your own permissions and tablets. An administrator manages the others.')}</Typography>}
      {made && <Invited made={made} onClose={() => setMade(null)} />}
      <Section>
        <DataTable head={[t('Name'), t('Permissions'), ...(db.manageOnly ? [] : [t('Tablets')]), t('Last logged in'), '']} rows={sortBy(db.users, (x) => x.username).map((x) => ({
          key: x.id,
          cells: [<>{guarded(x) ? x.username : <Link href={`#/users/${x.id}`}>{x.username}</Link>}{x.email && <Dim small>{x.email}</Dim>}{state(x) && <Typography variant="body2" color={x.blocked || x.until <= Date.now() ? 'error' : 'textSecondary'}>{state(x)}</Typography>}{x.idleDays > 0 && <Dim small>{t('Not used for {count} days', { count: x.idleDays })}</Dim>}{x.hasPassword && !x.twofa && !x.passkeys.length && <Dim small>{t('No two-factor authentication')}</Dim>}{x.invited !== undefined && <Dim small>{x.invited > Date.now() ? t('Invited') : t('Cannot log in yet: no open invitation')}</Dim>}{(x.organizations || x.everywhere) && db.others && <Dim small>{also(x)}</Dim>}</>, may(x), ...(db.manageOnly ? [] : [tablets(x)]), x.loginAt ? when(x.loginAt) : '-',
            x.id !== db.me.id && !guarded(x) && <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this user?')} onRun={async () => { await api('DELETE', `users/${x.id}`); await reload(); }} />],
        }))} />
      </Section>
      {db.central?.length > 0 && (
        <Section title={t('Users of the server')}>
          <Dim>{t('The administrators of the server gave these users access to this organization. Only they can change that.')}</Dim>
          <DataTable head={[t('Name'), t('Permissions')]} rows={sortBy(db.central, (x) => x.username).map((x) => ({ key: x.id, cells: [<>{x.username}{x.closed && <Typography variant="body2" color="error">{t('Blocked')}</Typography>}</>, may(x)] }))} />
        </Section>
      )}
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
      <Typography color="textSecondary">{t('A role is a set of permissions that you can give to several users.')}{db.others && ` ${t('You can also give it in other organizations, always for all tablets there.')}`}</Typography>
      <Section>
        {db.roles.length > 0 ? <DataTable head={[t('Name'), t('Permissions'), t('Users'), '']} rows={byName(db.roles).map((x) => ({
          key: x.id,
          cells: [<Link href={`#/roles/${x.id}`}>{x.name}</Link>, rights(x.permissions), db.users.filter((u) => u.role === x.id || [u.everywhere, ...Object.values(u.organizations || {})].some((a) => a?.role === x.id)).map((u) => u.username).join(', ') || t('None'),
            <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this role?')} onRun={async () => { await api('DELETE', `roles/${x.id}`); await reload(); }} />],
        }))} /> : <Dim>{t('No roles yet.')}</Dim>}
      </Section>
    </Page>
  );
}
