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
