/*
 * The only file that knows which SQLite engine this build uses.
 *
 * The rules in db.js speak SQL through four calls — prepare(), exec(), tx() and
 * close() — so a browser build (wa-sqlite + OPFS) or a desktop build (Tauri's
 * SQLite) supplies the same four and keeps every rule unchanged. Nothing above
 * this file may import node:sqlite or touch the filesystem.
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function createStorage({ dir, file = 'app.db' } = {}) {
  // DATA_DIR exists so a packaged desktop build or a container can keep the
  // database outside the app folder; without it, ./data behaves as before.
  const dataDir = dir ?? process.env.DATA_DIR ?? path.join(process.cwd(), 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const databaseFile = path.join(dataDir, file);
  const db = new DatabaseSync(databaseFile);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec('PRAGMA journal_mode = WAL;');

  let depth = 0;
  function tx(fn) {
    if (depth > 0) {
      depth += 1;
      try { return fn(); } finally { depth -= 1; }
    }
    db.exec('BEGIN IMMEDIATE');
    depth = 1;
    try {
      const out = fn();
      db.exec('COMMIT');
      return out;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* the transaction was never open */ }
      throw err;
    } finally {
      depth = 0;
    }
  }

  return {
    prepare: (sql) => db.prepare(sql),
    exec: (sql) => db.exec(sql),
    tx,
    close: () => db.close(),
    file: databaseFile,
  };
}
