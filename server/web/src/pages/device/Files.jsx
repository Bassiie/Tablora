import { useEffect, useState } from 'react';
import { Breadcrumbs, Button, Link } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import Download from '@mui/icons-material/Download';
import DriveFileRenameOutline from '@mui/icons-material/DriveFileRenameOutline';
import { act, api, run, useRun } from '../../api.js';
import { server } from '../../base.js';
import { DataTable, Dim, FileButton, IconAction, Row, Section } from '../../components/ui.jsx';
import { size, t, when } from '../../i18n.js';
import { askText } from '../../store.js';

export function Files({ d }) {
  const [{ path, list }, setFolder] = useState({ path: '', list: null });
  const [busy, go] = useRun();
  const join = (n) => (path ? `${path}/${n}` : n);
  const load = async (p) => {
    const { data } = await act(d.id, 'fs.list', { path: p });
    setFolder({ path: p, list: data });
  };
  const open = (p) => run(() => load(p));
  useEffect(() => { open(''); }, []);
  const change = async (action, args) => { await act(d.id, action, args); await load(path); };

  const makeFolder = async () => {
    const n = await askText(t('Name of the folder'), { action: t('New folder') });
    if (n) await go(() => change('fs.mkdir', { path: join(n) }));
  };
  const rename = async (name) => {
    const to = await askText(t('New name'), { value: name, action: t('Rename') });
    if (to && to !== name) await go(() => change('fs.rename', { path: join(name), to: join(to) }));
  };
  const upload = (files) => go(async () => {
    for (const f of files) await api('PUT', `devices/${d.id}/file?path=${encodeURIComponent(join(f.name))}`, f);
    await load(path);
  }, t('Upload finished'));

  const parts = path ? path.split('/') : [];
  const folder = (label, p) => <Link key={p} component="button" type="button" onClick={() => open(p)} sx={{ textAlign: 'left', font: 'inherit' }}>{label}</Link>;
  return (
    <Section>
      <Row between>
        <Breadcrumbs>{[t('Storage'), ...parts].map((n, i) => folder(n, parts.slice(0, i).join('/')))}</Breadcrumbs>
        <Row>
          <Button onClick={makeFolder} disabled={busy}>{t('New folder')}</Button>
          <FileButton variant="contained" multiple loading={busy} onFiles={upload}>{t('Upload file')}</FileButton>
        </Row>
      </Row>
      {list && (list.length ? (
        <DataTable head={[t('Name'), t('Size'), t('Changed'), '']} rows={list.map((f) => ({
          key: f.name,
          cells: [f.dir ? folder(`${f.name}/`, join(f.name)) : f.name, f.dir ? '' : size(f.size), when(f.modified),
            <>
              {!f.dir && <IconAction icon={Download} label={t('Download')} href={server(`devices/${d.id}/file?path=${encodeURIComponent(join(f.name))}`)} download />}
              <IconAction icon={DriveFileRenameOutline} label={t('Rename')} disabled={busy} onClick={() => rename(f.name)} />
              <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Permanently delete {name} from the tablet?', { name: f.name })} onRun={() => change('fs.delete', { path: join(f.name) })} />
            </>],
        }))} />
      ) : <Dim>{t('This folder is empty.')}</Dim>)}
    </Section>
  );
}
