import { memo, useCallback, useState } from 'react';
import { Box, InputAdornment } from '@mui/material';
import { t } from '../i18n.js';
import { getState, profileNames, useStore } from '../store.js';
import { AppPermissions, AppSettings } from './AppRules.jsx';
import { Collapsible } from './Collapsible.jsx';
import { Check, Field, Fields } from './ui.jsx';

/** Forms for tablet settings, built from the schema of the server. */
const COMMA = ['hosts', 'packages', 'wildcards'];
const LINES = ['links', 'ssids', 'rules'];
/** Fields with a form of their own; their value is a list of rules. */
const RULES = { appPermissions: AppPermissions, appSettings: AppSettings };
const asIs = (f) => f.type === 'bool' || !!RULES[f.type];
const toText = (f, v) => (asIs(f) ? v : LINES.includes(f.type) ? v.join('\n') : COMMA.includes(f.type) ? v.join(', ') : String(v));
const fromText = (f, v) => (asIs(f) ? v : f.type === 'int' ? Number(v)
  : LINES.includes(f.type) ? v.split('\n').map((x) => (f.type === 'rules' ? x.trim().replace(/^https?:\/\//i, '') : x.trim())).filter(Boolean)
    : COMMA.includes(f.type) ? v.split(/[\s,]+/).filter(Boolean) : v.trim());
export const defaults = (schema) => Object.fromEntries(schema.map((f) => [f.key, f.def]));

/**
 * State of such a form. For a profile, `set` holds the settings that it takes care of; the others are left to other profiles.
 * `read` gives the values; null means: not set in this profile.
 */
export function useConfig(schema, values, set) {
  const [texts, setTexts] = useState(() => Object.fromEntries(schema.map((f) => [f.key, toText(f, values[f.key])])));
  const [own, setOwn] = useState(() => set && Object.fromEntries(Object.keys(set).map((k) => [k, true])));
  const change = useCallback((f, v) => {
    setTexts((x) => ({ ...x, [f.key]: v }));
    setOwn((x) => x && { ...x, [f.key]: true }); // changing a field ticks "Set in this profile"
  }, []);
  const choose = useCallback((f, on) => {
    setOwn((x) => ({ ...x, [f.key]: on }));
    if (!on) setTexts((x) => ({ ...x, [f.key]: toText(f, f.def) })); // back to the default
  }, []);
  const read = () => Object.fromEntries(schema.map((f) => [f.key, own && !own[f.key] ? null : fromText(f, texts[f.key])]));
  return { schema, texts, own, change, choose, read };
}

/** Text field, because empty has a meaning too, with a colour picker next to it. */
const ColorField = ({ value, onChange, ...props }) => (
  <Field value={value} onChange={onChange} placeholder="#1A2B3C" htmlInput={{ pattern: '#[0-9A-Fa-f]{6}' }} end={(
    <InputAdornment position="end"><input type="color" aria-label={props.label} value={/^#[0-9a-f]{6}$/i.test(value) ? value : '#121615'} onChange={onChange} style={{ width: 32, height: 28, padding: 0, border: 0, background: 'none', cursor: 'pointer' }} /></InputAdornment>
  )} {...props} />
);

/** Drawn again only if something of this field changes; `language` is there for that reason. */
const ConfigField = memo(function ConfigField({ f, text, own, origin, differs, change, choose, language, tablets }) {
  const { db } = getState();
  const uploaded = f.key === 'requiredApps' ? [...new Set(db.releases.map((r) => r.package))].filter((p) => p !== db.agentPackage) : [];
  const images = f.type === 'image' && [['', t('None')], ...db.images.map((x) => [x.id, x.name]), ...(text && !db.images.some((x) => x.id === text) ? [[text, text]] : [])];
  const help = [f.help && t(f.help).replace(/\.$/, ''), images && !db.images.length && t('Upload an image under Updates & apps first'), uploaded.length && t('Uploaded: {names}', { names: uploaded.join(', ') }), origin && t('Set by: {names}', { names: origin }), differs && t('Differs from the profiles')].filter(Boolean).join('. ');
  const common = { label: t(f.label), help, name: f.key };
  const htmlInput = { int: { min: f.min, max: f.max }, monthday: { pattern: '[0-9]{2}-[0-9]{2}' }, pin: { inputMode: 'numeric', pattern: '[0-9]{4,12}' } }[f.type];
  const onChange = (e) => change(f, e.target.value);
  const Rules = RULES[f.type];
  return (
    <Box sx={Rules && { gridColumn: '1 / -1' }}>
      <Box sx={own === false ? { opacity: 0.55, '&:focus-within': { opacity: 1 } } : undefined}>
        {Rules ? <Rules label={common.label} help={help} value={text} onChange={(v) => change(f, v)} tablets={tablets} />
          : f.type === 'bool' ? <Check {...common} checked={text} onChange={(e) => change(f, e.target.checked)} />
          : f.type === 'choice' ? <Field {...common} value={text} onChange={onChange} options={Object.entries(f.options).map(([k, l]) => [k, t(l)])} />
          : images ? <Field {...common} value={text} onChange={onChange} options={images} />
            : f.type === 'color' ? <ColorField {...common} value={text} onChange={onChange} />
            : (
              <Field {...common} value={text} onChange={onChange} htmlInput={htmlInput} type={{ int: 'number', url: 'url', time: 'time' }[f.type] || 'text'}
                required={f.type === 'int' || !!f.required} placeholder={f.type === 'monthday' ? '12-15' : undefined} {...(LINES.includes(f.type) && { multiline: true, minRows: 3 })} />
            )}
      </Box>
      {own !== undefined && <Check label={t('Set in this profile')} checked={own} onChange={(e) => choose(f, e.target.checked)} sx={{ '& .MuiFormControlLabel-label': { fontSize: 13, color: 'text.secondary' } }} />}
    </Box>
  );
});

const NONE = [];
/** `tablets` are the ids of the tablets that these settings are for. For a tablet, `base` and `from` show which values differ from the profiles and where they come from. */
export function ConfigFields({ form, base, from, tablets = NONE }) {
  const { db, language } = useStore();
  const { schema, texts, own, change, choose } = form;
  const groups = Object.entries(Object.groupBy(schema, (f) => f.group));
  const origin = (f) => {
    const sources = from?.[f.key] || [];
    return profileNames(db, Array.isArray(f.def) ? sources : sources.slice(0, 1));
  };
  return groups.map(([g, fs]) => {
    const n = own ? fs.filter((f) => own[f.key]).length : 0;
    return (
      <Collapsible key={g} lazy={fs.some((f) => RULES[f.type])} title={t(g)} open={own ? n > 0 : g === 'Browser' || g === 'Kiosk'} note={n ? t('{count} set', { count: n }) : ''}>
        <Fields>
          {fs.map((f) => (
            <ConfigField key={f.key} f={f} text={texts[f.key]} own={own ? !!own[f.key] : undefined} origin={origin(f)} change={change} choose={choose} language={language} tablets={tablets}
              differs={!!base && JSON.stringify(fromText(f, texts[f.key])) !== JSON.stringify(base[f.key])} />
          ))}
        </Fields>
      </Collapsible>
    );
  });
}
