import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
const EMAIL = 'smoke@example.com';
const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0';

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

async function startServer() {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-browser-server-'));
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
  return {
    base: `http://127.0.0.1:${port}`,
    adminBase: `http://127.0.0.1:${port}${ADMIN_PATH}`,
    async stop() {
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        const force = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 3000);
        force.unref();
        child.once('exit', () => {
          clearTimeout(force);
          resolve();
        });
        child.kill('SIGTERM');
      });
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  expect(res.status, JSON.stringify(data)).toBe(expectedStatus);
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
  return async (urlPath, { method = 'GET', body } = {}) => fetch(`${adminBase}${urlPath}`, {
    method,
    headers: {
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function devLinkFor(base, email, userAgent = null) {
  const res = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(userAgent ? { 'user-agent': userAgent } : {}),
    },
    body: JSON.stringify({ email }),
  });
  return (await json(res)).devLink;
}

async function signInHttp(base, email, userAgent) {
  const devLink = await devLinkFor(base, email, userAgent);
  const verify = await fetch(devLink, { redirect: 'manual', headers: { 'user-agent': userAgent } });
  expect(verify.status).toBe(302);
  return [cookieHeader(verify, 'sid'), cookieHeader(verify, 'did')].filter(Boolean).join('; ');
}

let server;

test.beforeAll(async () => {
  server = await startServer();
});

test.afterAll(async () => {
  await server?.stop();
});

test('sign-in, sync notices, error state and the admin Action log', async ({ page }) => {
  const admin = await adminLogin(server.adminBase);

  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Smoke Customer', seats: 3, amount: 18, currency: 'USD' },
  }), 201);
  const orderId = created.order.id;
  await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
  await json(await admin(`/api/orders/${orderId}`, { method: 'PATCH', body: { notes: 'Smoke note' } }));
  await json(await admin(`/api/orders/${orderId}`, { method: 'PATCH', body: { seats: 2 } }));
  const issued = await json(await admin('/api/licences', {
    method: 'POST',
    body: { customerEmail: 'revoked@example.com', seats: 1 },
  }), 201);
  await json(await admin(`/api/licences/${issued.licence.id}/revoke`, { method: 'POST', body: {} }));

  const seeded = await json(await admin('/api/overview'));
  const licenceKey = seeded.orders.find((o) => o.id === orderId).licence.key;
  const actionLicenceIds = seeded.actions.map((a) => a.licenceId).filter(Boolean);
  expect(actionLicenceIds).toHaveLength(3);

  // Admin sign-in through the form.
  await page.goto(`${server.adminBase}/`);
  await page.locator('form[data-form="login"] input[name="password"]').fill(ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();

  // Open the Action log tab and check the Licence column and action rows.
  await page.locator('[data-tab="actions"]').click();
  await expect(page.locator('.table-wrap table thead th')).toHaveText(['Time', 'Action', 'Order', 'Licence', 'Customer', 'Reason']);
  const actionBody = page.locator('.table-wrap table tbody');
  await expect(actionBody).toContainText('Paid order edit');
  await expect(actionBody).toContainText('Reissue');
  await expect(actionBody).toContainText('Revoke key');
  for (const licenceId of actionLicenceIds) {
    await expect(actionBody).toContainText(licenceId);
  }

  // Customer sign-in through a one-time link.
  const devLink = await devLinkFor(server.base, EMAIL);
  await page.goto(devLink);
  await expect.poll(async () => page.evaluate(async (email) => {
    const res = await fetch('/api/auth/me');
    if (!res.ok) return false;
    const me = await res.json();
    return Boolean(me.signedIn && me.user?.email === email);
  }, EMAIL)).toBe(true);

  // Activate the licence, create a task, and make a newer version from a second device.
  const setup = await page.evaluate(async (key) => {
    const me = await (await fetch('/api/auth/me')).json();
    const activation = await fetch('/api/account/license', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    if (!activation.ok) return { error: 'licence activation status ' + activation.status };
    const state = await (await fetch('/api/state')).json();
    const created = await fetch('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fieldId: state.fields[0].id, title: 'Smoke task' }),
    });
    const data = await created.json();
    if (!created.ok) return { error: 'task creation status ' + created.status + ': ' + JSON.stringify(data) };
    const task = data.tasks.find((row) => row.title === 'Smoke task');
    return { me, task };
  }, licenceKey);
  expect(setup.error).toBeUndefined();
  expect(setup.me?.user?.id).toBeTruthy();
  expect(setup.task?.id).toBeTruthy();

  const firefoxCookie = await signInHttp(server.base, EMAIL, FIREFOX_UA);
  const pushed = await fetch(`${server.base}/api/sync/push`, {
    method: 'POST',
    headers: { cookie: firefoxCookie, 'content-type': 'application/json', 'user-agent': FIREFOX_UA },
    body: JSON.stringify({
      rows: [{ entity: 'task', id: setup.task.id, baseRev: setup.task.rev, title: 'Server version from Firefox' }],
      cursor: 0,
    }),
  });
  const pushData = await json(pushed);
  expect(pushData.applied).toHaveLength(1);

  // Open the Sync card, queue a stale edit and a bad new task, then sync from the button.
  await page.goto(`${server.base}/#/settings?tab=sync`);
  const syncCard = page.locator('section.score-card').filter({ has: page.getByRole('button', { name: 'Sync now' }) });
  const syncButton = syncCard.getByRole('button', { name: 'Sync now' });
  await expect(syncButton).toBeVisible();
  await expect(syncCard).not.toContainText('Local mode');
  await expect(syncCard).not.toContainText('Checking for updates');
  await expect(syncCard).toContainText(/Up to date|Last synced|Not synced yet|has not synced/i);

  await page.evaluate(({ userId, task }) => {
    const rows = [
      { entity: 'task', id: task.id, title: 'Browser stale edit', baseRev: task.rev },
      { entity: 'task', id: 'tsk-smoke-missing', title: 'Missing task', baseRev: 0 },
    ];
    localStorage.setItem('fields.sync.outbox.' + userId, JSON.stringify(rows));
  }, { userId: setup.me.user.id, task: setup.task });
  await syncButton.click();

  await expect(syncCard).toContainText('Another device changed the same item.');
  await expect(syncCard).toContainText('Some changes were not saved.');
  await expect(syncCard).toContainText('the version from Firefox on Windows won');
  await expect(syncCard).toContainText('Browser stale edit');
  await expect(syncCard).toContainText('Missing task');

  // Block the network and sync again to show the error state.
  await page.evaluate(() => {
    window.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
  });
  await syncButton.click();
  await expect(syncCard).toContainText('This device has not synced since ');
  await expect(syncCard).toContainText('This device could not reach the server.');
  const errorText = await syncCard.innerText();
  expect(errorText.match(/could not reach the server/g) || []).toHaveLength(1);

  for (const width of [420, 360, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(syncButton).toHaveText('Sync now');
    const box = await syncButton.boundingBox();
    expect(box, `Sync now button has a box at ${width}px`).not.toBeNull();
    expect(box.height, `Sync now button stays on one line at ${width}px`).toBeLessThanOrEqual(30);
    const style = await syncButton.evaluate((el) => ({
      whiteSpace: getComputedStyle(el).whiteSpace,
      fits: el.scrollWidth <= el.clientWidth + 1,
    }));
    expect(style.whiteSpace).toBe('nowrap');
    expect(style.fits, `Sync now text fits inside the button at ${width}px`).toBe(true);
    await expect(syncCard).toContainText('This device could not reach the server.');
    const overflowX = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
    expect(overflowX, `the page has no horizontal overflow at ${width}px`).toBe(false);
  }
});

test('Settings shows legal links and the delete-account flow signs out', async ({ page }) => {
  const fresh = await startServer();
  const email = 'delete-ui@example.com';
  try {
    const devLink = await devLinkFor(fresh.base, email);
    await page.goto(devLink);
    await page.goto(`${fresh.base}/#/settings?tab=profile`);

    const legal = page.locator('.settings-legal');
    await expect(legal.locator('a')).toHaveText(['Privacy policy', 'Terms', 'Refund rule', 'Support']);
    await expect(legal.locator('a[href="/privacy"]')).toBeVisible();
    await expect(legal.locator('a[href="/support"]')).toBeVisible();

    await page.getByRole('button', { name: 'Delete account…' }).click();
    const dialog = page.getByRole('dialog', { name: 'Delete your account?' });
    await expect(dialog).toBeVisible();
    const confirm = dialog.getByRole('button', { name: 'Delete my account' });
    await expect(confirm).toBeDisabled();
    await dialog.locator('#delete-account-email').fill(email);
    await expect(confirm).toBeEnabled();
    await confirm.click();

    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Delete account…' })).toHaveCount(0);
    await expect(page.locator('#toast')).toHaveText('Account deleted. You are now in local mode.');
    await expect.poll(async () => page.evaluate(async () => {
      const res = await fetch('/api/auth/me');
      const me = await res.json();
      return me.signedIn === false && me.local === true;
    })).toBe(true);
  } finally {
    await fresh.stop();
  }
});
