import { reportError } from './errors.js';

/* Single source of truth: the server's snapshot, plus every derivation the spec asks for. */

export const store = {
  fields: [],
  tasks: [],
  steps: [],
  deps: [],
  notes: [],
  fieldMap: new Map(),
  taskMap: new Map(),
  stepsMap: new Map(),
  notesMap: new Map(),
  depsMap: new Map(),
  dependentsMap: new Map(),
  openByField: new Map(),
  appVersion: '',
  buildLabel: '',
  dataFile: '',
};

function index() {
  store.fieldMap = new Map(store.fields.map((f) => [f.id, f]));
  store.taskMap = new Map(store.tasks.map((t) => [t.id, t]));

  // One pass per collection, so a row lookup is O(1) instead of a scan.
  const stepsMap = new Map();
  for (const s of store.steps) {
    if (!stepsMap.has(s.taskId)) stepsMap.set(s.taskId, []);
    stepsMap.get(s.taskId).push(s);
  }
  store.stepsMap = stepsMap;

  const notesMap = new Map();
  for (const n of store.notes) {
    if (!notesMap.has(n.taskId)) notesMap.set(n.taskId, []);
    notesMap.get(n.taskId).push(n);
  }
  store.notesMap = notesMap;

  const depsMap = new Map();
  const dependentsMap = new Map();
  for (const d of store.deps) {
    if (!depsMap.has(d.taskId)) depsMap.set(d.taskId, []);
    depsMap.get(d.taskId).push(d.dependsOnTaskId);
    if (!dependentsMap.has(d.dependsOnTaskId)) dependentsMap.set(d.dependsOnTaskId, []);
    dependentsMap.get(d.dependsOnTaskId).push(d.taskId);
  }
  store.depsMap = depsMap;
  store.dependentsMap = dependentsMap;

  const openByField = new Map();
  for (const t of store.tasks) {
    if (t.completedAt) continue;
    openByField.set(t.fieldId, (openByField.get(t.fieldId) || 0) + 1);
  }
  store.openByField = openByField;
}

export async function load() {
  const res = await fetch('/api/state');
  if (!res.ok) throw new Error('Could not load the app');
  apply(await res.json());
}

/* ---------- row shapes: one place each ---------- */

/** `/api/state` and a sync page send the same camelCase rows; both come through here. */
function fieldRow(f) {
  return {
    id: f.id, name: f.name, description: f.description, color: f.color, emoji: f.emoji ?? null,
    priorityUrgency: f.priorityUrgency ?? null, shareToken: f.shareToken ?? null,
    readOnly: !!f.readOnly, sharedBy: f.sharedBy ?? null,
    createdAt: f.createdAt, rev: f.rev ?? 0,
  };
}

/** A sync page nests steps under their task, so `taskId` falls back to the owner. */
function stepRow(s, taskId = s.taskId) {
  return {
    id: s.id, taskId, position: s.position, title: s.title,
    estimatedMinutes: s.estimatedMinutes, done: !!s.done,
  };
}

function noteRow(n, taskId = n.taskId) {
  return {
    id: n.id, taskId, body: n.body, createdAt: n.createdAt,
    promotedTaskId: n.promotedTaskId ?? null, promotedStepId: n.promotedStepId ?? null,
    refinedAt: n.refinedAt ?? null,
  };
}

/* ---------- sync pages ---------- */

function removeTask(id) {
  store.tasks = store.tasks.filter((t) => t.id !== id);
  store.steps = store.steps.filter((s) => s.taskId !== id);
  store.notes = store.notes.filter((n) => n.taskId !== id);
  store.deps = store.deps.filter((d) => d.taskId !== id && d.dependsOnTaskId !== id);
}

/**
 * The one task shape. `/api/state` and a sync page send the same camelCase row, so
 * both go through here: a new task attribute is added once, not once per source.
 */
function taskRow(t) {
  return {
    id: t.id, fieldId: t.fieldId, title: t.title, description: t.description,
    urgency: t.urgency, value: t.value, interest: t.interest, influence: t.influence,
    goalHorizon: t.goalHorizon, duration: t.duration, durationSource: t.durationSource,
    completedAt: t.completedAt, seriesId: t.seriesId, repeatFrequency: t.repeatFrequency,
    repeatInterval: t.repeatInterval, dueAt: t.dueAt, reminderMode: t.reminderMode,
    reminderAt: t.reminderAt, remindedAt: t.remindedAt, skippedAt: t.skippedAt,
    resumeDueAt: t.resumeDueAt, createdAt: t.createdAt, updatedAt: t.updatedAt, rev: t.rev ?? 0,
  };
}

function upsertTask(t) {
  const row = taskRow(t);
  const at = store.tasks.findIndex((x) => x.id === t.id);
  if (at >= 0) store.tasks[at] = row;
  else store.tasks.push(row);

  // A task travels with its children, so its sets are replaced wholesale.
  store.steps = store.steps.filter((s) => s.taskId !== t.id);
  for (const s of t.steps || []) store.steps.push(stepRow(s, t.id));
  store.deps = store.deps.filter((d) => d.taskId !== t.id);
  for (const dep of t.dependsOn || []) store.deps.push({ taskId: t.id, dependsOnTaskId: dep });
  store.notes = store.notes.filter((n) => n.taskId !== t.id);
  for (const n of t.notes || []) store.notes.push(noteRow(n, t.id));
}

/**
 * Merges one sync page into the store: fields first (a field can carry its tasks
 * away with it), then tasks with their steps, dependencies and notes. Deleted
 * rows are tombstones, removed rather than resurrected.
 */
export function applyChanges({ fields = [], tasks = [] }) {
  let changed = false;

  for (const f of fields) {
    if (f.deleted) {
      if (store.fields.some((x) => x.id === f.id)) changed = true;
      store.fields = store.fields.filter((x) => x.id !== f.id);
      for (const t of store.tasks.filter((x) => x.fieldId === f.id)) { removeTask(t.id); changed = true; }
      continue;
    }
    const row = fieldRow(f);
    const at = store.fields.findIndex((x) => x.id === f.id);
    if (at >= 0) store.fields[at] = row;
    else store.fields.push(row);
    changed = true;
  }

  for (const t of tasks) {
    if (t.deleted) removeTask(t.id);
    else upsertTask(t);
    changed = true;
  }

  if (changed) index();
  return changed;
}

/** Adopts a server id for a row this device created: the id changes, the row stays. */
export function remapId(entity, from, to) {
  if (!from || !to || from === to) return;
  if (entity === 'field') {
    store.fields = store.fields.map((f) => (f.id === from ? { ...f, id: to } : f));
    store.tasks = store.tasks.map((t) => (t.fieldId === from ? { ...t, fieldId: to } : t));
  } else {
    store.tasks = store.tasks.map((t) => (t.id === from ? { ...t, id: to } : t));
    store.steps = store.steps.map((s) => (s.taskId === from ? { ...s, taskId: to } : s));
    store.notes = store.notes.map((n) => (n.taskId === from ? { ...n, taskId: to } : n));
    store.deps = store.deps.map((d) => ({
      taskId: d.taskId === from ? to : d.taskId,
      dependsOnTaskId: d.dependsOnTaskId === from ? to : d.dependsOnTaskId,
    }));
  }
  index();
}

function sharedRows(shared) {
  return {
    fields: (shared?.fields || []).map(fieldRow),
    tasks: (shared?.tasks || []).map(taskRow),
    steps: (shared?.steps || []).map((s) => stepRow(s)),
    notes: (shared?.notes || []).map((n) => noteRow(n)),
  };
}

/** Replaces only the read-only shared fields, tasks and children. Returns true on change. */
export function applyShared(shared) {
  const next = sharedRows(shared);
  const oldTaskIds = new Set(store.tasks
    .filter((t) => store.fieldMap.get(t.fieldId)?.readOnly)
    .map((t) => t.id));
  const before = {
    fields: store.fields.filter((f) => f.readOnly),
    tasks: store.tasks.filter((t) => oldTaskIds.has(t.id)),
    steps: store.steps.filter((s) => oldTaskIds.has(s.taskId)),
    notes: store.notes.filter((n) => oldTaskIds.has(n.taskId)),
  };
  const same = JSON.stringify(before) === JSON.stringify(next);
  store.fields = [...store.fields.filter((f) => !f.readOnly), ...next.fields];
  store.tasks = [...store.tasks.filter((t) => !oldTaskIds.has(t.id)), ...next.tasks];
  store.steps = [...store.steps.filter((s) => !oldTaskIds.has(s.taskId)), ...next.steps];
  store.deps = store.deps.filter((d) => !oldTaskIds.has(d.taskId));
  store.notes = [...store.notes.filter((n) => !oldTaskIds.has(n.taskId)), ...next.notes];
  index();
  return !same;
}

export function apply(payload) {
  // The server stamps every state payload with its package.json version and
  // always includes `shared`, so old shared rows are never kept here.
  if (payload.appVersion) store.appVersion = payload.appVersion;
  if (payload.buildLabel) store.buildLabel = payload.buildLabel;
  if (payload.dataFile) store.dataFile = payload.dataFile;
  adoptPriority(payload);
  const shared = sharedRows(payload.shared);
  store.fields = [...payload.fields.map(fieldRow), ...shared.fields];
  store.tasks = [...payload.tasks.map(taskRow), ...shared.tasks];
  store.steps = [...payload.steps.map((s) => stepRow(s)), ...shared.steps];
  store.deps = [...payload.deps];
  store.notes = [...payload.notes.map((n) => noteRow(n)), ...shared.notes];
  index();
}

async function request(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status >= 500) reportError({ message: `API ${res.status} ${method} ${path}: ${data.error || ''}`, url: location.href });
    throw new Error(data.error || 'That did not work');
  }
  apply(data);
  return data;
}

const signedIn = () => auth.signedIn && !!auth.user;
const syncApi = () => import('./sync.js');

export const api = {
  // Signed-in writes go through the sync outbox, so they wait offline and keep
  // the revision they started from. Signed out, they go straight to the server.
  createField: async (body) => (signedIn() ? (await syncApi()).queueFieldCreate(body) : request('POST', '/api/fields', body)),
  updateField: async (id, body) => {
    if (!signedIn()) return request('PATCH', `/api/fields/${id}`, body);
    const field = fieldOf(id);
    if (!field) throw new Error('Field not found');
    return (await syncApi()).queueFieldUpdate(field, body);
  },
  deleteField: async (id) => (signedIn()
    ? (await syncApi()).queueFieldDelete(fieldOf(id))
    : request('DELETE', `/api/fields/${id}`)),
  restoreField: async (id) => {
    if (signedIn() && (await syncApi()).cancelQueuedDelete('field', id)) return { ok: true };
    return request('POST', `/api/fields/${id}/restore`, {});
  },
  // Sharing is a server-side link, not a synced row: it does not bump the field
  // revision and does not wait in the offline queue. The local copy is patched
  // here so the dialog shows the new state at once.
  setFieldShare: async (id, shared) => {
    const res = await fetch(`/api/fields/${id}/share`, { method: shared ? 'POST' : 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'That did not work');
    const field = store.fields.find((f) => f.id === id);
    if (field) field.shareToken = data.shareToken ?? null;
    return data.shareToken ?? null;
  },
  listFieldViewers: async (id) => {
    const res = await fetch(`/api/fields/${id}/viewers`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not load viewers');
    return data.viewers || [];
  },
  addFieldViewer: async (id, email) => {
    const res = await fetch(`/api/fields/${id}/viewers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not add that viewer');
    return data.viewers || [];
  },
  removeFieldViewer: async (id, viewerEmail) => {
    const res = await fetch(`/api/fields/${id}/viewers/${encodeURIComponent(viewerEmail)}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not remove that viewer');
    return data.viewers || [];
  },
  createTask: async (body) => (signedIn() ? (await syncApi()).queueTaskCreate(body) : request('POST', '/api/tasks', body)),
  // One request, one commit: either every selected row changes or none does (§16).
  bulkTask: async (body) => {
    if (signedIn() && body?.action === 'delete') {
      const { queueTaskDelete } = await syncApi();
      let affected = 0;
      for (const id of body.ids || []) {
        const task = taskOf(id);
        if (!task) continue;
        await queueTaskDelete(task);
        affected++;
      }
      return { ok: true, bulk: { affected } };
    }
    return request('POST', '/api/tasks/bulk', body);
  },
  updateTask: async (id, body) => {
    if (!signedIn()) return request('PATCH', `/api/tasks/${id}`, body);
    const task = taskOf(id);
    if (!task) throw new Error('Task not found');
    return (await syncApi()).queueTaskUpdate(task, body);
  },
  deleteTask: async (id) => (signedIn()
    ? (await syncApi()).queueTaskDelete(taskOf(id))
    : request('DELETE', `/api/tasks/${id}`)),
  restoreTask: async (id, dependsOn) => {
    if (signedIn() && (await syncApi()).cancelQueuedDelete('task', id)) return { ok: true };
    return request('POST', `/api/tasks/${id}/restore`, { dependsOn });
  },
  completeTask: (id, body = {}) => request('POST', `/api/tasks/${id}/complete`, body),
  reopenTask: (id) => request('POST', `/api/tasks/${id}/reopen`, {}),
  restoreTaskState: (id, body) => request('POST', `/api/tasks/${id}/state`, body),
  moveTask: (id, body) => request('POST', `/api/tasks/${id}/move`, body),
  snooze: (id) => request('POST', `/api/tasks/${id}/snooze`, {}),
  markReminded: (id) => request('POST', `/api/tasks/${id}/reminded`, {}),
  resumeSeries: (id) => request('POST', `/api/tasks/${id}/resume-series`, {}),
  setStepDone: (id, done) => request('PATCH', `/api/steps/${id}`, { done }),
  addNote: async (taskId, text) => (signedIn()
    ? (await syncApi()).queueNoteAdd(taskOf(taskId), text)
    : request('POST', `/api/tasks/${taskId}/notes`, { body: text })),
  deleteNote: async (id) => {
    if (signedIn()) {
      const note = store.notes.find((n) => n.id === id);
      const task = note ? taskOf(note.taskId) : null;
      if (task) return (await syncApi()).queueNoteDelete(task, id);
    }
    return request('DELETE', `/api/notes/${id}`);
  },
  promoteNote: (id, mode) => request('POST', `/api/notes/${id}/promote`, { mode }),
  // The answer is the whole state again, plus the rows the import added.
  importData: async (data, { replace = false } = {}) => {
    const out = await request('POST', '/api/import', { data, replace });
    // Replace makes the server copy the truth: queued rows from this device must
    // not push later and bring removed rows back.
    if (replace && signedIn()) {
      const sync = await syncApi();
      sync.rememberEpoch(out.epoch);
      sync.clearOutbox();
    }
    return out;
  },
};

/* ---------- preferences ---------- */

// Only a signed-in account has a server copy; see savePriorityWeights for the local one.
export const prefsApi = {
  /** The account's copy, for a tab that stayed open while another device changed it. */
  loadPriority: async () => {
    const res = await fetch('/api/preferences');
    if (!res.ok) throw new Error('Could not read the account settings');
    const data = await res.json();
    adoptPriority(data);
    return data;
  },
  savePriority: async (urgency) => {
    const res = await fetch('/api/preferences', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ priorityUrgency: urgency }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'The weights did not save to your account');
    adoptPriority(data);
    return data;
  },
};

/* ---------- auth ---------- */

// `local` means no session: the single-user mode the app ships with.
export const auth = { signedIn: false, local: true, user: null, device: null };

export async function loadAuth() {
  try {
    const res = await fetch('/api/auth/me');
    if (res.ok) Object.assign(auth, await res.json());
  } catch { /* keep the local defaults */ }
}

export const authApi = {
  requestLink: async (email) => {
    const res = await fetch('/api/auth/magic-link', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not send the link');
    return data;
  },
  signOut: async () => {
    const res = await fetch('/api/auth/sign-out', { method: 'POST' });
    if (!res.ok) throw new Error('Could not sign out');
  },
  // Signs every device out and frees every seat; still needs the emailed link.
  resetDevices: async (email) => {
    const res = await fetch('/api/auth/devices/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not reset devices');
    return data;
  },
};

/* ---------- account: profile, plan, licence, devices ---------- */

// Filled by loadAccount() when a session exists; the local build never loads it.
export const account = {
  loaded: false, profile: null, plan: null, license: null,
  seatsUsed: 0, usage: { fields: 0, tasks: 0 }, devices: [], adoption: null, seatNotice: null, reissueNotice: null, checkoutUrl: null,
};

function clearAccount() {
  Object.assign(account, {
    loaded: false, profile: null, plan: null, license: null,
    seatsUsed: 0, usage: { fields: 0, tasks: 0 }, devices: [], adoption: null, seatNotice: null, reissueNotice: null, checkoutUrl: null,
  });
}

export async function loadAccount() {
  if (!auth.signedIn) { clearAccount(); return account; }
  const res = await fetch('/api/account');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not load your account');
  Object.assign(account, data, { loaded: true });
  return account;
}

async function accountRequest(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'That did not work');
  Object.assign(account, data, { loaded: true });
  return data;
}

export const accountApi = {
  updateProfile: (displayName) => accountRequest('PATCH', '/api/account', { displayName }),
  activateLicense: (key) => accountRequest('POST', '/api/account/license', { key }),
  deactivateLicense: () => accountRequest('DELETE', '/api/account/license'),
  emailLicense: async () => {
    const res = await fetch('/api/account/license/email', { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not send the licence key');
    return data;
  },
  deleteAccount: async (confirmEmail) => {
    const res = await fetch('/api/account', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirmEmail }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not delete the account');
    return data;
  },
  // Signing out every other device keeps this one: the seat escape hatch.
  revokeOtherDevices: async () => {
    const res = await fetch('/api/auth/devices', { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'That did not work');
    return data;
  },
  // Drops the signed-out rows from the device list; live devices are untouched.
  clearRevokedDevices: async () => {
    const res = await fetch('/api/auth/devices/revoked', { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'That did not work');
    return data;
  },
  revokeDevice: async (id) => {
    // Not `request`: revoking a device answers with no app state, and request applies it.
    const res = await fetch(`/api/auth/devices/${id}`, { method: 'DELETE' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'That did not work');
    return data;
  },
  reset: clearAccount,
};

/* ---------- provider keys (bring your own key) ---------- */

// Filled by loadKeys() on the AI keys tab. Keys belong to the user id in the
// session, or to local mode when there is no session.
const KEY_PROVIDER_NAMES = {
  openai: 'OpenAI', anthropic: 'Anthropic', google: 'Google Gemini',
  openrouter: 'OpenRouter', nvidia: 'NVIDIA NIM', custom: 'Custom',
};
const KEY_PREFIXES = [
  ['nvapi-', 'nvidia'], ['sk-ant-', 'anthropic'], ['sk-or-', 'openrouter'],
  ['sk-proj-', 'openai'], ['sk-', 'openai'], ['AIza', 'google'],
];

/** The provider a key looks like it belongs to, or null when the shape is unknown. */
export function keyProviderGuess(key) {
  const text = String(key ?? '').trim();
  for (const [prefix, provider] of KEY_PREFIXES) {
    if (text.startsWith(prefix)) return provider;
  }
  return null;
}

/** Plain warning when a key does not match the chosen provider, else an empty string. */
export function keyProviderWarning(providerId, key) {
  const guess = keyProviderGuess(key);
  if (!guess || !providerId || providerId === 'custom' || guess === providerId) return '';
  const right = KEY_PROVIDER_NAMES[guess] || guess;
  const chosen = KEY_PROVIDER_NAMES[providerId] || providerId;
  return `This key looks like a ${right} key, but ${chosen} is selected. Choose ${right}, or the provider will refuse the key (401).`;
}

// Recognisable model families and the provider they belong to in this app.
const MODEL_FAMILIES = [
  [/^(?:gpt-|chatgpt-|o[134](?:-|$))/, 'openai'],
  [/^claude/, 'anthropic'],
  [/^gemini/, 'google'],
  [/^glm/, 'nvidia'],
];

/** Plain warning when a model name does not look like it belongs to the chosen provider. */
export function modelProviderWarning(providerId, model) {
  const text = String(model ?? '').trim().toLowerCase();
  if (!text || !providerId || providerId === 'custom' || providerId === 'openrouter') return '';
  const chosen = KEY_PROVIDER_NAMES[providerId] || providerId;
  const slash = text.indexOf('/');
  const tail = slash >= 0 ? text.slice(slash + 1) : text;
  const family = MODEL_FAMILIES.find(([pattern]) => pattern.test(tail))?.[1] || null;
  if (family && family !== providerId) {
    const right = KEY_PROVIDER_NAMES[family] || family;
    return `This model looks like ${right}, not ${chosen}. Check the provider, or the provider may refuse the model (404).`;
  }
  if (slash >= 0 && ['openai', 'anthropic', 'google'].includes(providerId)) {
    const vendor = text.slice(0, slash);
    return `This model name starts with “${vendor}/”, which ${chosen} usually does not use. Check the provider, or the provider may refuse the model (404).`;
  }
  return '';
}
export const keys = { loaded: false, list: [], providers: [] };

function applyKeys(data) {
  keys.list = data.keys || [];
  if (data.providers) keys.providers = data.providers;
  keys.loaded = true;
}

export async function loadKeys() {
  const res = await fetch('/api/keys');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not load your keys');
  applyKeys(data);
  return keys;
}

async function keyRequest(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'That did not work');
  applyKeys(data);
  return data;
}

export const keysApi = {
  add: (body) => keyRequest('POST', '/api/keys', body),
  remove: (id) => keyRequest('DELETE', `/api/keys/${encodeURIComponent(id)}`),
  setPrimary: (id) => keyRequest('POST', `/api/keys/${encodeURIComponent(id)}/primary`, {}),
  setModel: (id, model) => keyRequest('POST', `/api/keys/${encodeURIComponent(id)}/model`, { model }),
  check: (id) => keyRequest('POST', `/api/keys/${encodeURIComponent(id)}/check`, {}),
  reset: () => { keys.loaded = false; keys.list = []; keys.providers = []; },
};

/* ---------- client error log ---------- */

export const clientErrors = { loaded: false, items: [] };

export async function loadClientErrors() {
  const res = await fetch('/api/client-errors');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not load the error log');
  clientErrors.items = data.errors || [];
  clientErrors.loaded = true;
  return clientErrors;
}

export async function clearClientErrors() {
  const res = await fetch('/api/client-errors', { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not clear the error log');
  clientErrors.items = [];
  clientErrors.loaded = true;
  return data;
}

/* ---------- agent tokens ----------
 *
 * A signed-in owner's personal tokens. The full token comes back once, at
 * creation, and is kept only in the Settings screen until the person copies
 * it; every later read returns the prefix only.
 */
export const agentTokens = { loaded: false, list: [] };

function applyAgentTokens(data) {
  agentTokens.list = data.tokens || [];
  agentTokens.loaded = true;
}

export async function loadAgentTokens() {
  const res = await fetch('/api/auth/tokens');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not load your tokens');
  applyAgentTokens(data);
  return agentTokens;
}

async function agentTokenRequest(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'That did not work');
  if (data.tokens) applyAgentTokens(data);
  return data;
}

export const agentTokensApi = {
  create: (name) => agentTokenRequest('POST', '/api/auth/tokens', { name }),
  revoke: (id) => agentTokenRequest('DELETE', `/api/auth/tokens/${encodeURIComponent(id)}`),
  reset: () => { agentTokens.loaded = false; agentTokens.list = []; },
};

/* ---------- AI drafts ---------- */

// A draft is returned as text for the form, so it never touches the app store.
export const aiApi = {
  draft: async (body) => {
    const res = await fetch('/api/ai/draft', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'The draft did not work');
    return data;
  },
  apply: async (body) => {
    const res = await fetch('/api/ai/apply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'The changes did not save');
    return data;
  },
};

/* ---------- small lookups ---------- */

export const fieldOf = (id) => store.fieldMap.get(id);
export const taskOf = (id) => store.taskMap.get(id);
export const stepsOf = (taskId) => store.stepsMap.get(taskId) || [];
export const notesOf = (taskId) => store.notesMap.get(taskId) || [];
export const dependsOnOf = (taskId) => store.depsMap.get(taskId) || [];
export const dependentsOf = (taskId) => store.dependentsMap.get(taskId) || [];

/** The app version comes from the server; it is never written in the client. */
export function appVersionLabel() {
  return `Version ${store.appVersion || 'unknown'}`;
}

export const isOpen = (task) => !task.completedAt;
export const openTasks = () => store.tasks.filter((t) => isOpen(t) && !fieldOf(t.fieldId)?.readOnly);
export const openCountIn = (fieldId) => store.openByField.get(fieldId) || 0;

export function blockedInfo(taskOrId) {
  const task = typeof taskOrId === 'string' ? taskOf(taskOrId) : taskOrId;
  if (!task) return { blocked: false, blockers: [] };
  const blockers = dependsOnOf(task.id).map(taskOf).filter((t) => t && isOpen(t));
  return { blocked: blockers.length > 0, blockers };
}

/** Field averages over open tasks that actually hold each attribute; unset is excluded, never 0. */
export function averagesFor(fieldId) {
  const open = openTasks().filter((t) => t.fieldId === fieldId);
  const out = {};
  for (const attr of ['urgency', 'value', 'interest', 'influence']) {
    const held = open.filter((t) => t[attr] !== null && t[attr] !== undefined);
    out[attr] = {
      value: held.length ? Math.round((held.reduce((s, t) => s + t[attr], 0) / held.length) * 10) / 10 : null,
      count: held.length,
    };
  }
  const timed = open.filter((t) => t.duration !== null && t.duration !== undefined);
  const total = timed.reduce((s, t) => s + t.duration, 0);
  out.duration = {
    value: timed.length ? Math.round(total / timed.length) : null,
    total: timed.length ? total : null,
    count: timed.length,
  };
  const scored = open.map((t) => priorityScore(t)).filter((v) => v !== null);
  out.priority = {
    value: scored.length ? Math.round((scored.reduce((s, v) => s + v, 0) / scored.length) * 10) / 10 : null,
    count: scored.length,
  };
  out.taskCount = open.length;
  return out;
}

/* ---------- priority ---------- */

/**
 * One number per task: a weighted mix of urgency and value. The weights are a
 * share of 100, kept in this browser like the theme. An attribute that is unset
 * is left out, never counted as zero, so a task with one score still ranks.
 */
export const DEFAULT_PRIORITY_WEIGHTS = { urgency: 60, value: 40 };
const WEIGHTS_KEY = 'fields.priorityWeights';

export const priorityWeights = { ...DEFAULT_PRIORITY_WEIGHTS };
// The account the browser copy belongs to; null until someone signs in.
let weightsOwner = null;
try {
  const saved = JSON.parse(localStorage.getItem(WEIGHTS_KEY) || 'null');
  if (Number.isFinite(saved?.urgency) && saved.urgency >= 0 && saved.urgency <= 100) {
    priorityWeights.urgency = Math.round(saved.urgency);
    weightsOwner = typeof saved.owner === 'string' ? saved.owner : null;
  }
} catch { /* private mode or a bad value: keep the default */ }
priorityWeights.value = 100 - priorityWeights.urgency;

/** Mirrors a share into this browser, beside the account it belongs to. */
function rememberWeights(share) {
  priorityWeights.urgency = share;
  priorityWeights.value = 100 - share;
  if (auth.signedIn && auth.user?.id) weightsOwner = auth.user.id;
  try {
    localStorage.setItem(WEIGHTS_KEY, JSON.stringify({ urgency: share, owner: weightsOwner }));
  } catch { /* private mode */ }
}

/** The account's copy wins; without one, the browser copy above stands. */
function adoptPriority(payload) {
  const share = payload?.priority?.urgency;
  if (Number.isFinite(share) && share >= 0 && share <= 100) rememberWeights(Math.round(share));
}

/**
 * A browser copy belongs to the account that set it. A different account signing
 * in starts from the default shares, never the previous account's; its own stored
 * weights replace them when the state load brings them. A copy no account has
 * claimed yet is taken over as it is, which is how local mode hands itself on.
 */
export function reconcileWeightsOwner() {
  if (!auth.signedIn || !auth.user?.id) return;
  if (auth.user.id === weightsOwner) return;
  if (weightsOwner === null) rememberWeights(priorityWeights.urgency);
  else rememberWeights(DEFAULT_PRIORITY_WEIGHTS.urgency);
}

/** Sets urgency's share (0-100); value takes the rest. */
export function savePriorityWeights(urgency) {
  rememberWeights(Math.round(Math.max(0, Math.min(100, Number(urgency) || 0))));
}

/**
 * The urgency share a field sets for itself, or null when it follows the account.
 * One rule, so the score, the tooltip and the "own mix" marks always agree.
 */
export function fieldOwnShare(field) {
  const share = field?.priorityUrgency;
  return Number.isFinite(share) && share >= 0 && share <= 100 ? share : null;
}

/** The mix a task's field uses: its own share when it has one, else the account's. */
function fieldWeights(fieldId) {
  const share = fieldOwnShare(fieldOf(fieldId));
  return share === null ? priorityWeights : { urgency: share, value: 100 - share };
}

/** 1-10, or null when neither urgency nor value is set. */
export function priorityScore(task) {
  const weights = fieldWeights(task.fieldId);
  let sum = 0;
  let weight = 0;
  for (const key of ['urgency', 'value']) {
    const score = task[key];
    if (score === null || score === undefined) continue;
    sum += score * weights[key];
    weight += weights[key];
  }
  return weight ? Math.round((sum / weight) * 10) / 10 : null;
}

/** How the score is made, for tooltips and Settings. */
export function priorityFormula(fieldId) {
  const weights = fieldWeights(fieldId);
  const own = fieldOwnShare(fieldOf(fieldId)) !== null;
  return `urgency ${weights.urgency}% \u00b7 value ${weights.value}%${own ? ' (set by this field)' : ''}`;
}

export function summaries() {
  const open = openTasks();
  const blocked = open.filter((t) => blockedInfo(t).blocked).length;
  const recurring = open.filter((t) => t.repeatFrequency !== 'none').length;
  const timed = open.filter((t) => t.duration !== null && t.duration !== undefined);
  return {
    open: open.length,
    blocked,
    recurring,
    avgDuration: timed.length ? Math.round(timed.reduce((s, t) => s + t.duration, 0) / timed.length) : null,
  };
}

export function stepProgress(taskId) {
  const steps = stepsOf(taskId);
  if (!steps.length) return null;
  return { done: steps.filter((s) => s.done).length, total: steps.length };
}

/* ---------- formatting ---------- */

export function formatDuration(minutes) {
  if (minutes === null || minutes === undefined) return '—';
  if (minutes < 60) return `${minutes}m`;
  // Weeks and days are the bigger units, so long totals stay short.
  if (minutes >= 10080) {
    const w = Math.floor(minutes / 10080);
    const rest = minutes % 10080;
    return rest ? `${w}w ${formatDuration(rest)}` : `${w}w`;
  }
  if (minutes < 1440) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  const d = Math.floor(minutes / 1440);
  const rest = minutes % 1440;
  return `${d}d ${formatDuration(rest)}`;
}

const dtf = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
const df = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });

export const formatDateTime = (iso) => (iso ? dtf.format(new Date(iso)) : '—');
export const formatDate = (iso) => (iso ? df.format(new Date(iso)) : '—');
export const formatLocalDate = (date) => (date ? df.format(date) : '—');

/* ---------- reminders ---------- */

export function reminderInfo(task) {
  if (!task.reminderMode || task.reminderMode === 'off' || !task.reminderAt) return null;
  const at = new Date(task.reminderAt);
  const fired = task.remindedAt || at.getTime() <= Date.now();
  const modes = {
    due_time: 'At the due time',
    before_1h: '1 hour before',
    before_1d: '1 day before',
    custom: 'Custom moment',
  };
  return {
    at,
    fired: !!fired,
    mode: task.reminderMode,
    modeLabel: modes[task.reminderMode],
    text: fired ? `Reminded ${formatDateTime(task.reminderAt)}` : formatDateTime(task.reminderAt),
  };
}

/* ---------- sort ---------- */

export const SORT_KEYS = [
  { key: 'priority', label: 'Priority' },
  { key: 'goal_horizon', label: 'Goal horizon' },
  { key: 'urgency', label: 'Urgency' },
  { key: 'value', label: 'Value' },
  { key: 'interest', label: 'Interest' },
  { key: 'influence', label: 'Influence' },
  { key: 'duration', label: 'Duration' },
  { key: 'steps_remaining', label: 'Steps remaining' },
  { key: 'due', label: 'Due date' },
  { key: 'created', label: 'Created' },
  { key: 'completed', label: 'Completed' },
];

/*
 * The sort panel offers these in words, one choice each, so nobody has to
 * combine a column name with "ascending" or "descending". A choice is still
 * a key and a direction underneath, which is what saved views store.
 *
 * They come in groups: one heading per thing you sort by, so the list reads as
 * short blocks instead of one long run of pairs.
 */
export const SORT_GROUPS = [
  { label: 'Priority', orders: [
    { key: 'priority', dir: 'desc', label: 'Highest priority first' },
    { key: 'priority', dir: 'asc', label: 'Lowest priority first' },
  ] },
  { label: 'Urgency', orders: [
    { key: 'urgency', dir: 'desc', label: 'Most urgent first' },
    { key: 'urgency', dir: 'asc', label: 'Least urgent first' },
  ] },
  { label: 'Value', orders: [
    { key: 'value', dir: 'desc', label: 'Highest value first' },
    { key: 'value', dir: 'asc', label: 'Lowest value first' },
  ] },
  { label: 'Interest', orders: [
    { key: 'interest', dir: 'desc', label: 'Most interesting first' },
    { key: 'interest', dir: 'asc', label: 'Least interesting first' },
  ] },
  { label: 'Influence', orders: [
    { key: 'influence', dir: 'desc', label: 'Most influence first' },
    { key: 'influence', dir: 'asc', label: 'Least influence first' },
  ] },
  { label: 'Due date', orders: [
    { key: 'due', dir: 'asc', label: 'Soonest first' },
    { key: 'due', dir: 'desc', label: 'Latest first' },
  ] },
  { label: 'Time needed', orders: [
    { key: 'duration', dir: 'asc', label: 'Shortest job first' },
    { key: 'duration', dir: 'desc', label: 'Longest job first' },
  ] },
  { label: 'Steps left', orders: [
    { key: 'steps_remaining', dir: 'asc', label: 'Fewest steps first' },
    { key: 'steps_remaining', dir: 'desc', label: 'Most steps first' },
  ] },
  { label: 'Goal', orders: [
    { key: 'goal_horizon', dir: 'asc', label: 'Short-term goals first' },
    { key: 'goal_horizon', dir: 'desc', label: 'Long-term goals first' },
  ] },
  { label: 'Dates', orders: [
    { key: 'created', dir: 'desc', label: 'Newest first' },
    { key: 'created', dir: 'asc', label: 'Oldest first' },
    { key: 'completed', dir: 'desc', label: 'Recently completed first' },
    { key: 'completed', dir: 'asc', label: 'Earliest completed first' },
  ] },
];

export const SORT_ORDERS = SORT_GROUPS.flatMap((group) => group.orders);

/** Short name for the second sort key, e.g. "then urgency". */
const SORT_NOUNS = {
  priority: 'priority', goal_horizon: 'goal horizon', urgency: 'urgency', value: 'value',
  interest: 'interest', influence: 'influence', duration: 'duration',
  steps_remaining: 'steps left', due: 'due date', created: 'created date', completed: 'completed date',
};

const HORIZON_ORDER = { short_term: 0, ongoing: 1, long_term: 2 };

function sortValue(task, key) {
  switch (key) {
    case 'priority': return priorityScore(task);
    case 'goal_horizon': return HORIZON_ORDER[task.goalHorizon] ?? 9;
    case 'urgency':
    case 'value':
    case 'interest':
    case 'influence': return task[key] ?? null;
    case 'duration': return task.duration ?? null;
    case 'steps_remaining': {
      const p = stepProgress(task.id);
      return p ? p.total - p.done : null;
    }
    case 'due': return task.dueAt ? new Date(task.dueAt).getTime() : null;
    case 'created': return new Date(task.createdAt).getTime();
    case 'completed': return task.completedAt ? new Date(task.completedAt).getTime() : null;
    default: return null;
  }
}

export const DEFAULT_SORT = { key: 'goal_horizon', dir: 'asc', key2: 'urgency', dir2: 'desc' };

export function sortTasks(list, sort = DEFAULT_SORT) {
  const cmp = (a, b, key, dir) => {
    const va = sortValue(a, key);
    const vb = sortValue(b, key);
    const aNull = va === null || va === undefined;
    const bNull = vb === null || vb === undefined;
    // unset always sorts last, whichever direction is chosen
    if (aNull && bNull) return 0;
    if (aNull) return 1;
    if (bNull) return -1;
    if (va === vb) return 0;
    return (va < vb ? -1 : 1) * (dir === 'desc' ? -1 : 1);
  };
  return [...list].sort((a, b) => {
    const first = cmp(a, b, sort.key, sort.dir);
    if (first !== 0) return first;
    if (sort.key2 && sort.key2 !== sort.key) {
      const second = cmp(a, b, sort.key2, sort.dir2 || 'asc');
      if (second !== 0) return second;
    }
    return new Date(a.createdAt) - new Date(b.createdAt);
  });
}

/* ---------- filter + search ---------- */

export const emptyFilters = () => ({
  fields: [],
  horizon: 'any',
  scores: {},
  durationMin: 0,
  durationMax: null,
  due: 'any',
  deps: 'any',
  steps: 'any',
  recurrence: 'any',
  status: 'open',
});

export function searchableText(task) {
  const bits = [task.title, task.description || ''];
  for (const s of stepsOf(task.id)) bits.push(s.title);
  return bits.join(' ').toLowerCase();
}

export function filterTasks(list, filters, query = '') {
  const q = query.trim().toLowerCase();
  return list.filter((task) => {
    if (filters.status === 'open' && task.completedAt) return false;
    if (filters.status === 'completed' && !task.completedAt) return false;
    if (filters.fields.length && !filters.fields.includes(task.fieldId)) return false;
    if (filters.horizon !== 'any' && task.goalHorizon !== filters.horizon) return false;

    for (const [attr, range] of Object.entries(filters.scores || {})) {
      if (!range || (range.min <= 1 && range.max >= 10)) continue;
      if (task[attr] === null || task[attr] === undefined) return false;
      if (task[attr] < range.min || task[attr] > range.max) return false;
    }

    const hasDurationFilter = filters.durationMin > 0 || filters.durationMax !== null;
    if (hasDurationFilter) {
      if (task.duration === null || task.duration === undefined) return false;
      if (task.duration < filters.durationMin) return false;
      if (filters.durationMax !== null && task.duration > filters.durationMax) return false;
    }

    if (filters.due === 'dated' && !task.dueAt) return false;
    if (filters.due === 'undated' && task.dueAt) return false;

    if (filters.deps !== 'any') {
      const { blocked } = blockedInfo(task);
      const has = dependsOnOf(task.id).length > 0;
      if (filters.deps === 'blocked' && !blocked) return false;
      if (filters.deps === 'unblocked' && blocked) return false;
      if (filters.deps === 'has' && !has) return false;
      if (filters.deps === 'none' && has) return false;
    }

    if (filters.steps !== 'any') {
      const p = stepProgress(task.id);
      if (filters.steps === 'has' && !p) return false;
      if (filters.steps === 'none' && p) return false;
    }

    if (filters.recurrence !== 'any') {
      const recurring = task.repeatFrequency !== 'none';
      if (filters.recurrence === 'recurring' && !recurring) return false;
      if (filters.recurrence === 'oneoff' && recurring) return false;
    }

    if (q && !searchableText(task).includes(q)) return false;
    return true;
  });
}

export function activeFilterChips(filters, view) {
  const chips = [];
  if (filters.status !== 'open') chips.push({ key: 'status', label: filters.status === 'completed' ? 'COMPLETED ONLY' : 'OPEN + COMPLETED' });
  if (filters.fields.length) {
    const names = filters.fields.map((id) => fieldOf(id)?.name).filter(Boolean);
    chips.push({
      key: 'fields',
      label: view === 'field' ? 'FIELD' : `FIELD: ${filters.fields.length} OF ${store.fields.length}`,
      title: names.join(', '),
    });
  }
  if (filters.horizon !== 'any') {
    const labels = { short_term: 'SHORT-TERM', ongoing: 'ONGOING', long_term: 'LONG-TERM' };
    chips.push({ key: 'horizon', label: `HORIZON: ${labels[filters.horizon]}` });
  }
  for (const [attr, range] of Object.entries(filters.scores || {})) {
    if (!range || (range.min <= 1 && range.max >= 10)) continue;
    const name = attr.charAt(0).toUpperCase() + attr.slice(1);
    const label = range.min === range.max ? `${name.toUpperCase()} = ${range.min}`
      : (range.min > 1 && range.max >= 10 ? `${name.toUpperCase()} ≥ ${range.min}`
        : (range.min <= 1 ? `${name.toUpperCase()} ≤ ${range.max}` : `${name.toUpperCase()} ${range.min}–${range.max}`));
    chips.push({ key: `score:${attr}`, label });
  }
  if (filters.durationMin > 0 || filters.durationMax !== null) {
    chips.push({ key: 'duration', label: `DURATION ${formatDuration(filters.durationMin)}–${filters.durationMax === null ? 'ANY' : formatDuration(filters.durationMax)}` });
  }
  if (filters.due !== 'any') chips.push({ key: 'due', label: filters.due === 'dated' ? 'HAS A DUE DATE' : 'NO DUE DATE' });
  const depLabels = { blocked: 'BLOCKED', unblocked: 'UNBLOCKED', has: 'HAS DEPENDENCIES', none: 'NO DEPENDENCIES' };
  if (filters.deps !== 'any') chips.push({ key: 'deps', label: depLabels[filters.deps] });
  const stepLabels = { has: 'HAS STEPS', none: 'NO STEPS' };
  if (filters.steps !== 'any') chips.push({ key: 'steps', label: stepLabels[filters.steps] });
  if (filters.recurrence !== 'any') chips.push({ key: 'recurrence', label: filters.recurrence === 'recurring' ? 'RECURRING' : 'ONE-OFF' });
  return chips;
}

export function clearChip(filters, key) {
  if (key.startsWith('score:')) delete filters.scores[key.slice(6)];
  else if (key === 'status') filters.status = 'open';
  else if (key === 'fields') filters.fields = [];
  else if (key === 'horizon') filters.horizon = 'any';
  else if (key === 'duration') { filters.durationMin = 0; filters.durationMax = null; }
  else if (key === 'due') filters.due = 'any';
  else if (key === 'deps') filters.deps = 'any';
  else if (key === 'steps') filters.steps = 'any';
  else if (key === 'recurrence') filters.recurrence = 'any';
}

/* ---------- views ---------- */

/**
 * Three built-in views: a filter, a sort and a cap on what the list shows. The cap
 * is for reading only — the list keeps every match, so bulk actions still reach
 * the rows it hides. A blocked task cannot be started, so Next leaves them out.
 */
export const VIEWS = [
  {
    key: 'next',
    label: 'Next 3',
    blurb: 'Highest priority first, not blocked',
    empty: 'No open task you can start.',
    sort: { key: 'priority', dir: 'desc', key2: null, dir2: null },
    filters: { ...emptyFilters(), deps: 'unblocked' },
    limit: 3,
  },
  {
    key: 'due',
    label: 'Due soon',
    blurb: 'Nearest due date first',
    empty: 'No task has a due date.',
    sort: { key: 'due', dir: 'asc', key2: null, dir2: null },
    filters: { ...emptyFilters(), due: 'dated' },
    limit: 3,
  },
  {
    key: 'blocked',
    label: 'Blocked',
    blurb: 'Waiting on another task',
    empty: 'Nothing is blocked.',
    sort: { key: 'priority', dir: 'desc', key2: null, dir2: null },
    filters: { ...emptyFilters(), deps: 'blocked' },
    limit: 3,
  },
];

export const viewByKey = (key) => VIEWS.find((v) => v.key === key) || null;

export function sortLabel(sort) {
  const main = SORT_ORDERS.find((o) => o.key === sort.key && o.dir === sort.dir);
  // A view made before the list of orders existed still reads plainly.
  let out = main?.label
    || `${SORT_KEYS.find((s) => s.key === sort.key)?.label || sort.key} ${sort.dir === 'desc' ? '↓' : '↑'}`;
  if (sort.key2 && sort.key2 !== sort.key) out += `, then ${SORT_NOUNS[sort.key2] || sort.key2}`;
  return out;
}

export const HORIZONS = [
  { key: 'short_term', label: 'Short-term' },
  { key: 'ongoing', label: 'Ongoing' },
  { key: 'long_term', label: 'Long-term' },
];
