import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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

async function startServer(t) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-reissue-server-'));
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
      RESEND_API_KEY: '',
      MAIL_FROM: '',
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

async function signIn(base, email, { userAgent = null } = {}) {
  const linkRes = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  assert.equal(linkRes.status, 200);
  const { devLink } = await linkRes.json();
  const verifyRes = await fetch(devLink, {
    redirect: 'manual',
    ...(userAgent ? { headers: { 'user-agent': userAgent } } : {}),
  });
  const sid = cookieHeader(verifyRes, 'sid');
  const did = cookieHeader(verifyRes, 'did');
  if (verifyRes.status !== 302 || !sid || !did) {
    return { refused: true, status: verifyRes.status, location: verifyRes.headers.get('location') };
  }
  return { refused: false, cookie: `${sid}; ${did}`, location: verifyRes.headers.get('location') };
}

async function browserFetch(base, cookie, urlPath, { method = 'GET', body } = {}) {
  return fetch(`${base}${urlPath}`, {
    method,
    headers: {
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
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

// One paid 4-seat order, activated on four signed-in devices.
async function setupFourSeatAccount(t) {
  const { base, adminBase, dataDir } = await startServer(t);
  const admin = await adminLogin(adminBase);

  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Customer', seats: 4, amount: 40, currency: 'USD' },
  }), 201);
  const orderId = created.order.id;
  await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));

  const first = await signIn(base, EMAIL);
  assert.equal(first.refused, false);
  const activated = await json(await browserFetch(base, first.cookie, '/api/account/license', {
    method: 'POST',
    body: { key: (await json(await admin('/api/overview'))).orders.find((o) => o.id === orderId).licence.key },
  }));
  assert.equal(activated.plan.id, 'pro');
  assert.equal(activated.plan.seats, 4);

  const devices = [first];
  for (let i = 0; i < 3; i++) {
    const next = await signIn(base, EMAIL);
    assert.equal(next.refused, false, 'all four devices fit on the 4-seat licence');
    devices.push(next);
  }
  assert.equal((await json(await browserFetch(base, first.cookie, '/api/account'))).seatsUsed, 4);
  return { base, admin, adminBase, orderId, devices, dataDir };
}

test('a reissued smaller key keeps the old four seat limit until activation', async (t) => {
  const { base, admin, orderId, devices } = await setupFourSeatAccount(t);

  const edit = await json(await admin(`/api/orders/${orderId}`, {
    method: 'PATCH',
    body: { seats: 2 },
  }));
  assert.equal(edit.keyReissued, true);

  const overview = await json(await admin('/api/overview'));
  const order = overview.orders.find((o) => o.id === orderId);
  assert.equal(order.status, 'paid');
  assert.deepEqual(order.reissueHold, { accounts: 1, seats: 4, devices: 4 });
  assert.equal(order.licence.seats, 2);

  const account = await json(await browserFetch(base, devices[0].cookie, '/api/account'));
  assert.equal(account.reissueNotice.seats, 4);
  assert.equal(account.reissueNotice.newSeats, 2);
  assert.equal(account.reissueNotice.liveDevices, 4);
  assert.equal(account.reissueNotice.signedOut, 2);
  assert.equal(account.seatsUsed, 4);
  assert.equal(account.devices.filter((d) => !d.revokedAt).length, 4);

  // No signed-in device was removed by the reissue.
  for (const device of devices) {
    const res = await browserFetch(base, device.cookie, '/api/account');
    assert.equal(res.status, 200);
  }

  // A fifth device is refused against the old four seats, not the new two.
  const fifth = await signIn(base, EMAIL);
  assert.equal(fifth.refused, true);
  assert.equal(fifth.status, 302);
  assert.match(fifth.location, /refused=seat_limit/);
  assert.match(fifth.location, /seats=4/);
});

test('the admin action log records paid edits, reissues, refunds, revokes and End hold', async (t) => {
  const { admin, orderId } = await setupFourSeatAccount(t);

  await json(await admin(`/api/orders/${orderId}`, { method: 'PATCH', body: { notes: 'Changed by phone' } }));
  let overview = await json(await admin('/api/overview'));
  let entry = overview.actions.find((a) => a.action === 'paid_order_edit' && a.orderId === orderId);
  assert.ok(entry, 'a paid order edit is logged');
  assert.ok(Date.parse(entry.createdAt) > 0, 'the log entry has a time');
  assert.equal(entry.customerEmail, EMAIL);
  assert.match(entry.reason, /Paid order edited: notes updated\./);

  await json(await admin(`/api/orders/${orderId}`, { method: 'PATCH', body: { seats: 2 } }));
  overview = await json(await admin('/api/overview'));
  entry = overview.actions.find((a) => a.action === 'reissue' && a.orderId === orderId);
  assert.ok(entry, 'a paid order reissue is logged');
  assert.ok(Date.parse(entry.createdAt) > 0);
  assert.match(entry.reason, /seats 4 -> 2/);
  assert.match(entry.reason, /old key revoked/i);

  await json(await admin(`/api/orders/${orderId}/end-hold`, { method: 'POST', body: {} }));
  overview = await json(await admin('/api/overview'));
  entry = overview.actions.find((a) => a.action === 'end_hold' && a.orderId === orderId);
  assert.ok(entry, 'End hold is logged');
  assert.ok(Date.parse(entry.createdAt) > 0);
  assert.match(entry.reason, /seat hold/i);
  assert.match(entry.reason, /order stays paid/i);

  await json(await admin(`/api/orders/${orderId}/refund`, { method: 'POST', body: {} }));
  overview = await json(await admin('/api/overview'));
  entry = overview.actions.find((a) => a.action === 'refund' && a.orderId === orderId);
  assert.ok(entry, 'a refund is logged');
  assert.ok(Date.parse(entry.createdAt) > 0);
  assert.match(entry.reason, /Refunded in the admin portal; licence key revoked\./);

  const issued = await json(await admin('/api/licences', {
    method: 'POST',
    body: { customerEmail: EMAIL, seats: 1 },
  }), 201);
  await json(await admin(`/api/licences/${issued.licence.id}/revoke`, { method: 'POST', body: {} }));
  overview = await json(await admin('/api/overview'));
  entry = overview.actions.find((a) => a.action === 'revoke' && a.licenceId === issued.licence.id);
  assert.ok(entry, 'a licence revoke is logged');
  assert.ok(Date.parse(entry.createdAt) > 0);
  assert.equal(entry.orderId, null);
  assert.equal(entry.customerEmail, EMAIL);
  assert.match(entry.reason, /revoked in the admin portal/i);
  assert.equal(overview.actions[0].action, 'revoke', 'newest action comes first');
});

test('deactivating an activation still logs a licence row that is already revoked', async (t) => {
  const { admin, orderId, dataDir } = await setupFourSeatAccount(t);
  let overview = await json(await admin('/api/overview'));
  const order = overview.orders.find((o) => o.id === orderId);
  const licenceId = order.licence.id;
  const activationId = order.licence.activationId;
  assert.ok(activationId, 'the paid key is activated on the account');

  // Revoke the admin licence row only, leaving the activation row active.
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  try {
    db.prepare("UPDATE admin_licences SET revoked_at = ?, revoked_reason = 'admin' WHERE id = ?")
      .run(new Date().toISOString(), licenceId);
  } finally {
    db.close();
  }

  await json(await admin(`/api/accounts/${encodeURIComponent(activationId)}/deactivate`, {
    method: 'POST', body: {},
  }));
  overview = await json(await admin('/api/overview'));
  const entry = overview.actions.find((a) => a.action === 'deactivate');
  assert.ok(entry, 'deactivation is logged');
  assert.equal(entry.licenceId, licenceId, 'the log keeps the licence id even when its row was revoked');
  assert.equal(entry.orderId, orderId);
  assert.equal(entry.customerEmail, EMAIL);
});

test('a sync conflict names the device whose version won', async (t) => {
  const { base, adminBase } = await startServer(t);
  const admin = await adminLogin(adminBase);
  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Customer', seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  const orderId = created.order.id;
  await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
  const overview = await json(await admin('/api/overview'));
  const key = overview.orders.find((o) => o.id === orderId).licence.key;

  const firefox = await signIn(base, EMAIL, {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0',
  });
  assert.equal(firefox.refused, false);
  await json(await browserFetch(base, firefox.cookie, '/api/account/license', {
    method: 'POST',
    body: { key },
  }));
  const chrome = await signIn(base, EMAIL, {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  });
  assert.equal(chrome.refused, false);

  const state = await json(await browserFetch(base, firefox.cookie, '/api/state'));
  const createdTask = await json(await browserFetch(base, firefox.cookie, '/api/tasks', {
    method: 'POST',
    body: { fieldId: state.fields[0].id, title: 'Shared task' },
  }));
  const task = createdTask.tasks.find((x) => x.title === 'Shared task');
  assert.ok(task);

  const first = await json(await browserFetch(base, firefox.cookie, '/api/sync/push', {
    method: 'POST',
    body: { rows: [{ entity: 'task', id: task.id, baseRev: task.rev, title: 'Firefox version' }], cursor: 0 },
  }));
  assert.equal(first.applied.length, 1);

  const second = await json(await browserFetch(base, chrome.cookie, '/api/sync/push', {
    method: 'POST',
    body: { rows: [{ entity: 'task', id: task.id, baseRev: task.rev, title: 'Chrome stale version' }], cursor: 0 },
  }));
  assert.equal(second.applied.length, 0);
  assert.equal(second.conflicts.length, 1);
  assert.equal(second.conflicts[0].winner.name, 'Firefox on Windows');
  assert.equal(second.conflicts[0].current.title, 'Firefox version');
});

test('End hold drops the account to Free without a refund and keeps the replacement key valid', async (t) => {
  const { base, admin, orderId, devices } = await setupFourSeatAccount(t);
  await json(await admin(`/api/orders/${orderId}`, { method: 'PATCH', body: { seats: 2 } }));

  const before = await json(await admin('/api/overview'));
  const heldOrder = before.orders.find((o) => o.id === orderId);
  const replacementKey = heldOrder.licence.key;
  const replacementLicenceId = heldOrder.licenceId;
  assert.deepEqual(heldOrder.reissueHold, { accounts: 1, seats: 4, devices: 4 });
  assert.equal(before.attention.replacementPending.length, 1);

  const ended = await json(await admin(`/api/orders/${orderId}/end-hold`, { method: 'POST', body: {} }));
  assert.deepEqual(ended, { ok: true, accounts: 1 });

  const after = await json(await admin('/api/overview'));
  const order = after.orders.find((o) => o.id === orderId);
  assert.equal(order.status, 'paid');
  assert.equal(order.refundedAt, null);
  assert.equal(order.reissueHold, null);
  assert.equal(after.attention.replacementPending.length, 0);
  assert.equal(order.licence.seats, 2);
  assert.equal(order.licence.status, 'active');
  assert.equal(order.licence.revokedAt, null);
  assert.equal(after.licences.find((l) => l.id === replacementLicenceId).status, 'active');
  const adminAccount = after.accounts.find((a) => a.email === EMAIL);
  assert.equal(adminAccount.plan, 'free');
  assert.equal(adminAccount.liveDevices, 1);

  // End hold keeps one device signed in and signs out the other three.
  let activeCookie = null;
  let account = null;
  for (const device of devices) {
    const res = await browserFetch(base, device.cookie, '/api/account');
    if (res.status === 200) {
      activeCookie = device.cookie;
      account = await json(res);
      break;
    }
  }
  assert.ok(activeCookie, 'one device keeps its session on Free');
  assert.equal(account.plan.id, 'free');
  assert.equal(account.plan.seats, 1);
  assert.equal(account.license, null);
  assert.equal(account.reissueNotice, null);
  assert.equal(account.seatsUsed, 1);
  assert.equal(account.devices.filter((d) => !d.revokedAt).length, 1);
  assert.equal(account.devices.filter((d) => d.revokedReason === 'seat').length, 3);
  assert.equal(account.seatNotice.count, 3);

  // The replacement key was not revoked by End hold and still activates at 2 seats.
  const activated = await json(await browserFetch(base, activeCookie, '/api/account/license', {
    method: 'POST',
    body: { key: replacementKey },
  }));
  assert.equal(activated.plan.id, 'pro');
  assert.equal(activated.plan.seats, 2);
  assert.equal(activated.license.seats, 2);
  assert.equal(activated.reissueNotice, null);
});
