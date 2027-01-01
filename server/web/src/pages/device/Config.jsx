import { useState } from 'react';
import { Box, FormGroup, Link, Typography } from '@mui/material';
import { act, api, reload, run, useRun } from '../../api.js';
import { TabletCerts } from '../../components/ClientCerts.jsx';
import { Collapsible } from '../../components/Collapsible.jsx';
import { ConfigFields, defaults, useConfig } from '../../components/ConfigFields.jsx';
import { groupLabel } from '../../components/GroupRules.jsx';
import { OldApp } from '../../components/OldApp.jsx';
import { ProfilePicker } from '../../components/ProfilePicker.jsx';
import { Check, Dim, Field, Fields, Form, Note, Page, Row, RunButton, Section, StickyBar, Submit, useVersion } from '../../components/ui.jsx';
import { t } from '../../i18n.js';
import { askText, byName, go, may, profileNames, toast, useDb } from '../../store.js';

function ConfigForm({ d, onSaved }) {
  const db = useDb();
  const { schema } = db;
  const [start] = useState(d.config); // live updates do not change what this form started with
  const form = useConfig(schema, start);
  const [before] = useState(form.read);
  const [ids, setIds] = useState(d.profileIds);
  const [self] = useState([d.id]);
  const base = { ...defaults(schema), ...d.base };
  // Settings where the order of the profiles matters.
  const value = (id, k) => JSON.stringify(db.profiles.find((p) => p.id === id)?.config?.[k]);
  const clash = schema.filter((f) => !Array.isArray(f.def) && new Set(d.from[f.key]?.map((id) => value(id, f.key))).size > 1);
  const own = Object.keys(d.overrides).length;
  const oldApp = d.info.versionCode && !d.info.features?.includes('network') && schema.some((f) => f.group === 'Network' && JSON.stringify(d.config[f.key]) !== JSON.stringify(f.def));
  // A generated PIN is not a deviation.
  const shown = Object.hasOwn(d.overrides, 'pin') ? base : { ...base, pin: d.config.pin };

  const changeProfiles = (profileIds) => {
    setIds(profileIds);
    run(async () => {
      try {
        await api('PATCH', `devices/${d.id}`, { profileIds });
      } finally {
        await reload(); // also after a refusal, to show the real list again
        onSaved();
      }
    }, t('Profiles changed'));
  };
  const save = async (f) => {
    // Send changed fields only, so simultaneous changes by someone else are kept.
    const config = Object.fromEntries(Object.entries(form.read()).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k])));
    await api('PATCH', `devices/${d.id}`, { name: f.get('tablet-name'), config });
    await reload();
    onSaved();
  };
  const follow = async () => {
    await api('PATCH', `devices/${d.id}`, { config: base });
    await reload();
    onSaved();
  };
  return (
    <Form onSend={save} ok={d.online ? t('Saved') : t('Saved, will be applied once the tablet is online')}>
      {(busy) => (
        <Page>
          <OldApp devices={[d]} />
          <Section>
            <Fields>
              <Field label={t('Name')} name="tablet-name" defaultValue={d.name} required htmlInput={{ maxLength: 60 }} />
              <ProfilePicker ids={ids} onChange={changeProfiles} d={d} />
            </Fields>
            {clash.length > 0 && (
              <div>
                <Collapsible title={t('{count} setting(s) differ between the profiles', { count: clash.length })}>
                  <div>{clash.map((f) => <Typography key={f.key} variant="body2">{t(f.label)}: {profileNames(db, d.from[f.key])}</Typography>)}</div>
                </Collapsible>
              </div>
            )}
            <Dim small>{own ? t('{count} setting(s) differ from the profiles.', { count: own }) : t('This tablet follows its profiles.')} {t('Changes below apply to this tablet only.')}</Dim>
            {oldApp && <Note severity="warning">{t('The MDM app is too old for the settings under Network. Update the app.')}</Note>}
          </Section>
          <Box><ConfigFields form={form} base={shown} from={d.from} tablets={self} /></Box>
          <StickyBar>
            <Submit busy={busy}>{t('Save')}</Submit>
            {own > 0 && <RunButton confirm={t('Drop all deviations of this tablet? This includes a PIN of its own if a profile sets one.')} ok={t('The tablet follows its profiles')} onRun={follow}>{t('Return everything to the profiles')}</RunButton>}
          </StickyBar>
        </Page>
      )}
    </Form>
  );
}

/** Saved right away, like the profiles. Only for who manages groups, because a group can give users access. */
function Groups({ d }) {
  const db = useDb();
  const [busy, start] = useRun();
  const change = (id, on) => start(() => api('PUT', `devices/${d.id}/groups`, { groups: on ? [...d.groups, id] : d.groups.filter((x) => x !== id) }), t('Groups changed'));
  return (
    <Section title={t('Groups')}>
      <Dim small>{t('Users with access to a group get access to all tablets in it.')} <Link href="#/groups">{t('Manage groups')}</Link></Dim>
      {db.groups.length > 0 && <FormGroup row>{byName(db.groups).map((g) => <Check key={g.id} label={groupLabel(g)} checked={d.groups.includes(g.id)} disabled={busy || !!g.rules} onChange={(e) => change(g.id, e.target.checked)} />)}</FormGroup>}
    </Section>
  );
}

const Management = ({ d, admin, manager }) => {
  const line = (button, help) => <Row>{button}{help && <Dim small>{help}</Dim>}</Row>;
  const wipe = async () => {
    const typed = await askText(t('Everything on this tablet will be erased permanently. Type "{name}" to confirm.', { name: d.name }), { action: t('Factory reset'), danger: true });
    if (typed === null) return;
    if (typed !== d.name) return toast(t('The name does not match; nothing was erased'), 'warning');
    await run(async () => {
      const { queued } = await act(d.id, 'wipe');
      return queued && { queued: t('The tablet has not confirmed the factory reset yet. It stays in the queue, without an end date, until the tablet is erased or you cancel it.') };
    }, t('The tablet confirmed the factory reset'));
  };
  return (
    <Section title={t('Management')}>
      {line(<RunButton confirm={t('Clear cookies and website data on the tablet?')} ok={t('Cleared')} onRun={() => act(d.id, 'clearWebData')}>{t('Clear website data')}</RunButton>, t('You then have to log in to Home Assistant again.'))}
      {admin && line(<RunButton danger confirm={t('Give up Device Owner? Kiosk mode and silent updates will stop.')} ok={t('Device Owner was given up')} onRun={() => act(d.id, 'releaseOwner')}>{t('Give up Device Owner')}</RunButton>, t('After this you can simply uninstall the app. Undoing it requires setting up again.'))}
      {manager && line(<RunButton danger confirm={d.queue.some((q) => q.action === 'wipe' && !q.confirmedAt) ? t('The factory reset of {name} is still waiting. If you remove the tablet now, it will not be erased anymore, unless that already happened. Remove it anyway?', { name: d.name }) : t('Remove {name} from Tablora? The app stays on the tablet.', { name: d.name })} onRun={async () => { await api('DELETE', `devices/${d.id}`); go('#/'); }}>{t('Remove tablet from Tablora')}</RunButton>)}
      {admin && line(<RunButton danger onRun={wipe}>{t('Factory reset')}</RunButton>, t('Erases everything on the tablet, or as soon as it connects if it is offline. Afterwards you can set it up again with a QR code.'))}
    </Section>
  );
};

export function Config({ d }) {
  const db = useDb();
  const [version, renew] = useVersion();
  return <><ConfigForm key={version} d={d} onSaved={renew} /><TabletCerts d={d} />{may(db, 'manage') && <Groups d={d} />}<Management d={d} admin={db.me.admin} manager={may(db, 'manage')} /></>;
}
