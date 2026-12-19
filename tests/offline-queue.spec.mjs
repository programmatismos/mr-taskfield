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
const EMAIL = 'offline-queue@example.com';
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
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-offline-queue-'));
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

async function signInPage(page, base, email) {
  const res = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const { devLink } = await json(res);
  await page.goto(devLink);
  await expect.poll(async () => page.evaluate(async () => {
    const me = await (await fetch('/api/auth/me')).json();
    return me.signedIn === true;
  })).toBe(true);
}

async function openSettings(page, tab) {
  await page.evaluate((target) => { location.hash = `#/settings?tab=${target}`; }, tab);
  await expect(page.locator('.settings-tabs')).toBeVisible();
}

function syncCard(page) {
  return page.locator('section.score-card').filter({ has: page.getByRole('button', { name: 'Sync now' }) });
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
  const before = await lastSyncedStamp(page);
  await card.getByRole('button', { name: 'Sync now' }).click();
  await expect.poll(() => lastSyncedStamp(page), { timeout: 15_000 }).not.toBe(before);
  await expect.poll(async () => {
    const text = await card.innerText();
    return !/Checking for updates|Sending \d+ change/.test(text);
  }).toBe(true);
}

test('offline queue: new task, new field, note, field edit and deletes reach the other device', async ({ browser }) => {
  const contextA = await browser.newContext({ userAgent: CHROME_UA });
  const contextB = await browser.newContext({ userAgent: FIREFOX_UA });
  for (const ctx of [contextA, contextB]) {
    await ctx.addInitScript(() => {
      try { localStorage.removeItem('fts-last-seen'); } catch { /* storage blocked */ }
    });
  }
  let server;
  try {
    server = await startServer();
    const admin = await adminLogin(server.adminBase);
    const createdOrder = await json(await admin('/api/orders', {
      method: 'POST',
      body: { customerEmail: EMAIL, customerName: 'Queue Tester', seats: 2, amount: 20, currency: 'USD' },
    }), 201);
    const orderId = createdOrder.order.id;
    await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
    const licenceKey = (await json(await admin('/api/overview'))).orders.find((o) => o.id === orderId).licence.key;

    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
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

    const seed = await pageA.evaluate(async () => {
      const post = async (url, body) => (await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })).json();
      const makeField = async (name) => {
        const state = await post('/api/fields', { name });
        return state.fields.find((f) => f.name === name).id;
      };
      const shared = await makeField('Shared field');
      const doomedField = await makeField('Field to delete');
      await post('/api/tasks', { fieldId: shared, title: 'Shared task' });
      await post('/api/tasks', { fieldId: shared, title: 'Delete me' });
      await post('/api/tasks', { fieldId: shared, title: 'Undo target' });
      await post('/api/tasks', { fieldId: doomedField, title: 'Gone with field' });
      const state = (await (await fetch('/api/state')).json());
      return {
        sharedFieldId: shared,
        doomedFieldId: doomedField,
        sharedTaskId: state.tasks.find((t) => t.title === 'Shared task').id,
      };
    });

    await pageA.reload();
    await signInPage(pageB, server.base, EMAIL);
    await clickSyncNow(pageB);
    await pageB.evaluate((id) => { location.hash = `#/field/${id}`; }, seed.sharedFieldId);
    await expect(pageB.getByText('Shared task', { exact: true }).first()).toBeVisible();

    // Go offline on A and make one change of each kind.
    await contextA.setOffline(true);

    // Edit an existing field.
    await pageA.evaluate((id) => { location.hash = `#/field/${id}`; }, seed.sharedFieldId);
    await pageA.getByRole('button', { name: 'Edit field' }).click();
    await pageA.locator('[data-field-name]').fill('Renamed offline field');
    await pageA.locator('[data-field-desc]').fill('Field edit offline');
    await pageA.locator('[data-field-save]').click();
    await expect(pageA.locator('#page-title')).toContainText('Renamed offline field');

    // Create a new field and a task in it.
    await pageA.evaluate(() => { location.hash = '#/fields'; });
    await pageA.getByRole('button', { name: 'New field' }).first().click();
    await pageA.locator('[data-field-name]').fill('Offline field');
    await pageA.locator('[data-field-save]').click();
    await expect(pageA.locator('#page-title')).toContainText('Offline field');
    await pageA.locator('input[name="title"]').fill('Task in new field');
    await pageA.locator('input[name="title"]').press('Enter');
    await expect(pageA.getByText('Task in new field', { exact: true }).first()).toBeVisible();
    await expect(pageA.locator('#toast')).toContainText('Saved on this device');

    // Create a new task in the shared field.
    await pageA.evaluate((id) => { location.hash = `#/field/${id}`; }, seed.sharedFieldId);
    await pageA.locator('input[name="title"]').fill('New offline task');
    await pageA.locator('input[name="title"]').press('Enter');
    await expect(pageA.getByText('New offline task', { exact: true }).first()).toBeVisible();

    // Add two notes to the shared task, then delete one of them.
    await pageA.evaluate((id) => { location.hash = `#/task/${id}`; }, seed.sharedTaskId);
    const noteBox = pageA.locator('#note-input');
    await noteBox.fill('Offline note stays');
    await pageA.getByRole('button', { name: 'Add note' }).click();
    await expect(pageA.locator('.note').filter({ hasText: 'Offline note stays' })).toBeVisible();
    await noteBox.fill('Note to remove');
    await pageA.getByRole('button', { name: 'Add note' }).click();
    await expect(pageA.locator('.note').filter({ hasText: 'Note to remove' })).toBeVisible();
    await pageA.locator('.note').filter({ hasText: 'Note to remove' }).getByRole('button', { name: 'Delete' }).click();
    await expect(pageA.locator('.note').filter({ hasText: 'Note to remove' })).toHaveCount(0);

    // Delete an existing task.
    await pageA.evaluate((id) => { location.hash = `#/field/${id}`; }, seed.sharedFieldId);
    const doomedRow = pageA.locator('.row').filter({ hasText: 'Delete me' });
    await doomedRow.locator('.row-menu').click();
    await pageA.getByRole('button', { name: 'Delete task' }).click();
    await pageA.getByRole('dialog').getByRole('button', { name: 'Delete task' }).click();
    await expect(pageA.getByText('Delete me', { exact: true })).toHaveCount(0);

    // Delete an existing task, then Undo before it syncs.
    const undoRow = pageA.locator('.row').filter({ hasText: 'Undo target' });
    await undoRow.locator('.row-menu').click();
    await pageA.getByRole('button', { name: 'Delete task' }).click();
    await pageA.getByRole('dialog').getByRole('button', { name: 'Delete task' }).click();
    await pageA.locator('#toast').getByRole('button', { name: 'Undo' }).click();
    await expect(pageA.getByText('Undo target', { exact: true }).first()).toBeVisible();

    // Delete a field and its task.
    await pageA.evaluate((id) => { location.hash = `#/field/${id}`; }, seed.doomedFieldId);
    await pageA.getByRole('button', { name: 'Edit field' }).click();
    await pageA.locator('[data-field-delete]').click();
    await pageA.locator('[data-field-save]').click();
    await expect(pageA.getByText('Field to delete', { exact: true })).toHaveCount(0);

    // Everything waits on this device.
    await openSettings(pageA, 'sync');
    await expect(syncCard(pageA)).toContainText('waiting to send from this device');
    await expect(syncCard(pageA)).toContainText('Renamed offline field');
    await expect(syncCard(pageA)).toContainText('Offline field');

    // Reconnect and sync both devices.
    await contextA.setOffline(false);
    await clickSyncNow(pageA);
    await expect(syncCard(pageA)).not.toContainText('waiting to send');
    await expect(syncCard(pageA)).not.toContainText('Another device changed');
    await clickSyncNow(pageB);

    const stateB = await pageB.evaluate(async () => (await fetch('/api/state')).json());
    const renamed = stateB.fields.find((f) => f.name === 'Renamed offline field');
    expect(renamed?.description).toBe('Field edit offline');
    const offlineField = stateB.fields.find((f) => f.name === 'Offline field');
    expect(offlineField).toBeTruthy();
    expect(stateB.fields.some((f) => f.name === 'Field to delete')).toBe(false);

    const sharedTask = stateB.tasks.find((t) => t.title === 'Shared task');
    expect(sharedTask).toBeTruthy();
    expect(sharedTask.fieldId).toBe(renamed.id);
    expect(stateB.tasks.some((t) => t.title === 'New offline task' && t.fieldId === renamed.id)).toBe(true);
    expect(stateB.tasks.some((t) => t.title === 'Task in new field' && t.fieldId === offlineField.id)).toBe(true);
    expect(stateB.tasks.some((t) => t.title === 'Undo target' && t.fieldId === renamed.id)).toBe(true);
    expect(stateB.tasks.some((t) => t.title === 'Delete me')).toBe(false);
    expect(stateB.tasks.some((t) => t.title === 'Gone with field')).toBe(false);

    const notes = stateB.notes.filter((n) => n.taskId === sharedTask.id).map((n) => n.body);
    expect(notes).toContain('Offline note stays');
    expect(notes).not.toContain('Note to remove');
  } finally {
    await Promise.all([contextA.close(), contextB.close()]);
    await server?.stop();
  }
});
