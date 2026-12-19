import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
const PRODUCT_ID = 'prod_test';
const WEBHOOK_SECRET = `whsec_${Buffer.from('polar-webhook-test-secret').toString('base64')}`;

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startPolarMock() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'POST' && req.url === '/v1/checkouts/') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      requests.push(body);
      const url = `http://127.0.0.1:${server.address().port}/checkout/chk_browser_1`;
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'chk_browser_1', url }));
      return;
    }
    if (req.method === 'GET' && req.url === '/checkout/chk_browser_1') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>Mock Polar Checkout</title><h1>Mock Polar Checkout</h1>');
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: 'not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    requests,
    checkoutUrl: `http://127.0.0.1:${server.address().port}/checkout/chk_browser_1`,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function startServer(env) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-buy-browser-'));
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
      POLAR_API_BASE: '',
      RESEND_API_KEY: '',
      MAIL_FROM: '',
      RESEND_API_BASE: '',
      BUY_PRICE: '',
      BUY_CURRENCY: '',
      BUY_SEATS: '',
      BUY_TERM_DAYS: '',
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

test('public Buy page starts Polar checkout and shows the paid message on return', async ({ page }) => {
  let server;
  const polar = await startPolarMock();
  try {
    server = await startServer({
      POLAR_ACCESS_TOKEN: 'polar_test_token',
      POLAR_PRODUCT_ID: PRODUCT_ID,
      POLAR_WEBHOOK_SECRET: WEBHOOK_SECRET,
      POLAR_SERVER: 'sandbox',
      POLAR_API_BASE: `http://127.0.0.1:${polar.port}`,
      RESEND_API_KEY: 're_test_key',
      MAIL_FROM: 'Mr. TaskField <licences@example.com>',
      BUY_PRICE: '20',
      BUY_CURRENCY: 'USD',
      BUY_SEATS: '2',
      BUY_TERM_DAYS: '365',
    });

    await page.goto(`${server.base}/buy`);
    await expect(page.locator('#buy-form')).toBeVisible();
    await expect(page.locator('#buy-terms')).toContainText('2 device seats');
    await expect(page.locator('#buy-terms')).toContainText('valid for 1 year');

    await page.locator('#buy-email').fill('browser-buyer@example.com');
    await page.locator('#buy-name-input').fill('Browser Buyer');
    await Promise.all([
      page.waitForURL(polar.checkoutUrl),
      page.getByRole('button', { name: 'Continue to secure payment' }).click(),
    ]);
    await expect(page).toHaveURL(polar.checkoutUrl);
    await expect(page.getByRole('heading', { name: 'Mock Polar Checkout' })).toBeVisible();
    expect(polar.requests).toHaveLength(1);
    expect(polar.requests[0].customer_email).toBe('browser-buyer@example.com');
    expect(polar.requests[0].customer_name).toBe('Browser Buyer');
    expect(polar.requests[0].success_url).toBe(`${server.base}/buy?paid=1`);

    await page.goto(`${server.base}/buy?paid=1`);
    const status = page.locator('#buy-status');
    await expect(status).toBeVisible();
    await expect(status).toHaveClass(/banner ok/);
    await expect(status).toContainText('Payment received. Check your email for your licence key.');
    await expect(page.locator('#buy-form')).toBeVisible();
  } finally {
    await server?.stop();
    await polar.stop();
  }
});
