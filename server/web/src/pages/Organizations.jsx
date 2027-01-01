import { useEffect, useState } from 'react';
import { Button, Link, Typography } from '@mui/material';
import Edit from '@mui/icons-material/Edit';
import LinkIcon from '@mui/icons-material/Link';
import Pause from '@mui/icons-material/Pause';
import PlayArrow from '@mui/icons-material/PlayArrow';
import { api, reload } from '../api.js';
import { Check, Code, DataTable, Dim, Field, Fields, Form, IconAction, Note, Page, PageTitle, Row, RunButton, Section, Submit } from '../components/ui.jsx';
import { size, t, when } from '../i18n.js';
import { byName, go, setState, toast, useDb, useRoute } from '../store.js';

const state = (x) => (x.state === 'failed' ? t('Cannot be opened: {reason}', { reason: x.error }) : x.state === 'suspended' ? t('Suspended') : x.waiting && !x.managed ? (x.inviteUntil > Date.now() ? t('Waits for its first administrator') : t('The link has expired')) : t('In use'));

function OrganizationForm({ x, save }) {
  const send = (f) => save({
    name: f.get('org-name'), code: f.get('short'), host: f.get('host'), quota: f.get('quota') ? Number(f.get('quota')) : null, local: f.has('local'), ...(!x && { mine: f.has('mine') }),
  });
  return (
    <Section>
      <Form onSend={send}>
        {(busy) => (
          <Page>
            <PageTitle>{x ? x.name : t('New organization')}</PageTitle>
            <Fields>
              <Field label={t('Name')} name="org-name" defaultValue={x?.name} required autoComplete="off" htmlInput={{ maxLength: 60 }} />
              <Field label={t('Short name')} name="short" defaultValue={x?.code} required autoComplete="off" htmlInput={{ autoCapitalize: 'none', minLength: 3, maxLength: 40 }} help={t('Letters, digits and dashes. It is in the address of the organization: {address}', { address: `${window.location.origin}/o/${x?.code || 'north'}/` })} />
              <Field label={t('Own address (optional)')} name="host" defaultValue={x?.host} autoComplete="off" placeholder="north.example.com" help={t('A name in DNS that also leads to this server. Whoever opens it does not have to fill in the short name.')} />
              <Field label={t('Storage (GB)')} name="quota" type="number" defaultValue={x ? x.quota ?? '' : 10} htmlInput={{ min: 1, max: 100000 }} help={t('For apps, files, measurements and backups together. Empty is without a limit.')} />
            </Fields>
            <Check label={t('May connect to devices in the network of this server')} name="local" defaultChecked={x?.local} help={t('For MQTT, e-mail, a webhook and logging in through a provider. Without this only addresses on the internet work, so that its administrators cannot look around in your network.')} />
            {!x && <Check label={t('I become its administrator')} name="mine" defaultChecked help={t('With this account. Otherwise you get a link for the first administrator.')} />}
            <Row><Submit busy={busy}>{x ? t('Save') : t('Create')}</Submit><Button href="#/organizations">{t('Cancel')}</Button></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

/** Whether the address of the server has tablets itself. */
function ManageOnly({ on, tablets }) {
  const change = async () => { await api('PUT', 'manage-only', { on: !on }); await reload(); };
  return (
    <Section title={t('Tablets at the address of the server')}>
      <Typography>{on ? t('The address of the server only manages the server. All tablets are in the organizations.') : t('The main organization can have tablets of its own. If you only want to use the organizations, its pages for tablets can go.')}</Typography>
      {!on && tablets > 0 && <Dim small>{t('That is possible once there are no tablets in the main organization.')}</Dim>}
      <Row><RunButton disabled={!on && tablets > 0} ok={t('Saved')} onRun={change}>{on ? t('Also manage tablets here') : t('Only manage the server here')}</RunButton></Row>
    </Section>
  );
}

function Remove({ x, refresh }) {
  const remove = async (f) => {
    const { backup } = await api('DELETE', `organizations/${x.id}`, { name: f.get('confirm').trim(), backup: f.has('backup') });
    go('#/organizations');
    toast(backup ? t('The organization was removed. Its last backup is {file} in the folder for backups.', { file: backup }) : t('The organization was removed'), 'success');
    await refresh();
  };
  return (
    <Section title={t('Remove organization')}>
      <Form onSend={remove}>
        {(busy) => (
          <Page>
            <Typography>{t('Its tablets, users, apps, settings and log are deleted. The tablets stay as they are, but nobody can manage them any more, except after restoring a backup.')}</Typography>
            <Check label={t('Make a last backup first')} name="backup" defaultChecked help={t('It is encrypted with the passphrase of the organization. Earlier backups stay as well.')} />
            <Fields><Field label={t('Type the name of the organization to confirm')} name="confirm" required autoComplete="off" placeholder={x.name} /></Fields>
            <Row><Submit busy={busy} color="error">{t('Remove')}</Submit></Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}

/** Only for the administrators of the server itself: the other organizations on it. */
export function Organizations() {
  const [, sel] = useRoute();
  const { places, manageOnly, devices } = useDb(); // places: where this user may work as well
  const [list, setList] = useState(null);
  const [error, setError] = useState('');
  const [made, setMade] = useState(null); // only here, until the page is left
  const refresh = async () => { const all = await api('GET', 'organizations'); setList(all); setState({ organizations: all.length > 0 }); await reload(); }; // the login page asks from now on
  useEffect(() => { refresh().catch((e) => setError(e.message)); }, []);
  if (error) return <Note severity="error">{error}</Note>;
  if (!list) return <Dim>{t('Loading')}</Dim>;
  const done = async () => { await refresh(); go('#/organizations'); };
  if (sel === 'new') return <OrganizationForm save={async (body) => { const r = await api('POST', 'organizations', body); setMade(r.mine ? null : r); await done(); }} />;
  const x = list.find((o) => o.id === sel);
  if (x) return <Page><OrganizationForm key={x.id} x={x} save={async (body) => { await api('PATCH', `organizations/${x.id}`, body); await done(); }} /><Remove x={x} refresh={refresh} /></Page>;
  const change = (o, patch) => async () => { await api('PATCH', `organizations/${o.id}`, patch); await refresh(); };
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/organizations/new">{t('New organization')}</Button>}>{t('Organizations')}</PageTitle>
      <Typography color="textSecondary">{t('Each organization has its own tablets, users, settings and backups on this server, and sees nothing of the others. You see how much there is in it, but not what. To let a user of this server work in one, open that user under Users.')}</Typography>
      {made && (
        <Note severity="success" onClose={() => setMade(null)}>
          {t('Send this link to the first administrator of {name}. It works once, until {time}, and is not shown again. Whoever has it can use it.', { name: made.name, time: when(made.until) })}
          <Code sx={{ mt: 1 }}>{`${made.url || window.location.origin}/${made.hash}`}</Code>
        </Note>
      )}
      <Section>
        {list.length ? (
          <DataTable head={[t('Name'), t('Short name'), t('State'), t('Tablets'), t('Users'), t('Storage'), t('Last backup'), '']} rows={byName(list).map((o) => ({
            key: o.id,
            cells: [places.some((p) => p.path === `/o/${o.code}`) ? <Link href={`/o/${o.code}/`}>{o.name}</Link> : o.name, [o.code, o.host].filter(Boolean).join(', '), state(o), t('{count}, {online} online', { count: o.tablets, online: o.online }), (o.users ?? 0) + o.central || (o.users ?? '-'), o.quota === null ? size(o.used) : t('{used} of {max} GB', { used: size(o.used), max: o.quota }), when(o.backupAt),
              <>
                {o.waiting && <IconAction icon={LinkIcon} label={t('New link for the first administrator')} onRun={async () => { setMade(await api('POST', `organizations/${o.id}/invite`)); await refresh(); }} />}
                <IconAction icon={Edit} label={t('Edit')} href={`#/organizations/${o.id}`} />
                {o.state === 'running'
                  ? <IconAction icon={Pause} danger label={t('Suspend')} confirm={t('Suspend {name}? Nobody can log in there any more and its tablets lose their connection, until you open it again. Nothing is deleted.', { name: o.name })} onRun={change(o, { suspended: true })} />
                  : <IconAction icon={PlayArrow} label={t('Open again')} onRun={change(o, { suspended: false })} />}
              </>],
          }))} />
        ) : <Dim>{manageOnly ? t('There are no organizations yet. Create one to add tablets to it.') : t('There are no other organizations. This server only manages your own tablets.')}</Dim>}
      </Section>
      <ManageOnly on={!!manageOnly} tablets={devices.length} />
    </Page>
  );
}
