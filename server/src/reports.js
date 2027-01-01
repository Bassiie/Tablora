import { setImmediate as breathe } from 'node:timers/promises';
import { STATUS } from './attestation.js';
import { COLUMNS as ACCESS } from './accessReview.js';
import { AGENT_PACKAGE } from './devices.js';
import { HttpError } from './errors.js';
import { translate } from './i18n.js';
import { KINDS } from './tabletLogs.js';
import { APPS, isoDay } from './usage.js';

const DAY = 24 * 3600_000;
const MAX_DAYS = 90;
const BATCH = 1000;
/** Only for users with the permission "usage" on the tablet. */
const USAGE = ['usage', 'usageApps'];
/** The same for "logs". */
const LOGS = ['security', 'network'];
/** Only as CSV, because these can be very long. */
const LONG = ['measurements', 'metrics', 'usageApps', ...LOGS];

/** Values come from the tablet, so they can be anything. */
const text = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');
const number = (v, digits = 0) => (Number.isFinite(v) ? Number(v.toFixed(digits)) : null);
const per = (v, unit, digits) => (v === null ? null : number(v / unit, digits));

/** Titles are English templates for the dictionaries. A column with `time` holds milliseconds. */
const COLUMNS = {
  tablets: [
    { msg: 'Tablet' }, { msg: 'Groups' }, { msg: 'Profiles' }, { msg: 'Model' }, { msg: 'Android' }, { msg: 'Security patch' }, { msg: 'MDM app' },
    { msg: 'Last seen', time: true }, { msg: 'Battery', unit: '%' }, { msg: 'Free storage', unit: 'GB' }, { msg: 'Compliance' },
  ],
  inventory: [
    { msg: 'Tablet' }, { msg: 'Groups' }, { msg: 'Manufacturer' }, { msg: 'Model' }, { msg: 'Serial number' }, { msg: 'Wifi MAC address' }, { msg: 'IMEI' },
    { msg: 'Place' }, { msg: 'Owner' }, { msg: 'Warranty until' }, { msg: 'Note' }, { msg: 'Added on', time: true },
  ],
  availability: [
    { msg: 'Tablet' }, { msg: 'Groups' }, { msg: 'Measurements' }, { msg: 'With a connection', unit: '%' }, { msg: 'Lowest battery', unit: '%' },
    { msg: 'Average battery', unit: '%' }, { msg: 'Highest battery temperature', unit: '°C' }, { msg: 'Lowest free storage', unit: '%' },
  ],
  apps: [{ msg: 'Tablet' }, { msg: 'Groups' }, { msg: 'Package' }, { msg: 'Version' }, { msg: 'Version code' }],
  compliance: [{ msg: 'Tablet' }, { msg: 'Groups' }, { msg: 'Profiles' }, { msg: 'Status' }, { msg: 'Problem' }, { msg: 'Authenticity' }, { msg: 'Last seen', time: true }],
  usage: [
    { msg: 'Tablet' }, { msg: 'Groups' }, { msg: 'Mobile data', unit: 'MB' }, { msg: 'Data over wifi', unit: 'MB' }, { msg: 'Screen time', unit: 'min' }, { msg: 'Days with data' },
  ],
  usageApps: [
    { msg: 'Tablet' }, { msg: 'Day' }, { msg: 'Package' }, { msg: 'Mobile data', unit: 'MB' }, { msg: 'Data over wifi', unit: 'MB' }, { msg: 'Screen time', unit: 'min' },
  ],
  security: [{ msg: 'Tablet' }, { msg: 'Time', time: true }, { msg: 'Kind' }, { msg: 'Event' }],
  network: [{ msg: 'Tablet' }, { msg: 'Hour', time: true }, { msg: 'App' }, { msg: 'Address' }, { msg: 'Port' }, { msg: 'Times' }],
  access: ACCESS,
  log: [{ msg: 'Time', time: true }, { msg: 'Who' }, { msg: 'What' }, { msg: 'On what' }],
  measurements: [
    { msg: 'Tablet' }, { msg: 'Time', time: true }, { msg: 'Connection' }, { msg: 'Battery', unit: '%' }, { msg: 'Battery temperature', unit: '°C' },
    { msg: 'Wifi signal', unit: 'dBm' }, { msg: 'Free storage', unit: '%' }, { msg: 'Free memory', unit: '%' },
  ],
  metrics: [{ msg: 'Tablet' }, { msg: 'Measurement' }, { msg: 'Time', time: true }, { msg: 'Value' }, { msg: 'Unit' }],
};

/**
 * Spreadsheets run a cell that starts like a formula; an apostrophe prevents that. Some split on semicolons or tabs instead of commas,
 * and then do not see our quotes, so the start of every part counts.
 */
const harmless = (s) => s.replace(/(^|[;\t\r\n])(?=(?:"|[^\S\t\r\n])*[=+\-@])|^(?=[\t\r\n])/g, "$1'");
const quoted = (s) => `"${harmless(String(s)).replaceAll('"', '""')}"`;
const line = (cells) => `${cells.join(',')}\r\n`;

/** Every report is a list of columns with rows. A cell is a text, a number, null, or { msg, params } that still has to be translated, or a list of those. */
export class Reports {
  /** `view` gives a tablet as this user may see it, `used` the usage of its apps. */
  constructor(store, auth, groups, view, used, review, tabletLogs) {
    const { database } = store;
    Object.assign(this, { store, auth, groups, view, used, review, tabletLogs });
    // Without a connection there is a measurement without values.
    this.summary = database.prepare(`SELECT count(*) AS total, count(coalesce(battery, temp, wifi, storage, memory)) AS online,
      min(battery) AS low, avg(battery) AS average, max(temp) AS heat, min(storage) AS storage FROM measurements WHERE device = ? AND at >= ?`);
    this.next = database.prepare(`SELECT at, battery, temp, wifi, storage, memory FROM measurements WHERE device = ? AND at > ? ORDER BY at LIMIT ${BATCH}`);
    this.samples = database.prepare(`SELECT at, value FROM samples WHERE metric = ? AND device = ? AND at > ? ORDER BY at LIMIT ${BATCH}`);
  }

  /** Checks everything first, so that a refusal comes before the first row. */
  open(user, name, { days = 7, group = '', tablets } = {}) {
    if (!Object.hasOwn(COLUMNS, name)) throw new HttpError(404, 'Not found');
    if (['log', 'access'].includes(name) && !user.admin) throw new HttpError(403, 'Administrators only');
    if (USAGE.includes(name) && !this.auth.has(user, 'usage')) throw new HttpError(403, 'You do not have permission for this');
    if (LOGS.includes(name) && !this.auth.has(user, 'logs')) throw new HttpError(403, 'You do not have permission for this');
    if (name === 'apps' && !this.auth.has(user, 'apps')) throw new HttpError(403, 'You do not have permission for this');
    const period = Number(days);
    if (!Number.isInteger(period) || period < 1 || period > MAX_DAYS) throw new HttpError(400, 'Choose a period from 1 to {max} days', { params: { max: MAX_DAYS } });
    const since = Date.now() - period * DAY;
    const rows = name === 'log' ? this.log(since) : name === 'access' ? [this.review.rows(user)] : this[name](this.select(user, group, tablets), since);
    return { columns: COLUMNS[name], batches: this.batches(rows) };
  }

  /** The tablets that this user may see, in the group (or 'none') and the list of ids if those are given. */
  select(user, group, ids) {
    const groups = this.groups.visible(user);
    if (group && group !== 'none' && !groups.some((g) => g.id === group)) throw new HttpError(404, 'Group not found');
    const seen = Object.keys(this.store.data.devices).filter((id) => this.auth.can(user, id));
    const wanted = ids === undefined ? seen : String(ids).split(',');
    if (!wanted.every((id) => seen.includes(id))) throw new HttpError(404, 'Tablet not found');
    const names = (list, chosen) => list.filter((x) => chosen.includes(x.id)).map((x) => x.name).sort((a, b) => a.localeCompare(b)).join(', ');
    return seen.filter((id) => wanted.includes(id)).map((id) => this.view(user, id))
      .filter((d) => !group || (group === 'none' ? !d.groups.length : d.groups.includes(group)))
      .map((d) => ({ ...d, groupNames: names(groups, d.groups), profileNames: names(this.store.data.profiles, d.activeProfileIds), seenAt: d.online ? Date.now() : d.lastSeen }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  *tablets(devices) {
    yield devices.map(({ info, state, compliance: c, ...d }) => [
      d.name, d.groupNames, d.profileNames, `${text(info.manufacturer)} ${text(info.model)}`.trim(), text(info.android), text(info.patch), text(info.versionName),
      d.seenAt, number(state.battery), number(state.storageFree && state.storageFree / 1e9, 1),
      !c ? { msg: 'Not checked' } : c.length ? { msg: 'Not compliant: {count} problem(s)', params: { count: c.length } } : { msg: 'Compliant' },
    ]);
  }

  *inventory(devices) {
    yield devices.map(({ info, inventory = {}, ...d }) => [
      d.name, d.groupNames, text(info.manufacturer), text(info.model), text(info.serial), text(info.wifiMac), text(info.imei),
      text(inventory.place), text(inventory.owner), text(inventory.warranty), text(inventory.note), d.enrolledAt,
    ]);
  }

  *availability(devices, since) {
    for (const d of devices) {
      const m = this.summary.get(d.id, since);
      yield [[d.name, d.groupNames, m.total, m.total ? number((m.online / m.total) * 100, 1) : null, m.low, number(m.average, 1), m.heat, m.storage]];
    }
  }

  /** The tablet only reports version codes; the name of a version is known if its APK was uploaded. */
  *apps(devices) {
    const names = new Map(this.store.data.releases.map((r) => [`${r.package} ${r.versionCode}`, r.versionName]));
    for (const { info, ...d } of devices) {
      yield Object.entries(info.packages || {}).sort(([a], [b]) => a.localeCompare(b)).map(([p, code]) =>
        [d.name, d.groupNames, p, text(p === AGENT_PACKAGE ? info.versionName : names.get(`${p} ${code}`)), number(code)]);
    }
  }

  /** One row per problem. The other tablets are in it too, because a tablet that is not checked is not the same as one without problems. */
  *compliance(devices) {
    for (const d of devices) {
      const row = (status, problem = '') => [d.name, d.groupNames, d.profileNames, status, problem, STATUS[d.attestation?.status] || { msg: 'Not checked' }, d.seenAt];
      if (d.compliance?.length) yield d.compliance.map((c) => row({ msg: 'Not compliant' }, c));
      else yield [row(d.compliance ? { msg: 'Compliant' } : { msg: 'Not checked' })];
    }
  }

  /** Per tablet over the whole period. Days are those of the tablet itself. */
  *usage(devices, since) {
    for (const d of devices) {
      const { days, mobile, wifi, seconds } = this.used.total(d.id, isoDay(since));
      yield [[d.name, d.groupNames, per(mobile, 1e6, 1), per(wifi, 1e6, 1), per(seconds, 60), days]];
    }
  }

  *usageApps(devices, since) {
    for (const d of devices) {
      for (const day of this.used.days(d.id, isoDay(since))) {
        yield this.used.apps(d.id, day, day).map((a) => [d.name, day, APPS[a.app] || a.app, per(a.mobile, 1e6, 3), per(a.wifi, 1e6, 3), per(a.seconds, 60, 1)]);
      }
    }
  }

  *security(devices, since) {
    for (const d of devices) for (const rows of this.tabletLogs.events(d.id, since, BATCH)) yield rows.map((r) => [d.name, r.at, KINDS[r.kind], { msg: r.msg, params: r.params }]);
  }

  *network(devices, since) {
    for (const d of devices) for (const rows of this.tabletLogs.connections(d.id, since)) yield rows.map((r) => [d.name, r.hour, r.app, r.host, r.port || null, r.count]);
  }

  *log(since) {
    yield* this.lines({ since });
  }

  *lines(filter) {
    let rows, before;
    do {
      rows = this.store.log({ ...filter, before, limit: BATCH });
      yield rows.map((a) => [a.at, a.user, { msg: a.action, params: a.params }, a.target]);
      before = rows.at(-1)?.id;
    } while (rows.length === BATCH);
  }

  /** The lines of the log that were searched for, however old, for csv(). */
  found(filter) {
    return { columns: COLUMNS.log, batches: this.batches(this.lines(filter)) };
  }

  /** In parts, because this can be hundreds of thousands of rows. */
  *measurements(devices, since) {
    for (const d of devices) {
      let rows, last = since - 1;
      do {
        rows = this.next.all(d.id, last);
        yield rows.map((r) => {
          const online = [r.battery, r.temp, r.wifi, r.storage, r.memory].some((v) => v !== null);
          return [d.name, r.at, online ? { msg: 'Online' } : { msg: 'Offline' }, r.battery, r.temp, r.wifi, r.storage, r.memory];
        });
        last = rows.at(-1)?.at;
      } while (rows.length === BATCH);
    }
  }

  /** The values that administrators chose to save, see metrics.js. */
  *metrics(devices, since) {
    for (const d of devices) {
      for (const m of this.store.data.metrics) {
        let rows, last = since - 1;
        do {
          rows = this.samples.all(m.id, d.id, last);
          yield rows.map((r) => [d.name, m.name, r.at, r.value, m.unit]);
          last = rows.at(-1)?.at;
        } while (rows.length === BATCH);
      }
    }
  }

  /** Between two batches other requests get their turn. */
  async *batches(rows) {
    for (const batch of rows) {
      yield batch;
      await breathe();
    }
  }

  /** For the page, which shows everything except the separate measurements and values. */
  async table(user, name, query) {
    if (LONG.includes(name)) throw new HttpError(404, 'Not found');
    const { columns, batches } = this.open(user, name, query);
    const rows = [];
    for await (const batch of batches) rows.push(...batch);
    return { columns, rows };
  }

  /** Pieces of a CSV file. Times are in UTC, in a form that spreadsheets recognize. */
  async *csv({ columns, batches }, language) {
    const cell = (v, { time }) => {
      if (v === null || v === undefined || v === '') return '';
      if (time) return new Date(v).toISOString().slice(0, 19).replace('T', ' ');
      if (Array.isArray(v)) return quoted(v.map((x) => translate(language, x.msg, x.params)).join(', '));
      return typeof v === 'number' ? String(v) : quoted(v.msg ? translate(language, v.msg, v.params) : v);
    };
    const unit = (c) => (c.time ? 'UTC' : c.unit);
    yield `\uFEFF${line(columns.map((c) => quoted(translate(language, c.msg) + (unit(c) ? ` (${unit(c)})` : ''))))}`;
    for await (const rows of batches) yield rows.map((r) => line(r.map((v, i) => cell(v, columns[i])))).join('');
  }
}
