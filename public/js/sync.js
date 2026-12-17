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
import { auth, applyChanges, remapId, taskOf, fieldOf } from './store.js';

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
  rows.push(row);
  writeOutbox(userId, rows);
  return true;
}

export const queuedRows = () => (auth.user ? readOutbox(auth.user.id).length : 0);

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
    done.add(key);
    conflicts.push({
      entity: c.entity,
      id: c.id,
      label: rowLabel(c.entity, c.id, byKey.get(key)),
      winner: c.winner?.name || null,
      at: new Date().toISOString(),
    });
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
  const current = readOutbox(userId);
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

      if ((payload.fields?.length || 0) + (payload.tasks?.length || 0) > 0) {
        changed = applyChanges(payload) || changed;
      }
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
