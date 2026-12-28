import { $, S, T, api, byName, enc, esc, on, pickFile, profileOptions, reload, run, size, t, toast, when } from './core.js';

const STATUS = { running: 'In progress', paused: 'Paused', done: 'Finished', stopped: 'Stopped' };
const TABLET = { waiting: 'Waiting', sent: 'Installing', ok: 'Installed', failed: 'Failed' };

export function rolloutsHtml() {
  const { rollouts = [], devices } = S.db;
  if (!rollouts.length) return `<p class="dim">${T('No rollouts yet.')}</p>`;
  return rollouts.map((r) => {
    const all = r.order.map((id) => r.tablets[id]);
    const n = (s) => all.filter((x) => x.state === s).length;
    const open = r.status === 'running' || r.status === 'paused';
    const button = (action, label, cls = '') => `<button data-roll="${r.id}/${action}" class="${cls}">${T(label)}</button>`;
    return `<details class="rollout" ${open ? 'open' : ''}><summary>${esc(r.package)} ${esc(r.versionName)}: ${T(STATUS[r.status])}</summary>
      <p>${T('Stage {stage} of {stages}: {active} of {total} tablets. Installed: {ok}, failed: {failed}.', { stage: r.stage + 1, stages: r.stages.length, active: r.stages[r.stage], total: r.order.length, ok: n('ok'), failed: n('failed') })}
        ${r.status === 'running' && r.nextAt ? T('Next stage: {time}.', { time: when(r.nextAt) }) : ''}</p>
      ${open ? `<div class="row">${r.status === 'running' ? button('pause', 'Pause') : button('resume', 'Resume and retry')}${r.stage < r.stages.length - 1 ? button('next', 'Start next stage now') : ''}${button('stop', 'Stop', 'danger')}</div>` : ''}
      <table class="top">${r.order.map((id, i) => `<tr><td>${esc(devices.find((d) => d.id === id)?.name || id)}</td><td>${T('Stage {stage}', { stage: r.stages.findIndex((c) => i < c) + 1 })}</td><td class="wrap ${r.tablets[id].state === 'failed' ? 'bad' : ''}">${T(TABLET[r.tablets[id].state])}${r.tablets[id].reason && r.tablets[id].state !== 'ok' ? `: ${T(r.tablets[id].reason)}` : ''}</td></tr>`).join('')}</table></details>`;
  }).join('');
}

export function releases(main) {
  const { db } = S;
  const { admin } = db.me;
  const rs = [...db.releases].sort((a, b) => a.package.localeCompare(b.package) || b.versionCode - a.versionCode);
  main.innerHTML = `<div class="stack"><section class="card stack"><h2>${T('Upload a new version or app')}</h2>
      ${admin ? `<div class="row"><button class="primary" id="up">${T('Choose APK')}</button><input type="file" id="apk" accept=".apk" hidden>
        <label class="check"><input type="checkbox" id="hold"><span>${T('Hold back for a staged rollout')}</span></label></div>` : `<p>${T('Only administrators can upload.')}</p>`}
      <p class="dim">${T('Tablets install new versions by themselves if their profile says so, under Apps. A version that is held back is only installed by a rollout or by hand.')}</p></section>
    <section class="card scroll"><h2>${T('Available APKs')}</h2>${rs.length ? `<table><tr><th>${T('Package')}</th><th>${T('Version')}</th><th>${T('Size')}</th><th>${T('Uploaded')}</th><th></th></tr>${rs.map((r) => `<tr>
      <td>${esc(r.package)}${r.package === db.agentPackage ? ` <span class="dim small">${T('MDM app')}</span>` : ''}${r.held ? ` <span class="dim small">${T('Held back')}</span>` : ''}</td><td>${esc(r.versionName)} (${r.versionCode})</td><td>${size(r.size)}</td><td>${esc(when(r.uploadedAt))}</td>
      <td><button data-i="${r.id}">${T('Install on all tablets')}</button>${admin ? ` ${r.held ? `<button data-free="${r.id}">${T('Release')}</button> ` : ''}<button class="danger" data-d="${r.id}">${T('Delete')}</button>` : ''}</td></tr>`).join('')}</table>` : `<p class="dim">${T('Nothing uploaded yet.')}</p>`}</section>
    ${admin ? `<section class="card stack"><h2>${T('Staged rollouts')}</h2><div id="rollouts" class="stack">${rolloutsHtml()}</div>
      ${rs.length ? `<details id="newroll"><summary>${T('New rollout')}</summary><form id="ro" class="stack"><div class="fields">
        <div><label for="r-apk"><span>${T('App')}</span></label><select id="r-apk" name="release">${rs.map((r) => `<option value="${r.id}">${esc(r.package)} ${esc(r.versionName)}</option>`).join('')}</select></div>
        <div><label for="r-profile"><span>${T('For tablets with profile')}</span></label><select id="r-profile" name="profile"><option value="">${T('All profiles')}</option>${profileOptions()}</select></div>
        <div><label for="r-percents"><span>${T('Stages (% of the tablets)')}</span></label><input id="r-percents" name="percents" value="10, 50, 100" required><small class="dim">${T('Separated by commas')}</small></div>
        <div><label for="r-wait"><span>${T('Wait between stages (hours)')}</span></label><input id="r-wait" name="wait" type="number" min="0" max="720" value="24" required></div>
        <div><label for="r-fail"><span>${T('Pause after more than this many failures')}</span></label><input id="r-fail" name="fail" type="number" min="0" max="500" value="0" required></div></div>
        <fieldset><legend>${T('Test tablets that go first (optional)')}</legend><div class="row">${byName(db.devices).map((d) => `<label class="check"><input type="checkbox" name="first" value="${d.id}"><span>${esc(d.name)}</span></label>`).join('')}</div></fieldset>
        <p class="dim small">${T('The next stage starts when at least one tablet runs the new version, none is busy and the waiting time is over. A tablet that does not come back within 30 minutes counts as failed.')}</p>
        <button class="primary">${T('Start rollout')}</button></form></details>` : ''}</section>
    <section class="card stack"><div class="row between"><h2>${T('Files for profiles')}</h2><div><button id="fup">${T('Upload file')}</button><input type="file" id="ffile" multiple hidden></div></div>
      ${db.files.length ? `<div class="scroll"><table><tr><th>${T('Name')}</th><th>${T('Size')}</th><th>${T('Uploaded')}</th><th>${T('Profiles')}</th><th></th></tr>${byName(db.files).map((f) => `<tr><td>${esc(f.name)}</td><td>${size(f.size)}</td><td>${esc(when(f.uploadedAt))}</td><td>${esc(db.profiles.filter((p) => p.files?.some((x) => x.fileId === f.id)).map((p) => p.name).join(', '))}</td><td><button class="danger" data-fd="${f.id}">${T('Delete')}</button></td></tr>`).join('')}</table></div>` : `<p class="dim">${T('Upload files here and add them to a profile to put them on tablets.')}</p>`}</section>` : ''}</div>`;
  on('#up', 'click', () => pickFile('#apk'));
  on('#apk', 'change', (i) => i.files[0] && run($('#up'), async () => { await api('PUT', `releases${$('#hold').checked ? '?hold=1' : ''}`, i.files[0]); await reload(); }, t('APK added')));
  on('[data-d]', 'click', (b) => confirm(t('Delete this APK from the server?')) && run(b, async () => { await api('DELETE', `releases/${b.dataset.d}`); await reload(); }));
  on('[data-free]', 'click', (b) => run(b, async () => { await api('PATCH', `releases/${b.dataset.free}`, { held: false }); await reload(); }, t('Released')));
  on('[data-i]', 'click', (b) => {
    if (!db.devices.length) return toast(t('No tablets'));
    if (!confirm(t('Install on: {names}?', { names: byName(db.devices).map((d) => d.name).join(', ') }))) return;
    run(b, async () => {
      const r = await Promise.allSettled(db.devices.map((d) => api('POST', `devices/${d.id}/install/${b.dataset.i}`)));
      const bad = r.filter((x) => x.status === 'rejected');
      if (bad.length) throw new Error(t('{count} failed: {reason}', { count: bad.length, reason: bad[0].reason.message }));
    }, t('Installation sent; offline tablets follow later'));
  });
  $('#rollouts')?.addEventListener('click', (e) => {
    const { roll } = e.target.dataset;
    if (!roll || (roll.endsWith('/stop') && !confirm(t('Stop this rollout? Tablets that already have the new version keep it.')))) return;
    run(e.target, async () => { await api('POST', `rollouts/${roll}`); S.db = await api('GET', 'overview'); if ($('#rollouts')) $('#rollouts').innerHTML = rolloutsHtml(); });
  });
  on('#ro', 'submit', (f, e) => {
    e.preventDefault();
    const v = f.elements;
    run($('.primary', f), async () => {
      await api('POST', 'rollouts', { releaseId: v.release.value, profileId: v.profile.value || null, percents: v.percents.value.split(/[\s,%]+/).filter(Boolean).map(Number), waitHours: +v.wait.value, maxFailures: +v.fail.value, first: [...f.querySelectorAll('[name=first]:checked')].map((x) => x.value) });
      await reload();
    }, t('Rollout started'));
  });
  on('#fup', 'click', () => pickFile('#ffile'));
  on('#ffile', 'change', (i) => run($('#fup'), async () => {
    for (const f of i.files) await api('PUT', `files?name=${enc(f.name)}`, f);
    await reload();
  }, t('Upload finished')));
  on('[data-fd]', 'click', (b) => confirm(t('Delete this file from the server?')) && run(b, async () => { await api('DELETE', `files/${b.dataset.fd}`); await reload(); }));
}
