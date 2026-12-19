import { db, getState, tx, HttpError, fieldShare, fieldEmoji } from './db.js';
import { bumpDataEpoch } from './sync.js';

/*
 * One file in, one file out.
 *
 * The export is a plain JSON picture of one account: fields, tasks, steps,
 * notes and dependency links. The default import writes those rows back, and
 * leaves anything that is already there alone. Replace mode hides the current
 * rows with tombstones first, then puts the backup rows in their place, so a
 * deleted task or an older version can come back on every device.
 */

const APP = 'Mr. TaskField';
const FORMAT = 1;
const MAX_ROWS = 5000;

export function exportBackup() {
  const state = getState();
  return {
    app: APP,
    format: FORMAT,
    exportedAt: new Date().toISOString(),
    // Public share links belong to this server, so they stay out of backups.
    ...state,
    fields: state.fields.map(({ shareToken, ...field }) => field),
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

export function importBackup(raw, userId, { replace = false } = {}) {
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

    const insertField = db.prepare(`INSERT INTO fields (id, user_id, name, description, color, emoji, priority_urgency, created_at, updated_at, rev)
      VALUES (?,?,?,?,?,?,?,?,?,?)`);
    const insertTask = db.prepare(`INSERT INTO tasks (id, user_id, field_id, title, description, urgency, value, interest,
      influence, goal_horizon, duration, duration_source, completed_at, series_id, repeat_frequency, repeat_interval,
      due_at, reminder_mode, reminder_at, reminded_at, skipped_at, resume_due_at, created_at, updated_at, rev)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    const insertStep = db.prepare(`INSERT INTO task_steps (id, task_id, position, title, estimated_minutes, done)
      VALUES (?,?,?,?,?,?)`);
    const insertLink = db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?,?)');
    const insertNote = db.prepare(`INSERT INTO task_notes (id, task_id, body, created_at, promoted_task_id, promoted_step_id, refined_at)
      VALUES (?,?,?,?,?,?,?)`);

    if (replace) {
      // Hide every live row with tombstones first, so other devices remove them on
      // their next pull. Backup rows with the same id are then revived below.
      bumpDataEpoch(userId);
      const gone = new Date().toISOString();
      db.prepare('UPDATE tasks SET deleted_at = ?, updated_at = ?, rev = rev + 1 WHERE user_id = ? AND deleted_at IS NULL')
        .run(gone, gone, userId);
      db.prepare('UPDATE fields SET share_token = NULL, deleted_at = ?, updated_at = ?, rev = rev + 1 WHERE user_id = ? AND deleted_at IS NULL')
        .run(gone, gone, userId);
      // Viewer access belongs to this server's fields, not to the backup.
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'field_viewers'").get()) {
        db.prepare('DELETE FROM field_viewers WHERE field_id IN (SELECT id FROM fields WHERE user_id = ?)').run(userId);
      }
      db.prepare('DELETE FROM task_steps WHERE task_id IN (SELECT id FROM tasks WHERE user_id = ?)').run(userId);
      db.prepare('DELETE FROM task_notes WHERE task_id IN (SELECT id FROM tasks WHERE user_id = ?)').run(userId);
      db.prepare(`DELETE FROM task_dependencies
        WHERE task_id IN (SELECT id FROM tasks WHERE user_id = ?)
           OR depends_on_task_id IN (SELECT id FROM tasks WHERE user_id = ?)`).run(userId, userId);
    }

    const updateField = replace
      ? db.prepare(`UPDATE fields SET name = ?, description = ?, color = ?, emoji = ?, priority_urgency = ?, created_at = ?, updated_at = ?, deleted_at = NULL, share_token = NULL, rev = rev + 1
          WHERE id = ? AND user_id = ?`)
      : null;
    const updateTask = replace
      ? db.prepare(`UPDATE tasks SET field_id = ?, title = ?, description = ?, urgency = ?, value = ?, interest = ?, influence = ?,
          goal_horizon = ?, duration = ?, duration_source = ?, completed_at = ?, series_id = ?, repeat_frequency = ?, repeat_interval = ?,
          due_at = ?, reminder_mode = ?, reminder_at = ?, reminded_at = ?, skipped_at = ?, resume_due_at = ?, created_at = ?, updated_at = ?,
          deleted_at = NULL, rev = rev + 1 WHERE id = ? AND user_id = ?`)
      : null;
    const anyField = replace ? db.prepare('SELECT user_id FROM fields WHERE id = ?') : null;
    const anyTask = replace ? db.prepare('SELECT user_id FROM tasks WHERE id = ?') : null;

    for (const f of fields) {
      const id = text(f?.id);
      const name = text(f?.name);
      if (!id || !name) { counts.skipped += 1; continue; }
      const existing = replace ? anyField.get(id) : null;
      if (existing && existing.user_id !== userId) { counts.skipped += 1; continue; }
      if (!replace && hasField.get(id)) { counts.skipped += 1; continue; }
      const created = stamp(f.createdAt);
      const args = [name, text(f.description), text(f.color), fieldEmoji(f.emoji), fieldShare(f.priorityUrgency),
        created, stamp(f.updatedAt ?? f.createdAt)];
      if (replace && existing) updateField.run(...args, id, userId);
      else insertField.run(id, userId, ...args, 1);
      seenField.add(id);
      counts.fields += 1;
    }

    for (const t of tasks) {
      const id = text(t?.id);
      const fieldId = text(t?.fieldId);
      const title = text(t?.title);
      if (!id || !fieldId || !title) { counts.skipped += 1; continue; }
      const existing = replace ? anyTask.get(id) : null;
      if (existing && existing.user_id !== userId) { counts.skipped += 1; continue; }
      if (!replace && hasTask.get(id)) { counts.skipped += 1; continue; }
      if (!seenField.has(fieldId) && (replace || !ownField.get(fieldId, userId))) { counts.skipped += 1; continue; }
      const args = [
        fieldId, title, text(t.description),
        whole(t.urgency), whole(t.value), whole(t.interest), whole(t.influence),
        text(t.goalHorizon) || 'short_term', whole(t.duration), text(t.durationSource) || 'manual',
        t.completedAt ? stamp(t.completedAt) : null, text(t.seriesId),
        text(t.repeatFrequency) || 'none', whole(t.repeatInterval) ?? 1,
        t.dueAt ? stamp(t.dueAt) : null, text(t.reminderMode) || 'off',
        t.reminderAt ? stamp(t.reminderAt) : null, t.remindedAt ? stamp(t.remindedAt) : null,
        t.skippedAt ? stamp(t.skippedAt) : null, t.resumeDueAt ? stamp(t.resumeDueAt) : null,
        stamp(t.createdAt), stamp(t.updatedAt ?? t.createdAt),
      ];
      if (replace && existing) updateTask.run(...args, id, userId);
      else insertTask.run(id, userId, ...args, 1);
      seenTask.add(id);
      counts.tasks += 1;
    }

    // Replace wipes rows before it writes. If the backup has no row this account
    // can use, stop here. The transaction rolls the wipe back.
    if (replace && !counts.fields && !counts.tasks) {
      throw new HttpError(400, 'That file has no valid fields or tasks to import');
    }

    const known = replace
      ? (taskId) => seenTask.has(taskId)
      : (taskId) => seenTask.has(taskId) || !!ownTask.get(taskId, userId);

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
