import { S, T, esc, profileNames } from './core.js';

/** Forms for tablet settings, built from the schema of the server. */
const COMMA = ['hosts', 'packages'];
function field(f, v, { base, from, set }) {
  const id = `f-${f.key}`;
  const differs = base && JSON.stringify(v) !== JSON.stringify(base[f.key]);
  const uploaded = f.key === 'requiredApps' ? [...new Set(S.db.releases.map((r) => r.package))].filter((p) => p !== S.db.agentPackage) : [];
  const sources = from?.[f.key] || [];
  const origin = sources.length ? T('Set by: {names}', { names: profileNames(Array.isArray(f.def) ? sources : sources.slice(0, 1)) }) : '';
  const help = [f.help && T(f.help).replace(/\.$/, ''), uploaded.length && T('Uploaded: {names}', { names: uploaded.join(', ') }), origin, differs && T('Differs from the profiles')].filter(Boolean).join('. ');
  const note = help ? `<small class="dim" id="${id}-h">${help}</small>` : '';
  const attrs = `id="${id}" name="${f.key}" ${help ? `aria-describedby="${id}-h"` : ''}`;
  const own = set ? `<label class="check small dim own"><input type="checkbox" data-set="${f.key}" ${Object.hasOwn(set, f.key) ? 'checked' : ''}><span>${T('Set in this profile')}</span></label>` : '';
  const cls = set && !Object.hasOwn(set, f.key) ? ' class="unset"' : '';
  if (f.type === 'bool') return `<div${cls}><label class="check"><input type="checkbox" ${attrs} ${v ? 'checked' : ''}><span>${T(f.label)}</span></label>${note}${own}</div>`;
  let input;
  if (f.type === 'choice') input = `<select ${attrs}>${Object.entries(f.options).map(([k, l]) => `<option value="${k}" ${k === v ? 'selected' : ''}>${T(l)}</option>`).join('')}</select>`;
  else if (f.type === 'links') input = `<textarea ${attrs} rows="3">${esc(v.join('\n'))}</textarea>`;
  else {
    const type = { int: `type="number" min="${f.min}" max="${f.max}" required`, url: 'type="url"', time: `type="time" ${f.required ? 'required' : ''}`, monthday: 'pattern="[0-9]{2}-[0-9]{2}" placeholder="12-15"', pin: 'inputmode="numeric" pattern="[0-9]{4,12}"' }[f.type] || '';
    input = `<input ${attrs} ${type} value="${esc(COMMA.includes(f.type) ? v.join(', ') : v)}">`;
  }
  return `<div${cls}><label for="${id}"><span>${T(f.label)}</span></label>${input}${note}${own}</div>`;
}

const count = (set, fs) => fs.filter((f) => Object.hasOwn(set, f.key)).length;
const countText = (n) => (n ? T('{count} set', { count: n }) : '');
/**
 * Values per group. For a tablet, `base` and `from` show which values differ from the profiles and where they come from.
 * For a profile, `set` holds the settings that it takes care of; the others are left to other profiles.
 */
export const configFields = (values, { base, from, set } = {}) => Object.entries(Object.groupBy(S.db.schema, (f) => f.group))
  .map(([g, fs]) => `<details class="card" ${(set ? count(set, fs) : g === 'Browser' || g === 'Kiosk') ? 'open' : ''}><summary>${T(g)}${set ? ` <span class="dim small" data-count>${countText(count(set, fs))}</span>` : ''}</summary><div class="fields">${fs.map((f) => field(f, values[f.key], { base, from, set })).join('')}</div></details>`).join('');

/** Changing a field ticks "Set in this profile"; unticking it goes back to the default. */
export const trackSet = (form) => form.addEventListener('input', ({ target }) => {
  const f = S.db.schema.find((x) => x.key === (target.dataset.set || target.name));
  if (!f) return;
  const own = form.querySelector(`[data-set="${f.key}"]`);
  if (target !== own) own.checked = true;
  else if (!own.checked) {
    const el = form.elements[f.key];
    if (f.type === 'bool') el.checked = f.def;
    else el.value = Array.isArray(f.def) ? '' : f.def;
  }
  own.closest('.unset, .fields > div').classList.toggle('unset', !own.checked);
  const group = own.closest('details');
  group.querySelector('[data-count]').innerHTML = countText(group.querySelectorAll('[data-set]:checked').length);
});

/** An empty value (null) means: not set in this profile. */
export const readConfig = (form) => Object.fromEntries(S.db.schema.map((f) => {
  const el = form.elements[f.key];
  const read = { bool: () => el.checked, int: () => +el.value, links: () => el.value.split('\n').map((x) => x.trim()).filter(Boolean) }[f.type]
    || (COMMA.includes(f.type) ? () => el.value.split(/[\s,]+/).filter(Boolean) : () => el.value.trim());
  const own = form.querySelector(`[data-set="${f.key}"]`);
  return [f.key, own && !own.checked ? null : read()];
}));
export const defaults = () => Object.fromEntries(S.db.schema.map((f) => [f.key, f.def]));
/** An invalid field in a collapsed group cannot be found otherwise. */
export const openInvalid = (form) => form.addEventListener('invalid', (e) => { const d = e.target.closest('details'); if (d) d.open = true; }, true);
