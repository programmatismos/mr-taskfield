import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
const EMAIL = 'customer@example.com';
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

async function startResend(t, { failFirst = false } = {}) {
  const sent = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* bad body */ }
    sent.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (failFirst && sent.length === 1) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'temporary failure' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `email-${sent.length}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port, sent };
}

async function startServer(t, { resendPort = null, env = {} } = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-payment-server-'));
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
      POLAR_ACCESS_TOKEN: 'polar_test_token',
      POLAR_PRODUCT_ID: PRODUCT_ID,
      POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
      POLAR_SERVER: 'sandbox',
      RESEND_API_KEY: resendPort ? 're_test_key' : '',
      MAIL_FROM: resendPort ? FROM : '',
      RESEND_API_BASE: resendPort ? `http://127.0.0.1:${resendPort}` : '',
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
    dataDir,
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
  assert.ok(cookie, 'admin login sets a session cookie');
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

async function waitFor(check, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for the expected state');
}

function webhookRequest(body, { id = 'evt-1', timestamp = Math.floor(Date.now() / 1000), secret = WEBHOOK_SECRET } = {}) {
  const raw = JSON.stringify(body);
  const key = secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : Buffer.from(secret, 'utf8');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${raw}`).digest('base64');
  return {
    raw,
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': `v1,${signature}`,
    },
  };
}

async function sendWebhook(base, body, opts = {}) {
  const { raw, headers } = webhookRequest(body, opts);
  if (opts.badSignature) headers['webhook-signature'] = 'v1,not-a-valid-signature';
  return fetch(`${base}/api/payments/polar/webhook`, { method: 'POST', headers, body: raw });
}

function paidWebhook(orderId, { id = 'evt-paid-1', providerOrderId = 'polar-ord-1' } = {}) {
  return {
    id,
    body: {
      type: 'order.paid',
      data: {
        id: providerOrderId,
        product_id: PRODUCT_ID,
        status: 'paid',
        total_amount: 4000,
        currency: 'usd',
        customer: { email: EMAIL, name: 'Customer' },
        metadata: { order_id: orderId, seats: '2' },
      },
    },
  };
}

async function createPaidOrder(admin, body = {}) {
  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Customer', seats: 2, amount: 40, currency: 'USD', ...body },
  }), 201);
  const id = created.order.id;
  await json(await admin(`/api/orders/${id}/pay`, { method: 'POST', body: {} }));
  const overview = await json(await admin('/api/overview'));
  return { order: overview.orders.find((o) => o.id === id), overview };
}

test('signed Polar webhooks mark orders paid, ignore duplicate events, and handle partial and full refunds', async (t) => {
  const { base, adminBase } = await startServer(t);
  const admin = await adminLogin(adminBase);
  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Customer', seats: 2, amount: 40, currency: 'USD' },
  }), 201);
  const orderId = created.order.id;

  const event = paidWebhook(orderId);
  const invalid = await sendWebhook(base, event.body, { id: event.id, badSignature: true });
  assert.equal(invalid.status, 403);
  assert.equal(await invalid.text(), 'Invalid signature');
  let overview = await json(await admin('/api/overview'));
  assert.equal(overview.orders.find((o) => o.id === orderId).status, 'pending');

  const paidRes = await sendWebhook(base, event.body, { id: event.id });
  assert.equal(paidRes.status, 202);
  overview = await json(await admin('/api/overview'));
  let order = overview.orders.find((o) => o.id === orderId);
  assert.equal(order.status, 'paid');
  assert.equal(order.provider, 'polar');
  assert.equal(order.providerOrderId, 'polar-ord-1');
  assert.ok(order.licence);
  assert.equal(order.licence.status, 'active');
  assert.equal(order.licence.seats, 2);
  const licenceId = order.licence.id;
  const licenceCount = overview.licences.length;
  const orderCount = overview.orders.length;

  // The same event id twice must not issue another licence or change the order.
  const duplicateRes = await sendWebhook(base, event.body, { id: event.id });
  assert.equal(duplicateRes.status, 202);
  overview = await json(await admin('/api/overview'));
  assert.equal(overview.orders.length, orderCount);
  assert.equal(overview.licences.length, licenceCount);
  order = overview.orders.find((o) => o.id === orderId);
  assert.equal(order.status, 'paid');
  assert.equal(order.licence.id, licenceId);

  // A partial Polar refund leaves the order paid and the key active.
  const partialRes = await sendWebhook(base, {
    type: 'order.refunded',
    data: {
      id: 'polar-ord-1',
      product_id: PRODUCT_ID,
      status: 'partially_refunded',
      total_amount: 4000,
      refunded_amount: 1000,
      customer: { email: EMAIL },
      metadata: { order_id: orderId },
    },
  }, { id: 'evt-refund-partial' });
  assert.equal(partialRes.status, 202);
  overview = await json(await admin('/api/overview'));
  order = overview.orders.find((o) => o.id === orderId);
  assert.equal(order.status, 'paid');
  assert.equal(order.refundedAt, null);
  assert.equal(order.licence.status, 'active');
  assert.equal(overview.licences.find((l) => l.id === licenceId).status, 'active');

  // A full Polar refund marks the order refunded and revokes the key.
  const fullRes = await sendWebhook(base, {
    type: 'order.refunded',
    data: {
      id: 'polar-ord-1',
      product_id: PRODUCT_ID,
      status: 'refunded',
      total_amount: 4000,
      refunded_amount: 4000,
      customer: { email: EMAIL },
      metadata: { order_id: orderId },
    },
  }, { id: 'evt-refund-full' });
  assert.equal(fullRes.status, 202);
  overview = await json(await admin('/api/overview'));
  order = overview.orders.find((o) => o.id === orderId);
  assert.equal(order.status, 'refunded');
  assert.ok(order.refundedAt);
  assert.equal(order.licence.status, 'revoked');
  assert.ok(overview.actions.some((a) => a.action === 'refund' && a.orderId === orderId && /Polar webhook/.test(a.reason)));
});

test('a failed licence email can be retried and then succeeds', async (t) => {
  const resend = await startResend(t, { failFirst: true });
  const { adminBase } = await startServer(t, { resendPort: resend.port });
  const admin = await adminLogin(adminBase);
  const { order } = await createPaidOrder(admin, { seats: 2, amount: 40 });
  const key = order.licence.key;

  const first = await admin(`/api/orders/${order.id}/email`, { method: 'POST', body: {} });
  assert.equal(first.status, 502);
  const firstData = await first.json();
  assert.match(firstData.error, /temporary failure/);
  let overview = await json(await admin('/api/overview'));
  let latest = overview.orders.find((o) => o.id === order.id);
  assert.equal(latest.emailSentAt, null);
  assert.match(latest.emailError, /temporary failure/);
  assert.equal(resend.sent.length, 1);
  assert.deepEqual(overview.usage, { signups: overview.accounts.length, paidOrders: 1, failedEmails: 1 });

  const retry = await json(await admin(`/api/orders/${order.id}/email`, { method: 'POST', body: {} }));
  assert.equal(retry.sent, true);
  assert.ok(retry.emailSentAt);
  overview = await json(await admin('/api/overview'));
  latest = overview.orders.find((o) => o.id === order.id);
  assert.ok(latest.emailSentAt);
  assert.equal(latest.emailError, null);
  assert.equal(resend.sent.length, 2);
  assert.deepEqual(resend.sent[1].body.to, [EMAIL]);
  assert.match(resend.sent[1].body.text, new RegExp(key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(overview.usage.failedEmails, 0);
});

test('licences expiring soon appear in admin attention and email one reminder', async (t) => {
  const resend = await startResend(t);
  const { adminBase } = await startServer(t, {
    resendPort: resend.port,
    env: { EXPIRY_REMINDER_DAYS: '7', EXPIRY_REMINDER_POLL_MS: '50' },
  });
  const admin = await adminLogin(adminBase);
  const dateInDays = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const soonUntil = dateInDays(2);
  const { order: soon } = await createPaidOrder(admin, { seats: 2, amount: 40, expiresAt: soonUntil });
  const { order: far } = await createPaidOrder(admin, {
    customerEmail: 'far@example.com', seats: 2, amount: 40, expiresAt: dateInDays(30),
  });

  const overview = await json(await admin('/api/overview'));
  assert.equal(overview.attention.expiring.length, 1);
  assert.equal(overview.attention.expiring[0].id, soon.licence.id);
  assert.equal(overview.attention.expiring[0].customerEmail, EMAIL);
  assert.notEqual(overview.attention.expiring[0].id, far.licence.id);

  await waitFor(() => resend.sent.length >= 1);
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(resend.sent.length, 1, 'each licence gets one reminder for its expiry date');
  const mail = resend.sent[0].body;
  assert.deepEqual(mail.to, [EMAIL]);
  assert.match(mail.subject, /expires on/);
  assert.match(mail.text, new RegExp(`Expires: ${soonUntil}`));
  assert.match(mail.text, /Seats: 2/);
  assert.match(mail.text, /account drops to Free/);
  assert.match(mail.text, /devices are signed out/);
});

test('the admin action log keeps only the newest entries up to the limit', async (t) => {
  const { adminBase } = await startServer(t, { env: { ADMIN_ACTION_LOG_LIMIT: '3' } });
  const admin = await adminLogin(adminBase);
  const licenceIds = [];
  for (let i = 0; i < 5; i++) {
    const issued = await json(await admin('/api/licences', {
      method: 'POST',
      body: { customerEmail: EMAIL, seats: 1 },
    }), 201);
    licenceIds.push(issued.licence.id);
    await json(await admin(`/api/licences/${issued.licence.id}/revoke`, { method: 'POST', body: {} }));
  }

  const overview = await json(await admin('/api/overview'));
  assert.equal(overview.actions.length, 3, 'the overview returns only the newest entries');
  assert.deepEqual(overview.actions.map((a) => a.licenceId), [licenceIds[4], licenceIds[3], licenceIds[2]]);
});

test('the admin action log deletes old rows and keeps new rows', async (t) => {
  const { adminBase, dataDir } = await startServer(t, { env: { ADMIN_ACTION_RETENTION_DAYS: '1' } });
  const admin = await adminLogin(adminBase);
  const logRevoke = async (email) => {
    const issued = await json(await admin('/api/licences', {
      method: 'POST',
      body: { customerEmail: email, seats: 1 },
    }), 201);
    await json(await admin(`/api/licences/${issued.licence.id}/revoke`, { method: 'POST', body: {} }));
    return issued.licence.id;
  };

  const firstNew = await logRevoke('first@example.com');
  const oldAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  try {
    db.prepare(`INSERT INTO admin_actions (id, created_at, action, order_id, licence_id, customer_email, reason)
      VALUES (?,?,?,?,?,?,?)`).run('act-old-row', oldAt, 'revoke', null, 'lic-old', 'old@example.com', 'Old action');
  } finally {
    db.close();
  }

  const secondNew = await logRevoke('second@example.com');
  const overview = await json(await admin('/api/overview'));
  const ids = overview.actions.map((a) => a.licenceId);
  assert.equal(ids.includes('lic-old'), false, 'the old row must be deleted');
  assert.deepEqual(ids, [secondNew, firstNew], 'new rows must stay');
});

test('EXPIRY_REMINDER_DAYS=0 uses one day in both admin and reminders', async (t) => {
  const resend = await startResend(t);
  const { adminBase } = await startServer(t, {
    resendPort: resend.port,
    env: { EXPIRY_REMINDER_DAYS: '0', EXPIRY_REMINDER_POLL_MS: '50' },
  });
  const admin = await adminLogin(adminBase);
  const dateInDays = (n) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const today = new Date().toISOString().slice(0, 10);
  const { order: todayOrder } = await createPaidOrder(admin, { seats: 1, amount: 20, expiresAt: today });
  const { order: laterOrder } = await createPaidOrder(admin, {
    customerEmail: 'later@example.com', seats: 1, amount: 20, expiresAt: dateInDays(3),
  });

  const overview = await json(await admin('/api/overview'));
  assert.deepEqual(overview.attention.expiring.map((l) => l.id), [todayOrder.licence.id]);
  assert.equal(laterOrder.licence.id === todayOrder.licence.id, false);

  await waitFor(() => resend.sent.length >= 1);
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(resend.sent.length, 1, 'only the licence inside the one-day window gets a reminder');
  assert.deepEqual(resend.sent[0].body.to, [EMAIL]);
  assert.match(resend.sent[0].body.text, new RegExp(`Expires: ${today}`));
});

test('paid-order edits fix customer details, reject amount changes, and reissue on expiry changes', async (t) => {
  const { adminBase } = await startServer(t);
  const admin = await adminLogin(adminBase);
  const { order } = await createPaidOrder(admin, { seats: 2, amount: 40 });
  const originalKey = order.licence.key;

  const amount = await admin(`/api/orders/${order.id}`, { method: 'PATCH', body: { amount: 60 } });
  assert.equal(amount.status, 400);
  assert.match((await amount.json()).error, /amount stays fixed/i);
  const currency = await admin(`/api/orders/${order.id}`, { method: 'PATCH', body: { currency: 'EUR' } });
  assert.equal(currency.status, 400);
  assert.match((await currency.json()).error, /currency stays fixed/i);

  const details = await json(await admin(`/api/orders/${order.id}`, {
    method: 'PATCH',
    body: { customerEmail: 'new@example.com', notes: 'Updated note' },
  }));
  assert.equal(details.changed, true);
  assert.equal(details.emailCleared, true);
  assert.equal(details.keyReissued, false);
  let overview = await json(await admin('/api/overview'));
  let latest = overview.orders.find((o) => o.id === order.id);
  assert.equal(latest.customerEmail, 'new@example.com');
  assert.equal(latest.notes, 'Updated note');
  assert.equal(latest.licence.customerEmail, 'new@example.com');
  assert.equal(latest.licence.key, originalKey);
  assert.ok(overview.actions.some((a) => a.action === 'paid_order_edit' && a.orderId === order.id && /email/.test(a.reason)));

  const expiry = await json(await admin(`/api/orders/${order.id}`, {
    method: 'PATCH',
    body: { expiresAt: '2027-12-31' },
  }));
  assert.equal(expiry.keyReissued, true);
  overview = await json(await admin('/api/overview'));
  latest = overview.orders.find((o) => o.id === order.id);
  assert.notEqual(latest.licence.key, originalKey);
  assert.equal(latest.licence.seats, 2);
  assert.match(latest.expiresAt, /^2027-12-31/);
  assert.equal(overview.licences.find((l) => l.key === originalKey).status, 'revoked');
  assert.ok(overview.actions.some((a) => a.action === 'reissue' && a.orderId === order.id && /expiry/.test(a.reason)));
});

test('auth limits stop repeated sign-in links and repeated admin login failures', async (t) => {
  const cooldown = await startServer(t, {
    env: { AUTH_LINK_COOLDOWN_MS: '60000', AUTH_LINK_HOUR_MAX: '5', AUTH_CALLER_MAX: '100' },
  });
  const link = (base, email) => fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  assert.equal((await link(cooldown.base, 'cooldown@example.com')).status, 200);
  const second = await link(cooldown.base, 'cooldown@example.com');
  assert.equal(second.status, 429);
  assert.ok(Number(second.headers.get('retry-after')) > 0);
  assert.match((await second.json()).error, /Too many sign-in links/);

  // Admin login locks after 10 wrong attempts in the window.
  for (let i = 0; i < 10; i++) {
    const wrong = await fetch(`${cooldown.adminBase}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(wrong.status, 401);
  }
  const locked = await fetch(`${cooldown.adminBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(locked.status, 429);
  assert.ok(Number(locked.headers.get('retry-after')) > 0);

  const hourly = await startServer(t, {
    env: { AUTH_LINK_COOLDOWN_MS: '0', AUTH_LINK_HOUR_MAX: '2', AUTH_CALLER_MAX: '3' },
  });
  assert.equal((await link(hourly.base, 'hourly@example.com')).status, 200);
  assert.equal((await link(hourly.base, 'hourly@example.com')).status, 200);
  const hourlyThird = await link(hourly.base, 'hourly@example.com');
  assert.equal(hourlyThird.status, 429);
  assert.match((await hourlyThird.json()).error, /Too many sign-in links/);

  assert.equal((await link(hourly.base, 'other@example.com')).status, 200);
  const callerBlocked = await link(hourly.base, 'another@example.com');
  assert.equal(callerBlocked.status, 429);
  assert.ok(Number(callerBlocked.headers.get('retry-after')) > 0);
});
