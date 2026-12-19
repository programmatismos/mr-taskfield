import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runOffsiteBackup } from '../scripts/offsite-backup.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function backupDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mtf-offsite-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  await writeFile(path.join(dir, 'app-20260101T023000Z.db'), 'old copy');
  await writeFile(path.join(dir, 'app-20260102T023000Z.db'), 'newest-data');
  return dir;
}

test('offsite backup copies, prunes old remote files, then checks the newest file', async (t) => {
  const dir = await backupDir(t);
  const calls = [];
  const logs = [];
  const run = async (args) => {
    calls.push(args);
    if (args[0] === 'copy') {
      const names = (await readdir(args[1])).filter((n) => /^app-\d{8}T\d{6}Z\.db$/.test(n));
      for (const name of names) remote.set(name, (await stat(path.join(args[1], name))).size);
      return '';
    }
    if (args[0] === 'delete') return '';
    if (args[0] === 'lsjson') return JSON.stringify([...remote].map(([Name, Size]) => ({ Name, Size })));
    throw new Error(`Unexpected rclone call: ${args.join(' ')}`);
  };
  const remote = new Map([['app-20251201T023000Z.db', 10]]);

  const result = await runOffsiteBackup({
    env: { BACKUP_DIR: dir, OFFSITE_REMOTE: 'crypt:mr-taskfield-backups' },
    run,
    log: (line) => logs.push(line),
    logError: (line) => logs.push(line),
  });

  assert.deepEqual(result, { file: 'app-20260102T023000Z.db', bytes: 11, remote: 'crypt:mr-taskfield-backups' });
  assert.deepEqual(calls, [
    ['copy', dir, 'crypt:mr-taskfield-backups', '--include', 'app-*.db'],
    ['delete', 'crypt:mr-taskfield-backups', '--include', 'app-*.db', '--min-age', '30d'],
    ['lsjson', 'crypt:mr-taskfield-backups', '--files-only'],
  ]);
  assert.match(logs[0], /^\[backup\] Offsite copy ok: app-20260102T023000Z\.db \(11 bytes\) -> crypt:mr-taskfield-backups$/);
});

test('offsite backup fails without touching the remote when there is no local backup', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mtf-offsite-empty-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const calls = [];
  const alerts = [];
  const fetchImpl = async (url, opts) => {
    alerts.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200 };
  };
  await assert.rejects(() => runOffsiteBackup({
    env: { BACKUP_DIR: dir, OFFSITE_REMOTE: 'crypt:mr', ALERT_WEBHOOK_URL: 'http://alerts.test/hook' },
    run: async (args) => { calls.push(args); return ''; },
    fetchImpl,
    log: () => {},
    logError: () => {},
  }), /No backup files/);
  assert.deepEqual(calls, [], 'no rclone call runs when there is nothing to copy');
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].url, 'http://alerts.test/hook');
  assert.match(alerts[0].body.text, /^\[backup\] Offsite backup failed: No backup files/);
});

test('offsite backup alerts when the copied file is missing or a different size on the remote', async (t) => {
  const dir = await backupDir(t);
  const logs = [];
  const alerts = [];
  await assert.rejects(() => runOffsiteBackup({
    env: { BACKUP_DIR: dir, OFFSITE_REMOTE: 'crypt:mr', ALERT_WEBHOOK_URL: 'http://alerts.test/hook' },
    run: async (args) => (args[0] === 'lsjson' ? JSON.stringify([{ Name: 'app-20260102T023000Z.db', Size: 3 }]) : ''),
    fetchImpl: async (url, opts) => {
      alerts.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 200 };
    },
    log: (line) => logs.push(line),
    logError: (line) => logs.push(line),
  }), /has size 3, expected 11/);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].body.text, /^\[backup\] Offsite backup failed: Offsite copy of app-20260102T023000Z\.db has size 3, expected 11$/);
  assert.ok(logs.some((line) => /^\[backup\] Offsite backup failed:/.test(line)));
});

test('offsite backup CLI exits with an error when OFFSITE_REMOTE is not set', async () => {
  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['scripts/offsite-backup.mjs'], {
      cwd: ROOT,
      env: { ...process.env, OFFSITE_REMOTE: '', ALERT_WEBHOOK_URL: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('exit', (code) => resolve({ code, stderr }));
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /\[backup\] Offsite backup failed: OFFSITE_REMOTE is not set/);
});
