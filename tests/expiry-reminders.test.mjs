import test from 'node:test';
import assert from 'node:assert/strict';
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
const EMAIL = 'customer@example.com';
const FROM = 'Mr. TaskField <licences@example.com>';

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

// A slow Resend answer keeps the first reminder check open long enough for
// several timer ticks to pass.
async function startSlowResend(t) {
  const sent = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* bad body */ }
    await new Promise((resolve) => setTimeout(resolve, 150));
    sent.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `email-${sent.length}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  return { port: server.address().port, sent };
}

async function startServer(t, resendPort) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-reminder-server-'));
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
      POLAR_ACCESS_TOKEN: '',
      POLAR_PRODUCT_ID: '',
      POLAR_WEBHOOK_SECRET: '',
      RESEND_API_KEY: 're_test_key',
      MAIL_FROM: FROM,
      RESEND_API_BASE: `http://127.0.0.1:${resendPort}`,
      EXPIRY_REMINDER_POLL_MS: '20',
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
  return { adminBase: `http://127.0.0.1:${port}${ADMIN_PATH}` };
}

async function adminLogin(adminBase) {
  const res = await fetch(`${adminBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200);
  const cookie = cookieHeader(res, 'mtf_admin');
  return async (urlPath, { method = 'GET', body } = {}) => fetch(`${adminBase}${urlPath}`, {
    method,
    headers: {
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('the expiry reminder timer sends one email while a slow send is still open', async (t) => {
  const resend = await startSlowResend(t);
  const { adminBase } = await startServer(t, resend.port);
  const admin = await adminLogin(adminBase);

  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const created = await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Customer', seats: 2, amount: 20, currency: 'USD', expiresAt: tomorrow },
  });
  assert.equal(created.status, 201);
  const { order } = await created.json();
  const paid = await admin(`/api/orders/${order.id}/pay`, { method: 'POST', body: {} });
  assert.equal(paid.status, 200);

  // Polls run every 20 ms and the send takes 150 ms, so many ticks fire
  // before the first send records that the reminder went out.
  const deadline = Date.now() + 5000;
  while (resend.sent.length === 0 && Date.now() < deadline) await wait(20);
  assert.equal(resend.sent.length, 1, 'the first reminder should be sent');
  await wait(500);

  assert.equal(resend.sent.length, 1, 'overlapping timer ticks must not send the reminder twice');
  assert.deepEqual(resend.sent[0].body.to, [EMAIL]);
  assert.match(resend.sent[0].body.subject, /expires on /);
});
