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
const EMAIL = 'replace-backup@example.com';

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
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-backup-replace-'));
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
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { base: `http://127.0.0.1:${port}` };
}

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
}

async function signIn(base, email) {
  const linkRes = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const { devLink } = await json(linkRes);
  const verifyRes = await fetch(devLink, { redirect: 'manual' });
  assert.equal(verifyRes.status, 302);
  return `${cookieHeader(verifyRes, 'sid')}; ${cookieHeader(verifyRes, 'did')}`;
}

async function api(base, cookie) {
  return async (urlPath, { method = 'GET', body } = {}) => {
    const res = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        cookie,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return res;
  };
}

test('Replace current data restores a deleted task and older versions, and removes newer rows', async (t) => {
  const { base } = await startServer(t);
  const cookie = await signIn(base, EMAIL);
  const call = await api(base, cookie);
  const initial = await json(await call('/api/state'));
  for (const field of initial.fields) await json(await call(`/api/fields/${field.id}`, { method: 'DELETE' }));

  const createdField = await json(await call('/api/fields', {
    method: 'POST',
    body: { name: 'Work', description: 'Older field description', color: '#6d4bb8' },
  }));
  const fieldId = createdField.fields.find((f) => f.name === 'Work').id;
  const blocker = await json(await call('/api/tasks', {
    method: 'POST',
    body: { fieldId, title: 'Blocker' },
  }));
  const blockerId = blocker.tasks.find((task) => task.title === 'Blocker').id;
  await json(await call('/api/tasks', {
    method: 'POST',
    body: {
      fieldId,
      title: 'Restore me',
      description: 'Old description',
      urgency: 8,
      steps: [{ title: 'Old step', estimatedMinutes: 15 }],
      notes: ['Old note'],
    },
  }));
  let state = await json(await call('/api/state'));
  const restoreId = state.tasks.find((task) => task.title === 'Restore me').id;
  await json(await call(`/api/tasks/${restoreId}`, {
    method: 'PATCH',
    body: { dependsOn: [blockerId] },
  }));

  const backup = await json(await call('/api/export'));
  assert.equal(backup.fields.find((f) => f.id === fieldId).name, 'Work');

  // Change and delete the old rows, and add newer rows that must go away.
  await json(await call(`/api/tasks/${blockerId}`, { method: 'PATCH', body: { title: 'Renamed blocker' } }));
  await json(await call(`/api/tasks/${restoreId}`, { method: 'DELETE' }));
  state = await json(await call('/api/state'));
  assert.equal(state.tasks.some((task) => task.title === 'Restore me'), false);
  assert.equal(state.tasks.some((task) => task.title === 'Renamed blocker'), true);
  await json(await call(`/api/fields/${fieldId}`, { method: 'DELETE' }));
  const laterField = await json(await call('/api/fields', { method: 'POST', body: { name: 'Later field' } }));
  const laterId = laterField.fields.find((f) => f.name === 'Later field').id;
  const laterTaskState = await json(await call('/api/tasks', { method: 'POST', body: { fieldId: laterId, title: 'Later task' } }));
  const laterTaskId = laterTaskState.tasks.find((task) => task.title === 'Later task').id;
  state = await json(await call('/api/state'));
  assert.equal(state.tasks.some((task) => task.title === 'Renamed blocker'), false);
  assert.equal(state.fields.some((f) => f.name === 'Later field'), true);

  const replaced = await json(await call('/api/import', {
    method: 'POST',
    body: { data: backup, replace: true },
  }));
  assert.ok(replaced.imported.fields >= 1);
  assert.ok(replaced.imported.tasks >= 2);

  state = await json(await call('/api/state'));
  assert.deepEqual(state.fields.map((f) => f.name), ['Work']);
  const field = state.fields[0];
  assert.equal(field.id, fieldId);
  assert.equal(field.description, 'Older field description');
  assert.deepEqual(state.tasks.map((t) => t.title).sort(), ['Blocker', 'Restore me']);

  const restored = state.tasks.find((task) => task.id === restoreId);
  assert.equal(restored.title, 'Restore me');
  assert.equal(restored.description, 'Old description');
  assert.equal(restored.urgency, 8);
  assert.equal(restored.fieldId, fieldId);
  assert.deepEqual(state.steps.filter((s) => s.taskId === restoreId).map((s) => s.title), ['Old step']);
  assert.equal(state.steps.find((s) => s.taskId === restoreId).estimatedMinutes, 15);
  assert.deepEqual(state.notes.filter((n) => n.taskId === restoreId).map((n) => n.body), ['Old note']);
  assert.deepEqual(state.deps.filter((d) => d.taskId === restoreId).map((d) => d.dependsOnTaskId), [blockerId]);
  assert.equal(state.tasks.some((task) => task.title === 'Later task'), false);
  assert.equal(state.tasks.some((task) => task.title === 'Renamed blocker'), false);

  // Another device pulls the restored rows and the tombstones for the rows that went away.
  const pulled = await json(await call('/api/sync/pull?cursor=0&limit=500'));
  assert.equal(pulled.fields.find((f) => f.id === fieldId).deleted, false);
  assert.equal(pulled.fields.find((f) => f.id === laterId).deleted, true);
  assert.equal(pulled.tasks.find((task) => task.id === restoreId).deleted, false);
  assert.equal(pulled.tasks.find((task) => task.id === laterTaskId).deleted, true);
});

test('Replace current data keeps current rows when the backup has nothing usable', async (t) => {
  const { base } = await startServer(t);
  const cookie = await signIn(base, EMAIL);
  const call = await api(base, cookie);
  const initial = await json(await call('/api/state'));
  for (const field of initial.fields) await json(await call(`/api/fields/${field.id}`, { method: 'DELETE' }));

  const kept = await json(await call('/api/fields', { method: 'POST', body: { name: 'Keep me' } }));
  const fieldId = kept.fields.find((f) => f.name === 'Keep me').id;
  await json(await call('/api/tasks', { method: 'POST', body: { fieldId, title: 'Keep task' } }));

  // The task points at a field that is not in the file, so no row can be imported.
  const res = await call('/api/import', {
    method: 'POST',
    body: { data: { tasks: [{ id: 'tsk-orphan', fieldId: 'fld-missing', title: 'No field' }] }, replace: true },
  });
  const failed = await json(res, 400);
  assert.match(failed.error, /no valid fields or tasks/);

  const state = await json(await call('/api/state'));
  assert.deepEqual(state.fields.map((f) => f.name), ['Keep me']);
  assert.deepEqual(state.tasks.map((t) => t.title), ['Keep task']);
});
