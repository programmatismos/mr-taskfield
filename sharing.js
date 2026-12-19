/*
 * Per-account viewer access to a field.
 *
 * A field owner adds an email address. The address can be pending: no account
 * needs to exist yet, so the add endpoint cannot reveal which emails have
 * accounts. When an account with that email signs in, it receives the field and
 * its tasks as read-only state; every normal write rule in db.js is scoped to
 * the acting user, so the owner's rows stay out of reach. This table only
 * records who may read which field.
 */
import { db, HttpError } from './db.js';

export const MAX_VIEWERS_PER_FIELD = 5;
export const MAX_SHARED_FIELDS_PER_ACCOUNT = 10;

const NOW = () => new Date().toISOString();
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

const hasViewerTable = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'field_viewers'").get();
const viewerColumns = () => db.prepare('PRAGMA table_info(field_viewers)').all().map((c) => c.name);

// Move an early user_id-based viewer table to email keys. Email also lets an
// owner add a viewer before that person has an account.
if (hasViewerTable() && !viewerColumns().includes('email') && viewerColumns().includes('user_id')) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec('ALTER TABLE field_viewers RENAME TO field_viewers_old');
    db.exec(`CREATE TABLE field_viewers (
      field_id TEXT NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (field_id, email)
    )`);
    db.exec(`INSERT OR IGNORE INTO field_viewers (field_id, email, added_at)
      SELECT v.field_id, lower(u.email), v.added_at
      FROM field_viewers_old v JOIN users u ON u.id = v.user_id`);
    db.exec('DROP TABLE field_viewers_old');
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

db.exec(`
CREATE TABLE IF NOT EXISTS field_viewers (
  field_id TEXT NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (field_id, email)
);

CREATE INDEX IF NOT EXISTS idx_field_viewers_email ON field_viewers(email);
`);

function ownedField(fieldId, ownerId) {
  const field = db.prepare(`SELECT f.id, u.email AS owner_email
    FROM fields f JOIN users u ON u.id = f.user_id
    WHERE f.id = ? AND f.user_id = ? AND f.deleted_at IS NULL`).get(fieldId, ownerId);
  if (!field) throw new HttpError(404, 'Field not found');
  return field;
}

export function listFieldViewers(fieldId, ownerId) {
  ownedField(fieldId, ownerId);
  return db.prepare(`SELECT email, added_at FROM field_viewers
    WHERE field_id = ? ORDER BY added_at, email`).all(fieldId)
    .map((r) => ({ email: r.email, addedAt: r.added_at }));
}

export function addFieldViewer(fieldId, ownerId, rawEmail) {
  const field = ownedField(fieldId, ownerId);
  const email = String(rawEmail ?? '').trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL.test(email)) {
    throw new HttpError(400, 'Enter a valid email address');
  }
  if (email === String(field.owner_email).toLowerCase()) {
    throw new HttpError(400, 'You already own this field');
  }
  const existing = db.prepare('SELECT 1 FROM field_viewers WHERE field_id = ? AND email = ?').get(fieldId, email);
  if (existing) return listFieldViewers(fieldId, ownerId);

  const fieldCount = db.prepare('SELECT COUNT(*) AS n FROM field_viewers WHERE field_id = ?').get(fieldId).n;
  if (fieldCount >= MAX_VIEWERS_PER_FIELD) {
    throw new HttpError(400, `This field already has ${MAX_VIEWERS_PER_FIELD} viewers, the maximum`);
  }
  const sharedCount = db.prepare(`SELECT COUNT(*) AS n FROM field_viewers v
    JOIN fields f ON f.id = v.field_id
    WHERE v.email = ? AND f.deleted_at IS NULL`).get(email).n;
  if (sharedCount >= MAX_SHARED_FIELDS_PER_ACCOUNT) {
    throw new HttpError(400, `That account already has ${MAX_SHARED_FIELDS_PER_ACCOUNT} shared fields, the maximum`);
  }
  db.prepare('INSERT OR IGNORE INTO field_viewers (field_id, email, added_at) VALUES (?,?,?)')
    .run(fieldId, email, NOW());
  return listFieldViewers(fieldId, ownerId);
}

export function removeFieldViewer(fieldId, ownerId, rawEmail) {
  ownedField(fieldId, ownerId);
  const email = String(rawEmail ?? '').trim().toLowerCase();
  db.prepare('DELETE FROM field_viewers WHERE field_id = ? AND email = ?').run(fieldId, email);
  return listFieldViewers(fieldId, ownerId);
}

// Only the properties the read-only field page shows. Scores that feed its
// priority, notes and step details are kept; reminders, durations, series data,
// dependencies, ids of owner rows and timestamps are left out.
const sharedTask = (r) => ({
  id: r.id, fieldId: r.field_id, title: r.title, description: r.description,
  urgency: r.urgency, value: r.value,
  completedAt: r.completed_at, dueAt: r.due_at,
  repeatFrequency: r.repeat_frequency, repeatInterval: r.repeat_interval,
});

const placeholders = (n) => new Array(n).fill('?').join(',');

/**
 * The read-only state fragment for fields shared with this account: the field,
 * its live tasks, their steps and notes. Tokens and owner data stay out.
 */
export function shareStateFor(userId) {
  const empty = { fields: [], tasks: [], steps: [], notes: [] };
  if (!userId) return empty;
  const account = db.prepare('SELECT email FROM users WHERE id = ?').get(userId);
  if (!account) return empty;
  const shared = db.prepare(`SELECT f.*, u.email AS owner_email
    FROM field_viewers v
    JOIN fields f ON f.id = v.field_id
    JOIN users u ON u.id = f.user_id
    WHERE v.email = ? AND f.deleted_at IS NULL
    ORDER BY f.created_at, f.rowid`).all(String(account.email).toLowerCase());
  if (!shared.length) return empty;

  const fields = shared.map((f) => ({
    id: f.id, name: f.name, description: f.description, color: f.color, emoji: f.emoji ?? null,
    priorityUrgency: f.priority_urgency ?? null, readOnly: true, sharedBy: f.owner_email,
  }));

  const ids = fields.map((f) => f.id);
  const marks = placeholders(ids.length);
  const tasks = db.prepare(`SELECT t.* FROM tasks t
    JOIN fields f ON f.id = t.field_id AND f.user_id = t.user_id
    WHERE t.deleted_at IS NULL AND f.deleted_at IS NULL AND f.id IN (${marks})
    ORDER BY t.created_at, t.rowid`).all(...ids).map(sharedTask);

  const taskIds = tasks.map((t) => t.id);
  if (!taskIds.length) return { fields, tasks: [], steps: [], notes: [] };
  const taskMarks = placeholders(taskIds.length);
  const steps = db.prepare(`SELECT * FROM task_steps WHERE task_id IN (${taskMarks})
    ORDER BY position, rowid`).all(...taskIds).map((s) => ({
    id: s.id, taskId: s.task_id, title: s.title,
    estimatedMinutes: s.estimated_minutes, done: !!s.done,
  }));
  const notes = db.prepare(`SELECT * FROM task_notes WHERE task_id IN (${taskMarks})
    ORDER BY created_at DESC, rowid DESC`).all(...taskIds).map((n) => ({
    id: n.id, taskId: n.task_id, body: n.body,
  }));
  return { fields, tasks, steps, notes };
}
