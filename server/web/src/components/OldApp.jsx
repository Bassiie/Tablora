import { t } from '../i18n.js';
import { useDb } from '../store.js';
import { Note } from './ui.jsx';

/** Settings that this tablet ignores, because its app is too old. */
const ignored = (schema, d) => (d.info.versionCode && d.config
  ? schema.filter((f) => f.feature && !d.info.features?.includes(f.feature) && JSON.stringify(d.config[f.key]) !== JSON.stringify(f.def)) : []);

/** Warns for tablets that do nothing with some of their settings. `keys` limits it to these settings. */
export function OldApp({ devices, keys }) {
  const { schema } = useDb();
  const found = devices.map((d) => [d.name, ignored(schema, d).filter((f) => !keys || keys.includes(f.key))]).filter(([, fs]) => fs.length);
  if (!found.length) return null;
  const labels = [...new Set(found.flatMap(([, fs]) => fs.map((f) => t(f.label))))];
  return <Note severity="warning">{t('The MDM app on {tablets} is too old for these settings, so they do nothing yet: {settings}. Update the app.', { tablets: found.map(([n]) => n).join(', '), settings: labels.join(', ') })}</Note>;
}
