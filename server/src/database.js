import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isSealed, unseal } from './vault.js';

export const DB_FILE = 'tablora.db';

/** Everything with an id of its own: one table per kind, with a tablet, profile, user and so on per row, as JSON. */
export const COLLECTIONS = ['devices', 'profiles', 'groups', 'releases', 'files', 'updates', 'appSources', 'rollouts', 'workflows', 'areas', 'scripts', 'metrics', 'users', 'roles', 'accounts', 'tokens', 'enrollments'];
/** The other parts, such as the settings of the server, are rows in the table "state". */
const CONFIG = [
  ...COLLECTIONS.map((name) => `CREATE TABLE IF NOT EXISTS ${name} (id TEXT PRIMARY KEY, position INTEGER NOT NULL, data TEXT NOT NULL CHECK (json_valid(data))) WITHOUT ROWID`),
  'CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL CHECK (json_valid(value))) WITHOUT ROWID',
  'CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, user TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, params TEXT)',
  'CREATE INDEX IF NOT EXISTS audit_at ON audit (at)',
];

/** Bytes in one value; a backup from somebody else can have anything in it. */
const LONGEST = 2000;

/** What tablets measured. Every table has a column `device`, so everything about a tablet can be removed. */
const TABLES = {
  measurements: {
    columns: ['device', 'at', 'battery', 'temp', 'wifi', 'storage', 'memory'],
    sql: 'device TEXT NOT NULL, at INTEGER NOT NULL, battery REAL, temp REAL, wifi REAL, storage REAL, memory REAL, PRIMARY KEY (device, at)',
  },
  locations: {
    columns: ['device', 'at', 'id', 'lat', 'lon', 'accuracy'],
    sql: 'device TEXT NOT NULL, at INTEGER NOT NULL, id TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, accuracy REAL NOT NULL, PRIMARY KEY (device, at, id), UNIQUE (device, id)',
  },
  // Per calendar day of the tablet. An empty name is the whole tablet, which is more than its apps together.
  usage_data: {
    columns: ['device', 'day', 'app', 'mobile', 'wifi'],
    sql: 'device TEXT NOT NULL, day TEXT NOT NULL, app TEXT NOT NULL, mobile INTEGER NOT NULL, wifi INTEGER NOT NULL, PRIMARY KEY (device, day, app)',
  },
  usage_screen: {
    columns: ['device', 'day', 'app', 'seconds'],
    sql: 'device TEXT NOT NULL, day TEXT NOT NULL, app TEXT NOT NULL, seconds INTEGER NOT NULL, PRIMARY KEY (device, day, app)',
  },
  security_events: {
    columns: ['device', 'at', 'id', 'tag', 'level', 'data'],
    sql: 'device TEXT NOT NULL, at INTEGER NOT NULL, id TEXT NOT NULL, tag INTEGER NOT NULL, level INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (device, at, id)',
  },
  // Added up per hour. Port 0 is a name that was looked up.
  network_events: {
    columns: ['device', 'hour', 'app', 'host', 'port', 'count'],
    sql: 'device TEXT NOT NULL, hour INTEGER NOT NULL, app TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (device, hour, app, host, port)',
  },
  // What was already received from the logs of a tablet.
  log_batches: {
    columns: ['device', 'id', 'at'],
    sql: 'device TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (device, id)',
  },
  // The value is a number or a text, so its column has no type.
  samples: {
    columns: ['metric', 'device', 'at', 'value'],
    sql: 'metric TEXT NOT NULL, device TEXT NOT NULL, at INTEGER NOT NULL, value NOT NULL, PRIMARY KEY (metric, device, at)',
  },
};

/**
 * After a power failure in the middle of writing, SQLite undoes the half of it as soon as somebody opens the database who may write. Whoever may only
 * read gets an error instead, so this has to come first. A file that is really damaged stays as it is.
 */
function finish(file) {
  if (!fs.existsSync(`${file}-journal`)) return;
  let db;
  try {
    db = new DatabaseSync(file);
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000');
    db.prepare('SELECT count(*) FROM sqlite_schema').get();
  } catch { /* whoever opens it next gets the error */ } finally {
    db?.close();
  }
}

/** Whether the file is an undamaged database. */
export function intact(file) {
  finish(file);
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare('PRAGMA quick_check').get().quick_check === 'ok';
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/** In a table: columns with a type and simple constraints. Nothing that is calculated, and no check except the one that we use ourselves. */
const TABLE = /^CREATE TABLE (IF NOT EXISTS )?\w+ ?\([\w\s,()]+\)( WITHOUT ROWID)?$/i;
const INDEX = /^CREATE (UNIQUE )?INDEX (IF NOT EXISTS )?\w+ ON \w+ ?\([\w\s,]+\)$/i;

/**
 * Whether a database from outside only has ordinary tables. A view, a trigger or a calculated column in it is a program that runs as soon as we read
 * the table, and can go on forever. `max` is the largest size of the file.
 */
export function ordinary(file, max) {
  if (max && fs.statSync(file).size > max) return false;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA trusted_schema = OFF');
    return db.prepare('SELECT type, name, sql FROM sqlite_schema').all().every(({ type, name, sql }) => {
      if (sql === null) return type === 'index' && name.startsWith('sqlite_autoindex_');
      const text = sql.replace(/ CHECK \(json_valid\(\w+\)\)/g, '');
      return (type === 'table' && TABLE.test(text) && !/\b(check|generated|as|default|collate|references)\b/i.test(text)) || (type === 'index' && INDEX.test(text));
    });
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

const logLine = ({ params, ...x }) => ({ ...x, ...(params && { params: JSON.parse(params) }) });

/** Where the encrypted rows are: table, column with the id, column with the content. */
const SEALED = [...COLLECTIONS.map((name) => [name, 'id', 'data']), ['state', 'key', 'value']];
/** The content of a row as JSON. An encrypted row is a JSON text with the encrypted content in it. */
const readRow = (vault, table, id, json) => (json.startsWith('"') && isSealed(JSON.parse(json)) ? unseal(vault, JSON.parse(json), `${table}:${id}`) : json);
const writeRow = (vault, table, id, json) => (vault ? JSON.stringify(vault.seal(json, `${table}:${id}`)) : json);

/** The configuration in an open database, or null if there is none in it yet. */
function load(db, vault) {
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((t) => t.name));
  if (!tables.has('state')) return null;
  const data = Object.fromEntries(db.prepare('SELECT key, value FROM state').all().map((r) => [r.key, JSON.parse(readRow(vault, 'state', r.key, r.value))]));
  if (data.version === undefined) return null;
  // A backup of an older version can lack a table.
  for (const name of COLLECTIONS.filter((x) => tables.has(x))) {
    const rows = db.prepare(`SELECT id, data FROM ${name} ORDER BY position`).all().map((r) => [r.id, JSON.parse(readRow(vault, name, r.id, r.data))]);
    data[name] = name === 'devices' ? Object.fromEntries(rows) : rows.map(([, x]) => x);
  }
  return data;
}

/** The users in a database that another server keeps up to date. */
export function readUsers(file, vault) {
  finish(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000');
    const { users, roles } = load(db, vault);
    return { users, roles };
  } finally {
    db.close();
  }
}

/** The ids of the tablets in a database that is not in use. They are readable without the key. */
export function deviceIds(file) {
  finish(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT id FROM devices').all().map((r) => r.id);
  } finally {
    db.close();
  }
}

/** Everything that a backup holds, apart from the measurements: those are taken over by `restore`. `max` is how much of it may be read into memory. */
export function readBackup(file, vault, max) {
  finish(file);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000');
    if (max) {
      const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((t) => t.name));
      const sizes = [...SEALED.map(([name, id, column]) => [name, `length(CAST(${id} AS BLOB)) + length(CAST(${column} AS BLOB))`]), ['audit', "length(CAST(action || target || user || coalesce(params, '') AS BLOB)) + 50"]]
        .filter(([name]) => tables.has(name)).map(([name, sql]) => db.prepare(`SELECT coalesce(sum(${sql}), 0) AS n FROM ${name}`).get().n);
      if (sizes.reduce((a, b) => a + b, 0) > max) throw new Error('size');
    }
    return { ...load(db, vault), audit: db.prepare('SELECT at, user, action, target, params FROM audit ORDER BY id').all().map(logLine) };
  } finally {
    db.close();
  }
}

/** The SQLite database in which everything is kept, except uploaded files and certificates. */
export class Database {
  /** `vault` encrypts the configuration; the log and the measurements stay as they are. */
  constructor(dir, vault = null) {
    this.vault = vault;
    this.file = path.join(dir, DB_FILE);
    if (!fs.existsSync(this.file)) this.adopt(path.join(dir, 'metrics.db'));
    // Starting with an empty one would let anybody in the network set up the server again.
    else if (fs.statSync(this.file).size && !intact(this.file)) {
      throw new Error(`The database ${this.file} is damaged. Move it to another folder, start the server, set it up again and restore the last backup.`);
    }
    fs.closeSync(fs.openSync(this.file, 'a', 0o600));
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON'); // reset.js can be reading
    this.transaction(() => {
      for (const sql of CONFIG) this.db.exec(sql);
      for (const [name, t] of Object.entries(TABLES)) this.db.exec(`CREATE TABLE IF NOT EXISTS ${name} (${t.sql}) WITHOUT ROWID`);
    });
    this.written = new Map([...COLLECTIONS, 'state'].map((name) => [name, new Map()]));
  }

  /** Until 0.9.0 there was a separate database, with only measurements and locations. */
  adopt(old) {
    if (!fs.existsSync(old)) return;
    // This also finishes what an unexpected stop interrupted; the file with that has the old name.
    if (intact(old)) return fs.renameSync(old, this.file);
    console.warn('The old database with measurements is damaged; it is kept as metrics.db.damaged and a new one is started');
    fs.renameSync(old, `${old}.damaged`);
    // It belongs to the damaged file and must not be applied to the new one.
    fs.rmSync(`${old}-journal`, { force: true });
  }

  prepare(sql) {
    return this.db.prepare(sql);
  }

  /** Everything or nothing; also much faster for many rows. */
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  load() {
    return load(this.db, this.vault);
  }

  /** Whether something is still readable although there is a key: then the key is new. */
  get exposed() {
    return !!this.vault && SEALED.some(([name, , column]) => this.prepare(`SELECT 1 FROM ${name} WHERE ${column} NOT LIKE '"sealed:%' LIMIT 1`).get());
  }

  /** Writes the file again, so that nothing of what was replaced can be found in it. */
  compact() {
    this.db.exec('VACUUM');
  }

  /** Writes the rows that differ from what is in the database, and new lines for the log. `fresh` clears the log first. */
  save(data, lines, fresh = false) {
    const jobs = [];
    const next = new Map();
    const compare = (name, rows, put) => {
      const old = this.written.get(name);
      for (const [id, row] of rows) if (old.get(id) !== row.key) jobs.push([put, row.values()]);
      const gone = `DELETE FROM ${name} WHERE ${name === 'state' ? 'key' : 'id'} = ?`;
      for (const id of old.keys()) if (!rows.has(id)) jobs.push([gone, [id]]);
      next.set(name, new Map([...rows].map(([id, row]) => [id, row.key])));
    };
    for (const name of COLLECTIONS) {
      const list = data[name] || [];
      const items = name === 'devices' ? Object.entries(list) : list.filter((x) => typeof x?.id === 'string').map((x) => [x.id, x]);
      compare(name, new Map(items.map(([id, x], i) => {
        const json = JSON.stringify(x);
        return [id, { key: `${i} ${json}`, values: () => [id, i, writeRow(this.vault, name, id, json)] }];
      })), `INSERT OR REPLACE INTO ${name} (id, position, data) VALUES (?, ?, ?)`);
    }
    const others = Object.entries(data).filter(([k, v]) => !COLLECTIONS.includes(k) && v !== undefined);
    compare('state', new Map(others.map(([k, v]) => {
      const json = JSON.stringify(v);
      return [k, { key: json, values: () => [k, writeRow(this.vault, 'state', k, json)] }];
    })), 'INSERT OR REPLACE INTO state (key, value) VALUES (?, ?)');
    if (!jobs.length && !lines.length && !fresh) return;
    this.transaction(() => {
      const statements = new Map();
      for (const [sql, values] of jobs) {
        if (!statements.has(sql)) statements.set(sql, this.prepare(sql));
        statements.get(sql).run(...values);
      }
      if (fresh) this.db.exec('DELETE FROM audit');
      const add = this.prepare('INSERT INTO audit (at, user, action, target, params) VALUES (?, ?, ?, ?, ?)');
      for (const x of lines) add.run(x.at, String(x.user), String(x.action), String(x.target ?? ''), x.params ? JSON.stringify(x.params) : null);
    });
    this.written = next;
  }

  /** Lines of the log, the newest first. `before` is the id of a line. `text` is somewhere in what the line is about; `user` and `action` are exact. */
  log({ since = 0, until = Number.MAX_SAFE_INTEGER, before = Number.MAX_SAFE_INTEGER, limit = -1, user = null, action = null, text = null } = {}) {
    return this.prepare(`SELECT id, at, user, action, target, params FROM audit WHERE at >= ? AND at <= ? AND id < ? AND (?4 IS NULL OR user = ?4) AND (?5 IS NULL OR action = ?5)
      AND (?6 IS NULL OR instr(lower(target), lower(?6)) OR instr(lower(user), lower(?6)) OR instr(lower(coalesce(params, '')), lower(?6))) ORDER BY id DESC LIMIT ?7`)
      .all(since, until, before, user, action, text, limit).map(logLine);
  }

  /** Who and what is in the log, to choose from. */
  logChoices() {
    const list = (column) => this.prepare(`SELECT DISTINCT ${column} AS x FROM audit`).all().map((r) => r.x);
    return { users: list('user'), actions: list('action') };
  }

  remove(device) {
    for (const name of Object.keys(TABLES)) this.prepare(`DELETE FROM ${name} WHERE device = ?`).run(device);
  }

  /** Writes a copy for a backup. It is readable without our key, because a backup has to work on another server, unless `sealed`. */
  snapshot(file, sealed = false) {
    fs.writeFileSync(file, '', { mode: 0o600 });
    this.prepare('VACUUM INTO ?').run(file);
    if (!this.vault || sealed) return;
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA trusted_schema = OFF; BEGIN');
      for (const [name, id, column] of SEALED) {
        const update = db.prepare(`UPDATE ${name} SET ${column} = ? WHERE ${id} = ?`);
        for (const r of db.prepare(`SELECT ${id} AS id, ${column} AS json FROM ${name}`).all()) update.run(readRow(this.vault, name, r.id, r.json), r.id);
      }
      db.exec('COMMIT');
    } finally {
      db.close();
    }
  }

  /** Takes over the measurements of a backup, or keeps the current ones without `file`; only for tablets that exist. */
  restore(file, devices) {
    if (file) this.prepare('ATTACH ? AS backup').run(file);
    try {
      this.transaction(() => {
        for (const [name, t] of Object.entries(TABLES)) {
          if (file) {
            this.db.exec(`DELETE FROM main.${name}`);
            // A backup from an older version can lack a table or a column.
            const known = new Set(this.prepare(`SELECT name FROM pragma_table_info('${name}', 'backup')`).all().map((c) => c.name));
            const columns = t.columns.filter((c) => known.has(c)).join(', ');
            const short = t.columns.filter((c) => known.has(c)).map((c) => `coalesce(length(CAST(${c} AS BLOB)), 0) <= ${LONGEST}`).join(' AND ');
            if (columns) this.db.exec(`INSERT OR IGNORE INTO main.${name} (${columns}) SELECT ${columns} FROM backup.${name} WHERE ${short}`);
          }
          this.prepare(`DELETE FROM main.${name} WHERE device NOT IN (SELECT value FROM json_each(?))`).run(JSON.stringify(devices));
        }
      });
    } finally {
      if (file) this.db.exec('DETACH backup');
    }
  }

  close() {
    if (!this.db.isOpen) return;
    this.onClose?.();
    this.db.close();
  }
}
