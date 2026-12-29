import { useState } from 'react';
import { Box, Button, Link, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { ModuleFields, hasRules, useProfileConfig } from '../components/ConfigFields.jsx';
import { Modules } from '../components/Modules.jsx';
import { OldApp } from '../components/OldApp.jsx';
import { Check, DataTable, Dim, Field, FileButton, Form, IconAction, Page, PageTitle, Row, Section, StickyBar, Submit } from '../components/ui.jsx';
import { msg, size, t, when } from '../i18n.js';
import { byName, go, newId, toast, useDb, useRoute } from '../store.js';

const SECURITY = { wpa2: 'WPA2', wpa3: 'WPA3', open: msg('Open (no password)') };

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
  const { files: library } = useDb();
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
          <Line key={w.key} onDelete={() => wifi.remove(w.key)}>
            <Field sx={grow} label={t('Network name')} hideLabel placeholder={t('Network name')} value={w.ssid} onChange={set('ssid')} required htmlInput={{ maxLength: 32 }} />
            <Field sx={grow} label={t('Security')} hideLabel value={w.security} onChange={set('security')} options={Object.entries(SECURITY).map(([k, l]) => [k, t(l)])} />
            <Field sx={grow} label={t('Password')} hideLabel type="password" autoComplete="new-password" placeholder={w.passwordSet ? t('Set; leave empty to keep it') : t('Password')} value={w.password ?? ''} onChange={set('password')} htmlInput={{ maxLength: 63 }} />
            <Check label={t('Hidden network')} checked={!!w.hidden} onChange={(e) => wifi.change(w.key, { hidden: e.target.checked })} />
          </Line>
        );
      })}
      <Box><Button onClick={() => wifi.add({ ssid: '', security: 'wpa2', password: '', hidden: false })}>{t('Add network')}</Button></Box>
    </>
  );
}

function Certificates({ certs }) {
  const add = async ([f]) => {
    if (f.size > 100_000) return toast(t('This is not a valid certificate (PEM or DER)'), 'error');
    const raw = String.fromCharCode(...new Uint8Array(await f.arrayBuffer()));
    certs.add({ name: f.name, data: raw.includes('BEGIN CERTIFICATE') ? raw : btoa(raw) });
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
  const { scripts: library } = useDb();
  const rest = byName(library).filter((s) => !scripts.rows.some((r) => r.scriptId === s.id));
  const grow = { flex: '1 1 180px', width: 'auto' };
  return (
    <>
      <Dim small>{t('A script runs as soon as the tablet is connected, after the files of the profile are in place. If it fails, it is tried again later and the tablet is not compliant.')}</Dim>
      {scripts.rows.map((r) => (
        <Line key={r.key} onDelete={() => scripts.remove(r.key)}>
          <Field sx={grow} label={t('Script')} hideLabel value={r.scriptId} onChange={(e) => scripts.change(r.key, { scriptId: e.target.value })} options={byName(library).filter((s) => s.id === r.scriptId || rest.includes(s)).map((s) => [s.id, s.name])} />
          <Field sx={grow} label={t('When')} hideLabel value={r.when} onChange={(e) => scripts.change(r.key, { when: e.target.value })} options={Object.entries(WHEN).map(([k, l]) => [k, t(l)])} />
        </Line>
      ))}
      {library.length ? <Box><Button disabled={!rest.length} onClick={() => scripts.add({ scriptId: rest[0].id, when: 'once' })}>{t('Add script')}</Button></Box>
        : <Dim small>{t('There are no scripts yet. Make one first, under Scripts.')}</Dim>}
    </>
  );
}

function ProfileForm({ p }) {
  const { schema, devices } = useDb();
  const config = useProfileConfig(schema, p?.config || {});
  const files = useRows(p?.files), wifi = useRows(p?.wifi), certs = useRows(p?.certs), scripts = useRows(p?.scripts);
  const [users] = useState(() => devices.filter((d) => p && d.profileIds.includes(p.id)).map((d) => d.id));
  const save = async (f) => {
    await api(p ? 'PATCH' : 'POST', p ? `profiles/${p.id}` : 'profiles', {
      name: f.get('profile-name'), config: config.read(),
      files: files.rows.map(({ fileId, path }) => ({ fileId, path })),
      wifi: wifi.rows.map(({ ssid, security, password, hidden }) => ({ ssid, security, password: password ?? '', hidden: !!hidden })),
      certs: certs.rows.map(({ id, data }) => (id ? { id } : { data })),
      scripts: scripts.rows.map(({ scriptId, when }) => ({ scriptId, when })),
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
    list('Certificates', certs, <Certificates certs={certs} />, t('Certificate authorities (CA) that the tablets trust')),
    list('Scripts', scripts, <ProfileScripts scripts={scripts} />, t('Run shell scripts on the tablet')),
  ];
  return (
    <Form onSend={save} ok={t('Saved')}>
      {(busy) => (
        <Page>
          <PageTitle>{p ? t('Edit profile') : t('New profile')}</PageTitle>
          {p && <OldApp devices={devices.filter((d) => d.profileIds.includes(p.id))} keys={Object.keys(p.config)} />}
          <Section>
            <Field label={t('Name')} name="profile-name" required defaultValue={p?.name} htmlInput={{ maxLength: 60 }} />
            <Dim small>{t('Add a module for every part that this profile takes care of. A field that you leave empty is not part of the profile: the other profiles of a tablet decide, or otherwise the default.')}</Dim>
          </Section>
          <Modules modules={modules} />
          <StickyBar><Submit busy={busy}>{t('Save')}</Submit><Button href="#/profiles">{t('Cancel')}</Button></StickyBar>
        </Page>
      )}
    </Form>
  );
}

/** What a profile takes care of, for the overview. */
function contents(schema, p) {
  const groups = [...new Set(schema.filter((f) => Object.hasOwn(p.config, f.key)).map((f) => t(f.group)))];
  const items = [[t('Files on the tablet'), p.files], [t('Wifi networks'), p.wifi], [t('Certificates'), p.certs], [t('Scripts'), p.scripts]].filter(([, x]) => x.length).map(([k, x]) => `${k} (${x.length})`);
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
