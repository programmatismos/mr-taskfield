/*
 * Profile, plan and licence activation.
 *
 * A licence is a signed string, not a database lookup: the store signs a payload
 * with a shared secret (`LICENSE_SECRET`) and this module verifies it, so a key
 * can be issued without the app being reachable and checked without calling out.
 * The account keeps the row only to remember what was activated and to stop the
 * same key being used on two accounts.
 *
 * Nothing here can change the task rules: it only counts rows and reads columns
 * the auth tables already own. The one write it makes to task tables is the local
 * mode adoption, which changes who owns rows and never what they contain.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { db, HttpError, tx, LOCAL_USER } from './db.js';

const LICENSE_SECRET = process.env.LICENSE_SECRET || 'dev-license-secret';
if (!process.env.LICENSE_SECRET) {
  console.warn('[license] LICENSE_SECRET is not set; keys are checked against the development secret');
}

const KEY_PREFIX = 'FT1';
const MAX_NAME = 60;
const NOW = () => new Date().toISOString();

/*
 * `auth.js` creates the users table, and it imports this module, so the column is
 * added on first use rather than at import time — by then every table exists.
 */
let profileReady = false;
function ensureProfileColumn() {
  if (profileReady) return;
  const columns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!columns.length) throw new HttpError(500, 'The account tables are not ready');
  if (!columns.includes('display_name')) db.exec('ALTER TABLE users ADD COLUMN display_name TEXT');
  profileReady = true;
}

db.exec(`
CREATE TABLE IF NOT EXISTS licenses (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  plan TEXT NOT NULL,
  seats INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  activated_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_licenses_user ON licenses(user_id);
-- A key belongs to one account at a time; deactivating frees it again.
CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_key ON licenses(key_hash) WHERE revoked_at IS NULL;

-- App settings that must follow the account to every device. No foreign key: local
-- mode has no row in users, and a signed-out browser keeps its own copy anyway.
CREATE TABLE IF NOT EXISTS user_prefs (
  user_id TEXT PRIMARY KEY,
  priority_urgency INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

-- One row, written at most once per install: which account took local mode's rows.
-- It is both the record Settings prints and the gate that keeps the move one-time.
CREATE TABLE IF NOT EXISTS local_adoption (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  user_id TEXT NOT NULL,
  adopted_at TEXT NOT NULL,
  fields INTEGER NOT NULL,
  tasks INTEGER NOT NULL
);

-- Keys an admin revoked: blocked at activation even though the signature is valid.
CREATE TABLE IF NOT EXISTS revoked_keys (
  key_hash TEXT PRIMARY KEY,
  revoked_at TEXT NOT NULL,
  reason TEXT
);
`);

/*
 * A revoked licence keeps why it was revoked. `reissue` marks an admin swap where
 * the replacement key is not activated yet, so the old seats stay enforced until
 * the new key takes effect. `reissue_seats` stores the replacement key's seat count
 * so the customer can be warned how many devices activation will sign out. Added
 * in place so an existing database needs no migration.
 */
const licenceColumns = db.prepare('PRAGMA table_info(licenses)').all().map((c) => c.name);
if (!licenceColumns.includes('revoked_reason')) db.exec('ALTER TABLE licenses ADD COLUMN revoked_reason TEXT');
if (!licenceColumns.includes('reissue_seats')) db.exec('ALTER TABLE licenses ADD COLUMN reissue_seats INTEGER');

/* ---------- keys ---------- */

const b64u = (value) => Buffer.from(value).toString('base64url');
const sign = (secret, body) => createHmac('sha256', secret).update(body).digest();

/** The key format, exposed so a store or a test can mint one without the server. */
export function signLicenseKey(payload, secret = LICENSE_SECRET) {
  const body = `${KEY_PREFIX}.${b64u(JSON.stringify({ v: 1, ...payload }))}`;
  return `${body}.${b64u(sign(secret, body))}`;
}

const badKey = (message = 'That licence key is not valid') => new HttpError(400, message);

function readLicenseKey(input) {
  const raw = String(input ?? '').trim();
  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== KEY_PREFIX) throw badKey('That does not look like a licence key');

  const body = `${parts[0]}.${parts[1]}`;
  const expected = sign(LICENSE_SECRET, body);
  let given;
  try {
    given = Buffer.from(parts[2], 'base64url');
  } catch {
    throw badKey();
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw badKey();

  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    throw badKey();
  }
  if (!payload || payload.v !== 1) throw badKey('That key was made by an older version');
  if (payload.plan !== 'pro') throw badKey('That key is for an unknown plan');

  const seats = Number(payload.seats ?? 1);
  if (!Number.isInteger(seats) || seats < 1 || seats > 100) throw badKey('That key has an invalid device count');

  let expiresAt = null;
  if (payload.exp !== null && payload.exp !== undefined) {
    const when = new Date(payload.exp);
    if (Number.isNaN(when.getTime())) throw badKey('That key has an invalid expiry');
    expiresAt = when.toISOString();
  }

  return {
    id: typeof payload.id === 'string' && payload.id.trim() ? payload.id.trim() : `lic-${randomUUID()}`,
    plan: 'pro',
    seats,
    expiresAt,
    hash: createHash('sha256').update(raw).digest('hex'),
    hint: raw.slice(-4),
  };
}

/* ---------- account ---------- */

/** The account's priority weights, shaped as a state payload fragment. */
export function readPreferences(userId) {
  const row = db.prepare('SELECT priority_urgency FROM user_prefs WHERE user_id = ?').get(userId);
  if (!row) return {};
  return { priority: { urgency: row.priority_urgency } };
}

/** Urgency's share of the priority score (0-100); value takes the rest. */
export function setPriorityUrgency(userId, urgency) {
  const share = Number(urgency);
  if (!Number.isInteger(share) || share < 0 || share > 100) {
    throw new HttpError(400, 'The urgency share must be a whole number from 0 to 100');
  }
  db.prepare(`INSERT INTO user_prefs (user_id, priority_urgency, updated_at) VALUES (?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET priority_urgency = excluded.priority_urgency, updated_at = excluded.updated_at`)
    .run(userId, share, NOW());
  return readPreferences(userId);
}

function requireUser(userId) {
  ensureProfileColumn();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) throw new HttpError(404, 'No such account');
  return user;
}

/**
 * Every account has a device limit: an unlicensed or expired account gets free's
 * one seat, a live licence gets the seats it carries. A cap that skipped free
 * accounts would make paying strictly more restrictive than not paying.
 */
export const FREE_SEATS = 1;

export function licenceSeatsFor(userId) {
  return paidSeatsFor(userId) ?? FREE_SEATS;
}

/** The live licence's seats, or null when the account is effectively free. */
export function paidSeatsFor(userId) {
  const licence = currentLicense(userId);
  if (licence) {
    if (licence.expires_at && licence.expires_at <= NOW()) return null;
    return licence.seats;
  }
  // An admin reissue revoked the old licence before the replacement key is
  // activated. Keep the old seats until then, so extra devices stay signed in.
  const last = latestLicense(userId);
  if (!last || last.revoked_reason !== 'reissue') return null;
  if (last.expires_at && last.expires_at <= NOW()) return null;
  return last.seats;
}

/* The admin replaced the key and the new one is not activated yet. */
function reissueNoticeFor(userId) {
  const last = latestLicense(userId);
  if (!last || last.revoked_reason !== 'reissue') return null;
  if (last.expires_at && last.expires_at <= NOW()) return null;
  const newSeats = last.reissue_seats ?? last.seats;
  const liveDevices = db.prepare(`SELECT COUNT(*) AS c FROM devices
    WHERE user_id = ? AND revoked_at IS NULL`).get(userId).c;
  return {
    at: last.revoked_at,
    seats: last.seats,
    expiresAt: last.expires_at,
    newSeats,
    liveDevices,
    signedOut: Math.max(0, liveDevices - newSeats),
  };
}

const currentLicense = (userId) => db.prepare(`SELECT * FROM licenses WHERE user_id = ? AND revoked_at IS NULL
  ORDER BY activated_at DESC LIMIT 1`).get(userId) ?? null;

const latestLicense = (userId) => db.prepare(`SELECT * FROM licenses WHERE user_id = ?
  ORDER BY activated_at DESC, rowid DESC LIMIT 1`).get(userId) ?? null;

/* ---------- local mode adoption ---------- */

/*
 * Signing in on a browser that had been running in local mode used to land in an
 * empty app: those rows belong to `usr-local`, and a session only ever reads its own
 * user. Adoption hands them to the account rather than copying them, on the first
 * sign-in that finds an account with no rows of its own, so nothing is duplicated
 * and nothing is left behind.
 *
 * One-time for the install, not just for the account: the single record row gates
 * every later attempt, which also keeps a second account from taking whatever the
 * demo seed puts back into local mode after a restart.
 */
export function adoptLocalRows(userId) {
  const done = db.prepare('SELECT * FROM local_adoption WHERE id = 1').get();
  if (done) return done.user_id === userId ? adoptionOf(done) : null;

  // An account that already holds rows keeps them as they are: two sets with their
  // own field ids would only look like duplicates to the person who owns both.
  const owned = db.prepare('SELECT COUNT(*) AS c FROM fields WHERE user_id = ? AND deleted_at IS NULL').get(userId).c
    + db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ? AND deleted_at IS NULL').get(userId).c;
  if (owned) return null;

  const held = {
    fields: db.prepare('SELECT COUNT(*) AS c FROM fields WHERE user_id = ? AND deleted_at IS NULL').get(LOCAL_USER).c,
    tasks: db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ? AND deleted_at IS NULL').get(LOCAL_USER).c,
  };
  if (!held.fields && !held.tasks) return null;

  const at = NOW();
  tx(() => {
    // rev + 1 is what puts the move in the account's sync feed: the change triggers
    // record NEW.user_id and NEW.rev, so a device at cursor 0 pulls both tables as
    // ordinary puts. Children (steps, dependencies, notes) follow their task.
    db.prepare('UPDATE fields SET user_id = ?, rev = rev + 1 WHERE user_id = ?').run(userId, LOCAL_USER);
    db.prepare('UPDATE tasks SET user_id = ?, rev = rev + 1 WHERE user_id = ?').run(userId, LOCAL_USER);
    // Local mode never syncs, so its log entries describe no device's feed.
    db.prepare('DELETE FROM sync_changes WHERE user_id = ?').run(LOCAL_USER);
    // The demo seed plants fixed ids ('fld-q1', 'tsk-price', …) whenever `usr-local`
    // has no field rows, and those ids belong to the account now: seeding again would
    // fail on the primary key at boot. One hidden tombstone keeps the seed dormant.
    db.prepare(`INSERT OR IGNORE INTO fields (id, user_id, name, created_at, updated_at, rev, deleted_at)
      VALUES ('fld-local-imported', ?, 'Local mode (imported)', ?, ?, 1, ?)`).run(LOCAL_USER, at, at, at);
    db.prepare('INSERT INTO local_adoption (id, user_id, adopted_at, fields, tasks) VALUES (1,?,?,?,?)')
      .run(userId, at, held.fields, held.tasks);
  });
  console.log(`[account] local mode adopted into ${userId}: ${held.fields} field(s), ${held.tasks} task(s)`);
  return { at, ...held };
}

const adoptionOf = (row) => ({ at: row.adopted_at, fields: row.fields, tasks: row.tasks });

/*
 * The warning about devices signed out when the plan shrank belongs to one plan
 * change, not to the account's history: a device revoked before the current licence
 * was activated went with an earlier plan, so a re-upgrade stops the warning instead
 * of repeating it on every visit. Clearing the signed-out rows clears it too, since
 * there is then nothing left to name.
 */
function seatNoticeFor(userId) {
  const rows = db.prepare(`SELECT id, name, revoked_at FROM devices
    WHERE user_id = ? AND revoked_at IS NOT NULL AND revoked_reason = 'seat'
    ORDER BY revoked_at DESC`).all(userId);
  if (!rows.length) return null;

  // The latest activation of any licence, revoked or not: deactivating leaves no live
  // licence to read, and its own activation is still the boundary that makes earlier
  // revocations history. Equality counts, because a smaller replacement key activates
  // and revokes in the same transaction.
  const since = db.prepare('SELECT MAX(activated_at) AS at FROM licenses WHERE user_id = ?').get(userId)?.at ?? null;
  const current = since ? rows.filter((r) => r.revoked_at >= since) : rows;
  if (!current.length) return null;

  return {
    at: current[0].revoked_at,
    count: current.length,
    devices: current.map((r) => ({ id: r.id, name: r.name })),
  };
}

/** The import this account made, for Settings; null when it made none. */
function adoptionFor(userId) {
  const row = db.prepare('SELECT * FROM local_adoption WHERE id = 1').get();
  return row && row.user_id === userId ? adoptionOf(row) : null;
}

export function setDisplayName(userId, value) {
  requireUser(userId);
  const name = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (name.length > MAX_NAME) throw new HttpError(400, `A display name is at most ${MAX_NAME} characters`);
  db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(name || null, userId);
  return name || null;
}

export function activateLicense(userId, key) {
  requireUser(userId);
  const licence = readLicenseKey(key);

  if (db.prepare('SELECT 1 FROM revoked_keys WHERE key_hash = ?').get(licence.hash)) {
    throw new HttpError(403, 'That licence key has been revoked');
  }

  const holder = db.prepare('SELECT user_id FROM licenses WHERE key_hash = ? AND revoked_at IS NULL').get(licence.hash);
  if (holder && holder.user_id !== userId) throw new HttpError(409, 'That key is already active on another account');

  // One swap, not two: a failure here must leave the previous licence in force
  // rather than revoke it and then fail to add the replacement.
  tx(() => {
    db.prepare('UPDATE licenses SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(NOW(), userId);
    db.prepare(`INSERT INTO licenses (id, user_id, key_hash, key_hint, plan, seats, expires_at, activated_at)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(`lic-${randomUUID()}`, userId, licence.hash, licence.hint, licence.plan, licence.seats, licence.expiresAt, NOW());
  });
  return licence;
}

export function deactivateLicense(userId) {
  const res = db.prepare('UPDATE licenses SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(NOW(), userId);
  if (!res.changes) throw new HttpError(404, 'This account has no active licence');
  return true;
}

/*
 * Deletes the signed-in account and all rows it owns. Admin order, licence and
 * action records are kept for accounting and tax; they hold the customer email
 * but no tasks, notes or AI keys. The caller clears cookies after this commits.
 */
export function deleteAccount(userId, confirmEmail) {
  ensureProfileColumn();
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) throw new HttpError(404, 'No such account');
  if (String(confirmEmail ?? '').trim().toLowerCase() !== user.email.toLowerCase()) {
    throw new HttpError(400, 'Type your account email to confirm');
  }

  const taskIds = 'SELECT id FROM tasks WHERE user_id = ?';
  const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

  tx(() => {
    if (hasTable('field_viewers')) {
      db.prepare('DELETE FROM field_viewers WHERE email = ? OR field_id IN (SELECT id FROM fields WHERE user_id = ?)')
        .run(String(user.email).toLowerCase(), userId);
    }
    db.prepare(`DELETE FROM task_dependencies WHERE task_id IN (${taskIds}) OR depends_on_task_id IN (${taskIds})`).run(userId, userId);
    db.prepare(`DELETE FROM task_notes WHERE task_id IN (${taskIds})`).run(userId);
    db.prepare(`DELETE FROM task_steps WHERE task_id IN (${taskIds})`).run(userId);
    db.prepare('DELETE FROM tasks WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM fields WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM sync_changes WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM sync_row_devices WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM provider_keys WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM user_prefs WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM local_adoption WHERE user_id = ?').run(userId);
    if (hasTable('licence_recovery_keys')) db.prepare('DELETE FROM licence_recovery_keys WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM licenses WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM agent_tokens WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM login_tokens WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM devices WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  });
  return { email: user.email };
}

function publicDevice(d) {
  return {
    id: d.id, name: d.name, cursor: d.cursor,
    createdAt: d.created_at, lastSeenAt: d.last_seen_at,
    revokedAt: d.revoked_at ?? null, revokedReason: d.revoked_reason ?? null,
  };
}

/** Everything the account area renders, in one read. */
export function accountSnapshot(userId) {
  const user = requireUser(userId);
  const licence = currentLicense(userId);
  const expired = !!(licence && licence.expires_at && licence.expires_at <= NOW());
  const active = !!licence && !expired;

  const devices = db.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY created_at').all(userId);
  const seatsUsed = devices.filter((d) => !d.revoked_at).length;

  return {
    profile: {
      id: user.id,
      email: user.email,
      displayName: user.display_name ?? null,
      createdAt: user.created_at,
      lastSeenAt: user.last_seen_at ?? null,
    },
    plan: {
      id: active ? 'pro' : 'free',
      name: active ? 'Pro' : 'Free',
      source: active ? 'license' : 'free',
      seats: active ? licence.seats : FREE_SEATS,
      expiresAt: licence ? licence.expires_at : null,
    },
    license: licence && {
      plan: licence.plan,
      seats: licence.seats,
      expiresAt: licence.expires_at,
      activatedAt: licence.activated_at,
      hint: licence.key_hint,
      expired,
    },
    seatsUsed,
    usage: {
      fields: db.prepare('SELECT COUNT(*) AS c FROM fields WHERE user_id = ? AND deleted_at IS NULL').get(userId).c,
      tasks: db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ? AND deleted_at IS NULL').get(userId).c,
    },
    devices: devices.map(publicDevice),
    adoption: adoptionFor(userId),
    seatNotice: seatNoticeFor(userId),
    reissueNotice: reissueNoticeFor(userId),
    checkoutUrl: process.env.CHECKOUT_URL || null,
  };
}
