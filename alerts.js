/*
 * Operator alerts for failed payment, checkout and licence email calls.
 *
 * Set ALERT_WEBHOOK_URL to a Slack incoming webhook, or to any URL that accepts
 * a JSON body with a `text` field. Each failure is sent in the background as
 * one plain line, so a slow or broken alert target never delays a request.
 * With no URL set, only the server log gets the line.
 */
const ALERT_WEBHOOK_URL = String(process.env.ALERT_WEBHOOK_URL || '').trim();
const ALERT_TIMEOUT_MS = 10_000;
const ALERT_WINDOW_MS = 60_000;
const ALERT_MAX_PER_WINDOW = 20;

if (ALERT_WEBHOOK_URL) console.log('[alert] Operator alerts are on (webhook)');

let windowStart = Date.now();
let sentInWindow = 0;

/** Sends one alert line. Never throws and never waits for the webhook. */
export function alert(line) {
  if (!ALERT_WEBHOOK_URL) return false;
  const nowMs = Date.now();
  if (nowMs - windowStart >= ALERT_WINDOW_MS) {
    windowStart = nowMs;
    sentInWindow = 0;
  }
  if (sentInWindow >= ALERT_MAX_PER_WINDOW) return false;
  sentInWindow += 1;
  const text = String(line ?? '').slice(0, 1800);
  fetch(ALERT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
    signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
  }).then((res) => {
    if (!res.ok) console.warn(`[alert] Alert webhook answered ${res.status}`);
  }).catch((err) => {
    console.warn(`[alert] Alert webhook failed: ${err.message}`);
  });
  return true;
}

/** Writes one warning to the server log and forwards it as an alert. */
export function warnAndAlert(line) {
  console.warn(line);
  alert(line);
}
