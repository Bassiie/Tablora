import { getState, setState } from './store.js';

/** Languages: the English text is the key, see public/i18n/*.json. */
export const LANGUAGES = { de: 'Deutsch', en: 'English', es: 'Español', fr: 'Français', nl: 'Nederlands' };
let words = {};

export async function setLanguage(code) {
  const next = Object.hasOwn(LANGUAGES, code) ? code : 'en';
  words = next === 'en' ? {} : await (await fetch(`/i18n/${next}.json`)).json();
  document.documentElement.lang = next;
  localStorage.setItem('language', next);
  setState({ language: next }); // draws everything again
}

const look = (s) => (Object.hasOwn(words, s) ? words[s] : s);
/** Translates and fills in {name}; {$name} is itself translated first, and can use the other parameters. */
export const t = (text, params = {}) => look(String(text ?? '')).replace(/\{(\$?\w+)\}/g, (all, k) => (params[k] === undefined ? all : k[0] === '$' ? t(params[k], { ...params, [k]: undefined }) : String(params[k])));
/** Marks a text that is translated later with t(), so that the tests find it. */
export const msg = (text) => text;

const locale = () => { const { language } = getState(); return language === 'en' ? 'en-GB' : language; };
export const when = (at) => (at ? new Date(at).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : t('never'));
/** Only the date, with the year. */
export const onDate = (at) => new Date(at).toLocaleDateString(locale(), { dateStyle: 'medium' });
export const day = (at) => new Date(at).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric' });
export const clock = (at) => new Date(at).toLocaleTimeString(locale(), { timeStyle: 'short' });
export const date = (at) => new Date(at).toLocaleDateString(locale(), { day: 'numeric', month: 'numeric' });
/** Name of a day of the week; 1 is Monday. */
export const weekday = (n, style = 'long') => new Date(2024, 0, n).toLocaleDateString(locale(), { weekday: style });
export const size = (n) => {
  if (n == null) return '';
  const u = ['B', 'kB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1000 && i < 4) { n /= 1000; i++; }
  return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
};
