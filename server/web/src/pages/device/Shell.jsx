import { useState } from 'react';
import { Box } from '@mui/material';
import { api } from '../../api.js';
import { Field, Form, Page, Section, Submit } from '../../components/ui.jsx';
import { t } from '../../i18n.js';
import { byName, useDb } from '../../store.js';
import { ScriptField, ScriptResult } from '../Scripts.jsx';

/** Runs a script on this tablet and shows what it printed. */
export function Shell({ d }) {
  const { scripts } = useDb();
  const [id, setId] = useState('');
  const [text, setText] = useState('');
  const [result, setResult] = useState(null);
  const saved = scripts.find((s) => s.id === id);
  const choose = (e) => {
    setId(e.target.value);
    setText(scripts.find((s) => s.id === e.target.value)?.text || '');
  };
  const run = async () => {
    setResult(null);
    // By id if nothing was changed, so that the log can tell which script it was.
    setResult(await api('POST', `devices/${d.id}/script`, saved?.text === text ? { scriptId: id } : { text }));
  };
  return (
    <Page>
      <Section>
        <Form onSend={run}>
          {(busy) => (
            <Page>
              {scripts.length > 0 && <Field label={t('Start with')} value={saved ? id : ''} onChange={choose} options={[['', t('An empty script')], ...byName(scripts).map((s) => [s.id, s.name])]} />}
              <ScriptField value={text} onChange={(e) => setText(e.target.value)} required />
              <Box><Submit busy={busy} disabled={!d.online}>{t('Run')}</Submit></Box>
            </Page>
          )}
        </Form>
      </Section>
      {result && <Section title={t('Result')}><ScriptResult result={result} /></Section>}
    </Page>
  );
}
