import { randomToken } from './store.js';
import { HttpError } from './errors.js';

/** Checks a list of group ids from outside. */
export function checkGroups(store, ids) {
  if (!Array.isArray(ids) || !ids.every((id) => store.data.groups.some((g) => g.id === id))) throw new HttpError(400, 'Group not found');
  return [...new Set(ids)];
}

/** Groups of tablets. Every tablet knows its own groups; users can get access to all tablets in a group. */
export class Groups {
  constructor(store, devices) {
    Object.assign(this, { store, devices });
  }

  get list() {
    return this.store.data.groups;
  }

  get(id) {
    const g = this.list.find((x) => x.id === id);
    if (!g) throw new HttpError(404, 'Group not found');
    return g;
  }

  /** Whoever does not see all tablets only gets to know the groups that they have access to. */
  visible(user) {
    return user.admin || user.devices === 'all' ? this.list : this.list.filter((g) => user.groups?.includes(g.id));
  }

  /** Creates a group without `id`. `devices` is the complete list of tablets in it. */
  save(id, { name, devices }) {
    const old = id && this.get(id);
    const clean = name === undefined && old ? old.name : String(name ?? '').trim();
    if (!clean) throw new HttpError(400, 'The name cannot be empty');
    if (clean.length > 60) throw new HttpError(400, 'The name can be at most 60 characters');
    if (this.list.some((g) => g !== old && g.name.toLowerCase() === clean.toLowerCase())) throw new HttpError(409, 'This group already exists');
    const all = this.store.data.devices;
    if (devices !== undefined && !(Array.isArray(devices) && devices.every((d) => Object.hasOwn(all, d)))) throw new HttpError(400, 'Unknown tablet');
    const g = { ...old, id: old?.id || randomToken(6), name: clean };
    this.change(() => {
      this.store.data.groups = old ? this.list.map((x) => (x === old ? g : x)) : [...this.list, g];
      if (devices) for (const d of Object.values(all)) this.put(d, devices.includes(d.id) ? [...d.groups, g.id] : d.groups.filter((x) => x !== g.id));
    });
    return g;
  }

  /** Other groups can mean other profiles, so the tablets get their new settings as well. */
  change(fn) {
    const moved = this.moved = [];
    this.devices.reassign(fn);
    moved.forEach((id) => this.devices.emit('change', id));
  }

  put(d, ids) {
    const next = [...new Set(ids)];
    if (next.length === d.groups.length && next.every((x) => d.groups.includes(x))) return;
    d.groups = next;
    this.moved.push(d.id);
  }

  /** The groups of one tablet. */
  assign(id, ids) {
    const d = this.devices.get(id);
    const next = checkGroups(this.store, ids);
    this.change(() => this.put(d, next));
  }

  remove(id) {
    const g = this.get(id);
    const names = this.store.data.profiles.filter((p) => p.groups?.includes(id)).map((p) => p.name).join(', ');
    if (names) throw new HttpError(409, 'These profiles are assigned to this group: {names}. Take the group out of them first.', { params: { names } });
    const without = (ids = []) => ids.filter((x) => x !== id);
    this.change(() => {
      this.store.data.groups = this.list.filter((x) => x !== g);
      for (const d of Object.values(this.store.data.devices)) this.put(d, without(d.groups));
    });
    for (const x of [...this.store.data.users, ...this.store.data.enrollments]) x.groups = without(x.groups);
    this.store.flush();
    return g;
  }
}
