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

async function startResend(t, { fail = false, failures = 0 } = {}) {
  const attempts = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* bad body */ }
    attempts.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (fail || attempts.length <= failures) {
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

async function startServer(t, { resendPort = null, env = {}, dataDir = null } = {}) {
  const port = await freePort();
  const dataPath = dataDir || await mkdtemp(path.join(os.tmpdir(), 'mtf-signin-server-'));
  const ownsDataDir = !dataDir;
  // Drop any ambient PUBLIC_URL and TRUST_PROXY from the test runner.
  const inherited = { ...process.env };
  delete inherited.PUBLIC_URL;
  delete inherited.TRUST_PROXY;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...inherited,
      PORT: String(port),
      DATA_DIR: dataPath,
      LICENSE_SECRET: 'test-license-secret-xyz',
      ADMIN_PATH: '',
      ADMIN_PASSWORD: '',
      AUTH_DEV: '',
      PUBLIC_URL: '',
      TRUST_PROXY: '0',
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
  const stop = () => new Promise((resolve) => {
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
  t.after(async () => {
    await stop();
    if (ownsDataDir) await rm(dataPath, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${port}`, dataDir: dataPath, stop };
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

function postMagicLink(baseUrl, headers = {}, email = EMAIL) {
  const url = new URL('/api/auth/magic-link', baseUrl);
  const payload = JSON.stringify({ email });
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        let body = null;
        try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, body });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('production sign-in is off when PUBLIC_URL is missing or invalid, with no Host fallback', async (t) => {
  const resend = await startResend(t);
  for (const publicUrl of ['', 'http://app.example.com', 'not a url']) {
    const { base, dataDir } = await startServer(t, {
      resendPort: resend.port,
      env: { PUBLIC_URL: publicUrl, TRUST_PROXY: '1' },
    });
    const res = await postMagicLink(base, {
      host: 'evil.example',
      'x-forwarded-host': 'evil.example',
      'x-forwarded-proto': 'https',
    });
    assert.equal(res.status, 503, `PUBLIC_URL=${JSON.stringify(publicUrl)} must not use the Host header`);
    assert.match(res.body.error, /Sign-in is not set up/);
    assert.equal('devLink' in res.body, false);
    await assert.rejects(access(path.join(dataDir, 'outbox.log')));
  }
  assert.equal(resend.attempts.length, 0, 'no email is sent without a public origin');
});

test('PUBLIC_URL https sets Secure cookies even without a proxy protocol header', async (t) => {
  const resend = await startResend(t);
  const { base } = await startServer(t, {
    resendPort: resend.port,
    env: { PUBLIC_URL: 'https://app.example.com/', TRUST_PROXY: '0' },
  });

  const res = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL }),
  });
  assert.equal(res.status, 200);
  const sent = resend.attempts[0];
  const link = sent.body.text.match(/https:\/\/app\.example\.com\/api\/auth\/verify\?token=[A-Za-z0-9_-]+/)?.[0];
  assert.ok(link);
  const token = new URL(link).searchParams.get('token');

  // No X-Forwarded-Proto header and no trusted proxy: PUBLIC_URL alone decides.
  const verify = await fetch(`${base}/api/auth/verify?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
  });
  assert.equal(verify.status, 302);
  const cookies = verify.headers.getSetCookie();
  const sid = cookies.find((part) => part.startsWith('sid='));
  const did = cookies.find((part) => part.startsWith('did='));
  assert.ok(sid && did, 'verify sets both app cookies');
  for (const cookie of [sid, did]) {
    assert.match(cookie, /;\s*Secure/i, 'HTTPS PUBLIC_URL must add the Secure flag');
  }

  // Sign-out clears the cookie with the same Secure flag.
  const sidValue = sid.split(';')[0];
  const signOut = await fetch(`${base}/api/auth/sign-out`, {
    method: 'POST',
    headers: { cookie: sidValue },
  });
  assert.equal(signOut.status, 200);
  const cleared = signOut.headers.getSetCookie().find((part) => part.startsWith('sid='));
  assert.ok(cleared, 'sign-out clears the session cookie');
  assert.match(cleared, /;\s*Secure/i);
  assert.match(cleared, /;\s*Max-Age=0/i);
});

test('a retry after a 503 for missing sign-in email config works at once', async (t) => {
  const resend = await startResend(t);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-signin-retry-'));
  let off = null;
  let on = null;
  t.after(async () => {
    if (on) await on.stop();
    if (off) await off.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  off = await startServer(t, {
    dataDir,
    env: { PUBLIC_URL: 'https://app.example.com/', AUTH_LINK_COOLDOWN_MS: '60000' },
  });
  const first = await fetch(`${off.base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL }),
  });
  assert.equal(first.status, 503);
  assert.match((await first.json()).error, /Sign-in email is not set up/);
  await off.stop();

  on = await startServer(t, {
    dataDir,
    resendPort: resend.port,
    env: { PUBLIC_URL: 'https://app.example.com/', AUTH_LINK_COOLDOWN_MS: '60000' },
  });
  const retry = await fetch(`${on.base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL }),
  });
  assert.equal(retry.status, 200, 'the 503 must not spend the cooldown or create a token');
  assert.deepEqual(await retry.json(), { ok: true });
  assert.equal(resend.attempts.length, 1);
  await on.stop();
});

test('a failed sign-in email send does not block an immediate retry', async (t) => {
  const resend = await startResend(t, { failures: 1 });
  const { base } = await startServer(t, {
    resendPort: resend.port,
    env: { PUBLIC_URL: 'https://app.example.com/', AUTH_LINK_COOLDOWN_MS: '60000' },
  });

  const first = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL }),
  });
  assert.equal(first.status, 502);
  assert.match((await first.json()).error, /Could not send the sign-in email/);
  assert.equal(resend.attempts.length, 1);

  const retry = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL }),
  });
  assert.equal(retry.status, 200, 'the failed send must not spend the cooldown');
  assert.deepEqual(await retry.json(), { ok: true });
  assert.equal(resend.attempts.length, 2);

  const link = resend.attempts[1].body.text.match(/https:\/\/app\.example\.com\/api\/auth\/verify\?token=[A-Za-z0-9_-]+/)?.[0];
  assert.ok(link, 'the retry sends a link');
  const token = new URL(link).searchParams.get('token');
  const verify = await fetch(`${base}/api/auth/verify?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
  });
  assert.equal(verify.status, 302, 'the link from the retry signs in');
});

test('untrusted proxy headers are ignored for origin, Secure cookies and caller limits', async (t) => {
  const { base } = await startServer(t, {
    env: {
      AUTH_DEV: '1',
      PUBLIC_URL: '',
      TRUST_PROXY: '0',
      AUTH_LINK_COOLDOWN_MS: '0',
      AUTH_CALLER_MAX: '2',
    },
  });

  const first = await postMagicLink(base, {
    host: 'local.test',
    'x-forwarded-host': 'evil.example',
    'x-forwarded-proto': 'https',
    'x-forwarded-for': '203.0.113.1',
  });
  assert.equal(first.status, 200);
  assert.ok(
    first.body.devLink.startsWith('http://local.test/api/auth/verify?token='),
    'spoofed proto and host do not change the dev link',
  );
  const token = new URL(first.body.devLink).searchParams.get('token');

  const verify = await fetch(`${base}/api/auth/verify?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
    headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.1' },
  });
  assert.equal(verify.status, 302);
  const cookies = verify.headers.getSetCookie();
  const sid = cookies.find((part) => part.startsWith('sid='));
  const did = cookies.find((part) => part.startsWith('did='));
  assert.ok(sid && did, 'verify sets both app cookies');
  for (const cookie of [sid, did]) {
    assert.doesNotMatch(cookie, /;\s*Secure/i, 'an untrusted X-Forwarded-Proto must not add Secure');
  }

  // Sign-out with an untrusted proto header still clears the cookie, without Secure.
  const signOut = await fetch(`${base}/api/auth/sign-out`, {
    method: 'POST',
    headers: { cookie: sid.split(';')[0], 'x-forwarded-proto': 'https' },
  });
  assert.equal(signOut.status, 200);
  const cleared = signOut.headers.getSetCookie().find((part) => part.startsWith('sid='));
  assert.ok(cleared, 'sign-out clears the session cookie');
  assert.doesNotMatch(cleared, /;\s*Secure/i);
  assert.match(cleared, /;\s*Max-Age=0/i);

  // A spoofed X-Forwarded-For address does not start a new caller bucket.
  const second = await postMagicLink(base, { 'x-forwarded-for': '203.0.113.2' }, 'second@example.com');
  assert.equal(second.status, 200);
  const third = await postMagicLink(base, { 'x-forwarded-for': '203.0.113.3' }, 'third@example.com');
  assert.equal(third.status, 429, 'the caller limit still counts the real socket address');
});

test('sign-out clears the Secure cookie when HTTPS comes from a trusted proxy', async (t) => {
  const { base } = await startServer(t, {
    env: { AUTH_DEV: '1', PUBLIC_URL: '', TRUST_PROXY: '1' },
  });

  const request = await postMagicLink(base, { 'x-forwarded-proto': 'https' });
  assert.equal(request.status, 200);
  const token = new URL(request.body.devLink).searchParams.get('token');

  const verify = await fetch(`${base}/api/auth/verify?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
    headers: { 'x-forwarded-proto': 'https' },
  });
  assert.equal(verify.status, 302);
  const sid = verify.headers.getSetCookie().find((part) => part.startsWith('sid='));
  assert.ok(sid, 'verify sets the session cookie');
  assert.match(sid, /;\s*Secure/i, 'a trusted HTTPS proxy sets Secure');

  const signOut = await fetch(`${base}/api/auth/sign-out`, {
    method: 'POST',
    headers: { cookie: sid.split(';')[0], 'x-forwarded-proto': 'https' },
  });
  assert.equal(signOut.status, 200);
  const cleared = signOut.headers.getSetCookie().find((part) => part.startsWith('sid='));
  assert.ok(cleared, 'sign-out clears the session cookie');
  assert.match(cleared, /;\s*Secure/i, 'sign-out clears the cookie with the same Secure flag');
  assert.match(cleared, /;\s*Max-Age=0/i);
});
