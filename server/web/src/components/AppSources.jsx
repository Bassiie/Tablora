import { useState } from 'react';
import { Checkbox, CircularProgress } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import Refresh from '@mui/icons-material/Refresh';
import { api, confirmFirst, reload, useRun } from '../api.js';
import { msg, t, when } from '../i18n.js';
import { useDb } from '../store.js';
import { Collapsible } from './Collapsible.jsx';
import { Check, DataTable, Dim, Field, Fields, Form, IconAction, Page, Row, Section, Submit, useVersion } from './ui.jsx';

const FDROID = 'https://f-droid.org/repo';
const KINDS = { fdroid: msg('F-Droid repository'), github: msg('Releases on GitHub') };
const ABIS = [['arm64-v8a', msg('ARM, 64 bits (most tablets)')], ['armeabi-v7a', msg('ARM, 32 bits')], ['x86_64', msg('Intel, 64 bits')], ['x86', msg('Intel, 32 bits')]];

function NewSource({ onDone }) {
  const [kind, setKind] = useState('fdroid');
  const add = async (f) => {
    await confirmFirst();
    const text = (k) => f.get(k) ?? undefined;
    await api('POST', 'app-sources', { kind, url: text('url'), package: text('package'), abi: text('abi'), repo: text('repo'), file: text('file'), prerelease: f.has('prerelease'), hold: f.has('hold') });
    await reload();
    onDone();
  };
  return (
    <Collapsible title={t('Add source')}>
      <Form onSend={add} ok={t('Source added; the first version is being fetched')}>
        {(busy) => (
          <Page>
            <Fields>
              <Field label={t('Kind')} value={kind} onChange={(e) => setKind(e.target.value)} options={Object.entries(KINDS).map(([k, l]) => [k, t(l)])} />
              {kind === 'fdroid' ? [
                <Field key="url" label={t('Address of the repository')} name="url" type="url" defaultValue={FDROID} required />,
                <Field key="package" label={t('Package')} name="package" required placeholder="org.example.app" htmlInput={{ autoCapitalize: 'none', spellCheck: false }} />,
                <Field key="abi" label={t('Processor of the tablets')} name="abi" defaultValue={ABIS[0][0]} options={ABIS.map(([k, l]) => [k, t(l)])} help={t('For apps with a separate APK per processor')} />,
              ] : [
                <Field key="repo" label={t('Project')} name="repo" required placeholder="owner/name" htmlInput={{ autoCapitalize: 'none', spellCheck: false }} />,
                <Field key="file" label={t('Name of the file')} name="file" defaultValue="*.apk" required help={t('A * stands for any text. Exactly one file of a release has to fit.')} htmlInput={{ maxLength: 200, autoCapitalize: 'none', spellCheck: false }} />,
              ]}
            </Fields>
            <div>
              <Check label={t('Hold back new versions until an administrator releases them')} name="hold" defaultChecked help={t('Otherwise tablets install whatever the source publishes, if their profile has this app.')} />
              <Check label={t('Also test versions')} name="prerelease" />
            </div>
            <Row><Submit busy={busy}>{t('Add source')}</Submit></Row>
          </Page>
        )}
      </Form>
    </Collapsible>
  );
}

/** Where the server fetches new versions of apps by itself. */
export function AppSources() {
  const { appSources = [] } = useDb();
  const [version, renew] = useVersion();
  const [busy, run] = useRun();
  const hold = (s) => run(async () => { await confirmFirst(); await api('PATCH', `app-sources/${s.id}`, { hold: !s.hold }); await reload(); }, t('Saved'));
  const act = (method, s, path = '', body) => async () => { await api(method, `app-sources/${s.id}${path}`, body); await reload(); };
  return (
    <Section title={t('Automatic sources')}>
      <Dim small>{t('The server looks for new versions every day. The first version decides who signs the app; after that a version with another signature is refused. Only add sources that you trust.')}</Dim>
      {appSources.length > 0 && (
        <DataTable head={[t('App'), t('Source'), t('Newest version'), t('Last checked'), t('Hold back'), '']} rows={appSources.map((s) => ({
          key: s.id,
          cells: [
            s.package || t('Not known yet'),
            <span key="s" style={{ overflowWrap: 'anywhere' }}>{s.repo ? `GitHub: ${s.repo}` : s.url}{s.file && <Dim small>{s.file}</Dim>}</span>,
            s.versionName ? <>{s.versionName}<Dim small>{when(s.fetchedAt)}</Dim></> : '',
            <>{s.busy ? <Row><CircularProgress size={16} />{t('Busy')}</Row> : s.checkedAt && when(s.checkedAt)}{s.error && !s.busy && <Dim small color="error">{t(s.error.msg, s.error.params)}</Dim>}</>,
            <Checkbox key="h" size="small" checked={s.hold} disabled={busy} onChange={() => hold(s)} slotProps={{ input: { 'aria-label': `${t('Hold back')}: ${s.package || s.repo}` } }} sx={{ p: 0.5, ml: -0.5 }} />,
            <Row key="b" sx={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
              <IconAction icon={Refresh} label={t('Check now')} disabled={s.busy} onRun={act('POST', s, '/check')} />
              <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete this source? The versions that were fetched stay.')} onRun={act('DELETE', s)} />
            </Row>,
          ],
        }))} />
      )}
      <NewSource key={version} onDone={renew} />
    </Section>
  );
}
