import { randomToken } from './store.js';
import { HttpError } from './errors.js';
import { cleanRules, fits } from './groupRules.js';

const HOUR = 3600_000;
/** A profile of the group can change what the rule is about, such as an app. After joining so often within an hour, a tablet stays out of the group for a while. */
const MAX_JOINS = 5;
export const byRule = () => new HttpError(409, 'The tablets in this group follow from its rules, so they cannot be chosen by hand');

/** Checks a list of group ids from outside. */
export function checkGroups(store, ids) {
  if (!Array.isArray(ids) || !ids.every((id) => store.data.groups.some((g) => g.id === id))) throw new HttpError(400, 'Group not found');
  return [...new Set(ids)];
}

/**
 * Groups of tablets. Every tablet knows its own groups; users can get access to all tablets in a group. A group with `rules` fills itself: the
 * tablets that fit have it among their groups like any other, so the rest of the server does not have to know the difference.
 */
export class Groups {
  constructor(store, devices) {
    Object.assign(this, { store, devices, blocked: new Map(), joins: new Map() }); // both per `${tablet} ${group}`
    this.around = (change) => change(); // the app closes screens that lose access
    this.manages = (user) => user.admin; // the app knows who else may manage groups
    devices.on('described', (id) => this.refresh([id]));
    devices.on('removed', (id) => { for (const m of [this.blocked, this.joins]) for (const k of m.keys()) if (k.startsWith(`${id} `)) m.delete(k); });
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
    if (this.manages(user)) return this.list.map((g) => (g.rules ? { ...g, blocked: this.problems(g) } : g));
    return this.list.filter((g) => user.devices === 'all' || user.groups?.includes(g.id)).map(({ id, name }) => ({ id, name }));
  }

  /** The groups with rules that this tablet fits. */
  wanted(d) {
    return this.list.filter((g) => g.rules && fits(g.rules, d)).map((g) => g.id);
  }

  /** The tablets that would be in a group with these rules. */
  preview(rules) {
    const clean = cleanRules(rules);
    return Object.values(this.store.data.devices).filter((d) => fits(clean, d)).map((d) => d.id);
  }

  /** Why tablets are not in this group although they fit, or the other way around. */
  problems(g) {
    return Object.values(this.store.data.devices).filter((d) => d.groups.includes(g.id) !== fits(g.rules, d)).flatMap((d) => this.blocked.get(`${d.id} ${g.id}`) || []);
  }

  /** Only who manages groups decides who is in a group, so others cannot do that with a name or the inventory either. `next` is the tablet after the change. */
  checkChange(user, d, next) {
    if (!this.manages(user) && this.wanted(d).join() !== this.wanted(next).join()) throw new HttpError(403, 'With this change the tablet would change groups. Only administrators can do that');
  }

  /**
   * Puts tablets in the groups that they fit and takes them out of the others, after something about them changed and every minute, because a
   * security patch gets older by itself. Nothing happens for a tablet that is already right.
   */
  refresh(ids = Object.keys(this.store.data.devices)) {
    try {
      const todo = ids.flatMap((id) => {
        const d = this.devices.get(id);
        const next = this.next(d);
        return next.length === d.groups.length && next.every((x) => d.groups.includes(x)) ? [] : [[d, next]];
      });
      if (!todo.length) return;
      if (this.move(todo)) return;
      // The profiles of some tablet contradict each other then. The others go on, and that tablet does as much as possible.
      for (const [d, next] of todo) {
        if (this.move([[d, next]])) continue;
        const changes = [...d.groups.filter((x) => !next.includes(x)), ...next.filter((x) => !d.groups.includes(x))];
        for (const g of changes) this.move([[d, d.groups.includes(g) ? d.groups.filter((x) => x !== g) : [...d.groups, g]]], g);
      }
    } catch (e) {
      console.error('Updating the groups failed', e);
    }
  }

  /** The groups that this tablet should have now. */
  next(d) {
    const wanted = this.wanted(d);
    return [...d.groups.filter((x) => !this.list.find((g) => g.id === x)?.rules), ...wanted.filter((g) => {
      const key = `${d.id} ${g}`;
      if (d.groups.includes(g)) return true;
      if ((this.joins.get(key) || []).filter((at) => Date.now() - at < HOUR).length < MAX_JOINS) return true;
      this.block(d, g, new HttpError(409, 'Tablet {name} keeps joining and leaving this group, so it stays out for a while', { params: { name: d.name } }));
      return false;
    })];
  }

  /** Returns false if the profiles do not allow it. `group` is the only one that changes, if it is certain which one causes that. */
  move(todo, group) {
    const before = todo.map(([d]) => d.groups);
    try {
      this.around(() => this.change(() => todo.forEach(([d, next]) => this.put(d, next))));
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      if (group) this.block(todo[0][0], group, e);
      return false;
    }
    todo.forEach(([d, next], i) => {
      for (const g of next.filter((x) => !before[i].includes(x))) {
        const key = `${d.id} ${g}`;
        this.joins.set(key, [...(this.joins.get(key) || []), Date.now()].slice(-MAX_JOINS));
        this.blocked.delete(key);
      }
      this.store.audit('Tablora', 'Groups changed by rules', [d.name, ...this.list.filter((g) => next.includes(g.id)).map((g) => g.name)].join(', '));
    });
    return true;
  }

  block(d, group, { message, template = message, params }) {
    const key = `${d.id} ${group}`;
    if (this.blocked.get(key)?.message === message) return; // tried again every minute
    this.blocked.set(key, { message, msg: template, params });
    this.store.audit('Tablora', 'Tablet does not follow the rules of the group', `${this.get(group).name}: ${message}`);
    this.around(() => {}); // open screens show it
  }

  /** Creates a group without `id`. `devices` is the complete list of tablets in it. With `rules` the group fills itself; null makes it one by hand again, with the tablets that it has. */
  save(id, { name, devices, rules }) {
    const old = id && this.get(id);
    const clean = name === undefined && old ? old.name : String(name ?? '').trim();
    if (!clean) throw new HttpError(400, 'The name cannot be empty');
    if (clean.length > 60) throw new HttpError(400, 'The name can be at most 60 characters');
    if (this.list.some((g) => g !== old && g.name.toLowerCase() === clean.toLowerCase())) throw new HttpError(409, 'This group already exists');
    const all = this.store.data.devices;
    if (devices !== undefined && !(Array.isArray(devices) && devices.every((d) => Object.hasOwn(all, d)))) throw new HttpError(400, 'Unknown tablet');
    const { rules: had, ...rest } = old || {};
    const filled = rules === undefined ? had : rules && cleanRules(rules);
    if (filled && devices !== undefined) throw byRule();
    const g = { ...rest, id: old?.id || randomToken(6), name: clean, ...(filled && { rules: filled }) };
    this.change(() => {
      this.store.data.groups = old ? this.list.map((x) => (x === old ? g : x)) : [...this.list, g];
      if (devices || filled) for (const d of Object.values(all)) this.put(d, (filled ? fits(filled, d) : devices.includes(d.id)) ? [...d.groups, g.id] : d.groups.filter((x) => x !== g.id));
    });
    if (filled && !had) for (const e of this.store.data.enrollments) e.groups = e.groups?.filter((x) => x !== g.id);
    this.store.flush();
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
    if (this.list.some((g) => g.rules && next.includes(g.id) !== d.groups.includes(g.id))) throw byRule();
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
    for (const x of [...this.store.data.users, ...this.store.data.accounts, ...this.store.data.tokens, ...this.store.data.enrollments]) x.groups = without(x.groups);
    this.store.flush();
    return g;
  }
}
