import { db, getState, tx, HttpError, fieldShare } from './db.js';

/*
 * One file in, one file out.
 *
 * The export is a plain JSON picture of one account: fields, tasks, steps,
 * notes and dependency links. The import writes those rows back, and leaves
 * anything that is already there alone. It goes through the same tables as a
 * normal write, so the sync triggers record every imported field and task and
 * the other devices learn about them on their next pull.
 */

const APP = 'Mr. TaskField';
const FORMAT = 1;
const MAX_ROWS = 5000;

export function exportBackup() {
  return {
    app: APP,
    format: FORMAT,
    exportedAt: new Date().toISOString(),
    ...getState(),
  };
}

/** The SQLite file this server reads and writes, for the note in Settings. */
export function backupFile() {
  return db.file;
}

const text = (value) => (value === undefined || value === null || value === '' ? null : String(value));
const whole = (value) => (value === undefined || value === null || value === '' || !Number.isFinite(Number(value)) ? null : Math.round(Number(value)));
const stamp = (value) => {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : new Date().toISOString();
};

export function importBackup(raw, userId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'That file is not a backup');
  }
  const fields = Array.isArray(raw.fields) ? raw.fields : [];
  const tasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  if (!fields.length && !tasks.length) {
    throw new HttpError(400, 'That file has no fields or tasks to import');
  }
  if (fields.length + tasks.length > MAX_ROWS) {
    throw new HttpError(413, 'That backup is too large to import');
  }

  return tx(() => {
    const counts = { fields: 0, tasks: 0, steps: 0, notes: 0, links: 0, skipped: 0 };
    const seenField = new Set();
    const seenTask = new Set();

    const hasField = db.prepare('SELECT 1 FROM fields WHERE id = ?');
    const hasTask = db.prepare('SELECT 1 FROM tasks WHERE id = ?');
    const ownField = db.prepare('SELECT 1 FROM fields WHERE id = ? AND user_id = ?');
    const ownTask = db.prepare('SELECT 1 FROM tasks WHERE id = ? AND user_id = ?');

    const insertField = db.prepare(`INSERT INTO fields (id, user_id, name, description, color, priority_urgency, created_at, updated_at, rev)
      VALUES (?,?,?,?,?,?,?,?,?)`);
    const insertTask = db.prepare(`INSERT INTO tasks (id, user_id, field_id, title, description, urgency, value, interest,
      influence, goal_horizon, duration, duration_source, completed_at, series_id, repeat_frequency, repeat_interval,
      due_at, reminder_mode, reminder_at, reminded_at, skipped_at, resume_due_at, created_at, updated_at, rev)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const insertStep = db.prepare(`INSERT INTO task_steps (id, task_id, position, title, estimated_minutes, done)
      VALUES (?,?,?,?,?,?)`);
    const insertLink = db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?,?)');
    const insertNote = db.prepare(`INSERT INTO task_notes (id, task_id, body, created_at, promoted_task_id, promoted_step_id, refined_at)
      VALUES (?,?,?,?,?,?,?)`);

    for (const f of fields) {
      const id = text(f?.id);
      const name = text(f?.name);
      if (!id || !name || hasField.get(id)) { counts.skipped += 1; continue; }
      const created = stamp(f.createdAt);
      insertField.run(id, userId, name, text(f.description), text(f.color),
        fieldShare(f.priorityUrgency), created, stamp(f.updatedAt ?? f.createdAt), 1);
      seenField.add(id);
      counts.fields += 1;
    }

    for (const t of tasks) {
      const id = text(t?.id);
      const fieldId = text(t?.fieldId);
      const title = text(t?.title);
      if (!id || !fieldId || !title || hasTask.get(id)) { counts.skipped += 1; continue; }
      if (!seenField.has(fieldId) && !ownField.get(fieldId, userId)) { counts.skipped += 1; continue; }
      insertTask.run(
        id, userId, fieldId, title, text(t.description),
        whole(t.urgency), whole(t.value), whole(t.interest), whole(t.influence),
        text(t.goalHorizon) || 'short_term', whole(t.duration), text(t.durationSource) || 'manual',
        t.completedAt ? stamp(t.completedAt) : null, text(t.seriesId),
        text(t.repeatFrequency) || 'none', whole(t.repeatInterval) ?? 1,
        t.dueAt ? stamp(t.dueAt) : null, text(t.reminderMode) || 'off',
        t.reminderAt ? stamp(t.reminderAt) : null, t.remindedAt ? stamp(t.remindedAt) : null,
        t.skippedAt ? stamp(t.skippedAt) : null, t.resumeDueAt ? stamp(t.resumeDueAt) : null,
        stamp(t.createdAt), stamp(t.updatedAt ?? t.createdAt), 1,
      );
      seenTask.add(id);
      counts.tasks += 1;
    }

    const known = (taskId) => seenTask.has(taskId) || !!ownTask.get(taskId, userId);

    for (const s of Array.isArray(raw.steps) ? raw.steps : []) {
      const id = text(s?.id);
      const taskId = text(s?.taskId);
      const title = text(s?.title);
      if (!id || !taskId || !title || !known(taskId)) continue;
      try {
        insertStep.run(id, taskId, whole(s.position) ?? 0, title, whole(s.estimatedMinutes), s.done ? 1 : 0);
        counts.steps += 1;
      } catch { /* a step id that is already taken is skipped, not a failed import */ }
    }

    for (const d of Array.isArray(raw.deps) ? raw.deps : []) {
      const taskId = text(d?.taskId);
      const dep = text(d?.dependsOnTaskId);
      if (!taskId || !dep || taskId === dep || !known(taskId) || !known(dep)) continue;
      const before = db.prepare('SELECT 1 FROM task_dependencies WHERE task_id = ? AND depends_on_task_id = ?').get(taskId, dep);
      insertLink.run(taskId, dep);
      if (!before) counts.links += 1;
    }

    for (const n of Array.isArray(raw.notes) ? raw.notes : []) {
      const id = text(n?.id);
      const taskId = text(n?.taskId);
      const body = text(n?.body);
      if (!id || !taskId || !body || !known(taskId)) continue;
      try {
        insertNote.run(id, taskId, body, stamp(n.createdAt), text(n.promotedTaskId), text(n.promotedStepId),
          n.refinedAt ? stamp(n.refinedAt) : null);
        counts.notes += 1;
      } catch { /* a note id that is already taken is skipped */ }
    }

    return counts;
  });
}
