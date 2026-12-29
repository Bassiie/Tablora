import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Every table has a column `device`, so everything about a tablet can be removed. All of them are part of backups. */
const TABLES = {
  measurements: {
    columns: ['device', 'at', 'battery', 'temp', 'wifi', 'storage', 'memory'],
    sql: 'device TEXT NOT NULL, at INTEGER NOT NULL, battery REAL, temp REAL, wifi REAL, storage REAL, memory REAL, PRIMARY KEY (device, at)',
  },
  locations: {
    columns: ['device', 'at', 'id', 'lat', 'lon', 'accuracy'],
    sql: 'device TEXT NOT NULL, at INTEGER NOT NULL, id TEXT NOT NULL, lat REAL NOT NULL, lon REAL NOT NULL, accuracy REAL NOT NULL, PRIMARY KEY (device, at, id), UNIQUE (device, id)',
  },
};

/** Whether the file is an undamaged database. */
export function intact(file) {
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

/** Measurements and locations, which are too many for the JSON file. */
export class Database {
  constructor(dir) {
    this.file = path.join(dir, 'metrics.db');
    if (fs.existsSync(this.file) && !intact(this.file)) {
      console.warn('The database with measurements is damaged; it is kept as metrics.db.damaged and a new one is started');
      fs.renameSync(this.file, `${this.file}.damaged`);
      // It belongs to the damaged file and must not be applied to the new one.
      fs.rmSync(`${this.file}-journal`, { force: true });
    }
    fs.closeSync(fs.openSync(this.file, 'a', 0o600));
    this.db = new DatabaseSync(this.file);
    this.db.exec('PRAGMA trusted_schema = OFF');
    for (const [name, t] of Object.entries(TABLES)) this.db.exec(`CREATE TABLE IF NOT EXISTS ${name} (${t.sql}) WITHOUT ROWID`);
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

  remove(device) {
    for (const name of Object.keys(TABLES)) this.prepare(`DELETE FROM ${name} WHERE device = ?`).run(device);
  }

  /** Writes a copy for a backup. */
  snapshot(file) {
    fs.writeFileSync(file, '', { mode: 0o600 });
    this.prepare('VACUUM INTO ?').run(file);
  }

  /** Takes over the content of a backup, or keeps the current content without `file`; only for tablets that exist. */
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
            if (columns) this.db.exec(`INSERT OR IGNORE INTO main.${name} (${columns}) SELECT ${columns} FROM backup.${name}`);
          }
          this.prepare(`DELETE FROM main.${name} WHERE device NOT IN (SELECT value FROM json_each(?))`).run(JSON.stringify(devices));
        }
      });
    } finally {
      if (file) this.db.exec('DETACH backup');
    }
  }

  close() {
    if (this.db.isOpen) this.db.close();
  }
}
