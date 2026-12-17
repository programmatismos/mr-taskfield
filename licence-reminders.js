import { db } from './db.js';
import { signLicenseKey } from './account.js';

const envInt = (name, fallback, min = 1) => {
  const raw = process.env[name];
  const value = Number(raw);
  return raw === undefined || raw === '' || !Number.isFinite(value)
    ? fallback
    : Math.max(min, Math.floor(value));
};

export const expiryReminderDays = () => envInt('EXPIRY_REMINDER_DAYS', 7);
const reminderPollMs = () => envInt('EXPIRY_REMINDER_POLL_MS', 60 * 60 * 1000, 10);

const keyForLicence = (row) => signLicenseKey({ id: row.id, plan: row.plan, seats: row.seats, exp: row.expires_at });

function ensureTable() {
  db.exec(`CREATE TABLE IF NOT EXISTS licence_expiry_reminders (
    licence_id TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (licence_id, expires_at)
  )`);
}

function hasAdminLicences() {
  return Boolean(db.prepare(
    "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'admin_licences'",
  ).get());
}

function reminderText(licence, key) {
  const hello = licence.customer_name ? `Hello ${licence.customer_name},` : 'Hello,';
  return [
    hello,
    '',
    'Your Mr. TaskField licence expires soon.',
    '',
    `Expires: ${licence.expires_at.slice(0, 10)}`,
    `Seats: ${licence.seats}`,
    `Licence key: ${key}`,
    '',
    'After that date, your account drops to Free and extra devices are signed out.',
    'Open Mr. TaskField and go to Settings -> Licence to check your plan.',
    '',
    'To keep Pro, renew before the expiry date.',
    '',
  ].join('\n');
}

async function sendReminder(emailConfig, licence, key) {
  let response;
  try {
    response = await fetch(`${emailConfig.apiBase}/emails`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${emailConfig.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'idempotency-key': `licence-expiry/${licence.id}/${licence.expires_at}`,
      },
      body: JSON.stringify({
        from: emailConfig.from,
        to: [licence.customer_email],
        subject: `Your Mr. TaskField licence expires on ${licence.expires_at.slice(0, 10)}`,
        text: reminderText(licence, key),
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new Error(`Could not reach Resend: ${err.message}`);
  }
  let data = {};
  try { data = await response.json(); } catch { /* not JSON */ }
  if (!response.ok) {
    const detail = typeof data?.message === 'string' ? data.message : (typeof data?.error === 'string' ? data.error : '');
    throw new Error(`Resend did not send the email (${response.status})${detail ? `: ${detail}` : ''}`);
  }
}

let activeReminderRun = null;

/**
 * Check active licences that expire within the reminder window and email each one once.
 * One check runs at a time: a slow send must not let the next timer tick send again.
 */
export function runExpiryReminders(emailConfig, options = {}) {
  if (activeReminderRun) return activeReminderRun;
  activeReminderRun = checkExpiryReminders(emailConfig, options).finally(() => {
    activeReminderRun = null;
  });
  return activeReminderRun;
}

async function checkExpiryReminders(emailConfig, { days = expiryReminderDays(), now = new Date() } = {}) {
  if (!emailConfig?.apiKey || !emailConfig?.from) return { sent: 0, failed: 0 };
  ensureTable();
  if (!hasAdminLicences()) return { sent: 0, failed: 0 };

  const stamp = now.toISOString();
  const cutoff = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
  const due = db.prepare(`SELECT l.*, o.customer_name
    FROM admin_licences l
    LEFT JOIN admin_orders o ON o.id = l.order_id
    WHERE l.revoked_at IS NULL AND l.expires_at IS NOT NULL
      AND l.expires_at > ? AND l.expires_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM licence_expiry_reminders r
        WHERE r.licence_id = l.id AND r.expires_at = l.expires_at
      )
    ORDER BY l.expires_at`).all(stamp, cutoff);

  let sent = 0;
  let failed = 0;
  for (const licence of due) {
    try {
      const key = keyForLicence(licence);
      await sendReminder(emailConfig, licence, key);
      db.prepare(`INSERT INTO licence_expiry_reminders (licence_id, expires_at, sent_at)
        VALUES (?,?,?)
        ON CONFLICT(licence_id, expires_at) DO UPDATE SET sent_at = excluded.sent_at`)
        .run(licence.id, licence.expires_at, new Date().toISOString());
      sent += 1;
      console.log(`[email] Licence expiry reminder sent for ${licence.id}`);
    } catch (err) {
      failed += 1;
      console.warn(`[email] Licence expiry reminder failed for ${licence.id}: ${err.message}`);
    }
  }
  return { sent, failed };
}

/** Starts the background check. The timer does not keep the process alive on its own. */
export function startExpiryReminders(emailConfig) {
  if (!emailConfig?.apiKey || !emailConfig?.from) return null;
  const tick = () => {
    runExpiryReminders(emailConfig).catch((err) => {
      console.warn(`[email] Licence expiry check failed: ${err.message}`);
    });
  };
  const timer = setInterval(tick, reminderPollMs());
  timer.unref?.();
  tick();
  return timer;
}
