import test from 'node:test';
import assert from 'node:assert/strict';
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

async function startServer(t) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-ai-apply-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
      AUTH_DEV: '1',
      POLAR_ACCESS_TOKEN: '',
      POLAR_PRODUCT_ID: '',
      POLAR_WEBHOOK_SECRET: '',
      RESEND_API_KEY: '',
      MAIL_FROM: '',
      SUPPORT_EMAIL: '',
      KEY_ENCRYPTION_SECRET: 'test-key-secret-for-apply',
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

const send = (base, urlPath, method, body) => fetch(`${base}${urlPath}`, {
  method,
  headers: body === undefined ? {} : { 'content-type': 'application/json' },
  body: body === undefined ? undefined : JSON.stringify(body),
});

const post = (base, urlPath, body) => send(base, urlPath, 'POST', body);

test('Ask AI saves all ticked changes in one request, and a failed item rolls back the rest', async (t) => {
  const base = await startServer(t);
  const field = (await json(await post(base, '/api/fields', {
    name: 'Reviews',
    description: 'Old field description',
  }))).fields.find((f) => f.name === 'Reviews');
  const task = (await json(await post(base, '/api/tasks', {
    fieldId: field.id,
    title: 'Grade two live performances',
    urgency: 3,
    steps: [
      { title: 'Grade first performance', estimatedMinutes: 45 },
      { title: 'Grade second performance', estimatedMinutes: 45 },
    ],
  }))).tasks.find((x) => x.title === 'Grade two live performances');
  const noted = await json(await post(base, `/api/tasks/${task.id}/notes`, { body: 'Old note to remove' }));
  const oldNote = noted.notes.find((n) => n.taskId === task.id && n.body === 'Old note to remove');

  // One request changes a task, adds a task, adds and removes notes, and edits a field.
  const applied = await json(await post(base, '/api/ai/apply', {
    edits: [{
      id: task.id,
      title: 'Grade two live performances (final)',
      urgency: 9,
      steps: [
        { id: noted.steps.find((s) => s.taskId === task.id && s.title === 'Grade first performance').id, title: 'Grade first performance', estimatedMinutes: 45, done: true },
        { id: noted.steps.find((s) => s.taskId === task.id && s.title === 'Grade second performance').id, title: 'Grade second performance', estimatedMinutes: 50, done: false },
      ],
    }],
    creates: [{
      fieldId: field.id,
      title: 'Collect feedback',
      description: 'Ask the team for notes.',
      urgency: 7,
      steps: [{ title: 'Send form', estimatedMinutes: 10 }, { title: 'Read answers', estimatedMinutes: null }],
    }],
    notes: [{ taskId: task.id, body: 'Ask for peer feedback.' }],
    noteDeletes: [{ id: oldNote.id }],
    fieldEdits: [{ id: field.id, name: 'Performance reviews', description: 'Updated field description.' }],
  }));
  assert.deepEqual(applied.applied, { edits: 1, creates: 1, notes: 1, noteDeletes: 1, fieldEdits: 1 });

  let state = await json(await send(base, '/api/state', 'GET'));
  const savedTask = state.tasks.find((x) => x.id === task.id);
  assert.equal(savedTask.title, 'Grade two live performances (final)');
  assert.equal(savedTask.urgency, 9);
  assert.equal(savedTask.completedAt, null);
  assert.deepEqual(
    state.steps.filter((s) => s.taskId === task.id).sort((a, b) => a.position - b.position)
      .map((s) => [s.title, s.estimatedMinutes, s.done]),
    [['Grade first performance', 45, true], ['Grade second performance', 50, false]],
  );
  const created = state.tasks.find((x) => x.title === 'Collect feedback');
  assert.ok(created, 'new task saved');
  assert.equal(created.urgency, 7);
  assert.deepEqual(
    state.steps.filter((s) => s.taskId === created.id).sort((a, b) => a.position - b.position)
      .map((s) => [s.title, s.estimatedMinutes, s.done]),
    [['Send form', 10, false], ['Read answers', null, false]],
  );
  assert.deepEqual(state.notes.filter((n) => n.taskId === task.id).map((n) => n.body), ['Ask for peer feedback.']);
  assert.equal(state.notes.some((n) => n.id === oldNote.id), false);
  const savedField = state.fields.find((f) => f.id === field.id);
  assert.equal(savedField.name, 'Performance reviews');
  assert.equal(savedField.description, 'Updated field description.');

  // Now a batch where the last item fails: the notes, task edit, new task and field edit before it must roll back.
  const failed = await send(base, '/api/ai/apply', 'POST', {
    edits: [{ id: task.id, urgency: 2 }],
    creates: [{ fieldId: field.id, title: 'Should not stay' }],
    notes: [{ taskId: task.id, body: 'Should not stay either.' }],
    noteDeletes: [],
    fieldEdits: [
      { id: field.id, description: 'Should not stay on the field.' },
      { id: 'fld-does-not-exist', name: 'Broken edit' },
    ],
  });
  assert.equal(failed.status, 404);

  state = await json(await send(base, '/api/state', 'GET'));
  assert.equal(state.tasks.find((x) => x.id === task.id).urgency, 9, 'task edit rolled back');
  assert.equal(state.tasks.some((x) => x.title === 'Should not stay'), false, 'new task rolled back');
  assert.equal(state.notes.some((n) => n.body === 'Should not stay either.'), false, 'new note rolled back');
  assert.equal(state.fields.find((f) => f.id === field.id).description, 'Updated field description.', 'field edit rolled back');

  // An empty request is refused.
  const empty = await send(base, '/api/ai/apply', 'POST', {});
  assert.equal(empty.status, 400);
});
