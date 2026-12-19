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
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-key-warning-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
      AUTH_DEV: '',
      POLAR_ACCESS_TOKEN: '',
      POLAR_PRODUCT_ID: '',
      POLAR_WEBHOOK_SECRET: '',
      RESEND_API_KEY: '',
      MAIL_FROM: '',
      SUPPORT_EMAIL: '',
      KEY_ENCRYPTION_SECRET: 'test-key-secret-for-key-warning',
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

test('AI keys warns and blocks saving an NVIDIA key under OpenAI', async ({ page }) => {
  const server = await startServer();
  try {
    await page.goto(`${server.base}/#/settings?tab=keys`);
    const provider = page.locator('#key-provider');
    await expect(provider).toBeVisible();
    await expect(provider).toHaveValue('openai');

    // An nvapi- key under OpenAI shows a plain warning while typing.
    await page.locator('#key-secret').fill('nvapi-test-key-1234567890');
    const warning = page.locator('#key-provider-warning');
    await expect(warning).toBeVisible();
    await expect(warning).toContainText('NVIDIA NIM');
    await expect(warning).toContainText('OpenAI');
    await expect(warning).toContainText('401');

    // Add key refuses the mismatch and saves nothing.
    await page.getByRole('button', { name: 'Add key' }).click();
    await expect(page.locator('#toast')).toContainText('Choose the provider that matches this key');
    await expect(warning).toBeVisible();
    let saved = await page.evaluate(async () => (await (await fetch('/api/keys')).json()).keys);
    expect(saved).toEqual([]);

    // Picking NVIDIA NIM clears the warning and lets the key save.
    await provider.selectOption('nvidia');
    await expect(warning).toBeHidden();
    await expect(page.locator('#key-model')).toHaveValue('nvidia/nemotron-3.5-bolt-e4b');
    await page.getByRole('button', { name: 'Add key' }).click();
    await expect(page.locator('#toast')).toContainText('Key saved');
    await expect(page.locator('.device-row').filter({ hasText: 'NVIDIA NIM' })).toContainText('…7890');
    saved = await page.evaluate(async () => (await (await fetch('/api/keys')).json()).keys);
    expect(saved).toHaveLength(1);
    expect(saved[0].provider).toBe('nvidia');
  } finally {
    await server.stop();
  }
});

test('AI keys warns and blocks saving a GLM model under OpenAI', async ({ page }) => {
  const server = await startServer();
  try {
    await page.goto(`${server.base}/#/settings?tab=keys`);
    await expect(page.locator('#key-provider')).toBeVisible();
    const modelInput = page.locator('#key-model');
    const modelWarning = page.locator('#key-model-warning');
    await expect(modelInput).toHaveValue('gpt-4o-mini');
    await expect(modelWarning).toBeHidden();

    // A GLM model under OpenAI warns while typing.
    await modelInput.fill('glm-5-3-flash');
    await expect(modelWarning).toBeVisible();
    await expect(modelWarning).toContainText('NVIDIA NIM');
    await expect(modelWarning).toContainText('OpenAI');
    await expect(modelWarning).toContainText('404');

    // Add key refuses to save the mismatch.
    await page.locator('#key-secret').fill('sk-test-12345678');
    await page.getByRole('button', { name: 'Add key' }).click();
    await expect(page.locator('#toast')).toContainText('Choose a model that matches the provider');
    let saved = await page.evaluate(async () => (await (await fetch('/api/keys')).json()).keys);
    expect(saved).toEqual([]);

    // The right model clears the warning and saves.
    await modelInput.fill('gpt-4o-mini');
    await expect(modelWarning).toBeHidden();
    await page.getByRole('button', { name: 'Add key' }).click();
    await expect(page.locator('#toast')).toContainText('Key saved');
    const row = page.locator('.device-row').filter({ hasText: 'OpenAI' });
    await expect(row).toBeVisible();

    // A saved key's model box warns too, and Save refuses a Claude model under OpenAI.
    const rowModel = row.locator('[data-action="key-model"] [name="model"]');
    const rowWarning = row.locator('[data-model-warning]');
    await rowModel.fill('claude-3-5-haiku-latest');
    await expect(rowWarning).toBeVisible();
    await expect(rowWarning).toContainText('Anthropic');
    await row.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#toast')).toContainText('Choose a model that matches the provider');
    saved = await page.evaluate(async () => (await (await fetch('/api/keys')).json()).keys);
    expect(saved[0].model).toBe('gpt-4o-mini');

    await rowModel.fill('gpt-4.1-mini');
    await expect(rowWarning).toBeHidden();
    await row.getByRole('button', { name: 'Save' }).click();
    await expect(page.locator('#toast')).toContainText('Model saved');
    saved = await page.evaluate(async () => (await (await fetch('/api/keys')).json()).keys);
    expect(saved[0].model).toBe('gpt-4.1-mini');
  } finally {
    await server.stop();
  }
});

test('AI keys flags a key already saved under the wrong provider', async ({ page }) => {
  const server = await startServer();
  try {
    // Save the wrong pairing the way an older version allowed: straight to the API.
    await page.goto(`${server.base}/#/settings?tab=keys`);
    const saved = await page.evaluate(async () => {
      const res = await fetch('/api/keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          provider: 'openai', label: 'Old wrong', key: 'nvapi-test-key-1234567890', model: 'gpt-4o-mini',
        }),
      });
      return { status: res.status, body: await res.json() };
    });
    expect(saved.status).toBe(200);
    expect(saved.body.keys[0].providerGuess).toBe('nvidia');
    expect(JSON.stringify(saved.body)).not.toContain('nvapi-test-key-1234567890');

    // After a reload the saved row itself carries the warning.
    await page.reload();
    const row = page.locator('.device-row').filter({ hasText: 'Old wrong' });
    await expect(row).toBeVisible();
    const savedWarning = row.locator('.device-main > .warn:not([data-model-warning])');
    await expect(savedWarning).toContainText('NVIDIA NIM');
    await expect(savedWarning).toContainText('saved under OpenAI');
    await expect(savedWarning).toContainText('401');
  } finally {
    await server.stop();
  }
});
