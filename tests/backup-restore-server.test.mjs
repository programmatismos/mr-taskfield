import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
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

async function startServer(dataDir) {
  const port = await freePort();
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
  return {
    adminBase: `http://127.0.0.1:${port}${ADMIN_PATH}`,
    stop,
  };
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

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
}

const dbFiles = async (dir) => (await readdir(dir)).filter((name) => name.startsWith('app.db'));

test('a copied app.db restores orders, licences and actions', async (t) => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-backup-data-'));
  const backupDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-backup-copy-'));
  let server = null;
  t.after(async () => {
    if (server) await server.stop();
    await rm(dataDir, { recursive: true, force: true });
    await rm(backupDir, { recursive: true, force: true });
  });

  server = await startServer(dataDir);
  let admin = await adminLogin(server.adminBase);

  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Customer', seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  const orderId = created.order.id;
  await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
  await json(await admin(`/api/orders/${orderId}`, { method: 'PATCH', body: { notes: 'Backup note' } }));
  await json(await admin(`/api/orders/${orderId}`, { method: 'PATCH', body: { seats: 3 } }));
  const issued = await json(await admin('/api/licences', {
    method: 'POST',
    body: { customerEmail: 'other@example.com', seats: 1 },
  }), 201);
  await json(await admin(`/api/licences/${issued.licence.id}/revoke`, { method: 'POST', body: {} }));

  const before = await json(await admin('/api/overview'));
  assert.equal(before.orders.length, 1);
  assert.equal(before.licences.length, 3);
  assert.equal(before.actions.length, 3);

  // Back up: stop the server, then copy app.db and any WAL files beside it.
  await server.stop();
  server = null;
  const copied = await dbFiles(dataDir);
  assert.ok(copied.includes('app.db'), 'the data folder has app.db');
  for (const name of copied) await copyFile(path.join(dataDir, name), path.join(backupDir, name));

  // Restore: remove the old database files, put the copy back, then start again.
  for (const name of await dbFiles(dataDir)) await rm(path.join(dataDir, name));
  for (const name of await dbFiles(backupDir)) await copyFile(path.join(backupDir, name), path.join(dataDir, name));

  server = await startServer(dataDir);
  admin = await adminLogin(server.adminBase);
  const after = await json(await admin('/api/overview'));

  assert.deepEqual(after.orders, before.orders, 'orders survive the restore');
  assert.deepEqual(after.licences, before.licences, 'licences survive the restore');
  assert.deepEqual(after.actions, before.actions, 'action log entries survive the restore');
});
