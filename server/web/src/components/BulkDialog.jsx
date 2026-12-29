import { useState } from 'react';
import { Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from '@mui/material';
import { act, api, reload } from '../api.js';
import { filePath, knownApps, newestApps, newNames, settle } from '../bulk.js';
import { t } from '../i18n.js';
import { byName, toast, useDb } from '../store.js';
import { DataTable, Dim, Field, Fields, FileButton, Note, Page } from './ui.jsx';

/** Every copy of a file goes from this browser through the server to a tablet, so only a few at the same time. */
const COPIES = 3;
const LIST = { maxHeight: 280, overflowY: 'auto' };

/** What a form gives back: `run` handles one tablet and returns the text for the result. Without it the button is disabled. */
function useRename(tablets) {
  const db = useDb();
  const [pattern, setPattern] = useState('');
  const [start, setStart] = useState('1');
  const { names, error, params } = newNames(pattern, start.trim() ? Number(start) : NaN, tablets.length);
  const others = db.devices.filter((d) => !tablets.some((x) => x.id === d.id)).map((d) => d.name);
  const taken = !error && names.filter((n) => others.includes(n));
  return {
    run: !error && (async (d, i) => { await api('PATCH', `devices/${d.id}`, { name: names[i] }); return names[i]; }),
    form: (
      <>
        <Fields>
          <Field label={t('New name')} help={t('{n} becomes the number, for example: Lobby {n}')} value={pattern} onChange={(e) => setPattern(e.target.value)} autoFocus />
          <Field label={t('First number')} type="number" htmlInput={{ min: 0, step: 1 }} value={start} onChange={(e) => setStart(e.target.value)} />
        </Fields>
        {error ? pattern && <Note severity="error">{t(error, params)}</Note>
          : <DataTable sx={LIST} head={[t('Now'), t('Becomes')]} rows={tablets.map((d, i) => ({ key: d.id, cells: [d.name, names[i]] }))} />}
        {taken.length > 0 && <Note severity="warning">{t('Other tablets already have this name: {names}', { names: taken.join(', ') })}</Note>}
      </>
    ),
  };
}

function useInstall(tablets) {
  const db = useDb();
  const apps = newestApps(db.releases, db.agentPackage);
  const [id, setId] = useState('');
  const app = apps.find((r) => r.id === id);
  return {
    run: app && (async (d) => {
      if (d.online && d.info.packages?.[app.package] >= app.versionCode) return t('Already installed');
      const r = await api('POST', `devices/${d.id}/install/${app.id}`);
      return r.queued ? t('Offline; follows once it connects') : t('Installation sent');
    }),
    form: (
      <>
        <Field label={t('App')} value={app ? id : ''} onChange={(e) => setId(e.target.value)} options={[['', t('Choose an app')], ...apps.map((r) => [r.id, `${r.package} ${r.versionName}`])]} />
        <Dim small>{t('The page of each tablet shows whether the installation succeeded.')}</Dim>
        <Names tablets={tablets} />
      </>
    ),
  };
}

function useUninstall(tablets) {
  const db = useDb();
  const apps = knownApps(tablets, db.agentPackage);
  const [chosen, setPkg] = useState('');
  const pkg = apps.some(([p]) => p === chosen) ? chosen : '';
  const has = (d) => !d.info.packages || pkg in d.info.packages;
  const back = tablets.filter((d) => pkg && d.config?.requiredApps.includes(pkg));
  return {
    danger: true,
    run: pkg && (async (d) => {
      if (!has(d)) return t('Not installed');
      const r = await act(d.id, 'apps.uninstall', { package: pkg });
      return r.queued ? t('Offline; follows once it connects') : t('Uninstalling');
    }),
    form: (
      <>
        {apps.length ? <Field label={t('App')} value={pkg} onChange={(e) => setPkg(e.target.value)} options={[['', t('Choose an app')], ...apps.map(([p, n]) => [p, t('{package} (on {count} of {total})', { package: p, count: n, total: tablets.length })])]} />
          : <Dim>{t('No apps are known on these tablets.')}</Dim>}
        {back.length > 0 && <Note severity="warning">{t('The settings of these tablets install this app again: {names}. Take it off the list under Apps first.', { names: back.map((d) => d.name).join(', ') })}</Note>}
        <Names tablets={pkg ? tablets.filter(has) : tablets} />
      </>
    ),
  };
}

function useFile(tablets) {
  const [file, setFile] = useState(null);
  const [folder, setFolder] = useState('Download');
  const offline = tablets.filter((d) => !d.online);
  const path = file && filePath(folder, file.name);
  return {
    limit: COPIES,
    run: file && offline.length < tablets.length && (async (d) => {
      if (!d.online) throw new Error(t('Tablet is offline'));
      await api('PUT', `devices/${d.id}/file?path=${encodeURIComponent(path)}`, file);
      return t('Sent');
    }),
    form: (
      <>
        <Box><FileButton onFiles={([f]) => setFile(f)}>{file ? file.name : t('Choose file')}</FileButton></Box>
        <Field label={t('Folder on the tablet')} help={t('It is created if it does not exist.')} value={folder} onChange={(e) => setFolder(e.target.value)} />
        {file && <Note severity="warning">{t('An existing file is overwritten: {path}', { path })}</Note>}
        {offline.length > 0 && <Note severity="warning">{t('These tablets are offline and do not get the file: {names}', { names: offline.map((d) => d.name).join(', ') })}</Note>}
        <Names tablets={tablets.filter((d) => d.online)} />
      </>
    ),
  };
}

function useScript(tablets) {
  const db = useDb();
  const [id, setId] = useState('');
  const script = db.scripts.find((s) => s.id === id);
  return {
    run: script && (async (d) => {
      const { code, output, timedOut } = await api('POST', `devices/${d.id}/script`, { scriptId: id });
      const text = [timedOut ? t('Stopped, because it took too long. A script in a profile gets 5 minutes.') : t('Exit code {code}', { code }), output.trim().split('\n').at(-1).slice(0, 200)].filter(Boolean).join(': ');
      if (code !== 0) throw new Error(text);
      return text;
    }),
    form: (
      <>
        <Field label={t('Script')} value={script ? id : ''} onChange={(e) => setId(e.target.value)} options={[['', t('Choose a script')], ...byName(db.scripts).map((s) => [s.id, s.name])]} />
        <Dim small>{t('Only on tablets that are online. Afterwards you see the last line that the script printed on each tablet.')}</Dim>
        <Names tablets={tablets} />
      </>
    ),
  };
}

const Names = ({ tablets }) => <Typography variant="body2" sx={{ overflowWrap: 'anywhere' }}>{t('Tablets: {names}', { names: tablets.map((d) => d.name).join(', ') || '-' })}</Typography>;

const KINDS = { rename: useRename, install: useInstall, uninstall: useUninstall, file: useFile, script: useScript };

/** Bulk action that needs more than one question. `ids` keeps the order in which the tablets were shown. Give it a new key per `kind`. */
export function BulkDialog({ kind, label, ids, onClose }) {
  const db = useDb();
  const [results, setResults] = useState(null);
  const [busy, setBusy] = useState(false);
  const tablets = ids.map((id) => db.devices.find((d) => d.id === id)).filter(Boolean);
  const { form, run, danger, limit = tablets.length } = KINDS[kind](tablets);

  const start = async (e) => {
    e.preventDefault();
    if (busy || !run) return;
    setBusy(true);
    const done = (await settle(tablets, limit, run)).map((r, i) => ({ id: tablets[i].id, name: tablets[i].name, failed: r.status === 'rejected', text: r.status === 'rejected' ? r.reason.message : r.value }));
    await reload().catch(() => {}); // the results matter more
    setBusy(false);
    if (kind === 'rename' && !done.some((r) => r.failed)) {
      toast(t('Done on {count} tablet(s)', { count: done.length }), 'success');
      return onClose();
    }
    setResults(done);
  };
  const failed = results?.filter((r) => r.failed).length;
  return (
    <Dialog open onClose={() => !busy && onClose()} fullWidth maxWidth="sm" aria-labelledby="bulk-title">
      <DialogTitle id="bulk-title">{label}</DialogTitle>
      <form onSubmit={start}>
        <DialogContent>
          <Page>
            {results ? (
              <>
                <Note severity={failed ? 'error' : 'success'}>{failed ? t('Failed on {count} of {total} tablets', { count: failed, total: results.length }) : t('Done on {count} tablet(s)', { count: results.length })}</Note>
                <DataTable sx={LIST} rows={[...results].sort((a, b) => b.failed - a.failed).map((r) => ({ key: r.id, cells: [r.name, <Typography variant="body2" color={r.failed ? 'error' : undefined}>{r.text}</Typography>] }))} />
              </>
            ) : form}
          </Page>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          {results ? <Button variant="contained" onClick={onClose}>{t('Close')}</Button> : (
            <>
              <Button variant="text" disabled={busy} onClick={onClose}>{t('Cancel')}</Button>
              <Button type="submit" variant="contained" color={danger ? 'error' : 'primary'} disabled={!run} loading={busy}>{label}</Button>
            </>
          )}
        </DialogActions>
      </form>
    </Dialog>
  );
}
