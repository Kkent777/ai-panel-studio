import { initializeSchema, openDatabase } from './connection.mjs';

const [filename, ...extra] = process.argv.slice(2);
if (!filename || extra.length) {
  console.error('Usage: node db/init.mjs <database-file>');
  process.exitCode = 1;
} else {
  const db = openDatabase(filename);
  try {
    initializeSchema(db);
    console.log('SQLite schema initialized.');
  } finally {
    db.close();
  }
}
