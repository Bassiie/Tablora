import { Box } from '@mui/material';
import { t, when } from '../i18n.js';
import { toast } from '../store.js';
import { Dim, Field, Fields, FileButton } from './ui.jsx';

/** A file with a certificate as text: PEM as it is, or DER in base64. */
export async function readCertFile(f) {
  if (f.size > 100_000) return toast(t('This is not a valid certificate (PEM or DER)'), 'error');
  const raw = String.fromCharCode(...new Uint8Array(await f.arrayBuffer()));
  return raw.includes('BEGIN CERTIFICATE') ? raw : btoa(raw);
}

/** What the server needs of a network with a business login. */
export const enterpriseBody = ({ eap = 'peap', phase2 = 'mschapv2', identity = '', anonymous = '', domain = '', clientCert = '', ca }) => ({ eap, phase2, identity, anonymous, domain, clientCert, ca: ca && (ca.data ? { data: ca.data } : { id: ca.id }) });

/** The fields of a network with a business login (802.1X), under the line of the network. */
export function EnterpriseWifi({ w, onChange }) {
  const field = (k) => ({ value: w[k] ?? '', onChange: (e) => onChange({ [k]: e.target.value }) });
  const { eap = 'peap', phase2 = 'mschapv2' } = w;
  const tls = eap === 'tls';
  const choose = async ([f]) => {
    const data = await readCertFile(f);
    if (data) onChange({ ca: { data, name: f.name } });
  };
  return (
    <Box sx={{ pl: 2, borderLeft: 2, borderColor: 'divider' }}>
      <Fields>
        <Field label={t('Login method')} value={eap === 'ttls' ? `ttls ${phase2}` : eap} options={[['peap', 'PEAP (MSCHAPv2)'], ['ttls mschapv2', 'TTLS (MSCHAPv2)'], ['ttls pap', 'TTLS (PAP)'], ['tls', t('TLS, with a client certificate')]]}
          onChange={(e) => { const [method, inner] = e.target.value.split(' '); onChange({ eap: method, phase2: inner || 'mschapv2' }); }} />
        {tls && <Field label={t('Name of the client certificate')} {...field('clientCert')} required htmlInput={{ maxLength: 60 }} help={t('As under Client certificates, in a profile or on the page of the tablet')} />}
        <Field label={t('User name')} {...field('identity')} required={!tls} autoComplete="off" htmlInput={{ maxLength: 200 }} help={tls ? t('Empty uses the name in the certificate') : t('Write {name} for the name of the tablet')} />
        <Field label={t('Anonymous user name')} {...field('anonymous')} autoComplete="off" htmlInput={{ maxLength: 200 }} help={t('What others can see before the connection is encrypted; may be empty')} />
        <Field label={t('Name of the login server')} {...field('domain')} required placeholder="radius.example.com" htmlInput={{ maxLength: 253 }} help={t('As in the certificate of the RADIUS server; a domain such as example.com includes everything under it')} />
        <Box>
          <Dim small sx={{ mb: 0.5 }}>{t('CA certificate of the login server')}</Dim>
          <FileButton accept=".crt,.cer,.pem,.der" onFiles={choose}>{w.ca ? t('Replace') : t('Choose file')}</FileButton>
          {w.ca && <Dim small sx={{ overflowWrap: 'anywhere' }}>{w.ca.subject || w.ca.name}{w.ca.validTo && ` ${t('valid until {time}', { time: when(w.ca.validTo) })}`}</Dim>}
        </Box>
      </Fields>
    </Box>
  );
}
