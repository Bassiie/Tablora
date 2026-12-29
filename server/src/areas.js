import { isDeepStrictEqual } from 'node:util';
import { randomToken } from './store.js';
import { checkGroups } from './groups.js';
import { HttpError } from './errors.js';

/** A tablet is only outside when it is this many metres past the edge; otherwise it would go in and out all the time while it lies there. */
const MARGIN = 25;
/** A tablet without a connection sends its positions later. Crossings from longer ago than this only change the state. */
export const LATE = 30 * 60_000;
const MAX_AREAS = 100;
const [MIN_RADIUS, MAX_RADIUS] = [100, 100_000];

const rad = (deg) => (deg * Math.PI) / 180;
/** Metres between two positions, on a sphere. */
export function distance(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** True for inside, false for outside, and null if the point is too close to the edge or too inaccurate to tell. */
export function decide(area, p) {
  const d = distance(area, p);
  if (d + p.accuracy <= area.radius) return true;
  return d - p.accuracy > area.radius + MARGIN ? false : null;
}

const place = ({ lat, lon, radius }) => ({ lat, lon, radius });

/**
 * For restoring a backup: where the tablets are does not go back in time, or the next position would look like a crossing. An area that is
 * different now starts as unknown.
 */
export function keepAreas(db, current) {
  const same = (db.areas || []).filter((a) => current.areas.some((x) => x.id === a.id && isDeepStrictEqual(place(x), place(a))));
  db.areaState = Object.fromEntries(Object.entries(current.areaState).map(([id, { at, inside }]) => [id, {
    at, inside: Object.fromEntries(Object.entries(inside).filter(([k]) => same.some((a) => a.id === k))),
  }]));
}

/**
 * Circles on the map. For every tablet `areaState` has the time of the last position that was looked at, and for each area whether the tablet
 * is inside; an area that is missing there is unknown. This is location data, so it never belongs in the view of a tablet.
 */
export class Areas {
  constructor(store, devices, locations, workflows) {
    Object.assign(this, { store, devices, locations, workflows });
    devices.on('location', (id, point) => this.receive(id, point));
    devices.on('change', (id) => this.check(id));
    devices.on('removed', (id) => this.forget(id));
    this.load();
  }

  get list() {
    return this.store.data.areas;
  }

  get state() {
    return this.store.data.areaState;
  }

  /** For after reading the data. */
  load() {
    for (const id of Object.keys(this.state)) this.check(id);
  }

  get(id) {
    const a = this.list.find((x) => x.id === id);
    if (!a) throw new HttpError(404, 'Area not found');
    return a;
  }

  applies(a, id) {
    return a.groups === 'all' || this.devices.get(id).groups.some((g) => a.groups.includes(g));
  }

  inside(a, id) {
    return this.state[id]?.inside[a.id] ?? null;
  }

  /** The areas of one tablet, and whether it is inside. */
  of(id) {
    return this.list.filter((a) => this.applies(a, id)).map((a) => ({ id: a.id, name: a.name, ...place(a), inside: this.inside(a, id) }));
  }

  /** For every area its tablets, and whether they are inside. */
  tablets() {
    const ids = Object.keys(this.store.data.devices);
    return Object.fromEntries(this.list.map((a) => [a.id, Object.fromEntries(ids.filter((id) => this.applies(a, id)).map((id) => [id, this.inside(a, id)]))]));
  }

  clean({ name, lat, lon, radius, groups }) {
    const label = String(name ?? '').replace(/\s+/g, ' ').trim();
    if (!label) throw new HttpError(400, 'The name cannot be empty');
    if (label.length > 60) throw new HttpError(400, 'The name can be at most 60 characters');
    if (!(Math.abs(lat) <= 90 && Math.abs(lon) <= 180) || ![lat, lon].every(Number.isFinite)) throw new HttpError(400, 'Fill in the centre as latitude and longitude');
    if (!Number.isInteger(radius) || radius < MIN_RADIUS || radius > MAX_RADIUS) throw new HttpError(400, 'Choose a radius from {min} to {max} metres', { params: { min: MIN_RADIUS, max: MAX_RADIUS } });
    // All tablets only when it says so; an empty list never means everything.
    if (groups !== 'all' && !groups?.length) throw new HttpError(400, 'Choose at least one group');
    return { name: label, lat, lon, radius, groups: groups === 'all' ? groups : checkGroups(this.store, groups) };
  }

  /** Creates an area without `id`. A new or moved area starts with the last known position and causes nothing. */
  save(id, body) {
    const old = id ? this.get(id) : null;
    if (!old && this.list.length >= MAX_AREAS) throw new HttpError(409, 'There can be at most {max} areas', { params: { max: MAX_AREAS } });
    const a = { id: old?.id || randomToken(6), ...this.clean({ ...old, ...body }) };
    if (this.list.some((x) => x !== old && x.name.toLowerCase() === a.name.toLowerCase())) throw new HttpError(409, 'This area already exists');
    if (old && !isDeepStrictEqual(place(old), place(a))) this.reset(a.id);
    this.store.data.areas = old ? this.list.map((x) => (x === old ? a : x)) : [...this.list, a];
    for (const d of Object.keys(this.store.data.devices)) {
      this.check(d);
      this.begin(a, d);
    }
    this.store.flush();
    return a;
  }

  remove(id) {
    const a = this.get(id);
    this.workflows.checkUnused({ area: id });
    this.store.data.areas = this.list.filter((x) => x !== a);
    this.reset(id);
    this.store.flush();
    return a;
  }

  /** Refuses to delete a group that an area needs. */
  checkUnused(group) {
    const names = this.list.filter((a) => a.groups.includes(group)).map((a) => a.name).join(', ');
    if (names) throw new HttpError(409, 'Still used by these areas: {names}. Change or delete them first.', { params: { names } });
  }

  reset(area) {
    for (const s of Object.values(this.state)) delete s.inside[area];
    this.workflows.cancel('area', area);
  }

  begin(a, id) {
    const latest = this.inside(a, id) === null && this.applies(a, id) && this.locations.wanted(id) && this.locations.latest(id);
    if (!latest) return;
    const inside = decide(a, latest);
    if (inside !== null) (this.state[id] ||= { at: latest.at, inside: {} }).inside[a.id] = inside;
  }

  forget(id) {
    delete this.state[id];
    this.store.save();
  }

  /** Something changed on a tablet: without reporting its location everything is unknown, and in other groups it has other areas. */
  check(id) {
    const s = this.state[id];
    if (!s) return;
    if (!this.store.data.devices[id] || !this.locations.wanted(id)) this.forget(id);
    else {
      const gone = Object.keys(s.inside).filter((k) => !this.list.some((a) => a.id === k && this.applies(a, id)));
      if (!gone.length) return;
      for (const k of gone) delete s.inside[k];
      this.store.save();
    }
    this.devices.emit('located', id);
  }

  /** Points come in one by one, oldest first. */
  receive(id, point, now = Date.now()) {
    if (!this.locations.wanted(id)) return; // the answer to "Locate now"
    const s = (this.state[id] ||= { at: 0, inside: {} });
    if (point.at <= s.at) return;
    s.at = point.at;
    for (const a of this.list) {
      if (!this.applies(a, id)) continue;
      const before = s.inside[a.id];
      const inside = decide(a, point);
      if (inside === null || inside === before) continue;
      s.inside[a.id] = inside;
      if (before !== undefined && now - point.at <= LATE) this.workflows.event('area', id, a.id, now);
    }
    this.store.save();
  }
}
