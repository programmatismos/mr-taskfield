import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE_PROVIDER = pathToFileURL(path.join(ROOT, 'tests', 'fixtures', 'fake-ai-provider.mjs')).href;

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startServer() {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-ai-browser-'));
  const replyFile = path.join(dataDir, 'fake-reply.json');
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
      KEY_ENCRYPTION_SECRET: 'test-key-secret-for-browser-ai',
      FAKE_AI_REPLY_FILE: replyFile,
      NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --import=${FAKE_PROVIDER}`.trim(),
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
    replyFile,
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

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  expect(res.status, JSON.stringify(data)).toBe(expectedStatus);
  return data;
}

const post = (base, urlPath, body) => fetch(`${base}${urlPath}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('Ask AI previews and applies ticked task, note and field changes', async ({ page }) => {
  const server = await startServer();
  try {
    // Local mode with our own fields and two tasks.
    const fieldState = await json(await post(server.base, '/api/fields', {
      name: 'Reviews',
      description: 'Old field description',
    }));
    const field = fieldState.fields.find((f) => f.name === 'Reviews');
    const adminField = (await json(await post(server.base, '/api/fields', {
      name: 'Admin',
      description: 'Old admin description',
    }))).fields.find((f) => f.name === 'Admin');
    const created = await json(await post(server.base, '/api/tasks', {
      fieldId: field.id,
      title: 'Grade two live performances',
      urgency: 3,
      steps: [
        { title: 'Grade first performance', estimatedMinutes: 45 },
        { title: 'Grade second performance', estimatedMinutes: 45 },
      ],
    }));
    const review = created.tasks.find((t) => t.title === 'Grade two live performances');
    const book = (await json(await post(server.base, '/api/tasks', {
      fieldId: field.id,
      title: 'Book the room',
    }))).tasks.find((t) => t.title === 'Book the room');
    const noted = await json(await post(server.base, `/api/tasks/${review.id}/notes`, {
      body: 'Old note to remove',
    }));
    const oldNote = noted.notes.find((n) => n.taskId === review.id && n.body === 'Old note to remove');

    // The app needs a saved provider key before Ask AI opens.
    await json(await post(server.base, '/api/keys', {
      provider: 'openai',
      label: 'Fake provider',
      key: 'sk-test-12345678',
      model: 'gpt-4o-mini',
    }));

    // The fake provider reply, with the real task and field ids of this run.
    await writeFile(server.replyFile, JSON.stringify({
      answer: 'I updated the review task and added a task to collect feedback.',
      picks: [{ id: review.id, why: 'It is due soon' }],
      edits: [
        {
          id: review.id,
          why: 'Raise urgency and add the grading steps',
          title: 'Grade two live performances (final)',
          urgency: 9,
          steps: [
            { title: 'Grade first performance', estimatedMinutes: 45, done: true },
            { title: 'Grade second performance', estimatedMinutes: 50 },
          ],
        },
        { id: book.id, why: 'Give it a due date', dueAt: '2027-01-15T10:00' },
      ],
      creates: [
        {
          fieldId: field.id,
          title: 'Collect feedback',
          description: 'Ask the team for notes.',
          urgency: 7,
          goalHorizon: 'short_term',
          steps: [
            { title: 'Send form', estimatedMinutes: 10 },
            { title: 'Read answers' },
          ],
        },
        { fieldId: field.id, title: 'Book follow-up meeting', goalHorizon: 'short_term' },
      ],
      notes: [
        { taskId: review.id, why: 'Capture peer feedback', body: 'Ask for peer feedback.' },
        { taskId: book.id, why: 'Extra note', body: 'Second note not added.' },
      ],
      noteDeletes: [{ id: oldNote.id, why: 'Outdated note' }],
      fieldEdits: [
        { id: field.id, why: 'Clearer field text', name: 'Reviews', description: 'Updated field description.' },
        { id: adminField.id, why: 'Rename admin field', name: 'Changed admin' },
      ],
    }));

    await page.goto(`${server.base}/#/all`);
    await page.locator('[data-action="ai-ask"]').first().click();
    const dialog = page.getByRole('dialog', { name: 'Ask AI what to work on' });
    await expect(dialog).toBeVisible();
    await dialog.locator('#ai-ask-text').fill('Update the review task, change its notes, update the Reviews field and add a task to collect feedback');
    await dialog.locator('[data-ai-ask]').click();

    const result = dialog.locator('#ai-ask-result');
    await expect(result).toBeVisible();
    await expect(result).toContainText('I updated the review task and added a task to collect feedback.');

    // Existing task edits in the preview.
    const reviewEdit = result.locator(`[data-edit="${review.id}"]`);
    await expect(reviewEdit).toBeChecked();
    await expect(result).toContainText('Title Grade two live performances → Grade two live performances (final)');
    await expect(result).toContainText('Urgency 3 → 9');
    await expect(result).toContainText('Steps: ✓ Grade first performance (45 min) · Grade second performance (50 min)');
    const bookEdit = result.locator(`[data-edit="${book.id}"]`);
    await expect(bookEdit).toBeChecked();
    await expect(result).toContainText('Due no date →');

    // New task suggestions in the preview.
    const createFeedback = result.locator('[data-create="0"]');
    const createMeeting = result.locator('[data-create="1"]');
    await expect(createFeedback).toBeChecked();
    await expect(createMeeting).toBeChecked();
    await expect(result).toContainText('New task in Reviews: Collect feedback');
    await expect(result).toContainText('Ask the team for notes.');
    await expect(result).toContainText('Steps: Send form (10 min) · Read answers');
    await expect(result).toContainText('New task in Reviews: Book follow-up meeting');

    // Note changes in the preview.
    const noteAddReview = result.locator('[data-note-add="0"]');
    const noteAddBook = result.locator('[data-note-add="1"]');
    const noteDelete = result.locator(`[data-note-delete-ai="${oldNote.id}"]`);
    await expect(noteAddReview).toBeChecked();
    await expect(noteAddBook).toBeChecked();
    await expect(noteDelete).toBeChecked();
    await expect(result).toContainText('New note on Grade two live performances');
    await expect(result).toContainText('Ask for peer feedback.');
    await expect(result).toContainText('New note on Book the room');
    await expect(result).toContainText('Second note not added.');
    await expect(result).toContainText('Remove note from Grade two live performances');
    await expect(result).toContainText('Old note to remove');

    // Field changes in the preview.
    const fieldEdit = result.locator(`[data-field-edit="${field.id}"]`);
    const adminEdit = result.locator(`[data-field-edit="${adminField.id}"]`);
    await expect(fieldEdit).toBeChecked();
    await expect(adminEdit).toBeChecked();
    await expect(result).toContainText('Field Reviews');
    await expect(result).toContainText('Description: Updated field description.');
    await expect(result).toContainText('Field Admin');
    await expect(result).toContainText('Name Admin → Changed admin');

    // Keep the review edit, note add/delete, Reviews field edit and feedback task.
    // Drop the due-date edit, second note, admin field edit and meeting task.
    await bookEdit.uncheck();
    await createMeeting.uncheck();
    await noteAddBook.uncheck();
    await adminEdit.uncheck();
    const writes = [];
    page.on('request', (req) => {
      const url = new URL(req.url());
      if (req.method() !== 'GET' && url.pathname.startsWith('/api/') && !url.pathname.endsWith('/api/ai/draft')) {
        writes.push(`${req.method()} ${url.pathname}`);
      }
    });
    await dialog.locator('[data-ai-apply-edits]').click();

    // The dialog asks again after saving, so the preview comes back.
    await expect(result).toBeVisible();
    await expect(dialog.locator('[data-ai-apply-edits]')).toBeVisible();
    expect(writes).toEqual(['POST /api/ai/apply']);

    // Check what reached the server.
    const state = await json(await fetch(`${server.base}/api/state`));
    const savedReview = state.tasks.find((t) => t.id === review.id);
    expect(savedReview.title).toBe('Grade two live performances (final)');
    expect(savedReview.urgency).toBe(9);
    expect(savedReview.completedAt).toBeNull();
    const savedSteps = state.steps.filter((s) => s.taskId === review.id).sort((a, b) => a.position - b.position);
    expect(savedSteps.map((s) => [s.title, s.estimatedMinutes, s.done])).toEqual([
      ['Grade first performance', 45, true],
      ['Grade second performance', 50, false],
    ]);

    const savedBook = state.tasks.find((t) => t.id === book.id);
    expect(savedBook.dueAt).toBeNull();

    const feedback = state.tasks.find((t) => t.title === 'Collect feedback');
    expect(feedback).toBeTruthy();
    expect(feedback.fieldId).toBe(field.id);
    expect(feedback.urgency).toBe(7);
    expect(feedback.description).toBe('Ask the team for notes.');
    expect(feedback.completedAt).toBeNull();
    const feedbackSteps = state.steps.filter((s) => s.taskId === feedback.id).sort((a, b) => a.position - b.position);
    expect(feedbackSteps.map((s) => [s.title, s.estimatedMinutes, s.done])).toEqual([
      ['Send form', 10, false],
      ['Read answers', null, false],
    ]);

    expect(state.tasks.some((t) => t.title === 'Book follow-up meeting')).toBe(false);

    const reviewNotes = state.notes.filter((n) => n.taskId === review.id);
    expect(reviewNotes.map((n) => n.body)).toEqual(['Ask for peer feedback.']);
    expect(state.notes.some((n) => n.body === 'Second note not added.')).toBe(false);
    expect(state.notes.some((n) => n.id === oldNote.id)).toBe(false);

    const savedField = state.fields.find((f) => f.id === field.id);
    expect(savedField.name).toBe('Reviews');
    expect(savedField.description).toBe('Updated field description.');
    const savedAdmin = state.fields.find((f) => f.id === adminField.id);
    expect(savedAdmin.name).toBe('Admin');
    expect(savedAdmin.description).toBe('Old admin description');

    // Close the dialog and check the list shows the saved task.
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText('Collect feedback', { exact: true })).toBeVisible();
    await expect(page.getByText('Grade two live performances (final)', { exact: true })).toBeVisible();
  } finally {
    await server.stop();
  }
});
