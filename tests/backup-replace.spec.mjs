import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EMAIL = 'backup-replace@example.com';

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startServer() {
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
