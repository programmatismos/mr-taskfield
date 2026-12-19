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

async function startServer(t) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-steps-'));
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
  return `http://127.0.0.1:${port}`;
}

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
}

const request = (base, urlPath, method = 'GET', body) => fetch(`${base}${urlPath}`, {
  method,
  headers: body === undefined ? {} : { 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const taskIn = (state, id) => state.tasks.find((t) => t.id === id);
const stepsIn = (state, id) => state.steps.filter((s) => s.taskId === id).sort((a, b) => a.position - b.position);

test('a task with steps completes only when every step is done, in any order', async (t) => {
  const base = await startServer(t);
  const field = (await json(await request(base, '/api/fields', 'POST', { name: 'Reviews' }))).fields[0];
  const created = await json(await request(base, '/api/tasks', 'POST', {
    fieldId: field.id,
    title: 'Grade two live performances',
    steps: [
      { title: 'Grade first performance', estimatedMinutes: 30 },
      { title: 'Grade second performance', estimatedMinutes: 30 },
    ],
  }));
  const taskId = created.tasks.find((x) => x.title === 'Grade two live performances').id;
  let steps = stepsIn(created, taskId);
  assert.equal(steps.length, 2);
  assert.equal(taskIn(created, taskId).completedAt, null);

  // Complete the second step first, in the opposite order to the list.
  await json(await request(base, `/api/steps/${steps[1].id}`, 'PATCH', { done: true }));
  let state = await json(await request(base, '/api/state'));
  assert.equal(stepsIn(state, taskId)[1].done, true);
  assert.equal(stepsIn(state, taskId)[0].done, false);
  assert.equal(taskIn(state, taskId).completedAt, null, 'one step left, so the task stays open');

  // A direct complete is refused while a step is open.
  const refused = await request(base, `/api/tasks/${taskId}/complete`, 'POST', {});
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /steps/i);

  // Checking the remaining step completes the task.
  await json(await request(base, `/api/steps/${steps[0].id}`, 'PATCH', { done: true }));
  state = await json(await request(base, '/api/state'));
  assert.ok(taskIn(state, taskId).completedAt, 'both steps done, so the task is complete');

  // Clearing one step reopens the task.
  await json(await request(base, `/api/steps/${steps[1].id}`, 'PATCH', { done: false }));
  state = await json(await request(base, '/api/state'));
  assert.equal(taskIn(state, taskId).completedAt, null, 'a cleared step reopens the task');
  assert.equal(stepsIn(state, taskId)[0].done, true, 'the other step keeps its state');

  // The same rule holds when the task form saves the steps.
  const saved = await json(await request(base, `/api/tasks/${taskId}`, 'PATCH', {
    steps: [
      { id: steps[0].id, title: 'Grade first performance', estimatedMinutes: 30, done: true },
      { id: steps[1].id, title: 'Grade second performance', estimatedMinutes: 30, done: true },
    ],
  }));
  assert.ok(taskIn(saved, taskId).completedAt, 'saving all steps done completes the task');

  const reopened = await json(await request(base, `/api/tasks/${taskId}`, 'PATCH', {
    steps: [
      { id: steps[0].id, title: 'Grade first performance', estimatedMinutes: 30, done: false },
      { id: steps[1].id, title: 'Grade second performance', estimatedMinutes: 30, done: true },
    ],
  }));
  assert.equal(taskIn(reopened, taskId).completedAt, null, 'saving a cleared step reopens the task');

  // Editing the title alone does not complete a reopened task whose steps are done.
  await json(await request(base, `/api/steps/${steps[0].id}`, 'PATCH', { done: true }));
  await json(await request(base, `/api/tasks/${taskId}/reopen`, 'POST', {}));
  const renamed = await json(await request(base, `/api/tasks/${taskId}`, 'PATCH', { title: 'Grade two live performances v2' }));
  assert.equal(taskIn(renamed, taskId).completedAt, null, 'a title edit leaves the task state alone');
});

test('a task with no steps still completes directly, and bulk complete skips open steps', async (t) => {
  const base = await startServer(t);
  const field = (await json(await request(base, '/api/fields', 'POST', { name: 'Work' }))).fields[0];
  const plain = await json(await request(base, '/api/tasks', 'POST', { fieldId: field.id, title: 'Plain task' }));
  const plainId = plain.tasks.find((x) => x.title === 'Plain task').id;
  const done = await json(await request(base, `/api/tasks/${plainId}/complete`, 'POST', {}));
  assert.ok(taskIn(done, plainId).completedAt);

  const withSteps = await json(await request(base, '/api/tasks', 'POST', {
    fieldId: field.id,
    title: 'Task with open step',
    steps: [
      { title: 'Step one', estimatedMinutes: 10 },
      { title: 'Step two', estimatedMinutes: 10 },
    ],
  }));
  const stepTaskId = withSteps.tasks.find((x) => x.title === 'Task with open step').id;
  const bulk = await json(await request(base, '/api/tasks/bulk', 'POST', {
    action: 'complete',
    ids: [stepTaskId],
  }));
  assert.equal(bulk.bulk.affected, 0);
  assert.equal(taskIn(bulk, stepTaskId).completedAt, null, 'an open step keeps the task open in bulk complete');
});
