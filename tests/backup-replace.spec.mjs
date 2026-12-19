import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EMAIL = 'backup-replace@example.com';
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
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

async function startServer(env = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-backup-replace-spec-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
      AUTH_DEV: '1',
      AUTH_LINK_COOLDOWN_MS: '0',
      AUTH_LINK_HOUR_MAX: '100',
      AUTH_CALLER_MAX: '100',
      ADMIN_PATH: '',
      ADMIN_PASSWORD: '',
      POLAR_ACCESS_TOKEN: '',
      POLAR_PRODUCT_ID: '',
      POLAR_WEBHOOK_SECRET: '',
      RESEND_API_KEY: '',
      MAIL_FROM: '',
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

async function signInPage(page, base, email) {
  const linkRes = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const { devLink } = await linkRes.json();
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

const cookieHeader = (res, name) => res.headers.getSetCookie()
  .map((part) => part.split(';')[0])
  .find((part) => part.startsWith(`${name}=`));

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

test('Replace current data restores a deleted task and removes later rows', async ({ browser }) => {
  let server;
  const context = await browser.newContext({ acceptDownloads: true });
  await context.addInitScript(() => {
    try { localStorage.removeItem('fts-last-seen'); } catch { /* storage blocked */ }
  });
  try {
    server = await startServer();
    const page = await context.newPage();
    await signInPage(page, server.base, EMAIL);

    const setup = await page.evaluate(async () => {
      const post = async (url, body, method = 'POST') => {
        const res = await fetch(url, {
          method,
          headers: { 'content-type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return res.json();
      };
      const initial = await (await fetch('/api/state')).json();
      for (const field of initial.fields) await post(`/api/fields/${field.id}`, undefined, 'DELETE');
      const fieldState = await post('/api/fields', { name: 'Work' });
      const field = fieldState.fields.find((f) => f.name === 'Work');
      const taskState = await post('/api/tasks', { fieldId: field.id, title: 'Restore me' });
      const task = taskState.tasks.find((t) => t.title === 'Restore me');
      return { fieldId: field.id, taskId: task.id };
    });
    await page.reload();

    // Export the backup through the UI.
    await openSettings(page, 'backup');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export to a file' }).click(),
    ]);
    const backupText = await readFile(await download.path(), 'utf8');
    expect(JSON.parse(backupText).tasks.some((t) => t.title === 'Restore me')).toBe(true);

    // Delete the task and add newer rows that the backup does not hold.
    await page.evaluate(async ({ fieldId, taskId }) => {
      await fetch(`/api/tasks/${taskId}`, { method: 'DELETE' });
      const fieldRes = await fetch('/api/fields', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Later field' }),
      });
      const fieldState = await fieldRes.json();
      const laterField = fieldState.fields.find((f) => f.name === 'Later field');
      await fetch('/api/tasks', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fieldId: laterField.id, title: 'Later task' }),
      });
      return fieldId;
    }, setup);
    await page.reload();
    await openSettings(page, 'backup');

    // A change still waiting in this device's outbox must not come back after the replace.
    await page.evaluate(async ({ fieldId }) => {
      const me = await (await fetch('/api/auth/me')).json();
      const stamp = new Date().toISOString();
      const rows = [{
        entity: 'task', id: 'tsk-local-ghost', baseRev: 0, rev: 0, deleted: false,
        fieldId, title: 'Ghost task', description: null,
        urgency: null, value: null, interest: null, influence: null,
        goalHorizon: 'short_term', duration: null, durationSource: 'manual',
        completedAt: null, seriesId: null, repeatFrequency: 'none', repeatInterval: 1,
        dueAt: null, reminderMode: 'off', reminderAt: null, remindedAt: null,
        skippedAt: null, resumeDueAt: null, createdAt: stamp, updatedAt: stamp,
        steps: [], dependsOn: [], notes: [],
      }];
      localStorage.setItem(`fields.sync.outbox.${me.user.id}`, JSON.stringify(rows));
    }, setup);

    // Pick the backup file with the Replace button, then check the warning.
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Replace current data…' }).click(),
    ]);
    await chooser.setFiles({
      name: 'mr-taskfield-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(backupText),
    });
    const dialog = page.getByRole('dialog', { name: 'Replace current data with this backup?' });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('This removes every field, task, step, note and link you have now, and puts the backup in their place.');
    await expect(dialog).toContainText('Deleted tasks in the backup come back.');
    await expect(dialog).toContainText('This cannot be undone');
    const confirmButton = dialog.getByRole('button', { name: 'Replace current data', exact: true });
    await expect(confirmButton).toHaveClass(/btn-danger/);
    await confirmButton.click();

    await expect(page.locator('#toast')).toContainText(/Replaced your data with \d+ field/);
    await expect.poll(async () => page.evaluate(async () => {
      const state = await (await fetch('/api/state')).json();
      return {
        fields: state.fields.map((f) => f.name),
        tasks: state.tasks.map((t) => t.title).sort(),
      };
    })).toEqual({ fields: ['Work'], tasks: ['Restore me'] });
    const outbox = await page.evaluate(async () => {
      const me = await (await fetch('/api/auth/me')).json();
      return localStorage.getItem(`fields.sync.outbox.${me.user.id}`);
    });
    expect(outbox).toBe('[]');

    // After a reload and sync pass, the queued task must still be gone.
    await page.reload();
    await expect(page.locator('.settings-tabs')).toBeVisible();
    await expect.poll(async () => page.evaluate(async () => {
      const state = await (await fetch('/api/state')).json();
      return state.tasks.map((t) => t.title).sort();
    })).toEqual(['Restore me']);

    // The restored task is visible in the field, and the later task is gone from the page.
    await page.evaluate((id) => { location.hash = `#/field/${id}`; }, setup.fieldId);
    await expect(page.getByText('Restore me', { exact: true }).first()).toBeVisible();
    await expect(page.getByText('Later task', { exact: true })).toHaveCount(0);
  } finally {
    await context.close();
    await server?.stop();
  }
});

test('Replace drops queued rows from another device and says why', async ({ browser }) => {
  let server;
  const contextA = await browser.newContext({ userAgent: CHROME_UA });
  const contextB = await browser.newContext({ userAgent: FIREFOX_UA });
  for (const ctx of [contextA, contextB]) {
    await ctx.addInitScript(() => {
      try { localStorage.removeItem('fts-last-seen'); } catch { /* storage blocked */ }
    });
  }
  try {
    server = await startServer({ ADMIN_PATH, ADMIN_PASSWORD });
    const admin = await adminLogin(server.adminBase);
    const createdOrder = await json(await admin('/api/orders', {
      method: 'POST',
      body: { customerEmail: EMAIL, customerName: 'Replace Tester', seats: 2, amount: 20, currency: 'USD' },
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

    const setup = await pageA.evaluate(async () => {
      const post = async (url, body) => (await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })).json();
      const initial = await (await fetch('/api/state')).json();
      for (const field of initial.fields) await fetch(`/api/fields/${field.id}`, { method: 'DELETE' });
      const fieldState = await post('/api/fields', { name: 'Work' });
      const field = fieldState.fields.find((f) => f.name === 'Work');
      const taskState = await post('/api/tasks', { fieldId: field.id, title: 'Original task' });
      const task = taskState.tasks.find((t) => t.title === 'Original task');
      return { fieldId: field.id, taskId: task.id };
    });
    const backup = await pageA.evaluate(async () => (await fetch('/api/export')).json());

    // Device B signs in and syncs, so it has seen replace counter 0.
    await signInPage(pageB, server.base, EMAIL);
    await clickSyncNow(pageB);
    const epochOf = (page) => page.evaluate(async () => {
      const me = await (await fetch('/api/auth/me')).json();
      return localStorage.getItem(`fields.sync.epoch.${me.user.id}`);
    });
    expect(await epochOf(pageB)).toBe('0');

    // Device B goes offline and queues an edit and a new task.
    await contextB.setOffline(true);
    await pageB.evaluate((id) => { location.hash = `#/field/${id}`; }, setup.fieldId);
    await expect(pageB.getByText('Original task', { exact: true }).first()).toBeVisible();
    await pageB.evaluate((id) => { location.hash = `#/task/${id}`; }, setup.taskId);
    const titleInput = pageB.locator('#title-input');
    await expect(titleInput).toHaveValue('Original task');
    await titleInput.fill('Offline edit from Firefox');
    await pageB.getByRole('button', { name: 'Save task' }).click();
    await expect(pageB.locator('#toast')).toContainText('Saved on this device');
    await pageB.evaluate((id) => { location.hash = `#/field/${id}`; }, setup.fieldId);
    await pageB.locator('input[name="title"]').fill('Ghost offline task');
    await pageB.locator('input[name="title"]').press('Enter');
    await expect(pageB.getByText('Ghost offline task', { exact: true }).first()).toBeVisible();
    await expect(pageB.locator('#toast')).toContainText('Saved on this device');

    // Device A replaces its data with the earlier backup through the UI.
    await openSettings(pageA, 'backup');
    const [chooser] = await Promise.all([
      pageA.waitForEvent('filechooser'),
      pageA.getByRole('button', { name: 'Replace current data…' }).click(),
    ]);
    await chooser.setFiles({
      name: 'mr-taskfield-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(backup)),
    });
    const dialog = pageA.getByRole('dialog', { name: 'Replace current data with this backup?' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Replace current data', exact: true }).click();
    await expect(pageA.locator('#toast')).toContainText(/Replaced your data with \d+ field/);
    expect(await epochOf(pageA)).toBe('1');

    // Device B comes back. Its queued rows must not return; the card explains why.
    await contextB.setOffline(false);
    await clickSyncNow(pageB);
    const cardB = syncCard(pageB);
    await expect(cardB).toContainText('Another device replaced your data.');
    await expect(cardB).toContainText('dropped because your data was replaced on another device');
    await expect(cardB).toContainText('Offline edit from Firefox');
    await expect(cardB).toContainText('Ghost offline task');
    await expect(cardB).not.toContainText('waiting to send');
    expect(await epochOf(pageB)).toBe('1');

    const serverState = await pageB.evaluate(async () => (await fetch('/api/state')).json());
    expect(serverState.fields.map((f) => f.name)).toEqual(['Work']);
    expect(serverState.tasks.map((t) => t.title)).toEqual(['Original task']);
    const outbox = await pageB.evaluate(async () => {
      const me = await (await fetch('/api/auth/me')).json();
      return localStorage.getItem(`fields.sync.outbox.${me.user.id}`);
    });
    expect(outbox).toBe('[]');

    await pageB.evaluate((id) => { location.hash = `#/field/${id}`; }, setup.fieldId);
    await expect(pageB.getByText('Original task', { exact: true }).first()).toBeVisible();
    await expect(pageB.getByText('Ghost offline task', { exact: true })).toHaveCount(0);
  } finally {
    await Promise.all([contextA.close(), contextB.close()]);
    await server?.stop();
  }
});

test('Bad backup files keep current data, show the error and leave /health up', async ({ browser }) => {
  let server;
  const context = await browser.newContext();
  await context.addInitScript(() => {
    try { localStorage.removeItem('fts-last-seen'); } catch { /* storage blocked */ }
  });
  try {
    server = await startServer();
    const page = await context.newPage();
    await signInPage(page, server.base, EMAIL);

    const setup = await page.evaluate(async () => {
      const send = async (url, body) => (await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })).json();
      const initial = await (await fetch('/api/state')).json();
      for (const field of initial.fields) await fetch(`/api/fields/${field.id}`, { method: 'DELETE' });
      const fieldState = await send('/api/fields', { name: 'Keep work' });
      const field = fieldState.fields.find((f) => f.name === 'Keep work');
      await send('/api/tasks', { fieldId: field.id, title: 'Keep task' });
      return { fieldId: field.id };
    });
    await page.reload();
    await openSettings(page, 'backup');

    // A file that is not JSON shows a toast and opens no dialog.
    await page.locator('[data-import-file]').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('not json'),
    });
    await expect(page.locator('#toast')).toContainText('That file is not JSON');
    await expect(page.getByRole('dialog')).toHaveCount(0);

    // A backup whose rows cannot be used is refused by the server. The toast shows
    // the server's reason and the current rows stay.
    await openSettings(page, 'backup');
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Replace current data…' }).click(),
    ]);
    await chooser.setFiles({
      name: 'broken-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ tasks: [{ id: 'tsk-orphan', fieldId: 'fld-missing', title: 'No field' }] })),
    });
    const dialog = page.getByRole('dialog', { name: 'Replace current data with this backup?' });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Replace current data', exact: true }).click();
    await expect(page.locator('#toast')).toContainText('That file has no valid fields or tasks to import');
    await expect(dialog).toHaveCount(0);

    await expect.poll(async () => page.evaluate(async () => {
      const state = await (await fetch('/api/state')).json();
      return { fields: state.fields.map((f) => f.name), tasks: state.tasks.map((t) => t.title) };
    })).toEqual({ fields: ['Keep work'], tasks: ['Keep task'] });
    await expect(page.locator('#toast')).not.toContainText('Replaced your data');

    // The page still shows the kept data.
    await page.evaluate((id) => { location.hash = `#/field/${id}`; }, setup.fieldId);
    await expect(page.getByText('Keep task', { exact: true }).first()).toBeVisible();

    // /health still answers up from the browser.
    const health = await page.evaluate(async () => {
      const res = await fetch('/health');
      return { status: res.status, body: await res.json() };
    });
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({ ok: true, status: 'up', database: 'ok' });
  } finally {
    await context.close();
    await server?.stop();
  }
});
