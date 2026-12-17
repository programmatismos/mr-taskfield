import { db } from './db.js';
import { signLicenseKey } from './account.js';

/** Rebuilds the signed licence key from the stored licence row. */
export const keyForLicence = (row) => signLicenseKey({ id: row.id, plan: row.plan, seats: row.seats, exp: row.expires_at });

/** True once the admin portal has created its licence table. */
export const hasAdminLicences = () => Boolean(db.prepare(
  "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'admin_licences'",
).get());

/**
 * Sends one plain-text email through Resend. The error text is the same for
 * every caller; `reached` says whether Resend answered with an error.
 */
export async function sendResendEmail(emailConfig, { to, subject, text, idempotencyKey, signal = null }) {
  let response;
  try {
    const timeout = AbortSignal.timeout(20_000);
    response = await fetch(`${emailConfig.apiBase}/emails`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${emailConfig.apiKey}`,
        'content-type': 'application/json',
        accept: 'application/json',
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({
        from: emailConfig.from,
        to: [to],
        subject,
        text,
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    const error = new Error(`Could not reach Resend: ${err.message}`);
    error.reached = false;
    throw error;
  }
  let data = {};
  try { data = await response.json(); } catch { /* not JSON */ }
  if (!response.ok) {
    const detail = typeof data?.message === 'string' ? data.message : (typeof data?.error === 'string' ? data.error : '');
    const error = new Error(`Resend did not send the email (${response.status})${detail ? `: ${detail}` : ''}`);
    error.reached = true;
    throw error;
  }
  return data;
}
