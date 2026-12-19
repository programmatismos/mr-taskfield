import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

if (!String(process.env.HATCHET_CLIENT_TOKEN || '').trim()) {
  console.error('HATCHET_CLIENT_TOKEN is not set. Set it in the environment and run this again.');
  process.exit(1);
}

// Synthetic data only: a fresh temporary database and no email settings.
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-hatchet-smoke-'));
process.env.DATA_DIR = dataDir;
process.env.RESEND_API_KEY = '';
process.env.MAIL_FROM = '';
process.env.EXPIRY_REMINDER_DAYS = '7';

const { hatchet, licenceExpiryReminders, startWorker } = await import('./hatchet.js');
const { closeDb } = await import('./db.js');

const input = { days: 7 };
const expected = { sent: 0, failed: 0, days: 7 };

let worker;
try {
  worker = await startWorker('mr-taskfield-smoke-worker');

  const ref = await licenceExpiryReminders.runNoWait(input);
  const runId = await ref.getWorkflowRunId();
  console.log(`Hatchet run ID: ${runId}`);

  const deadline = Date.now() + 60_000;
  let details;
  while (Date.now() < deadline) {
    details = await hatchet.runs.getDetails(runId);
    if (details.done) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  assert.ok(details?.done, `Hatchet run ${runId} did not finish within 60 seconds`);
  assert.equal(details.status, 'COMPLETED', `Hatchet run ${runId} status is ${details.status}`);
  const taskRun = Object.values(details.taskRuns ?? {})[0];
  assert.ok(taskRun, `Hatchet run ${runId} has no task runs`);
  assert.equal(taskRun.status, 'COMPLETED', `Task run status is ${taskRun.status}`);
  assert.deepEqual(taskRun.output, expected);

  console.log(`Hatchet run ${runId} COMPLETED with exact output ${JSON.stringify(taskRun.output)}`);
} finally {
  if (worker) await worker.stop().catch(() => {});
  closeDb();
  await rm(dataDir, { recursive: true, force: true }).catch(() => {});
}