import { $, S, T, api, language, languageSelect, on, root, run, t, toast } from './core.js';
import { homeAssistantPanel, serverPanel } from './connect.js';

const STEPS = ['Account', 'Address', 'Home Assistant', 'Done'];
const frame = (step) => {
  root.innerHTML = `<header><strong>Tablora</strong><span class="tools">${languageSelect('lang')}</span></header>
    <main class="setup stack"><h1>${T('Set up Tablora')}</h1><ol class="steps">${STEPS.map((x, i) => `<li ${i === step ? 'aria-current="step"' : ''} class="${i < step ? 'past' : ''}">${T(x)}</li>`).join('')}</ol><div id="step"></div></main>`;
  S.nav.pickLanguage('#lang');
  return $('#step');
};

/** Step 1, before anyone can log in. */
export function setupAccount(allowed) {
  S.nav.home = () => setupAccount(allowed); // where the choice of language returns to
  const el = frame(0);
  if (!allowed) {
    el.innerHTML = `<p class="note bad">${T('The first setup is only possible from your own network')}</p>`;
    return;
  }
  el.innerHTML = `<form class="card stack narrow"><h2>${T('Create the administrator')}</h2><p class="dim">${T('With this account you manage everything. You can add other users later.')}</p>
    <label><span>${T('User name')}</span><input name="user" autocomplete="username" autocapitalize="none" pattern="[A-Za-z0-9._\\-]{2,40}" title="${T('User name: 2 to 40 letters, digits, dots or dashes')}" autofocus required></label>
    <label><span>${T('Password (at least 8 characters)')}</span><input type="password" name="pw" autocomplete="new-password" minlength="8" maxlength="200" required></label>
    <label><span>${T('Repeat password')}</span><input type="password" name="pw2" autocomplete="new-password" required></label>
    <button class="primary">${T('Create account')}</button></form>`;
  on('form', 'submit', (f, e) => {
    e.preventDefault();
    if (f.pw.value !== f.pw2.value) return toast(t('The passwords are not the same'));
    run($('.primary', f), async () => {
      await api('POST', 'setup', { username: f.user.value, password: f.pw.value, language });
      S.nav.home = null;
      S.setupStep = 1;
      await S.nav.start();
    });
  });
}

/** The other steps, for a logged-in administrator. They can be skipped and opened again from Settings. */
export async function setupSteps() {
  const step = (S.setupStep ||= 1);
  const el = frame(step);
  const next = () => { S.setupStep = step + 1; return setupSteps(); };
  if (step < 3) {
    let s;
    try { s = await api('GET', 'settings'); } catch (e) { el.textContent = e.message; return; }
    if (!el.isConnected) return;
    return (step === 1 ? serverPanel : homeAssistantPanel)(el, s, { label: t('Save and continue'), skip: next, done: next });
  }
  el.innerHTML = `<section class="card stack"><h2>${T('Tablora is ready')}</h2><p>${T('What to do next:')}</p>
    <ol><li>${T('Upload the MDM app (dist\\tablora.apk) under Updates & apps.')}</li><li>${T('Create a profile with the start page and the kiosk settings.')}</li><li>${T('Add a tablet with a QR code.')}</li></ol>
    <p class="dim">${T('Moving from another server? Restore its backup under Settings.')}</p>
    <div class="row"><button class="primary" data-go="#/apps">${T('Upload the app')}</button><button data-go="#/">${T('To the overview')}</button></div></section>`;
  on('[data-go]', 'click', (b) => run(b, async () => {
    await api('POST', 'setup/finish');
    S.setupStep = 0;
    S.db = await api('GET', 'overview');
    history.replaceState(null, '', b.dataset.go);
    S.nav.render();
  }));
}
