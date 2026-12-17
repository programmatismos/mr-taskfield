import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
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
  const { base, adminBase } = await startServer(t);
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
  return { base, admin, orderId, devices };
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
