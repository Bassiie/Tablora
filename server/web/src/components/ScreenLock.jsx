import { act } from '../api.js';
import { t } from '../i18n.js';
import { Dim, Field, Form, Note, Page, Row, RunButton, Section, Submit, useVersion } from './ui.jsx';

/** Locking a tablet, and for administrators its lock code. */
export function ScreenLock({ d, admin }) {
  const [version, renew] = useVersion();
  const { state: s, config: c } = d;
  const save = async (f) => {
    await act(d.id, 'lock.code', { code: f.get('lock-code') });
    renew();
  };
  return (
    <Section title={t('Screen lock')}>
      <Row><RunButton disabled={!d.online} ok={t('Locked')} onRun={() => act(d.id, 'lock')}>{t('Lock now')}</RunButton>{!s.lockSecure && <Dim small>{t('Without a lock code this only turns the screen off.')}</Dim>}</Row>
      {admin && (
        <>
          {s.lockSecure && s.lockToken === false && <Note>{t('This tablet has a lock code that was not set from here. Try to change it once, and enter the current code on the tablet; after that you can change or remove it from here.')}</Note>}
          {c?.kiosk ? <Dim small>{t('A tablet in kiosk mode cannot get a lock code: after a restart it would be unreachable until somebody enters the code.')}</Dim> : (
            <Form key={version} onSend={save} ok={t('The lock code was changed')}>
              {(busy) => (
                <Page>
                  <Field label={t('New lock code')} name="lock-code" type="password" autoComplete="new-password" required htmlInput={{ minLength: 4, maxLength: 16 }} help={t('Remember it well: Tablora does not store it. After a restart, the tablet is offline until somebody enters it.')} />
                  <Row><Submit busy={busy} disabled={!d.online}>{t('Set lock code')}</Submit></Row>
                </Page>
              )}
            </Form>
          )}
          {s.lockSecure && <Row><RunButton danger disabled={!d.online} confirm={t('Remove the lock code of {name}? Everybody can then use the tablet.', { name: d.name })} ok={t('The lock code was removed')} onRun={() => act(d.id, 'lock.clear')}>{t('Remove lock code')}</RunButton></Row>}
        </>
      )}
    </Section>
  );
}
