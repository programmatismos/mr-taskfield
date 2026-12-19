import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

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
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-share-browser-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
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
        const force = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
        force.unref();
        child.once('exit', () => { clearTimeout(force); resolve(); });
        child.kill('SIGTERM');
      });
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

test('Field editor keeps appearance options compact and saves changes', async ({ browser }) => {
  const server = await startServer();
  try {
    const res = await fetch(`${server.base}/api/fields`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Compact field' }),
    });
    const state = await res.json();
    const field = state.fields.find((f) => f.name === 'Compact field');

    const page = await browser.newPage();
    await page.goto(`${server.base}/#/field/${field.id}`);
    await page.getByRole('button', { name: 'Edit field' }).click();

    // Emoji and colour options stay folded away until the summary is clicked.
    await expect(page.locator('[data-emoji]').first()).toBeHidden();
    await page.locator('.appearance-picker summary').click();
    await expect(page.locator('[data-emoji="🚀"]')).toBeVisible();
    await page.locator('[data-emoji="🚀"]').click();
    await page.locator('[data-color="#0f766e"]').click();

    // The summary shows the choice at once and the panel stays open.
    await expect(page.locator('[data-appearance-emoji]')).toHaveText('🚀');
    await expect(page.locator('[data-emoji="🚀"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-color="#0f766e"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-emoji="🚀"]')).toBeVisible();
    await expect(page.locator('.appearance-picker')).toHaveAttribute('open', '');

    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(page.locator('.field-editor-dialog')).toHaveCount(0);
    const saved = await (await fetch(`${server.base}/api/state`)).json();
    const updated = saved.fields.find((f) => f.id === field.id);
    expect(updated.emoji).toBe('🚀');
    expect(updated.color).toBe('#0f766e');
    await page.close();
  } finally {
    await server.stop();
  }
});

test('Field editor footer stays below the form on a short screen', async ({ browser }) => {
  const server = await startServer();
  try {
    const res = await fetch(`${server.base}/api/fields`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Short screen field' }),
    });
    const state = await res.json();
    const field = state.fields.find((f) => f.name === 'Short screen field');

    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await page.goto(`${server.base}/#/field/${field.id}`);
    await page.getByRole('button', { name: 'Edit field' }).click();
    await page.locator('.appearance-picker summary').click();

    // The form scrolls inside the dialog, so the footer never covers the averages strip.
    const layout = await page.evaluate(() => {
      const dialog = document.querySelector('.field-editor-dialog');
      const body = dialog.querySelector('.dialog-body');
      const foot = dialog.querySelector('.dialog-foot');
      const b = body.getBoundingClientRect();
      const f = foot.getBoundingClientRect();
      return {
        dialogScrolls: dialog.scrollHeight > dialog.clientHeight + 1,
        bodyScrolls: body.scrollHeight > body.clientHeight + 1,
        bodyBottom: b.bottom,
        footTop: f.top,
      };
    });
    expect(layout.dialogScrolls).toBe(false);
    expect(layout.bodyScrolls).toBe(true);
    expect(layout.bodyBottom).toBeLessThanOrEqual(layout.footTop + 1);

    // Scrolling the form to the end brings the averages fully above the footer.
    await page.locator('.field-editor-averages').scrollIntoViewIfNeeded();
    const averages = await page.locator('.field-editor-averages').boundingBox();
    const foot = await page.locator('.dialog-foot').boundingBox();
    expect(averages.y + averages.height).toBeLessThanOrEqual(foot.y + 1);
    await page.close();
  } finally {
    await server.stop();
  }
});

test('Deleting a field from the editor does not save changes first', async ({ browser }) => {
  const server = await startServer();
  try {
    const res = await fetch(`${server.base}/api/fields`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Field to delete', description: 'Old text' }),
    });
    const state = await res.json();
    const field = state.fields.find((f) => f.name === 'Field to delete');

    const page = await browser.newPage();
    const writes = [];
    page.on('request', (req) => {
      if (req.method() !== 'GET' && req.url().includes(`/api/fields/${field.id}`)) {
        writes.push(`${req.method()} ${new URL(req.url()).pathname}`);
      }
    });
    await page.goto(`${server.base}/#/field/${field.id}`);
    await page.getByRole('button', { name: 'Edit field' }).click();
    await page.locator('[data-field-name]').fill('Renamed before delete');
    await page.locator('[data-field-delete]').click();
    await expect(page.locator('.field-editor-dialog .dialog-head h2')).toHaveText('Delete field');
    await page.locator('[data-field-save]').click();
    await expect(page.locator('.field-editor-dialog')).toHaveCount(0);

    // Only the delete call goes out; the edited name is never saved.
    expect(writes).toEqual([`DELETE /api/fields/${field.id}`]);
    const saved = await (await fetch(`${server.base}/api/state`)).json();
    expect(saved.fields.some((f) => f.id === field.id)).toBe(false);
    await page.close();
  } finally {
    await server.stop();
  }
});

test('Edit field creates a read-only public link, and Turn off closes it', async ({ browser }) => {
  const server = await startServer();
  try {
    const post = async (urlPath, body) => {
      const res = await fetch(`${server.base}${urlPath}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.ok).toBeTruthy();
      return res.json();
    };
    const state = await post('/api/fields', { name: 'Team roadmap', description: 'Shared with the team' });
    const field = state.fields.find((f) => f.name === 'Team roadmap');
    const withTask = await post('/api/tasks', {
      fieldId: field.id,
      title: 'Publish the plan',
      description: 'Put it on the wall',
      steps: [
        { title: 'Write the draft', estimatedMinutes: 20 },
        { title: 'Check the dates', estimatedMinutes: 10, done: true },
      ],
    });
    const task = withTask.tasks.find((t) => t.title === 'Publish the plan');
    await post(`/api/tasks/${task.id}/notes`, { body: 'Private note for the owner only' });

    const page = await browser.newPage();
    await page.goto(`${server.base}/#/field/${field.id}`);
    await page.getByRole('button', { name: 'Edit field' }).click();
    await expect(page.locator('[data-share-on]')).toBeVisible();
    await page.locator('[data-share-on]').click();

    const urlInput = page.locator('[data-share-url]');
    await expect(urlInput).toBeVisible();
    const shareUrl = await urlInput.inputValue();
    expect(shareUrl).toMatch(new RegExp(`^${server.base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/share/[a-f0-9]{48}$`));

    // A visitor with no session sees a read-only view and no app controls.
    const visitor = await browser.newContext();
    const view = await visitor.newPage();
    const res = await view.goto(shareUrl);
    expect(res.status()).toBe(200);
    await expect(view.getByRole('heading', { name: /Team roadmap/ })).toBeVisible();
    await expect(view.locator('.share-kicker')).toHaveText('Read-only view');
    await expect(view.getByText('Shared with the team')).toBeVisible();
    await expect(view.getByText('Publish the plan')).toBeVisible();
    await expect(view.getByText('Write the draft')).toBeVisible();
    await expect(view.getByText('Check the dates')).toBeVisible();
    await expect(view.getByText('Private note for the owner only')).toHaveCount(0);
    await expect(view.getByRole('button', { name: /Edit field/ })).toHaveCount(0);
    await expect(view.locator('input, textarea, select, [contenteditable]')).toHaveCount(0);
    await visitor.close();

    // Turn off revokes the link at once.
    await page.locator('[data-share-off]').click();
    await expect(page.locator('[data-share-on]')).toBeVisible();
    const closed = await browser.newPage();
    const closedRes = await closed.goto(shareUrl);
    expect(closedRes.status()).toBe(200);
    await expect(closed.getByText('This shared field is not available')).toBeVisible();
    await closed.close();
    await page.close();
  } finally {
    await server.stop();
  }
});
