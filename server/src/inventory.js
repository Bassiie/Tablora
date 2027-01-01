import { HttpError } from './errors.js';

/** What people write down about a tablet, which the tablet itself does not know: the most characters per field. */
export const INVENTORY = { place: 100, owner: 100, warranty: 10, note: 1000 };

/** Real dates only, so that not 2027-02-30 either. */
const isDate = (v) => /^\d{4}-\d\d-\d\d$/.test(v) && new Date(`${v}T00:00:00Z`).toJSON()?.slice(0, 10) === v;

/** The inventory with the changes from outside. An empty text removes a field. */
export function cleanInventory(old = {}, changes) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new HttpError(400, 'Invalid settings');
  const next = { ...old };
  for (const [key, value] of Object.entries(changes)) {
    if (!Object.hasOwn(INVENTORY, key) || typeof value !== 'string') throw new HttpError(400, 'Invalid settings');
    const clean = value.trim();
    if (clean.length > INVENTORY[key]) throw new HttpError(400, 'This text can be at most {max} characters', { params: { max: INVENTORY[key] } });
    if (key === 'warranty' && clean && !isDate(clean)) throw new HttpError(400, 'Fill in a date such as 2027-12-31');
    if (clean) next[key] = clean;
    else delete next[key];
  }
  return next;
}
