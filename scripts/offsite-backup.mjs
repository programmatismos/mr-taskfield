#!/usr/bin/env node
/*
 * Copies the SQLite backups made by backup-mr-taskfield to another machine or
 * to object storage through rclone. Copy is one way: it never deletes remote
 * files that are missing locally, so a lost or empty backup folder cannot wipe
 * the offsite copy. Remote copies older than OFFSITE_KEEP_DAYS are pruned only
 * after a successful copy, and the newest file is checked on the remote side.
 *
 * Required env: OFFSITE_REMOTE (an rclone remote path, for example
 * crypt:mr-taskfield-backups). Optional env: BACKUP_DIR, OFFSITE_KEEP_DAYS,
 * ALERT_WEBHOOK_URL, RCLONE_CONFIG, RCLONE_BIN.
 */
import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const BACKUP_NAME = /^app-\d{8}T\d{6}Z\.db$/;

function intEnv(value, fallback, min = 1) {
  const num = Number(value);
  if (value === undefined || value === '' || !Number.isFinite(num)) return fallback;
  return Math.max(min, Math.floor(num));
}

async function runRclone(args) {
  const bin = process.env.RCLONE_BIN || 'rclone';
  try {
    const { stdout } = await execFileAsync(bin, args, { maxBuffer: 20 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const detail = String(err?.stderr || err?.message || err).trim().split('\n')[0];
    throw new Error(`rclone ${args[0]} failed: ${detail}`);
  }
}

async function sendAlert(url, line, fetchImpl, logError) {
  if (!url) return false;
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: line }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res && res.ok === false) throw new Error(`Alert webhook answered ${res.status}`);
    return true;
  } catch (err) {
    logError(`[backup] Alert webhook failed: ${err.message}`);
    return false;
  }
}

/**
 * Runs one offsite copy. The injectable options let tests check every step
 * without rclone or the network.
 */
export async function runOffsiteBackup({
  env = process.env,
  run = runRclone,
  fetchImpl = globalThis.fetch,
  log = console.log,
  logError = console.error,
} = {}) {
  const backupDir = env.BACKUP_DIR || '/var/backups/mr-taskfield';
  const remote = String(env.OFFSITE_REMOTE || '').trim();
  const keepDays = intEnv(env.OFFSITE_KEEP_DAYS, 30);
  const alertUrl = String(env.ALERT_WEBHOOK_URL || '').trim();

  try {
    if (!remote) throw new Error('OFFSITE_REMOTE is not set');
    let names;
    try {
      names = (await readdir(backupDir)).filter((name) => BACKUP_NAME.test(name)).sort();
    } catch (err) {
      throw new Error(`Cannot read backup folder ${backupDir}: ${err.message}`);
    }
    if (!names.length) throw new Error(`No backup files in ${backupDir}`);
    const newest = names[names.length - 1];
    const local = await stat(path.join(backupDir, newest));

    // Copy first, never sync: a missing local file must not remove the offsite copy.
    await run(['copy', backupDir, remote, '--include', 'app-*.db']);
    // Prune only after the copy worked.
    await run(['delete', remote, '--include', 'app-*.db', '--min-age', `${keepDays}d`]);
    const listing = JSON.parse((await run(['lsjson', remote, '--files-only'])) || '[]');
    const copied = Array.isArray(listing) ? listing.find((entry) => entry.Name === newest) : null;
    if (!copied) throw new Error(`Offsite copy of ${newest} is missing`);
    if (Number(copied.Size) !== local.size) {
      throw new Error(`Offsite copy of ${newest} has size ${copied.Size}, expected ${local.size}`);
    }
    log(`[backup] Offsite copy ok: ${newest} (${local.size} bytes) -> ${remote}`);
    return { file: newest, bytes: local.size, remote };
  } catch (err) {
    const line = `[backup] Offsite backup failed: ${err.message}`;
    logError(line);
    await sendAlert(alertUrl, line, fetchImpl, logError);
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runOffsiteBackup().catch(() => { process.exitCode = 1; });
}
