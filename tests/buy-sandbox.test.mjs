import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
const EMAIL = 'buyer@example.com';
const FROM = 'Mr. TaskField <licences@example.com>';
const PRODUCT_ID = 'prod_test';
const WEBHOOK_SECRET = `whsec_${Buffer.from('polar-webhook-test-secret').toString('base64')}`;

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

async function startMock(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { /* keep raw */ }
    await handler({ req, res, body, raw });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port };
}

async function startPolar(t) {
  const requests = [];
  const { port } = await startMock(t, async ({ req, res, body }) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.method === 'POST' && req.url === '/v1/checkouts/') {
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'chk_sandbox_1', url: 'https://sandbox.polar.sh/checkout/chk_sandbox_1' }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: 'not found' }));
  });
  return { port, requests };
}

async function startResend(t, { status = 200 } = {}) {
  const sent = [];
  const { port } = await startMock(t, async ({ req, res, body }) => {
    sent.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'mailbox is full' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `email-${sent.length}` }));
  });
  return { port, sent };
}

async function startAlertWebhook(t) {
  const sent = [];
  const { port } = await startMock(t, async ({ req, res, body }) => {
    if (req.method === 'POST' && req.url === '/alert') {
      sent.push(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"detail":"not found"}');
  });
  return { url: `http://127.0.0.1:${port}/alert`, sent };
}

async function startServer(t, env = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-buy-server-'));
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
      POLAR_API_BASE: '',
      RESEND_API_KEY: '',
      MAIL_FROM: '',
      RESEND_API_BASE: '',
      BUY_PRICE: '',
      BUY_CURRENCY: '',
      BUY_SEATS: '',
      BUY_TERM_DAYS: '',
      ALERT_WEBHOOK_URL: '',
      ...env,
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
    output: () => output,
  };
}

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
}

async function adminLogin(adminBase) {
  const res = await fetch(`${adminBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  await json(res);
  const cookie = cookieHeader(res, 'mtf_admin');
  assert.ok(cookie);
  return async (urlPath, { method = 'GET', body } = {}) => fetch(`${adminBase}${urlPath}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function signIn(base, email) {
  const linkRes = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const { devLink } = await json(linkRes);
  const verifyRes = await fetch(devLink, { redirect: 'manual' });
  assert.equal(verifyRes.status, 302);
  return `${cookieHeader(verifyRes, 'sid')}; ${cookieHeader(verifyRes, 'did')}`;
}

async function sendPaidWebhook(base, order) {
  const body = {
    type: 'order.paid',
    data: {
      id: 'polar-ord-buy-1',
      product_id: PRODUCT_ID,
      status: 'paid',
      total_amount: 2000,
      currency: 'usd',
      customer: { email: EMAIL, name: 'Buyer' },
      metadata: {
        order_id: order.metadata.order_id,
        seats: order.metadata.seats,
      },
    },
  };
  const raw = JSON.stringify(body);
  const id = 'evt-buy-paid-1';
  const timestamp = Math.floor(Date.now() / 1000);
  const key = Buffer.from(WEBHOOK_SECRET.slice(6), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${raw}`).digest('base64');
  return fetch(`${base}/api/payments/polar/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': `v1,${signature}`,
    },
    body: raw,
  });
}

async function waitFor(check, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for the expected state');
}

test('the public Buy page starts a Polar sandbox checkout and the paid order delivers a licence key', async (t) => {
  const polar = await startPolar(t);
  const resend = await startResend(t);
  const { base, adminBase } = await startServer(t, {
    POLAR_ACCESS_TOKEN: 'polar_test_token',
    POLAR_PRODUCT_ID: PRODUCT_ID,
    POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
    POLAR_SERVER: 'sandbox',
    POLAR_API_BASE: `http://127.0.0.1:${polar.port}`,
    RESEND_API_KEY: 're_test_key',
    MAIL_FROM: FROM,
    RESEND_API_BASE: `http://127.0.0.1:${resend.port}`,
    BUY_PRICE: '20',
    BUY_CURRENCY: 'USD',
    BUY_SEATS: '2',
    BUY_TERM_DAYS: '365',
  });

  const page = await fetch(`${base}/buy`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Buy Mr\. TaskField Pro/);
  assert.match(html, /\/js\/buy\.js/);

  const offer = await json(await fetch(`${base}/api/buy`));
  assert.deepEqual(offer, { enabled: true, price: 20, currency: 'USD', seats: 2, termDays: 365 });

  const bad = await fetch(`${base}/api/buy/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'not-an-email' }),
  });
  assert.equal(bad.status, 400);
  assert.equal(polar.requests.length, 0, 'a bad email must not call Polar');

  const checkoutRes = await fetch(`${base}/api/buy/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, name: 'Buyer' }),
  });
  const checkout = await json(checkoutRes);
  assert.equal(checkout.checkoutUrl, 'https://sandbox.polar.sh/checkout/chk_sandbox_1');

  assert.equal(polar.requests.length, 1);
  const polarReq = polar.requests[0];
  assert.equal(polarReq.method, 'POST');
  assert.equal(polarReq.url, '/v1/checkouts/');
  assert.equal(polarReq.headers.authorization, 'Bearer polar_test_token');
  assert.deepEqual(polarReq.body.products, [PRODUCT_ID]);
  assert.deepEqual(polarReq.body.prices[PRODUCT_ID], [{
    amount_type: 'fixed', price_amount: 2000, price_currency: 'usd',
  }]);
  assert.equal(polarReq.body.customer_email, EMAIL);
  assert.equal(polarReq.body.customer_name, 'Buyer');
  assert.equal(polarReq.body.metadata.seats, '2');
  assert.match(polarReq.body.metadata.order_id, /^ord-/);
  assert.ok(polarReq.body.metadata.expires_at);
  assert.equal(polarReq.body.success_url, `${base}/buy?paid=1`);

  const admin = await adminLogin(adminBase);
  let overview = await json(await admin('/api/overview'));
  assert.equal(overview.payments.polar.sandbox, true);
  assert.equal(overview.payments.polar.checkout, true);
  assert.equal(overview.payments.polar.webhook, true);
  assert.equal(overview.orders.length, 1, 'no admin-made order exists');
  let order = overview.orders[0];
  assert.equal(order.status, 'pending');
  assert.equal(order.customerEmail, EMAIL);
  assert.equal(order.customerName, 'Buyer');
  assert.equal(order.seats, 2);
  assert.equal(order.amountCents, 2000);
  assert.equal(order.currency, 'USD');
  assert.equal(order.provider, 'polar');
  assert.equal(order.checkoutId, 'chk_sandbox_1');
  assert.equal(order.checkoutUrl, 'https://sandbox.polar.sh/checkout/chk_sandbox_1');
  assert.equal(order.notes, 'Public Buy page');
  const termMs = new Date(order.expiresAt).getTime() - Date.now();
  assert.ok(termMs > 364 * 24 * 60 * 60 * 1000 && termMs <= 365 * 24 * 60 * 60 * 1000, 'licence term is one year');

  const paid = await sendPaidWebhook(base, polarReq.body);
  assert.equal(paid.status, 202);
  overview = await json(await admin('/api/overview'));
  order = overview.orders.find((o) => o.id === order.id);
  assert.equal(order.status, 'paid');
  assert.equal(order.providerOrderId, 'polar-ord-buy-1');
  assert.ok(order.licence);
  assert.equal(order.licence.status, 'active');
  assert.equal(order.licence.seats, 2);
  assert.equal(order.licence.expiresAt, order.expiresAt);

  await waitFor(() => resend.sent.length >= 1);
  const mail = resend.sent[0].body;
  assert.deepEqual(mail.to, [EMAIL]);
  assert.match(mail.subject, /licence key/i);
  assert.match(mail.text, new RegExp(order.licence.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const cookie = await signIn(base, EMAIL);
  const activation = await fetch(`${base}/api/account/license`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ key: order.licence.key }),
  });
  const account = await json(activation);
  assert.equal(account.plan.id, 'pro');
  assert.equal(account.plan.seats, 2);
});

test('the public Buy page limits checkout starts per address and logs the limit', async (t) => {
  const polar = await startPolar(t);
  const resend = await startResend(t);
  const alerts = await startAlertWebhook(t);
  const server = await startServer(t, {
    POLAR_ACCESS_TOKEN: 'polar_test_token',
    POLAR_PRODUCT_ID: PRODUCT_ID,
    POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
    POLAR_SERVER: 'sandbox',
    POLAR_API_BASE: `http://127.0.0.1:${polar.port}`,
    RESEND_API_KEY: 're_test_key',
    MAIL_FROM: FROM,
    RESEND_API_BASE: `http://127.0.0.1:${resend.port}`,
    ALERT_WEBHOOK_URL: alerts.url,
  });
  const checkout = (n) => fetch(`${server.base}/api/buy/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: `buyer${n}@example.com`, name: 'Buyer' }),
  });
  for (let i = 0; i < 20; i += 1) await json(await checkout(i));
  assert.equal(polar.requests.length, 20);

  const limited = await checkout(20);
  const data = await limited.json();
  assert.equal(limited.status, 429, JSON.stringify(data));
  assert.match(data.error, /Too many checkout requests/i);
  assert.ok(Number(limited.headers.get('retry-after')) > 0, 'retry-after tells the caller when to try again');
  assert.equal(polar.requests.length, 20, 'a limited request must not call Polar');
  await waitFor(() => /\[buy\] Checkout limit reached for .*; try again in \d+s/.test(server.output()));
  await waitFor(() => alerts.sent.some((a) => /^\[buy\] Checkout limit reached for .*; try again in \d+s$/.test(a.text)));
});

test('failed checkout and licence email calls are written to the log', async (t) => {
  const polar = await startMock(t, async ({ res }) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: 'Polar is having a bad day' }));
  });
  const resend = await startResend(t, { status: 500 });
  const alerts = await startAlertWebhook(t);
  const server = await startServer(t, {
    POLAR_ACCESS_TOKEN: 'polar_test_token',
    POLAR_PRODUCT_ID: PRODUCT_ID,
    POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
    POLAR_SERVER: 'sandbox',
    POLAR_API_BASE: `http://127.0.0.1:${polar.port}`,
    RESEND_API_KEY: 're_test_key',
    MAIL_FROM: FROM,
    RESEND_API_BASE: `http://127.0.0.1:${resend.port}`,
    ALERT_WEBHOOK_URL: alerts.url,
  });

  // A failed public checkout answers 502 and leaves a log line.
  const failed = await fetch(`${server.base}/api/buy/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, name: 'Buyer' }),
  });
  const failedBody = await failed.json();
  assert.equal(failed.status, 502, JSON.stringify(failedBody));
  assert.match(failedBody.error, /Polar did not create the checkout/);
  await waitFor(() => /\[payments\] Polar checkout failed for order ord-[^:]+: 500 Polar is having a bad day/.test(server.output()));
  await waitFor(() => alerts.sent.some((a) => /^\[payments\] Polar checkout failed for order ord-[^:]+: 500 Polar is having a bad day/.test(a.text)));

  // A paid order whose licence email fails logs the failure, once per send.
  const admin = await adminLogin(server.adminBase);
  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Buyer', seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  const orderId = created.order.id;
  await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
  const manual = await admin(`/api/orders/${orderId}/email`, { method: 'POST', body: {} });
  const manualBody = await manual.json();
  assert.equal(manual.status, 502, JSON.stringify(manualBody));
  await waitFor(() => new RegExp(`\\[email\\] Licence email failed for order ${orderId} \\(manual resend\\): Resend did not send the email \\(500\\)`).test(server.output()));
  await waitFor(() => alerts.sent.some((a) => new RegExp(`^\\[email\\] Licence email failed for order ${orderId} \\(manual resend\\): Resend did not send the email \\(500\\)`).test(a.text)));
});

test('a failed Polar webhook logs and alerts the operator', async (t) => {
  const alerts = await startAlertWebhook(t);
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-alert-webhook-'));
  const wrapper = `
    const { closeDb } = await import('./db.js');
    await import('./server.js');
    await new Promise((resolve) => setTimeout(resolve, 50));
    closeDb();
    console.log('DB_CLOSED');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', wrapper], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
      ADMIN_PATH,
      ADMIN_PASSWORD,
      AUTH_DEV: '1',
      POLAR_ACCESS_TOKEN: 'polar_test_token',
      POLAR_PRODUCT_ID: PRODUCT_ID,
      POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
      POLAR_API_BASE: '',
      RESEND_API_KEY: '',
      MAIL_FROM: '',
      RESEND_API_BASE: '',
      ALERT_WEBHOOK_URL: alerts.url,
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
      if (output.includes(`on http://127.0.0.1:${port}`) && output.includes('DB_CLOSED')) {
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
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const raw = JSON.stringify({ type: 'order.paid', data: { id: 'polar-ord-alert', product_id: PRODUCT_ID, metadata: {} } });
  const id = 'evt-alert-webhook-1';
  const timestamp = Math.floor(Date.now() / 1000);
  const key = Buffer.from(WEBHOOK_SECRET.slice(6), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${raw}`).digest('base64');
  const res = await fetch(`http://127.0.0.1:${port}/api/payments/polar/webhook`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': `v1,${signature}`,
    },
    body: raw,
  });
  assert.equal(res.status, 500);
  await waitFor(() => /\[payments\] Polar webhook failed:/.test(output));
  await waitFor(() => alerts.sent.some((a) => /^\[payments\] Polar webhook failed: /.test(a.text)));
});

test('the public Buy page is off when Polar or email is not set', async (t) => {
  const { base } = await startServer(t);
  const page = await fetch(`${base}/buy`);
  assert.equal(page.status, 200);
  const offer = await json(await fetch(`${base}/api/buy`));
  assert.equal(offer.enabled, false);
  const checkout = await fetch(`${base}/api/buy/checkout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, name: 'Buyer' }),
  });
  const data = await checkout.json();
  assert.equal(checkout.status, 503);
  assert.match(data.error, /not open/i);
});
