import { api, reload } from '../../api.js';
import { Check, Dim, Field, Form, Note, Page, Row, RunButton, Section, Submit } from '../../components/ui.jsx';
import { t, when } from '../../i18n.js';
import { ask, toast } from '../../store.js';

function status({ lost, state }) {
  if (lost.supported === false) return t('Lost mode was requested, but the MDM app on this tablet is too old for it. Update the app.');
  if (!lost.confirmed) return t('Lost mode was requested. The tablet follows once it has a connection.');
  return state.locked ? t('Lost mode is on: the tablet is locked.') : t('Lost mode is on, but Android has not locked the screen.');
}

/** What everyone who sees this tablet has to know. */
export const LostNotes = ({ d }) => (
  <>
    {d.lost && <Note severity="error">{status(d)} {t('Requested by {name}, {time}', { name: d.lost.by, time: when(d.lost.since) })}</Note>}
    {d.online && d.lost?.confirmed && d.lost.alarm && !d.state.lostAlarm && <Note severity="warning">{t('The alarm is not sounding.')}</Note>}
    {d.lostEnding && <Note severity="warning">{t('Lost mode has ended, but the tablet stays locked until it has a connection.')}</Note>}
  </>
);

/** For administrators only. */
export function Lost({ d }) {
  const { lost } = d;
  const save = async (f) => {
    if (!lost && !(await ask(t('Mark {name} as lost? Nobody can use the tablet until an administrator ends this.', { name: d.name }), { action: t('Turn on lost mode'), danger: true }))) return;
    await api('PUT', `devices/${d.id}/lost`, { message: f.get('message'), phone: f.get('phone'), alarm: f.has('alarm') });
    toast(d.online ? t('Saved') : t('Saved, will be applied once the tablet is online'), 'success');
    await reload();
  };
  return (
    <Section title={t('Lost mode')}>
      <Dim small>{t('Locks a lost or stolen tablet with a message. The PIN does not work then. A tablet without a connection locks once it connects.')} {t('It also reports its location as long as it is lost, even if that is off in the settings.')}</Dim>
      <Form onSend={save}>
        {(busy) => (
          <Page>
            <Field label={t('Message on the screen')} name="message" defaultValue={lost?.message} multiline maxRows={6} htmlInput={{ maxLength: 1000 }} />
            <Field label={t('Phone number')} name="phone" type="tel" defaultValue={lost?.phone} htmlInput={{ maxLength: 40 }} />
            <Check label={t('Sound an alarm')} name="alarm" defaultChecked={lost?.alarm} />
            <Row>
              <Submit busy={busy} color={lost ? 'primary' : 'error'}>{lost ? t('Save') : t('Turn on lost mode')}</Submit>
              {lost && <RunButton confirm={t('End lost mode? The tablet can then be used as before.')} ok={t('Lost mode has ended')} onRun={async () => { await api('DELETE', `devices/${d.id}/lost`); await reload(); }}>{t('End lost mode')}</RunButton>}
            </Row>
          </Page>
        )}
      </Form>
    </Section>
  );
}
