import { createHash, randomUUID } from 'node:crypto';
import { db, HttpError } from './db.js';
import { keyForLicence, hasAdminLicences, sendResendEmail } from './licence-helpers.js';

const now = () => new Date().toISOString();
const sha = (value) => createHash('sha256').update(value).digest('hex');

const EMAIL_WINDOW_MS = 10 * 60 * 1000;
const EMAIL_MAX = 5;

let recoveryKeysReady = false;
function ensureRecoveryKeys() {
  if (recoveryKeysReady) return;
  db.exec(`CREATE TABLE IF NOT EXISTS licence_recovery_keys (
    user_id TEXT NOT NULL,
    licence_id TEXT NOT NULL,
    expires_at TEXT,
    claim_key TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, licence_id)
  )`);
  recoveryKeysReady = true;
}

/*
 * The same licence keeps one Resend idempotency key until a send gets a clear
 * answer. A retry after a timeout then asks Resend to drop the duplicate.
 */
function recoveryIdempotencyKey(userId, licence) {
  ensureRecoveryKeys();
  const expiry = licence.expiresAt ?? null;
  const row = db.prepare('SELECT * FROM licence_recovery_keys WHERE user_id = ? AND licence_id = ?')
    .get(userId, licence.licenceId);
  if (row && (row.expires_at ?? null) === expiry) return row.claim_key;
  const claimKey = `licence-recovery/${userId}/${licence.licenceId}/${randomUUID()}`;
  db.prepare(`INSERT INTO licence_recovery_keys (user_id, licence_id, expires_at, claim_key, updated_at)
    VALUES (?,?,?,?,?)
    ON CONFLICT(user_id, licence_id) DO UPDATE SET
      expires_at = excluded.expires_at, claim_key = excluded.claim_key, updated_at = excluded.updated_at`)
    .run(userId, licence.licenceId, expiry, claimKey, now());
  return claimKey;
}

function clearRecoveryIdempotencyKey(userId, licence) {
  ensureRecoveryKeys();
  db.prepare('DELETE FROM licence_recovery_keys WHERE user_id = ? AND licence_id = ?')
    .run(userId, licence.licenceId);
}

// Sends that are waiting for Resend. A revocation aborts the matching ones.
const activeRecoverySends = new Map();

function trackRecoverySend(keyHash, controller) {
  let sends = activeRecoverySends.get(keyHash);
  if (!sends) {
    sends = new Set();
    activeRecoverySends.set(keyHash, sends);
  }
  sends.add(controller);
  return () => {
    sends.delete(controller);
    if (!sends.size) activeRecoverySends.delete(keyHash);
  };
}

/** Stops a recovery email that is still on its way to Resend for a revoked key. */
export function cancelLicenceRecoverySends(keyHash) {
  const sends = activeRecoverySends.get(keyHash);
  if (!sends) return;
  for (const controller of sends) controller.abort();
}

/*
 * Take one of the five tries for the current window and return a receipt.
 * The call is still in flight, so a failed send hands the try back.
 */
function reserveRecoveryEmail(userId) {
  const stamp = Date.now();
  const iso = new Date(stamp).toISOString();
  const key = `licence-email:${sha(userId)}`;
  const row = db.prepare('SELECT * FROM auth_limits WHERE key = ?').get(key);
  if (!row || stamp - new Date(row.window_start).getTime() >= EMAIL_WINDOW_MS) {
    db.prepare(`INSERT INTO auth_limits (key, count, window_start, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET count = 1, window_start = excluded.window_start, updated_at = excluded.updated_at`)
      .run(key, 1, iso, iso);
    return { key, windowStart: iso };
  }
  if (row.count >= EMAIL_MAX) {
    const waitMs = new Date(row.window_start).getTime() + EMAIL_WINDOW_MS - stamp;
    const err = new HttpError(429, 'Too many licence emails. Try again shortly.');
    err.retryAfter = Math.max(1, Math.ceil(waitMs / 1000));
    throw err;
  }
  db.prepare('UPDATE auth_limits SET count = count + 1, updated_at = ? WHERE key = ?').run(iso, key);
  return { key, windowStart: row.window_start };
}

function releaseRecoveryEmail({ key, windowStart }) {
  // Only the window that was charged is refunded. A new window keeps its own count.
  db.prepare(`UPDATE auth_limits SET count = count - 1, updated_at = ?
    WHERE key = ? AND window_start = ? AND count > 0`).run(now(), key, windowStart);
}

function licenceResult(email, row) {
  const key = keyForLicence(row);
  return {
    email,
    key,
    seats: row.seats,
    expiresAt: row.expires_at ?? null,
    licenceId: row.id,
    keyHash: sha(key),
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

// The chosen key can be revoked or expire while Resend is slow to answer.
function licenceStillActive(licence) {
  const row = db.prepare('SELECT * FROM admin_licences WHERE id = ?').get(licence.licenceId);
  if (!row || row.revoked_at) return false;
  if (row.expires_at && row.expires_at <= now()) return false;
  return !db.prepare('SELECT 1 AS gone FROM revoked_keys WHERE key_hash = ?').get(sha(keyForLicence(row)));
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

  const reservation = reserveRecoveryEmail(user.id);
  const idempotencyKey = recoveryIdempotencyKey(user.id, licence);
  const controller = new AbortController();
  const stopTracking = trackRecoverySend(licence.keyHash, controller);
  let refunded = false;
  const refund = () => {
    if (refunded) return;
    refunded = true;
    releaseRecoveryEmail(reservation);
  };
  const revokedError = () => new HttpError(409, 'That licence key is no longer active (it may have been revoked or expired), so the email was not sent.');

  try {
    // Check again just before the send starts.
    if (controller.signal.aborted || !licenceStillActive(licence)) {
      clearRecoveryIdempotencyKey(user.id, licence);
      refund();
      throw revokedError();
    }
    try {
      await sendResendEmail(emailConfig, {
        to: user.email,
        subject: 'Your Mr. TaskField licence key',
        text: recoveryEmailText(licence),
        idempotencyKey,
        signal: controller.signal,
      });
    } catch (err) {
      refund();
      if (controller.signal.aborted || !licenceStillActive(licence)) {
        clearRecoveryIdempotencyKey(user.id, licence);
        throw revokedError();
      }
      // A network error or timeout may have reached Resend, so keep the key for
      // the retry. A clear Resend error means no email went out; start fresh.
      if (err.reached) clearRecoveryIdempotencyKey(user.id, licence);
      throw new HttpError(502, err.message);
    }
    if (controller.signal.aborted || !licenceStillActive(licence)) {
      clearRecoveryIdempotencyKey(user.id, licence);
      refund();
      throw revokedError();
    }
    clearRecoveryIdempotencyKey(user.id, licence);
    return { sent: true, email: user.email };
  } finally {
    stopTracking();
  }
}
