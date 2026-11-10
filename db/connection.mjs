// Node.js 24 LTS. Every writer, snapshot reader and replay reader uses this factory.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

export function openDatabase(filename, { readOnly = false } = {}) {
  const db = new DatabaseSync(filename, { readOnly });
  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (db.prepare('PRAGMA foreign_keys').get().foreign_keys !== 1) {
      throw new Error('SQLite foreign keys must be enabled on every connection');
    }
    // REPLACE removes a conflicting row before inserting; our immutability triggers
    // must run for those implicit deletes too.
    db.exec('PRAGMA recursive_triggers = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    if (readOnly) db.exec('PRAGMA query_only = ON');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function initializeSchema(db) {
  const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  try {
    db.exec(schema);
    // CREATE TABLE IF NOT EXISTS preserves earlier room databases. Serialize the
    // version check and ALTER; two initializers may point at the same local file.
    db.exec('BEGIN IMMEDIATE');
    if (!db.prepare('PRAGMA table_info(guests)').all().some(col => col.name === 'occupation')) {
      db.exec(`ALTER TABLE guests ADD COLUMN occupation TEXT
        CHECK (length(trim(occupation)) > 0 AND instr(occupation, char(0)) = 0)`);
    }
    db.exec('COMMIT');
    db.exec(readFileSync(new URL('./model-schema.sql', import.meta.url), 'utf8'));
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
