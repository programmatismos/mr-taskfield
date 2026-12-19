import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE_PROVIDER = pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'fake-ai-provider.mjs')).href;
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
const EMAIL = 'ai-apply-sync@example.com';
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
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-ai-apply-sync-'));
  const replyFile = path.join(dataDir, 'fake-reply.json');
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
      SUPPORT_EMAIL: '',
      KEY_ENCRYPTION_SECRET: 'test-key-secret-for-ai-apply-sync',
      FAKE_AI_REPLY_FILE: replyFile,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${FAKE_PROVIDER}`.trim(),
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
    replyFile,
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
  await page.waitForTimeout(150);
  if (await dialog.count()) {
    const ok = dialog.getByRole('button', { name: 'OK' });
    if (await ok.count()) await ok.click();
  }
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

test('Ask AI Apply chosen on device A reaches device B after sync', async ({ browser }) => {
  const server = await startServer();
  const contextA = await browser.newContext({ userAgent: CHROME_UA });
  const contextB = await browser.newContext({ userAgent: FIREFOX_UA });
  for (const ctx of [contextA, contextB]) {
    await ctx.addInitScript(() => {
      try { localStorage.removeItem('fts-last-seen'); } catch { /* storage blocked */ }
    });
  }
  try {
    // One paid account with two seats so both devices can sign in.
    const admin = await adminLogin(server.adminBase);
    const createdOrder = await json(await admin('/api/orders', {
      method: 'POST',
      body: { customerEmail: EMAIL, customerName: 'AI Sync Tester', seats: 2, amount: 20, currency: 'USD' },
    }), 201);
    const orderId = createdOrder.order.id;
    await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
    const licenceKey = (await json(await admin('/api/overview'))).orders.find((o) => o.id === orderId).licence.key;

    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();

    // Device A signs in, activates the licence and creates the shared data and provider key.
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

    const ids = await pageA.evaluate(async () => {
      const post = async (urlPath, body) => {
        const res = await fetch(urlPath, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        return res.json();
      };
      const fieldState = await post('/api/fields', { name: 'Reviews', description: 'Old field description' });
      const field = fieldState.fields.find((f) => f.name === 'Reviews');
      const adminState = await post('/api/fields', { name: 'Admin', description: 'Old admin description' });
      const adminField = adminState.fields.find((f) => f.name === 'Admin');
      const created = await post('/api/tasks', {
        fieldId: field.id,
        title: 'Grade two live performances',
        urgency: 3,
        steps: [
          { title: 'Grade first performance', estimatedMinutes: 45 },
          { title: 'Grade second performance', estimatedMinutes: 45 },
        ],
      });
      const review = created.tasks.find((t) => t.title === 'Grade two live performances');
      const bookState = await post('/api/tasks', { fieldId: field.id, title: 'Book the room' });
      const book = bookState.tasks.find((t) => t.title === 'Book the room');
      const noted = await post(`/api/tasks/${review.id}/notes`, { body: 'Old note to remove' });
      const oldNote = noted.notes.find((n) => n.taskId === review.id && n.body === 'Old note to remove');
      await post('/api/keys', {
        provider: 'openai', label: 'Fake provider', key: 'sk-test-12345678', model: 'gpt-4o-mini',
      });
      return {
        fieldId: field.id, adminFieldId: adminField.id,
        reviewId: review.id, bookId: book.id, oldNoteId: oldNote.id,
      };
    });

    await pageA.goto(`${server.base}/#/all`);
    // A hash-only move does not reload, so load the app again after the setup calls.
    await pageA.reload();
    await expect(pageA.getByText('Grade two live performances', { exact: true })).toBeVisible();

    // Device B signs in and starts from the same shared data.
    await signInPage(pageB, server.base, EMAIL);
    await pageB.goto(`${server.base}/#/all`);
    await expect(pageB.getByText('Grade two live performances', { exact: true })).toBeVisible();
    await expect(pageB.locator(`[data-task-row="${ids.reviewId}"] .field-badge`)).toContainText('Reviews');

    // Fake provider reply with the real ids of this account.
    await writeFile(server.replyFile, JSON.stringify({
      answer: 'I updated the review task and added a task to collect feedback.',
      picks: [{ id: ids.reviewId, why: 'It is due soon' }],
      edits: [
        {
          id: ids.reviewId,
          why: 'Raise urgency and add the grading steps',
          title: 'Grade two live performances (final)',
          urgency: 9,
          steps: [
            { title: 'Grade first performance', estimatedMinutes: 45, done: true },
            { title: 'Grade second performance', estimatedMinutes: 50 },
          ],
        },
        { id: ids.bookId, why: 'Give it a due date', dueAt: '2027-01-15T10:00' },
      ],
      creates: [
        {
          fieldId: ids.fieldId,
          title: 'Collect feedback',
          description: 'Ask the team for notes.',
          urgency: 7,
          goalHorizon: 'short_term',
          steps: [
            { title: 'Send form', estimatedMinutes: 10 },
            { title: 'Read answers' },
          ],
        },
        { fieldId: ids.fieldId, title: 'Book follow-up meeting', goalHorizon: 'short_term' },
      ],
      notes: [
        { taskId: ids.reviewId, why: 'Capture peer feedback', body: 'Ask for peer feedback.' },
        { taskId: ids.bookId, why: 'Extra note', body: 'Second note not added.' },
      ],
      noteDeletes: [{ id: ids.oldNoteId, why: 'Outdated note' }],
      fieldEdits: [
        { id: ids.fieldId, why: 'Clearer field text', name: 'Performance reviews', description: 'Updated field description.' },
        { id: ids.adminFieldId, why: 'Rename admin field', name: 'Changed admin' },
      ],
    }));

    // Device A asks AI and applies the chosen task, note and field changes.
    await pageA.locator('[data-action="ai-ask"]').first().click();
    const dialog = pageA.getByRole('dialog', { name: 'Ask AI what to work on' });
    await expect(dialog).toBeVisible();
    await dialog.locator('#ai-ask-text').fill('Update the review task, change its notes, update the Reviews field and add a task to collect feedback');
    await dialog.locator('[data-ai-ask]').click();
    const result = dialog.locator('#ai-ask-result');
    await expect(result).toBeVisible();
    await expect(result).toContainText('I updated the review task and added a task to collect feedback.');
    await expect(result.locator(`[data-edit="${ids.reviewId}"]`)).toBeChecked();
    await expect(result.locator('[data-create="0"]')).toBeChecked();
    await expect(result.locator('[data-note-add="0"]')).toBeChecked();
    await expect(result.locator(`[data-note-delete-ai="${ids.oldNoteId}"]`)).toBeChecked();
    await expect(result.locator(`[data-field-edit="${ids.fieldId}"]`)).toBeChecked();

    // Drop the due-date edit, second note, admin field edit and meeting task.
    await result.locator(`[data-edit="${ids.bookId}"]`).uncheck();
    await result.locator('[data-create="1"]').uncheck();
    await result.locator('[data-note-add="1"]').uncheck();
    await result.locator(`[data-field-edit="${ids.adminFieldId}"]`).uncheck();

    const writes = [];
    pageA.on('request', (req) => {
      const url = new URL(req.url());
      if (req.method() !== 'GET' && url.pathname.startsWith('/api/') && !url.pathname.endsWith('/api/ai/draft')) {
        writes.push(`${req.method()} ${url.pathname}`);
      }
    });
    await dialog.locator('[data-ai-apply-edits]').click();
    await expect(result).toBeVisible();
    await expect(dialog.locator('[data-ai-apply-edits]')).toBeVisible();
    expect(writes).toEqual(['POST /api/ai/apply']);

    // Device A sees its own saved changes at once.
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(dialog).toHaveCount(0);
    await expect(pageA.getByText('Collect feedback', { exact: true })).toBeVisible();
    await expect(pageA.getByText('Grade two live performances (final)', { exact: true })).toBeVisible();

    // Device B syncs and gets every applied change from device A.
    await clickSyncNow(pageB);
    await pageB.evaluate(() => { location.hash = '#/all'; });
    await expect(pageB.getByText('Grade two live performances (final)', { exact: true })).toBeVisible();
    await expect(pageB.getByText('Collect feedback', { exact: true })).toBeVisible();
    await expect(pageB.getByText('Book follow-up meeting', { exact: true })).toHaveCount(0);
    await expect(pageB.locator(`[data-task-row="${ids.reviewId}"] .field-badge`)).toContainText('Performance reviews');
    await expect(pageB.locator(`[data-task-row="${ids.bookId}"] .field-badge`)).toContainText('Performance reviews');

    // Field change on device B: new name and description.
    await pageB.evaluate((id) => { location.hash = `#/field/${id}`; }, ids.fieldId);
    await expect(pageB.locator('#page-title')).toContainText('Performance reviews');
    await expect(pageB.locator('.page-head .sub')).toContainText('Updated field description.');

    // Task change and note add/remove on device B.
    await pageB.evaluate((id) => { location.hash = `#/task/${id}`; }, ids.reviewId);
    await expect(pageB.locator('#title-input')).toHaveValue('Grade two live performances (final)');
    const urgencyRow = pageB.locator('.score-row').filter({ hasText: 'Urgency' });
    await expect(urgencyRow.locator('[data-score="clear"]')).toContainText('9');
    await expect(pageB.locator('[data-step-title]')).toHaveCount(2);
    await expect(pageB.locator('[data-step-title="0"]')).toHaveValue('Grade first performance');
    await expect(pageB.locator('[data-step-done="0"]')).toBeChecked();
    await expect(pageB.locator('[data-step-done="1"]')).not.toBeChecked();
    await expect(pageB.locator('.note-body')).toHaveText(['Ask for peer feedback.']);
    await expect(pageB.getByText('Old note to remove')).toHaveCount(0);

    // The unticked admin field edit did not reach device B.
    const serverState = await pageB.evaluate(async () => (await fetch('/api/state')).json());
    const adminField = serverState.fields.find((f) => f.id === ids.adminFieldId);
    expect(adminField.name).toBe('Admin');
    expect(adminField.description).toBe('Old admin description');
    expect(serverState.notes.some((n) => n.body === 'Second note not added.')).toBe(false);
  } finally {
    await Promise.all([contextA.close(), contextB.close()]);
    await server.stop();
  }
});
