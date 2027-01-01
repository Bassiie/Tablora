import { useSyncExternalStore } from 'react';
import { t } from './i18n.js';

/** State that the whole app shares. `db` is the overview of the server; `phase` is loading, setup, join, login or app. `organizations`: there are several on this server. `logo`: of the company, for the login page. */
let state = { phase: 'loading', setupAllowed: false, organizations: false, logo: null, join: null, db: null, language: 'en', toast: null, dialog: null, uploads: [] };
const listeners = new Set();

export const getState = () => state;
export function setState(patch) {
  state = { ...state, ...(typeof patch === 'function' ? patch(state) : patch) };
  listeners.forEach((f) => f());
}
const subscribe = (f) => { listeners.add(f); return () => listeners.delete(f); };
export const useStore = () => useSyncExternalStore(subscribe, getState);
export const useDb = () => useStore().db;

export const setDb = (patch) => setState(({ db }) => ({ db: db && { ...db, ...(typeof patch === 'function' ? patch(db) : patch) } }));

let nextId = 1;
export const newId = () => nextId++;
export const toast = (text, severity = 'info') => setState({ toast: { id: newId(), text, severity, open: true } });

const openDialog = (dialog) => new Promise((resolve) => setState({ dialog: { id: newId(), open: true, resolve, ...dialog } }));
/** Asks for confirmation. `action` is the text on the button. */
export const ask = (text, { action, danger } = {}) => openDialog({ text, action, danger });
/** The answer of askText when the user chose the button `other`. */
export const OTHER = Symbol('other');
/** Asks for a text; null when cancelled. */
export const askText = (text, { value = '', action, danger, type = 'text', other } = {}) => openDialog({ text, value, action, danger, type, other, input: true });

const onHash = (f) => { window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); };
/** Parts of the address: #/device/<id>/<tab> gives ['device', id, tab]. */
export const useRoute = () => useSyncExternalStore(onHash, () => window.location.hash).split('/').slice(1);
export const go = (to) => { window.location.hash = to; };

/** Whether the settings and backups are for this user: those of the main organization are also of the server, which is a right of its own. */
export const maySet = (db) => db.me.admin && !!(db.organization || db.me.server);
/** The organizations where this user can work: { name, path }, the main one first. */
export const placesOf = (db) => [...db.places.filter((p) => !p.path).map((p) => ({ ...p, name: p.manageOnly ? t('Server management') : t('Main organization') })), ...byName(db.places.filter((p) => p.path))];
export const may = (db, p) => db.me.admin || db.me.permissions.includes(p);
export const profileNames = (db, ids) => ids.map((id) => db.profiles.find((p) => p.id === id)?.name).filter(Boolean).join(', ');
export const groupNames = (db, ids = []) => byName(db.groups.filter((g) => ids.includes(g.id))).map((g) => g.name).join(', ');
/** Alphabetical in the language of the user, with 2 before 10. `read` gives the text to sort by. */
export const sortBy = (list, read) => [...list].sort((a, b) => read(a).localeCompare(read(b), state.language, { numeric: true }));
export const byName = (list) => sortBy(list, (x) => x.name);
/** For the options of a field: [value, text]. */
export const byLabel = (options) => sortBy(options, ([, text]) => text);
