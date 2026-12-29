import { Box, Button, Link, Typography } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { Code, DataTable, Dim, Field, Form, IconAction, Note, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { t, when } from '../i18n.js';
import { byName, go, useDb, useRoute } from '../store.js';

/** Field for the text of a script; Tab still goes to the next field. */
export const ScriptField = (props) => (
  <Field label={t('Script')} multiline minRows={8} maxRows={24} placeholder={'getprop ro.product.model\ndf -h /sdcard'} help={t('Runs with sh, with the rights of the Tablora app: no root, and not those of adb. It starts in the shared storage.')}
    htmlInput={{ maxLength: 65536, spellCheck: false, autoCapitalize: 'none', autoComplete: 'off', style: { fontFamily: 'monospace', fontSize: 13 } }} {...props} />
);

/** What a script did, as the server gives it: { code, output, timedOut }. */
export function ScriptResult({ result: { code, output, timedOut } }) {
  const text = timedOut ? t('Stopped, because it took too long. A script in a profile gets 5 minutes.') : t('Exit code {code}', { code });
  return (
    <Page>
      <Note severity={code === 0 ? 'success' : 'error'}>{text}</Note>
      {output.trim() ? <Code sx={{ maxHeight: '50vh', overflowY: 'auto', fontFamily: 'monospace' }}>{output}</Code> : <Dim small>{t('The script printed nothing.')}</Dim>}
    </Page>
  );
}

function ScriptForm({ s }) {
  const save = async (f) => {
    await api(s ? 'PATCH' : 'POST', s ? `scripts/${s.id}` : 'scripts', { name: f.get('script-name'), text: f.get('text') });
    await reload();
    go('#/scripts');
  };
  return (
    <Page>
      <PageTitle>{s ? t('Edit script') : t('New script')}</PageTitle>
      <Section>
        <Form onSend={save} ok={t('Saved')}>
          {(busy) => (
            <Page>
              <Field label={t('Name')} name="script-name" required defaultValue={s?.name} htmlInput={{ maxLength: 60 }} />
              <ScriptField name="text" required defaultValue={s?.text} />
              <Dim small>{t('Do not put passwords in a script: administrators can read it, and it is in backups.')}</Dim>
              <Row><Submit busy={busy}>{t('Save')}</Submit><Button href="#/scripts">{t('Cancel')}</Button></Row>
            </Page>
          )}
        </Form>
      </Section>
    </Page>
  );
}

export function Scripts() {
  const db = useDb();
  const [, sel] = useRoute();
  const s = db.scripts.find((x) => x.id === sel);
  if (sel && (s || sel === 'new')) return <ScriptForm key={sel} s={s} />;
  const usedBy = (x) => db.profiles.filter((p) => p.scripts.some((r) => r.scriptId === x.id)).map((p) => p.name).join(', ');
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/scripts/new">{t('New script')}</Button>}>{t('Scripts')}</PageTitle>
      <Typography color="textSecondary">{t('Shell scripts for tablets. Run them by hand on the page of a tablet or for a selection of tablets, or add them to a profile.')}</Typography>
      <Section>
        {db.scripts.length ? (
          <DataTable head={[t('Name'), t('Used by'), t('Changed'), '']} rows={byName(db.scripts).map((x) => ({
            key: x.id,
            cells: [<Link href={`#/scripts/${x.id}`}>{x.name}</Link>, usedBy(x), when(x.changedAt),
              <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete the script {name}?', { name: x.name })} onRun={async () => { await api('DELETE', `scripts/${x.id}`); await reload(); }} />],
          }))} />
        ) : <Dim>{t('No scripts yet.')}</Dim>}
      </Section>
    </Page>
  );
}
