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
const EMAIL = 'customer@example.com';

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

async function startServer(t) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-emoji-server-'));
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
    }, 3000);
    force.unref();
    child.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    child.kill('SIGTERM');
  });
  t.after(async () => {
    await stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${port}`, adminBase: `http://127.0.0.1:${port}${ADMIN_PATH}` };
}

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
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

async function signIn(base, { userAgent = null } = {}) {
  const linkRes = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: EMAIL }),
  });
  assert.equal(linkRes.status, 200);
  const { devLink } = await linkRes.json();
  const verifyRes = await fetch(devLink, {
    redirect: 'manual',
    ...(userAgent ? { headers: { 'user-agent': userAgent } } : {}),
  });
  const sid = cookieHeader(verifyRes, 'sid');
  const did = cookieHeader(verifyRes, 'did');
  assert.equal(verifyRes.status, 302);
  assert.ok(sid && did, 'sign-in sets session and device cookies');
  return `${sid}; ${did}`;
}

async function browserFetch(base, cookie, urlPath, { method = 'GET', body } = {}) {
  return fetch(`${base}${urlPath}`, {
    method,
    headers: {
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('a field emoji survives save, backup export and import, and sync', async (t) => {
  const firstServer = await startServer(t);
  const secondServer = await startServer(t);

  // Save: create with an emoji, then change it.
  const created = await json(await fetch(`${firstServer.base}/api/fields`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Emoji field', color: '#0f766e', emoji: '🚀' }),
  }));
  const field = created.fields.find((f) => f.name === 'Emoji field');
  assert.ok(field, 'the new field is in the state');
  assert.equal(field.emoji, '🚀');

  const updated = await json(await fetch(`${firstServer.base}/api/fields/${field.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ emoji: '📚' }),
  }));
  assert.equal(updated.fields.find((f) => f.id === field.id).emoji, '📚');

  // Backup: export carries the emoji, and a fresh server imports it.
  const exported = await json(await fetch(`${firstServer.base}/api/export`));
  assert.equal(exported.fields.find((f) => f.id === field.id).emoji, '📚');

  const imported = await json(await fetch(`${secondServer.base}/api/import`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: exported }),
  }));
  assert.equal(imported.fields.find((f) => f.id === field.id).emoji, '📚');
  const restored = await json(await fetch(`${secondServer.base}/api/state`));
  assert.equal(restored.fields.find((f) => f.id === field.id).emoji, '📚');

  // Sync: create on one device, pull on another, then update and pull again.
  const admin = await adminLogin(firstServer.adminBase);
  const order = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Customer', seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  await json(await admin(`/api/orders/${order.order.id}/pay`, { method: 'POST', body: {} }));
  const key = (await json(await admin('/api/overview'))).orders.find((o) => o.id === order.order.id).licence.key;

  const laptop = await signIn(firstServer.base, {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0',
  });
  await json(await browserFetch(firstServer.base, laptop, '/api/account/license', {
    method: 'POST',
    body: { key },
  }));
  const phone = await signIn(firstServer.base, {
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
  });

  const pushed = await json(await browserFetch(firstServer.base, laptop, '/api/sync/push', {
    method: 'POST',
    body: {
      cursor: 0,
      rows: [{
        entity: 'field',
        id: 'fld-emoji-sync',
        baseRev: 0,
        name: 'Synced emoji field',
        description: '',
        color: '#1f5fa8',
        emoji: '🎯',
        priorityUrgency: null,
      }],
    },
  }));
  assert.equal(pushed.applied.length, 1, JSON.stringify(pushed));
  const syncedId = pushed.applied[0].id;
  const syncedRev = pushed.applied[0].rev;
  const firstPull = await json(await browserFetch(firstServer.base, phone, '/api/sync/pull?cursor=0&limit=500'));
  assert.equal(firstPull.fields.find((f) => f.id === syncedId).emoji, '🎯');

  const changed = await json(await browserFetch(firstServer.base, laptop, '/api/sync/push', {
    method: 'POST',
    body: {
      rows: [{
        entity: 'field',
        id: syncedId,
        baseRev: syncedRev,
        name: 'Synced emoji field',
        description: '',
        color: '#1f5fa8',
        emoji: '📚',
        priorityUrgency: null,
      }],
    },
  }));
  assert.equal(changed.applied.length, 1, JSON.stringify(changed));
  const secondPull = await json(await browserFetch(
    firstServer.base, phone, `/api/sync/pull?cursor=${firstPull.cursor}&limit=500`,
  ));
  assert.equal(secondPull.fields.find((f) => f.id === syncedId).emoji, '📚');
});
