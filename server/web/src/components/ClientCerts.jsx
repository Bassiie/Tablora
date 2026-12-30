import { useState } from 'react';
import { Box } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { api, reload } from '../api.js';
import { t, when } from '../i18n.js';
import { toast } from '../store.js';
import { Check, Dim, Field, Fields, FileButton, Form, IconAction, Page, Row, Section, Submit } from './ui.jsx';

const SOON = 30 * 86400_000;
const TYPES = '.p12,.pfx,.pem,.crt,.cer,.key';
const APPS = { label: () => t('Also for apps'), help: () => t('Apps on the tablet that ask for a certificate then get this one, without a question') };

/** One PKCS#12 file, or the certificate and the key as PEM files. */
async function readFiles(files) {
  if (files.some((f) => f.size > 100_000)) return toast(t('This is not a valid certificate with a private key (PKCS#12 or PEM)'), 'error');
  const all = await Promise.all(files.map(async (f) => String.fromCharCode(...new Uint8Array(await f.arrayBuffer()))));
  return { file: files.map((f) => f.name).join(', '), data: all.every((x) => x.includes('-----BEGIN ')) ? all.join('\n') : btoa(all[0]) };
}

const Validity = ({ validTo }) => <Dim small component="span" color={validTo - Date.now() < SOON ? 'error' : 'textSecondary'}> {t('valid until {time}', { time: when(validTo) })}</Dim>;
const password = () => ({ label: t('Password of the file'), type: 'password', autoComplete: 'new-password' });

/** The module of a profile. */
export function ClientCerts({ certs }) {
  const add = async (files) => {
    const read = await readFiles(files);
    if (read) certs.add({ name: '', password: '', apps: false, ...read });
  };
  return (
    <>
      <Dim small>{t('With these a tablet shows who it is. All tablets with this profile get the same one; to give each tablet its own, add it under Settings on the page of the tablet, with the same name.')}</Dim>
      {certs.rows.map((c) => {
        const set = (k) => (e) => certs.change(c.key, { [k]: e.target.value });
        return (
          <Box key={c.key}>
            <Row between><Box sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{c.subject || c.file}{c.validTo && <Validity validTo={c.validTo} />}</Box><IconAction icon={Delete} danger label={t('Delete')} onClick={() => certs.remove(c.key)} /></Row>
            <Fields>
              <Field label={t('Name')} value={c.name} onChange={set('name')} required htmlInput={{ maxLength: 60 }} />
              {c.data && <Field {...password()} value={c.password} onChange={set('password')} />}
              <Check label={APPS.label()} help={APPS.help()} checked={!!c.apps} onChange={(e) => certs.change(c.key, { apps: e.target.checked })} />
            </Fields>
          </Box>
        );
      })}
      <Box><FileButton accept={TYPES} multiple onFiles={add}>{t('Add certificate')}</FileButton></Box>
      <Dim small>{t('A .p12 or .pfx file, or the certificate and its key as PEM files, chosen together.')}</Dim>
    </>
  );
}

/** On the page of a tablet, for its own certificates. */
export function TabletCerts({ d }) {
  const [chosen, setChosen] = useState(null);
  const [name, setName] = useState(null);
  const missing = d.clientCerts.find((c) => c.missing)?.name;
  const save = async (f) => {
    await api('PUT', `devices/${d.id}/certificates`, { name: f.get('cert-name'), data: chosen.data, password: f.get('cert-password'), apps: f.has('cert-apps') });
    setChosen(null);
    setName(null);
    toast(d.online ? t('Saved') : t('Saved, will be applied once the tablet is online'), 'success');
    await reload();
  };
  const remove = async (c) => {
    await api('DELETE', `devices/${d.id}/certificates/${encodeURIComponent(c.name)}`);
    await reload();
  };
  return (
    <Section title={t('Client certificates')}>
      <Dim small>{t('With its own certificate this tablet can log in to wifi or to a server. It goes before a certificate with the same name in a profile.')}</Dim>
      {d.clientCerts.map((c) => (
        <Row key={c.name} between>
          <Box sx={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>
            {c.name}: {c.missing ? <Dim small component="span" color="error">{t('A wifi network needs this certificate, but the tablet does not have it')}</Dim>
              : <>{c.subject}<Validity validTo={c.validTo} />{!c.own && <Dim small component="span"> ({t('from a profile')})</Dim>}</>}
          </Box>
          {c.own && <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Remove client certificate {name} from this tablet? A wifi network that needs it stops working.', { name: c.name })} onRun={() => remove(c)} />}
        </Row>
      ))}
      <Form onSend={save}>
        {(busy) => (
          <Page>
            {chosen && (
              <Fields>
                <Field label={t('Name')} name="cert-name" value={name ?? missing ?? ''} onChange={(e) => setName(e.target.value)} required htmlInput={{ maxLength: 60 }} help={t('The name that the wifi network in the profile asks for')} />
                <Field {...password()} name="cert-password" />
                <Check label={APPS.label()} help={APPS.help()} name="cert-apps" />
              </Fields>
            )}
            <Row>
              <FileButton accept={TYPES} multiple onFiles={async (files) => { const read = await readFiles(files); if (read) setChosen(read); }}>{chosen ? chosen.file : t('Add certificate')}</FileButton>
              {chosen && <Submit busy={busy}>{t('Save')}</Submit>}
            </Row>
            <Dim small>{t('A .p12 or .pfx file, or the certificate and its key as PEM files, chosen together.')}</Dim>
          </Page>
        )}
      </Form>
    </Section>
  );
}
