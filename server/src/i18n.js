import fs from 'node:fs';
import path from 'node:path';

/** The web UI uses the same dictionaries: one JSON file per language, with the English text as key. */
const DIR = path.join(import.meta.dirname, '..', 'public', 'i18n');
const DICTIONARIES = Object.fromEntries(fs.readdirSync(DIR).filter((f) => f.endsWith('.json'))
  .map((f) => [path.basename(f, '.json'), JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'))]));

export const LANGUAGES = ['en', ...Object.keys(DICTIONARIES)];

/** Fills in {name}. A parameter written as {$name} is itself a text that has to be translated, and can use the other parameters. */
export const format = (template, params = {}, lookup = (s) => s) =>
  lookup(String(template)).replace(/\{(\$?\w+)\}/g, (all, k) => (params[k] === undefined ? all : k[0] === '$' ? format(params[k], { ...params, [k]: undefined }, lookup) : String(params[k])));

export const translate = (language, template, params) => format(template, params, (s) => (Object.hasOwn(DICTIONARIES[language] || {}, s) ? DICTIONARIES[language][s] : s));
