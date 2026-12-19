import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function runDrill(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/restore-drill.mjs', ...args], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

test('restore drill passes for a copied app database and reports table counts', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mtf-restore-drill-test-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const backup = path.join(dir, 'app-20260102T023000Z.db');
  const db = new DatabaseSync(backup);
  db.exec(`
    CREATE TABLE fields (id TEXT, user_id TEXT, name TEXT);
    CREATE TABLE tasks (id TEXT, user_id TEXT, title TEXT);
    CREATE TABLE users (id TEXT, email TEXT);
    CREATE TABLE admin_orders (id TEXT, customer_email TEXT);
    CREATE TABLE admin_licences (id TEXT);
    INSERT INTO fields VALUES ('fld-1', 'usr-1', 'Work'), ('fld-2', 'usr-1', 'Home');
    INSERT INTO tasks VALUES ('tsk-1', 'usr-1', 'One');
    INSERT INTO users VALUES ('usr-1', 'user@example.com');
    INSERT INTO admin_orders VALUES ('ord-1', 'user@example.com');
  `);
  db.close();

  const out = await runDrill([backup]);
  assert.equal(out.code, 0, out.stderr);
  assert.match(out.stdout, /\[restore-drill\] integrity: ok/);
  assert.match(out.stdout, /\[restore-drill\] counts: fields=2 tasks=1 users=1 orders=1 licences=0/);
  assert.match(out.stdout, /\[restore-drill\] PASS: backup opens and passes the integrity check/);
  assert.equal(out.stderr.includes('[restore-drill] FAIL'), false);
});

test('restore drill fails for a corrupt file and for a missing file', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mtf-restore-drill-bad-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const corrupt = path.join(dir, 'app-corrupt.db');
  await writeFile(corrupt, 'this is not a sqlite database');

  const bad = await runDrill([corrupt]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /\[restore-drill\] FAIL: file is not a SQLite database/);

  const missing = await runDrill([path.join(dir, 'app-missing.db')]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /\[restore-drill\] FAIL: cannot read backup/);

  const noArg = await runDrill([]);
  assert.equal(noArg.code, 1);
  assert.match(noArg.stderr, /\[restore-drill\] FAIL: give the path to a backup file/);
});
