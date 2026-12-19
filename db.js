import { randomBytes, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createStorage } from './storage/sqlite-node.js';

/*
 * The rules below speak SQL and never name an engine: opening the file, WAL and
 * transactions belong to the storage driver, so a browser (wa-sqlite) or desktop
 * (Tauri) build supplies the same four calls and keeps every rule unchanged.
 */
export const db = createStorage();

/*
 * Every rule runs on behalf of exactly one user. withUser() binds that user for
 * the whole request — including every rule function the request calls, nested or
 * not — and every query is scoped to it: a row belonging to someone else has to
 * behave exactly as if it did not exist.
 *
 * LOCAL_USER is the single-user mode the app ships with today; accounts replace
 * it without touching a rule.
 */
export const LOCAL_USER = 'usr-local';
const userScope = new AsyncLocalStorage();

export function withUser(userId, fn) {
  if (typeof userId !== 'string' || !userId.trim()) throw new HttpError(400, 'A user is required');
  if (userScope.getStore()) return fn(); // nested call: the outer user wins
  return userScope.run(userId, fn);
}

function uid() {
  const userId = userScope.getStore();
  if (!userId) throw new HttpError(500, 'No user in scope: call withUser() first');
  return userId;
}

db.exec(`
CREATE TABLE IF NOT EXISTS fields (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  name TEXT NOT NULL,
  description TEXT,
  color TEXT,
  emoji TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT,
  rev INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  field_id TEXT NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  urgency INTEGER,
  value INTEGER,
  interest INTEGER,
  influence INTEGER,
  goal_horizon TEXT NOT NULL DEFAULT 'short_term',
  duration INTEGER,
  duration_source TEXT NOT NULL DEFAULT 'manual',
  completed_at TEXT,
  series_id TEXT,
  repeat_frequency TEXT NOT NULL DEFAULT 'none',
  repeat_interval INTEGER NOT NULL DEFAULT 1,
  due_at TEXT,
  reminder_mode TEXT NOT NULL DEFAULT 'off',
  reminder_at TEXT,
  reminded_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT
);

CREATE TABLE IF NOT EXISTS task_steps (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  estimated_minutes INTEGER,
  done INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, depends_on_task_id)
);

CREATE TABLE IF NOT EXISTS task_notes (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  promoted_task_id TEXT,
  promoted_step_id TEXT,
  refined_at TEXT
);


CREATE INDEX IF NOT EXISTS idx_tasks_field ON tasks(field_id);
CREATE INDEX IF NOT EXISTS idx_steps_task ON task_steps(task_id);
CREATE INDEX IF NOT EXISTS idx_notes_task ON task_notes(task_id);
`);

// Additive migrations: a table is created once, then widened in place so an
// existing data/app.db keeps working and keeps its rows.
const columnsOf = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

// Skipping pauses a series instead of ending it: the skipped row keeps the date
// the next occurrence would fall on, so Resume series can create it later.
// rev and deleted_at are the sync columns: rev changes on every write, and a
// delete is a tombstone rather than a vanished row.
for (const [column, type] of [
  ['skipped_at', 'TEXT'], ['resume_due_at', 'TEXT'],
  ['rev', 'INTEGER NOT NULL DEFAULT 0'], ['deleted_at', 'TEXT'], ['user_id', 'TEXT'],
]) {
  if (!columnsOf('tasks').includes(column)) db.exec(`ALTER TABLE tasks ADD COLUMN ${column} ${type}`);
}
for (const [column, type] of [
  ['updated_at', 'TEXT'], ['rev', 'INTEGER NOT NULL DEFAULT 0'], ['deleted_at', 'TEXT'], ['user_id', 'TEXT'],
  ['priority_urgency', 'INTEGER'],
  ['emoji', 'TEXT'],
  ['share_token', 'TEXT'],
]) {
  if (!columnsOf('fields').includes(column)) db.exec(`ALTER TABLE fields ADD COLUMN ${column} ${type}`);
}
db.exec('UPDATE fields SET updated_at = created_at WHERE updated_at IS NULL');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_fields_share_token ON fields(share_token) WHERE share_token IS NOT NULL');

// Rows written before accounts existed belong to the local user. Idempotent: it
// only ever touches rows that still have no owner.
db.prepare('UPDATE fields SET user_id = ? WHERE user_id IS NULL').run(LOCAL_USER);
db.prepare('UPDATE tasks SET user_id = ? WHERE user_id IS NULL').run(LOCAL_USER);

// Ownership stays nullable until accounts exist, so the single-user app and its
// seed carry on unchanged; the index is here for the first per-user query.
db.exec(`
CREATE INDEX IF NOT EXISTS idx_tasks_user ON tasks(user_id);
CREATE INDEX IF NOT EXISTS idx_fields_user ON fields(user_id);
`);

const now = () => new Date().toISOString();
const iso = (d) => new Date(d).toISOString();

/*
 * Any mutation that writes more than one row runs inside a transaction: a failure
 * part-way through (a refused dependency, a missing field) must never leave half a
 * task, a half-built series or a half-applied bulk action behind. Nested calls join
 * the transaction that is already open instead of starting a second one.
 */
export function tx(fn) {
  return db.tx(fn);
}

function seed(userId) {
  const fields = [
    { id: 'fld-q1', name: 'Q1 Launch Prep', description: 'Everything that has to be true before 1.0 goes out the door.', color: '#6d4bb8' },
    { id: 'fld-onb', name: 'Client onboarding', description: 'First ninety days, from the welcome call to the first invoice.', color: '#0f766e' },
    { id: 'fld-admin', name: 'Personal admin', description: 'The paperwork of being a person.', color: '#a8480a' },
    { id: 'fld-read', name: 'Reading list', description: 'Books and essays worth the evening.', color: '#1f5fa8' },
  ];
  const insField = db.prepare('INSERT INTO fields (id, user_id, name, description, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (const f of fields) { const stamp = now(); insField.run(f.id, userId, f.name, f.description, f.color, stamp, stamp); }

  const T = (id, field, title, o = {}) => ({
    id,
    field_id: field,
    title,
    description: o.description ?? null,
    urgency: o.u ?? null,
    value: o.v ?? null,
    interest: o.i ?? null,
    influence: o.n ?? null,
    goal_horizon: o.horizon ?? 'short_term',
    duration: o.duration ?? null,
    duration_source: 'manual',
    due_at: o.due ? iso(o.due) : null,
    repeat_frequency: o.repeat ?? 'none',
    repeat_interval: o.interval ?? 1,
    reminder_mode: o.reminder ?? 'off',
    series_id: o.repeat ? id : null,
    completed_at: o.completed ? iso(o.completed) : null,
    steps: o.steps ?? [],
    deps: o.deps ?? [],
    notes: o.notes ?? [],
  });

  const tasks = [
    // Q1 Launch Prep — 12 open
    T('tsk-price', 'fld-q1', 'Ship pricing page copy', { u: 8, v: 9, i: 6, n: 7, duration: 120, due: '2026-12-09T17:00:00Z', notes: [{ body: 'Lead with the annual discount, not the tiers. Ian wants the comparison table above the fold.' }, { body: 'Ask legal whether "unlimited" survives a fair-use clause.' }] }),
    T('tsk-emails', 'fld-q1', 'Fix onboarding emails', { u: 5, v: 8, i: 4, n: 6, duration: 90, deps: ['tsk-price'], notes: [{ body: 'Day 3 email still links to the old pricing table.' }] }),
    T('tsk-notes', 'fld-q1', 'Cut 1.0 release notes', { u: 6, v: 7, i: 5, n: 8, duration: 60, due: '2026-12-12T12:00:00Z' }),
    T('tsk-qa', 'fld-q1', 'QA the signup flow', {
      u: 9, v: 8, i: 3, n: 5, steps: [
        { title: 'Sign up on a fresh email', estimated_minutes: 60 },
        { title: 'Break the invite link on purpose', estimated_minutes: 90 },
        { title: 'Check the 2FA fallback', estimated_minutes: 90 },
      ],
    }),
    T('tsk-support', 'fld-q1', 'Brief the support team', { u: 4, v: 6, i: 5, n: 7, duration: 45, deps: ['tsk-notes'] }),
    T('tsk-status', 'fld-q1', 'Set up status page', { u: 3, v: 5, i: 4, n: 4, duration: 90, deps: ['tsk-qa'] }),
    T('tsk-launch-mail', 'fld-q1', 'Launch email sequence', {
      u: 7, v: 8, i: 7, n: 5, steps: [
        { title: 'Announcement to the waitlist', estimated_minutes: 60, done: 1 },
        { title: 'Follow-up to trialists', estimated_minutes: 60 },
        { title: 'Win-back for churned trials', estimated_minutes: 60 },
        { title: 'Check every link', estimated_minutes: 30 },
      ],
    }),
    T('tsk-metrics', 'fld-q1', 'Post-launch metrics dashboard', { u: 2, v: 6, i: 8, n: 4, duration: 120, horizon: 'long_term' }),
    T('tsk-standup', 'fld-q1', 'Weekly launch standup', { u: 6, v: 5, i: 3, n: 4, duration: 30, repeat: 'weekly', interval: 1, due: '2026-12-08T09:00:00Z' }),
    T('tsk-deprecate', 'fld-q1', 'Deprecate the old pricing table', { u: 4, v: 4, i: 2, n: 3, duration: 60 }),
    T('tsk-legal', 'fld-q1', 'Legal review of terms', { u: 8, v: 7, i: 2, n: 5, duration: 90, deps: ['tsk-price'] }),
    T('tsk-demo', 'fld-q1', 'Record demo video', {
      u: 5, v: 7, i: 8, n: 6, reminder: 'before_1d', due: '2026-12-15T15:00:00Z', steps: [
        { title: 'Write the voiceover script', estimated_minutes: 60 },
        { title: 'Capture the happy path', estimated_minutes: 60 },
        { title: 'Cut and caption', estimated_minutes: 90 },
      ],
    }),

    // Client onboarding — 6 open
    T('tsk-check', 'fld-onb', 'Onboarding checklist template', { u: 5, v: 7, i: 4, n: 6, duration: 90 }),
    T('tsk-welcome', 'fld-onb', 'Welcome call script', { u: 4, v: 6, i: 5, n: 4, duration: 45, deps: ['tsk-check'] }),
    T('tsk-import', 'fld-onb', 'Data import runbook', { u: 3, v: 6, i: 3, n: 3, duration: 120 }),
    T('tsk-trial', 'fld-onb', 'Trial expiry email', { u: 6, v: 5, i: 3, n: 2, duration: 30, repeat: 'monthly', interval: 1, due: '2026-12-20T10:00:00Z' }),
    T('tsk-health', 'fld-onb', 'Draft a customer health score', { u: 2, v: 5, i: 7, n: 4, duration: 180, horizon: 'long_term', deps: ['tsk-metrics'] }),
    T('tsk-audit', 'fld-onb', 'Audit 20 old accounts', { u: 7, v: 4, i: 2, n: 3, duration: 240 }),

    // Personal admin — 3 open
    T('tsk-passport', 'fld-admin', 'Renew passport', { u: 9, v: 8, i: 1, n: 2, duration: 120, horizon: 'long_term', due: '2026-12-18T16:00:00Z', reminder: 'due_time', notes: [{ body: 'Photos at the chemist on the high street — they still do same-day.' }] }),
    T('tsk-receipts', 'fld-admin', 'File Q4 receipts', { u: 5, v: 4, i: 1, n: 1, duration: 60 }),
    T('tsk-plants', 'fld-admin', 'Water the plants', { u: 6, v: 5, i: 2, n: 1, duration: 10, horizon: 'ongoing', repeat: 'weekly', interval: 1, due: '2026-12-07T08:00:00Z' }),

    // Reading list — 3 open
    T('tsk-shape', 'fld-read', 'Read Shape Up', {
      u: 2, v: 5, i: 8, n: 3, horizon: 'long_term', steps: [
        { title: 'Chapter 1–3', estimated_minutes: 60 },
        { title: 'Chapter 4–6', estimated_minutes: 60 },
        { title: 'Chapter 7–9', estimated_minutes: 60 },
        { title: 'Chapter 10–12', estimated_minutes: 60 },
        { title: 'Notes for the team', estimated_minutes: 60 },
      ],
    }),
    T('tsk-deepwork', 'fld-read', 'Write up notes on Deep Work', { u: 3, v: 4, i: 7, n: 2, duration: 45, horizon: 'ongoing' }),
    T('tsk-books', 'fld-read', 'Pick the next three books', { u: 2, v: 3, i: 6, n: 1, duration: 20, horizon: 'ongoing' }),

    // completed, hidden by default
    T('tsk-done-1', 'fld-q1', 'Draft the launch plan', { u: 6, v: 7, i: 4, n: 5, duration: 90, completed: '2026-12-02T11:00:00Z' }),
    T('tsk-done-2', 'fld-onb', 'Send the welcome pack', { u: 5, v: 5, i: 3, n: 3, duration: 30, completed: '2026-12-03T09:30:00Z' }),
    T('tsk-done-3', 'fld-admin', 'Pay the council tax', { u: 8, v: 6, i: 1, n: 1, duration: 15, completed: '2026-12-01T18:00:00Z' }),
  ];

  const insTask = db.prepare(`INSERT INTO tasks
    (id, user_id, field_id, title, description, urgency, value, interest, influence, goal_horizon, duration,
     duration_source, completed_at, series_id, repeat_frequency, repeat_interval, due_at,
     reminder_mode, reminder_at, reminded_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insStep = db.prepare('INSERT INTO task_steps (id, task_id, position, title, estimated_minutes, done) VALUES (?,?,?,?,?,?)');
  const insDep = db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?,?)');
  const insNote = db.prepare('INSERT INTO task_notes (id, task_id, body, created_at, promoted_task_id, promoted_step_id, refined_at) VALUES (?,?,?,?,?,?,?)');

  let day = 0;
  for (const t of tasks) {
    const created = iso(Date.now() - (30 - day++) * 86400000);
    const durationSource = t.steps.length ? 'steps' : 'manual';
    const duration = t.steps.length
      ? t.steps.reduce((s, x) => s + (x.estimated_minutes ?? 0), 0)
      : t.duration;
    const reminderAt = resolveReminder(t.reminder_mode, t.due_at, null);
    insTask.run(
      t.id, userId, t.field_id, t.title, t.description, t.urgency, t.value, t.interest, t.influence,
      t.goal_horizon, duration, durationSource, t.completed_at, t.series_id,
      t.repeat_frequency, t.repeat_interval, t.due_at, t.reminder_mode, reminderAt, null,
      created, created,
    );
    t.steps.forEach((s, i) => insStep.run(randomUUID(), t.id, i, s.title, s.estimated_minutes ?? null, s.done ? 1 : 0));
    for (const d of t.deps) insDep.run(t.id, d);
    t.notes.forEach((n, i) => insNote.run(randomUUID(), t.id, n.body, iso(Date.now() - (4 + i) * 86400000), null, null, null));
  }
}

export function resolveReminder(mode, dueAt, customAt) {
  if (mode === 'off' || !mode) return null;
  if (mode === 'custom') return customAt || null;
  if (!dueAt) return null;
  const due = new Date(dueAt).getTime();
  if (mode === 'due_time') return new Date(due).toISOString();
  if (mode === 'before_1h') return new Date(due - 3600000).toISOString();
  if (mode === 'before_1d') return new Date(due - 86400000).toISOString();
  return null;
}

/* ---------------- read ---------------- */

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

export function getState() {
  const userId = uid();
  const fields = db.prepare('SELECT * FROM fields WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at, rowid').all(userId).map((f) => ({
    id: f.id, name: f.name, description: f.description, color: f.color, emoji: f.emoji ?? null,
    priorityUrgency: f.priority_urgency ?? null, shareToken: f.share_token ?? null, createdAt: f.created_at, rev: f.rev ?? 0,
  }));
  const tasks = db.prepare('SELECT * FROM tasks WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at, rowid').all(userId).map(camelTask);
  const steps = db.prepare(`SELECT s.* FROM task_steps s JOIN tasks t ON t.id = s.task_id
    WHERE t.user_id = ? AND t.deleted_at IS NULL ORDER BY s.position, s.rowid`).all(userId).map((s) => ({
    id: s.id, taskId: s.task_id, position: s.position, title: s.title,
    estimatedMinutes: s.estimated_minutes, done: !!s.done,
  }));
  const deps = db.prepare(`SELECT d.* FROM task_dependencies d JOIN tasks t ON t.id = d.task_id
    WHERE t.user_id = ? AND t.deleted_at IS NULL`).all(userId).map((d) => ({
    taskId: d.task_id, dependsOnTaskId: d.depends_on_task_id,
  }));
  const notes = db.prepare(`SELECT n.* FROM task_notes n JOIN tasks t ON t.id = n.task_id
    WHERE t.user_id = ? AND t.deleted_at IS NULL ORDER BY n.created_at DESC, n.rowid DESC`).all(userId).map((n) => ({
    id: n.id, taskId: n.task_id, body: n.body, createdAt: n.created_at,
    promotedTaskId: n.promoted_task_id, promotedStepId: n.promoted_step_id, refinedAt: n.refined_at,
  }));
  return { fields, tasks, steps, deps, notes };
}

/* ---------------- fields ---------------- */

/**
 * A field can set its own urgency share for the priority score. Only a whole
 * number from 0 to 100 counts; anything else, including null, means "use the
 * account's mix".
 */
export function fieldShare(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

export function fieldEmoji(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s && s.length <= 24 ? s : null;
}

export function createField({ name, description, color, emoji, priorityUrgency }) {
  const id = `fld-${randomUUID()}`;
  const stamp = now();
  db.prepare('INSERT INTO fields (id, user_id, name, description, color, emoji, priority_urgency, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, uid(), name, description ?? null, color ?? null, fieldEmoji(emoji), fieldShare(priorityUrgency), stamp, stamp);
  return id;
}

export function updateField(id, { name, description, color, emoji, priorityUrgency }) {
  const userId = uid();
  const f = db.prepare('SELECT * FROM fields WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, userId);
  if (!f) throw new HttpError(404, 'Field not found');
  db.prepare('UPDATE fields SET name = ?, description = ?, color = ?, emoji = ?, priority_urgency = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?')
    .run(name ?? f.name, description === undefined ? f.description : description, color === undefined ? f.color : color,
      emoji === undefined ? f.emoji : fieldEmoji(emoji),
      priorityUrgency === undefined ? f.priority_urgency : fieldShare(priorityUrgency), now(), id, userId);
}

export function deleteField(id) {
  return tx(() => {
    // The field and everything under it become tombstones in one commit, so a
    // sync client learns they went away instead of resurrecting them later.
    const userId = uid();
    const stamp = now();
    db.prepare(`UPDATE tasks SET deleted_at = ?, updated_at = ?, rev = rev + 1
      WHERE field_id = ? AND user_id = ? AND deleted_at IS NULL`).run(stamp, stamp, id, userId);
    db.prepare(`DELETE FROM task_dependencies
      WHERE task_id IN (SELECT id FROM tasks WHERE field_id = ? AND user_id = ?)
         OR depends_on_task_id IN (SELECT id FROM tasks WHERE field_id = ? AND user_id = ?)`).run(id, userId, id, userId);
    // Deleting a field also turns off its public link and viewer list, so an undo starts private.
    db.prepare('UPDATE fields SET share_token = NULL, deleted_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?')
      .run(stamp, stamp, id, userId);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'field_viewers'").get()) {
      db.prepare(`DELETE FROM field_viewers WHERE field_id = ?
        AND EXISTS (SELECT 1 FROM fields WHERE id = ? AND user_id = ?)`).run(id, id, userId);
    }
    return { deleted: id };
  });
}

/**
 * Turns the read-only public link for a field on or off. The token is an
 * unguessable path part; it is not a sync row, so it does not change rev or
 * push other devices around.
 */
export function setFieldShare(id, shared) {
  const userId = uid();
  const f = db.prepare('SELECT id, share_token FROM fields WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, userId);
  if (!f) throw new HttpError(404, 'Field not found');
  if (!shared) {
    db.prepare('UPDATE fields SET share_token = NULL WHERE id = ? AND user_id = ?').run(id, userId);
    return null;
  }
  if (f.share_token) return f.share_token;
  const token = randomBytes(24).toString('hex');
  db.prepare('UPDATE fields SET share_token = ? WHERE id = ? AND user_id = ?').run(token, id, userId);
  return token;
}

/**
 * The read-only public view of one shared field. It returns only the field
 * and its live tasks with steps; notes, reminders, other fields and account
 * details never leave the server here.
 */
export function getPublicField(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) return null;
  const f = db.prepare('SELECT * FROM fields WHERE share_token = ? AND deleted_at IS NULL').get(token);
  if (!f) return null;
  const stepQuery = db.prepare('SELECT title, estimated_minutes, done FROM task_steps WHERE task_id = ? ORDER BY position, rowid');
  // Only the data the public share page shows; no scores, durations, ids or timestamps.
  const tasks = db.prepare('SELECT * FROM tasks WHERE user_id = ? AND field_id = ? AND deleted_at IS NULL ORDER BY created_at, rowid')
    .all(f.user_id, f.id).map((t) => ({
      title: t.title, description: t.description,
      completedAt: t.completed_at, dueAt: t.due_at,
      repeatFrequency: t.repeat_frequency, repeatInterval: t.repeat_interval,
      steps: stepQuery.all(t.id).map((s) => ({ title: s.title, estimatedMinutes: s.estimated_minutes, done: !!s.done })),
    }));
  return {
    field: {
      name: f.name, description: f.description, color: f.color, emoji: f.emoji ?? null,
    },
    tasks,
  };
}

/* ---------------- tasks ---------------- */

function normaliseSteps(steps) {
  return (steps || []).map((s, i) => ({
    id: s.id && String(s.id).length > 8 ? s.id : randomUUID(),
    position: i,
    title: String(s.title ?? '').trim(),
    estimatedMinutes: s.estimatedMinutes === null || s.estimatedMinutes === undefined || s.estimatedMinutes === '' ? null : Number(s.estimatedMinutes),
    done: s.done ? true : false,
  })).filter((s) => s.title);
}

function writeSteps(taskId, steps) {
  db.prepare('DELETE FROM task_steps WHERE task_id = ?').run(taskId);
  const ins = db.prepare('INSERT INTO task_steps (id, task_id, position, title, estimated_minutes, done) VALUES (?,?,?,?,?,?)');
  for (const s of steps) ins.run(s.id, taskId, s.position, s.title, s.estimatedMinutes, s.done ? 1 : 0);
}

function writeDeps(taskId, dependsOn) {
  db.prepare('DELETE FROM task_dependencies WHERE task_id = ?').run(taskId);
  const ins = db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?,?)');
  for (const dep of dependsOn || []) {
    if (dep === taskId) continue;
    if (!db.prepare('SELECT id FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(dep, uid())) {
      throw new HttpError(400, 'One of those dependencies no longer exists');
    }
    if (wouldCycle(taskId, dep)) throw new HttpError(400, cycleMessage(taskId, dep));
    ins.run(taskId, dep);
  }
}

/** Would taskId -> dep close a loop? True when dep already (transitively) waits on taskId. */
export function wouldCycle(taskId, dep) {
  const rows = db.prepare(`SELECT d.task_id, d.depends_on_task_id FROM task_dependencies d
    JOIN tasks t ON t.id = d.task_id WHERE t.user_id = ? AND t.deleted_at IS NULL`).all(uid());
  const edges = new Map();
  for (const r of rows) {
    if (!edges.has(r.task_id)) edges.set(r.task_id, []);
    edges.get(r.task_id).push(r.depends_on_task_id);
  }
  // adding dep -> ... -> taskId ?
  const stack = [dep];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (cur === taskId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of edges.get(cur) || []) stack.push(next);
  }
  return false;
}

function cycleMessage(taskId, dep) {
  const title = (id) => db.prepare('SELECT title FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, uid())?.title ?? id;
  return `That would create a loop: ${title(taskId)} → ${title(dep)} → … → ${title(taskId)}`;
}

/** A task, its steps, its dependencies and its notes land together or not at all. */
export function createTask(input) {
  return tx(() => createTaskUnsafe(input));
}

function createTaskUnsafe(input) {
  if (!input.fieldId) throw new HttpError(400, 'A task needs a field');
  if (!String(input.title ?? '').trim()) throw new HttpError(400, 'A task needs a title');
  if (!db.prepare('SELECT id FROM fields WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(input.fieldId, uid())) {
    throw new HttpError(400, 'No such field');
  }
  const id = `tsk-${randomUUID()}`;
  const steps = normaliseSteps(input.steps);
  const duration = steps.length
    ? steps.reduce((s, x) => s + (x.estimatedMinutes ?? 0), 0)
    : (input.duration ?? null);
  const durationSource = steps.length ? 'steps' : 'manual';
  const dueAt = input.dueAt || null;
  const reminderMode = input.reminderMode || 'off';
  const createdAt = now();
  db.prepare(`INSERT INTO tasks
    (id, user_id, field_id, title, description, urgency, value, interest, influence, goal_horizon, duration,
     duration_source, completed_at, series_id, repeat_frequency, repeat_interval, due_at,
     reminder_mode, reminder_at, reminded_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, uid(), input.fieldId, String(input.title).trim(), input.description ?? null,
    scoreOrNull(input.urgency), scoreOrNull(input.value), scoreOrNull(input.interest), scoreOrNull(input.influence),
    input.goalHorizon || 'short_term', duration, durationSource, input.completedAt ?? null,
    input.seriesId ?? null, input.repeatFrequency || 'none', Number(input.repeatInterval ?? 1),
    dueAt, reminderMode, resolveReminder(reminderMode, dueAt, input.reminderAt), null,
    createdAt, createdAt,
  );
  writeSteps(id, steps);
  writeDeps(id, input.dependsOn);
  for (const body of input.notes || []) {
    if (String(body).trim()) addNote(id, body);
  }
  return id;
}

function scoreOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 10) throw new HttpError(400, 'Scores are whole numbers from 1 to 10');
  return n;
}

export function updateTask(id, patch) {
  return tx(() => updateTaskUnsafe(id, patch));
}

function updateTaskUnsafe(id, patch) {
  const userId = uid();
  const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, userId);
  if (!t) throw new HttpError(404, 'Task not found');

  const pick = (key, col) => (patch[key] === undefined ? t[col] : patch[key]);
  const title = String(pick('title', 'title') ?? '').trim();
  if (!title) throw new HttpError(400, 'A task needs a title');

  const fieldId = pick('fieldId', 'field_id');
  if (fieldId !== t.field_id
    && !db.prepare('SELECT id FROM fields WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(fieldId, userId)) {
    throw new HttpError(400, 'No such field');
  }
  const dueAt = patch.dueAt === undefined ? t.due_at : (patch.dueAt || null);
  const reminderMode = patch.reminderMode === undefined ? t.reminder_mode : (patch.reminderMode || 'off');
  const explicitReminderAt = patch.reminderAt === undefined ? t.reminder_at : patch.reminderAt;

  const stepsProvided = patch.steps !== undefined;
  const steps = stepsProvided ? normaliseSteps(patch.steps) : null;
  const oldStepDone = stepsProvided
    ? new Map(db.prepare('SELECT id, done FROM task_steps WHERE task_id = ?').all(id).map((s) => [s.id, !!s.done]))
    : null;
  const existingDuration = t.duration;

  let duration;
  let durationSource;
  if (stepsProvided && steps.length) {
    duration = steps.reduce((s, x) => s + (x.estimatedMinutes ?? 0), 0);
    durationSource = 'steps';
  } else if (stepsProvided) {
    // switched back to manual: keep the last summed value as the starting number (§6)
    duration = patch.duration === undefined ? existingDuration : patch.duration;
    durationSource = 'manual';
  } else {
    duration = patch.duration === undefined ? t.duration : patch.duration;
    durationSource = patch.durationSource === undefined ? t.duration_source : patch.durationSource;
  }

  // A new reminder time is a new reminder: clear the shown flag so it fires again.
  const reminderMoved = patch.reminderMode !== undefined || patch.reminderAt !== undefined || patch.dueAt !== undefined;

  db.prepare(`UPDATE tasks SET field_id=?, title=?, description=?, urgency=?, value=?, interest=?, influence=?,
    goal_horizon=?, duration=?, duration_source=?, completed_at=?, repeat_frequency=?, repeat_interval=?,
    due_at=?, reminder_mode=?, reminder_at=?, reminded_at=?, updated_at=?, rev = rev + 1 WHERE id=? AND user_id=?`).run(
    fieldId, title, pick('description', 'description'),
    pick('urgency', 'urgency') === null ? null : scoreOrNull(pick('urgency', 'urgency')),
    pick('value', 'value') === null ? null : scoreOrNull(pick('value', 'value')),
    pick('interest', 'interest') === null ? null : scoreOrNull(pick('interest', 'interest')),
    pick('influence', 'influence') === null ? null : scoreOrNull(pick('influence', 'influence')),
    pick('goalHorizon', 'goal_horizon'), duration, durationSource,
    patch.completedAt === undefined ? t.completed_at : patch.completedAt,
    pick('repeatFrequency', 'repeat_frequency'), Number(pick('repeatInterval', 'repeat_interval') ?? 1),
    dueAt, reminderMode,
    resolveReminder(reminderMode, dueAt, explicitReminderAt),
    reminderMoved ? null : t.reminded_at,
    now(), id, userId,
  );

  if (stepsProvided) {
    writeSteps(id, steps);
    // Completion follows the steps only when a step is added, removed or ticked.
    const stepStateChanged = steps.some((s) => oldStepDone.get(s.id) !== s.done) || steps.length !== oldStepDone.size;
    if (stepStateChanged) applyStepCompletionRule(id);
  }
  if (patch.dependsOn !== undefined) writeDeps(id, patch.dependsOn);

  // Editing one occurrence versus the whole series: when asked, copy the shared
  // fields to every sibling occurrence. Due dates, completion state, skip/pause
  // state and progress stay per occurrence. Completed siblings keep their steps
  // and dependencies so their history is not rewritten.
  if (patch.seriesScope === 'series' && t.repeat_frequency !== 'none') {
    const seriesKey = t.series_id || t.id;
    const siblings = db.prepare(
      'SELECT id, completed_at FROM tasks WHERE user_id = ? AND deleted_at IS NULL AND id <> ? AND (id = ? OR series_id = ?)'
    ).all(userId, id, seriesKey, seriesKey);
    const siblingPatch = { ...patch };
    delete siblingPatch.seriesScope;
    // Preserve each sibling's own due date and completion state.
    delete siblingPatch.dueAt;
    delete siblingPatch.reminderAt;
    delete siblingPatch.completedAt;
    for (const sib of siblings) {
      const sp = { ...siblingPatch };
      if (sib.completed_at) {
        delete sp.steps;
        delete sp.dependsOn;
      }
      updateTaskUnsafe(sib.id, sp);
    }
  }

  return getTaskWithDeps(id);
}

export function getTaskWithDeps(id) {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, uid());
  if (!t) return null;
  const steps = db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY position').all(id);
  const deps = db.prepare('SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?').all(id);
  return { ...camelTask(t), steps, dependsOn: deps.map((d) => d.depends_on_task_id) };
}

export function deleteTask(id) {
  softDeleteTask(id);
}

/*
 * Deleting writes a tombstone rather than removing the row: the task disappears
 * from every read, but its id and deletion time survive for sync. The steps, notes
 * and dependency links stay attached and are filtered out with their task.
 */
function softDeleteTask(id) {
  const stamp = now();
  const res = db.prepare('UPDATE tasks SET deleted_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ? AND deleted_at IS NULL')
    .run(stamp, stamp, id, uid());
  // Nothing changed means this is not the caller's task: leave its edges alone.
  if (!res.changes) return;
  // A tombstoned task must stop blocking the tasks that waited on it, exactly as
  // the old cascade did, or a live row would show "blocked by 1" with no blocker.
  db.prepare('DELETE FROM task_dependencies WHERE task_id = ? OR depends_on_task_id = ?').run(id, id);
}

/** Marks the owning task dirty after a change to one of its child rows. */
function touchTask(id) {
  db.prepare('UPDATE tasks SET updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?').run(now(), id, uid());
}

function addDays(d, n) { const x = new Date(d); x.setDate(x.getDate() + n); return x; }
function addMonths(d, n) {
  const x = new Date(d);
  const day = x.getDate();
  x.setDate(1);
  x.setMonth(x.getMonth() + n);
  const last = new Date(x.getFullYear(), x.getMonth() + 1, 0).getDate();
  x.setDate(Math.min(day, last));
  return x;
}

export function advanceDue(dueAt, frequency, interval) {
  const base = dueAt ? new Date(dueAt) : new Date();
  const n = Math.max(1, Number(interval) || 1);
  if (frequency === 'daily') return addDays(base, n).toISOString();
  if (frequency === 'weekly') return addDays(base, 7 * n).toISOString();
  if (frequency === 'monthly') return addMonths(base, n).toISOString();
  return base.toISOString();
}

/** Completing writes the row, clears the reminder and may create the next occurrence: one transaction. */
export function completeTask(id, opts = {}) {
  return tx(() => completeTaskUnsafe(id, opts));
}

function completeTaskUnsafe(id, { skip = false } = {}) {
  const userId = uid();
  const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, userId);
  if (!t) throw new HttpError(404, 'Task not found');
  if (!skip) {
    const steps = db.prepare('SELECT done FROM task_steps WHERE task_id = ?').all(id);
    if (steps.some((s) => !s.done)) throw new HttpError(400, 'Finish all steps before you complete this task');
  }
  const stamp = now();
  const recurring = t.repeat_frequency !== 'none';
  const resumeAt = skip && recurring ? advanceDue(t.due_at, t.repeat_frequency, t.repeat_interval) : null;
  db.prepare(`UPDATE tasks SET completed_at = ?, reminded_at = NULL, skipped_at = ?,
    resume_due_at = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?`).run(stamp, skip ? stamp : null, resumeAt, stamp, id, userId);

  if (!skip && t.repeat_frequency !== 'none') {
    const steps = db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY position').all(id);
    const deps = db.prepare('SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?').all(id);
    const nextDue = advanceDue(t.due_at, t.repeat_frequency, t.repeat_interval);
    const newId = `tsk-${randomUUID()}`;
    db.prepare(`INSERT INTO tasks
      (id, user_id, field_id, title, description, urgency, value, interest, influence, goal_horizon, duration,
       duration_source, completed_at, series_id, repeat_frequency, repeat_interval, due_at,
       reminder_mode, reminder_at, reminded_at, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      newId, userId, t.field_id, t.title, t.description, t.urgency, t.value, t.interest, t.influence,
      t.goal_horizon, t.duration, t.duration_source, null, t.series_id || id,
      t.repeat_frequency, t.repeat_interval, nextDue, t.reminder_mode,
      resolveReminder(t.reminder_mode, nextDue, t.reminder_at), null, now(), now(),
    );
    const insStep = db.prepare('INSERT INTO task_steps (id, task_id, position, title, estimated_minutes, done) VALUES (?,?,?,?,?,?)');
    for (const s of steps) insStep.run(randomUUID(), newId, s.position, s.title, s.estimated_minutes, 0);
    const insDep = db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?,?)');
    for (const d of deps) insDep.run(newId, d.depends_on_task_id);
    return { nextTaskId: newId };
  }
  return { nextTaskId: null };
}

/*
 * A task with steps is complete only when every step is done, in any order.
 * The task opens again when a step is cleared. Tasks with no steps keep their
 * own state.
 */
function applyStepCompletionRule(taskId) {
  const steps = db.prepare('SELECT done FROM task_steps WHERE task_id = ?').all(taskId);
  if (!steps.length) return;
  const t = db.prepare('SELECT completed_at FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(taskId, uid());
  if (!t) return;
  if (steps.every((s) => s.done)) {
    if (!t.completed_at) completeTaskUnsafe(taskId);
  } else if (t.completed_at) {
    db.prepare('UPDATE tasks SET completed_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?')
      .run(now(), taskId, uid());
  }
}

/**
 * Puts completion back exactly as it was, without the side effects of complete or
 * reopen: no new occurrence, no reminder rewritten. Used by Undo.
 */
export function restoreTaskState(id, { completedAt = null, skippedAt = null, resumeDueAt = null } = {}) {
  const clean = (value) => {
    if (value === null || value === undefined || value === '') return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new HttpError(400, 'That date is not valid');
    return date.toISOString();
  };
  const res = db.prepare(`UPDATE tasks SET completed_at = ?, skipped_at = ?, resume_due_at = ?, updated_at = ?, rev = rev + 1
    WHERE id = ? AND user_id = ?`).run(clean(completedAt), clean(skippedAt), clean(resumeDueAt), now(), id, uid());
  if (!res.changes) throw new HttpError(404, 'Task not found');
}

export function reopenTask(id) {
  db.prepare('UPDATE tasks SET completed_at = NULL, skipped_at = NULL, resume_due_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?')
    .run(now(), id, uid());
}

/**
 * Resuming a paused series creates the occurrence the skip held back, on the date
 * recorded when it was skipped (skipped due date + the interval).
 */
export function resumeSeries(id) {
  return tx(() => resumeSeriesUnsafe(id));
}

function resumeSeriesUnsafe(id) {
  const userId = uid();
  const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, userId);
  if (!t) throw new HttpError(404, 'Task not found');
  if (!t.resume_due_at) throw new HttpError(400, 'This series is not paused');

  const steps = db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY position').all(id);
  const deps = db.prepare('SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?').all(id);
  const newId = `tsk-${randomUUID()}`;
  const nextDue = t.resume_due_at;

  db.prepare(`INSERT INTO tasks
    (id, user_id, field_id, title, description, urgency, value, interest, influence, goal_horizon, duration,
     duration_source, completed_at, series_id, repeat_frequency, repeat_interval, due_at,
     reminder_mode, reminder_at, reminded_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    newId, userId, t.field_id, t.title, t.description, t.urgency, t.value, t.interest, t.influence,
    t.goal_horizon, t.duration, t.duration_source, null, t.series_id || t.id,
    t.repeat_frequency, t.repeat_interval, nextDue, t.reminder_mode,
    resolveReminder(t.reminder_mode, nextDue, t.reminder_at), null, now(), now(),
  );

  const insStep = db.prepare('INSERT INTO task_steps (id, task_id, position, title, estimated_minutes, done) VALUES (?,?,?,?,?,0)');
  for (const s of steps) insStep.run(randomUUID(), newId, s.position, s.title, s.estimated_minutes);
  const insDep = db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?,?)');
  for (const d of deps) insDep.run(newId, d.depends_on_task_id);

  db.prepare('UPDATE tasks SET resume_due_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?').run(now(), id, userId);
  return { nextTaskId: newId, dueAt: nextDue };
}




export function moveTask(id, { fieldId, copy = false, copyDependencies = false }) {
  return tx(() => moveTaskUnsafe(id, { fieldId, copy, copyDependencies }));
}

function moveTaskUnsafe(id, { fieldId, copy = false, copyDependencies = false }) {
  const userId = uid();
  const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, userId);
  if (!t) throw new HttpError(404, 'Task not found');
  if (!db.prepare('SELECT id FROM fields WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(fieldId, userId)) throw new HttpError(400, 'No such field');
  const steps = db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY position').all(id);
  const deps = db.prepare('SELECT depends_on_task_id FROM task_dependencies WHERE task_id = ?').all(id);
  const notes = db.prepare('SELECT * FROM task_notes WHERE task_id = ? ORDER BY created_at DESC').all(id);

  if (!copy) {
    db.prepare('UPDATE tasks SET field_id = ?, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?').run(fieldId, now(), id, userId);
    return { taskId: id };
  }

  const newId = `tsk-${randomUUID()}`;
  db.prepare(`INSERT INTO tasks
    (id, user_id, field_id, title, description, urgency, value, interest, influence, goal_horizon, duration,
     duration_source, completed_at, series_id, repeat_frequency, repeat_interval, due_at,
     reminder_mode, reminder_at, reminded_at, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    newId, userId, fieldId, t.title, t.description, t.urgency, t.value, t.interest, t.influence,
    t.goal_horizon, t.duration, t.duration_source, null, null, t.repeat_frequency, t.repeat_interval,
    t.due_at, t.reminder_mode, t.reminder_at, null, now(), now(),
  );
  const insStep = db.prepare('INSERT INTO task_steps (id, task_id, position, title, estimated_minutes, done) VALUES (?,?,?,?,?,?)');
  for (const s of steps) insStep.run(randomUUID(), newId, s.position, s.title, s.estimated_minutes, 0);
  const insDep = db.prepare('INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_task_id) VALUES (?,?)');
  if (copyDependencies) for (const d of deps) insDep.run(newId, d.depends_on_task_id);
  const insNote = db.prepare('INSERT INTO task_notes (id, task_id, body, created_at) VALUES (?,?,?,?)');
  for (const n of notes) insNote.run(randomUUID(), newId, n.body, n.created_at);
  return { taskId: newId };
}

export function setStepDone(stepId, done) {
  return tx(() => {
    const step = db.prepare(`SELECT s.task_id FROM task_steps s JOIN tasks t ON t.id = s.task_id
      WHERE s.id = ? AND t.user_id = ? AND t.deleted_at IS NULL`).get(stepId, uid());
    if (!step) throw new HttpError(404, 'Step not found');
    db.prepare('UPDATE task_steps SET done = ? WHERE id = ?').run(done ? 1 : 0, stepId);
    touchTask(step.task_id);
    applyStepCompletionRule(step.task_id);
  });
}

export function addNote(taskId, body) {
  const id = `note-${randomUUID()}`;
  if (!db.prepare('SELECT id FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(taskId, uid())) {
    throw new HttpError(404, 'Task not found');
  }
  db.prepare('INSERT INTO task_notes (id, task_id, body, created_at) VALUES (?,?,?,?)').run(id, taskId, body, now());
  touchTask(taskId);
  return id;
}

export function deleteNote(id) {
  const n = db.prepare(`SELECT n.task_id FROM task_notes n JOIN tasks t ON t.id = n.task_id
    WHERE n.id = ? AND t.user_id = ? AND t.deleted_at IS NULL`).get(id, uid());
  if (!n) return; // someone else's note, or already gone
  db.prepare('DELETE FROM task_notes WHERE id = ?').run(id);
  touchTask(n.task_id);
}

export function promoteNote(noteId, mode) {
  return tx(() => promoteNoteUnsafe(noteId, mode));
}

function promoteNoteUnsafe(noteId, mode) {
  const n = db.prepare(`SELECT n.* FROM task_notes n JOIN tasks t ON t.id = n.task_id
    WHERE n.id = ? AND t.user_id = ? AND t.deleted_at IS NULL`).get(noteId, uid());
  if (!n) throw new HttpError(404, 'Note not found');
  const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(n.task_id, uid());
  if (!t) throw new HttpError(404, 'Task not found');
  const firstLine = n.body.split('\n')[0].trim().slice(0, 120);

  if (mode === 'make-task') {
    const newId = createTask({
      fieldId: t.field_id,
      title: firstLine,
      description: n.body,
      urgency: t.urgency, value: t.value, interest: t.interest, influence: t.influence,
      goalHorizon: t.goal_horizon,
    });
    db.prepare('UPDATE task_notes SET promoted_task_id = ? WHERE id = ?').run(newId, noteId);
    return { taskId: newId };
  }
  if (mode === 'make-step') {
    const count = db.prepare('SELECT COUNT(*) AS c FROM task_steps WHERE task_id = ?').get(t.id).c;
    const stepId = randomUUID();
    db.prepare('INSERT INTO task_steps (id, task_id, position, title, estimated_minutes, done) VALUES (?,?,?,?,?,0)')
      .run(stepId, t.id, count, firstLine, null);
    const all = db.prepare('SELECT * FROM task_steps WHERE task_id = ? ORDER BY position').all(t.id);
    const sum = all.reduce((s, x) => s + (x.estimated_minutes ?? 0), 0);
    db.prepare('UPDATE tasks SET duration_source = ?, duration = ?, updated_at = ?, rev = rev + 1 WHERE id = ?').run('steps', sum, now(), t.id);
    db.prepare('UPDATE task_notes SET promoted_step_id = ? WHERE id = ?').run(stepId, noteId);
    return { taskId: t.id, stepId };
  }
  if (mode === 'refine') {
    db.prepare('UPDATE task_notes SET refined_at = ? WHERE id = ?').run(now(), noteId);
    return { taskId: t.id };
  }
  throw new HttpError(400, 'Unknown promotion');
}

/** Records that this task's reminder has been shown, so it fires once. */
export function markReminded(id) {
  const res = db.prepare('UPDATE tasks SET reminded_at = ?, updated_at = ?, rev = rev + 1\n    WHERE id = ? AND user_id = ? AND completed_at IS NULL').run(now(), now(), id, uid());
  if (!res.changes) throw new HttpError(404, 'Task not found');
}

export function snoozeReminder(id) {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, uid());
  if (!t) throw new HttpError(404, 'Task not found');
  const base = t.reminder_at ? new Date(t.reminder_at) : new Date();
  const at = new Date(Math.max(base.getTime(), Date.now()) + 10 * 60000).toISOString();
  db.prepare('UPDATE tasks SET reminder_at = ?, reminded_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?').run(at, now(), id, uid());
}

/*
 * Bulk actions are one request and one commit (§16). Either every row changes or
 * none does: a missing task, a missing field or a refused write rolls the lot back.
 */
export const BULK_LIMIT = 500;

export function bulkTaskAction({ action, ids, fieldId = null, copy = false, copyDependencies = false }) {
  if (!Array.isArray(ids) || ids.length === 0) throw new HttpError(400, 'Select at least one task');
  const unique = [...new Set(ids.map(String))];
  if (unique.length > BULK_LIMIT) throw new HttpError(400, `At most ${BULK_LIMIT} tasks in one action`);

  const userId = uid();
  const tasks = unique.map((id) => {
    const t = db.prepare('SELECT * FROM tasks WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, userId);
    if (!t) throw new HttpError(404, 'One of those tasks no longer exists');
    return t;
  });

  if (action === 'complete') {
    // Completing only touches the rows it applies to (§16): an already-done task
    // or a task with open steps is left alone.
    const open = tasks.filter((t) => !t.completed_at
      && !db.prepare('SELECT 1 FROM task_steps WHERE task_id = ? AND done = 0').get(t.id));
    return tx(() => {
      // The rows each completion adds are named, so Undo can remove them again.
      const created = [];
      for (const t of open) {
        const result = completeTaskUnsafe(t.id);
        if (result.nextTaskId) created.push(result.nextTaskId);
      }
      return { action, affected: open.length, skipped: tasks.length - open.length, created };
    });
  }

  if (action === 'delete') {
    return tx(() => {
      for (const t of tasks) softDeleteTask(t.id);
      return { action, affected: tasks.length, skipped: 0 };
    });
  }

  if (action === 'move') {
    if (!fieldId) throw new HttpError(400, 'A move needs a destination field');
    if (!db.prepare('SELECT id FROM fields WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(fieldId, userId)) throw new HttpError(400, 'No such field');
    return tx(() => {
      const created = [];
      for (const t of tasks) {
        const result = moveTaskUnsafe(t.id, { fieldId, copy, copyDependencies });
        if (result.taskId && result.taskId !== t.id) created.push(result.taskId);
      }
      return { action, affected: tasks.length, skipped: 0, created };
    });
  }

  throw new HttpError(400, 'Unknown bulk action');
}

export function closeDb() {
  try { db.close(); } catch { /* already closed */ }
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const count = db.prepare('SELECT COUNT(*) AS c FROM fields WHERE user_id = ?').get(LOCAL_USER).c;
if (count === 0) {
  seed(LOCAL_USER);
  console.log('seeded the database with the mockup fields and tasks');
}


export function restoreTask(id, dependsOn) {
  return tx(() => {
    const userId = uid();
    const t = db.prepare('SELECT id FROM tasks WHERE id = ? AND user_id = ?').get(id, userId);
    if (!t) throw new HttpError(404, 'Task not found');
    const stamp = now();
    db.prepare('UPDATE tasks SET deleted_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?')
      .run(stamp, id, userId);
    if (dependsOn !== undefined) writeDeps(id, dependsOn);
    return getTaskWithDeps(id);
  });
}

export function restoreField(id) {
  return tx(() => {
    const userId = uid();
    const f = db.prepare('SELECT id FROM fields WHERE id = ? AND user_id = ?').get(id, userId);
    if (!f) throw new HttpError(404, 'Field not found');
    const stamp = now();
    db.prepare('UPDATE fields SET deleted_at = NULL, updated_at = ?, rev = rev + 1 WHERE id = ? AND user_id = ?')
      .run(stamp, id, userId);
    db.prepare('UPDATE tasks SET deleted_at = NULL, updated_at = ?, rev = rev + 1 WHERE field_id = ? AND user_id = ? AND deleted_at IS NOT NULL')
      .run(stamp, id, userId);
    return { restored: id };
  });
}
