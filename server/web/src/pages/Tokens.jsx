import { useState } from 'react';
import { Button, FormControl, FormGroup, FormLabel, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { ByRulesWarning, groupLabel } from '../components/GroupRules.jsx';
import { Check, Code, DataTable, Dim, Field, Form, IconAction, Note, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { byName, go, groupNames, useDb, useRoute } from '../store.js';
import { names } from './Connect.jsx';
import { PERSONAL, Permissions, rights } from './Users.jsx';

function TokenForm({ onCreated }) {
  const db = useDb();
  const [all, setAll] = useState(false);
  const [role, setRole] = useState('');
  const [days, setDays] = useState('90');
  const save = async (f) => {
    const r = await api('POST', 'tokens', {
      name: f.get('token-name'), days: days === 'never' ? null : Number(days), ...(role ? { role } : { permissions: f.getAll('perm') }),
      devices: all ? 'all' : f.getAll('dev'), groups: all ? [] : f.getAll('group'), networks: names(f.get('networks')),
    });
    onCreated(r);
    go('#/tokens');
    await reload();
  };
  return (
    <Section>
      <Form onSend={save}>
        {(busy) => (
          <Page>
            <PageTitle>{t('New API token')}</PageTitle>
            <Field label={t('Name')} name="token-name" required autoComplete="off" htmlInput={{ maxLength: 60 }} help={t('For example the system that uses it. The log shows this name.')} />
            <Field label={t('Valid for')} value={days} onChange={(e) => setDays(e.target.value)} options={[...[30, 90, 365].map((n) => [String(n), t('{count} days', { count: n })]), ['never', t('Until it is revoked')]]} />
            <Field label={t('Only from these addresses (optional)')} name="networks" placeholder="192.168.1.20" autoComplete="off" help={t('Addresses or ranges, such as 192.168.1.0/24, separated by commas. Empty is from everywhere.')} />
            <FormControl component="fieldset">
              <FormLabel component="legend">{t('Permissions')}</FormLabel>
              {db.roles.length > 0 && <Field label={t('Role')} value={role} onChange={(e) => setRole(e.target.value)} options={[['', t('Own permissions')], ...byName(db.roles).map((r) => [r.id, `${r.name} (${rights(r.permissions)})`])]} sx={{ my: 1 }} />}
              {!role && <Permissions api all={db.permissions} chosen={[]} />}
              <Dim small>{t('Without permissions a token can only view. What is for administrators is never possible with a token.')}</Dim>
            </FormControl>
            <FormControl component="fieldset">
              <FormLabel component="legend">{t('Tablets')}</FormLabel>
              <Check label={t('All tablets, future ones included')} checked={all} onChange={(e) => setAll(e.target.checked)} />
              {!all && (
                <>
                  {db.groups.length > 0 && (
                    <>
                      <Dim small>{t('All tablets in these groups, future ones included')}</Dim>
                      <FormGroup>{byName(db.groups).map((g) => <Check key={g.id} name="group" value={g.id} label={groupLabel(g)} />)}</FormGroup>
                      <ByRulesWarning groups={db.groups} />
                      <Dim small>{t('These tablets as well')}</Dim>
                    </>
                  )}
                  <FormGroup>{byName(db.devices).map((d) => <Check key={d.id} name="dev" value={d.id} label={d.name} />)}</FormGroup>
                </>
              )}
            </FormControl>
            <Row><Submit busy={busy}>{t('Create')}</Submit><Button href="#/tokens">{t('Cancel')}</Button></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

export function Tokens() {
  const db = useDb();
  const [, sel] = useRoute();
  const [made, setMade] = useState(null); // only here, until the page is left
  if (sel === 'new') return <TokenForm onCreated={setMade} />;
  const may = (x) => (x.role ? `${db.roles.find((r) => r.id === x.role)?.name}: ${rights(db.roles.find((r) => r.id === x.role)?.permissions.filter((p) => !PERSONAL.includes(p)) || [])}` : rights(x.permissions));
  const tablets = (x) => (x.devices === 'all' ? t('All') : [x.groups.length && t('Groups: {names}', { names: groupNames(db, x.groups) }), ...db.devices.filter((d) => x.devices.includes(d.id)).map((d) => d.name)].filter(Boolean).join(', ') || t('None'));
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/tokens/new">{t('New API token')}</Button>}>{t('API tokens')}</PageTitle>
      <Typography color="textSecondary">{t('With a token another system can use Tablora, without a user and password. The guide has examples.')}</Typography>
      {made && (
        <Note severity="success" onClose={() => setMade(null)}>
          {t('This is the token of {name}. Copy it now, because it is not shown again. Whoever has it can use it.', { name: made.name })}
          <Code sx={{ mt: 1 }}>{made.token}</Code>
        </Note>
      )}
      <Section>
        {db.tokens.length ? (
          <DataTable head={[t('Name'), t('Permissions'), t('Tablets'), t('Valid until'), t('Created by'), t('Last used'), '']} rows={byName(db.tokens).map((x) => ({
            key: x.id,
            cells: [<>{x.name}{x.networks?.length > 0 && <Dim small>{t('Only from {addresses}', { addresses: x.networks.join(', ') })}</Dim>}</>, may(x), tablets(x), x.expired ? t('Expired') : x.expiresAt ? when(x.expiresAt) : t('Until it is revoked'), `${x.createdBy}, ${when(x.createdAt)}`, when(x.usedAt),
              <IconAction icon={Delete} danger label={t('Revoke')} confirm={t('Revoke the token {name}? Whatever uses it stops working right away.', { name: x.name })} onRun={async () => { await api('DELETE', `tokens/${x.id}`); if (made?.id === x.id) setMade(null); await reload(); }} />],
          }))} />
        ) : <Dim>{t('No API tokens yet.')}</Dim>}
      </Section>
    </Page>
  );
}
