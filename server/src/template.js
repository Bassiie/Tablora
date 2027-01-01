import fs from 'node:fs';
import { GB } from './disk.js';
import { HttpError } from './errors.js';
import { SCHEMA } from './schema.js';
import { randomToken } from './store.js';

const IMAGES = SCHEMA.filter((f) => f.type === 'image').map((f) => f.key);
/** What can be copied to a new organization. */
export const PARTS = ['profiles', 'groups', 'roles'];

/**
 * Copies roles, groups without their tablets, and profiles with their files and scripts from one organization to a new, empty one. Ids stay the same,
 * because profiles refer to each other's groups, files and scripts with them, and no organization looks in the data of another. `quota` is in GB, or null.
 */
export async function copyInto(source, target, parts, quota) {
  const from = source.data, to = target.data;
  if (parts.includes('roles')) to.roles = from.roles.map((r) => ({ ...structuredClone(r), id: randomToken(9) }));
  if (parts.includes('groups')) to.groups = structuredClone(from.groups);
  if (parts.includes('profiles')) {
    const profiles = from.profiles.map(({ except, groups = [], ...p }) => ({ ...structuredClone(p), ...(parts.includes('groups') && groups.length && { groups: [...groups] }) })); // an exception is about a tablet
    const fileIds = new Set(profiles.flatMap((p) => [...(p.files || []).map((f) => f.fileId), ...IMAGES.map((k) => p.config[k])]));
    const scriptIds = new Set(profiles.flatMap((p) => (p.scripts || []).map((s) => s.scriptId)));
    const files = from.files.filter((f) => fileIds.has(f.id));
    if (quota !== null && files.reduce((n, f) => n + f.size, 0) > quota * GB) throw new HttpError(507, 'The storage of this organization is full ({max} GB)', { params: { max: quota } });
    for (const f of files) await fs.promises.copyFile(source.filePath(f), target.filePath(f));
    to.files = structuredClone(files);
    to.scripts = structuredClone(from.scripts.filter((s) => scriptIds.has(s.id)));
    to.profiles = profiles;
  }
  target.flush();
}
