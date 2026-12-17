import test from 'node:test';
import assert from 'node:assert/strict';

const memory = new Map();
globalThis.localStorage = {
  getItem(key) { return memory.has(key) ? memory.get(key) : null; },
  setItem(key, value) { memory.set(key, String(value)); },
  removeItem(key) { memory.delete(key); },
  clear() { memory.clear(); },
};
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  scrollY: 0,
  scrollX: 0,
};
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  getElementById() { return null; },
  querySelector() { return null; },
  querySelectorAll() { return []; },
  documentElement: { dataset: {} },
  body: {},
};

const { auth, store } = await import('../public/js/store.js');
const { sync, syncNow, queueRow, queuedRows, syncSummary, plainSyncProblem, clearSyncNotices, syncTimeText } = await import('../public/js/sync.js');

const originalFetch = globalThis.fetch;
const signIn = (id, deviceId) => Object.assign(auth, {
  signedIn: true, local: false, user: { id }, device: { id: deviceId, name: 'This device' },
});

test('waiting changes are named and a network failure is shown in plain words', async () => {
  memory.clear();
  Object.assign(sync, {
    status: 'idle', cursor: 0, queued: 0, waiting: [],
    lastSyncedAt: null, error: null, lastRejected: [], lastConflicts: [],
  });
  signIn('usr-plain-1', 'dev-plain-1');
  globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
  try {
    assert.equal(queueRow({ entity: 'task', id: 'tsk-1', title: 'Buy milk', baseRev: 1 }), true);
    assert.equal(sync.queued, 1);
    assert.equal(sync.waiting[0].label, 'task “Buy milk”');

    await syncNow();
    assert.equal(sync.status, 'error');
    assert.match(sync.error, /could not reach the server/, 'a raw fetch error must not be stored');
    assert.doesNotMatch(sync.error, /Failed to fetch/);
    assert.match(syncSummary(), /This device has not synced yet\./);
    assert.match(syncSummary(), /could not reach the server/);
    assert.match(plainSyncProblem('Failed to fetch'), /Check the internet connection/);
    assert.equal(sync.waiting.length, 1, 'the waiting change stays listed after a failed sync');
    assert.equal(sync.waiting[0].label, 'task “Buy milk”');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a change saved while a push is in flight stays in the outbox', async () => {
  memory.clear();
  store.tasks = [];
  Object.assign(sync, {
    status: 'idle', cursor: 0, queued: 0, waiting: [],
    lastSyncedAt: null, error: null, lastRejected: [], lastConflicts: [],
  });
  signIn('usr-race-1', 'dev-race-1');
  assert.equal(queueRow({ entity: 'task', id: 'tsk-race', title: 'Old title', baseRev: 1 }), true);

  let calls = 0;
  let releasePush;
  const pushSeen = new Promise((resolve) => { releasePush = resolve; });
  globalThis.fetch = async (url) => {
    calls += 1;
    if (url === '/api/sync/push' && calls === 1) {
      releasePush();
      // The customer saves an edit to the same task and adds another task
      // while the push request is still waiting for its answer.
      queueRow({ entity: 'task', id: 'tsk-race', title: 'New title', baseRev: 1 });
      queueRow({ entity: 'task', id: 'tsk-race-2', title: 'Second task', baseRev: 0 });
      return {
        status: 200,
        ok: true,
        json: async () => ({
          applied: [{ entity: 'task', from: 'tsk-race', id: 'tsk-race' }],
          conflicts: [],
          rejected: [],
        }),
      };
    }
    if (String(url).startsWith('/api/sync/pull')) {
      return { status: 200, ok: true, json: async () => ({ cursor: 3, hasMore: false, fields: [], tasks: [] }) };
    }
    return { status: 200, ok: true, json: async () => ({ ok: true }) };
  };
  try {
    await syncNow();
    await pushSeen;
    assert.equal(queuedRows(), 2, 'the edit and the new task must stay queued');
    assert.equal(sync.queued, 2);
    assert.deepEqual(sync.waiting.map((w) => w.label), ['task “New title”', 'task “Second task”']);
    const saved = JSON.parse(memory.get('fields.sync.outbox.usr-race-1'));
    assert.equal(saved.find((r) => r.id === 'tsk-race').title, 'New title');
    assert.ok(saved.some((r) => r.id === 'tsk-race-2'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a conflict names the winning device and a later failure shows the last sync time', async () => {
  memory.clear();
  store.tasks = [];
  Object.assign(sync, {
    status: 'idle', cursor: 0, queued: 0, waiting: [],
    lastSyncedAt: null, error: null, lastRejected: [], lastConflicts: [],
  });
  signIn('usr-plain-2', 'dev-plain-2');
  assert.equal(queueRow({ entity: 'task', id: 'tsk-2', title: 'Plan launch', baseRev: 1 }), true);

  let calls = 0;
  globalThis.fetch = async (url) => {
    calls += 1;
    if (url === '/api/sync/push' && calls === 1) {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          applied: [],
          conflicts: [{
            entity: 'task',
            id: 'tsk-2',
            current: { id: 'tsk-2', fieldId: 'fld-1', title: 'Firefox version', deleted: false },
            winner: { id: 'dev-plain-1', name: 'Firefox on Windows' },
          }],
          rejected: [],
        }),
      };
    }
    if (String(url).startsWith('/api/sync/pull')) {
      return { status: 200, ok: true, json: async () => ({ cursor: 7, hasMore: false, fields: [], tasks: [] }) };
    }
    return { status: 200, ok: true, json: async () => ({ ok: true }) };
  };
  try {
    await syncNow();
    assert.equal(sync.status, 'synced');
    assert.equal(sync.queued, 0);
    assert.equal(sync.waiting.length, 0);
    assert.equal(sync.lastConflicts.length, 1);
    assert.equal(sync.lastConflicts[0].label, 'task “Plan launch”');
    assert.equal(sync.lastConflicts[0].winner, 'Firefox on Windows');
    assert.equal(store.tasks.find((t) => t.id === 'tsk-2').title, 'Firefox version');
    assert.match(syncSummary(), /Up to date\. Last synced at /);

    globalThis.fetch = async () => { throw new TypeError('Failed to fetch'); };
    await syncNow();
    assert.equal(sync.status, 'error');
    assert.match(syncSummary(), /This device has not synced since /);
    assert.ok(sync.lastSyncedAt, 'the last successful sync time is kept');
    assert.ok(syncSummary().includes(syncTimeText(sync.lastSyncedAt)), 'the Sync card uses one time format');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('old conflict and reject notices clear on user switch and sign-out', async () => {
  memory.clear();
  store.tasks = [];
  Object.assign(sync, {
    status: 'idle', cursor: 0, queued: 0, waiting: [],
    lastSyncedAt: null, error: null, lastRejected: [], lastConflicts: [],
  });
  signIn('usr-notice-1', 'dev-notice-1');
  queueRow({ entity: 'task', id: 'tsk-notice', title: 'Bad change', baseRev: 1 });

  globalThis.fetch = async (url) => {
    if (url === '/api/sync/push') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          applied: [],
          conflicts: [{ entity: 'task', id: 'tsk-notice', current: null, winner: null }],
          rejected: [{ entity: 'task', id: 'tsk-notice-2', reason: 'The field was deleted on the server.' }],
        }),
      };
    }
    if (String(url).startsWith('/api/sync/pull')) {
      return { status: 200, ok: true, json: async () => ({ cursor: 1, hasMore: false, fields: [], tasks: [] }) };
    }
    return { status: 200, ok: true, json: async () => ({ ok: true }) };
  };
  try {
    await syncNow();
    assert.equal(sync.lastConflicts.length, 1);
    assert.equal(sync.lastRejected.length, 1);

    // A different user signs in on the same tab: no notice from the old user remains.
    signIn('usr-notice-2', 'dev-notice-2');
    await syncNow();
    assert.equal(sync.lastConflicts.length, 0);
    assert.equal(sync.lastRejected.length, 0);

    // Create a notice again, then sign out.
    queueRow({ entity: 'task', id: 'tsk-notice-3', title: 'Bad change 2', baseRev: 1 });
    await syncNow();
    assert.equal(sync.lastConflicts.length, 1);
    assert.equal(sync.lastRejected.length, 1);
    Object.assign(auth, { signedIn: false, user: null, device: null });
    clearSyncNotices();
    assert.equal(sync.lastConflicts.length, 0);
    assert.equal(sync.lastRejected.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a reject notice clears when the outbox is empty', async () => {
  memory.clear();
  store.tasks = [];
  Object.assign(sync, {
    status: 'idle', cursor: 0, queued: 0, waiting: [],
    lastSyncedAt: null, error: null, lastRejected: [], lastConflicts: [],
  });
  signIn('usr-reject-1', 'dev-reject-1');
  queueRow({ entity: 'task', id: 'tsk-reject', title: 'Refused change', baseRev: 1 });

  let push = 0;
  globalThis.fetch = async (url) => {
    if (url === '/api/sync/push' && push === 0) {
      push += 1;
      return {
        status: 200,
        ok: true,
        json: async () => ({
          applied: [], conflicts: [],
          rejected: [{ entity: 'task', id: 'tsk-reject', reason: 'The field was deleted on the server.' }],
        }),
      };
    }
    if (String(url).startsWith('/api/sync/pull')) {
      return { status: 200, ok: true, json: async () => ({ cursor: 2, hasMore: false, fields: [], tasks: [] }) };
    }
    return { status: 200, ok: true, json: async () => ({ ok: true }) };
  };
  try {
    await syncNow();
    assert.equal(sync.lastRejected.length, 1);
    await syncNow();
    assert.equal(sync.lastRejected.length, 0, 'the old reject notice must clear once the outbox is empty');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
