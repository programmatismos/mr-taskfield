import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startServer(t, extraEnv = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-legal-pages-'));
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
      ...extraEnv,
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
  t.after(async () => {
    await new Promise((resolve) => {
      const force = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 1500);
      force.unref();
      child.once('exit', () => {
        clearTimeout(force);
        resolve();
      });
      child.kill('SIGTERM');
    });
    await rm(dataDir, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${port}` };
}

test('legal and support pages show the configured support email without sign-in', async (t) => {
  const supportEmail = 'help@mrtaskfield.test';
  const { base } = await startServer(t, { SUPPORT_EMAIL: supportEmail });
  const pages = [
    ['privacy', ['Privacy policy', 'Delete your account', 'Polar', 'AI keys']],
    ['terms', ['Terms of use', 'MIT License', 'No warranty and liability', 'refunds']],
    ['refunds', ['Refund rule', 'Full refund', 'Partial refund', 'consumer law']],
    ['support', ['Support', 'Bugs and general help', 'Delete your account', 'Reset devices']],
  ];
  for (const [slug, needles] of pages) {
    const urls = [`/${slug}`, `/${slug}/`, `/${slug}.html`, `/${slug[0].toUpperCase()}${slug.slice(1)}.html`];
    for (const urlPath of urls) {
      const res = await fetch(`${base}${urlPath}`);
      assert.equal(res.status, 200, urlPath);
      assert.match(res.headers.get('content-type') || '', /text\/html/);
      const html = await res.text();
      for (const needle of needles) assert.ok(html.includes(needle), `${urlPath} includes ${needle}`);
      assert.ok(html.includes(`href="mailto:${supportEmail}"`), `${urlPath} has a mailto link`);
      assert.ok(html.includes(`>${supportEmail}</a>`), `${urlPath} shows the support email`);
      assert.ok(!html.includes('{{SUPPORT_EMAIL_LINE}}'), `${urlPath} has no unreplaced placeholder`);
      assert.ok(!html.includes('github.com/programmatismos/mr-taskfield/issues'), `${urlPath} does not send support to GitHub Issues`);
      assert.ok(!html.includes('payment receipt or licence email'), `${urlPath} does not point to receipt emails`);
      for (const link of ['/privacy', '/terms', '/refunds', '/support']) {
        assert.ok(html.includes(`href="${link}"`), `${urlPath} links to ${link}`);
      }
    }
  }
});

test('legal and support pages show a clear message when support email is not set', async (t) => {
  const { base } = await startServer(t, { SUPPORT_EMAIL: '' });
  for (const slug of ['privacy', 'terms', 'refunds', 'support']) {
    for (const urlPath of [`/${slug}`, `/${slug}/`, `/${slug}.html`]) {
      const res = await fetch(`${base}${urlPath}`);
      assert.equal(res.status, 200, urlPath);
      const html = await res.text();
      assert.ok(html.includes('Support email is not set on this server.'), `${urlPath} explains the missing email`);
      assert.ok(!html.includes('mailto:'), `${urlPath} has no broken mailto link`);
      assert.ok(!html.includes('{{SUPPORT_EMAIL_LINE}}'), `${urlPath} has no unreplaced placeholder`);
    }
  }
});
