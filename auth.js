/*
 * Magic-link sign-in, sessions and the device register.
 *
 * Auth creates the one-time link and stores its hash. The server sends the
 * link by email, or writes it to data/outbox.log in local development.
 *
 * Auth owns its own tables. The task rules in db.js are untouched; they only ever
 * see the user id a session resolves to.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { db, HttpError, tx } from './db.js';
import { licenceSeatsFor, paidSeatsFor, adoptLocalRows } from './account.js';

const TOKEN_TTL_MS = 15 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/*
 * Link-request limits. They key on the submitted address (hashed) and on the
 * caller, never on whether an account exists — a refusal must look identical for
 * an address that has an account and one that does not, or the endpoint becomes
 * an account-enumeration oracle.
 */
/*
 * The windows are overridable so a scratch run can exercise them in seconds; the
 * defaults below are the ones that ship. A cooldown of 0 means "no cooldown".
 */
const envInt = (name, fallback, min = 0) => {
  const raw = process.env[name];
  const value = Number(raw);
  return raw === undefined || raw === '' || !Number.isFinite(value)
    ? fallback
    : Math.max(min, Math.floor(value));
};

const ADDRESS_COOLDOWN_MS = envInt('AUTH_LINK_COOLDOWN_MS', 60 * 1000);          // one link a minute
const ADDRESS_HOURLY_MS = envInt('AUTH_LINK_HOUR_MS', 60 * 60 * 1000, 1);
const ADDRESS_HOURLY_MAX = envInt('AUTH_LINK_HOUR_MAX', 5, 1);

/*
 * A device nobody has used for this long is gone: its session expired weeks ago, and
 * its cursor can point into a stretch of the log other devices have already trimmed.
 * The window is overridable so a scratch run can exercise it in seconds.
 */
const STALE_DEVICE_MS = envInt('DEVICE_STALE_DAYS', 90, 1) * 24 * 60 * 60 * 1000;
const CALLER_WINDOW_MS = envInt('AUTH_CALLER_WINDOW_MS', 10 * 60 * 1000, 1);
const CALLER_WINDOW_MAX = envInt('AUTH_CALLER_MAX', 10, 1);
// A device reset signs a whole account out, so it gets its own tighter windows on
// separate keys rather than borrowing the link budget.
const RESET_ADDRESS_HOURLY_MAX = envInt('AUTH_RESET_HOUR_MAX', 3, 1);
const RESET_CALLER_MAX = envInt('AUTH_RESET_CALLER_MAX', 5, 1);

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);

-- Personal tokens for outside agents: the raw token is shown once at creation,
-- only its hash is stored, so a leaked database leaks no usable sign-in.
CREATE TABLE IF NOT EXISTS agent_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS login_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- One row per browser/install. cursor is the sync feed position the device has
-- acknowledged; it is unused until the sync endpoints land.
CREATE TABLE IF NOT EXISTS devices (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT,
  cursor INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);
CREATE INDEX IF NOT EXISTS idx_agent_tokens_user ON agent_tokens(user_id);

-- Fixed windows, one row per key. Keys are hashes so submitted addresses are not
-- stored in the clear here.
CREATE TABLE IF NOT EXISTS auth_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  window_start TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

/*
 * A revoked device keeps its row, so it can say why it went: `manual` when its owner
 * revoked it, `seat` when the plan no longer covered it. Added in place so an existing
 * database needs no migration step.
 */
if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'revoked_reason')) {
  db.exec('ALTER TABLE devices ADD COLUMN revoked_reason TEXT');
}

const now = () => new Date().toISOString();
const sha = (value) => createHash('sha256').update(value).digest('hex');

export const normaliseEmail = (email) => String(email ?? '').trim().toLowerCase();
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
export const validEmail = (email) => EMAIL.test(normaliseEmail(email));

function upsertUser(email) {
  const existing = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (existing) return existing;
  const id = `usr-${randomUUID()}`;
  db.prepare('INSERT INTO users (id, email, created_at) VALUES (?,?,?)').run(id, email, now());
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

/**
 * Counts one attempt against a fixed window. Returns { ok } or the wait in seconds.
 * A blocked attempt does not extend the window, so a loop cannot lock someone out
 * for longer than the window itself.
 */
function spend(key, windowMs, max) {
  const stamp = Date.now();
  const row = db.prepare('SELECT * FROM auth_limits WHERE key = ?').get(key);
  const iso = new Date(stamp).toISOString();
  if (!row || stamp - new Date(row.window_start).getTime() >= windowMs) {
    db.prepare(`INSERT INTO auth_limits (key, count, window_start, updated_at) VALUES (?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET count = 1, window_start = excluded.window_start, updated_at = excluded.updated_at`)
      .run(key, 1, iso, iso);
    pruneLimits();
    return { ok: true, retryAfter: 0, key, windowStart: iso };
  }
  if (row.count >= max) {
    const waitMs = new Date(row.window_start).getTime() + windowMs - stamp;
    return { ok: false, retryAfter: Math.max(1, Math.ceil(waitMs / 1000)) };
  }
  db.prepare('UPDATE auth_limits SET count = count + 1, updated_at = ? WHERE key = ?').run(iso, key);
  return { ok: true, retryAfter: 0, key, windowStart: row.window_start };
}

// Hands back one charged attempt when the work it paid for did not happen.
function releaseSpends(receipts) {
  const update = db.prepare(`UPDATE auth_limits SET count = count - 1, updated_at = ?
    WHERE key = ? AND window_start = ? AND count > 0`);
  const stamp = now();
  for (const { key, windowStart } of receipts) update.run(stamp, key, windowStart);
}

function pruneLimits() {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  db.prepare('DELETE FROM auth_limits WHERE updated_at < ?').run(cutoff);
}

function tooMany(retryAfter, message = 'Too many sign-in links. Try again shortly.') {
  const err = new HttpError(429, message);
  err.retryAfter = retryAfter;
  return err;
}

/**
 * Creates a one-time link for the address. The caller sends or stores it.
 * Call `release()` if the link cannot be sent: it removes the unsent token,
 * puts back any live link it replaced, and hands back the rate limits.
 */
export function sendMagicLink(email, origin, { ip = null } = {}) {
  if (!validEmail(email)) throw new HttpError(400, 'That does not look like an email address');
  const address = normaliseEmail(email);

  // Limits run before any lookup, so known and unknown addresses refuse alike.
  const minute = spend(`addr:${sha(address)}:m`, ADDRESS_COOLDOWN_MS, 1);
  if (!minute.ok) throw tooMany(minute.retryAfter);
  const hourly = spend(`addr:${sha(address)}:h`, ADDRESS_HOURLY_MS, ADDRESS_HOURLY_MAX);
  if (!hourly.ok) throw tooMany(hourly.retryAfter);
  const caller = spend(`caller:${ip || 'unknown'}`, CALLER_WINDOW_MS, CALLER_WINDOW_MAX);
  if (!caller.ok) throw tooMany(caller.retryAfter);
  const receipts = [minute, hourly, caller];

  const user = upsertUser(address);
  const token = randomBytes(32).toString('base64url');
  const stamp = now();
  const tokenHash = sha(token);
  const previous = db.prepare(`SELECT token_hash, user_id, created_at, expires_at, used_at
    FROM login_tokens WHERE user_id = ? AND used_at IS NULL`).all(user.id);

  // One live link per address: asking again invalidates the previous one.
  db.prepare('DELETE FROM login_tokens WHERE user_id = ? AND used_at IS NULL').run(user.id);
  db.prepare('INSERT INTO login_tokens (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)')
    .run(tokenHash, user.id, stamp, new Date(Date.now() + TOKEN_TTL_MS).toISOString());

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    tx(() => {
      db.prepare('DELETE FROM login_tokens WHERE token_hash = ?').run(tokenHash);
      const restore = db.prepare(`INSERT OR IGNORE INTO login_tokens
        (token_hash, user_id, created_at, expires_at, used_at) VALUES (?,?,?,?,?)`);
      for (const row of previous) {
        restore.run(row.token_hash, row.user_id, row.created_at, row.expires_at, row.used_at);
      }
      releaseSpends(receipts);
    });
  };

  const link = `${origin}/api/auth/verify?token=${encodeURIComponent(token)}`;
  return { link, user, idempotencyKey: `sign-in/${user.id}/${tokenHash}`, release };
}

/** A short human label for the device list; no fingerprinting beyond this. */
export function deviceLabel(userAgent = '') {
  const browser = /Edg\//.test(userAgent) ? 'Edge'
    : /Chrome\//.test(userAgent) ? 'Chrome'
      : /Firefox\//.test(userAgent) ? 'Firefox'
        : /Safari\//.test(userAgent) ? 'Safari'
          : /curl|node|undici/i.test(userAgent) ? 'Command line'
            : 'Browser';
  const os = /Windows/.test(userAgent) ? 'Windows'
    : /Mac OS X|Macintosh/.test(userAgent) ? 'macOS'
      : /Android/.test(userAgent) ? 'Android'
        : /iPhone|iPad/.test(userAgent) ? 'iOS'
          : /Linux/.test(userAgent) ? 'Linux'
            : 'unknown OS';
  return `${browser} on ${os}`;
}

function publicDevice(d) {
  return {
    id: d.id, name: d.name, cursor: d.cursor,
    createdAt: d.created_at, lastSeenAt: d.last_seen_at,
    revokedAt: d.revoked_at ?? null, revokedReason: d.revoked_reason ?? null,
  };
}

/** The moment before which a device counts as stale. */
export function staleDeviceCutoff() {
  return new Date(Date.now() - STALE_DEVICE_MS).toISOString();
}

/**
 * Releases devices nobody has used for 90 days. A stale device is not merely ignored:
 * its seat and its cursor both outlive its session, so an account whose laptop was
 * left in a drawer could never free the seat or trim the sync log. Revoking it
 * (reason `stale`) hands the seat back and lets the floor move past its cursor;
 * signing in again from that browser registers a fresh device at cursor 0, which is
 * the full resync the design asks for. Idempotent, and one cheap query when nothing
 * is stale.
 */
export function releaseStaleDevices(userId) {
  const stale = db.prepare(`SELECT id FROM devices WHERE user_id = ? AND revoked_at IS NULL
    AND COALESCE(last_seen_at, created_at) < ?`).all(userId, staleDeviceCutoff());
  if (!stale.length) return 0;
  const stamp = now();
  tx(() => {
    for (const { id } of stale) {
      db.prepare(`UPDATE devices SET revoked_at = ?, revoked_reason = 'stale'
        WHERE id = ? AND user_id = ? AND revoked_at IS NULL`).run(stamp, id, userId);
      db.prepare('DELETE FROM sessions WHERE device_id = ? AND user_id = ?').run(id, userId);
    }
  });
  return stale.length;
}

/**
 * Seats are spent by devices, not by sign-ins: a device that already holds a seat
 * signs in freely, and a sign-in that would add a device is refused once every
 * seat is taken. A free account has one seat; only a live licence raises it.
 */
function assertSeatAvailable(userId) {
  // A device nobody has used for 90 days must not hold the seat it stopped using.
  releaseStaleDevices(userId);
  const seats = licenceSeatsFor(userId);
  const used = db.prepare('SELECT COUNT(*) AS c FROM devices WHERE user_id = ? AND revoked_at IS NULL')
    .get(userId).c;
  if (used < seats) return;

  const paid = paidSeatsFor(userId) !== null;
  const err = new HttpError(403, paid
    ? (seats === 1
      ? 'This licence covers one device, and it is already in use. Sign out a device in Settings, then sign in here.'
      : `This licence covers ${seats} devices, and all of them are in use. Sign out a device in Settings, then sign in here.`)
    : 'A free account signs in on one device, and this one is already in use. Sign out that device in Settings, then sign in here.');
  err.code = 'seat_limit';
  err.seats = seats;
  throw err;
}

/**
 * Brings the live device count back within the plan, for the times the plan shrinks
 * under devices that are already signed in: an expired licence, a deactivated key, or
 * a replacement key with fewer seats. Left alone, those devices kept syncing on a plan
 * the app no longer displayed.
 *
 * The seats kept are the requester's own device (it is in use right now) plus the most
 * recently seen of the rest, so the browser someone is working in is not the one that
 * goes. The surplus is revoked with `revoked_reason = 'seat'`, which Settings names,
 * and their sessions are deleted in the same transaction. Idempotent: once the count
 * fits, every later call returns nothing.
 */
export function enforceSeats(userId, { activeDeviceId = null } = {}) {
  // Stale devices leave first, so a dead one is not kept while a live one is revoked.
  releaseStaleDevices(userId);
  const seats = licenceSeatsFor(userId);
  const live = db.prepare('SELECT COUNT(*) AS c FROM devices WHERE user_id = ? AND revoked_at IS NULL')
    .get(userId).c;
  if (live <= seats) return [];

  const stamp = now();
  // The caller is in use, so it counts as the freshest activity on the account.
  if (activeDeviceId) {
    db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
      .run(stamp, activeDeviceId, userId);
  }
  const ordered = db.prepare(`SELECT * FROM devices WHERE user_id = ? AND revoked_at IS NULL
    ORDER BY (id = ?) DESC, COALESCE(last_seen_at, created_at) DESC, created_at DESC`)
    .all(userId, activeDeviceId ?? '');
  const excess = ordered.slice(seats);
  if (!excess.length) return [];

  tx(() => {
    for (const device of excess) {
      db.prepare(`UPDATE devices SET revoked_at = ?, revoked_reason = 'seat'
        WHERE id = ? AND user_id = ? AND revoked_at IS NULL`).run(stamp, device.id, userId);
      db.prepare('DELETE FROM sessions WHERE device_id = ? AND user_id = ?').run(device.id, userId);
    }
  });
  return excess.map(publicDevice);
}

function findOrCreateDevice(userId, deviceId, userAgent) {
  // A browser coming back after 90 days is a new device: its old row is released
  // first, so the lookup below cannot hand it a cursor into a trimmed log.
  releaseStaleDevices(userId);
  const stamp = now();
  if (deviceId) {
    const existing = db.prepare('SELECT * FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
      .get(deviceId, userId);
    if (existing) {
      db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(stamp, existing.id);
      return existing;
    }
  }
  assertSeatAvailable(userId);
  const id = `dev-${randomUUID()}`;
  db.prepare('INSERT INTO devices (id, user_id, name, created_at, last_seen_at) VALUES (?,?,?,?,?)')
    .run(id, userId, deviceLabel(userAgent), stamp, stamp);
  return db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
}

/** Consumes a login token and opens a session bound to a device. */
export function verifyMagicLink(token, { deviceId, userAgent } = {}) {
  if (!token) return null;
  const row = db.prepare('SELECT * FROM login_tokens WHERE token_hash = ? AND used_at IS NULL').get(sha(token));
  if (!row || row.expires_at <= now()) return null;

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!user) return null;
  // Seats are checked before the token is spent, so a refused sign-in can be
  // retried with the same link once a device has been revoked.
  const device = findOrCreateDevice(user.id, deviceId, userAgent);
  // A browser that was running in local mode brings its rows into the account once.
  // A failure here must not block the sign-in: the account is still empty, so the
  // next sign-in tries again.
  try {
    adoptLocalRows(user.id);
  } catch (err) {
    console.error('[auth] local mode adoption failed:', err.message);
  }
  db.prepare('UPDATE login_tokens SET used_at = ? WHERE token_hash = ?').run(now(), row.token_hash);

  const sessionToken = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO sessions (id, user_id, device_id, created_at, expires_at) VALUES (?,?,?,?,?)')
    .run(sha(sessionToken), user.id, device.id, now(), new Date(Date.now() + SESSION_TTL_MS).toISOString());

  return {
    token: sessionToken,
    user: { id: user.id, email: user.email },
    device: publicDevice(device),
  };
}

/* ---------- agent tokens ----------
 *
 * A personal token lets an outside program act for its owner without a browser
 * session or a device seat. Only the hash is stored; the raw token is shown
 * once, at creation. A token acts as its owner for every route the owner may
 * use, so it should be treated like a password.
 * `fts_<first 8 chars>_<random url-safe>` keeps logs greppable without leaking
 * the secret part.
 */

function publicAgentToken(t, raw) {
  const base = {
    id: t.id, name: t.name, prefix: t.prefix,
    createdAt: t.created_at, lastSeenAt: t.last_seen_at,
    revokedAt: t.revoked_at ?? null,
  };
  return raw ? { ...base, token: raw } : base;
}

/** Creates a token for the user. The raw token is returned once, here only. */
export function createAgentToken(userId, name) {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(userId);
  if (!user) throw new HttpError(401, 'Sign in first');
  const label = String(name ?? '').trim().slice(0, 80) || 'Agent';
  const raw = `fts_${randomBytes(4).toString('base64url')}_${randomBytes(24).toString('base64url')}`;
  const id = `tok-${randomUUID()}`;
  const stamp = now();
  db.prepare('INSERT INTO agent_tokens (id, user_id, name, token_hash, prefix, created_at) VALUES (?,?,?,?,?,?)')
    .run(id, userId, label, sha(raw), raw.slice(0, 12), stamp);
  return publicAgentToken(db.prepare('SELECT * FROM agent_tokens WHERE id = ?').get(id), raw);
}

export function listAgentTokens(userId) {
  return db.prepare('SELECT * FROM agent_tokens WHERE user_id = ? ORDER BY created_at DESC').all(userId)
    .map((t) => publicAgentToken(t));
}

export function revokeAgentToken(userId, tokenId) {
  const res = db.prepare('UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .run(now(), tokenId, userId);
  return !!res.changes;
}

/** The owner behind a personal token, or null. Stamps last_seen_at at most once an hour. */
export function agentActor(token) {
  if (!token || typeof token !== 'string') return null;
  const row = db.prepare('SELECT * FROM agent_tokens WHERE token_hash = ? AND revoked_at IS NULL').get(sha(token));
  if (!row) return null;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(row.user_id);
  if (!user) return null;
  const stale = !row.last_seen_at || Date.now() - new Date(row.last_seen_at).getTime() > 60 * 60 * 1000;
  if (stale) db.prepare('UPDATE agent_tokens SET last_seen_at = ? WHERE id = ?').run(now(), row.id);
  return {
    userId: user.id,
    email: user.email,
    deviceId: null,
    deviceName: null,
    sessionId: null,
    tokenId: row.id,
    tokenName: row.name,
    agent: true,
  };
}

/** The signed-in user behind a session cookie, or null. */
export function sessionActor(sessionToken) {
  if (!sessionToken) return null;
  const row = db.prepare(`SELECT s.*, u.email FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id = ? AND s.expires_at > ?`).get(sha(sessionToken), now());
  if (!row) return null;
  const device = db.prepare('SELECT * FROM devices WHERE id = ? AND revoked_at IS NULL').get(row.device_id);
  if (!device) return null;

  // last_seen_at is a coarse heartbeat, not a write on every request.
  const stale = !device.last_seen_at || Date.now() - new Date(device.last_seen_at).getTime() > 5 * 60 * 1000;
  if (stale) db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now(), device.id);

  return {
    userId: row.user_id,
    email: row.email,
    deviceId: device.id,
    deviceName: device.name,
    sessionId: row.id,
  };
}

/**
 * Signing out ends the sessions this device holds and gives its seat back. A device
 * row only exists to hold a seat while a session uses it: with the row kept, a free
 * account's only device would sign out and never sign in again, because the seat
 * stayed spent and there was no other device to revoke it from.
 */
export function endSession(sessionToken) {
  if (!sessionToken) return false;
  const row = db.prepare('SELECT user_id, device_id FROM sessions WHERE id = ?').get(sha(sessionToken));
  if (!row) return false;
  releaseDevices(row.user_id, [row.device_id]);
  return true;
}

const liveDeviceIds = (userId) => db.prepare('SELECT id FROM devices WHERE user_id = ? AND revoked_at IS NULL')
  .all(userId).map((d) => d.id);

/**
 * Drops device rows and every session they hold, one commit for the set. The next
 * sign-in on that browser registers a fresh device, which is an ordinary new-device
 * pull, so nothing is inherited from the released row.
 */
function releaseDevices(userId, deviceIds) {
  if (!deviceIds.length) return 0;
  tx(() => {
    for (const id of deviceIds) {
      db.prepare('DELETE FROM sessions WHERE device_id = ? AND user_id = ?').run(id, userId);
      db.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?').run(id, userId);
    }
  });
  return deviceIds.length;
}

/**
 * The way out of a spent seat from the sign-in side. A browser that lost its cookie
 * counts as a new device, so it is refused while every seat is taken, and a free
 * account has no second device to revoke from. Resetting releases every seat on the
 * account and signs its devices out; it grants nothing — the caller still needs the
 * emailed link — so it can be offered to anyone on the sign-in form.
 *
 * Limited per address and per caller, and answered the same way for an address with
 * an account and one without, so it is neither a reset loop nor an enumeration test.
 */
export function resetDevices(email, { ip = null } = {}) {
  if (!validEmail(email)) throw new HttpError(400, 'That does not look like an email address');
  const address = normaliseEmail(email);

  const hourly = spend(`reset:addr:${sha(address)}:h`, ADDRESS_HOURLY_MS, RESET_ADDRESS_HOURLY_MAX);
  if (!hourly.ok) throw tooMany(hourly.retryAfter, 'Too many device resets. Try again shortly.');
  const caller = spend(`reset:caller:${ip || 'unknown'}`, CALLER_WINDOW_MS, RESET_CALLER_MAX);
  if (!caller.ok) throw tooMany(caller.retryAfter, 'Too many device resets. Try again shortly.');

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(address);
  if (!user) return { released: 0 };
  const ids = liveDeviceIds(user.id);
  tx(() => {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(user.id);
    for (const id of ids) db.prepare('DELETE FROM devices WHERE id = ? AND user_id = ?').run(id, user.id);
  });
  console.log(`[auth] device reset for ${user.email}: ${ids.length} device(s) released`);
  return { released: ids.length };
}

/**
 * Empties the signed-out rows from Settings. A revoked row is history, not a seat, so
 * this is only a tidy-up: live devices are untouched, and their seats are unaffected.
 */
export function clearRevokedDevices(userId) {
  const ids = db.prepare('SELECT id FROM devices WHERE user_id = ? AND revoked_at IS NOT NULL')
    .all(userId).map((d) => d.id);
  if (!ids.length) return 0;

  tx(() => {
    for (const id of ids) db.prepare('DELETE FROM sessions WHERE device_id = ? AND user_id = ?').run(id, userId);
    db.prepare('DELETE FROM devices WHERE user_id = ? AND revoked_at IS NOT NULL').run(userId);
  });
  return ids.length;
}

export function listDevices(userId) {
  return db.prepare('SELECT * FROM devices WHERE user_id = ? ORDER BY created_at').all(userId).map(publicDevice);
}

/** Revoking a device signs out every session it holds, this one included. */
export function revokeDevice(userId, deviceId) {
  const res = db.prepare(`UPDATE devices SET revoked_at = ?, revoked_reason = 'manual'
    WHERE id = ? AND user_id = ? AND revoked_at IS NULL`)
    .run(now(), deviceId, userId);
  if (!res.changes) return false;
  db.prepare('DELETE FROM sessions WHERE device_id = ? AND user_id = ?').run(deviceId, userId);
  return true;
}

/**
 * The escape hatch for a full seat count: signs out every other device at once
 * and leaves the one making the request signed in. One transaction, so a device
 * is never revoked with its sessions still live.
 */
export function revokeOtherDevices(userId, keepDeviceId) {
  const others = db.prepare('SELECT id FROM devices WHERE user_id = ? AND id IS NOT ? AND revoked_at IS NULL')
    .all(userId, keepDeviceId).map((d) => d.id);
  if (!others.length) return 0;

  tx(() => {
    const stamp = now();
    for (const id of others) {
      db.prepare(`UPDATE devices SET revoked_at = ?, revoked_reason = 'manual'
        WHERE id = ? AND user_id = ?`).run(stamp, id, userId);
      db.prepare('DELETE FROM sessions WHERE device_id = ? AND user_id = ?').run(id, userId);
    }
  });
  return others.length;
}
