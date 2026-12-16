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
import { auth, applyChanges, remapId } from './store.js';

export const sync = { status: 'idle', cursor: 0, queued: 0, lastSyncedAt: null, error: null, lastRejected: [] };

const cursorKey = (userId) => `fields.sync.cursor.${userId}`;
const deviceKey = (userId) => `fields.sync.device.${userId}`;
const outboxKey = (userId) => `fields.sync.outbox.${userId}`;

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

function readOutbox(userId) {
  try { return JSON.parse(localStorage.getItem(outboxKey(userId)) || '[]'); } catch { return []; }
}

function writeOutbox(userId, rows) {
  try { localStorage.setItem(outboxKey(userId), JSON.stringify(rows)); } catch { /* private mode */ }
  sync.queued = rows.length;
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
    return false;
  }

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
  for (const c of data.conflicts || []) {
    done.add(`${c.entity}:${c.id}`);
    // The server's version wins: adopt it rather than retrying under the new rev.
    if (c.current) {
      if (c.entity === 'field') changed = applyChanges({ fields: [c.current] }) || changed;
      else changed = applyChanges({ tasks: [c.current] }) || changed;
    }
  }
  for (const r of data.rejected || []) done.add(`${r.entity}:${r.id}`);

  writeOutbox(userId, rows.filter((r) => !done.has(`${r.entity}:${r.id}`)));
  sync.lastRejected = (data.rejected || []).map((r) => r.reason);
  return changed;
}

/** Pushes this device's writes, then pulls until caught up. */
let running = false;

export async function syncNow() {
  if (!auth.signedIn || !auth.user) {
    Object.assign(sync, { status: 'local', error: null });
    return false;
  }
  // One pass at a time: focus and the button must not interleave their pages.
  if (running) return false;
  running = true;
  try {
    return await runSync(auth.user.id);
  } finally {
    running = false;
  }
}

async function runSync(userId) {

  let cursor = readCursor(userId);
  let changed = false;
  Object.assign(sync, { status: 'syncing', cursor, error: null });

  try {
    changed = (await flushOutbox(userId)) || changed;
    sync.queued = readOutbox(userId).length;

    for (let page = 0; page < 20; page += 1) {
      const res = await fetch(`/api/sync/pull?cursor=${cursor}&limit=200`);
      if (res.status === 401) {
        Object.assign(sync, { status: 'local', error: null });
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
    Object.assign(sync, { status: 'synced', cursor, queued: readOutbox(userId).length, lastSyncedAt: new Date().toISOString(), error: null });
  } catch (err) {
    Object.assign(sync, { status: 'error', cursor, queued: readOutbox(userId).length, error: err.message });
  }
  return changed;
}

/** One line for the Settings card. */
export function syncSummary() {
  if (!auth.signedIn) return 'Local mode — this browser has no session, so there is nothing to sync.';
  if (sync.status === 'syncing') return sync.queued ? `Pushing ${sync.queued} change(s), then pulling…` : 'Syncing…';
  if (sync.status === 'error') return `Sync failed: ${sync.error}`;
  if (sync.status === 'synced') {
    const when = sync.lastSyncedAt ? new Date(sync.lastSyncedAt).toLocaleTimeString() : 'just now';
    const waiting = sync.queued ? ` · ${sync.queued} change(s) waiting to push` : '';
    return `Up to date — synced at ${when}, at change ${sync.cursor}${waiting}.`;
  }
  return 'Not synced yet.';
}
