import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('Ask AI keeps only valid task edits, step changes and new tasks', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mtf-ai-'));
  process.env.DATA_DIR = dir;
  process.env.KEY_ENCRYPTION_SECRET = 'test-key-secret-for-ai';
  const { addKey } = await import('../keys.js');
  const { draftFor } = await import('../ai.js');
  const { closeDb } = await import('../db.js');
  addKey('usr-test', { provider: 'openai', label: '', key: 'sk-test-12345678', model: 'gpt-4o-mini' });

  const realFetch = globalThis.fetch;
  let sent = null;
  globalThis.fetch = async (url, opts) => {
    sent = JSON.parse(opts.body);
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: {
            content: JSON.stringify({
              answer: 'I added the review task and updated the first one.',
              picks: [{ id: 'tsk-1', why: 'It is due soon' }, { id: 'tsk-made-up', why: 'ghost' }],
              edits: [
                {
                  id: 'tsk-1',
                  why: 'Add steps',
                  title: 'Grade two live performances',
                  urgency: 8,
                  urgencyBogus: 3,
                  duration: 90,
                  steps: [
                    { title: 'Grade first performance', estimatedMinutes: 45, done: true },
                    { title: 'Grade second performance', estimatedMinutes: 45 },
                  ],
                  dependsOn: ['tsk-2', 'tsk-1', 'tsk-made-up'],
                },
                { id: 'tsk-made-up', title: 'Not allowed' },
                { id: 'tsk-1', urgency: 4 },
              ],
              creates: [
                {
                  fieldId: 'fld-1',
                  title: 'Collect feedback',
                  description: 'Ask the team for notes.',
                  urgency: 7,
                  value: 6,
                  goalHorizon: 'short_term',
                  steps: [{ title: 'Send form', estimatedMinutes: 10, done: true }, { title: 'Read answers' }],
                },
                { fieldId: 'fld-made-up', title: 'Wrong field' },
                { fieldId: 'fld-1', title: '' },
              ],
              notes: [
                { taskId: 'tsk-1', why: 'Capture feedback', body: 'Ask for peer feedback.' },
                { taskId: 'tsk-1', why: 'Duplicate', body: 'Ask for peer feedback.' },
                { taskId: 'tsk-made-up', why: 'Bad task', body: 'Not allowed' },
                { taskId: 'tsk-2', why: 'Empty', body: '   ' },
              ],
              noteDeletes: [
                { id: 'note-1', why: 'Outdated note' },
                { id: 'note-made-up', why: 'Bad note' },
                { id: 'note-1', why: 'Duplicate' },
              ],
              fieldEdits: [
                { id: 'fld-1', why: 'Clearer name', name: 'Work reviews', description: 'Reviews and grading.' },
                { id: 'fld-made-up', why: 'Bad field', name: 'Nope' },
                { id: 'fld-1', why: 'Duplicate', name: 'Ignored' },
              ],
            }),
          },
        }],
      }),
    };
  };
  t.after(async () => {
    globalThis.fetch = realFetch;
    try { closeDb(); } catch { /* already closed */ }
    await rm(dir, { recursive: true, force: true });
  });

  const result = await draftFor('usr-test', {
    kind: 'next',
    prompt: 'Add a task to collect feedback and add steps to the review task',
    tasks: [
      {
        id: 'tsk-1',
        title: 'Grade two live performances',
        field: 'Work',
        description: 'Annual review',
        steps: [{ title: 'Grade first performance', done: false }, { title: 'Grade second performance', done: true }],
        notes: [{ id: 'note-1', body: 'Old note to remove' }],
      },
      { id: 'tsk-2', title: 'Book the room' },
    ],
    fields: [{ id: 'fld-1', name: 'Work', description: 'Old description' }],
  });

  const { draft } = result;
  assert.equal(draft.edits.length, 1, 'one edit per known task');
  const edit = draft.edits[0];
  assert.equal(edit.id, 'tsk-1');
  assert.equal(edit.title, 'Grade two live performances');
  assert.equal(edit.urgency, 8);
  assert.equal(edit.urgencyBogus, undefined);
  assert.equal(edit.duration, 90);
  assert.deepEqual(edit.dependsOn, ['tsk-2'], 'only known other tasks stay as blockers');
  assert.deepEqual(edit.steps, [
    { title: 'Grade first performance', estimatedMinutes: 45, done: true },
    { title: 'Grade second performance', estimatedMinutes: 45 },
  ], 'done stays only when the model sets it');

  assert.equal(draft.creates.length, 1, 'only tasks for a known field stay');
  const create = draft.creates[0];
  assert.equal(create.fieldId, 'fld-1');
  assert.equal(create.title, 'Collect feedback');
  assert.equal(create.urgency, 7);
  assert.equal(create.goalHorizon, 'short_term');
  assert.deepEqual(create.steps, [
    { title: 'Send form', estimatedMinutes: 10 },
    { title: 'Read answers' },
  ], 'new task steps never start done');

  assert.equal(draft.picks.length, 1);

  assert.deepEqual(draft.notes, [{ taskId: 'tsk-1', body: 'Ask for peer feedback.', why: 'Capture feedback' }]);
  assert.deepEqual(draft.noteDeletes, [{ id: 'note-1', why: 'Outdated note' }]);
  assert.deepEqual(draft.fieldEdits, [
    { id: 'fld-1', why: 'Clearer name', name: 'Work reviews', description: 'Reviews and grading.' },
  ]);

  const userPrompt = sent.messages[1].content;
  assert.match(userPrompt, /Fields:/);
  assert.match(userPrompt, /- fld-1: Work — description: Old description/);
  assert.match(userPrompt, /\[done\] Grade second performance/);
  assert.match(userPrompt, /description: Annual review/);
  assert.match(userPrompt, /notes: note-1: Old note to remove/);
});
