import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const EMAIL = 'signin@example.com';
const FROM = 'Mr. TaskField <signin@example.com>';

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startResend(t, { fail = false } = {}) {
  const attempts = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* bad body */ }
    attempts.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (fail) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ message: 'Mail service is busy' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: `email-${attempts.length}` }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { port: server.address().port, attempts };
}

async function startServer(t, { resendPort = null, env = {} } = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-signin-server-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
      ADMIN_PATH: '',
      ADMIN_PASSWORD: '',
      AUTH_DEV: '',
      AUTH_LINK_COOLDOWN_MS: '0',
      AUTH_LINK_HOUR_MAX: '100',
      AUTH_CALLER_MAX: '100',
      POLAR_ACCESS_TOKEN: '',
      POLAR_PRODUCT_ID: '',
      POLAR_WEBHOOK_SECRET: '',
      RESEND_API_KEY: resendPort ? 're_test_key' : '',
      MAIL_FROM: resendPort ? FROM : '',
      RESEND_API_BASE: resendPort ? `http://127.0.0.1:${resendPort}` : '',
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
  t.after(async () => {
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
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
  return { base: `http://127.0.0.1:${port}`, dataDir };
}

test('hosted sign-in sends a Resend email with the public HTTPS link and sets Secure cookies', async (t) => {
  const resend = await startResend(t);
  const { base, dataDir } = await startServer(t, {
    resendPort: resend.port,
    env: { PUBLIC_URL: 'https://app.example.com/', TRUST_PROXY: '1' },
  });

  const res = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { ok: true }, 'production must not return the link in the response');

  assert.equal(resend.attempts.length, 1);
  const sent = resend.attempts[0];
  assert.equal(sent.method, 'POST');
  assert.equal(sent.url, '/emails');
  assert.equal(sent.headers.authorization, 'Bearer re_test_key');
  assert.match(sent.headers['idempotency-key'], /^sign-in\//);
  assert.deepEqual(sent.body.to, [EMAIL]);
  assert.equal(sent.body.from, FROM);
  assert.equal(sent.body.subject, 'Sign in to Mr. TaskField');
  assert.match(sent.body.text, /expires in 15 minutes/);
  const link = sent.body.text.match(/https:\/\/app\.example\.com\/api\/auth\/verify\?token=[A-Za-z0-9_-]+/)?.[0];
  assert.ok(link, 'the email holds a link with the public HTTPS origin');

  await assert.rejects(access(path.join(dataDir, 'outbox.log')), 'production must not write links to outbox.log');

  const token = new URL(link).searchParams.get('token');
  const verify = await fetch(`${base}/api/auth/verify?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.equal(verify.status, 302);
  const cookies = verify.headers.getSetCookie();
  const sid = cookies.find((part) => part.startsWith('sid='));
  const did = cookies.find((part) => part.startsWith('did='));
  assert.ok(sid && did, 'verify sets both app cookies');
  for (const cookie of [sid, did]) {
    assert.match(cookie, /;\s*HttpOnly/i);
    assert.match(cookie, /;\s*SameSite=Lax/i);
    assert.match(cookie, /;\s*Secure/i, 'HTTPS app cookies must have the Secure flag');
  }
});

test('hosted sign-in reports a clear error when Resend fails or is not set up', async (t) => {
  const failing = await startResend(t, { fail: true });
  const withResend = await startServer(t, {
    resendPort: failing.port,
    env: { PUBLIC_URL: 'https://app.example.com/' },
  });
  const failed = await fetch(`${withResend.base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL }),
  });
  assert.equal(failed.status, 502);
  const failedBody = await failed.json();
  assert.match(failedBody.error, /Could not send the sign-in email/);
  assert.equal('devLink' in failedBody, false);
  assert.equal(failing.attempts.length, 1);
  await assert.rejects(access(path.join(withResend.dataDir, 'outbox.log')));

  const noResend = await startServer(t, { env: { PUBLIC_URL: 'https://app.example.com/' } });
  const missing = await fetch(`${noResend.base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL }),
  });
  assert.equal(missing.status, 503);
  assert.match((await missing.json()).error, /Sign-in email is not set up/);
});
