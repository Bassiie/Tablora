import { memo, useCallback, useState } from 'react';
import { Box, InputAdornment } from '@mui/material';
import { t } from '../i18n.js';
import { byName, getState, profileNames, sortBy, useStore } from '../store.js';
import { AndroidSettings } from './AndroidSettings.jsx';
import { AppPermissions, AppSettings } from './AppRules.jsx';
import { Collapsible } from './Collapsible.jsx';
import { Check, Field, Fields } from './ui.jsx';

/** Forms for tablet settings, built from the schema of the server. */
const COMMA = ['hosts', 'packages', 'wildcards', 'accounts'];
const LINES = ['links', 'ssids', 'rules'];
/** Fields with a form of their own; their value is a list of rules. */
const RULES = { appPermissions: AppPermissions, appSettings: AppSettings, androidSettings: AndroidSettings };
const asIs = (f) => f.type === 'bool' || !!RULES[f.type];
const toText = (f, v) => (asIs(f) ? v : LINES.includes(f.type) ? v.join('\n') : COMMA.includes(f.type) ? v.join(', ') : String(v));
const fromText = (f, v) => (asIs(f) ? v : f.type === 'int' ? Number(v)
  : LINES.includes(f.type) ? v.split('\n').map((x) => (f.type === 'rules' ? x.trim().replace(/^https?:\/\//i, '') : x.trim())).filter(Boolean)
    : COMMA.includes(f.type) ? v.split(/[\s,]+/).filter(Boolean) : v.trim());
export const defaults = (schema) => Object.fromEntries(schema.map((f) => [f.key, f.def]));

/** State of the form of a tablet, where every setting has a value. `read` gives the values. */
export function useConfig(schema, values) {
  const [texts, setTexts] = useState(() => Object.fromEntries(schema.map((f) => [f.key, toText(f, values[f.key])])));
  const change = useCallback((f, v) => setTexts((x) => ({ ...x, [f.key]: v })), []);
  const read = () => Object.fromEntries(schema.map((f) => [f.key, fromText(f, texts[f.key])]));
  return { schema, texts, change, read };
}

const blank = (f) => (RULES[f.type] ? [] : '');
const isBlank = (v) => (Array.isArray(v) ? !v.length : typeof v === 'string' && !v.trim());

/**
 * State of the form of a profile. An empty field is not part of the profile, so it is left to the other profiles of a tablet or to the default.
 * `set` holds the settings that the profile has now. Some older profiles set a text to empty on purpose: `empty` tells which, until the field changes.
 */
export function useProfileConfig(schema, set) {
  const [texts, setTexts] = useState(() => Object.fromEntries(schema.map((f) => [f.key, Object.hasOwn(set, f.key) ? toText(f, set[f.key]) : blank(f)])));
  const [empty, setEmpty] = useState(() => Object.fromEntries(schema.filter((f) => set[f.key] === '').map((f) => [f.key, true])));
  const change = useCallback((f, v) => {
    setTexts((x) => ({ ...x, [f.key]: v }));
    setEmpty((x) => ({ ...x, [f.key]: false }));
  }, []);
  const clear = (fields) => fields.forEach((f) => change(f, blank(f)));
  const isSet = (f) => !!empty[f.key] || !isBlank(texts[f.key]);
  /** null takes a setting out of the profile. */
  const read = () => Object.fromEntries(schema.map((f) => [f.key, isSet(f) ? fromText(f, texts[f.key]) : null]));
  return { texts, empty, change, clear, isSet, read };
}

/** Text field, because empty has a meaning too, with a colour picker next to it. */
const ColorField = ({ value, onChange, ...props }) => (
  <Field value={value} onChange={onChange} placeholder="#1A2B3C" htmlInput={{ pattern: '#[0-9A-Fa-f]{6}' }} end={(
    <InputAdornment position="end"><input type="color" aria-label={props.label} value={/^#[0-9a-f]{6}$/i.test(value) ? value : '#121615'} onChange={onChange} style={{ width: 32, height: 28, padding: 0, border: 0, background: 'none', cursor: 'pointer' }} /></InputAdornment>
  )} {...props} />
);

/** The default of a setting as text, or nothing if that is simply empty. */
const standard = (f) => (f.type === 'bool' ? (f.def ? t('Yes') : t('No')) : f.type === 'choice' ? t(f.options[f.def]) : Array.isArray(f.def) ? '' : String(f.def));

/** Drawn again only if something of this field changes; `language` is there for that reason. With `optional` the field can be left empty, for a profile. */
const ConfigField = memo(function ConfigField({ f, text, optional, empty, origin, differs, change, language, tablets }) {
  const { db } = getState();
  const uploaded = f.key === 'requiredApps' ? [...new Set(db.releases.map((r) => r.package))].filter((p) => p !== db.agentPackage) : [];
  const def = optional ? standard(f) : '';
  const none = def ? t('Not set (default: {value})', { value: def }) : t('Not set');
  const images = f.type === 'image' && [['', optional ? none : t('None')], ...byName(db.images).map((x) => [x.id, x.name]), ...(text && !db.images.some((x) => x.id === text) ? [[text, text]] : [])];
  const help = [f.help && t(f.help).replace(/\.$/, ''), images && !db.images.length && t('Upload an image under Updates & apps first'), uploaded.length && t('Uploaded: {names}', { names: uploaded.join(', ') }), origin && t('Set by: {names}', { names: origin }), differs && t('Differs from the profiles'), empty && t('This profile sets it to empty'), f.type === 'time' && def && t('Default: {value}', { value: def })].filter(Boolean).join('. ');
  const common = { label: t(f.label), help, name: f.key };
  const htmlInput = { int: { min: f.min, max: f.max }, monthday: { pattern: '[0-9]{2}-[0-9]{2}' }, pin: { inputMode: 'numeric', pattern: '[0-9]{4,12}' } }[f.type];
  const onChange = (e) => change(f, e.target.value);
  const Rules = RULES[f.type];
  return (
    <Box sx={Rules && { gridColumn: '1 / -1' }}>
      {Rules ? <Rules label={common.label} help={help} value={text} onChange={(v) => change(f, v)} tablets={tablets} />
        : f.type === 'bool' && optional ? <Field {...common} value={String(text)} onChange={(e) => change(f, e.target.value && e.target.value === 'true')} options={[['', none], ['true', t('Yes')], ['false', t('No')]]} />
          : f.type === 'bool' ? <Check {...common} checked={text} onChange={(e) => change(f, e.target.checked)} />
            : f.type === 'choice' ? <Field {...common} value={text} onChange={onChange} options={[...(optional ? [['', none]] : []), ...Object.entries(f.options).map(([k, l]) => [k, t(l)])]} />
              : images ? <Field {...common} value={text} onChange={onChange} options={images} />
                : f.type === 'color' ? <ColorField {...common} value={text} onChange={onChange} />
                  : (
                    <Field {...common} value={text} onChange={onChange} htmlInput={htmlInput} type={{ int: 'number', url: 'url', time: 'time' }[f.type] || 'text'}
                      required={!optional && (f.type === 'int' || !!f.required)} placeholder={f.type === 'monthday' ? '12-15' : def ? t('Default: {value}', { value: def }) : undefined} {...(LINES.includes(f.type) && { multiline: true, minRows: 3 })} />
                  )}
    </Box>
  );
});

const NONE = [];
export const hasRules = (fields) => fields.some((f) => RULES[f.type]);

/** The fields of one module of a profile. `tablets` are the ids of the tablets that have the profile. */
export function ModuleFields({ form, fields, tablets }) {
  const { language } = useStore();
  return <Fields>{fields.map((f) => <ConfigField key={f.key} f={f} optional text={form.texts[f.key]} empty={!!form.empty[f.key]} change={form.change} language={language} tablets={tablets} />)}</Fields>;
}

/** All settings of one tablet. `tablets` holds its id; `base` and `from` show which values differ from the profiles and where they come from. */
export function ConfigFields({ form, base, from, tablets = NONE }) {
  const { db, language } = useStore();
  const { schema, texts, change } = form;
  const groups = sortBy(Object.entries(Object.groupBy(schema, (f) => f.group)), ([g]) => t(g));
  const origin = (f) => {
    const sources = from?.[f.key] || [];
    return profileNames(db, Array.isArray(f.def) ? sources : sources.slice(0, 1));
  };
  return groups.map(([g, fs]) => (
    <Collapsible key={g} lazy={hasRules(fs)} title={t(g)} open={g === 'Browser' || g === 'Kiosk'}>
      <Fields>
        {fs.map((f) => (
          <ConfigField key={f.key} f={f} text={texts[f.key]} origin={origin(f)} change={change} language={language} tablets={tablets}
            differs={!!base && JSON.stringify(fromText(f, texts[f.key])) !== JSON.stringify(base[f.key])} />
        ))}
      </Fields>
    </Collapsible>
  ));
}
