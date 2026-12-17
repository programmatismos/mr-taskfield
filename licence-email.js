import { createHash, randomUUID } from 'node:crypto';
import { db, HttpError } from './db.js';
import { signLicenseKey } from './account.js';

const now = () => new Date().toISOString();
const sha = (value) => createHash('sha256').update(value).digest('hex');

const EMAIL_WINDOW_MS = 10 * 60 * 1000;
const EMAIL_MAX = 5;

function spendRecoveryEmail(userId) {
  const stamp = Date.now();
  const iso = new Date(stamp).toISOString();
  const key = `licence-email:${sha(userId)}`;
  const row = db.prepare('SELECT * FROM auth_limits WHERE key = ?').get(key);
  if (!row || stamp - new Date(row.window_start).getTime() >= EMAIL_WINDOW_MS) {
    db.prepare(`INSERT INTO auth_limits (key, count, window_start, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET count = 1, window_start = excluded.window_start, updated_at = excluded.updated_at`)
      .run(key, 1, iso, iso);
    return;
  }
  if (row.count >= EMAIL_MAX) {
    const waitMs = new Date(row.window_start).getTime() + EMAIL_WINDOW_MS - stamp;
    const err = new HttpError(429, 'Too many licence emails. Try again shortly.');
    err.retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
    throw err;
  }
  db.prepare('UPDATE auth_limits SET count = count + 1, updated_at = ? WHERE key = ?').run(iso, key);
}

const keyForLicence = (row) => signLicenseKey({ id: row.id, plan: row.plan, seats: row.seats, exp: row.expires_at });

const hasAdminLicences = () => Boolean(db.prepare(
  "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'admin_licences'",
).get());

function licenceResult(email, row) {
  return {
    email,
    key: keyForLicence(row),
    seats: row.seats,
    expiresAt: row.expires_at ?? null,
  };
}

/**
 * The key this signed-in account owns. First match the active key on the
 * account, then fall back to a live unused key issued to the same email, so a
 * customer can recover a purchase before they activate it or after a reissue.
 */
function recoverableLicence(user) {
  if (!hasAdminLicences()) return null;
  const active = db.prepare(`SELECT * FROM licenses
    WHERE user_id = ? AND revoked_at IS NULL
    ORDER BY activated_at DESC LIMIT 1`).get(user.id);
  if (active && (!active.expires_at || active.expires_at > now())) {
    for (const row of db.prepare('SELECT * FROM admin_licences WHERE revoked_at IS NULL').all()) {
      if (sha(keyForLicence(row)) === active.key_hash && (!row.expires_at || row.expires_at > now())) {
        return licenceResult(user.email, row);
      }
    }
  }

  const candidates = db.prepare(`SELECT * FROM admin_licences
    WHERE lower(customer_email) = lower(?) AND revoked_at IS NULL
      AND (expires_at IS NULL OR expires_at > ?)
    ORDER BY created_at DESC, rowid DESC`).all(user.email, now());
  for (const row of candidates) {
    const holder = db.prepare('SELECT user_id FROM licenses WHERE key_hash = ? AND revoked_at IS NULL')
      .get(sha(keyForLicence(row)));
    if (holder && holder.user_id !== user.id) continue;
    return licenceResult(user.email, row);
  }
  return null;
}

function recoveryEmailText(licence) {
  return [
    'Hello,',
    '',
    'Here is the Mr. TaskField licence key for your account:',
    '',
    licence.key,
    '',
    `Seats: ${licence.seats}`,
    `Expires: ${licence.expiresAt ? licence.expiresAt.slice(0, 10) : 'Never'}`,
    '',
    'Open Mr. TaskField and enter the key under Settings -> Licence to turn on Pro.',
    '',
    'If you did not ask for this email, you can ignore it. Your licence was not changed.',
    '',
  ].join('\n');
}

export async function sendLicenceRecoveryEmail(userId, emailConfig) {
  if (!emailConfig?.apiKey || !emailConfig?.from) {
    throw new HttpError(400, 'Licence email is off. Set RESEND_API_KEY and MAIL_FROM.');
  }
  const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(userId);
  if (!user) throw new HttpError(404, 'Account not found');
  const licence = recoverableLicence(user);
  if (!licence) throw new HttpError(404, 'No active licence key to email. Activate a key first, or buy a licence.');

  spendRecoveryEmail(user.id);

  let response;
  try {
    response = await fetch(`${emailConfig.apiBase}/emails`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${emailConfig.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'idempotency-key': `licence-recovery/${user.id}/${randomUUID()}`,
      },
      body: JSON.stringify({
        from: emailConfig.from,
        to: [user.email],
        subject: 'Your Mr. TaskField licence key',
        text: recoveryEmailText(licence),
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (err) {
    throw new HttpError(502, `Could not reach Resend: ${err.message}`);
  }
  let data = {};
  try { data = await response.json(); } catch { /* not JSON */ }
  if (!response.ok) {
    const detail = typeof data?.message === 'string' ? data.message : (typeof data?.error === 'string' ? data.error : '');
    throw new HttpError(502, `Resend did not send the email (${response.status})${detail ? `: ${detail}` : ''}`);
  }
  return { sent: true, email: user.email };
}
