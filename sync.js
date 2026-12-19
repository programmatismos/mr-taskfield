/*
 * The sync read path: a change log fed by triggers, and a pull that returns full
 * row snapshots since a cursor.
 *
 * The task rules in db.js are untouched. Triggers are used rather than application
 * logging because every write already goes through `fields` or `tasks` — including
 * child edits, which bump their task's rev — so no future mutation can forget to
 * record itself.
 */
import {
  db, HttpError, tx,
  createField, updateField, deleteField,
  createTask, updateTask, deleteTask, completeTask, reopenTask,
  addNote, deleteNote,
} from './db.js';
import { releaseStaleDevices, staleDeviceCutoff } from './auth.js';

db.exec(`
CREATE TABLE IF NOT EXISTS sync_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  kind TEXT NOT NULL,
  at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_changes_user_seq ON sync_changes(user_id, seq);

CREATE TABLE IF NOT EXISTS sync_row_devices (
  user_id TEXT NOT NULL,
  entity TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  device_id TEXT,
  at TEXT NOT NULL,
  PRIMARY KEY (user_id, entity, entity_id, rev)
);

-- Bumped by a full backup replace. Devices stamp queued rows with the epoch they
-- last saw, so rows made before a replace are dropped instead of coming back.
CREATE TABLE IF NOT EXISTS user_data_epochs (
  user_id TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL DEFAULT 0,
  replaced_at TEXT
);

CREATE TRIGGER IF NOT EXISTS trg_fields_change_insert AFTER INSERT ON fields BEGIN
  INSERT INTO sync_changes (user_id, entity, entity_id, rev, kind, at)
  VALUES (NEW.user_id, 'field', NEW.id, NEW.rev,
          CASE WHEN NEW.deleted_at IS NULL THEN 'put' ELSE 'delete' END,
          COALESCE(NEW.updated_at, NEW.created_at));
END;

CREATE TRIGGER IF NOT EXISTS trg_fields_change_update AFTER UPDATE ON fields BEGIN
  INSERT INTO sync_changes (user_id, entity, entity_id, rev, kind, at)
  VALUES (NEW.user_id, 'field', NEW.id, NEW.rev,
          CASE WHEN NEW.deleted_at IS NULL THEN 'put' ELSE 'delete' END,
          COALESCE(NEW.updated_at, NEW.created_at));
END;

CREATE TRIGGER IF NOT EXISTS trg_tasks_change_insert AFTER INSERT ON tasks BEGIN
  INSERT INTO sync_changes (user_id, entity, entity_id, rev, kind, at)
  VALUES (NEW.user_id, 'task', NEW.id, NEW.rev,
          CASE WHEN NEW.deleted_at IS NULL THEN 'put' ELSE 'delete' END,
          NEW.updated_at);
END;

CREATE TRIGGER IF NOT EXISTS trg_tasks_change_update AFTER UPDATE ON tasks BEGIN
  INSERT INTO sync_changes (user_id, entity, entity_id, rev, kind, at)
  VALUES (NEW.user_id, 'task', NEW.id, NEW.rev,
          CASE WHEN NEW.deleted_at IS NULL THEN 'put' ELSE 'delete' END,
          NEW.updated_at);
END;

`);

const camelTask = (r) => ({
  id: r.id,
  fieldId: r.field_id,
  title: r.title,
  description: r.description,
  urgency: r.urgency,
  value: r.value,
  interest: r.interest,
  influence: r.influence,
  goalHorizon: r.goal_horizon,
  duration: r.duration,
  durationSource: r.duration_source,
  completedAt: r.completed_at,
  seriesId: r.series_id,
  repeatFrequency: r.repeat_frequency,
  repeatInterval: r.repeat_interval,
  dueAt: r.due_at,
  reminderMode: r.reminder_mode,
  reminderAt: r.reminder_at,
  remindedAt: r.reminded_at,
  skippedAt: r.skipped_at,
  resumeDueAt: r.resume_due_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  rev: r.rev ?? 0,
});

const camelField = (r) => ({
  id: r.id, name: r.name, description: r.description, color: r.color, emoji: r.emoji ?? null,
  priorityUrgency: r.priority_urgency ?? null, shareToken: r.share_token ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at, rev: r.rev ?? 0,
});

const placeholders = (n) => new Array(n).fill('?').join(',');

/** How many times this user's data was replaced. Devices learn it from pull. */
export function dataEpochFor(userId) {
  return db.prepare('SELECT epoch FROM user_data_epochs WHERE user_id = ?').get(userId)?.epoch ?? 0;
}

/** Records a full replace. Called inside the replace transaction. */
export function bumpDataEpoch(userId) {
  const stamp = now();
  db.prepare(`INSERT INTO user_data_epochs (user_id, epoch, replaced_at) VALUES (?, 1, ?)
    ON CONFLICT(user_id) DO UPDATE SET epoch = epoch + 1, replaced_at = excluded.replaced_at`)
    .run(userId, stamp);
  return dataEpochFor(userId);
}

/**
 * Everything this user changed after `cursor`, as full snapshots. Tombstones come
 * back as `{ id, rev, deleted: true }` so a client removes rows rather than
 * resurrecting them.
 */
export function pullChanges({ userId, deviceId = null, cursor = null, limit = 200 }) {
  const stored = deviceId
    ? db.prepare('SELECT cursor FROM devices WHERE id = ? AND user_id = ?').get(deviceId, userId)
    : null;
  const from = Number.isFinite(cursor) ? Math.max(0, cursor) : (stored?.cursor ?? 0);
  const take = Math.min(500, Math.max(1, Math.floor(limit)));

  // One extra row tells us whether another page is waiting.
  const rows = db.prepare(`SELECT seq, entity, entity_id, rev, kind FROM sync_changes
    WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?`).all(userId, from, take + 1);
  const hasMore = rows.length > take;
  const page = rows.slice(0, take);

  // Collapse to the newest change per row: a client only needs the final state.
  const latest = new Map();
  for (const change of page) latest.set(`${change.entity}:${change.entity_id}`, change);

  const fieldChanges = [...latest.values()].filter((c) => c.entity === 'field');
  const taskChanges = [...latest.values()].filter((c) => c.entity === 'task');

  const fields = hydrateFields(userId, fieldChanges);
  const tasks = hydrateTasks(userId, taskChanges);

  // Read-only, deliberately: the feed position belongs to the device and is only
  // recorded when it acknowledges on push. A page that was fetched but never
  // applied is therefore sent again rather than skipped.
  const nextCursor = page.length ? page[page.length - 1].seq : from;

  return { cursor: nextCursor, hasMore, epoch: dataEpochFor(userId), fields, tasks };
}

function hydrateFields(userId, changes) {
  if (!changes.length) return [];
  const ids = changes.map((c) => c.entity_id);
  const rows = db.prepare(`SELECT * FROM fields WHERE user_id = ? AND id IN (${placeholders(ids.length)})`)
    .all(userId, ...ids);
  const byId = new Map(rows.map((r) => [r.id, r]));

  return changes.map((change) => {
    const row = byId.get(change.entity_id);
    if (!row || row.deleted_at) return { id: change.entity_id, rev: change.rev, deleted: true };
    return { ...camelField(row), deleted: false };
  });
}

function hydrateTasks(userId, changes) {
  if (!changes.length) return [];
  const live = changes.filter((c) => c.kind !== 'delete');
  const ids = live.map((c) => c.entity_id);

  const taskRows = ids.length
    ? db.prepare(`SELECT * FROM tasks WHERE user_id = ? AND id IN (${placeholders(ids.length)})`).all(userId, ...ids)
    : [];
  const byId = new Map(taskRows.map((r) => [r.id, r]));

  const children = (sql) => (ids.length
    ? db.prepare(`${sql} AND task_id IN (${placeholders(ids.length)})`).all(userId, ...ids)
    : []);
  const steps = children(`SELECT s.* FROM task_steps s JOIN tasks t ON t.id = s.task_id
    WHERE t.user_id = ?`);
  const deps = children(`SELECT d.* FROM task_dependencies d JOIN tasks t ON t.id = d.task_id
    WHERE t.user_id = ?`);
  const notes = children(`SELECT n.* FROM task_notes n JOIN tasks t ON t.id = n.task_id
    WHERE t.user_id = ?`);

  const stepsBy = group(steps, (s) => s.task_id);
  const depsBy = group(deps, (d) => d.task_id);
  const notesBy = group(notes, (n) => n.task_id);

  return changes.map((change) => {
    const row = byId.get(change.entity_id);
    if (change.kind === 'delete' || !row || row.deleted_at) {
      return { id: change.entity_id, rev: change.rev, deleted: true };
    }
    return {
      ...camelTask(row),
      deleted: false,
      steps: (stepsBy.get(row.id) || []).sort((a, b) => a.position - b.position).map((s) => ({
        id: s.id, position: s.position, title: s.title,
        estimatedMinutes: s.estimated_minutes, done: !!s.done,
      })),
      dependsOn: (depsBy.get(row.id) || []).map((d) => d.depends_on_task_id),
      notes: (notesBy.get(row.id) || []).map((n) => ({
        id: n.id, body: n.body, createdAt: n.created_at,
        promotedTaskId: n.promoted_task_id, promotedStepId: n.promoted_step_id, refinedAt: n.refined_at,
      })),
    };
  });
}

function group(rows, key) {
  const map = new Map();
  for (const row of rows) {
    const k = key(row);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(row);
  }
  return map;
}

/**
 * Records how far a device says it has applied the feed. Called from the push
 * path, never from pull. The cursor only moves forward.
 */
export function acknowledgeDeviceCursor({ userId, deviceId, cursor }) {
  if (!deviceId || !Number.isFinite(cursor)) return false;
  const target = Math.max(0, Math.floor(cursor));
  const res = db.prepare('UPDATE devices SET cursor = ? WHERE id = ? AND user_id = ? AND cursor < ?')
    .run(target, deviceId, userId, target);
  return res.changes > 0;
}

/**
 * The lowest cursor this user's devices still need. Nothing at or below it can be
 * purged. Only live devices count: a revoked one is signed out and can never pull
 * again, so its last cursor must not pin the floor — a device revoked for seats after
 * a downgrade would otherwise keep the whole log alive for good.
 *
 * A device nobody has used for 90 days counts as gone for the same reason, and is
 * excluded even before it has been released: a laptop left in a drawer must not hold
 * the log open for a session that expired weeks ago.
 *
 * A live device with no recorded cursor (never synced, or newly added) pulls the feed
 * from 0, so the floor stays 0 and nothing is purged at all.
 */
export function purgeFloor(userId) {
  const row = db.prepare(`SELECT MIN(cursor) AS floor, COUNT(*) AS devices FROM devices
    WHERE user_id = ? AND revoked_at IS NULL AND COALESCE(last_seen_at, created_at) >= ?`)
    .get(userId, staleDeviceCutoff());
  if (!row.devices) return 0;
  return Math.max(0, row.floor ?? 0);
}

/**
 * Drops log entries every device has already acknowledged. Tombstones live in the
 * row tables, not here, so a purged entry cannot resurrect a deleted row. Stale
 * devices are released first, so their rows say why they stopped counting.
 */
export function purgeChanges(userId) {
  releaseStaleDevices(userId);
  const floor = purgeFloor(userId);
  if (floor <= 0) return { floor, deleted: 0 };
  const res = db.prepare('DELETE FROM sync_changes WHERE user_id = ? AND seq <= ?').run(userId, floor);
  return { floor, deleted: res.changes };
}

export function storedCursor(userId, deviceId) {
  return db.prepare('SELECT cursor FROM devices WHERE id = ? AND user_id = ?').get(deviceId, userId)?.cursor ?? 0;
}

/** How far a device is behind; cheap enough for a status line. */
export function pendingFor(userId, deviceId) {
  const cursor = db.prepare('SELECT cursor FROM devices WHERE id = ? AND user_id = ?').get(deviceId, userId)?.cursor ?? 0;
  return db.prepare('SELECT COUNT(*) AS c FROM sync_changes WHERE user_id = ? AND seq > ?').get(userId, cursor).c;
}

export function requireDevice(actor) {
  if (!actor?.deviceId) throw new HttpError(401, 'Sign in to sync');
  return actor.deviceId;
}

/* ---------------- push ---------------- */

const ROW_LIMIT = 200;

const revOf = (entity, userId, id) => {
  const table = entity === 'field' ? 'fields' : 'tasks';
  return db.prepare(`SELECT rev, deleted_at FROM ${table} WHERE id = ? AND user_id = ?`).get(id, userId)?.rev ?? 0;
};

const conflict = (entity, id, current, winner = null) => {
  const err = new Error('A newer version is on the server');
  err.conflict = { entity, id, current, winner };
  return err;
};

const now = () => new Date().toISOString();

function recordRevisionDevice(userId, entity, entityId, rev, deviceId) {
  if (!deviceId) return;
  db.prepare(`INSERT INTO sync_row_devices (user_id, entity, entity_id, rev, device_id, at)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(user_id, entity, entity_id, rev) DO UPDATE SET device_id = excluded.device_id, at = excluded.at`)
    .run(userId, entity, entityId, rev, deviceId, now());
}

// The device that wrote the revision now on the server, when this app saw that write.
function winnerDeviceFor(userId, entity, entityId, rev) {
  const row = db.prepare(`SELECT d.id, d.name FROM sync_row_devices s
    JOIN devices d ON d.id = s.device_id
    WHERE s.user_id = ? AND s.entity = ? AND s.entity_id = ? AND s.rev = ?`)
    .get(userId, entity, entityId, rev);
  return row ? { id: row.id, name: row.name } : null;
}

/** The server's version of a row, in the same shape pull returns. */
function snapshotOf(entity, userId, id) {
  const row = entity === 'field'
    ? db.prepare('SELECT * FROM fields WHERE id = ? AND user_id = ?').get(id, userId)
    : db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(id, userId);
  if (!row) return null;
  const change = { entity_id: id, rev: row.rev ?? 0, kind: row.deleted_at ? 'delete' : 'put' };
  return entity === 'field' ? hydrateFields(userId, [change])[0] : hydrateTasks(userId, [change])[0];
}

/**
 * Applies the device's own rows. Each row carries `baseRev`, the revision it was
 * edited from: a row that has moved on since is refused with the server's version
 * instead of overwriting a newer edit. Every row runs in its own savepoint, so one
 * refused row cannot roll back the rest of the batch (§ sync design).
 *
 * Rows are written through the ordinary rule functions in db.js; nothing here
 * duplicates a rule.
 */
export function pushChanges({ userId, deviceId, cursor = null, rows = [] }) {
  if (!Array.isArray(rows)) throw new HttpError(400, 'rows must be an array');
  if (rows.length > ROW_LIMIT) throw new HttpError(400, `At most ${ROW_LIMIT} rows in one push`);

  const applied = [];
  const conflicts = [];
  const rejected = [];
  const epoch = dataEpochFor(userId);

  // Fields first: a task can only land in a field that exists. Tasks that wait on
  // another task in the same batch go after it, so a local id can be mapped first.
  const fields = rows.filter((r) => r?.entity === 'field');
  const tasks = orderBatchTasks(rows.filter((r) => r?.entity === 'task'));
  const others = rows.filter((r) => r?.entity !== 'field' && r?.entity !== 'task');
  const ordered = [...fields, ...tasks, ...others];
  const fieldIds = new Map();
  const taskIds = new Map();
  for (const row of ordered) {
    const entity = row?.entity === 'field' ? 'field' : row?.entity === 'task' ? 'task' : null;
    if (!entity) {
      rejected.push({ entity: row?.entity ?? null, id: row?.id ?? null, reason: 'Unknown row type' });
      continue;
    }
    if (!row.id) {
      rejected.push({ entity, id: null, reason: 'A row needs an id' });
      continue;
    }
    // A row queued before another device replaced the data must not come back.
    if (Number.isFinite(row.epoch) && row.epoch < epoch) {
      conflicts.push({ entity, id: row.id, replaced: true, current: null, winner: null });
      continue;
    }
    try {
      applied.push(tx(() => {
        const result = applyRow(entity, withMappedRefs(row, fieldIds, taskIds), userId);
        if (result.from !== result.id) {
          if (entity === 'field') fieldIds.set(result.from, result.id);
          else taskIds.set(result.from, result.id);
        }
        recordRevisionDevice(userId, result.entity, result.id, result.rev, deviceId);
        return result;
      }));
    } catch (err) {
      if (err.conflict) conflicts.push(err.conflict);
      else rejected.push({ entity, id: row.id, reason: err.message || 'That row could not be applied' });
    }
  }

  // The acknowledgement rides along with the writes: both describe this device.
  // Once it lands, the log can drop everything every device has already applied.
  let purged = 0;
  if (Number.isFinite(cursor)) {
    acknowledgeDeviceCursor({ userId, deviceId, cursor });
    purged = purgeChanges(userId).deleted;
  }
  return { cursor: storedCursor(userId, deviceId), applied, conflicts, rejected, purged };
}

/** Orders tasks so one that depends on a new task in this batch comes after it. */
function orderBatchTasks(taskRows) {
  const pending = [...taskRows];
  const out = [];
  while (pending.length) {
    const idx = pending.findIndex((r) => !(Array.isArray(r.dependsOn) ? r.dependsOn : [])
      .some((d) => d !== r.id && pending.some((x) => x !== r && x.id === d)));
    const [row] = pending.splice(idx >= 0 ? idx : 0, 1);
    out.push(row);
  }
  return out;
}

/** Rewrites a local field or task id to the server id made earlier in this push. */
function withMappedRefs(row, fieldIds, taskIds) {
  if (row?.entity !== 'task') return row;
  let out = row;
  if (fieldIds.has(out.fieldId)) out = { ...out, fieldId: fieldIds.get(out.fieldId) };
  if (Array.isArray(out.dependsOn) && out.dependsOn.some((d) => taskIds.has(d))) {
    out = { ...out, dependsOn: out.dependsOn.map((d) => taskIds.get(d) || d) };
  }
  return out;
}

function applyRow(entity, row, userId) {
  const baseRev = Number.isFinite(row.baseRev) ? row.baseRev : 0;
  return entity === 'field' ? applyFieldRow(row, baseRev, userId) : applyTaskRow(row, baseRev, userId);
}

function applyFieldRow(row, baseRev, userId) {
  const current = db.prepare('SELECT * FROM fields WHERE id = ? AND user_id = ?').get(row.id, userId);

  if (!current) {
    if (baseRev !== 0) throw conflict('field', row.id, null);
    // An id owned by another account is read-only: never create a copy or shadow it.
    if (db.prepare('SELECT 1 FROM fields WHERE id = ?').get(row.id)) {
      throw new Error('This field belongs to another account and is read-only');
    }
    if (!String(row.name ?? '').trim()) throw new HttpError(400, 'A field needs a name');
    const id = createField({ name: String(row.name).trim(), description: row.description, color: row.color, emoji: row.emoji, priorityUrgency: row.priorityUrgency });
    return { entity: 'field', from: row.id, id, rev: revOf('field', userId, id) };
  }

  if ((current.rev ?? 0) !== baseRev) {
    throw conflict('field', row.id, snapshotOf('field', userId, row.id), winnerDeviceFor(userId, 'field', row.id, current.rev ?? 0));
  }

  if (row.deleted) {
    if (!current.deleted_at) deleteField(row.id);
    return { entity: 'field', from: row.id, id: row.id, rev: revOf('field', userId, row.id) };
  }
  if (current.deleted_at) {
    throw conflict('field', row.id, { id: row.id, rev: current.rev ?? 0, deleted: true }, winnerDeviceFor(userId, 'field', row.id, current.rev ?? 0));
  }

  updateField(row.id, { name: row.name, description: row.description, color: row.color, emoji: row.emoji, priorityUrgency: row.priorityUrgency });
  return { entity: 'field', from: row.id, id: row.id, rev: revOf('field', userId, row.id) };
}

function applyTaskRow(row, baseRev, userId) {
  const current = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ?').get(row.id, userId);

  if (!current) {
    if (baseRev !== 0) throw conflict('task', row.id, null);
    // An id owned by another account is read-only: never create a copy or shadow it.
    if (db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(row.id)) {
      throw new Error('This task belongs to another account and is read-only');
    }
    const id = createTask({
      fieldId: row.fieldId,
      title: row.title,
      description: row.description,
      urgency: row.urgency, value: row.value, interest: row.interest, influence: row.influence,
      goalHorizon: row.goalHorizon,
      duration: row.duration,
      completedAt: row.completedAt,
      repeatFrequency: row.repeatFrequency, repeatInterval: row.repeatInterval,
      dueAt: row.dueAt, reminderMode: row.reminderMode, reminderAt: row.reminderAt,
      steps: row.steps,
      dependsOn: row.dependsOn,
      notes: (row.notes || []).map((n) => (typeof n === 'string' ? n : n.body)).filter(Boolean),
    });
    return { entity: 'task', from: row.id, id, rev: revOf('task', userId, id) };
  }

  if ((current.rev ?? 0) !== baseRev) {
    throw conflict('task', row.id, snapshotOf('task', userId, row.id), winnerDeviceFor(userId, 'task', row.id, current.rev ?? 0));
  }

  if (row.deleted) {
    if (!current.deleted_at) deleteTask(row.id);
    return { entity: 'task', from: row.id, id: row.id, rev: revOf('task', userId, row.id) };
  }
  if (current.deleted_at) {
    throw conflict('task', row.id, { id: row.id, rev: current.rev ?? 0, deleted: true }, winnerDeviceFor(userId, 'task', row.id, current.rev ?? 0));
  }

  // Completion and reopening go through their own rules, so recurrence and the
  // series bookkeeping are not re-implemented here.
  const wantDone = !!row.completedAt;
  const wasDone = !!current.completed_at;

  updateTask(row.id, {
    fieldId: row.fieldId,
    title: row.title,
    description: row.description,
    urgency: row.urgency, value: row.value, interest: row.interest, influence: row.influence,
    goalHorizon: row.goalHorizon,
    duration: row.duration,
    durationSource: row.durationSource,
    repeatFrequency: row.repeatFrequency, repeatInterval: row.repeatInterval,
    dueAt: row.dueAt, reminderMode: row.reminderMode, reminderAt: row.reminderAt,
    steps: row.steps,
    dependsOn: row.dependsOn,
  });
  reconcileNotes(row.id, row.notes);
  if (wantDone && !wasDone) completeTask(row.id);
  else if (!wantDone && wasDone) reopenTask(row.id);

  return { entity: 'task', from: row.id, id: row.id, rev: revOf('task', userId, row.id) };
}

/**
 * Notes travel with the task, keyed by id where the device knows one. A note the
 * server has never seen is added (the device may have created it offline), and a
 * note the device no longer lists is removed — safe because the rev check already
 * refused the row if anyone else touched it.
 */
function reconcileNotes(taskId, notes) {
  if (!Array.isArray(notes)) return;
  const current = db.prepare('SELECT id, body FROM task_notes WHERE task_id = ?').all(taskId);
  const known = new Map(current.map((n) => [n.id, n]));
  const kept = new Set();

  for (const note of notes) {
    const body = String(typeof note === 'string' ? note : note.body ?? '').trim();
    if (!body) continue;
    if (note.id && known.has(note.id)) { kept.add(note.id); continue; }
    const sameBody = current.find((n) => !kept.has(n.id) && n.body === body);
    if (sameBody) { kept.add(sameBody.id); continue; }
    addNote(taskId, body);
  }

  for (const note of current) if (!kept.has(note.id)) deleteNote(note.id);
}
