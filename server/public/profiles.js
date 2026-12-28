import { $, S, T, api, esc, on, reload, run, size, t, toast, when } from './core.js';
import { configFields, defaults, openInvalid, readConfig, trackSet } from './fields.js';

const SECURITY = { wpa2: 'WPA2', wpa3: 'WPA3', open: 'Open (no password)' };

/** Files, wifi and certificates of one profile. Returns a function that reads the current values. */
function resourceEditor(el, p) {
  const { files: library } = S.db;
  const rows = { files: structuredClone(p?.files || []), wifi: structuredClone(p?.wifi || []), certs: structuredClone(p?.certs || []) };
  const keep = () => {
    el.querySelectorAll('[data-file]').forEach((r) => (rows.files[r.dataset.file] = { fileId: $('select', r).value, path: $('input', r).value }));
    el.querySelectorAll('[data-wifi]').forEach((r) => {
      const v = (n) => $(`[data-k=${n}]`, r);
      rows.wifi[r.dataset.wifi] = { ssid: v('ssid').value, security: v('security').value, password: v('password').value, hidden: v('hidden').checked, passwordSet: rows.wifi[r.dataset.wifi].passwordSet };
    });
  };
  const remove = (k, i) => `<button type="button" class="danger" data-del="${k}:${i}">${T('Delete')}</button>`;
  const draw = () => {
    el.innerHTML = `<details class="card" ${rows.files.length ? 'open' : ''}><summary>${T('Files on the tablet')}</summary><div class="stack">
        <p class="dim small">${T('These files are placed in the shared storage and kept up to date. A file that you take off the list is also deleted from the tablets.')} ${library.length ? '' : `${T('Upload files under Updates & apps first.')}`}</p>
        ${rows.files.map((f, i) => `<div class="row line" data-file="${i}"><select aria-label="${T('File')}">${library.map((x) => `<option value="${x.id}" ${x.id === f.fileId ? 'selected' : ''}>${esc(x.name)} (${size(x.size)}, ${esc(when(x.uploadedAt))})</option>`).join('')}</select>
          <input aria-label="${T('Path on the tablet')}" placeholder="Pictures/background.jpg" value="${esc(f.path)}" required>${remove('files', i)}</div>`).join('')}
        ${library.length ? `<button type="button" data-add="files">${T('Add file')}</button>` : ''}</div></details>
      <details class="card" ${rows.wifi.length ? 'open' : ''}><summary>${T('Wifi networks')}</summary><div class="stack">
        <p class="dim small">${T('The tablets get these networks automatically. A network that is in use is not removed, so a tablet cannot lose its connection this way.')}</p>
        ${rows.wifi.map((w, i) => `<div class="row line" data-wifi="${i}"><input data-k="ssid" aria-label="${T('Network name')}" placeholder="${T('Network name')}" maxlength="32" value="${esc(w.ssid)}" required>
          <select data-k="security" aria-label="${T('Security')}">${Object.entries(SECURITY).map(([k, l]) => `<option value="${k}" ${k === w.security ? 'selected' : ''}>${T(l)}</option>`).join('')}</select>
          <input data-k="password" type="password" autocomplete="new-password" maxlength="63" aria-label="${T('Password')}" placeholder="${w.passwordSet ? T('Set; leave empty to keep it') : T('Password')}" value="${esc(w.password)}">
          <label class="check"><input type="checkbox" data-k="hidden" ${w.hidden ? 'checked' : ''}><span>${T('Hidden network')}</span></label>${remove('wifi', i)}</div>`).join('')}
        <button type="button" data-add="wifi">${T('Add network')}</button></div></details>
      <details class="card" ${rows.certs.length ? 'open' : ''}><summary>${T('Certificates')}</summary><div class="stack">
        <p class="dim small">${T('Certificate authorities (CA) that the tablets trust, for example for a Home Assistant with your own certificate.')}</p>
        ${rows.certs.map((c, i) => `<div class="row line"><span class="grow">${esc(c.subject || c.name)}${c.validTo ? ` <span class="dim small">${T('valid until {time}', { time: when(c.validTo) })}</span>` : ''}</span>${remove('certs', i)}</div>`).join('')}
        <button type="button" data-add="certs">${T('Add certificate')}</button><input type="file" id="cert" accept=".crt,.cer,.pem,.der" hidden></div></details>`;
  };
  el.addEventListener('click', (e) => {
    const { add, del } = e.target.dataset;
    if (!add && !del) return;
    keep();
    if (add === 'certs') return $('#cert', el).click();
    if (add === 'files') rows.files.push({ fileId: library[0].id, path: `Download/${library[0].name}` });
    if (add === 'wifi') rows.wifi.push({ ssid: '', security: 'wpa2', password: '', hidden: false });
    if (del) { const [k, i] = del.split(':'); rows[k].splice(i, 1); }
    draw();
  });
  el.addEventListener('change', (e) => {
    if (e.target.matches('[data-file] select')) {
      const input = $('input', e.target.closest('[data-file]'));
      input.value = input.value.replace(/[^/]*$/, library.find((x) => x.id === e.target.value).name);
    }
    if (e.target.id !== 'cert' || !e.target.files[0]) return;
    const [f] = e.target.files;
    if (f.size > 100_000) return toast(t('This is not a valid certificate (PEM or DER)'));
    f.arrayBuffer().then((b) => {
      const raw = String.fromCharCode(...new Uint8Array(b));
      keep();
      rows.certs.push({ name: f.name, data: raw.includes('BEGIN CERTIFICATE') ? raw : btoa(raw) });
      draw();
    });
  });
  draw();
  return () => {
    keep();
    return { files: rows.files, wifi: rows.wifi.map(({ passwordSet, ...w }) => w), certs: rows.certs.map(({ id, data }) => (id ? { id } : { data })) };
  };
}

/** What a profile takes care of, for the overview. */
function contents(p) {
  const groups = [...new Set(S.db.schema.filter((f) => Object.hasOwn(p.config, f.key)).map((f) => t(f.group)))];
  const items = [['Files on the tablet', p.files], ['Wifi networks', p.wifi], ['Certificates', p.certs]].filter(([, x]) => x.length).map(([k, x]) => `${t(k)} (${x.length})`);
  return [...groups, ...items].join(', ');
}

export function profiles(main) {
  const { db } = S;
  const sel = location.hash.split('/')[2];
  const p = db.profiles.find((x) => x.id === sel);
  if (sel && (p || sel === 'new')) {
    main.innerHTML = `<form class="stack" id="pf"><h1>${p ? T('Edit profile') : T('New profile')}</h1><section class="card"><label><span>${T('Name')}</span><input name="name" required maxlength="60" value="${esc(p?.name)}"></label>
      <p class="dim small">${T('Only what is ticked as "Set in this profile" is part of this profile. The rest is left to the other profiles of a tablet, or to the default.')}</p></section>
      ${configFields({ ...defaults(), ...p?.config }, { set: p?.config || {} })}<div id="res" class="stack"></div><div class="row sticky"><button class="primary">${T('Save')}</button><a class="btn" href="#/profiles">${T('Cancel')}</a></div></form>`;
    const resources = resourceEditor($('#res'), p);
    openInvalid($('#pf'));
    trackSet($('#pf'));
    on('#pf', 'submit', (f, e) => {
      e.preventDefault();
      run($('.primary', f), async () => {
        await api(p ? 'PATCH' : 'POST', p ? `profiles/${p.id}` : 'profiles', { name: f.elements.name.value, config: readConfig(f), ...resources() });
        S.db = await api('GET', 'overview');
        location.hash = '#/profiles';
      }, t('Saved'));
    });
    return;
  }
  main.innerHTML = `<div class="stack"><div class="row between"><h1>${T('Profiles')}</h1><a class="btn" href="#/profiles/new">${T('New profile')}</a></div>
    <p class="dim">${T('A tablet can have several profiles, for example one for wifi, one for the kiosk and one for extra apps. Settings can still differ per tablet.')}</p>
    <section class="card scroll"><table><tr><th>${T('Name')}</th><th>${T('Tablets')}</th><th>${T('Contents')}</th><th></th></tr>${db.profiles.map((x) => `<tr><td><a href="#/profiles/${x.id}">${esc(x.name)}</a></td>
      <td>${esc(db.devices.filter((d) => d.profileIds.includes(x.id)).map((d) => d.name).join(', '))}</td><td class="wrap">${esc(contents(x))}</td><td>${x.id === 'default' ? '' : `<button class="danger" data-d="${x.id}">${T('Delete')}</button>`}</td></tr>`).join('')}</table></section></div>`;
  on('[data-d]', 'click', (b) => confirm(t('Delete this profile?')) && run(b, async () => { await api('DELETE', `profiles/${b.dataset.d}`); await reload(); }));
}
