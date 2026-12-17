import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
const EMAIL = 'customer@example.com';
const FROM = 'Mr. TaskField <licences@example.com>';

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

const cookieHeader = (res, name) => res.headers.getSetCookie()
  .map((part) => part.split(';')[0])
  .find((part) => part.startsWith(`${name}=`));

async function startResend(t, { delayMs = 0 } = {}) {
  const sent = [];
  const attempts = [];
  const control = { mode: 'ok', announce: null };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    let closed = false;
    res.on('close', () => { closed = true; });
    for await (const chunk of req) chunks.push(chunk);
    if (control.announce) control.announce();
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    if (closed) return;
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* bad body */ }
    const attempt = { method: req.method, url: req.url, headers: req.headers, body };
    attempts.push(attempt);
    if (control.mode === 'drop') {
      res.destroy();
      return;
    }
    if (control.mode === 'fail') {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Mail service is busy' }));
      return;
    }
    sent.push(attempt);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `email-${sent.length}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return { port: server.address().port, sent, attempts, control };
}

async function startServer(t, resendPort) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-email-server-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
      ADMIN_PATH,
      ADMIN_PASSWORD,
      AUTH_DEV: '1',
      AUTH_LINK_COOLDOWN_MS: '0',
      AUTH_LINK_HOUR_MAX: '100',
      AUTH_CALLER_MAX: '100',
      POLAR_ACCESS_TOKEN: '',
      POLAR_PRODUCT_ID: '',
      POLAR_WEBHOOK_SECRET: '',
      RESEND_API_KEY: 're_test_key',
      MAIL_FROM: FROM,
      RESEND_API_BASE: `http://127.0.0.1:${resendPort}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stderr.on('data', (chunk) => { output += chunk; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 10_000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited with code ${code}:\n${output}`));
    });
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes(`on http://127.0.0.1:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  t.after(async () => {
    await new Promise((resolve) => {
      const force = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 1500);
      force.unref();
      child.once('exit', () => {
        clearTimeout(force);
        resolve();
      });
      child.kill('SIGTERM');
    });
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    base: `http://127.0.0.1:${port}`,
    adminBase: `http://127.0.0.1:${port}${ADMIN_PATH}`,
  };
}

async function signIn(base, email) {
  const linkRes = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  assert.equal(linkRes.status, 200);
  const { devLink } = await linkRes.json();
  const verifyRes = await fetch(devLink, { redirect: 'manual' });
  assert.equal(verifyRes.status, 302);
  return `${cookieHeader(verifyRes, 'sid')}; ${cookieHeader(verifyRes, 'did')}`;
}

async function adminLogin(adminBase) {
  const res = await fetch(`${adminBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200);
  const cookie = cookieHeader(res, 'mtf_admin');
  return async (urlPath, { method = 'GET', body } = {}) => fetch(`${adminBase}${urlPath}`, {
    method,
    headers: {
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
}

test('Send my licence key emails the signed-in account its unused or active key', async (t) => {
  const resend = await startResend(t);
  const { base, adminBase } = await startServer(t, resend.port);
  const admin = await adminLogin(adminBase);

  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Customer', seats: 3, amount: 30, currency: 'USD' },
  }), 201);
  const orderId = created.order.id;
  await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
  const overview = await json(await admin('/api/overview'));
  const key = overview.orders.find((o) => o.id === orderId).licence.key;

  // A signed-out caller cannot ask for an email.
  const signedOut = await fetch(`${base}/api/account/license/email`, { method: 'POST' });
  assert.equal(signedOut.status, 401);

  const cookie = await signIn(base, EMAIL);

  // The customer can recover a paid key before they activate it.
  const first = await json(await fetch(`${base}/api/account/license/email`, {
    method: 'POST',
    headers: { cookie },
  }));
  assert.deepEqual(first, { ok: true, sent: true, email: EMAIL });
  assert.equal(JSON.stringify(first).includes(key), false, 'the response must not reveal the key');
  assert.equal(resend.sent.length, 1);
  assert.equal(resend.sent[0].method, 'POST');
  assert.equal(resend.sent[0].url, '/emails');
  assert.equal(resend.sent[0].headers.authorization, 'Bearer re_test_key');
  assert.deepEqual(resend.sent[0].body.to, [EMAIL]);
  assert.equal(resend.sent[0].body.from, FROM);
  assert.equal(resend.sent[0].body.subject, 'Your Mr. TaskField licence key');
  assert.match(resend.sent[0].body.text, new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(resend.sent[0].body.text, /Seats: 3/);
  assert.match(resend.sent[0].body.text, /Expires: Never/);

  // The same action works for the active key on the account.
  const activated = await json(await fetch(`${base}/api/account/license`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ key }),
  }));
  assert.equal(activated.plan.id, 'pro');
  const second = await json(await fetch(`${base}/api/account/license/email`, {
    method: 'POST',
    headers: { cookie },
  }));
  assert.equal(second.sent, true);
  assert.equal(resend.sent.length, 2);
  assert.deepEqual(resend.sent[1].body.to, [EMAIL]);
  assert.equal(resend.sent[1].body.text, resend.sent[0].body.text);
});

test('Send my licence key gives a clear error for no usable key and never emails revoked or expired keys', async (t) => {
  const resend = await startResend(t);
  const { base, adminBase } = await startServer(t, resend.port);
  const admin = await adminLogin(adminBase);
  const requestKey = (cookie) => fetch(`${base}/api/account/license/email`, {
    method: 'POST',
    headers: { cookie },
  });

  // Signed in with no purchase or licence at all.
  const noKeyCookie = await signIn(base, 'nokey@example.com');
  const none = await requestKey(noKeyCookie);
  assert.equal(none.status, 404);
  const noneData = await none.json();
  assert.match(noneData.error, /No active licence key to email/);
  assert.equal(resend.sent.length, 0);

  // A paid key that an admin revoked must not be emailed.
  const revokedEmail = 'revoked@example.com';
  const revokedOrder = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: revokedEmail, seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  await json(await admin(`/api/orders/${revokedOrder.order.id}/pay`, { method: 'POST', body: {} }));
  let overview = await json(await admin('/api/overview'));
  const revokedLicenceId = overview.orders.find((o) => o.id === revokedOrder.order.id).licence.id;
  await json(await admin(`/api/licences/${revokedLicenceId}/revoke`, { method: 'POST', body: {} }));
  const revokedCookie = await signIn(base, revokedEmail);
  const revoked = await requestKey(revokedCookie);
  assert.equal(revoked.status, 404);
  assert.match((await revoked.json()).error, /No active licence key to email/);
  assert.equal(resend.sent.length, 0);

  // An expired key must not be emailed either.
  const expiredEmail = 'expired@example.com';
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const expiredOrder = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: expiredEmail, seats: 2, amount: 20, currency: 'USD', expiresAt: yesterday },
  }), 201);
  await json(await admin(`/api/orders/${expiredOrder.order.id}/pay`, { method: 'POST', body: {} }));
  overview = await json(await admin('/api/overview'));
  assert.equal(overview.orders.find((o) => o.id === expiredOrder.order.id).licence.status, 'expired');
  const expiredCookie = await signIn(base, expiredEmail);
  const expired = await requestKey(expiredCookie);
  assert.equal(expired.status, 404);
  assert.match((await expired.json()).error, /No active licence key to email/);
  assert.equal(resend.sent.length, 0);
});

test('a failed licence email does not use one of the five tries', async (t) => {
  const resend = await startResend(t);
  const { base, adminBase } = await startServer(t, resend.port);
  const admin = await adminLogin(adminBase);
  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  await json(await admin(`/api/orders/${created.order.id}/pay`, { method: 'POST', body: {} }));
  const cookie = await signIn(base, EMAIL);
  const requestKey = () => fetch(`${base}/api/account/license/email`, {
    method: 'POST',
    headers: { cookie },
  });

  resend.control.mode = 'fail';
  for (let i = 0; i < 5; i++) {
    const failed = await requestKey();
    assert.equal(failed.status, 502);
    assert.match((await failed.json()).error, /Resend did not send the email/);
  }
  assert.equal(resend.sent.length, 0);

  // None of the five failed sends used a try, so five real sends still work.
  resend.control.mode = 'ok';
  for (let i = 0; i < 5; i++) {
    const ok = await requestKey();
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).sent, true);
  }
  assert.equal(resend.sent.length, 5);
  const blocked = await requestKey();
  assert.equal(blocked.status, 429);
  assert.equal(resend.sent.length, 5);
});

test('a recovery retry after a lost response reuses the same Resend idempotency key', async (t) => {
  const resend = await startResend(t);
  const { base, adminBase } = await startServer(t, resend.port);
  const admin = await adminLogin(adminBase);
  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  await json(await admin(`/api/orders/${created.order.id}/pay`, { method: 'POST', body: {} }));
  const cookie = await signIn(base, EMAIL);
  const requestKey = () => fetch(`${base}/api/account/license/email`, {
    method: 'POST',
    headers: { cookie },
  });

  // The send reaches Resend, but the answer is lost before the server sees it.
  resend.control.mode = 'drop';
  const lost = await requestKey();
  assert.equal(lost.status, 502);
  assert.match((await lost.json()).error, /Could not reach Resend/);
  assert.equal(resend.sent.length, 0);
  assert.equal(resend.attempts.length, 1);

  resend.control.mode = 'ok';
  const retry = await requestKey();
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).sent, true);
  assert.equal(resend.attempts.length, 2);
  assert.equal(
    resend.attempts[1].headers['idempotency-key'],
    resend.attempts[0].headers['idempotency-key'],
    'the retry must reuse the key so Resend drops the duplicate',
  );

  // After a clear success, a new request may send the key again.
  const again = await requestKey();
  assert.equal(again.status, 200);
  await again.json();
  assert.equal(resend.attempts.length, 3);
  assert.notEqual(
    resend.attempts[2].headers['idempotency-key'],
    resend.attempts[1].headers['idempotency-key'],
  );
});

test('a key revoked during a slow recovery email is not emailed', async (t) => {
  const resend = await startResend(t, { delayMs: 300 });
  const { base, adminBase } = await startServer(t, resend.port);
  const admin = await adminLogin(adminBase);
  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  await json(await admin(`/api/orders/${created.order.id}/pay`, { method: 'POST', body: {} }));
  const overview = await json(await admin('/api/overview'));
  const licenceId = overview.orders.find((o) => o.id === created.order.id).licence.id;
  const cookie = await signIn(base, EMAIL);

  let reached;
  const resendSeen = new Promise((resolve) => { reached = resolve; });
  resend.control.announce = () => reached();
  const pending = fetch(`${base}/api/account/license/email`, {
    method: 'POST',
    headers: { cookie },
  });

  // Resend holds the request open. Revoke the key while that send is waiting.
  await resendSeen;
  await json(await admin(`/api/licences/${licenceId}/revoke`, { method: 'POST', body: {} }));

  const res = await pending;
  assert.equal(res.status, 409);
  assert.match((await res.json()).error, /revoked or expired/);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(resend.sent.length, 0, 'the revoked key must not be emailed');
});

test('Send my licence key stops after 5 requests in the rate-limit window', async (t) => {
  const resend = await startResend(t);
  const { base, adminBase } = await startServer(t, resend.port);
  const admin = await adminLogin(adminBase);
  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  await json(await admin(`/api/orders/${created.order.id}/pay`, { method: 'POST', body: {} }));
  const cookie = await signIn(base, EMAIL);
  const requestKey = () => fetch(`${base}/api/account/license/email`, {
    method: 'POST',
    headers: { cookie },
  });

  for (let i = 0; i < 5; i++) {
    const ok = await requestKey();
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).sent, true);
  }
  assert.equal(resend.sent.length, 5);

  const blocked = await requestKey();
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.match((await blocked.json()).error, /Too many licence emails/);
  assert.equal(resend.sent.length, 5, 'the blocked request must not send another email');
});
