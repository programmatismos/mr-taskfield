import { HatchetClient } from '@hatchet-dev/typescript-sdk/v1';
import { runExpiryReminders, expiryReminderDays } from './licence-reminders.js';

const emailConfig = () => ({
  apiKey: String(process.env.RESEND_API_KEY || '').trim(),
  from: String(process.env.MAIL_FROM || '').trim(),
  apiBase: String(process.env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/+$/, ''),
});

export const hatchet = HatchetClient.init();

/**
 * The licence expiry reminder check, run as a Hatchet task.
 * Input: optional { days }. Output: { sent, failed, days }.
 * Without Resend settings or admin licences it sends nothing and returns zero counts.
 */
export const licenceExpiryReminders = hatchet.task({
  name: 'licence-expiry-reminders',
  fn: async (input = {}) => {
    const days = Number.isFinite(input?.days) ? input.days : expiryReminderDays();
    const result = await runExpiryReminders(emailConfig(), { days });
    return { sent: result.sent, failed: result.failed, days };
  },
});

export const workflows = [licenceExpiryReminders];

/** Starts a development worker for the background tasks. */
export async function startWorker(name = 'mr-taskfield-worker') {
  const worker = await hatchet.worker(name, { workflows, slots: 1 });
  worker.start().catch((err) => console.error(`[hatchet] Worker error: ${err.message}`));
  await worker.waitUntilReady(15_000);
  return worker;
}