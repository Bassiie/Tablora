import { useRef, useState } from 'react';
import { Box, Button, Link } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api } from '../api.js';
import { Check, Code, Dim, Field, Fields, Form, IconAction, Note, Page, Row, RunButton, Section, Submit } from '../components/ui.jsx';
import { PickMany } from '../components/PickMany.jsx';
import { t } from '../i18n.js';
import { byName, newId, useDb } from '../store.js';

function Rule({ r, change, remove }) {
  const { roles, groups, others } = useDb();
  const set = (patch) => change({ ...r, ...patch });
  return (
    <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 2, display: 'grid', gap: 1 }}>
      <Fields>
        <Field label={t('Value of the claim')} value={r.value} onChange={(e) => set({ value: e.target.value })} required htmlInput={{ maxLength: 200 }} />
        <Field label={t('Role')} value={roles.some((x) => x.id === r.role) ? r.role : ''} onChange={(e) => set({ role: e.target.value })} required options={byName(roles).map((x) => [x.id, x.name])} />
      </Fields>
      <Row between>
        <Check label={t('All tablets, future ones included')} checked={r.all} onChange={(e) => set({ all: e.target.checked })} />
        <IconAction icon={Delete} danger label={t('Delete')} onClick={remove} />
      </Row>
      {!r.all && <PickMany label={t('Groups')} options={groups} value={r.groups} onChange={(next) => set({ groups: next })} help={groups.length ? undefined : t('No groups yet.')} />}
      {others?.length > 0 && (
        <>
          <Check label={t('In all other organizations, future ones included')} checked={r.organizations === 'all'} onChange={(e) => set({ organizations: e.target.checked ? 'all' : undefined })} />
          {r.organizations !== 'all' && <PickMany label={t('Other organizations')} options={others} value={r.organizations || []} onChange={(next) => set({ organizations: next.length ? next : undefined })} help={t('The role then counts there as well, for all tablets.')} />}
        </>
      )}
    </Box>
  );
}

/** Logging in with OpenID Connect. */
export function ProviderPanel({ s, save }) {
  const { roles, groups } = useDb();
  const o = s.oidc;
  const form = useRef(null);
  const [rules, setRules] = useState(() => o.rules.map((r) => ({ ...r, groups: r.groups.filter((g) => groups.some((x) => x.id === g)), id: newId() })));
  const connection = (f) => ({
    name: f.get('name').trim(), issuer: f.get('issuer').trim(), clientId: f.get('clientId').trim(), scopes: f.get('scopes').trim().replace(/\s+/g, ' '),
    ...(f.has('clear') ? { clientSecret: '' } : f.get('clientSecret') && { clientSecret: f.get('clientSecret').trim() }),
  });
  const send = (f) => save({ oidc: { enabled: f.has('enabled'), ...connection(f), only: f.has('only'), create: f.has('create'), claim: f.get('claim').trim(), rules: rules.map(({ id, ...r }) => r) } });
  return (
    <Form ref={form} ok={t('Saved')} onSend={send}>
      {(busy) => (
        <Page>
          <Section title={t('Log in through a provider')}>
            <Dim small>{t('With OpenID Connect users log in with an account that they already have, for example at Entra ID, Keycloak, Authentik, Authelia or Google. Administrators can always log in with their password as well.')}</Dim>
            {s.oidcRedirect ? <div><Dim small>{t('Enter this address at the provider as redirect URI:')}</Dim><Code>{s.oidcRedirect}</Code></div>
              : <Note severity="warning">{t('First fill in the https address of this server:')} <Link href="#/settings/server">{t('Address and certificate')}</Link></Note>}
            <Check label={t('Log in through a provider')} name="enabled" defaultChecked={o.enabled} />
            <Fields>
              <Field label={t('Name on the button')} name="name" defaultValue={o.name} required htmlInput={{ maxLength: 40 }} />
              <Field label={t('Address of the provider (issuer)')} name="issuer" type="url" defaultValue={o.issuer} placeholder="https://login.example.com/realms/home" autoComplete="off" />
              <Field label={t('Client ID')} name="clientId" defaultValue={o.clientId} autoComplete="off" htmlInput={{ maxLength: 300 }} />
              <Field label={t('Client secret')} name="clientSecret" type="password" autoComplete="new-password" placeholder={o.clientSecretSet ? t('Set; leave empty to keep it') : ''} htmlInput={{ maxLength: 500 }} />
              <Field label={t('Scopes')} name="scopes" defaultValue={o.scopes} required help={t('Separated by spaces. Some providers only send groups with an extra one, such as groups.')} htmlInput={{ maxLength: 300 }} />
            </Fields>
            <div>
              <Check label={t('Linked users only through the provider')} name="only" defaultChecked={o.only} help={t('Their password and passkeys then no longer work for logging in. This does not count for administrators.')} />
              {o.clientSecretSet && <Check label={t('Remove the client secret')} name="clear" />}
            </div>
          </Section>
          <Section title={t('New users')}>
            <Dim small>{t('Users link their own account under their user name. An account is never linked by itself, not even with the same name or e-mail address.')}</Dim>
            <Check label={t('Create users automatically')} name="create" defaultChecked={o.create} help={t('Somebody without a user here gets one at the first login, if one of the rules fits. Never as administrator.')} />
            <Fields><Field label={t('Claim that decides')} name="claim" defaultValue={o.claim} required help={t('For example groups or roles. Write a value inside another one with a dot: realm_access.roles.')} htmlInput={{ maxLength: 200 }} /></Fields>
            <Dim small>{t('The first rule that fits counts, again at every login of a user without a password. Without a rule that fits there is no access.')}</Dim>
            {rules.map((r) => <Rule key={r.id} r={r} change={(next) => setRules(rules.map((x) => (x.id === r.id ? next : x)))} remove={() => setRules(rules.filter((x) => x.id !== r.id))} />)}
            {roles.length ? <div><Button onClick={() => setRules([...rules, { id: newId(), value: '', role: '', all: true, groups: [] }])}>{t('Add a rule')}</Button></div>
              : <Dim small>{t('A rule needs a role. First make one under Users > Roles.')}</Dim>}
          </Section>
          <Row>
            <Submit busy={busy}>{t('Save')}</Submit>
            <RunButton ok={t('The provider answers as it should. Whether the client ID and secret are right shows when you link your account.')} onRun={() => api('POST', 'settings/testoidc', connection(new FormData(form.current)))}>{t('Test the provider')}</RunButton>
          </Row>
        </Page>
      )}
    </Form>
  );
}
