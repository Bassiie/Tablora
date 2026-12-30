import { Box, Button } from '@mui/material';
import Delete from '@mui/icons-material/Delete';
import { msg, t } from '../i18n.js';
import { PickMany } from './PickMany.jsx';
import { Dim, Field, Fields, IconAction, Page, Row } from './ui.jsx';

const TYPES = { default: msg('Internet'), mms: 'MMS', supl: msg('Positioning (SUPL)'), dun: msg('Hotspot (DUN)'), ims: msg('Calls over the mobile network (IMS)'), xcap: msg('Call settings (XCAP)'), ia: msg('Signing up to the network (IA)') };
const PROTOCOLS = [['ipv4v6', 'IPv4/IPv6'], ['ip', 'IPv4'], ['ipv6', 'IPv6']];
const AUTH = { none: msg('None'), pap: 'PAP', chap: 'CHAP', papchap: msg('PAP or CHAP') };

/** The APNs of a profile, see `apns.js` on the server. */
export function Apns({ apns }) {
  const grow = { flex: '1 1 180px', width: 'auto' };
  return (
    <>
      <Dim small>{t('Only for tablets with a SIM card. As soon as there is one for the SIM card, Android uses only these and no others. If the server cannot be reached with them over mobile data, the tablet goes back to what worked.')}</Dim>
      {apns.rows.map((a) => {
        const field = (k, max = 100) => ({ value: a[k] ?? '', onChange: (e) => apns.change(a.key, { [k]: e.target.value }), htmlInput: { maxLength: max }, autoComplete: 'off' });
        const choice = (k) => ({ value: a[k], onChange: (e) => apns.change(a.key, { [k]: e.target.value }) });
        const portOf = (k) => ({ ...field(k), type: 'number', htmlInput: { min: 1, max: 65535 } });
        const mms = a.types.includes('mms');
        return (
          <Page key={a.key}>
            <Row><Field sx={grow} label={t('Name')} hideLabel placeholder={t('Name')} {...field('name', 60)} required /><IconAction icon={Delete} danger label={t('Delete')} onClick={() => apns.remove(a.key)} /></Row>
            <Box sx={{ pl: 2, borderLeft: 2, borderColor: 'divider' }}>
              <Fields>
                <Field label="APN" {...field('apn')} required placeholder="internet.example.com" />
                <Field label={t('MCC, the country')} {...field('mcc', 3)} required placeholder="204" help={t('The first 3 digits of the number of the SIM card (IMSI)')} />
                <Field label={t('MNC, the provider')} {...field('mnc', 3)} required placeholder="04" help={t('The 2 or 3 digits after that; 04 is something else than 4')} />
                <PickMany label={t('What it is for')} options={Object.entries(TYPES).map(([id, name]) => ({ id, name: t(name) }))} value={a.types} onChange={(types) => apns.change(a.key, { types })} />
                <Field label={t('Protocol')} {...choice('protocol')} options={PROTOCOLS} />
                <Field label={t('Protocol while roaming')} {...choice('roaming')} options={PROTOCOLS} />
                <Field label={t('Login')} {...choice('auth')} options={Object.entries(AUTH).map(([k, l]) => [k, t(l)])} />
                {a.auth !== 'none' && <Field label={t('User name')} {...field('user')} />}
                {a.auth !== 'none' && <Field label={t('Password')} {...field('password')} type="password" autoComplete="new-password" placeholder={a.passwordSet ? t('Set; leave empty to keep it') : ''} />}
                <Field label={t('Proxy')} {...field('proxy', 253)} help={t('Usually empty')} />
                {a.proxy && <Field label={t('Port of the proxy')} {...portOf('proxyPort')} />}
                {mms && <Field label="MMSC" {...field('mmsc', 500)} placeholder="http://mms.example.com" />}
                {mms && <Field label={t('MMS proxy')} {...field('mmsProxy', 253)} />}
                {mms && a.mmsProxy && <Field label={t('Port of the MMS proxy')} {...portOf('mmsPort')} />}
              </Fields>
            </Box>
          </Page>
        );
      })}
      <Box><Button onClick={() => apns.add({ name: '', apn: '', mcc: '', mnc: '', types: ['default'], protocol: 'ipv4v6', roaming: 'ipv4v6', auth: 'none' })}>{t('Add APN')}</Button></Box>
    </>
  );
}
