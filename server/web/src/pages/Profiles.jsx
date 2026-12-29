import { useState } from 'react';
import { Box, Button, Link, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { Collapsible } from '../components/Collapsible.jsx';
import { ConfigFields, defaults, useConfig } from '../components/ConfigFields.jsx';
import { OldApp } from '../components/OldApp.jsx';
import { Check, DataTable, Dim, Field, FileButton, Form, IconAction, Page, PageTitle, Row, Section, StickyBar, Submit } from '../components/ui.jsx';
import { msg, size, t, when } from '../i18n.js';
import { go, newId, toast, useDb, useRoute } from '../store.js';

const SECURITY = { wpa2: 'WPA2', wpa3: 'WPA3', open: msg('Open (no password)') };

const Line = ({ children, onDelete }) => (
  <Row>{children}<IconAction icon={Delete} danger label={t('Delete')} onClick={onDelete} /></Row>
);

/** Rows of files, wifi networks or certificates that can be changed; `key` keeps the fields with their row. */
function useRows(start = []) {
  const [rows, setRows] = useState(() => start.map((r) => ({ ...r, key: newId() })));
  return {
    rows,
    add: (r) => setRows((x) => [...x, { ...r, key: newId() }]),
    change: (key, patch) => setRows((x) => x.map((r) => (r.key === key ? { ...r, ...patch } : r))),
    remove: (key) => setRows((x) => x.filter((r) => r.key !== key)),
  };
}

function Files({ files }) {
  const { files: library } = useDb();
  const choose = (f, id) => files.change(f.key, { fileId: id, path: f.path.replace(/[^/]*$/, () => library.find((x) => x.id === id).name) });
  return (
    <Collapsible title={t('Files on the tablet')} open={files.rows.length > 0}>
      <Dim small>{t('These files are placed in the shared storage and kept up to date. A file that you take off the list is also deleted from the tablets.')} {!library.length && t('Upload files under Updates & apps first.')}</Dim>
      {files.rows.map((f) => (
        <Line key={f.key} onDelete={() => files.remove(f.key)}>
          <Field sx={{ flex: '1 1 180px', width: 'auto' }} label={t('File')} hideLabel value={f.fileId} onChange={(e) => choose(f, e.target.value)} options={library.map((x) => [x.id, `${x.name} (${size(x.size)}, ${when(x.uploadedAt)})`])} />
          <Field sx={{ flex: '1 1 180px' }} label={t('Path on the tablet')} hideLabel placeholder="Pictures/background.jpg" value={f.path} onChange={(e) => files.change(f.key, { path: e.target.value })} required />
        </Line>
      ))}
      {library.length > 0 && <Box><Button onClick={() => files.add({ fileId: library[0].id, path: `Download/${library[0].name}` })}>{t('Add file')}</Button></Box>}
    </Collapsible>
  );
}

function Wifi({ wifi }) {
  const grow = { flex: '1 1 180px', width: 'auto' };
  return (
    <Collapsible title={t('Wifi networks')} open={wifi.rows.length > 0}>
      <Dim small>{t('The tablets get these networks automatically. A network that is in use is not removed, so a tablet cannot lose its connection this way.')}</Dim>
      {wifi.rows.map((w) => {
        const set = (k) => (e) => wifi.change(w.key, { [k]: e.target.value });
        return (
          <Line key={w.key} onDelete={() => wifi.remove(w.key)}>
            <Field sx={grow} label={t('Network name')} hideLabel placeholder={t('Network name')} value={w.ssid} onChange={set('ssid')} required htmlInput={{ maxLength: 32 }} />
            <Field sx={grow} label={t('Security')} hideLabel value={w.security} onChange={set('security')} options={Object.entries(SECURITY).map(([k, l]) => [k, t(l)])} />
            <Field sx={grow} label={t('Password')} hideLabel type="password" autoComplete="new-password" placeholder={w.passwordSet ? t('Set; leave empty to keep it') : t('Password')} value={w.password ?? ''} onChange={set('password')} htmlInput={{ maxLength: 63 }} />
            <Check label={t('Hidden network')} checked={!!w.hidden} onChange={(e) => wifi.change(w.key, { hidden: e.target.checked })} />
          </Line>
        );
      })}
      <Box><Button onClick={() => wifi.add({ ssid: '', security: 'wpa2', password: '', hidden: false })}>{t('Add network')}</Button></Box>
    </Collapsible>
  );
}

function Certificates({ certs }) {
  const add = async ([f]) => {
    if (f.size > 100_000) return toast(t('This is not a valid certificate (PEM or DER)'), 'error');
    const raw = String.fromCharCode(...new Uint8Array(await f.arrayBuffer()));
    certs.add({ name: f.name, data: raw.includes('BEGIN CERTIFICATE') ? raw : btoa(raw) });
  };
  return (
    <Collapsible title={t('Certificates')} open={certs.rows.length > 0}>
      <Dim small>{t('Certificate authorities (CA) that the tablets trust, for example for a Home Assistant with your own certificate.')}</Dim>
      {certs.rows.map((c) => (
        <Line key={c.key} onDelete={() => certs.remove(c.key)}>
          <Box sx={{ flex: 1, overflowWrap: 'anywhere' }}>{c.subject || c.name}{c.validTo && <Dim small component="span"> {t('valid until {time}', { time: when(c.validTo) })}</Dim>}</Box>
        </Line>
      ))}
      <Box><FileButton accept=".crt,.cer,.pem,.der" onFiles={add}>{t('Add certificate')}</FileButton></Box>
    </Collapsible>
  );
}

function ProfileForm({ p }) {
  const { schema, devices } = useDb();
  const config = useConfig(schema, { ...defaults(schema), ...p?.config }, p?.config || {});
  const files = useRows(p?.files), wifi = useRows(p?.wifi), certs = useRows(p?.certs);
  const [users] = useState(() => devices.filter((d) => p && d.profileIds.includes(p.id)).map((d) => d.id));
  const save = async (f) => {
    await api(p ? 'PATCH' : 'POST', p ? `profiles/${p.id}` : 'profiles', {
      name: f.get('profile-name'), config: config.read(),
      files: files.rows.map(({ fileId, path }) => ({ fileId, path })),
      wifi: wifi.rows.map(({ ssid, security, password, hidden }) => ({ ssid, security, password: password ?? '', hidden: !!hidden })),
      certs: certs.rows.map(({ id, data }) => (id ? { id } : { data })),
    });
    await reload();
    go('#/profiles');
  };
  return (
    <Form onSend={save} ok={t('Saved')}>
      {(busy) => (
        <Page>
          <PageTitle>{p ? t('Edit profile') : t('New profile')}</PageTitle>
          {p && <OldApp devices={devices.filter((d) => d.profileIds.includes(p.id))} keys={Object.keys(p.config)} />}
          <Section>
            <Field label={t('Name')} name="profile-name" required defaultValue={p?.name} htmlInput={{ maxLength: 60 }} />
            <Dim small>{t('Only what is ticked as "Set in this profile" is part of this profile. The rest is left to the other profiles of a tablet, or to the default.')}</Dim>
          </Section>
          <Box><ConfigFields form={config} tablets={users} /><Files files={files} /><Wifi wifi={wifi} /><Certificates certs={certs} /></Box>
          <StickyBar><Submit busy={busy}>{t('Save')}</Submit><Button href="#/profiles">{t('Cancel')}</Button></StickyBar>
        </Page>
      )}
    </Form>
  );
}

/** What a profile takes care of, for the overview. */
function contents(schema, p) {
  const groups = [...new Set(schema.filter((f) => Object.hasOwn(p.config, f.key)).map((f) => t(f.group)))];
  const items = [[t('Files on the tablet'), p.files], [t('Wifi networks'), p.wifi], [t('Certificates'), p.certs]].filter(([, x]) => x.length).map(([k, x]) => `${k} (${x.length})`);
  return [...groups, ...items].join(', ');
}

export function Profiles() {
  const db = useDb();
  const [, sel] = useRoute();
  const p = db.profiles.find((x) => x.id === sel);
  if (sel && (p || sel === 'new')) return <ProfileForm key={sel} p={p} />;
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/profiles/new">{t('New profile')}</Button>}>{t('Profiles')}</PageTitle>
      <Typography color="textSecondary">{t('A tablet can have several profiles, for example one for wifi, one for the kiosk and one for extra apps. Settings can still differ per tablet.')}</Typography>
      <Section>
        <DataTable head={[t('Name'), t('Tablets'), t('Contents'), '']} rows={db.profiles.map((x) => ({
          key: x.id,
          cells: [<Link href={`#/profiles/${x.id}`}>{x.name}</Link>, db.devices.filter((d) => d.profileIds.includes(x.id)).map((d) => d.name).join(', '), contents(db.schema, x),
            x.id !== 'default' && <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this profile?')} onRun={async () => { await api('DELETE', `profiles/${x.id}`); await reload(); }} />],
        }))} />
      </Section>
    </Page>
  );
}
