import { $, S, T, esc } from './core.js';

/** Ordered list of profiles, highest priority first. `changed` runs after every change; returns a function that reads the ids. */
export function profilePicker(el, start, changed = () => {}) {
  let ids = [...start];
  const name = (id) => S.db.profiles.find((p) => p.id === id)?.name || '';
  const button = (act, id, label, text, off) => `<button type="button" data-${act}="${esc(id)}" aria-label="${T(label, { name: name(id) })}" title="${T(label, { name: name(id) })}" ${off ? 'disabled' : ''}>${text}</button>`;
  const draw = () => {
    const rest = S.db.profiles.filter((p) => !ids.includes(p.id));
    el.innerHTML = `<ol class="picks">${ids.map((id, i) => `<li><span class="grow">${S.db.me.admin ? `<a href="#/profiles/${esc(id)}">${esc(name(id))}</a>` : esc(name(id))}</span>
        ${button('up', id, 'Move {name} up', '↑', !i)}${button('down', id, 'Move {name} down', '↓', i === ids.length - 1)}${button('drop', id, 'Remove {name}', '×', ids.length === 1)}</li>`).join('')}</ol>
      ${rest.length ? `<select aria-label="${T('Add profile')}"><option value="">${T('Add profile')}…</option>${rest.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}</select>` : ''}
      <small class="dim">${T('Profiles are combined. If two set the same thing, the highest one wins; lists of apps, files, wifi networks and certificates are added together.')}</small>`;
  };
  const update = (next) => { ids = next; draw(); changed(ids); };
  el.addEventListener('click', (e) => {
    const { up, down, drop } = e.target.dataset;
    if (drop) return update(ids.filter((x) => x !== drop));
    const id = up || down;
    if (!id) return;
    const next = ids.filter((x) => x !== id);
    next.splice(ids.indexOf(id) + (up ? -1 : 1), 0, id);
    update(next);
    // The buttons were drawn again; keep the keyboard focus on the same profile.
    (el.querySelector(`[data-${up ? 'up' : 'down'}="${CSS.escape(id)}"]:enabled`) || $('button:enabled', el))?.focus();
  });
  el.addEventListener('change', (e) => { if (e.target.matches('select') && e.target.value) update([e.target.value, ...ids]); });
  draw();
  return () => ids;
}
