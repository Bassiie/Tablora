import { useState } from 'react';
import { Box, Button, FormControl, FormGroup, FormLabel, Link, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { ByRulesWarning, groupLabel } from '../components/GroupRules.jsx';
import { Check, Code, DataTable, Dim, Field, Form, IconAction, Note, Page, PageTitle, Pill, Row, Section, Submit } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { byName, go, groupNames, useDb, useRoute } from '../store.js';
import { names } from './Connect.jsx';
import { PERSONAL, Permissions, rights } from './Users.jsx';

const validity = () => [...[30, 90, 365].map((n) => [String(n), t('{count} days', { count: n })]), ['never', t('Until it is revoked')]];

function AccountForm({ a }) {
  const db = useDb();
  const v = a || { enabled: true, permissions: [], devices: [], groups: [] };
  const [all, setAll] = useState(v.devices === 'all');
  const [role, setRole] = useState(v.role || '');
  const save = async (f) => {
    const r = await api(a ? 'PATCH' : 'POST', a ? `accounts/${a.id}` : 'accounts', {
      name: f.get('account-name'), enabled: f.has('enabled'), ...(role ? { role } : { role: null, permissions: f.getAll('perm') }),
      devices: all ? 'all' : f.getAll('dev'), groups: all ? [] : f.getAll('group'), networks: names(f.get('networks')),
    });
    await reload();
    go(`#/accounts/${r.id}`); // a new one still needs a token
  };
  // Hidden parts stay in the form, so that their choices are kept.
  const hide = (yes) => (yes ? { display: 'none' } : undefined);
  return (
    <Section>
      <Form onSend={save} ok={t('Saved')}>
        {(busy) => (
          <Page>
            <PageTitle>{a ? a.name : t('New service account')}</PageTitle>
            <Field label={t('Name')} name="account-name" defaultValue={a?.name} required autoComplete="off" htmlInput={{ maxLength: 60 }} help={t('For example the system that uses it. The log shows this name.')} />
            <Check label={t('Switched on')} name="enabled" defaultChecked={v.enabled} help={t('When it is off, all its tokens are refused.')} />
            <Field label={t('Only from these addresses (optional)')} name="networks" defaultValue={a?.networks?.join(', ')} placeholder="192.168.1.20" autoComplete="off" help={t('Addresses or ranges, such as 192.168.1.0/24, separated by commas. Empty is from everywhere.')} />
            <FormControl component="fieldset">
              <FormLabel component="legend">{t('Permissions')}</FormLabel>
              {db.roles.length > 0 && <Field label={t('Role')} value={role} onChange={(e) => setRole(e.target.value)} options={[['', t('Own permissions')], ...byName(db.roles).map((r) => [r.id, `${r.name} (${rights(r.permissions)})`])]} sx={{ my: 1 }} />}
              <Box sx={hide(role)}><Permissions api all={db.permissions} chosen={v.permissions} /></Box>
              <Dim small>{t('Without permissions it can only view. For Home Assistant: Control for the screen, sound and messages, Change settings for the start page and kiosk mode, and Apps to update the MDM app.')}</Dim>
            </FormControl>
            <FormControl component="fieldset">
              <FormLabel component="legend">{t('Tablets')}</FormLabel>
              <Check label={t('All tablets, future ones included')} checked={all} onChange={(e) => setAll(e.target.checked)} />
              {db.groups.length > 0 && (
                <Box sx={hide(all)}>
                  <Dim small>{t('All tablets in these groups, future ones included')}</Dim>
                  <FormGroup>{byName(db.groups).map((g) => <Check key={g.id} name="group" value={g.id} label={groupLabel(g)} defaultChecked={v.groups.includes(g.id)} />)}</FormGroup>
                  <ByRulesWarning groups={db.groups} />
                  <Dim small>{t('These tablets as well')}</Dim>
                </Box>
              )}
              <FormGroup sx={hide(all)}>{byName(db.devices).map((d) => <Check key={d.id} name="dev" value={d.id} label={d.name} defaultChecked={v.devices !== 'all' && v.devices.includes(d.id)} />)}</FormGroup>
            </FormControl>
            <Row><Submit busy={busy}>{a ? t('Save') : t('Create')}</Submit><Button href="#/accounts">{t('Cancel')}</Button></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

function AccountTokens({ a }) {
  const [made, setMade] = useState(null); // only here, until the page is left
  const create = async (f) => {
    const days = f.get('days');
    setMade(await api('POST', `accounts/${a.id}/tokens`, { name: f.get('token-name'), days: days === 'never' ? null : Number(days) }));
    await reload();
  };
  return (
    <Section title={t('Tokens')}>
      <Page>
        <Dim small>{t('To replace a token without interruption, create a new one, fill it in at the other system, and then revoke the old one.')}</Dim>
        {made && (
          <Note severity="success" onClose={() => setMade(null)}>
            {t('This is the token of {name}. Copy it now, because it is not shown again. Whoever has it can use it.', { name: `${a.name}: ${made.name}` })}
            <Code sx={{ mt: 1 }}>{made.token}</Code>
          </Note>
        )}
        {a.tokens.length ? (
          <DataTable head={[t('Name'), t('Valid until'), t('Created by'), t('Last used'), '']} rows={byName(a.tokens).map((x) => ({
            key: x.id,
            cells: [x.name, x.expired ? t('Expired') : x.expiresAt ? when(x.expiresAt) : t('Until it is revoked'), `${x.createdBy}, ${when(x.createdAt)}`, when(x.usedAt),
              <IconAction icon={Delete} danger label={t('Revoke')} confirm={t('Revoke the token {name}? Whatever uses it stops working right away.', { name: x.name })} onRun={async () => { await api('DELETE', `tokens/${x.id}`); if (made?.id === x.id) setMade(null); await reload(); }} />],
          }))} />
        ) : <Dim>{t('No tokens yet. Without one this account cannot be used.')}</Dim>}
        <Form key={made?.id} onSend={create}>
          {(busy) => (
            <Page>
              <Field label={t('Name of the new token')} name="token-name" required autoComplete="off" htmlInput={{ maxLength: 60 }} />
              <Field label={t('Valid for')} name="days" defaultValue="365" options={validity()} />
              <Row><Submit busy={busy}>{t('Create token')}</Submit></Row>
            </Page>
          )}
        </Form>
      </Page>
    </Section>
  );
}

export function Accounts() {
  const db = useDb();
  const [, sel] = useRoute();
  const a = db.accounts.find((x) => x.id === sel);
  if (sel === 'new') return <AccountForm key="new" />;
  if (a) return <Page><AccountForm key={a.id} a={a} /><AccountTokens key={`${a.id} tokens`} a={a} /></Page>;
  const role = (x) => db.roles.find((r) => r.id === x.role);
  const may = (x) => (x.role ? `${role(x)?.name}: ${rights((role(x)?.permissions || []).filter((p) => !PERSONAL.includes(p)))}` : rights(x.permissions));
  const tablets = (x) => (x.devices === 'all' ? t('All') : [x.groups.length && t('Groups: {names}', { names: groupNames(db, x.groups) }), ...db.devices.filter((d) => x.devices.includes(d.id)).map((d) => d.name)].filter(Boolean).join(', ') || t('None'));
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/accounts/new">{t('New service account')}</Button>}>{t('Service accounts')}</PageTitle>
      <Typography color="textSecondary">{t('For other systems, such as Home Assistant. A service account has no password and cannot log in here; it only works with its tokens.')}</Typography>
      <Section>
        {db.accounts.length ? (
          <DataTable head={[t('Name'), t('Status'), t('Permissions'), t('Tablets'), t('Tokens'), t('Last used'), '']} rows={byName(db.accounts).map((x) => ({
            key: x.id,
            cells: [<Link href={`#/accounts/${x.id}`}>{x.name}</Link>, <Pill tone={x.enabled ? 'ok' : 'off'}>{x.enabled ? t('On') : t('Off')}</Pill>, may(x), tablets(x), x.tokens.filter((k) => !k.expired).length, when(Math.max(0, ...x.tokens.map((k) => k.usedAt || 0)) || null),
              <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete the service account {name} and its tokens? Whatever uses it stops working right away.', { name: x.name })} onRun={async () => { await api('DELETE', `accounts/${x.id}`); await reload(); }} />],
          }))} />
        ) : <Dim>{t('No service accounts yet.')}</Dim>}
      </Section>
    </Page>
  );
}
