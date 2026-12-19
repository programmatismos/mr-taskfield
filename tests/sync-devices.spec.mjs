import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
const EMAIL = 'sync-devices@example.com';
const RESTORE_EMAIL = 'restore@example.com';
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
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
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-sync-devices-'));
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
    headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function devLinkFor(base, email) {
  const res = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  return (await json(res)).devLink;
}

async function signInPage(page, base, email) {
  const devLink = await devLinkFor(base, email);
  await page.goto(devLink);
  await expect.poll(async () => page.evaluate(async () => {
    const res = await fetch('/api/auth/me');
    return (await res.json()).signedIn === true;
  })).toBe(true);
}

async function openSettings(page, tab) {
  await page.evaluate((target) => { location.hash = `#/settings?tab=${target}`; }, tab);
  await expect(page.locator('.settings-tabs')).toBeVisible();
}

function syncCard(page) {
  return page.locator('section.score-card').filter({ has: page.getByRole('button', { name: 'Sync now' }) });
}

async function closeRecap(page) {
  const dialog = page.getByRole('dialog', { name: 'What changed since last time' });
  if (await dialog.count()) await dialog.getByRole('button', { name: 'OK' }).click();
}

// The click handler finishes the sync after the click returns, so wait for the
// saved "last synced" time to change before the test reads the updated state.
function lastSyncedStamp(page) {
  return page.evaluate(() => {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (!key || !key.startsWith('fields.sync.lastSynced.')) continue;
      try { return JSON.parse(localStorage.getItem(key))?.at ?? null; } catch { return null; }
    }
    return null;
  });
}

async function clickSyncNow(page) {
  await openSettings(page, 'sync');
  const card = syncCard(page);
  const button = card.getByRole('button', { name: 'Sync now' });
  await expect(button).toBeVisible();
  const before = await lastSyncedStamp(page);
  await button.click();
  await expect.poll(() => lastSyncedStamp(page), { timeout: 15_000 }).not.toBe(before);
  await expect.poll(async () => {
    const text = await card.innerText();
    return !/Checking for updates|Sending \d+ change/.test(text);
  }).toBe(true);
  await closeRecap(page);
}

async function editTaskTitle(page, taskId, title) {
  await closeRecap(page);
  await page.evaluate((id) => { location.hash = `#/task/${id}`; }, taskId);
  const input = page.locator('#title-input');
  await expect(input).toBeVisible();
  await input.fill(title);
  await page.getByRole('button', { name: 'Save task' }).click();
  await expect(page).toHaveURL(/#\/field\//);
}

async function expectTaskTitleOnField(page, title) {
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible();
}

test('two-device sync: offline edits, conflict, backup restore and lost-device revoke', async ({ browser }) => {
  let server;
  let restoreServer;
  const contextA = await browser.newContext({ userAgent: CHROME_UA, acceptDownloads: true });
  const contextB = await browser.newContext({ userAgent: FIREFOX_UA });
  const contextC = await browser.newContext({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15' });
  // Keep the "What changed since last time" recap from covering the page in tests.
  for (const ctx of [contextA, contextB, contextC]) {
    await ctx.addInitScript(() => {
      try { localStorage.removeItem('fts-last-seen'); } catch { /* storage blocked */ }
    });
  }
  try {
    server = await startServer();
    const admin = await adminLogin(server.adminBase);
    const createdOrder = await json(await admin('/api/orders', {
      method: 'POST',
      body: { customerEmail: EMAIL, customerName: 'Sync Tester', seats: 2, amount: 20, currency: 'USD' },
    }), 201);
    const orderId = createdOrder.order.id;
    await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
    const licenceKey = (await json(await admin('/api/overview'))).orders.find((o) => o.id === orderId).licence.key;

    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    // Device A signs in, activates the 2-seat licence, then creates one shared task.
    await signInPage(pageA, server.base, EMAIL);
    const activated = await pageA.evaluate(async (key) => {
      const res = await fetch('/api/account/license', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key }),
      });
      return res.status;
    }, licenceKey);
    expect(activated).toBe(200);

    const created = await pageA.evaluate(async () => {
      const fieldRes = await fetch('/api/fields', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Shared field' }),
      });
      const fieldState = await fieldRes.json();
      const field = fieldState.fields.find((f) => f.name === 'Shared field');
      const taskRes = await fetch('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fieldId: field.id, title: 'Shared task' }),
      });
      const taskState = await taskRes.json();
      const task = taskState.tasks.find((t) => t.title === 'Shared task');
      return { fieldId: field.id, taskId: task.id };
    });
    await pageA.reload();
    await openSettings(pageA, 'sync');

    // Device B signs in and gets the shared task from the server.
    await signInPage(pageB, server.base, EMAIL);
    await pageB.evaluate((id) => { location.hash = `#/task/${id}`; }, created.taskId);
    await expect(pageB.locator('#title-input')).toHaveValue('Shared task');

    // 1. An online edit from A reaches B.
    await editTaskTitle(pageA, created.taskId, 'First edit from Chrome');
    await expectTaskTitleOnField(pageA, 'First edit from Chrome');
    await clickSyncNow(pageB);
    await pageB.evaluate((id) => { location.hash = `#/task/${id}`; }, created.taskId);
    await expect(pageB.locator('#title-input')).toHaveValue('First edit from Chrome');

    // 2. Work offline on B, save locally, then sync after reconnecting.
    await contextB.setOffline(true);
    await editTaskTitle(pageB, created.taskId, 'Offline draft from Firefox');
    await expect(pageB.locator('#toast')).toContainText('Saved on this device');
    await expectTaskTitleOnField(pageB, 'Offline draft from Firefox');
    await openSettings(pageB, 'sync');
    await expect(syncCard(pageB)).toContainText('1 change waiting to send from this device.');
    await expect(syncCard(pageB)).toContainText('task “Offline draft from Firefox”');

    await contextB.setOffline(false);
    await clickSyncNow(pageB);
    await expect(syncCard(pageB)).not.toContainText('waiting to send');
    await expect(syncCard(pageB)).not.toContainText('Another device changed');
    await clickSyncNow(pageA);
    await pageA.evaluate((id) => { location.hash = `#/task/${id}`; }, created.taskId);
    await expect(pageA.locator('#title-input')).toHaveValue('Offline draft from Firefox');

    // 3. Both devices edit the same task: B offline, A online. B's stale edit must
    // lose to A's newer server version, and B must be told who won.
    await contextB.setOffline(true);
    await editTaskTitle(pageB, created.taskId, 'Offline conflict draft');
    await expect(pageB.locator('#toast')).toContainText('Saved on this device');

    await editTaskTitle(pageA, created.taskId, 'Final winner from Chrome');
    await expectTaskTitleOnField(pageA, 'Final winner from Chrome');

    await contextB.setOffline(false);
    await clickSyncNow(pageB);
    const cardB = syncCard(pageB);
    await expect(cardB).toContainText('Another device changed the same item.');
    await expect(cardB).toContainText('version from Chrome on Windows won');
    await expect(cardB).not.toContainText('waiting to send');
    await cardB.getByRole('button', { name: 'Dismiss' }).click();
    await expect(cardB).not.toContainText('Another device changed the same item.');
    await pageB.evaluate((id) => { location.hash = `#/task/${id}`; }, created.taskId);
    await expect(pageB.locator('#title-input')).toHaveValue('Final winner from Chrome');

    // 4. Export a backup from A and restore it through the UI on a fresh server.
    await openSettings(pageA, 'backup');
    const [download] = await Promise.all([
      pageA.waitForEvent('download'),
      pageA.getByRole('button', { name: 'Export to a file' }).click(),
    ]);
    const backupText = await readFile(await download.path(), 'utf8');
    expect(JSON.parse(backupText).tasks.some((t) => t.title === 'Final winner from Chrome')).toBe(true);

    restoreServer = await startServer();
    const pageC = await contextC.newPage();
    await signInPage(pageC, restoreServer.base, RESTORE_EMAIL);
    await openSettings(pageC, 'backup');
    await pageC.locator('[data-import-file]').setInputFiles({
      name: 'mr-taskfield-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(backupText),
    });
    const importDialog = pageC.getByRole('dialog', { name: 'Import this backup?' });
    await expect(importDialog).toBeVisible();
    await importDialog.getByRole('button', { name: 'Import', exact: true }).click();
    await expect(pageC.locator('#toast')).toContainText(/Imported \d+ field/);
    const restored = await pageC.evaluate(async () => {
      const res = await fetch('/api/state');
      return res.json();
    });
    expect(restored.fields.some((f) => f.name === 'Shared field')).toBe(true);
    expect(restored.tasks.some((t) => t.title === 'Final winner from Chrome')).toBe(true);

    // 5. Sign out lost device B from A's Settings; B loses its session and account data.
    await pageA.reload();
    await openSettings(pageA, 'sync');
    const lostRow = pageA.locator('.device-row').filter({ hasText: 'Firefox on Windows' });
    await expect(lostRow).toBeVisible();
    await lostRow.getByRole('button', { name: 'Revoke' }).click();
    await expect(pageA.locator('#toast')).toContainText('Device revoked');
    await expect(lostRow).toContainText('Signed out');

    await pageB.reload();
    await expect.poll(async () => pageB.evaluate(async () => {
      const me = await (await fetch('/api/auth/me')).json();
      const account = await fetch('/api/account');
      const state = await (await fetch('/api/state')).json();
      return {
        signedIn: me.signedIn,
        local: me.local,
        accountStatus: account.status,
        hasSharedTask: state.tasks.some((t) => t.title === 'Final winner from Chrome'),
      };
    })).toEqual({ signedIn: false, local: true, accountStatus: 401, hasSharedTask: false });
    await openSettings(pageB, 'profile');
    await expect(pageB.getByText('Until you sign in the app runs in local mode')).toBeVisible();
  } finally {
    await Promise.all([contextA.close(), contextB.close(), contextC.close()]);
    await server?.stop();
    await restoreServer?.stop();
  }
});
