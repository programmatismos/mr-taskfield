import './errors.js';
import { icon, ATTRS } from './icons.js';
import {
  store, load, api, taskOf, fieldOf, emptyFilters, clearChip, SORT_ORDERS, SORT_GROUPS, fieldOwnShare,
  DEFAULT_SORT, HORIZONS, sortLabel, dependsOnOf, dependentsOf, reminderInfo, viewByKey, stepProgress,
  auth, loadAuth, authApi, account, loadAccount, accountApi,
  keys, loadKeys, keysApi, keyProviderWarning, modelProviderWarning, agentTokens, loadAgentTokens, agentTokensApi,
  clientErrors, loadClientErrors, clearClientErrors, appVersionLabel,
  priorityWeights, savePriorityWeights, DEFAULT_PRIORITY_WEIGHTS, prefsApi, reconcileWeightsOwner,
} from './store.js';
import { esc, toast, handleEscape, openPopover, mountTips, openDialog } from './ui.js';
import { sidebarHtml, fieldPageHtml, allTasksPageHtml, fieldsPageHtml, timelinePageHtml, timelineGroupsHtml, rowsRegionHtml, computeRows, visibleRows, ROWS_PAGE, TIMELINE_PAGE, bottomNavHtml, graphPageHtml, markFirstRunDone } from './views.js';
import { bindGraph } from './graph.js';
import { offerTaskUndo, offerFieldUndo, captureTasks, offerStateUndo, offerBulkDeleteUndo } from './undo.js';
import { openFieldEditor, openMoveCopy, openDependencyPicker, confirmAction, confirmAsync } from './dialogs.js';
import { openAiDraft, openAiAdvice } from './ai.js';
import {
  startForm, taskFormHtml, bindForm, form, formIsDirty, saveForm, confirmDiscard,
} from './task-form.js';
import { openPalette } from './palette.js';
import { syncNow, sync, syncSummary, clearSyncNotices, applyPendingChanges } from './sync.js';
import { initTheme, applyTheme } from './theme.js';
import { initReminders, openRemindersPanel } from './reminders.js';
import { reissueSignOutText, reissueBanner as reissueBannerHtml, reissueLicenceStatus } from './reissue.js';

const app = document.getElementById('app');

/* ---------- the order the person left the list in ---------- */

const SORT_KEY = 'fields.sort';
const ALL_SCOPE = 'all';

// The one order this app used before each page kept its own is now All tasks'.
function moveOldSort() {
  try {
    const old = localStorage.getItem(SORT_KEY);
    if (!old) return;
    if (!localStorage.getItem(`${SORT_KEY}.${ALL_SCOPE}`)) localStorage.setItem(`${SORT_KEY}.${ALL_SCOPE}`, old);
    localStorage.removeItem(SORT_KEY);
  } catch { /* storage blocked */ }
}
moveOldSort();

/** A stored order is used only when the sort panel still offers it. */
function readSortChoice(scope) {
  try {
    const saved = JSON.parse(localStorage.getItem(`${SORT_KEY}.${scope}`) || 'null');
    if (!saved || typeof saved !== 'object' || !saved.key) return null;
    const dir = saved.dir === 'desc' ? 'desc' : 'asc';
    if (!SORT_ORDERS.some((o) => o.key === saved.key && o.dir === dir)) return null;
    const key2 = saved.key2 && saved.key2 !== saved.key ? saved.key2 : null;
    return { key: saved.key, dir, key2, dir2: key2 ? (saved.dir2 === 'desc' ? 'desc' : 'asc') : null };
  } catch { return null; }
}

function saveSort() {
  try { localStorage.setItem(`${SORT_KEY}.${sortScope || ALL_SCOPE}`, JSON.stringify(view.sort)); } catch { /* storage blocked */ }
}

/** A deleted field takes its saved order with it, so old keys do not pile up. */
function forgetSort(fieldId) {
  try { localStorage.removeItem(`${SORT_KEY}.${fieldId}`); } catch { /* storage blocked */ }
  if (sortScope === fieldId) sortScope = null;
}

/**
 * A field deleted on another device leaves its order behind on this one.
 * After a load, drop every stored order that names no field here.
 */
function pruneSortKeys() {
  try {
    const live = new Set(store.fields.map((f) => f.id));
    for (const key of Object.keys(localStorage)) {
      if (!key.startsWith(`${SORT_KEY}.`)) continue;
      const scope = key.slice(SORT_KEY.length + 1);
      if (scope !== ALL_SCOPE && !live.has(scope)) localStorage.removeItem(key);
    }
  } catch { /* storage blocked */ }
}

// The page whose order is in view: a field's id, or "all" for the shared lists.
let sortScope = null;

/**
 * Each page keeps its own order, because different fields want different things.
 * A page with nothing saved starts from the default order.
 */
function adoptSortForScope(scope) {
  if (scope === sortScope) return;
  sortScope = scope;
  view.sort = readSortChoice(scope) || { ...DEFAULT_SORT };
}

const view = {
  kind: 'all',
  fieldId: null,
  timelineScope: 'week',
  timelineCustomFrom: '',
  timelineCustomTo: '',
  filters: emptyFilters(),
  sort: { ...DEFAULT_SORT },
  savedView: null,
  query: '',
  selected: new Set(),
  rows: [],
  totalInScope: 0,
};

let lastScopeKey = null;
let lastLimitKey = '';
let lastListRoute = { name: 'all', id: null };
let formKey = null;
let formCleanup = null;
let pendingFocus = null;
let searchTimer;

/* ---------- routing ---------- */

function parseRoute() {
  const hash = location.hash.replace(/^#\/?/, '');
  const [path, query] = hash.split('?');
  const params = new URLSearchParams(query || '');
  if (path === 'task/new') return { name: 'task-new', fieldId: params.get('field') || null };
  if (path.startsWith('task/')) return { name: 'task', id: path.slice(5) };
  if (path.startsWith('field/')) return { name: 'field', id: path.slice(6), view: params.get('view') || null };
  if (path === 'settings') return { name: 'settings', tab: params.get('tab') || 'profile' };
  if (path === 'timeline') return { name: 'timeline' };
  if (path === 'fields') return { name: 'fields', layout: params.get('view') || 'grid' };
  if (path === 'graph') return { name: 'graph', gran: params.get('g') || 'task', zoom: params.get('z') || '1' };
  if (path === 'all' || path === '') return { name: 'all', view: params.get('view') || null };
  return { name: 'all', view: null };
}

const backHash = () => (form.ctx.from === 'all' ? '#/all' : `#/field/${form.draft.fieldId}`);

function go(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

function navigate(hash) {
  if (formKey && formIsDirty()) {
    confirmDiscard(() => go(hash));
    return;
  }
  go(hash);
}

window.addEventListener('hashchange', render);

/* ---------- views ---------- */

// A view copies its filter and order, so editing one never writes into the preset.
function applyView(key) {
  const preset = viewByKey(key);
  if (!preset) { clearView(); return; }
  view.savedView = preset.key;
  view.filters = { ...preset.filters, fields: [...preset.filters.fields], scores: {} };
  view.sort = { ...preset.sort };
  saveSort();
  view.query = '';
  view.selected.clear();
}

function clearView() {
  view.savedView = null;
  view.filters = emptyFilters();
  view.sort = { ...DEFAULT_SORT };
  saveSort();
  view.query = '';
  view.selected.clear();
}

/** The address for the list in front of the person, with or without a view. */
function viewHash(key) {
  if (view.kind === 'all') return `#/all${key ? `?view=${key}` : ''}`;
  if (view.kind === 'field' && view.fieldId) return `#/field/${view.fieldId}${key ? `?view=${key}` : ''}`;
  return null;
}

/**
 * A hand-changed filter leaves the view: its name and its cap go, the rows the
 * person just chose stay. Otherwise "Next 3" would keep hiding tasks it no longer
 * stands for.
 */
function dropView() {
  if (!view.savedView) return;
  view.savedView = null;
  const hash = viewHash('');
  if (hash && location.hash.includes('?view=')) history.replaceState(null, '', hash);
}

function writableFields() {
  return store.fields.filter((f) => !f.readOnly);
}

// The field a task form opens in: the task's own field, the requested field,
// the current list field, or the first field this account can edit.
function taskFormField(route) {
  const task = route.name === 'task' ? taskOf(route.id) : null;
  if (task) return task.fieldId;
  if (route.fieldId) return route.fieldId;
  if (lastListRoute.name === 'field' && lastListRoute.id && !fieldOf(lastListRoute.id)?.readOnly) return lastListRoute.id;
  return writableFields()[0]?.id || null;
}

function render() {
  const route = parseRoute();
  if (route.name === 'task' || route.name === 'task-new') {
    // A task in a field shared with this account is read-only: no edit form.
    const fieldId = taskFormField(route);
    if (fieldId && fieldOf(fieldId)?.readOnly) {
      location.hash = `#/field/${fieldId}`;
      return;
    }
    if (route.name === 'task-new' && !fieldId) {
      const shared = store.fields.find((f) => f.readOnly);
      if (shared) {
        location.hash = `#/field/${shared.id}`;
        return;
      }
    }
    renderForm(route);
    return;
  }

  if (formCleanup) { formCleanup(); formCleanup = null; }
  formKey = null;

  const scopeKey = `${route.name}:${route.id || ''}`;
  if (scopeKey !== lastScopeKey) {
    view.selected.clear();
    lastScopeKey = scopeKey;
  }
  lastListRoute = route;

  if (route.name === 'field') {
    view.kind = 'field';
    view.fieldId = route.id;
  } else if (route.name === 'all') {
    view.kind = 'all';
  } else if (route.name === 'timeline') {
    view.kind = 'timeline';
    view.fieldId = null;
    if (!view.timelineScope) view.timelineScope = 'week';
  } else if (route.name === 'graph') {
    view.kind = 'graph';
    view.fieldId = null;
    view.graphGranularity = route.gran || 'task';
    view.graphZoom = parseFloat(route.zoom) || 1;
  } else if (route.name === 'fields') {
    view.kind = 'fields';
    view.fieldId = null;
    view.fieldsLayout = route.layout === 'list' ? 'list' : 'grid';
  } else {
    view.kind = 'none';
  }

  // Each list page brings back the order it was left in.
  if (route.name === 'field' && route.id) adoptSortForScope(route.id);
  else if (route.name === 'all' || route.name === 'timeline') adoptSortForScope(ALL_SCOPE);

  // The address names the view on both list pages, so a reload or a shared link
  // opens the same capped list. Without one, the cap goes and the filters stay.
  if (route.name === 'field' || route.name === 'all') {
    const wanted = route.view && viewByKey(route.view) ? route.view : null;
    if (wanted && view.savedView !== wanted) applyView(wanted);
    else if (!wanted && view.savedView) dropView();
  }

  if (route.name === 'settings') {
    if (auth.signedIn && !account.loaded && !accountLoading && !accountError) {
      accountLoading = true;
      loadAccount()
        .catch((err) => { accountError = err.message; })
        .finally(() => {
          accountLoading = false;
          if (parseRoute().name === 'settings') render();
        });
    }
    // Keys are their own read: they exist in local mode too, with no account.
    if (route.tab === 'keys' && !keys.loaded && !keysLoading && !keysError) {
      keysLoading = true;
      loadKeys()
        .catch((err) => { keysError = err.message; })
        .finally(() => {
          keysLoading = false;
          if (parseRoute().name === 'settings') render();
        });
    }
    // Agent tokens belong to a signed-in account only.
    if (route.tab === 'agents' && auth.signedIn && !agentTokens.loaded && !tokensLoading && !tokensError) {
      tokensLoading = true;
      loadAgentTokens()
        .catch((err) => { tokensError = err.message; })
        .finally(() => {
          tokensLoading = false;
          if (parseRoute().name === 'settings') render();
        });
    }
    // The error log is per account; it reads the same file the reporter writes.
    if (route.tab === 'errors' && !clientErrors.loaded && !errorsLoading && !errorsError) {
      errorsLoading = true;
      loadClientErrors()
        .catch((err) => { errorsError = err.message; })
        .finally(() => {
          errorsLoading = false;
          if (parseRoute().name === 'settings') render();
        });
    }
    app.innerHTML = sidebarHtml({ kind: 'none', fieldId: null }) + settingsHtml(route.tab) + bottomNavHtml();
    document.getElementById('page-title')?.focus({ preventScroll: true });
    return;
  }

  // Keep an expanded list across edits and completions; reset only when the
  // field or the list view itself changes.
  const limitKey = JSON.stringify([
    view.kind, view.fieldId, view.filters, view.query, view.sort,
    view.timelineScope, view.timelineCustomFrom, view.timelineCustomTo,
  ]);
  if (limitKey !== lastLimitKey) {
    view.rowsLimit = ROWS_PAGE;
    view.timelineLimit = TIMELINE_PAGE;
    lastLimitKey = limitKey;
  }
  const rows = computeRows(view);
  Object.assign(view, rows);
  const pageView = { ...view };
  const page = route.name === 'field' ? fieldPageHtml(pageView)
    : route.name === 'timeline' ? timelinePageHtml(pageView)
    : route.name === 'fields' ? fieldsPageHtml(pageView)
    : route.name === 'graph' ? graphPageHtml(pageView)
    : allTasksPageHtml(pageView);

  app.innerHTML = sidebarHtml({ kind: view.kind, fieldId: view.fieldId }) + page + bottomNavHtml();
  document.getElementById('page-title')?.focus({ preventScroll: true });
  if (route.name === 'graph') setTimeout(() => bindGraph({ openTask: (id) => navigate('#/task/' + id) }), 0);
}

function renderForm(route) {
  const key = `${route.name}:${route.id || route.fieldId || 'new'}`;
  if (key !== formKey) {
    if (formCleanup) { formCleanup(); formCleanup = null; }
    startForm({
      taskId: route.name === 'task' ? route.id : null,
      fieldId: taskFormField(route),
      from: lastListRoute.name,
    });
    formKey = key;
  }

  app.innerHTML = sidebarHtml({ kind: 'field', fieldId: form.draft.fieldId }) + taskFormHtml();

  if (formCleanup) formCleanup();
  const root = document.getElementById('form-root');
  formCleanup = bindForm(root, {
    rerender: () => renderForm(parseRoute()),
    nav: {
      openDependencyPicker,
      afterTaskDone: (fieldId) => { markListScope(fieldId); go(`#/field/${fieldId}`); },
    },
  });

  document.getElementById('page-title')?.focus({ preventScroll: true });

  if (pendingFocus) {
    const el = document.getElementById(pendingFocus);
    pendingFocus = null;
    if (el) {
      el.scrollIntoView({ block: 'center' });
      el.querySelector('select, input, textarea, button')?.focus();
    }
  }
}

/* ---------- partial refresh of the list ---------- */

function updateRows() {
  if (view.kind === 'timeline') {
    const holder = document.getElementById('timeline-groups');
    if (!holder) { render(); return; }
    holder.innerHTML = timelineGroupsHtml(view);
    const sortBtn = document.querySelector('[data-action="sort"]');
    if (sortBtn) sortBtn.innerHTML = `${icon('sort', 14)} ${esc(sortLabel(view.sort))}`;
    const toggle = document.querySelector('[data-action="toggle-completed"]');
    if (toggle) toggle.setAttribute('aria-pressed', String(view.filters.status !== 'open'));
    return;
  }
  const holder = document.getElementById('rows');
  if (!holder) { render(); return; }
  Object.assign(view, computeRows(view));
  holder.innerHTML = rowsRegionHtml(view);
  const sortBtn = document.querySelector('[data-action="sort"]');
  if (sortBtn) sortBtn.innerHTML = `${icon('sort', 14)} ${esc(sortLabel(view.sort))}`;
  const toggle = document.querySelector('[data-action="toggle-completed"]');
  if (toggle) toggle.setAttribute('aria-pressed', String(view.filters.status !== 'open'));
}

/* ---------- settings ---------- */

const SETTINGS_TABS = [
  ['profile', 'Profile'],
  ['sync', 'Sync & devices'],
  ['backup', 'Backup'],
  ['scoring', 'Scoring'],
  ['billing', 'Billing'],
  ['license', 'Licence'],
  ['keys', 'AI keys'],
  ['agents', 'Agents'],
  ['errors', 'Error log'],
  ['keyboard', 'Keyboard'],
];

let accountLoading = false;
let accountError = null;
let keysLoading = false;
let keysError = null;
let tokensLoading = false;
let tokensError = null;
let errorsLoading = false;
let errorsError = null;
// The full token, shown once after creation until the person copies it and
// dismisses the box. It is never part of the stored list.
let newToken = null;
let newTokenCopied = false;
// The key whose provider call is running, so its button can show it.
let keyChecking = null;
// Set when the server sent us back from a refused sign-in (seats full).
let seatRefusal = null;

const seatMessage = (seats) => (seats
  ? `Sign-in refused — this account allows ${seats} device${seats === 1 ? '' : 's'} and all of them are in use. Sign out a device below, then sign in again.`
  : 'Sign-in refused — every device seat is in use. Sign out a device below, then sign in again.');

let lastReissueToast = null;

function announceReissue() {
  const at = account.reissueNotice?.at ?? null;
  if (!at || at === lastReissueToast) return;
  lastReissueToast = at;
  toast('Your licence key was replaced. Activate the new key in Settings.', { important: true });
}

const deviceNames = (list) => (list || []).map((d) => d.name || 'Browser').join(', ');
// Said the same way wherever a plan change signs devices out.
const signedOutNote = (list) => (list && list.length
  ? ` — signed out ${list.length} device${list.length === 1 ? '' : 's'}: ${deviceNames(list)}`
  : '');

const shortDate = (iso) => (iso
  ? new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
  : '—');

function initialsOf(name, email) {
  const source = String(name || email || '?').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return source.slice(0, 2).toUpperCase();
}

function card(title, body) {
  return `
      <section class="score-card" style="max-width:660px">
        <div style="padding:14px">
          <h2 style="font-size:13.5px;margin-bottom:10px">${title}</h2>
          ${body}
        </div>
      </section>`;
}

/*
 * The sign-in side's way out of a spent seat: a browser that lost its cookie counts
 * as a new device and is refused while every seat is taken, and a free account has
 * no other device to revoke from. A reset frees every seat; it does not grant entry
 * (the emailed link is still required), so it can sit on the form for anyone.
 */
const resetForm = (what) => `
          <form class="stack" style="gap:8px;margin-top:10px" data-action="reset-devices">
            <span class="small muted">${what}</span>
            <div class="spread" style="gap:8px">
              <input type="email" name="email" required placeholder="you@example.com" aria-label="Email address for the device reset" style="flex:1">
              <button class="btn btn-sm" type="submit">Reset devices</button>
            </div>
          </form>`;

const signInForm = () => `
          <form class="stack" style="gap:8px" data-action="send-link">
            <span class="small muted">No password. We will email you a one-time sign-in link.</span>
            <div class="spread" style="gap:8px">
              <input type="email" name="email" required placeholder="you@example.com" aria-label="Email address" style="flex:1">
              <button class="btn btn-primary btn-sm" type="submit">Email me a link</button>
            </div>
          </form>`;

const signedOutCard = (title, what) => card(title, `${signInForm()}
          <span class="small muted" style="display:block;margin-top:8px">${what}</span>
          ${resetForm('Lost the sign-in cookie on this device, or stuck behind a used seat? A reset signs every device out and frees every seat. It is limited to a few tries an hour, and you still need the emailed link.')}`);

function profilePanel() {
  if (!auth.signedIn) {
    return signedOutCard('Account', 'Until you sign in the app runs in local mode: one owner, no sync, no plan.');
  }
  const p = account.profile || { email: auth.user?.email, displayName: null };
  return card('Account', `
          <div class="account-head">
            <span class="avatar">${esc(initialsOf(p.displayName, p.email))}</span>
            <div>
              <div class="account-name">${esc(p.displayName || p.email || 'Your account')}</div>
              <div class="small muted">${esc(p.email || '')}</div>
            </div>
            <span class="tag">${esc(account.plan?.name || 'Free')}</span>
          </div>
          <form class="stack" style="gap:8px" data-action="save-profile">
            <label class="small" for="display-name">Display name</label>
            <div class="spread" style="gap:8px">
              <input id="display-name" name="displayName" maxlength="60" value="${esc(p.displayName || '')}" placeholder="Add a name" style="flex:1">
              <button class="btn btn-sm btn-primary" type="submit">Save</button>
            </div>
          </form>
          ${account.adoption ? `<div class="small muted" style="margin-top:8px">Imported from local mode on ${esc(shortDate(account.adoption.at))} — ${account.adoption.fields} field${account.adoption.fields === 1 ? '' : 's'} and ${account.adoption.tasks} task${account.adoption.tasks === 1 ? '' : 's'} now belong to this account.</div>` : ''}
          <div class="spread" style="margin-top:10px">
            <span class="small muted">Member since ${esc(shortDate(p.createdAt))} · ${account.usage?.tasks ?? 0} tasks in ${account.usage?.fields ?? 0} fields</span>
            <button class="btn btn-sm" data-action="sign-out">Sign out</button>
          </div>
          <div class="spread" style="margin-top:12px;padding-top:12px;border-top:1px solid var(--border);gap:10px">
            <span class="small muted">Delete your account and its tasks, notes and AI keys. This cannot be undone.</span>
            <button class="btn btn-sm btn-danger" data-action="delete-account">Delete account…</button>
          </div>`);
}

function syncPanel() {
  const waitingCount = sync.queued || sync.waiting.length;
  const waiting = sync.status !== 'syncing' && waitingCount
    ? `<div class="small warn" style="margin-top:8px"><b>${waitingCount} change${waitingCount === 1 ? '' : 's'} waiting to send from this device.</b> ${esc(sync.waiting.length ? sync.waiting.map((w) => w.label).join(', ') : 'These changes stay on this device until sync works.')}</div>`
    : '';
  const rejected = sync.lastRejected.length
    ? `<div class="small warn" style="margin-top:8px"><b>Some changes were not saved.</b> ${esc(sync.lastRejected.map((r) => `${r.label}: ${r.reason}`).join(' · '))}</div>`
    : '';
  const anyReplaced = sync.lastConflicts.some((c) => c.replaced);
  const anyChanged = sync.lastConflicts.some((c) => !c.replaced);
  const conflictLine = (c) => {
    if (c.replaced) return `${c.label}: dropped because your data was replaced on another device`;
    if (c.deleted) return `${c.label}: that item was deleted on another device`;
    return `${c.label}: ${c.winner ? `the version from ${c.winner} won` : 'the newer version on the server won'}`;
  };
  const conflictEnd = anyChanged ? ' The winning version replaced the change from this device.' : ' This device now shows the replaced data.';
  const conflicts = sync.lastConflicts.length
    ? `<div class="small warn" style="margin-top:8px"><b>${anyReplaced ? 'Another device replaced your data.' : 'Another device changed the same item.'}</b> ${esc(sync.lastConflicts.map(conflictLine).join(' · '))}.${conflictEnd} <button class="btn btn-sm" data-action="dismiss-sync-conflicts">Dismiss</button></div>`
    : '';
  const syncCard = card('Sync', `
            <div class="spread" style="gap:10px">
              <span class="small ${sync.status === 'error' ? 'warn' : 'muted'}">${esc(syncSummary())}</span>
              ${auth.signedIn ? '<button class="btn btn-sm" data-action="sync-now">Sync now</button>' : ''}
            </div>${waiting}${rejected}${conflicts}`);
  const notice = seatRefusal === null ? '' : `<div class="small warn" style="margin-bottom:8px">${esc(seatMessage(seatRefusal))}</div>`;
  if (!auth.signedIn) {
    return syncCard + (notice
      ? card('Devices', `${notice}${signInForm()}${resetForm('Resetting signs every device out and frees every seat; request a link above to sign in here.')}`)
      : '');
  }

  const rows = account.loaded
    ? account.devices.map((d) => {
      const mine = d.id === auth.device?.id;
      const revoked = !!d.revokedAt;
      // A revoked row stays in the list so the account can say who went and why.
      const detail = revoked
        ? `${d.revokedReason === 'seat' ? 'Signed out when the licence ended'
          : d.revokedReason === 'stale' ? 'Signed out after 90 days without use'
            : 'Signed out by you'} · ${esc(shortDate(d.revokedAt))}`
        : `Last seen ${esc(shortDate(d.lastSeenAt))} · added ${esc(shortDate(d.createdAt))}`;
      return `
              <div class="device-row">
                <div class="device-main">
                  <div class="small">${esc(d.name || 'Browser')}${mine ? ' <span class="tag">This device</span>' : ''}${revoked ? ' <span class="tag">Signed out</span>' : ''}</div>
                  <div class="small muted">${detail}</div>
                </div>
                ${mine || revoked ? '' : `<button class="btn btn-sm" data-action="revoke-device" data-id="${esc(d.id)}">Revoke</button>`}
              </div>`;
    }).join('')
    : `<span class="small muted">${accountError ? esc(accountError) : 'Loading devices…'}</span>`;

  // Devices that still hold a seat and are not this one: what the bulk action clears.
  const others = account.loaded
    ? account.devices.filter((d) => !d.revokedAt && d.id !== auth.device?.id).length
    : 0;

  // Only the plan change that just happened: the server scopes this to revocations
  // since the current licence was activated, so a re-upgrade stops the warning.
  const seatNotice = account.loaded ? account.seatNotice : null;
  const seats = account.plan?.seats ?? 1;
  const droppedNotice = seatNotice
    ? `<div class="small warn" style="margin-bottom:8px">Signed out ${seatNotice.count} device${seatNotice.count === 1 ? '' : 's'} when the account dropped to ${seats} device seat${seats === 1 ? '' : 's'}: ${esc(deviceNames(seatNotice.devices))}. Each can sign in again once a seat is free.</div>`
    : '';
  const signedOutRows = account.loaded ? account.devices.filter((d) => d.revokedAt).length : 0;
  const planSeats = account.plan?.seats ?? 1;
  const planLine = account.loaded
    ? `<div class="small muted" style="margin:8px 0">Current plan: <b>${esc(account.plan?.name || 'Free')}</b> — ${account.seatsUsed} of ${planSeats} device seat${planSeats === 1 ? '' : 's'} used. When a licence ends, the account returns to Free with 1 device seat and extra devices are signed out. <button class="link-btn" data-action="settings-tab" data-tab="license">Licence and renewal</button></div>`
    : '';

  return syncCard + card('Devices', `
            ${notice}${droppedNotice}${planLine}
            <div class="spread" style="gap:10px">
              <span class="small muted">Revoking a device signs it out and it stops syncing.</span>
              ${others ? `<button class="btn btn-sm" data-action="revoke-other-devices">Sign out ${others} other device${others === 1 ? '' : 's'}</button>` : ''}
              ${signedOutRows ? `<button class="btn btn-sm" data-action="clear-revoked-devices">Clear ${signedOutRows} signed-out device${signedOutRows === 1 ? '' : 's'}</button>` : ''}
            </div>
            ${rows}`);
}

function licenceInfoHtml({ checkout = account.checkoutUrl, renewLink = true } = {}) {
  const plan = account.plan || { id: 'free', name: 'Free', seats: 1 };
  const seats = plan.seats ?? 1;
  const used = account.seatsUsed ?? 0;
  const renewHref = checkout || '/buy';
  return `
          <div class="plan-facts">
            <div>
              <b class="small">Your seats</b>
              <p class="small muted" style="margin:6px 0 0"><b>${esc(plan.name)} plan:</b> ${used} of ${seats} device seat${seats === 1 ? '' : 's'} used.</p>
              <ul class="small muted">
                <li>Free covers 1 device.</li>
                <li>Pro covers the seat count on your key.</li>
                <li>A new device cannot sign in while every seat is used.</li>
              </ul>
            </div>
            <div>
              <b class="small">What a licence unlocks</b>
              <ul class="small muted">
                <li>More device seats. Free covers one device; a Pro key carries its own seat count.</li>
                <li>Sign in and sync on every device those seats cover.</li>
                <li>Your fields, tasks, notes and export stay yours if the licence ends.</li>
              </ul>
            </div>
            <div>
              <b class="small">What stays in Free mode</b>
              <ul class="small muted">
                <li>All your fields, tasks, steps, notes, links and reminders stay.</li>
                <li>Sync works on one device. Export works at any time.</li>
                <li>Free does not limit how many tasks you can add.</li>
              </ul>
            </div>
            <div>
              <b class="small">How to activate your key</b>
              <ol class="small muted">
                <li>Sign in to the account you want to use.</li>
                <li>Open <b>Settings → Licence</b>.</li>
                <li>Paste the key (it starts with <code>FT1.</code>) and click <b>Activate</b>.</li>
              </ol>
              <p class="small muted" style="margin:6px 0 0">The plan changes to Pro at once. One key works on one account at a time.</p>
            </div>
            <div>
              <b class="small">When it expires</b>
              <ul class="small muted">
                <li>The account returns to Free with 1 device seat.</li>
                <li>Extra devices are signed out. One device stays signed in.</li>
                <li>Your fields, tasks and notes stay. Activate a new key to get Pro again.</li>
              </ul>
              <p class="small muted" style="margin:6px 0 0">A key with no expiry date stays active until you deactivate it or the seller revokes it.</p>
            </div>
            <div>
              <b class="small">How to renew</b>
              <ul class="small muted">
                <li>Licences do not renew by themselves.</li>
                <li>Buy a new key from the seller or on the <a href="/buy">Buy page</a>.</li>
                <li>Activate the new key here. It replaces the old key.</li>
              </ul>
              ${renewLink ? `<a class="btn btn-sm btn-primary" href="${esc(renewHref)}" target="_blank" rel="noreferrer">${checkout ? 'Open checkout' : 'Open Buy page'}</a>` : ''}
            </div>
          </div>`;
}

function billingPanel() {
  if (!auth.signedIn) {
    return card('Billing', '<p class="small muted" style="margin:0">Billing belongs to an account. Sign in from the Profile tab to see a plan.</p>');
  }
  const plan = account.plan || { id: 'free', name: 'Free', seats: 1 };
  const licence = account.license;
  const badge = (id) => (plan.id === id ? '<span class="tag">Current</span>' : '');
  const checkout = account.checkoutUrl;
  const licenceLine = licence
    ? (licence.expired
      ? `Expired on ${esc(shortDate(licence.expiresAt))} — your account is on Free.`
      : `${licence.seats} seat${licence.seats === 1 ? '' : 's'} · ${licence.expiresAt ? `active until ${esc(shortDate(licence.expiresAt))}` : 'active with no expiry'}`)
    : account.reissueNotice ? 'Key replaced — activate the new key to keep Pro.' : 'No licence activated — your account is on Free.';
  const nextStep = checkout
    ? 'Checkout shows the price before you pay. After payment, you will get a licence key by email or from the seller. Then open <b>Settings → Licence</b>, paste the key and click <b>Activate</b>.'
    : 'Checkout is not connected in this build. Get a licence key from the seller, then open the <b>Licence</b> tab, paste the key and click <b>Activate</b>.';

  return card('Billing', `
          <span class="small muted">Every plan has a device limit, checked at sign-in: Free covers one device, and a licence covers the seats it carries. A new device cannot sign in while every seat is taken.</span>
          <div class="plan-grid" style="margin-top:10px">
            <div class="plan-card${plan.id === 'free' ? ' current' : ''}">
              <div class="spread"><b>Free</b>${badge('free')}</div>
              <ul class="small muted">
                <li>One account, one device seat</li>
                <li>Sync your work on that device</li>
                <li>Sign in on a second device by signing the first out</li>
              </ul>
            </div>
            <div class="plan-card${plan.id === 'pro' ? ' current' : ''}">
              <div class="spread"><b>Pro</b>${badge('pro')}</div>
              <ul class="small muted">
                <li>${plan.id === 'pro' ? `${plan.seats} device seat${plan.seats === 1 ? '' : 's'}` : 'More device seats, set by the key'}</li>
                <li>Sign in and sync on every device the seats cover</li>
                <li>Renewal is optional — activate a new key when it ends</li>
              </ul>
            </div>
          </div>
          <div class="spread" style="margin-top:12px;gap:10px">
            <span class="small muted">${licenceLine}</span>
            <span class="inline" style="gap:8px;flex-wrap:wrap">
              ${checkout ? `<a class="btn btn-sm btn-primary" href="${esc(checkout)}" target="_blank" rel="noreferrer">Open checkout</a>` : ''}
              <button class="btn btn-sm${checkout ? '' : ' btn-primary'}" data-action="settings-tab" data-tab="license">${checkout ? 'Activate a key' : 'Go to Licence'}</button>
            </span>
          </div>
          <p class="small muted" style="margin:8px 0 0">${nextStep}</p>
          ${licenceInfoHtml({ checkout, renewLink: false })}`);
}

function licensePanel() {
  if (!auth.signedIn) {
    return card('Licence', '<p class="small muted" style="margin:0">A licence binds to an account. Sign in from the Profile tab first.</p>');
  }
  const licence = account.license;
  const status = !licence
    ? (account.reissueNotice
      ? reissueLicenceStatus(account.reissueNotice)
      : '<span class="small muted">No licence on this account — the Free plan covers one device.</span>')
    : `<div class="stack" style="gap:6px">
            <div class="spread"><span class="small">Plan</span><span class="small"><b>${esc(licence.plan === 'pro' ? 'Pro' : licence.plan)}</b></span></div>
            <div class="spread"><span class="small">Seats</span><span class="small">${account.seatsUsed} of ${licence.seats} used</span></div>
            <div class="spread"><span class="small">Expires</span><span class="small">${licence.expiresAt ? esc(shortDate(licence.expiresAt)) : 'Never'}</span></div>
            <div class="spread"><span class="small">Key</span><span class="small muted">…${esc(licence.hint)}</span></div>
          </div>`;
  const expiryNote = licence
    ? (licence.expired
      ? `<span class="small warn">This licence expired on ${esc(shortDate(licence.expiresAt))}. The account is back on Free with 1 device seat. Extra devices were signed out. Your fields, tasks and notes stay. Activate a new key to get Pro again.</span>`
      : `<span class="small muted">${licence.expiresAt
        ? `This licence is active until ${esc(shortDate(licence.expiresAt))}. When it expires, the account returns to Free with 1 device seat. Extra devices are signed out and one device stays signed in. Your work stays. Activate a new key to keep Pro.`
        : 'This key has no expiry date. It stays active until you deactivate it or the seller revokes it.'}</span>`)
    : '';

  const email = account.profile?.email || auth.user?.email || 'your account email';
      return card('Licence', `
          <form class="stack" style="gap:8px" data-action="activate-license">
            <label class="small" for="license-key">Licence key</label>
            <div class="spread" style="gap:8px">
              <input id="license-key" name="key" required autocomplete="off" spellcheck="false" placeholder="FT1.…" style="flex:1">
              <button class="btn btn-sm btn-primary" type="submit">Activate</button>
            </div>
            <span class="small muted">Paste the full key, starting with FT1. The key is checked on the server. One key works on one account at a time, and activating a new key replaces the old one.</span>
          </form>
          <div style="margin-top:8px">${status}</div>
          ${expiryNote ? `<div style="margin-top:8px">${expiryNote}</div>` : ''}
          ${licenceInfoHtml({ checkout: account.checkoutUrl })}
          <div class="spread" style="margin-top:10px"><span class="small muted">Need the key again? Email it to ${esc(email)}.</span><button class="btn btn-sm" data-action="email-license">Send my licence key</button></div>
          ${licence ? '<div class="spread" style="margin-top:10px"><span class="small muted">Deactivating frees the key for another account.</span><button class="btn btn-sm" data-action="deactivate-license">Deactivate</button></div>' : ''}`);
}

const defaultModelOf = (providerId) => keys.providers.find((p) => p.id === providerId)?.defaultModel || '';

// Keeps the inline warning beside the API key box in step with the chosen provider.
function updateKeyProviderWarning(form) {
  if (!form) return;
  const warning = keyProviderWarning(
    form.querySelector('[name="provider"]')?.value,
    form.querySelector('[name="key"]')?.value,
  );
  const el = form.querySelector('#key-provider-warning');
  if (!el) return;
  el.textContent = warning;
  el.hidden = !warning;
}

// A key that looks like another provider's gets a 401, so stop the save and explain.
function keyMatchesProvider(form) {
  const warning = keyProviderWarning(
    form.querySelector('[name="provider"]')?.value,
    form.querySelector('[name="key"]')?.value,
  );
  if (!warning) return true;
  updateKeyProviderWarning(form);
  form.querySelector('[name="provider"]')?.focus();
  toast('Choose the provider that matches this key');
  return false;
}

// Provider for a model form: the add form reads the select; a saved row carries its own.
function modelFormProvider(form) {
  return form?.dataset.action === 'add-key'
    ? form.querySelector('[name="provider"]')?.value
    : form?.dataset.provider;
}

function modelWarningEl(form) {
  return form?.dataset.action === 'add-key'
    ? form.querySelector('#key-model-warning')
    : form?.parentElement?.querySelector('[data-model-warning]');
}

// Keeps the inline warning beside the model box in step with the provider and name.
function updateModelWarning(form) {
  const el = modelWarningEl(form);
  if (!el) return;
  const warning = modelProviderWarning(modelFormProvider(form), form.querySelector('[name="model"]')?.value);
  el.textContent = warning;
  el.hidden = !warning;
}

// A model that looks like another provider's gets a 404, so stop the save and explain.
function modelMatchesProvider(form) {
  const warning = modelProviderWarning(modelFormProvider(form), form.querySelector('[name="model"]')?.value);
  if (!warning) return true;
  updateModelWarning(form);
  form.querySelector('[name="model"]')?.focus();
  toast('Choose a model that matches the provider');
  return false;
}

// A key saved under the wrong provider is flagged in the list, using the safe hint kept by the server.
function keyProviderGuessLine(k) {
  const guessed = k.providerGuess;
  if (!guessed || guessed === k.provider || k.provider === 'custom') return '';
  const right = keys.providers.find((p) => p.id === guessed)?.name || guessed;
  return `<div class="small warn">This key looks like it belongs to ${esc(right)}, but it is saved under ${esc(k.providerName)}. Remove it and add it again under ${esc(right)}, or the provider will refuse the key (401).</div>`;
}

// One line for the last provider check, so the result is in the list itself.
function keyCheckLine(k) {
  if (k.checkStatus === 'ok') return `<div class="small muted">Works — ${esc(k.checkDetail)} · checked ${esc(shortDate(k.checkedAt))}</div>`;
  if (k.checkStatus === 'failed') return `<div class="small warn">Fails — ${esc(k.checkDetail)} · checked ${esc(shortDate(k.checkedAt))}</div>`;
  if (k.checkStatus === 'unsupported') return `<div class="small muted">${esc(k.checkDetail)}</div>`;
  return '<div class="small muted">Not checked yet</div>';
}

function keysPanel() {
  if (!keys.loaded) {
    return card('AI keys', `<span class="small muted">${keysError ? esc(keysError) : 'Loading keys…'}</span>`);
  }

  // The provider list comes from the server with the keys, so it has one definition.
  const options = keys.providers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  const rows = keys.list.length
    ? keys.list.map((k) => `
              <div class="device-row">
                <div class="device-main">
                  <div class="small">${esc(k.providerName)}${k.label ? ` · ${esc(k.label)}` : ''}${k.primary ? ' <span class="tag">Primary</span>' : ''}</div>
                  <div class="small muted">…${esc(k.hint)} · added ${esc(shortDate(k.createdAt))}${k.lastUsedAt ? ` · last used ${esc(shortDate(k.lastUsedAt))}` : ''}</div>
                  ${keyProviderGuessLine(k)}
                  ${keyCheckLine(k)}
                  <form class="spread" style="gap:6px;margin-top:6px" data-action="key-model" data-id="${esc(k.id)}" data-provider="${esc(k.provider)}">
                    <span class="small muted" style="flex:none">Model</span>
                    <input name="model" value="${esc(k.model || '')}" maxlength="80" spellcheck="false" autocomplete="off" aria-label="Model for ${esc(k.providerName)}${k.label ? ` ${esc(k.label)}` : ''}" placeholder="${esc(defaultModelOf(k.provider) || 'The provider default')}" style="flex:1;min-width:0">
                    <button class="btn btn-sm" type="submit">Save</button>
                  </form>
                  <span class="small warn" data-model-warning role="status" hidden></span>
                </div>
                <button class="btn btn-sm" data-action="key-check" data-id="${esc(k.id)}"${keyChecking === k.id ? ' disabled' : ''}>${keyChecking === k.id ? 'Checking…' : 'Check'}</button>
                ${k.primary ? '' : `<button class="btn btn-sm" data-action="key-primary" data-id="${esc(k.id)}">Make primary</button>`}
                <button class="btn btn-sm" data-action="key-remove" data-id="${esc(k.id)}">Remove</button>
              </div>`).join('')
    : '<span class="small muted">No keys yet. The first key you add becomes the primary one.</span>';

  return card('AI keys', `
          <span class="small muted">Bring your own key: the app calls a provider with your key, never a shared one. Save as many keys as you like — one per provider or one per project — and pick which one is used.</span>
          <form class="stack" style="gap:8px;margin-top:10px" data-action="add-key">
            <div class="spread" style="gap:8px">
              <div style="flex:1">
                <label class="small" for="key-provider">Provider</label>
                <select id="key-provider" name="provider" style="width:100%">${options}</select>
              </div>
              <div style="flex:1">
                <label class="small" for="key-label">Label</label>
                <input id="key-label" name="label" maxlength="60" placeholder="Optional, for example Work" style="width:100%">
              </div>
            </div>
            <div>
              <label class="small" for="key-model">Model</label>
              <input id="key-model" name="model" maxlength="80" spellcheck="false" autocomplete="off" value="${esc(defaultModelOf(keys.providers[0]?.id))}" placeholder="The provider default" style="width:100%">
              <span class="small warn" id="key-model-warning" data-model-warning role="status" hidden></span>
            </div>
            <label class="small" for="key-secret">API key</label>
            <div class="spread" style="gap:8px">
              <input id="key-secret" name="key" type="password" required autocomplete="off" spellcheck="false" placeholder="sk-…" style="flex:1">
              <button class="btn btn-sm btn-primary" type="submit">Add key</button>
            </div>
            <span class="small warn" id="key-provider-warning" role="status" hidden></span>
            <span class="small muted">The key is encrypted on the server and is never sent back; only the last four characters are shown.${auth.signedIn ? ' A key belongs to your account and follows it to every device.' : ' In local mode these keys belong to this install.'}</span>
            <span class="small muted">The model starts at the provider's default. Change it if your account cannot use that model; a model name cannot contain spaces.</span>
          </form>
          <div style="margin-top:10px">${rows}</div>`);
}

function agentsPanel() {
  if (!auth.signedIn) {
    return card('Agents', '<p class="small muted" style="margin:0">An agent token belongs to an account. Sign in from the Profile tab first.</p>');
  }
  if (!agentTokens.loaded) {
    return card('Agents', `<span class="small muted">${tokensError ? esc(tokensError) : 'Loading tokens…'}</span>`);
  }

  const reveal = newToken ? `
          <div style="margin-top:10px;padding:10px;border:1px solid var(--border);border-radius:8px">
            <div class="small">Copy this token now. It is shown only once.</div>
            <div class="spread" style="gap:8px;margin-top:6px">
              <code id="new-agent-token" style="flex:1;word-break:break-all">${esc(newToken.token)}</code>
              <button class="btn btn-sm" data-action="copy-token"${newTokenCopied ? ' disabled' : ''}>${newTokenCopied ? 'Copied' : 'Copy'}</button>
              <button class="btn btn-sm" data-action="dismiss-token">Done</button>
            </div>
          </div>` : '';

  const rows = agentTokens.list.length
    ? agentTokens.list.map((t) => {
      const revoked = !!t.revokedAt;
      const detail = revoked
        ? `Revoked ${esc(shortDate(t.revokedAt))}`
        : `Created ${esc(shortDate(t.createdAt))}${t.lastSeenAt ? ` · last used ${esc(shortDate(t.lastSeenAt))}` : ''}`;
      return `
              <div class="device-row">
                <div class="device-main">
                  <div class="small">${esc(t.name || 'Agent')}${revoked ? ' <span class="tag">Revoked</span>' : ''}</div>
                  <div class="small muted"><code>${esc(t.prefix)}…</code> · ${detail}</div>
                </div>
                ${revoked ? '' : `<button class="btn btn-sm" data-action="revoke-token" data-id="${esc(t.id)}">Revoke</button>`}
              </div>`;
    }).join('')
    : '<span class="small muted">No tokens yet.</span>';

  return card('Agents', `
          <span class="small muted">A token lets an outside program read and change your fields and tasks without a browser. Send it as <code>Authorization: Bearer &lt;token&gt;</code>. Treat it like a password: anyone who has it acts as you.</span>
          <form class="stack" style="gap:8px;margin-top:10px" data-action="add-token">
            <label class="small" for="token-name">Name for this token</label>
            <div class="spread" style="gap:8px">
              <input id="token-name" name="name" maxlength="80" placeholder="For example: Home assistant" autocomplete="off" style="flex:1">
              <button class="btn btn-sm btn-primary" type="submit">Create token</button>
            </div>
          </form>
          ${reveal}
          <div style="margin-top:10px">${rows}</div>`);
}

function errorsPanel() {
  if (errorsLoading) return card('Error log', '<p class="small muted">Loading…</p>');
  if (errorsError) {
    return card('Error log', `
      <p class="small muted">${esc(errorsError)}</p>
      <button class="btn btn-sm" data-action="reload-errors">Try again</button>`);
  }
  const items = clientErrors.items;
  const rows = items.length ? items.map((e) => `
        <li style="padding:10px 0;border-bottom:1px solid var(--border)">
          <div class="spread" style="gap:10px;align-items:baseline">
            <strong style="font-size:12.5px;word-break:break-word">${esc(e.message || 'Unknown error')}</strong>
            <span class="small muted" style="white-space:nowrap">${esc(e.at ? new Date(e.at).toLocaleString() : '')}</span>
          </div>
          <div class="small muted" style="margin-top:2px">${e.version ? `Version ${esc(e.version)} · build ${esc(e.build || 'unknown')}` : 'Version not recorded (older entry)'}</div>
          <div class="small muted" style="margin-top:4px;word-break:break-all">${esc(e.url || '')}</div>
          ${e.stack ? `<details style="margin-top:6px"><summary class="small muted">Stack</summary><pre class="small" style="white-space:pre-wrap;word-break:break-word;margin:6px 0 0">${esc(e.stack)}</pre></details>` : ''}
        </li>`).join('')
    : '<p class="small muted">No errors reported by this account. That is good news.</p>';
  return card('Error log', `
          <p class="small muted">The last 50 errors sent to the server by this account. They are also in data/client-errors.log.</p>
          <div class="spread" style="margin:8px 0 4px">
            <span class="small muted">${items.length} shown</span>
            <span class="inline">
              <button class="btn btn-sm" data-action="reload-errors">Refresh</button>
              ${items.length ? '<button class="btn btn-sm" data-action="clear-errors">Clear</button>' : ''}
            </span>
          </div>
          <ul style="list-style:none;margin:0;padding:0">${rows}</ul>`);
}

function keyboardPanel() {
  return card('Keyboard', `
          <div class="stack" style="gap:8px">
            <div class="spread"><span class="small">Quick search tasks and fields</span><span><kbd>⌘</kbd> <kbd>K</kbd></span></div>
            <div class="spread"><span class="small">Previous / next field in sidebar order</span><span><kbd>[</kbd> <kbd>]</kbd></span></div>
            <div class="spread"><span class="small">Focus the search box</span><kbd>/</kbd></div>
            <div class="spread"><span class="small">Close, clear, go back</span><kbd>Esc</kbd></div>
          </div>`);
}

/* The two shares always add to 100, so one slider sets both. */
function priorityExample() {
  const u = priorityWeights.urgency;
  const v = priorityWeights.value;
  const score = Math.round(((8 * u + 5 * v) / 100) * 10) / 10;
  return `Urgency 8 with value 5 gives ${score}.`;
}

// One write per pause in dragging, not one per step of the slider.
let weightsSaveTimer = null;
function saveWeightsToAccount(urgency) {
  if (!auth.signedIn) return;
  clearTimeout(weightsSaveTimer);
  weightsSaveTimer = setTimeout(() => {
    weightsSaveTimer = null;
    prefsApi.savePriority(urgency).catch((err) => {
      toast(`Weights changed on this device only — ${err.message}`);
    });
  }, 400);
}

// A tab left open picks up the account's weights when it is used again. Skipped
// while a save is queued, so it cannot read back the value the slider just left.
async function refreshWeights() {
  if (!auth.signedIn || weightsSaveTimer) return;
  const before = priorityWeights.urgency;
  try {
    await prefsApi.loadPriority();
  } catch { return; }
  if (priorityWeights.urgency !== before) render();
}

function updatePriorityLabels() {
  document.querySelectorAll('[data-priority-share="urgency"]').forEach((el) => {
    el.textContent = `${priorityWeights.urgency}%`;
  });
  document.querySelectorAll('[data-priority-share="value"]').forEach((el) => {
    el.textContent = `${priorityWeights.value}%`;
  });
  document.querySelectorAll('[data-priority-example]').forEach((el) => {
    el.textContent = priorityExample();
  });
}

function scoringPanel() {
  const u = priorityWeights.urgency;
  const v = priorityWeights.value;
  return card('Priority weights', `
          <p class="small muted" style="margin:0 0 10px">Priority mixes urgency and value into one number from 1 to 10. It shows as a bar on task rows and field cards, and it is a sort key. A task with only one of the two set is scored on that one alone.</p>
          <p class="small muted" style="margin:0 0 10px">This is the default for every field. A field can set its own mix in Edit field.</p>
          <div class="spread" style="margin-bottom:6px">
            <span class="small">Urgency <strong data-priority-share="urgency">${u}%</strong></span>
            <span class="small">Value <strong data-priority-share="value">${v}%</strong></span>
          </div>
          <input type="range" min="0" max="100" step="5" value="${u}" data-priority-urgency
                 aria-label="Urgency share of the priority score" style="width:100%">
          <div class="spread" style="margin-top:10px;gap:10px">
            <span class="small muted" data-priority-example>${esc(priorityExample())}</span>
            <button class="btn btn-sm" data-action="reset-priority" ${u === DEFAULT_PRIORITY_WEIGHTS.urgency ? 'disabled' : ''}>Use ${DEFAULT_PRIORITY_WEIGHTS.urgency} / ${DEFAULT_PRIORITY_WEIGHTS.value}</button>
          </div>
          <span class="small muted" style="display:block;margin-top:10px">${auth.signedIn
            ? 'The shares are saved with your account, so every signed-in device scores tasks the same way. This browser keeps a copy for when you are signed out.'
            : 'Signed out, so the shares are kept in this browser only. Sign in to use the same shares on every device.'}</span>
          ${ownMixList()}`);
}

/** The fields that score their own way, so a different number has a reason. */
function ownMixList() {
  const own = store.fields.filter((f) => fieldOwnShare(f) !== null);
  if (!own.length) return '<p class="small muted" style="margin:14px 0 0">No field uses its own mix yet. Every field scores with the shares above.</p>';
  const rows = own.map((f) => {
    const share = fieldOwnShare(f);
    return `<div class="spread" style="gap:10px">
              <a class="small" href="#/field/${esc(f.id)}">${esc(f.name)}</a>
              <span class="small muted">urgency ${share}% \u00b7 value ${100 - share}%</span>
            </div>`;
  }).join('');
  return `<div style="margin-top:14px;border-top:1px solid var(--border);padding-top:10px">
            <span class="small" style="display:block;margin-bottom:6px">${own.length === 1 ? 'This field uses its own mix' : `${own.length} fields use their own mix`}:</span>
            ${rows}
          </div>`;
}

function backupPanel() {
  const file = store.dataFile || 'data/app.db';
  return card('Backup', `
          <p class="small muted" style="margin:0 0 10px">Export writes every field, task, step, note and link to one JSON file. Import adds the rows in that file and keeps what you have now. A row whose id is already here is skipped, so the same file can be imported twice. Replace current data removes what you have now first, so a deleted task or an older version can come back.</p>
          <div class="inline" style="gap:8px;flex-wrap:wrap">
            <button class="btn btn-sm" data-action="export-data">Export to a file</button>
            <button class="btn btn-sm" data-action="import-data">Import from a file</button>
            <button class="btn btn-sm btn-danger" data-action="import-replace-data">Replace current data…</button>
            <input type="file" accept="application/json,.json" data-import-file hidden>
            <input type="file" accept="application/json,.json" data-import-replace-file hidden>
          </div>
          <p class="small muted" style="margin:12px 0 0;overflow-wrap:anywhere">Everything lives in one SQLite file: <code>${esc(file)}</code>. Copying it while the app is stopped is a full backup. Export is the safer way while the app runs.</p>`);
}

/** Reads the picked file, then asks before it writes anything. */
async function startImport(file, { replace = false } = {}) {
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch {
    toast('That file is not JSON');
    return;
  }
  const fields = Array.isArray(data?.fields) ? data.fields.length : 0;
  const tasks = Array.isArray(data?.tasks) ? data.tasks.length : 0;
  if (!fields && !tasks) {
    toast('That file has no fields or tasks');
    return;
  }
  confirmAction({
    title: replace ? 'Replace current data with this backup?' : 'Import this backup?',
    body: replace
      ? `${esc(file.name)} holds ${fields} field${fields === 1 ? '' : 's'} and ${tasks} task${tasks === 1 ? '' : 's'}. <b>This removes every field, task, step, note and link you have now, and puts the backup in their place.</b> Deleted tasks in the backup come back. Edits and newer changes not in the backup go away. Other signed-in devices lose them on their next sync. This cannot be undone, so export a backup of your current data first if you may need it.`
      : `${esc(file.name)} holds ${fields} field${fields === 1 ? '' : 's'} and ${tasks} task${tasks === 1 ? '' : 's'}. They are added to what you have now. A row that is already here is skipped.`,
    confirmLabel: replace ? 'Replace current data' : 'Import',
    danger: replace,
    onConfirm: async () => {
      try {
        const out = await api.importData(data, { replace });
        const got = out.imported || {};
        render();
        toast(replace
          ? `Replaced your data with ${got.fields ?? 0} field${got.fields === 1 ? '' : 's'} and ${got.tasks ?? 0} task${got.tasks === 1 ? '' : 's'}`
          : `Imported ${got.fields ?? 0} field${got.fields === 1 ? '' : 's'} and ${got.tasks ?? 0} task${got.tasks === 1 ? '' : 's'}`);
      } catch (err) {
        toast(err.message);
      }
    },
  });
}

function settingsHtml(tab = 'profile') {
  const panels = {
    profile: profilePanel,
    sync: syncPanel,
    backup: backupPanel,
    scoring: scoringPanel,
    billing: billingPanel,
    license: licensePanel,
    keys: keysPanel,
    agents: agentsPanel,
    errors: errorsPanel,
    keyboard: keyboardPanel,
  };
  const tabs = `<div class="segmented settings-tabs" role="tablist" aria-label="Settings sections">
      ${SETTINGS_TABS.map(([id, label]) => `<button role="tab" data-action="settings-tab" data-tab="${id}" aria-pressed="${tab === id}" aria-selected="${tab === id}">${label}</button>`).join('')}
    </div>`;

  return `
  <main class="main">
    <div class="page">
      <header class="page-head">
        <div>
          <h1 id="page-title" tabindex="-1">Settings</h1>
          <p class="sub">${esc(appVersionLabel())} — local-first. Everything lives in a SQLite file beside the server; signing in gives those rows an owner and this browser a device.</p>
        </div>
      </header>
      ${reissueBannerHtml(account.loaded ? account.reissueNotice : null)}
      ${tabs}
      ${(panels[tab] || panels.profile)()}
      <div class="settings-legal small muted">
        <a href="/privacy">Privacy policy</a>
        <span aria-hidden="true">·</span>
        <a href="/terms">Terms</a>
        <span aria-hidden="true">·</span>
        <a href="/refunds">Refund rule</a>
        <span aria-hidden="true">·</span>
        <a href="/support">Support</a>
      </div>
    </div>
  </main>`;
}

/* ---------- clicks: navigation and page actions ---------- */

document.addEventListener('click', async (ev) => {
  if (ev.target.closest('[data-nav-all-fields]')) { navigate('#/fields'); return; }
  const addTask = ev.target.closest('[data-add-task-field]');
  if (addTask) { navigate(`#/task/new?field=${addTask.dataset.addTaskField}`); return; }
  const navField = ev.target.closest('[data-nav-field]');
  if (navField) { navigate(`#/field/${navField.dataset.navField}`); return; }
  if (ev.target.closest('[data-nav-all]')) { navigate('#/all'); return; }
  if (ev.target.closest('[data-nav-timeline]')) { navigate('#/timeline'); return; }
  if (ev.target.closest('[data-nav-graph]')) { navigate('#/graph'); return; }
  if (ev.target.closest('[data-nav-fields]')) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
  if (ev.target.closest('[data-nav-settings]')) { navigate('#/settings'); return; }
  const bell = ev.target.closest('[data-nav-reminders]');
  if (bell) { openRemindersPanel(bell); return; }

  const chip = ev.target.closest('[data-chip]');
  if (chip) {
    dropView();
    clearChip(view.filters, chip.dataset.chip);
    view.selected.clear();
    updateRows();
    return;
  }

  const actionEl = ev.target.closest('[data-action]');
  if (!actionEl) return;
  const action = actionEl.dataset.action;
  const id = actionEl.dataset.id;

  switch (action) {
    case 'toggle-fields': {
      const panel = document.getElementById('nav-fields');
      if (!panel) break;
      const open = panel.hidden;
      panel.hidden = !open;
      actionEl.setAttribute('aria-expanded', String(open));
      const label = open ? 'Fold the fields' : 'Show the fields';
      actionEl.setAttribute('aria-label', label);
      actionEl.title = label;
      try { localStorage.setItem('fields.navFieldsOpen', open ? 'open' : 'closed'); } catch { /* private mode */ }
      break;
    }
    case 'import-data':
      document.querySelector('[data-import-file]')?.click();
      break;
    case 'import-replace-data':
      document.querySelector('[data-import-replace-file]')?.click();
      break;
    case 'export-data': {
      try {
        const res = await fetch('/api/export');
        if (!res.ok) throw new Error('Could not export the data');
        const url = URL.createObjectURL(await res.blob());
        const link = document.createElement('a');
        link.href = url;
        link.download = `mr-taskfield-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        toast('Backup exported');
      } catch (err) {
        toast(err.message);
      }
      break;
    }
    case 'sync-now': {
      const changed = await syncNow();
      render();
      toast(sync.status === 'error'
        ? (sync.error || 'The server could not finish the sync. Try Sync now.')
        : sync.lastConflicts.length ? (sync.lastConflicts.some((c) => c.replaced) ? 'Synced, but your data was replaced on another device' : 'Synced, but another device won a conflict') : changed ? 'Synced' : 'Already up to date');
      break;
    }
    case 'dismiss-sync-conflicts':
      sync.lastConflicts = [];
      render();
      break;
    case 'settings-tab':
      go(`#/settings?tab=${actionEl.dataset.tab || 'profile'}`);
      break;
    case 'theme':
      applyTheme(actionEl.dataset.themeChoice);
      render();
      break;
    case 'reset-priority':
      savePriorityWeights(DEFAULT_PRIORITY_WEIGHTS.urgency);
      saveWeightsToAccount(DEFAULT_PRIORITY_WEIGHTS.urgency);
      render();
      break;
    case 'revoke-device':
      try {
        await accountApi.revokeDevice(id);
        seatRefusal = null;
        await loadAccount();
        render();
        toast('Device revoked — a seat is free');
      } catch (err) {
        toast(err.message);
      }
      break;
    case 'revoke-other-devices':
      try {
        const { revoked } = await accountApi.revokeOtherDevices();
        seatRefusal = null;
        await loadAccount();
        render();
        toast(revoked
          ? `Signed out ${revoked} other device${revoked === 1 ? '' : 's'}`
          : 'No other devices were signed in');
      } catch (err) {
        toast(err.message);
      }
      break;
    case 'clear-revoked-devices':
      try {
        const { removed } = await accountApi.clearRevokedDevices();
        await loadAccount();
        render();
        toast(removed
          ? `Removed ${removed} signed-out device${removed === 1 ? '' : 's'}`
          : 'No signed-out devices to remove');
      } catch (err) {
        toast(err.message);
      }
      break;
    case 'key-check': {
      keyChecking = id;
      render();
      try {
        await keysApi.check(id);
        const key = keys.list.find((k) => k.id === id);
        toast(key?.checkStatus === 'ok' ? 'Key works' : key?.checkDetail || 'The check did not pass');
      } catch (err) {
        toast(err.message);
      } finally {
        keyChecking = null;
        if (parseRoute().name === 'settings') render();
      }
      break;
    }
    case 'copy-token': {
      const tok = document.getElementById('new-agent-token')?.textContent || '';
      try {
        await navigator.clipboard.writeText(tok);
        newTokenCopied = true;
        render();
        toast('Token copied');
      } catch {
        toast('Copy failed — select the token and copy it by hand');
      }
      break;
    }
    case 'dismiss-token':
      newToken = null;
      newTokenCopied = false;
      render();
      break;
    case 'revoke-token': {
      const tok = agentTokens.list.find((t) => t.id === id);
      confirmAction({
        title: 'Revoke this token?',
        body: `“${esc(tok?.name || 'Agent')}” will stop working at once. This cannot be undone.`,
        confirmLabel: 'Revoke token',
        onConfirm: async () => {
          try {
            await agentTokensApi.revoke(id);
            tokensError = null;
            if (newToken?.id === id) { newToken = null; newTokenCopied = false; }
            render();
            toast('Token revoked');
          } catch (err) {
            toast(err.message);
          }
        },
      });
      break;
    }
    case 'key-primary':
      try {
        await keysApi.setPrimary(id);
        keysError = null;
        render();
        toast('Primary key changed');
      } catch (err) {
        toast(err.message);
      }
      break;
    case 'key-remove': {
      const key = keys.list.find((k) => k.id === id);
      confirmAction({
        title: 'Remove this key?',
        body: `The key ending …${esc(key?.hint || '')} is deleted from the server. ${key?.primary ? 'Another saved key becomes the primary one.' : 'This cannot be undone.'}`,
        confirmLabel: 'Remove key',
        onConfirm: async () => {
          try {
            await keysApi.remove(id);
            keysError = null;
            render();
            toast('Key removed');
          } catch (err) {
            toast(err.message);
          }
        },
      });
      break;
    }
    case 'deactivate-license':
      try {
        const out = await accountApi.deactivateLicense();
        render();
        toast(`Licence deactivated${signedOutNote(out?.revokedDevices)}`);
      } catch (err) {
        toast(err.message);
      }
      break;
    case 'email-license':
      try {
        const out = await accountApi.emailLicense();
        toast(`Licence key sent to ${out.email || account.profile?.email || 'your account email'}`);
      } catch (err) {
        toast(err.message, { important: true });
      }
      break;
    case 'delete-account': {
      const email = account.profile?.email || auth.user?.email || '';
      if (!email) break;
      openDialog({
        title: 'Delete your account?',
        body: `
          <p class="small" style="margin:0">This permanently deletes your account and its fields, tasks, steps, notes, links, saved AI keys, agent tokens and devices. Every device is signed out. This cannot be undone.</p>
          <p class="small muted" style="margin:0">Orders and payment records are kept for tax and accounting. <a href="/privacy">Privacy policy</a></p>
          <label class="small" for="delete-account-email">Type <b>${esc(email)}</b> to confirm</label>
          <input id="delete-account-email" type="email" autocomplete="off" autocapitalize="off" spellcheck="false" autofocus placeholder="${esc(email)}">
          <p class="small warn" data-delete-error hidden></p>`,
        footer: `<span class="grow"></span>
          <button class="btn" data-dialog-close>Cancel</button>
          <button class="btn btn-danger" data-delete-confirm disabled>Delete my account</button>`,
        onMount(el, close) {
          const input = el.querySelector('#delete-account-email');
          const button = el.querySelector('[data-delete-confirm]');
          const error = el.querySelector('[data-delete-error]');
          const matches = () => input.value.trim().toLowerCase() === email.trim().toLowerCase();
          input.addEventListener('input', () => { button.disabled = !matches(); });
          button.addEventListener('click', async () => {
            if (!matches()) return;
            button.disabled = true;
            error.hidden = true;
            try {
              await accountApi.deleteAccount(input.value.trim());
              close('confirm');
              await loadAuth();
              clearSyncNotices();
              accountApi.reset();
              keysApi.reset();
              agentTokensApi.reset();
              clientErrors.items = [];
              clientErrors.loaded = false;
              tokensError = null;
              newToken = null;
              newTokenCopied = false;
              accountError = null;
              keysError = null;
              errorsError = null;
              await load();
              view.selected.clear();
              render();
              toast('Account deleted. You are now in local mode.');
            } catch (err) {
              button.disabled = false;
              error.hidden = false;
              error.textContent = err.message;
            }
          });
        },
      });
      break;
    }
    case 'sign-out':
      try {
        await authApi.signOut();
        await loadAuth();
        clearSyncNotices();
        accountApi.reset();
        keysApi.reset();
        agentTokensApi.reset();
        tokensError = null;
        newToken = null;
        newTokenCopied = false;
        accountError = null;
        keysError = null;
        await load();
        view.selected.clear();
        render();
        toast('Signed out');
      } catch (err) {
        toast(err.message);
      }
      break;
    case 'new-field':
      openFieldEditor({
        onDone: (created) => { if (created) go(`#/field/${created.id}`); },
      });
      break;
    case 'first-run-start':
      if (store.fields.length) {
        go(`#/task/new?field=${store.fields[0].id}`);
      } else {
        openFieldEditor({
          onDone: (created) => { if (created) go(`#/task/new?field=${created.id}`); },
        });
      }
      break;
    case 'dismiss-first-run':
      markFirstRunDone();
      render();
      break;
    case 'edit-field':
      if (fieldOf(id)?.readOnly) {
        toast('This field is view only');
        break;
      }
      openFieldEditor({
        fieldId: id,
        onDone: (f) => {
          if (f) { render(); }
          else { forgetSort(id); go('#/all'); }
        },
      });
      break;
    case 'delete-field': {
      const field = store.fields.find((f) => f.id === id);
      if (!field) break;
      const inside = store.tasks.filter((t) => t.fieldId === id).length;
      confirmAction({
        title: 'Delete this field?',
        body: `“${esc(field.name)}” and its ${inside} task${inside === 1 ? '' : 's'}, with their steps, notes and dependency links, go with it. You can undo this right after deleting.`,
        confirmLabel: 'Delete field',
        onConfirm: async () => {
          const depsByTask = store.tasks
            .filter((t) => t.fieldId === id)
            .map((t) => ({ id: t.id, deps: dependsOnOf(t.id) }));
          await api.deleteField(id);
          forgetSort(id);
          render();
          offerFieldUndo(id, depsByTask, () => render());
        },
      });
      break;
    }
    case 'new-task':
      go(`#/task/new?field=${view.fieldId || writableFields()[0]?.id || ''}`);
      break;
    case 'open-task':
      navigate(`#/task/${id}`);
      break;
    case 'add-detail':
      pendingFocus = 'form-scores';
      navigate(`#/task/${id}`);
      break;
    case 'toggle-complete': {
      const t = taskOf(id);
      if (!t) return;
      const snap = captureTasks([id]);
      if (t.completedAt) {
        await api.reopenTask(id);
        render();
        offerStateUndo('Task reopened', snap, [], () => render());
        break;
      }
      const out = await completeOrWarn(t);
      if (!out) break;
      render();
      offerStateUndo('Task completed', snap, out.created || [], () => render());
      break;
    }
    case 'row-menu':
      openRowMenu(actionEl, taskOf(id));
      break;
    case 'filters':
      openFilters(actionEl);
      break;
    case 'sort':
      openSort(actionEl);
      break;
    case 'toggle-completed':
      view.filters.status = view.filters.status === 'open' ? 'all' : 'open';
      view.selected.clear();
      render();
      break;
    case 'timeline-scope': {
      view.timelineScope = actionEl.dataset.scope || 'week';
      render();
      break;
    }
    case 'timeline-apply': {
      const fromInput = document.querySelector('[data-timeline-from]');
      const toInput = document.querySelector('[data-timeline-to]');
      const fromValue = fromInput?.value || '';
      const toValue = toInput?.value || '';
      if (fromValue && toValue && fromValue > toValue) {
        toast('From is after To — swap the dates or pick a new range.');
      }
      if (fromInput) view.timelineCustomFrom = fromValue;
      if (toInput) view.timelineCustomTo = toValue;
      view.timelineScope = 'custom';
      render();
      break;
    }
    case 'clear-errors': {
      const count = clientErrors.items.length;
      confirmAction({
        title: 'Clear your error log?',
        body: `This removes ${count} error${count === 1 ? '' : 's'} from your account. Other accounts keep their entries.`,
        confirmLabel: 'Clear log',
        onConfirm: async () => {
          try {
            await clearClientErrors();
            errorsError = null;
            render();
            toast('Error log cleared');
          } catch (err) { toast(err.message); }
        },
      });
      break;
    }
    case 'reload-errors':
      clientErrors.loaded = false;
      errorsError = null;
      render();
      break;
    case 'show-more-timeline':
      view.timelineLimit = (view.timelineLimit || TIMELINE_PAGE) + TIMELINE_PAGE;
      updateRows();
      break;
    case 'show-more-rows':
      view.rowsLimit = (view.rowsLimit || ROWS_PAGE) + ROWS_PAGE;
      updateRows();
      break;
    case 'clear-filters':
      dropView();
      view.filters = emptyFilters();
      view.query = '';
      render();
      break;
    case 'view': {
      const key = actionEl.dataset.view || '';
      if (key) applyView(key); else clearView();
      // Keep the address in step, so a reload and a shared link agree.
      const hash = viewHash(key);
      if (hash && location.hash !== hash) history.replaceState(null, '', hash);
      render();
      break;
    }
    case 'show-all-rows':
      // The filter and order stay; only the cap comes off.
      view.savedView = null;
      if (location.hash.includes('?view=')) {
        const hash = viewHash('');
        if (hash) history.replaceState(null, '', hash);
      }
      render();
      break;
    case 'bulk-move':
      openMoveCopy({ taskIds: [...view.selected], onDone: () => { view.selected.clear(); render(); } });
      break;
    case 'bulk-complete': {
      const chosen = [...view.selected].filter((tid) => !taskOf(tid)?.completedAt);
      const ids = chosen.filter((tid) => {
        const p = stepProgress(tid);
        return !p || p.done === p.total;
      });
      if (!ids.length) {
        toast('Finish all steps before you complete a task.');
        break;
      }
      const snap = captureTasks(ids);
      const waiting = ids.flatMap((tid) => dependentsOf(tid).filter((d) => !taskOf(d)?.completedAt));
      if (waiting.length) {
        const ok = await confirmAsync({
          title: `Complete ${ids.length} task${ids.length === 1 ? '' : 's'}?`,
          body: `${new Set(waiting).size} open task${new Set(waiting).size === 1 ? '' : 's'} will still be waiting on ${ids.length === 1 ? 'this one' : 'these'}. They stay blocked until each is done.`,
          confirmLabel: `Complete ${ids.length}`,
        });
        if (!ok) return;
      }
      try {
        const state = await api.bulkTask({ action: 'complete', ids });
        const n = state.bulk?.affected ?? ids.length;
        view.selected.clear();
        render();
        if (n) offerStateUndo(`${n} task${n === 1 ? '' : 's'} completed`, snap, state.bulk?.created || [], () => render());
      } catch (err) {
        toast(err.message);
        await load();
        view.selected.clear();
        render();
      }
      break;
    }
    case 'bulk-delete':
      confirmAction({
        title: `Delete ${view.selected.size} task${view.selected.size === 1 ? '' : 's'}?`,
        body: 'Their steps, notes and dependency links go with them. You can undo this right after deleting.',
        confirmLabel: `Delete ${view.selected.size}`,
        onConfirm: async () => {
          const snap = [...view.selected].map((tid) => ({ id: tid, deps: dependsOnOf(tid) }));
          try {
            const state = await api.bulkTask({ action: 'delete', ids: [...view.selected] });
            const n = state.bulk?.affected ?? view.selected.size;
            view.selected.clear();
            render();
            if (n) offerBulkDeleteUndo(snap, () => render());
          } catch (err) {
            toast(err.message);
            await load();
            view.selected.clear();
            render();
          }
        },
      });
      break;
    case 'clear-selection':
      view.selected.clear();
      updateRows();
      break;
    case 'cancel-form':
      confirmDiscard(() => go(backHash()));
      break;
    case 'ai-draft': {
      const providerName = await primaryProviderName();
      if (!providerName) break;
      openAiDraft({ providerName, savedTask: !!form.draft?.id });
      break;
    }
    case 'ai-ask-task': {
      const providerName = await primaryProviderName();
      if (!providerName) break;
      const t = form.draft;
      const taskId = t?.id;
      const scope = taskId ? { kind: 'task', taskId } : { kind: 'field', fieldId: t?.fieldId };
      openAiAdvice({
        scope,
        providerName,
        openTask: (id) => navigate(`#/task/${id}`),
        onApplied: () => render(),
        focus: t?.title || 'This task',
      });
      break;
    }
    case 'ai-ask-note': {
      const providerName = await primaryProviderName();
      if (!providerName) break;
      const t = form.draft;
      const noteText = document.getElementById('note-input')?.value?.trim() || '';
      const taskId = t?.id;
      const scope = taskId ? { kind: 'task', taskId } : { kind: 'field', fieldId: t?.fieldId };
      openAiAdvice({
        scope,
        providerName,
        openTask: (id) => navigate(`#/task/${id}`),
        onApplied: () => render(),
        focus: noteText ? `Note: ${noteText}` : 'This note',
      });
      break;
    }
    case 'ai-next':
    case 'ai-ask': {
      const providerName = await primaryProviderName();
      if (!providerName) break;
      openAiAdvice({
        scope: action === 'ai-next' ? { kind: 'field', fieldId: id } : { kind: 'all' },
        providerName,
        openTask: (taskId) => navigate(`#/task/${taskId}`),
        onApplied: () => render(),
      });
      break;
    }
    case 'ai-ask-metric': {
      const providerName = await primaryProviderName();
      if (!providerName) break;
      const metric = actionEl.dataset.metric || 'urgency';
      const label = metric.charAt(0).toUpperCase() + metric.slice(1);
      openAiAdvice({
        scope: view.kind === 'field' ? { kind: 'field', fieldId: view.fieldId } : { kind: 'all' },
        providerName,
        openTask: (taskId) => navigate(`#/task/${taskId}`),
        onApplied: () => render(),
        focus: `Prioritize ${label}`,
      });
      break;
    }
    case 'save-task':
      await saveForm({
        afterSave: (taskId, fieldId) => {
          if (!taskId) markFirstRunDone();
          markListScope(fieldId);
          go(`#/field/${fieldId}`);
        },
      });
      break;
    case 'crumb-back':
      ev.preventDefault();
      confirmDiscard(() => go(backHash()));
      break;
    default:
      break;
  }
}, true);

/** The name of the primary key's provider, or null after saying what is missing. */
async function primaryProviderName() {
  if (!keys.loaded) {
    try { await loadKeys(); } catch (err) { toast(err.message); return null; }
  }
  const primary = keys.list.find((k) => k.primary);
  if (!primary) {
    toast('Add a provider key in Settings → AI keys first');
    return null;
  }
  return primary.providerName;
}

function markListScope(fieldId) {
  lastListRoute = { name: 'field', id: fieldId };
}

/** Completing is allowed even with open dependents, but the UI names them first (§7). */
async function completeOrWarn(task) {
  const p = stepProgress(task.id);
  if (p && p.done < p.total) {
    toast(`Finish all steps first: ${p.done} of ${p.total} done.`);
    return false;
  }
  const waiting = dependentsOf(task.id).map(taskOf).filter((t) => t && !t.completedAt);
  if (waiting.length) {
    const ok = await confirmAsync({
      title: 'Complete this task?',
      body: `${waiting.length} open task${waiting.length === 1 ? '' : 's'} still wait${waiting.length === 1 ? 's' : ''} on it: ${esc(waiting.map((t) => t.title).join(', '))}. They stay blocked until each is done; completing this one is still allowed.`,
      confirmLabel: 'Complete anyway',
    });
    if (!ok) return false;
  }
  // The answer carries the rows the completion added; Undo removes them again.
  return api.completeTask(task.id);
}

/* ---------- selection ---------- */

let lastTicked = null;

document.addEventListener('change', (ev) => {
  // The priority slider saves on every move; this redraws once it is released.
  if (ev.target.closest('[data-priority-urgency]')) { render(); return; }
  const importFile = ev.target.closest('[data-import-file], [data-import-replace-file]');
  if (importFile) {
    const file = importFile.files?.[0];
    const replace = importFile.hasAttribute('data-import-replace-file');
    importFile.value = ''; // the same file can be picked again
    startImport(file, { replace });
    return;
  }
  // Picking a provider in the add form fills the model box with that provider's default.
  const providerSelect = ev.target.closest('[data-action="add-key"] [name="provider"]');
  if (providerSelect) {
    const box = providerSelect.form?.querySelector('[name="model"]');
    if (box) box.value = defaultModelOf(providerSelect.value);
    updateKeyProviderWarning(providerSelect.form);
    updateModelWarning(providerSelect.form);
  }
  if (ev.target.closest('[data-select-all]')) {
    if (ev.target.checked) visibleRows(view).forEach((t) => view.selected.add(t.id));
    else view.selected.clear();
    updateRows();
    return;
  }

  const box = ev.target.closest('[data-select]');
  if (!box) return;
  const id = box.dataset.select;
  if (ev.shiftKey && lastTicked && lastTicked !== id) {
    const ids = visibleRows(view).map((t) => t.id);
    const a = ids.indexOf(lastTicked);
    const b = ids.indexOf(id);
    if (a >= 0 && b >= 0) {
      const [from, to] = a < b ? [a, b] : [b, a];
      for (let i = from; i <= to; i += 1) view.selected.add(ids[i]);
    }
  } else if (box.checked) {
    view.selected.add(id);
  } else {
    view.selected.delete(id);
  }
  lastTicked = id;
  updateRows();
});

/* ---------- search ---------- */

document.addEventListener('input', (ev) => {
  const range = ev.target.closest('[data-priority-urgency]');
  if (range) {
    savePriorityWeights(range.value);
    saveWeightsToAccount(Number(range.value));
    updatePriorityLabels();
    return;
  }
  const keyInput = ev.target.closest('[data-action="add-key"] [name="key"]');
  if (keyInput) { updateKeyProviderWarning(keyInput.form); return; }
  const modelInput = ev.target.closest('[data-action="add-key"] [name="model"], [data-action="key-model"] [name="model"]');
  if (modelInput) { updateModelWarning(modelInput.form); return; }
  const input = ev.target.closest('[data-input="search"]');
  if (!input) return;
  clearTimeout(searchTimer);
  const value = input.value;
  searchTimer = setTimeout(() => {
    // A typed search is a filter too, so it ends the view and its cap.
    view.query = value;
    dropView();
    view.selected.clear();
    updateRows();
  }, 160);
});

/* ---------- capture bar ---------- */

document.addEventListener('submit', async (ev) => {
  const profileForm = ev.target.closest('[data-action="save-profile"]');
  if (profileForm) {
    ev.preventDefault();
    const value = profileForm.querySelector('input[name="displayName"]')?.value.trim() ?? '';
    try {
      await accountApi.updateProfile(value);
      render();
      toast('Profile saved');
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  // A saved key keeps the model it drafts with; an empty box restores the default.
  const modelForm = ev.target.closest('[data-action="key-model"]');
  if (modelForm) {
    ev.preventDefault();
    if (!modelMatchesProvider(modelForm)) return;
    try {
      await keysApi.setModel(modelForm.dataset.id, modelForm.querySelector('[name="model"]')?.value.trim() || null);
      keysError = null;
      render();
      toast('Model saved');
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  const tokenForm = ev.target.closest('[data-action="add-token"]');
  if (tokenForm) {
    ev.preventDefault();
    try {
      const out = await agentTokensApi.create(tokenForm.querySelector('[name="name"]')?.value.trim() || null);
      newToken = out.token || null;
      newTokenCopied = false;
      tokensError = null;
      tokenForm.reset();
      render();
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  const keyForm = ev.target.closest('[data-action="add-key"]');
  if (keyForm) {
    ev.preventDefault();
    const secret = keyForm.querySelector('[name="key"]')?.value.trim();
    if (!secret) return;
    if (!keyMatchesProvider(keyForm)) return;
    if (!modelMatchesProvider(keyForm)) return;
    try {
      await keysApi.add({
        provider: keyForm.querySelector('[name="provider"]')?.value,
        label: keyForm.querySelector('[name="label"]')?.value.trim() || null,
        model: keyForm.querySelector('[name="model"]')?.value.trim() || null,
        key: secret,
      });
      keyForm.reset();
      keysError = null;
      render();
      toast('Key saved');
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  const licenseForm = ev.target.closest('[data-action="activate-license"]');
  if (licenseForm) {
    ev.preventDefault();
    const key = licenseForm.querySelector('input[name="key"]')?.value.trim();
    if (!key) return;
    try {
      const out = await accountApi.activateLicense(key);
      licenseForm.reset();
      render();
      toast(`Licence activated — ${out.plan?.name || 'Pro'}, ${out.license?.seats ?? 1} device seat(s)${signedOutNote(out?.revokedDevices)}`);
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  const linkForm = ev.target.closest('[data-action="send-link"]');
  if (linkForm) {
    ev.preventDefault();
    const email = linkForm.querySelector('input[name="email"]')?.value.trim();
    if (!email) return;
    try {
      const out = await authApi.requestLink(email);
      toast(out.devLink ? 'Sign-in link written to data/outbox.log' : 'Check your inbox for the sign-in link');
      linkForm.reset();
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  const resetRequest = ev.target.closest('[data-action="reset-devices"]');
  if (resetRequest) {
    ev.preventDefault();
    const email = resetRequest.querySelector('input[name="email"]')?.value.trim();
    if (!email) return;
    try {
      await authApi.resetDevices(email);
      resetRequest.reset();
      // The seat notice no longer applies: every seat is free until someone signs in.
      seatRefusal = null;
      go('#/settings?tab=profile');
      toast('Every device was signed out — email yourself a link to sign in here');
    } catch (err) {
      toast(err.message);
    }
    return;
  }

  const capture = ev.target.closest('[data-action="capture"]');
  if (!capture) return;
  ev.preventDefault();
  const input = capture.querySelector('input[name="title"]');
  const title = input.value.trim();
  if (!title || !view.fieldId) return;
  try {
    await api.createTask({ fieldId: view.fieldId, title });
    markFirstRunDone();
    input.value = '';
    render();
  } catch (err) {
    toast(err.message);
  }
});

/* ---------- row menu ---------- */

function openRowMenu(anchor, task) {
  if (!task) return;
  const done = !!task.completedAt;
  const reminder = reminderInfo(task);
  openPopover(anchor, `
    <div class="menu" role="menu">
      <button data-menu="open">${icon('external', 14)} Open task</button>
      <button data-menu="ask">${icon('sparkle', 14)} Ask AI about this task</button>
      <button data-menu="move">${icon('copy', 14)} Move / copy to field…</button>
      <button data-menu="dep">${icon('lock', 14)} Add dependency…</button>
      <button data-menu="reminder">${icon('bell', 14)} Add reminder…</button>
      ${reminder && reminder.fired && !done ? `<button data-menu="snooze">${icon('clock', 14)} Snooze reminder · 10 min</button>` : ''}
      <div class="sep"></div>
      <button data-menu="complete">${icon(done ? 'refresh' : 'check', 14)} ${done ? 'Reopen task' : 'Complete task'}</button>
      ${task.repeatFrequency !== 'none' && !done
    ? `<button data-menu="skip">${icon('calendar', 14)} Skip this occurrence</button>`
    : ''}
      ${done && task.resumeDueAt
    ? `<button data-menu="resume">${icon('refresh', 14)} Resume series</button>`
    : ''}
      <button data-menu="delete" class="danger">${icon('trash', 14)} Delete task</button>
    </div>`, {
    align: 'right',
    onMount(el, close) {
      el.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('[data-menu]');
        if (!btn) return;
        const which = btn.dataset.menu;
        close();
        if (which === 'open') { navigate(`#/task/${task.id}`); return; }
        if (which === 'ask') {
          const providerName = await primaryProviderName();
          if (!providerName) return;
          openAiAdvice({
            scope: { kind: 'task', taskId: task.id },
            providerName,
            openTask: (taskId) => navigate(`#/task/${taskId}`),
            onApplied: () => render(),
            focus: task.title,
          });
          return;
        }
        if (which === 'move') {
          openMoveCopy({ taskIds: [task.id], onDone: () => render() });
          return;
        }
        if (which === 'dep') {
          openDependencyPicker(task.id, dependsOnOf(task.id), async (ids) => {
            try {
              await api.updateTask(task.id, { dependsOn: ids });
              render();
            } catch (err) { toast(err.message); }
          });
          return;
        }
        if (which === 'reminder') {
          pendingFocus = 'form-reminder';
          navigate(`#/task/${task.id}`);
          return;
        }
        if (which === 'snooze') {
          await api.snooze(task.id);
          toast('Reminder pushed back 10 minutes');
          render();
          return;
        }
        if (which === 'complete') {
          const snap = captureTasks([task.id]);
          if (done) {
            await api.reopenTask(task.id);
            render();
            offerStateUndo('Task reopened', snap, [], () => render());
            return;
          }
          const out = await completeOrWarn(task);
          if (!out) return;
          render();
          offerStateUndo('Task completed', snap, out.created || [], () => render());
          return;
        }
        if (which === 'skip') {
          const snap = captureTasks([task.id]);
          const out = await api.completeTask(task.id, { skip: true });
          render();
          offerStateUndo('Occurrence skipped', snap, out.created || [], () => render());
          return;
        }
        if (which === 'resume') {
          const snap = captureTasks([task.id]);
          try {
            const out = await api.resumeSeries(task.id);
            render();
            offerStateUndo('Next occurrence created', snap, out.created || [], () => render());
          } catch (err) { toast(err.message); }
          render();
          return;
        }
        if (which === 'delete') {
          confirmAction({
            title: 'Delete this task?',
            body: `“${esc(task.title)}” and its steps, notes and dependency links go with it. You can undo this right after deleting.`,
            confirmLabel: 'Delete task',
            onConfirm: async () => {
              const deps = dependsOnOf(task.id);
              await api.deleteTask(task.id);
              render();
              offerTaskUndo(task.id, deps, () => render());
            },
          });
        }
      });
    },
  });
}

/* ---------- filters ---------- */

function openFilters(anchor) {
  const f = view.filters;
  const scoreRow = (attr) => {
    const range = f.scores[attr.key] || { min: 1, max: 10 };
    return `
    <div class="field">
      <label>${icon(attr.icon, 11)} ${esc(attr.label)}</label>
      <div class="range-row">
        <input type="number" min="1" max="10" value="${range.min}" data-score-min="${attr.key}" aria-label="${esc(attr.label)} minimum">
        <input type="number" min="1" max="10" value="${range.max}" data-score-max="${attr.key}" aria-label="${esc(attr.label)} maximum">
      </div>
    </div>`;
  };

  openPopover(anchor, `
    <h4>Filters</h4>
    ${view.kind === 'all' && store.fields.length > 1 ? `
      <div class="field">
        <label>Field</label>
        ${store.fields.map((fd) => `<label class="check-line"><input type="checkbox" data-filter-field="${fd.id}" ${f.fields.includes(fd.id) ? 'checked' : ''}> ${esc(fd.name)}</label>`).join('')}
      </div>` : ''}
    <div class="field">
      <label>Goal horizon</label>
      <select data-filter="horizon">
        <option value="any" ${f.horizon === 'any' ? 'selected' : ''}>Any</option>
        ${HORIZONS.map((h) => `<option value="${h.key}" ${f.horizon === h.key ? 'selected' : ''}>${h.label}</option>`).join('')}
      </select>
    </div>
    ${ATTRS.map(scoreRow).join('')}
    <div class="field">
      <label>Duration (minutes)</label>
      <div class="range-row">
        <input type="number" min="0" step="15" value="${f.durationMin || ''}" placeholder="min" data-duration-min aria-label="Duration minimum">
        <input type="number" min="0" step="15" value="${f.durationMax ?? ''}" placeholder="max" data-duration-max aria-label="Duration maximum">
      </div>
    </div>
    <div class="field">
      <label>Dependencies</label>
      <select data-filter="deps">
        ${[['any', 'Any'], ['blocked', 'Blocked'], ['unblocked', 'Unblocked'], ['has', 'Has dependencies'], ['none', 'No dependencies']]
    .map(([v, l]) => `<option value="${v}" ${f.deps === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <div class="field">
      <label>Steps</label>
      <select data-filter="steps">
        ${[['any', 'Any'], ['has', 'Has steps'], ['none', 'No steps']]
    .map(([v, l]) => `<option value="${v}" ${f.steps === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <div class="field">
      <label>Recurrence</label>
      <select data-filter="recurrence">
        ${[['any', 'Any'], ['recurring', 'Recurring'], ['oneoff', 'One-off']]
    .map(([v, l]) => `<option value="${v}" ${f.recurrence === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <div class="field">
      <label>Status</label>
      <select data-filter="status">
        ${[['open', 'Open'], ['completed', 'Completed'], ['all', 'Open and completed']]
    .map(([v, l]) => `<option value="${v}" ${f.status === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <div class="spread" style="margin-top:6px">
      <button class="chip-clear" data-filter-clear>Clear all</button>
      <span class="small muted">Live — no Apply step</span>
    </div>`, {
    align: 'left',
    onMount(el) {
      const sync = () => { dropView(); view.selected.clear(); updateRows(); };

      el.addEventListener('change', (ev) => {
        const fieldBox = ev.target.closest('[data-filter-field]');
        if (fieldBox) {
          const fid = fieldBox.dataset.filterField;
          view.filters.fields = fieldBox.checked
            ? [...view.filters.fields, fid]
            : view.filters.fields.filter((x) => x !== fid);
          sync();
          return;
        }
        const key = ev.target.dataset.filter;
        if (key) { view.filters[key] = ev.target.value; sync(); return; }

        const min = ev.target.closest('[data-score-min]');
        if (min) {
          const attr = min.dataset.scoreMin;
          const range = view.filters.scores[attr] || { min: 1, max: 10 };
          range.min = Number(min.value) || 1;
          view.filters.scores[attr] = range;
          sync();
          return;
        }
        const max = ev.target.closest('[data-score-max]');
        if (max) {
          const attr = max.dataset.scoreMax;
          const range = view.filters.scores[attr] || { min: 1, max: 10 };
          range.max = Number(max.value) || 10;
          view.filters.scores[attr] = range;
          sync();
          return;
        }
        if (ev.target.closest('[data-duration-min]')) {
          view.filters.durationMin = Number(ev.target.value) || 0;
          sync();
          return;
        }
        if (ev.target.closest('[data-duration-max]')) {
          view.filters.durationMax = ev.target.value === '' ? null : Number(ev.target.value);
          sync();
        }
      });

      el.addEventListener('click', (ev) => {
        if (ev.target.closest('[data-filter-clear]')) {
          dropView();
          view.filters = emptyFilters();
          view.selected.clear();
          updateRows();
        }
      });
    },
  });
}

/* ---------- sort ---------- */

function openSort(anchor) {
  const s = view.sort;
  // One choice carries its own direction: "Least urgent first", not "Urgency, ascending".
  // One heading per thing you sort by: the list reads as short blocks, and the
  // browser indents the choices under each heading.
  const options = (sel) => SORT_GROUPS.map((group) => `<optgroup label="${esc(group.label)}">
      ${group.orders.map((o) => `<option value="${o.key}|${o.dir}" ${o.key === sel.key && o.dir === sel.dir ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}
    </optgroup>`).join('');
  openPopover(anchor, `
    <h4>Sort</h4>
    <div class="field"><label>Order</label><select data-sort="key">${options(s)}</select></div>
    <div class="field"><label>Then by</label><select data-sort="key2"><option value="">—</option>${options({ key: s.key2, dir: s.dir2 })}</select></div>
    <p class="small muted" style="margin:0">Unset scores and durations always go last.</p>`, {
    align: 'left',
    onMount(el) {
      el.addEventListener('change', (ev) => {
        const which = ev.target.dataset.sort;
        if (which !== 'key' && which !== 'key2') return;
        if (which === 'key2' && !ev.target.value) {
          view.sort = { ...view.sort, key2: null, dir2: null };
        } else {
          const [key, dir] = ev.target.value.split('|');
          view.sort = which === 'key' ? { ...view.sort, key, dir } : { ...view.sort, key2: key, dir2: dir };
        }
        saveSort();
        view.selected.clear();
        updateRows();
      });
    },
  });
}

/* ---------- keyboard ---------- */

document.addEventListener('keydown', (ev) => {
  const inField = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);

  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
    ev.preventDefault();
    openPalette({
      onChoose: (item) => {
        if (item.kind === 'field') navigate(`#/field/${item.id}`);
        else if (item.kind === 'task') go(`#/task/${item.id}`);
        else if (item.kind === 'view') navigate(`#/all?view=${item.id}`);
        else if (item.kind === 'all') navigate('#/all');
        else go(`#/task/new?field=${store.fields[0]?.id || ''}`);
      },
    });
    return;
  }

  if (ev.key === 'Escape') {
    if (handleEscape()) { ev.preventDefault(); return; }
    const route = parseRoute();
    if (route.name === 'task' || route.name === 'task-new') {
      ev.preventDefault();
      confirmDiscard(() => go(backHash()));
      return;
    }
    if (view.selected.size) {
      view.selected.clear();
      updateRows();
    }
    return;
  }

  if (inField) return;

  if (ev.key === '[' || ev.key === ']') {
    if (!store.fields.length) return;
    ev.preventDefault();
    const ids = store.fields.map((f) => f.id);
    const current = currentFieldId();
    const at = Math.max(0, ids.indexOf(current));
    const next = ev.key === ']' ? (at + 1) % ids.length : (at - 1 + ids.length) % ids.length;
    go(`#/field/${ids[next]}`);
    setTimeout(() => {
      const row = document.querySelector(`[data-nav-field="${ids[next]}"]`);
      if (row) {
        row.classList.add('flash');
        setTimeout(() => row.classList.remove('flash'), 1400);
      }
    }, 40);
    return;
  }

  if (ev.key === '/') {
    const search = document.getElementById('task-search');
    if (search) {
      ev.preventDefault();
      search.focus();
      search.select();
    }
  }
});

function currentFieldId() {
  const route = parseRoute();
  if (route.name === 'field') return route.id;
  if (formKey) return form.draft?.fieldId;
  return view.fieldId || store.fields[0]?.id;
}

/* ---------- boot ---------- */

function readSeatRefusal() {
  const params = new URLSearchParams(location.search);
  if (params.get('refused') !== 'seat_limit') return null;
  const seats = Number(params.get('seats')) || 0;
  // Drop the marker from the address so a reload does not repeat the notice.
  history.replaceState(null, '', `${location.pathname}${location.hash || '#/settings?tab=sync'}`);
  return seats;
}

const RECAP_KEY = 'fts-last-seen';
function recapSnapshot() {
  return store.tasks.map((t) => ({ id: t.id, title: t.title, completedAt: t.completedAt }));
}
function saveRecapSnapshot() {
  try { localStorage.setItem(RECAP_KEY, JSON.stringify(recapSnapshot())); } catch {}
}

function showRecap() {
  let prev = null;
  try { prev = JSON.parse(localStorage.getItem(RECAP_KEY) || 'null'); } catch { prev = null; }
  // Save the current state first so a sync pull right after is baselined.
  saveRecapSnapshot();
  if (!prev) return; // never fire on the first load
  const prevMap = new Map(prev.map((t) => [t.id, t]));
  const curMap = new Map(recapSnapshot().map((t) => [t.id, t]));
  const added = recapSnapshot().filter((t) => !prevMap.has(t.id));
  const removed = prev.filter((t) => !curMap.has(t.id));
  const completed = recapSnapshot().filter((t) => {
    const p = prevMap.get(t.id);
    return p && !p.completedAt && t.completedAt;
  });
  const reopened = recapSnapshot().filter((t) => {
    const p = prevMap.get(t.id);
    return p && p.completedAt && !t.completedAt;
  });
  // Only title changes count as meaningful edits, not every save.
  const renamed = recapSnapshot().filter((t) => {
    const p = prevMap.get(t.id);
    return p && p.title !== t.title;
  });
  const bits = [];
  if (added.length) bits.push(`${added.length} new: ${added.slice(0, 3).map((t) => t.title).join(', ')}`);
  if (completed.length) bits.push(`${completed.length} completed: ${completed.slice(0, 3).map((t) => t.title).join(', ')}`);
  if (reopened.length) bits.push(`${reopened.length} reopened`);
  if (removed.length) bits.push(`${removed.length} removed`);
  if (renamed.length) bits.push(`${renamed.length} renamed`);
  if (!bits.length) return;
  openDialog({
    title: 'What changed since last time',
    body: `<p class="small" style="margin:0">${esc(bits.join(' · '))}</p>`,
    footer: `<span class="grow"></span><button class="btn btn-primary" data-dialog-close>OK</button>`,
  });
}

async function boot() {
  initTheme();
  seatRefusal = readSeatRefusal();
  await loadAuth();
  // Never hand the last account's shares to a different one that signs in here.
  reconcileWeightsOwner();
  if (auth.signedIn) {
    try { await loadAccount(); } catch { /* Settings shows the error */ }
    announceReissue();
  }
  await load();
  // Put changes saved offline back on screen before the sync pass sends them.
  if (auth.signedIn) applyPendingChanges();
  // No fields means the reads were refused, not that every field is gone.
  if (store.fields.length) pruneSortKeys();
  // Show recap from local state only, before any sync pull.
  showRecap();
  // Pull whatever this device missed before the first paint.
  if (auth.signedIn) {
    await syncNow();
    // Baseline the snapshot again so pulled changes do not appear as new later.
    saveRecapSnapshot();
  }
  // Another device's edits land when the tab is used again, not only at load.
  const pullWhenBack = async () => {
    if (!auth.signedIn) return;
    const accountKey = () => JSON.stringify([
      account.plan, account.license, account.reissueNotice, account.devices, account.seatNotice, account.seatsUsed,
    ]);
    const before = accountKey();
    try { await loadAccount(); } catch { /* keep what we have */ }
    const accountChanged = accountKey() !== before;
    announceReissue();
    if ((await syncNow()) || accountChanged) {
      saveRecapSnapshot();
      render();
    }
  };
  window.addEventListener('focus', pullWhenBack);
  window.addEventListener('focus', refreshWeights);
  window.addEventListener('online', pullWhenBack);
  if (!location.hash) location.hash = seatRefusal !== null ? '#/settings?tab=sync' : '#/all';
  render();
  mountTips();
  // Reminders: the badge paints on every render, the check runs on a timer.
  initReminders({ openTask: (id) => navigate(`#/task/${id}`) });
  if (seatRefusal !== null) toast(seatMessage(seatRefusal), { important: true });
}

boot().catch((err) => {
  app.innerHTML = `<div class="page"><div class="empty-state"><h3>The app could not start</h3><p>${esc(err.message)}</p></div></div>`;
});
