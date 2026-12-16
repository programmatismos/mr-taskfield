/* Client error reporting: errors go to the server log, never to the user. */
const seen = new Set();

export function reportError(payload) {
  const message = String(payload?.message || 'Unknown error').slice(0, 500);
  const url = String(payload?.url || location.href).slice(0, 500);
  const key = message + '|' + url;
  if (seen.has(key)) return;
  seen.add(key);
  if (seen.size > 100) seen.clear();
  try {
    fetch('/api/client-errors', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        message,
        stack: String(payload?.stack || '').slice(0, 2000),
        url,
        ua: navigator.userAgent,
      }),
      keepalive: true,
    }).catch(() => { /* reporting must never break the app */ });
  } catch { /* reporting must never break the app */ }
}

window.addEventListener('error', (ev) => {
  reportError({ message: ev.message || 'Script error', stack: ev.error?.stack, url: location.href });
});

window.addEventListener('unhandledrejection', (ev) => {
  const reason = ev.reason;
  reportError({
    message: reason?.message || String(reason || 'Unhandled rejection'),
    stack: reason?.stack,
    url: location.href,
  });
});
