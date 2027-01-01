import { useState } from 'react';
import { Box, Button, Link, Typography } from '@mui/material';
import ArrowDownward from '@mui/icons-material/ArrowDownward';
import ArrowUpward from '@mui/icons-material/ArrowUpward';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { Apns } from '../components/Apns.jsx';
import { ModuleFields, hasRules, useProfileConfig } from '../components/ConfigFields.jsx';
import { ClientCerts } from '../components/ClientCerts.jsx';
import { EnterpriseWifi, enterpriseBody, readCertFile } from '../components/EnterpriseWifi.jsx';
import { Modules } from '../components/Modules.jsx';
import { PickMany } from '../components/PickMany.jsx';
import { OldApp } from '../components/OldApp.jsx';
import { Check, Columns, DataTable, Dim, Field, Fields, FileButton, Form, IconAction, Note, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { msg, size, t, when } from '../i18n.js';
import { SECURE_KIOSK } from '../presets.js';
import { byName, go, groupNames, newId, toast, useDb, useRoute } from '../store.js';

const SECURITY = { wpa2: 'WPA2', wpa3: 'WPA3', open: msg('Open (no password)'), enterprise: msg('Business login (802.1X)') };

const Line = ({ children, onDelete }) => (
  <Row>{children}<IconAction icon={Delete} danger label={t('Delete')} onClick={onDelete} /></Row>
);

/** Rows of files, wifi networks, certificates or scripts that can be changed; `key` keeps the fields with their row. */
function useRows(start = []) {
  const [rows, setRows] = useState(() => start.map((r) => ({ ...r, key: newId() })));
  return {
    rows,
    add: (r) => setRows((x) => [...x, { ...r, key: newId() }]),
    change: (key, patch) => setRows((x) => x.map((r) => (r.key === key ? { ...r, ...patch } : r))),
    remove: (key) => setRows((x) => x.filter((r) => r.key !== key)),
    clear: () => setRows([]),
  };
}

function Files({ files }) {
  const library = byName(useDb().files);
  const choose = (f, id) => files.change(f.key, { fileId: id, path: f.path.replace(/[^/]*$/, () => library.find((x) => x.id === id).name) });
  return (
    <>
      <Dim small>{t('These files are placed in the shared storage and kept up to date. A file that you take off the list is also deleted from the tablets.')} {!library.length && t('Upload files under Updates & apps first.')}</Dim>
      {files.rows.map((f) => (
        <Line key={f.key} onDelete={() => files.remove(f.key)}>
          <Field sx={{ flex: '1 1 180px', width: 'auto' }} label={t('File')} hideLabel value={f.fileId} onChange={(e) => choose(f, e.target.value)} options={library.map((x) => [x.id, `${x.name} (${size(x.size)}, ${when(x.uploadedAt)})`])} />
          <Field sx={{ flex: '1 1 180px' }} label={t('Path on the tablet')} hideLabel placeholder="Pictures/background.jpg" value={f.path} onChange={(e) => files.change(f.key, { path: e.target.value })} required />
        </Line>
      ))}
      {library.length > 0 && <Box><Button onClick={() => files.add({ fileId: library[0].id, path: `Download/${library[0].name}` })}>{t('Add file')}</Button></Box>}
    </>
  );
}

function Wifi({ wifi }) {
  const grow = { flex: '1 1 180px', width: 'auto' };
  return (
    <>
      <Dim small>{t('The tablets get these networks automatically. A network that is in use is not removed, so a tablet cannot lose its connection this way.')}</Dim>
      {wifi.rows.map((w) => {
        const set = (k) => (e) => wifi.change(w.key, { [k]: e.target.value });
        return (
          <Page key={w.key}>
            <Line onDelete={() => wifi.remove(w.key)}>
              <Field sx={grow} label={t('Network name')} hideLabel placeholder={t('Network name')} value={w.ssid} onChange={set('ssid')} required htmlInput={{ maxLength: 32 }} />
              <Field sx={grow} label={t('Security')} hideLabel value={w.security} onChange={set('security')} options={Object.entries(SECURITY).map(([k, l]) => [k, t(l)])} />
              {!(w.security === 'enterprise' && w.eap === 'tls') && <Field sx={grow} label={t('Password')} hideLabel type="password" autoComplete="new-password" placeholder={w.passwordSet ? t('Set; leave empty to keep it') : t('Password')} value={w.password ?? ''} onChange={set('password')} htmlInput={{ maxLength: w.security === 'enterprise' ? 200 : 63 }} />}
              <Check label={t('Hidden network')} checked={!!w.hidden} onChange={(e) => wifi.change(w.key, { hidden: e.target.checked })} />
            </Line>
            {w.security === 'enterprise' && <EnterpriseWifi w={w} onChange={(patch) => wifi.change(w.key, patch)} />}
          </Page>
        );
      })}
      <Box><Button onClick={() => wifi.add({ ssid: '', security: 'wpa2', password: '', hidden: false })}>{t('Add network')}</Button></Box>
    </>
  );
}

function Certificates({ certs }) {
  const add = async ([f]) => {
    const data = await readCertFile(f);
    if (data) certs.add({ name: f.name, data });
  };
  return (
    <>
      <Dim small>{t('Certificate authorities (CA) that the tablets trust, for example for a Home Assistant with your own certificate.')}</Dim>
      {certs.rows.map((c) => (
        <Line key={c.key} onDelete={() => certs.remove(c.key)}>
          <Box sx={{ flex: 1, overflowWrap: 'anywhere' }}>{c.subject || c.name}{c.validTo && <Dim small component="span"> {t('valid until {time}', { time: when(c.validTo) })}</Dim>}</Box>
        </Line>
      ))}
      <Box><FileButton accept=".crt,.cer,.pem,.der" onFiles={add}>{t('Add certificate')}</FileButton></Box>
    </>
  );
}

const WHEN = { once: msg('Once per tablet, and again after a change'), boot: msg('After every start of the tablet') };

function ProfileScripts({ scripts }) {
  const { scripts: library, me } = useDb();
  const rest = byName(library).filter((s) => !scripts.rows.some((r) => r.scriptId === s.id));
  const grow = { flex: '1 1 180px', width: 'auto' };
  return (
    <>
      <Dim small>{t('A script runs as soon as the tablet is connected, after the files of the profile are in place. If it fails, it is tried again later and the tablet is not compliant.')}</Dim>
      {!me.admin && <Note>{t('Only administrators can change the scripts of a profile')}</Note>}
      {!me.admin && scripts.rows.map((r) => <Typography key={r.key}>{library.find((s) => s.id === r.scriptId)?.name}: {t(WHEN[r.when])}</Typography>)}
      {me.admin && scripts.rows.map((r) => (
        <Line key={r.key} onDelete={() => scripts.remove(r.key)}>
          <Field sx={grow} label={t('Script')} hideLabel value={r.scriptId} onChange={(e) => scripts.change(r.key, { scriptId: e.target.value })} options={byName(library).filter((s) => s.id === r.scriptId || rest.includes(s)).map((s) => [s.id, s.name])} />
          <Field sx={grow} label={t('When')} hideLabel value={r.when} onChange={(e) => scripts.change(r.key, { when: e.target.value })} options={Object.entries(WHEN).map(([k, l]) => [k, t(l)])} />
        </Line>
      ))}
      {me.admin && (library.length ? <Box><Button disabled={!rest.length} onClick={() => scripts.add({ scriptId: rest[0].id, when: 'once' })}>{t('Add script')}</Button></Box>
        : <Dim small>{t('There are no scripts yet. Make one first, under Scripts.')}</Dim>)}
    </>
  );
}

/** Which tablets get the profile: chosen one by one, or through a group with exceptions. */
function Assign({ to, onChange }) {
  const { devices, groups } = useDb();
  const inGroups = devices.filter((d) => d.groups.some((g) => to.groups.includes(g)));
  const count = devices.filter((d) => to.tablets.includes(d.id) || (inGroups.includes(d) && !to.except.includes(d.id))).length;
  return (
    <Section title={t('Assigned to')}>
      <Fields>
        <PickMany label={t('Tablets')} options={devices} value={to.tablets} onChange={(tablets) => onChange({ tablets })} />
        <PickMany label={t('Groups')} options={groups} value={to.groups} onChange={(next) => onChange({ groups: next })} help={groups.length ? t('Tablets that are added to a group later get the profile too.') : t('No groups yet.')} />
        {to.groups.length > 0 && <PickMany label={t('Except these tablets')} options={devices.filter((d) => inGroups.includes(d) || to.except.includes(d.id))} value={to.except} onChange={(except) => onChange({ except })} help={t('They do not get this profile through a group.')} />}
      </Fields>
      <Dim small>{t('This profile applies to {count} tablet(s).', { count })}</Dim>
    </Section>
  );
}

/** `preset` holds the settings that a new profile starts with. */
function ProfileForm({ p, preset }) {
  const { schema, devices, me } = useDb();
  const config = useProfileConfig(schema, p?.config || preset || {});
  const files = useRows(p?.files), wifi = useRows(p?.wifi), apns = useRows(p?.apns), certs = useRows(p?.certs), clientCerts = useRows(p?.clientCerts), scripts = useRows(p?.scripts);
  const [users] = useState(() => devices.filter((d) => p && d.activeProfileIds.includes(p.id)).map((d) => d.id));
  const [own] = useState(() => devices.filter((d) => p && d.profileIds.includes(p.id)).map((d) => d.id));
  const [to, setTo] = useState({ tablets: own, groups: p?.groups || [], except: p?.except || [] });
  const save = async (f) => {
    await api(p ? 'PATCH' : 'POST', p ? `profiles/${p.id}` : 'profiles', {
      name: f.get('profile-name'), config: config.read(),
      files: files.rows.map(({ fileId, path }) => ({ fileId, path })),
      wifi: wifi.rows.map(({ ssid, security, password, hidden, ...w }) => ({ ssid, security, password: password ?? '', hidden: !!hidden, ...(security === 'enterprise' && enterpriseBody(w)) })),
      apns: apns.rows.map(({ key, passwordSet, ...a }) => a),
      certs: certs.rows.map(({ id, data }) => (id ? { id } : { data })),
      clientCerts: clientCerts.rows.map(({ id, name, data, password, apps }) => ({ name, apps: !!apps, ...(id ? { id } : { data, password }) })),
      ...(me.admin && { scripts: scripts.rows.map(({ scriptId, when }) => ({ scriptId, when })) }),
      // Somebody else can have changed the profiles of a tablet in the meantime.
      ...(to.tablets !== own && { tablets: to.tablets }), groups: to.groups, except: to.except,
    });
    await reload();
    go('#/profiles');
  };
  const list = (id, { rows, clear }, content, about) => ({ id, title: t(id), about: [about], count: rows.length, clear, content });
  const modules = [
    ...Object.entries(Object.groupBy(schema, (f) => f.group)).map(([id, fields]) => ({
      id, title: t(id), about: fields.map((f) => t(f.label)), count: fields.filter(config.isSet).length, clear: () => config.clear(fields), lazy: hasRules(fields),
      content: <ModuleFields form={config} fields={fields} tablets={users} />,
    })),
    list('Files on the tablet', files, <Files files={files} />, t('Put uploaded files on the tablet and keep them up to date')),
    list('Wifi networks', wifi, <Wifi wifi={wifi} />, t('Networks that the tablet connects to by itself')),
    list('Mobile networks (APN)', apns, <Apns apns={apns} />, t('Access points for the SIM card of the tablet')),
    list('Certificates', certs, <Certificates certs={certs} />, t('Certificate authorities (CA) that the tablets trust')),
    list('Client certificates', clientCerts, <ClientCerts certs={clientCerts} />, t('Certificates with which a tablet logs in to wifi or a server')),
    ...(me.admin || scripts.rows.length ? [list('Scripts', me.admin ? scripts : { ...scripts, clear: undefined }, <ProfileScripts scripts={scripts} />, t('Run shell scripts on the tablet'))] : []),
  ];
  return (
    <Form onSend={save} ok={t('Saved')}>
      {(busy) => (
        <Page>
          <PageTitle sticky note={p && t('Edit profile')} action={<Row><Button href="#/profiles">{t('Cancel')}</Button><Submit busy={busy}>{t('Save')}</Submit></Row>}>{p ? p.name : t('New profile')}</PageTitle>
          {p && <OldApp devices={devices.filter((d) => d.activeProfileIds.includes(p.id))} keys={Object.keys(p.config)} />}
          {preset && <Note severity="info">{t('This profile locks the tablet as well as possible: kiosk mode on, no safe mode, factory reset, USB debugging, file transfer or installing apps by hand. Fill in the start page or choose the apps, and check that the tablet works before you hang it up: repairing over USB is then no longer possible.')}</Note>}
          <Columns first side={(
            <>
              <Section title={t('Profile')}><Field label={t('Name')} name="profile-name" required defaultValue={p?.name ?? (preset ? t('Secure kiosk') : undefined)} htmlInput={{ maxLength: 60 }} /></Section>
              <Assign to={to} onChange={(patch) => setTo((x) => ({ ...x, ...patch }))} />
            </>
          )}>
            <Modules modules={modules} />
            <Dim small>{t('Add a module for every part that this profile takes care of. A field that you leave empty is not part of the profile: the other profiles of a tablet decide, or otherwise the default.')}</Dim>
          </Columns>
        </Page>
      )}
    </Form>
  );
}

/** What a profile takes care of, for the overview. */
function contents(schema, p) {
  const groups = [...new Set(schema.filter((f) => Object.hasOwn(p.config, f.key)).map((f) => t(f.group)))];
  const items = [[t('Files on the tablet'), p.files], [t('Wifi networks'), p.wifi], [t('Mobile networks (APN)'), p.apns], [t('Certificates'), p.certs], [t('Client certificates'), p.clientCerts], [t('Scripts'), p.scripts]].filter(([, x]) => x.length).map(([k, x]) => `${k} (${x.length})`);
  return [...groups, ...items].join(', ');
}

export function Profiles() {
  const db = useDb();
  const [, sel, preset] = useRoute();
  const p = db.profiles.find((x) => x.id === sel);
  if (sel && (p || sel === 'new')) return <ProfileForm key={`${sel}/${preset}`} p={p} preset={sel === 'new' && preset === 'secure' ? SECURE_KIOSK : null} />;
  // The default profile is always the lowest one.
  const list = [...db.profiles.filter((x) => x.id !== 'default'), ...db.profiles.filter((x) => x.id === 'default')];
  const movable = list.filter((x) => x.id !== 'default').length;
  const question = (x) => (x.id === 'default' ? t('Delete the default profile? It is also taken off the {count} tablet(s) that have it, and they lose its settings. New tablets then only get the profiles that you choose.', { count: db.devices.filter((d) => d.activeProfileIds.includes(x.id)).length })
    : t('Delete this profile?'));
  const move = async (i, step) => {
    const ids = list.map((x) => x.id);
    ids.splice(i + step, 0, ...ids.splice(i, 1));
    await api('PUT', 'profiles/order', { ids });
    await reload();
  };
  const names = (ids) => byName(db.devices.filter((d) => ids(d))).map((d) => d.name).join(', ');
  const assigned = (x) => [
    names((d) => d.profileIds.includes(x.id)),
    x.groups.length > 0 && t('Groups: {names}', { names: groupNames(db, x.groups) }),
    x.groups.length > 0 && x.except.length > 0 && t('Except: {names}', { names: names((d) => x.except.includes(d.id)) }),
  ].filter(Boolean);
  return (
    <Page>
      <PageTitle action={<Row><Button href="#/profiles/new/secure">{t('New secure kiosk')}</Button><Button variant="contained" href="#/profiles/new">{t('New profile')}</Button></Row>}>{t('Profiles')}</PageTitle>
      <Typography color="textSecondary">{t('A tablet can have several profiles, for example one for wifi, one for the kiosk and one for extra apps. Settings can still differ per tablet.')} {t('If a tablet gets several profiles through its groups, the highest one in this list wins.')}</Typography>
      <Section>
        <DataTable head={[t('Name'), t('Assigned to'), t('Contents'), '']} rows={list.map((x, i) => ({
          key: x.id,
          cells: [<Link href={`#/profiles/${x.id}`}>{x.name}</Link>, <>{assigned(x).map((line, n) => <div key={n}>{line}</div>)}</>, contents(db.schema, x),
            <>
              {x.id !== 'default' && <>
                <IconAction icon={ArrowUpward} label={t('Move {name} up', { name: x.name })} disabled={!i} onRun={() => move(i, -1)} />
                <IconAction icon={ArrowDownward} label={t('Move {name} down', { name: x.name })} disabled={i >= movable - 1} onRun={() => move(i, 1)} />
              </>}
              <IconAction icon={Delete} danger label={t('Delete')} confirm={question(x)} onRun={async () => { await api('DELETE', `profiles/${x.id}`); await reload(); }} />
            </>],
        }))} />
      </Section>
    </Page>
  );
}
