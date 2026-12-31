import { useState } from 'react';
import { Box, Button, FormControl, FormGroup, FormLabel, Link, Stack, Switch, Typography } from '@mui/material';
import ArrowUpward from '@mui/icons-material/ArrowUpward';
import Delete from '@mui/icons-material/Delete';
import { api, reload, useRun } from '../api.js';
import { Pick, useApps } from '../components/AppRules.jsx';
import { PickOne } from '../components/PickOne.jsx';
import { Check, DataTable, Dim, Field, Fields, Form, IconAction, Note, Page, PageTitle, Row, Section, Submit } from '../components/ui.jsx';
import { msg, t, weekday, when } from '../i18n.js';
import { byLabel, byName, go, groupNames, newId, useDb, useRoute } from '../store.js';
import { CROSSINGS, PROBLEMS, RESTART, STEPS, UNITS } from '../workflows.js';

const DAYS = [1, 2, 3, 4, 5, 6, 7];
const MAX = 10;
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const number = (v) => (String(v ?? '').trim() ? Number(v) : null);

/** The largest unit in which an interval is a whole number: [number, minutes in the unit]. */
const split = (every) => { const [unit] = UNITS.findLast(([n]) => every % n === 0); return [every / unit, unit]; };
const interval = (every) => {
  const [count, unit] = split(every);
  if (count === 1) return unit === 60 ? t('Every hour') : t('Every day');
  return unit === 1 ? t('Every {count} minutes', { count }) : unit === 60 ? t('Every {count} hours', { count }) : t('Every {count} days', { count });
};

/** The list of moments has one entry for a fixed time, an interval and a restart, and two for areas and every kind of problem. */
const moments = () => [['time', t('At a fixed time')], ['interval', t('Again and again, with a fixed interval')], ['restart', t(RESTART)], ...Object.entries(PROBLEMS).flatMap(([k, [start, end]]) => [[`${k} start`, t(start)], [`${k} end`, t(end)]]), ...Object.entries(CROSSINGS).map(([k, text]) => [`area ${k}`, t(text)])];
const areaName = (db, id) => db.areas.find((a) => a.id === id)?.name || '';
const moment = (db, { trigger: r }) => (r.type === 'time'
  ? t('{days} at {time}', { days: r.days.length === 7 ? t('Every day') : r.days.map((d) => weekday(d, 'short')).join(', '), time: r.at })
  : r.type === 'interval' ? interval(r.every) : r.type === 'restart' ? t(RESTART) : r.type === 'area' ? `${t(CROSSINGS[r.phase])}: ${areaName(db, r.area)}` : t(PROBLEMS[r.kind][r.phase === 'start' ? 0 : 1]));

/** Actions with a key, so that moving them keeps the fields right. `value` is a text while typing. */
const step = (a) => ({ key: newId(), type: 'message', text: '', top: false, value: '', profile: '', message: '', phone: '', alarm: false, package: '', ...a });

/** `tablets` are the ones that the workflow is for. */
function AppToStart({ value, onChange, tablets }) {
  const known = useApps(tablets.map((d) => d.id), []);
  const name = known.label(value);
  const refused = value ? byName(tablets.filter((d) => d.config?.kiosk && !d.config.allowedApps?.includes(value))).map((d) => d.name).join(', ') : '';
  return (
    <>
      <Row><Pick label={t('App')} value={value} onChange={(v) => onChange(v.trim())} options={known.apps} error={/^[\w.]+$/.test(value) ? '' : t('Choose an app')} helperText={name === value ? t('Choose from the list, or type the package name of the app.') : name} /></Row>
      {refused && <Note severity="warning">{t('These tablets are in kiosk mode and refuse this app: {names}. Add it to Apps in the kiosk, in the profile under Kiosk.', { names: refused })}</Note>}
    </>
  );
}

function Step({ a, i, last, tablets, onChange, onMove, onRemove }) {
  const db = useDb();
  const text = (name) => ({ value: a[name], onChange: (e) => onChange({ [name]: e.target.value }) });
  const check = (name) => ({ checked: a[name], onChange: (e) => onChange({ [name]: e.target.checked }) });
  return (
    <Box component="li" sx={{ border: 1, borderColor: 'divider', borderRadius: 1, p: 2, listStyle: 'none' }}>
      <Page>
        <Row sx={{ flexWrap: 'nowrap' }}>
          <PickOne label={t('Action {number}', { number: i + 1 })} hideLabel value={a.type} onChange={(type) => onChange({ type })} options={byLabel(Object.entries(STEPS).map(([k, s]) => [k, t(s.label)]))} />
          <IconAction icon={ArrowUpward} label={t('Move up')} disabled={!i} onClick={onMove} />
          <IconAction icon={Delete} label={t('Remove action')} disabled={!i && last} onClick={onRemove} />
        </Row>
        {['message', 'speak', 'alert'].includes(a.type) && <Field label={t('Text')} {...text('text')} required multiline maxRows={6} htmlInput={{ maxLength: 1000 }} />}
        {a.type === 'message' && <Check label={t('Show on top of everything')} help={t('Otherwise it is a normal notification. In a locked kiosk messages are always on top.')} {...check('top')} />}
        {a.type === 'alert' && <Dim small>{t('Goes by e-mail or webhook, whichever is on under Settings. The name of the tablet is added.')}</Dim>}
        {['volume', 'brightness'].includes(a.type) && <Field label={t('Level (%)')} {...text('value')} type="number" required htmlInput={{ min: 0, max: 100, step: 1 }} />}
        {['profileAdd', 'profileRemove'].includes(a.type) && (
          <Field label={t('Profile')} {...text('profile')} options={[['', t('Choose a profile')], ...byName(db.profiles).map((p) => [p.id, p.name])]}
            help={a.type === 'profileAdd' ? t('It gets the highest priority on the tablet. To undo this later, make a second workflow that removes the profile.') : t('The last profile of a tablet always stays.')} />
        )}
        {a.type === 'appOpen' && <AppToStart value={a.package} onChange={(v) => onChange({ package: v })} tablets={tablets} />}
        {a.type === 'lost' && (
          <>
            <Dim small>{t('Nobody can use the tablet until an administrator ends this on the page of the tablet.')}</Dim>
            <Field label={t('Message on the screen')} {...text('message')} multiline maxRows={6} htmlInput={{ maxLength: 1000 }} />
            <Field label={t('Phone number')} {...text('phone')} type="tel" htmlInput={{ maxLength: 40 }} />
            <Check label={t('Sound an alarm')} {...check('alarm')} />
          </>
        )}
      </Page>
    </Box>
  );
}

function WorkflowForm({ w }) {
  const db = useDb();
  const [at, setAt] = useState(!w ? 'offline start' : ['time', 'interval', 'restart'].includes(w.trigger.type) ? w.trigger.type : `${w.trigger.kind || 'area'} ${w.trigger.phase}`);
  const [area, setArea] = useState(w?.trigger.area || '');
  const [all, setAll] = useState(!w || w.groups === 'all');
  const [groups, setGroups] = useState(w && w.groups !== 'all' ? w.groups : []);
  const [steps, setSteps] = useState(() => (w?.actions || [{}]).map(step));
  const time = at === 'time', repeats = at === 'interval', restart = at === 'restart';
  const [count, unit] = split(w?.trigger.every ?? 60);
  const [kind, phase] = at.split(' ');
  const crossing = kind === 'area';
  const change = (key, patch) => setSteps((list) => list.map((a) => (a.key === key ? { ...a, ...patch } : a)));
  const up = (i) => setSteps((list) => list.with(i - 1, list[i]).with(i, list[i - 1]));

  const targets = db.devices.filter((d) => all || d.groups.some((g) => groups.includes(g)));
  const blind = time || repeats || restart ? [] : targets.filter((d) => (crossing ? !d.lost && !d.config?.locationEnabled : !d.config?.[PROBLEMS[kind][2]]));
  const where = crossing && db.areas.find((a) => a.id === area);
  const elsewhere = where && where.groups !== 'all' ? targets.filter((d) => !d.groups.some((g) => where.groups.includes(g))) : [];
  const names = (list) => byName(list).map((d) => d.name).join(', ');
  const loops = restart && steps.some((a) => a.type === 'reboot');
  const useless = at === 'offline start' ? [...new Set(steps.filter((a) => STEPS[a.type].online).map((a) => t(STEPS[a.type].label)))] : [];

  const save = async (f) => {
    const body = {
      name: f.get('workflow-name'), groups: all ? 'all' : groups,
      trigger: restart ? { type: 'restart' } : repeats ? { type: 'interval', every: number(f.get('count')) * Number(f.get('unit')) } : time ? { type: 'time', at: f.get('at'), days: f.getAll('day').map(Number), zone } : crossing ? { type: 'area', area, phase } : { type: 'problem', kind, phase },
      ...(!time && !repeats && { minutes: number(f.get('minutes')), cooldown: number(f.get('cooldown')) }),
      actions: steps.map(({ key, ...a }) => ({ ...a, value: number(a.value) })),
    };
    await api(w ? 'PATCH' : 'POST', w ? `workflows/${w.id}` : 'workflows', body);
    await reload();
    go('#/workflows');
  };
  return (
    <Page>
      <PageTitle>{w ? t('Edit workflow') : t('New workflow')}</PageTitle>
      <Form onSend={save} ok={t('Saved')}>
        {(busy) => (
          <Page>
            <Section>
              <Field label={t('Name')} name="workflow-name" required defaultValue={w?.name} htmlInput={{ maxLength: 60 }} />
            </Section>
            <Section title={t('When')}>
              <PickOne label={t('When this happens')} value={at} onChange={setAt} options={byLabel(moments())} />
              {repeats ? (
                <>
                  <Fields>
                    <Field label={t('Every')} name="count" type="number" required defaultValue={count} htmlInput={{ min: 1, max: 10080, step: 1 }} />
                    <Field label={t('Unit')} name="unit" defaultValue={unit} options={UNITS.map(([n, name]) => [n, t(name)])} />
                  </Fields>
                  <Dim small>{t('From 5 minutes to 7 days, counted from when you save or switch on the workflow. Tablets that are offline are skipped until the next time.')}</Dim>
                </>
              ) : time ? (
                <>
                  <Field label={t('Time')} name="at" type="time" required defaultValue={w?.trigger.at} help={t('Time zone: {zone}.', { zone })} sx={{ maxWidth: 300 }} />
                  <FormControl component="fieldset">
                    <FormLabel component="legend">{t('Days')}</FormLabel>
                    <FormGroup row>{DAYS.map((d) => <Check key={d} name="day" value={d} label={weekday(d)} defaultChecked={w?.trigger.days?.includes(d) ?? true} />)}</FormGroup>
                  </FormControl>
                </>
              ) : (
                <>
                  {crossing && (db.areas.length
                    ? <Field label={t('Area')} value={area} onChange={(e) => setArea(e.target.value)} options={[['', t('Choose an area')], ...byName(db.areas).map((a) => [a.id, a.name])]} />
                    : <Note severity="warning" action={<Button color="inherit" href="#/areas/new">{t('New area')}</Button>}>{t('There are no areas yet. Make one first.')}</Note>)}
                  {elsewhere.length > 0 && <Note severity="warning">{t('This area is not used for: {names}. Change the groups of the area or of this workflow.', { names: names(elsewhere) })}</Note>}
                  {blind.length > 0 && <Note severity="warning">{crossing
                    ? t('These tablets do not report their location: {names}. Turn it on in the profile or the tablet, under Location.', { names: names(blind) })
                    : t('Tablora does not watch for this on: {names}. Turn it on in the profile or the tablet, under Alerts.', { names: names(blind) })}</Note>}
                  {restart && <Dim small>{t('Runs as soon as the tablet is connected again after starting up, whoever or whatever restarted it.')}</Dim>}
                  {restart ? (
                    <Fields key="restart">
                      <Field label={t('Wait first (minutes)')} name="minutes" type="number" required defaultValue={w?.trigger.type === 'restart' ? w.minutes : 0} htmlInput={{ min: 0, max: 1440 }} help={t('Gives the tablet time to start its apps and page.')} />
                      <Field label={t('Rest period per tablet (minutes)')} name="cooldown" type="number" required defaultValue={w?.trigger.type === 'restart' ? w.cooldown : 5} htmlInput={{ min: 5, max: 10080 }} help={t('Another restart within this time after running does not count.')} />
                    </Fields>
                  ) : <Fields key="situation">
                    <Field label={t('Only if it stays that way for (minutes)')} name="minutes" type="number" required defaultValue={w?.minutes ?? 0} htmlInput={{ min: 0, max: 1440 }} help={crossing ? t('0 runs right away. With a longer time, nothing happens for a tablet that only passes by.') : t('0 runs right away. The limits under Alerts in the profile decide when a problem begins.')} />
                    <Field label={t('Rest period per tablet (minutes)')} name="cooldown" type="number" required defaultValue={w?.cooldown ?? 60} htmlInput={{ min: 5, max: 10080 }} help={t('After running, the workflow leaves the tablet alone for this long.')} />
                  </Fields>}
                </>
              )}
            </Section>
            <Section title={t('Which tablets')}>
              <Field label={t('Tablets')} hideLabel value={all ? 'all' : 'groups'} onChange={(e) => setAll(e.target.value === 'all')} options={[['all', t('All tablets, future ones included')], ['groups', t('Only tablets in these groups')]]} />
              {!all && (db.groups.length ? (
                <FormGroup>{byName(db.groups).map((g) => <Check key={g.id} label={g.name} checked={groups.includes(g.id)} onChange={(e) => setGroups(e.target.checked ? [...groups, g.id] : groups.filter((x) => x !== g.id))} />)}</FormGroup>
              ) : <Dim>{t('No groups yet.')}</Dim>)}
            </Section>
            <Section title={t('What to do')}>
              <Dim small>{t('The actions run from top to bottom. If one fails, the rest still runs.')}</Dim>
              {useless.length > 0 && <Note severity="warning">{t('A tablet that is offline cannot do this: {actions}', { actions: useless.join(', ') })}</Note>}
              {loops && <Note severity="warning">{t('A workflow that runs after a restart cannot restart the tablet, because that would never end')}</Note>}
              <Stack component="ol" spacing={2} sx={{ m: 0, p: 0 }}>
                {steps.map((a, i) => <Step key={a.key} a={a} i={i} last={steps.length === 1} tablets={targets} onChange={(p) => change(a.key, p)} onMove={() => up(i)} onRemove={() => setSteps((list) => list.filter((x) => x !== a))} />)}
              </Stack>
              <Box><Button disabled={steps.length >= MAX} onClick={() => setSteps((list) => [...list, step({})])}>{t('Add action')}</Button></Box>
            </Section>
            <Row><Submit busy={busy}>{t('Save')}</Submit><Button href="#/workflows">{t('Cancel')}</Button></Row>
          </Page>
        )}
      </Form>
    </Page>
  );
}

const RESULT = {
  busy: msg('Busy'), ok: msg('Succeeded'), queued: msg('Succeeded, part of it waits until the tablet is online'),
  failed: msg('Failed'), stopped: msg('Interrupted'), none: msg('There was no tablet to do this on'),
};

function LastRun({ last }) {
  if (!last) return <Dim small>{t('Never')}</Dim>;
  const { problem: p, names } = last;
  return (
    <>
      <Typography variant="body2">{when(last.at)}{names.length > 0 && `, ${names.length > 3 ? t('{count} tablets', { count: names.length }) : names.join(', ')}`}</Typography>
      <Typography variant="body2" color={['failed', 'stopped'].includes(last.state) ? 'error' : 'textSecondary'}>
        {t(RESULT[last.state])}{last.failed > 0 && names.length > 1 && ` (${t('{count} of {total} tablets', { count: last.failed, total: names.length })})`}
        {p && `: ${names.length > 1 ? `${p.name}, ` : ''}${t(p.$action)}. ${t(p.reason, p.params)}`}
      </Typography>
    </>
  );
}

/** Switches a workflow on or off right in the list. */
function OnOff({ w }) {
  const [busy, go] = useRun();
  const change = async (enabled) => { await api('PATCH', `workflows/${w.id}`, { enabled }); await reload(); };
  return <Switch checked={w.enabled} disabled={busy} slotProps={{ input: { 'aria-label': t('{name} is on', { name: w.name }) } }} onChange={(e) => { const on = e.target.checked; go(() => change(on)); }} />;
}

export function Workflows() {
  const db = useDb();
  const [, sel] = useRoute();
  const w = db.workflows.find((x) => x.id === sel);
  if (sel && (w || sel === 'new')) return <WorkflowForm key={sel} w={w} />;
  return (
    <Page>
      <PageTitle action={<Button variant="contained" href="#/workflows/new">{t('New workflow')}</Button>}>{t('Workflows')}</PageTitle>
      <Typography color="textSecondary">{t('A workflow does something by itself when something happens on a tablet, at a fixed time, or again and again.')}</Typography>
      <Section>
        {db.workflows.length ? (
          <DataTable top head={[t('On'), t('Name'), t('When'), t('What to do'), t('Last run'), '']} rows={byName(db.workflows).map((x) => ({
            key: x.id,
            cells: [
              <OnOff w={x} />,
              <><Link href={`#/workflows/${x.id}`}>{x.name}</Link><Dim small>{x.groups === 'all' ? t('All tablets') : groupNames(db, x.groups)}</Dim></>,
              <>{moment(db, x)}{x.minutes > 0 && <Dim small>{t('After {count} minutes', { count: x.minutes })}</Dim>}</>,
              x.actions.map((a) => t(STEPS[a.type].label)).join(', '),
              <LastRun last={x.last} />,
              <IconAction icon={Delete} danger label={t('Delete')} confirm={t('Delete the workflow {name}?', { name: x.name })} onRun={async () => { await api('DELETE', `workflows/${x.id}`); await reload(); }} />,
            ],
          }))} />
        ) : <Dim>{t('No workflows yet.')}</Dim>}
      </Section>
    </Page>
  );
}
