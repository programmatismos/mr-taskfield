/*
 * Client side of sync.
 *
 * Push then pull. Push sends this device's own rows, each with the revision it was
 * edited from; pull fetches everything this device has not seen and applies it.
 * Both carry the cursor, and it is only remembered after the page has been applied,
 * so a crash between pull and apply leaves the device behind rather than skipping
 * changes. The cursor is remembered for the device that earned it: a new device on
 * the same account starts at 0, never at its predecessor's position.
 */
import {
  store, auth, applyChanges, applyShared, remapId, taskOf, fieldOf, stepsOf, dependsOnOf, notesOf, load,
} from './store.js';

export const sync = {
  status: 'idle', cursor: 0, queued: 0, waiting: [],
  lastSyncedAt: null, error: null, lastRejected: [], lastConflicts: [],
};

// The account the notices in `sync` belong to. A different user starts clean.
let stateUserId = null;

function useSyncUser(userId) {
  if (stateUserId === userId) return;
  stateUserId = userId;
  Object.assign(sync, { error: null, lastRejected: [], lastConflicts: [] });
}

/** Drops notices for the signed-out user before the next account loads. */
export function clearSyncNotices() {
  stateUserId = null;
  Object.assign(sync, {
    status: 'local', cursor: 0, queued: 0, waiting: [],
    lastSyncedAt: null, error: null, lastRejected: [], lastConflicts: [],
  });
}

const cursorKey = (userId) => `fields.sync.cursor.${userId}`;
const deviceKey = (userId) => `fields.sync.device.${userId}`;
const outboxKey = (userId) => `fields.sync.outbox.${userId}`;
const epochKey = (userId) => `fields.sync.epoch.${userId}`;
const lastSyncedKey = (userId) => `fields.sync.lastSynced.${userId}`;

/*
 * A cursor only means anything for the device that earned it. Signing out, or losing a
 * seat, deletes the device row; the next sign-in registers a new device whose server
 * cursor is 0. Reusing the old number would let that device acknowledge changes it
 * never applied — and pull would skip them — so the device id is kept beside the
 * cursor and a mismatch throws the stored position away.
 */
function readCursor(userId) {
  try {
    const stored = localStorage.getItem(cursorKey(userId));
    if (stored === null) { rememberDevice(userId); return 0; }
    if ((localStorage.getItem(deviceKey(userId)) ?? null) !== (auth.device?.id ?? null)) {
      localStorage.removeItem(cursorKey(userId));
      rememberDevice(userId);
      return 0;
    }
    return Number(stored) || 0;
  } catch { return 0; }
}

function writeCursor(userId, cursor) {
  try {
    localStorage.setItem(cursorKey(userId), String(cursor));
    rememberDevice(userId);
  } catch { /* private mode */ }
}

/** Which device the stored cursor belongs to; absent means "no device". */
function rememberDevice(userId) {
  try {
    const deviceId = auth.device?.id ?? null;
    if (deviceId) localStorage.setItem(deviceKey(userId), deviceId);
    else localStorage.removeItem(deviceKey(userId));
  } catch { /* private mode */ }
}

function readLastSynced(userId) {
  try {
    const saved = JSON.parse(localStorage.getItem(lastSyncedKey(userId)) || 'null');
    if (!saved || saved.deviceId !== (auth.device?.id ?? null)) return null;
    return saved.at || null;
  } catch { return null; }
}

function writeLastSynced(userId, at) {
  try {
    localStorage.setItem(lastSyncedKey(userId), JSON.stringify({ deviceId: auth.device?.id ?? null, at }));
  } catch { /* private mode */ }
}

function readOutbox(userId) {
  try { return JSON.parse(localStorage.getItem(outboxKey(userId)) || '[]'); } catch { return []; }
}

// The replace counter this device last saw from the server. Rows queued under an
// older counter are dropped after a replace on another device.
function readEpoch(userId) {
  try {
    const raw = localStorage.getItem(epochKey(userId));
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch { return null; }
}

/** Stores the server's replace counter for the signed-in account. */
export function rememberEpoch(epoch) {
  if (!auth.signedIn || !auth.user || !Number.isFinite(Number(epoch))) return false;
  try { localStorage.setItem(epochKey(auth.user.id), String(Math.floor(Number(epoch)))); } catch { /* private mode */ }
  return true;
}

function rowLabel(entity, id, row = null) {
  const type = entity === 'field' ? 'field' : 'task';
  const fallback = entity === 'field' ? fieldOf(id)?.name : taskOf(id)?.title;
  const name = String(row?.title || row?.name || fallback || '').trim().slice(0, 80);
  return name ? `${type} “${name}”` : `a ${type}`;
}

function describeWaiting(rows) {
  return rows.map((r) => ({
    entity: r.entity,
    id: r.id,
    label: rowLabel(r.entity, r.id, r),
    deleted: !!r.deleted,
  }));
}

function writeOutbox(userId, rows) {
  try { localStorage.setItem(outboxKey(userId), JSON.stringify(rows)); } catch { /* private mode */ }
  sync.queued = rows.length;
  sync.waiting = describeWaiting(rows);
}

/**
 * Holds a row this device changed until it can be pushed. The row carries `baseRev`
 * — the revision it was edited from — which is what the server checks, so a stale
 * edit is refused instead of overwriting a newer one.
 */
export function queueRow(row) {
  if (!auth.signedIn || !auth.user || !row?.id || !row?.entity) return false;
  const userId = auth.user.id;
  const rows = readOutbox(userId).filter((r) => !(r.entity === row.entity && r.id === row.id));
  rows.push({ ...row, epoch: readEpoch(userId) ?? 0 });
  writeOutbox(userId, rows);
  return true;
}

export const queuedRows = () => (auth.user ? readOutbox(auth.user.id).length : 0);

const offlineNow = () => typeof navigator !== 'undefined' && navigator.onLine === false;
const localId = (prefix) => `${prefix}-local-${globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`}`;
const QUEUED_TOAST = 'Saved on this device. It will sync when the connection returns.';

async function notifyUser(message) {
  try {
    const { toast } = await import('./ui.js');
    toast(message, { important: true });
  } catch { /* unit tests have no toast UI */ }
}

function recentConflict(entity, id, startedAt = null) {
  return sync.lastConflicts.find((c) => c.entity === entity && c.id === id
    && (startedAt === null || c.at >= startedAt)) || null;
}

function conflictToast(hit) {
  if (hit?.replaced) return 'Your data was replaced on another device. The change from this device was dropped.';
  if (hit?.deleted) return 'Another device deleted this item. The change from this device was dropped.';
  return 'Another device changed this item. The newer version was kept.';
}

function removeOutboxRow(entity, id) {
  if (!auth.user) return;
  writeOutbox(auth.user.id, readOutbox(auth.user.id).filter((r) => !(r.entity === entity && r.id === id)));
}

function localReminderAt(mode, dueAt, customAt) {
  if (!mode || mode === 'off') return null;
  if (mode === 'custom') return customAt || null;
  if (!dueAt) return null;
  const due = new Date(dueAt).getTime();
  if (mode === 'due_time') return new Date(due).toISOString();
  if (mode === 'before_1h') return new Date(due - 3600000).toISOString();
  if (mode === 'before_1d') return new Date(due - 86400000).toISOString();
  return null;
}

/** Builds the full snapshot a sync row carries, with the revision the edit started from. */
function taskRowForSync(task, patch = {}) {
  const merged = { ...task, ...patch };
  const steps = patch.steps !== undefined ? patch.steps : stepsOf(task.id);
  let duration = patch.duration !== undefined ? patch.duration : task.duration;
  let durationSource = patch.durationSource !== undefined ? patch.durationSource : task.durationSource;
  if (patch.steps !== undefined) {
    const clean = steps.filter((s) => String(s.title ?? '').trim());
    if (clean.length) {
      duration = clean.reduce((sum, s) => sum + (Number(s.estimatedMinutes) || 0), 0);
      durationSource = 'steps';
    } else {
      durationSource = 'manual';
    }
  }
  const stamp = new Date().toISOString();
  return {
    entity: 'task', id: task.id, baseRev: task.rev ?? 0, rev: task.rev ?? 0,
    fieldId: merged.fieldId, title: merged.title,
    description: merged.description ?? null,
    urgency: merged.urgency ?? null, value: merged.value ?? null,
    interest: merged.interest ?? null, influence: merged.influence ?? null,
    goalHorizon: merged.goalHorizon || 'short_term',
    duration: duration ?? null, durationSource: durationSource || 'manual',
    completedAt: merged.completedAt ?? null, seriesId: merged.seriesId ?? null,
    repeatFrequency: merged.repeatFrequency || 'none',
    repeatInterval: merged.repeatInterval ?? 1,
    dueAt: merged.dueAt ?? null, reminderMode: merged.reminderMode || 'off',
    reminderAt: merged.reminderAt ?? null,
    remindedAt: merged.remindedAt ?? null, skippedAt: merged.skippedAt ?? null,
    resumeDueAt: merged.resumeDueAt ?? null,
    createdAt: merged.createdAt || stamp, updatedAt: merged.updatedAt || stamp,
    steps: steps.map((s) => ({ ...s, title: String(s.title ?? '').trim() })).filter((s) => s.title),
    dependsOn: patch.dependsOn !== undefined ? patch.dependsOn : dependsOnOf(task.id),
    notes: patch.notes !== undefined ? patch.notes : notesOf(task.id),
  };
}

function fieldRowForSync(field, patch = {}) {
  const merged = { ...field, ...patch };
  return {
    entity: 'field', id: field.id, baseRev: field.rev ?? 0, rev: field.rev ?? 0,
    name: merged.name, description: merged.description ?? null, color: merged.color ?? null,
    emoji: merged.emoji ?? null, priorityUrgency: merged.priorityUrgency ?? null,
    createdAt: merged.createdAt || new Date().toISOString(),
  };
}

/** Sends the queued row now when online, or reports that it waits for a connection. */
async function finishQueued(entity, id, startedAt, { notify = true } = {}) {
  if (offlineNow()) {
    if (notify) await notifyUser(QUEUED_TOAST);
    return { ok: true, queued: true, conflict: false, rejected: false };
  }
  await syncNow();
  const hit = recentConflict(entity, id, startedAt);
  const conflict = !!hit;
  const rejected = sync.lastRejected.some((r) => r.entity === entity && r.id === id);
  if (entity === 'task' && (conflict || rejected)) {
    try { await load(); } catch { /* sync already applied the server copy where it could */ }
  }
  if (conflict || rejected) {
    if (notify) await notifyUser(conflict ? conflictToast(hit) : 'That change was not saved. Open Settings → Sync for details.');
    return { ok: true, queued: false, conflict, rejected, replaced: !!hit?.replaced, deleted: !!hit?.deleted };
  }
  const waiting = auth.user ? readOutbox(auth.user.id).some((r) => r.entity === entity && r.id === id) : false;
  if (waiting && notify) await notifyUser(QUEUED_TOAST);
  return { ok: true, queued: waiting, conflict: false, rejected: false };
}

/**
 * Saves a task edit through the outbox. Offline, it stays on this device and
 * sends later. Online, the revision check catches a clash with another device.
 */
export async function queueTaskUpdate(task, patch = {}, { notifyQueued = false } = {}) {
  const row = taskRowForSync(task, patch);
  applyChanges({ tasks: [row] });
  queueRow(row);
  if (offlineNow()) {
    if (notifyQueued) await notifyUser(QUEUED_TOAST);
    return { ok: true, queued: true, conflict: false, rejected: false };
  }

  const startedAt = new Date().toISOString();
  await syncNow();
  const hit = recentConflict('task', task.id, startedAt);
  const conflict = !!hit;
  const rejected = sync.lastRejected.some((r) => r.entity === 'task' && r.id === task.id);
  if (conflict || rejected) {
    try { await load(); } catch { /* sync already applied the server copy where it could */ }
    if (notifyQueued) await notifyUser(conflict ? conflictToast(hit) : 'That change was not saved. Open Settings → Sync for details.');
  } else if (notifyQueued && auth.user && readOutbox(auth.user.id).some((r) => r.entity === 'task' && r.id === task.id)) {
    await notifyUser(QUEUED_TOAST);
  }
  return { ok: true, queued: sync.queued > 0, conflict, rejected, replaced: !!hit?.replaced, deleted: !!hit?.deleted };
}

/** Queues a new task with a local id; the server id replaces it after the push. */
export async function queueTaskCreate(body = {}) {
  const title = String(body.title ?? '').trim();
  if (!title) throw new Error('A task needs a title');
  if (!body.fieldId) throw new Error('A task needs a field');
  const stamp = new Date().toISOString();
  const steps = (body.steps || []).filter((s) => String(s.title ?? '').trim()).map((s, i) => ({
    id: s.id && String(s.id).length > 8 ? String(s.id) : localId('step'),
    position: i,
    title: String(s.title).trim(),
    estimatedMinutes: s.estimatedMinutes === '' || s.estimatedMinutes === undefined || s.estimatedMinutes === null ? null : Number(s.estimatedMinutes),
    done: !!s.done,
  }));
  const duration = steps.length ? steps.reduce((sum, s) => sum + (Number(s.estimatedMinutes) || 0), 0) : (body.duration ?? null);
  const dueAt = body.dueAt || null;
  const reminderMode = body.reminderMode || 'off';
  const row = {
    entity: 'task', id: localId('tsk'), baseRev: 0, rev: 0, deleted: false,
    fieldId: body.fieldId, title, description: body.description ?? null,
    urgency: body.urgency ?? null, value: body.value ?? null,
    interest: body.interest ?? null, influence: body.influence ?? null,
    goalHorizon: body.goalHorizon || 'short_term',
    duration, durationSource: steps.length ? 'steps' : 'manual',
    completedAt: body.completedAt ?? null, seriesId: null,
    repeatFrequency: body.repeatFrequency || 'none', repeatInterval: Number(body.repeatInterval) || 1,
    dueAt, reminderMode, reminderAt: localReminderAt(reminderMode, dueAt, body.reminderAt),
    remindedAt: null, skippedAt: null, resumeDueAt: null,
    createdAt: stamp, updatedAt: stamp,
    steps, dependsOn: [...(body.dependsOn || [])], notes: [],
  };
  applyChanges({ tasks: [row] });
  queueRow(row);
  const out = await finishQueued('task', row.id, new Date().toISOString());
  return { ...out, taskId: row.id };
}

/** Queues a field edit. */
export async function queueFieldUpdate(field, patch = {}) {
  if (!field) throw new Error('Field not found');
  const row = fieldRowForSync(field, patch);
  applyChanges({ fields: [row] });
  queueRow(row);
  return finishQueued('field', field.id, new Date().toISOString());
}

/** Queues a new field with a local id; the server id replaces it after the push. */
export async function queueFieldCreate(body = {}) {
  const name = String(body.name ?? '').trim();
  if (!name) throw new Error('A field needs a name');
  const row = {
    entity: 'field', id: localId('fld'), baseRev: 0, rev: 0,
    name, description: body.description ?? null, color: body.color ?? null,
    emoji: body.emoji ?? null, priorityUrgency: body.priorityUrgency ?? null,
    createdAt: new Date().toISOString(),
  };
  applyChanges({ fields: [row] });
  queueRow(row);
  const out = await finishQueued('field', row.id, new Date().toISOString());
  return { ...out, fieldId: row.id, fields: store.fields };
}

// Keeps a snapshot for Undo of a row that never reached the server.
const localUndo = new Map();

/**
 * Drops every row this device holds for the signed-in user. Replace uses it so
 * queued rows do not push later and bring removed rows back.
 */
export function clearOutbox() {
  if (!auth.signedIn || !auth.user) return false;
  const had = readOutbox(auth.user.id).length > 0;
  writeOutbox(auth.user.id, []);
  localUndo.clear();
  return had;
}

/** Queues a task delete. A task made offline is simply dropped from the outbox. */
export async function queueTaskDelete(task) {
  if (!task) throw new Error('Task not found');
  const pending = auth.user ? readOutbox(auth.user.id).find((r) => r.entity === 'task' && r.id === task.id) : null;
  if (String(task.id).startsWith('tsk-local-') && (!pending || pending.baseRev === 0)) {
    if (pending) removeOutboxRow('task', task.id);
    localUndo.set(`task:${task.id}`, { entity: 'task', row: taskRowForSync(task), at: Date.now() });
    applyChanges({ tasks: [{ id: task.id, deleted: true }] });
    return { ok: true, queued: false, removed: true, conflict: false, rejected: false };
  }
  const row = { ...taskRowForSync(task), deleted: true };
  applyChanges({ tasks: [row] });
  queueRow(row);
  return finishQueued('task', task.id, new Date().toISOString());
}

/** Queues a field delete, keeping its tasks so Undo can put them back. */
export async function queueFieldDelete(field) {
  if (!field) throw new Error('Field not found');
  const pending = auth.user ? readOutbox(auth.user.id).find((r) => r.entity === 'field' && r.id === field.id) : null;
  const inside = () => store.tasks.filter((t) => t.fieldId === field.id).map((t) => taskRowForSync(t));
  if (String(field.id).startsWith('fld-local-') && (!pending || pending.baseRev === 0)) {
    if (pending) removeOutboxRow('field', field.id);
    localUndo.set(`field:${field.id}`, { entity: 'field', row: fieldRowForSync(field), tasks: inside(), at: Date.now() });
    applyChanges({ fields: [{ id: field.id, deleted: true }] });
    return { ok: true, queued: false, removed: true, conflict: false, rejected: false };
  }
  const row = { ...fieldRowForSync(field), deleted: true, tasks: inside() };
  applyChanges({ fields: [row] });
  queueRow(row);
  return finishQueued('field', field.id, new Date().toISOString());
}

/** Adds a note on a task through the task row, so it travels with the task. */
export async function queueNoteAdd(task, text) {
  if (!task) throw new Error('Task not found');
  const note = {
    id: localId('note'), taskId: task.id, body: text, createdAt: new Date().toISOString(),
    promotedTaskId: null, promotedStepId: null, refinedAt: null,
  };
  return queueTaskUpdate(task, { notes: [...notesOf(task.id), note] }, { notifyQueued: true });
}

/** Deletes a note by saving the task's remaining note list. */
export async function queueNoteDelete(task, noteId) {
  if (!task) throw new Error('Task not found');
  return queueTaskUpdate(task, { notes: notesOf(task.id).filter((n) => n.id !== noteId) }, { notifyQueued: true });
}

/**
 * Undo of a delete that is still in the outbox: take it out and put the row back.
 * Returns false when the delete already left this device, so the server Undo runs.
 */
export function cancelQueuedDelete(entity, id) {
  if (!auth.signedIn || !auth.user) return false;
  const rows = readOutbox(auth.user.id);
  const row = rows.find((r) => r.entity === entity && r.id === id && r.deleted);
  if (row) {
    writeOutbox(auth.user.id, rows.filter((r) => r !== row));
    if (entity === 'field') {
      const { deleted, tasks, ...field } = row;
      applyChanges({ fields: [field], tasks: Array.isArray(tasks) ? tasks : [] });
      queueRow(field);
    } else {
      const { deleted, ...task } = row;
      applyChanges({ tasks: [task] });
      queueRow(task);
    }
    return true;
  }
  const saved = localUndo.get(`${entity}:${id}`);
  if (!saved) return false;
  localUndo.delete(`${entity}:${id}`);
  if (entity === 'field') {
    applyChanges({ fields: [saved.row], tasks: saved.tasks || [] });
    queueRow(saved.row);
  } else {
    applyChanges({ tasks: [saved.row] });
    queueRow(saved.row);
  }
  return true;
}

/** Replays changes saved on this device while the server was unreachable. */
export function applyPendingChanges() {
  if (!auth.signedIn || !auth.user) return false;
  const rows = readOutbox(auth.user.id);
  let changed = false;
  for (const row of rows) {
    if (row.entity === 'field') changed = applyChanges({ fields: [row] }) || changed;
    else if (row.entity === 'task') changed = applyChanges({ tasks: [row] }) || changed;
  }
  if (rows.length) {
    sync.queued = rows.length;
    sync.waiting = describeWaiting(rows);
  }
  return changed;
}

/** Rewrites old local ids in rows still waiting after a push that remapped them. */
function remapQueuedRefs(rows, applied) {
  const fieldMap = new Map();
  const taskMap = new Map();
  for (const a of applied || []) {
    if (a.from === a.id) continue;
    if (a.entity === 'field') fieldMap.set(a.from, a.id);
    else if (a.entity === 'task') taskMap.set(a.from, a.id);
  }
  if (!fieldMap.size && !taskMap.size) return rows;
  return rows.map((r) => {
    if (r.entity === 'field') return fieldMap.has(r.id) ? { ...r, id: fieldMap.get(r.id) } : r;
    if (r.entity === 'task') {
      let out = r;
      if (fieldMap.has(out.fieldId)) out = { ...out, fieldId: fieldMap.get(out.fieldId) };
      if (Array.isArray(out.dependsOn) && out.dependsOn.some((d) => taskMap.has(d))) {
        out = { ...out, dependsOn: out.dependsOn.map((d) => taskMap.get(d) || d) };
      }
      if (taskMap.has(out.id)) out = { ...out, id: taskMap.get(out.id) };
      return out;
    }
    return r;
  });
}

/** Sends the outbox. Rows the server accepted, replaced or refused leave the queue. */
async function flushOutbox(userId) {
  const rows = readOutbox(userId);
  if (!rows.length) {
    sync.queued = 0;
    sync.waiting = [];
    sync.lastRejected = [];
    return false;
  }
  const byKey = new Map(rows.map((r) => [`${r.entity}:${r.id}`, r]));
  const sent = new Map(rows.map((r) => [`${r.entity}:${r.id}`, JSON.stringify(r)]));

  const res = await fetch('/api/sync/push', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ rows, cursor: readCursor(userId) }),
  });
  if (res.status === 401) return false;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not push changes');

  let changed = false;
  const done = new Set();
  for (const a of data.applied || []) {
    done.add(`${a.entity}:${a.from}`);
    if (a.id !== a.from) {
      remapId(a.entity, a.from, a.id);
      changed = true;
    }
  }
  const conflicts = [];
  for (const c of data.conflicts || []) {
    const key = `${c.entity}:${c.id}`;
    const queued = byKey.get(key);
    done.add(key);
    conflicts.push({
      entity: c.entity,
      id: c.id,
      label: rowLabel(c.entity, c.id, queued),
      winner: c.winner?.name || null,
      replaced: !!c.replaced,
      deleted: !c.replaced && (!c.current || c.current.deleted === true),
      at: new Date().toISOString(),
    });
    // A local row made before a replace never reached the server. Remove it here.
    if (c.replaced && queued && String(c.id).includes('-local-')) {
      if (c.entity === 'field') changed = applyChanges({ fields: [{ id: c.id, deleted: true }] }) || changed;
      else changed = applyChanges({ tasks: [{ id: c.id, deleted: true }] }) || changed;
    }
    // The server's version wins: adopt it rather than retrying under the new rev.
    if (c.current) {
      if (c.entity === 'field') changed = applyChanges({ fields: [c.current] }) || changed;
      else changed = applyChanges({ tasks: [c.current] }) || changed;
    }
  }
  const rejected = (data.rejected || []).map((r) => {
    done.add(`${r.entity}:${r.id}`);
    return {
      entity: r.entity,
      id: r.id,
      label: rowLabel(r.entity, r.id, byKey.get(`${r.entity}:${r.id}`)),
      reason: r.reason || 'The server did not accept this change.',
    };
  });

  // Keep a change saved while the push was in flight. A row leaves the outbox
  // only when it was sent as-is; a newer edit to the same row stays queued.
  const current = remapQueuedRefs(readOutbox(userId), data.applied || []);
  writeOutbox(userId, current.filter((r) => {
    const key = `${r.entity}:${r.id}`;
    return !done.has(key) || JSON.stringify(r) !== sent.get(key);
  }));
  if (conflicts.length) sync.lastConflicts = conflicts;
  sync.lastRejected = rejected;
  if (conflicts.length || rejected.length) changed = true;
  return changed;
}

/** Pushes this device's writes, then pulls until caught up. */
let running = false;

export async function syncNow() {
  if (!auth.signedIn || !auth.user) {
    clearSyncNotices();
    return false;
  }
  // One pass at a time: focus and the button must not interleave their pages.
  if (running) return false;
  running = true;
  try {
    useSyncUser(auth.user.id);
    return await runSync(auth.user.id);
  } finally {
    running = false;
  }
}

async function runSync(userId) {
  let cursor = readCursor(userId);
  let changed = false;
  let rest = [];
  const waiting = readOutbox(userId);
  Object.assign(sync, {
    status: 'syncing', cursor, queued: waiting.length, waiting: describeWaiting(waiting),
    lastSyncedAt: readLastSynced(userId), error: null,
  });

  try {
    changed = (await flushOutbox(userId)) || changed;
    rest = readOutbox(userId);
    sync.queued = rest.length;
    sync.waiting = describeWaiting(rest);

    for (let page = 0; page < 20; page += 1) {
      const res = await fetch(`/api/sync/pull?cursor=${cursor}&limit=200`);
      if (res.status === 401) {
        clearSyncNotices();
        return changed;
      }
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload.error || 'Sync failed');
      if (Number.isFinite(payload.epoch)) rememberEpoch(payload.epoch);

      if ((payload.fields?.length || 0) + (payload.tasks?.length || 0) > 0) {
        changed = applyChanges(payload) || changed;
      }
      // Shared rows arrive once, on the last page of the pull.
      if (payload.shared) changed = applyShared(payload.shared) || changed;
      cursor = payload.cursor;

      // Applied first, then remembered, then acknowledged on the push path.
      writeCursor(userId, cursor);
      await fetch('/api/sync/push', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ cursor }),
      });

      if (!payload.hasMore) break;
    }
    const stamp = new Date().toISOString();
    writeLastSynced(userId, stamp);
    rest = readOutbox(userId);
    Object.assign(sync, {
      status: 'synced', cursor, queued: rest.length, waiting: describeWaiting(rest),
      lastSyncedAt: stamp, error: null,
    });
  } catch (err) {
    rest = readOutbox(userId);
    Object.assign(sync, {
      status: 'error', cursor, queued: rest.length, waiting: describeWaiting(rest), error: plainSyncProblem(err.message),
    });
  }
  return changed;
}

/** Turns a network or server error into a plain sentence. */
export function plainSyncProblem(error) {
  const text = String(error || '');
  if (/failed to fetch|networkerror|fetch failed|load failed|network request failed/i.test(text)) {
    return 'This device could not reach the server. Check the internet connection, then try Sync now.';
  }
  if (/sign in|seat|revoked/i.test(text)) {
    return 'This device is signed out or no longer has a seat. Sign in again to sync.';
  }
  return 'The server could not finish the sync. Try Sync now.';
}

/** The one time format used in sync messages. */
export function syncTimeText(value) {
  return value ? new Date(value).toLocaleString() : null;
}

/** One line for the Settings card. */
export function syncSummary() {
  if (!auth.signedIn) return 'Local mode — this browser has no session, so there is nothing to sync.';
  const when = syncTimeText(sync.lastSyncedAt);
  const changes = (n) => `${n} change${n === 1 ? '' : 's'}`;
  if (sync.status === 'syncing') {
    return sync.queued ? `Sending ${changes(sync.queued)} from this device, then checking for updates…` : 'Checking for updates…';
  }
  if (sync.status === 'error') {
    return `${when ? `This device has not synced since ${when}.` : 'This device has not synced yet.'} ${sync.error || 'The server could not finish the sync. Try Sync now.'}`;
  }
  if (sync.status === 'synced') {
    if (sync.queued) {
      return `${when ? `Last synced at ${when}` : 'Synced'}, but ${changes(sync.queued)} from this device still wait to send.`;
    }
    return when ? `Up to date. Last synced at ${when}.` : 'Up to date.';
  }
  return when ? `Last synced at ${when}.` : 'Not synced yet.';
}
