#!/usr/bin/env node
/*
 * Checked SQLite restore drill.
 *
 * Copies one backup file to a temporary folder, opens the copy as a database,
 * runs SQLite's integrity check and prints row counts. The live data folder is
 * never touched. Exits 0 with [restore-drill] PASS on success, 1 on failure.
 *
 * Usage: node scripts/restore-drill.mjs /var/backups/mr-taskfield/app-YYYY....db
 */
import { copyFile, mkdtemp, open, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1');

async function checkHeader(file) {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, 16, 0);
    if (bytesRead < 16 || !header.equals(SQLITE_HEADER)) {
      throw new Error('file is not a SQLite database');
    }
  } finally {
    await handle.close();
  }
}

async function main() {
  const backupPath = process.argv[2];
  if (!backupPath) throw new Error('give the path to a backup file, for example app-YYYYMMDDTHHMMSSZ.db');
  const source = path.resolve(backupPath);
  let info;
  try {
    info = await stat(source);
  } catch (err) {
    throw new Error(`cannot read backup ${source}: ${err.message}`);
  }
  if (!info.isFile()) throw new Error(`${source} is not a file`);
  if (info.size === 0) throw new Error(`${source} is empty`);
  await checkHeader(source);
  console.log(`[restore-drill] backup: ${source} (${info.size} bytes)`);

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-restore-drill-'));
  const restored = path.join(tempDir, 'app.db');
  let db = null;
  try {
    // Copy first, then check the copy: this is the same step a real restore takes.
    await copyFile(source, restored);
    db = new DatabaseSync(restored);
    const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => String(Object.values(row)[0]));
    if (integrity.length !== 1 || integrity[0] !== 'ok') {
      throw new Error(`integrity check failed: ${integrity.slice(0, 3).join('; ')}`);
    }
    console.log('[restore-drill] integrity: ok');

    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name));
    for (const required of ['fields', 'tasks']) {
      if (!tables.has(required)) throw new Error(`not a Mr. TaskField database: missing table ${required}`);
    }
    const count = (table) => (tables.has(table) ? db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c : null);
    const counts = {
      fields: count('fields'),
      tasks: count('tasks'),
      users: count('users'),
      orders: count('admin_orders'),
      licences: count('admin_licences'),
    };
    const parts = Object.entries(counts).filter(([, value]) => value !== null).map(([name, value]) => `${name}=${value}`);
    console.log(`[restore-drill] counts: ${parts.join(' ')}`);
    console.log('[restore-drill] PASS: backup opens and passes the integrity check');
  } finally {
    try { db?.close(); } catch { /* already closed */ }
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

main().catch((err) => {
  console.error(`[restore-drill] FAIL: ${err.message}`);
  process.exitCode = 1;
});
