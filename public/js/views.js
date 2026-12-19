import { icon, ATTRS, scoreBars } from './icons.js';
import {
  store, fieldOf, taskOf, stepsOf, notesOf, dependsOnOf, dependentsOf, blockedInfo, averagesFor, summaries,
  stepProgress, formatDuration, formatDate, formatLocalDate, formatDateTime, reminderInfo, sortTasks,
  filterTasks, activeFilterChips, openCountIn, openTasks, HORIZONS, sortLabel,
  priorityScore, priorityFormula, fieldOwnShare, VIEWS, viewByKey,
} from './store.js';
import { esc } from './ui.js';

/* ---------- sidebar ---------- */

const FIELDS_OPEN_KEY = 'fields.navFieldsOpen';
const FIRST_RUN_KEY = 'fields.firstRunDone';

/** The Start here guide stays until the person adds a task or dismisses it. */
export function firstRunDone() {
  try { return localStorage.getItem(FIRST_RUN_KEY) === '1'; } catch { return false; }
}

export function markFirstRunDone() {
  try { localStorage.setItem(FIRST_RUN_KEY, '1'); } catch { /* private mode */ }
}

function firstRunHtml() {
  if (firstRunDone()) return '';
  const hasFields = store.fields.length > 0;
  const steps = hasFields
    ? ['Write one task in plain words.', 'Pick a field if the first one is not right.', 'Save it. Next 3 then shows what to do next.']
    : ['Create a field for your work.', 'Add one task that matters today.', 'Save it. Next 3 then shows what to do next.'];
  return `
    <section class="first-run" aria-labelledby="first-run-title">
      <div class="first-run-main">
        <span class="first-run-kicker">Start here</span>
        <h2 id="first-run-title">Make one task yours</h2>
        <p class="small muted">The fields and tasks here are examples. Add one thing you need to do, and the app starts helping you.</p>
        <ol class="first-run-steps small">${steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
      </div>
      <div class="first-run-actions">
        <button class="btn btn-primary" data-action="first-run-start">${icon('plus', 14)} ${hasFields ? 'Add my first task' : 'Create my first field'}</button>
        <button class="btn btn-ghost btn-sm" data-action="dismiss-first-run">Dismiss</button>
      </div>
    </section>`;
}

/**
 * A field can score priority with its own mix. Mark those: a word where there is
 * room, a dot in the narrow sidebar list. A field on the default gets nothing.
 */
function ownMixMark(field, compact = false) {
  const share = fieldOwnShare(field);
  if (share === null) return '';
  const tip = `Own priority mix: urgency ${share}% \u00b7 value ${100 - share}%`;
  return compact
    ? `<span class="mix-dot" data-tip="${esc(tip)}" aria-label="${esc(tip)}"></span>`
    : `<span class="tag own-mix" data-tip="${esc(tip)}" aria-label="${esc(tip)}">own mix</span>`;
}

function fieldEmoji(field) {
  return field?.emoji ? `<span class="field-emoji" aria-hidden="true">${esc(field.emoji)}</span>` : '';
}

/* The field list under "All fields" starts folded and remembers the choice. */
function fieldsNavOpen() {
  try { return localStorage.getItem(FIELDS_OPEN_KEY) === 'open'; } catch { return false; }
}

export function sidebarHtml({ kind, fieldId }) {
  const dark = document.documentElement.dataset.theme === 'dark';
  const fieldsOpen = fieldsNavOpen();
  const rows = store.fields.map((f) => {
    const active = kind === 'field' && fieldId === f.id;
    return `
    <div class="nav-row nav-field ${active ? 'active' : ''}">
      <button class="nav-main" data-nav-field="${f.id}"${active ? ' aria-current="page"' : ''}>
        <span class="swatch" style="background:${esc(f.color || '#9aa3b2')}"></span>
        ${fieldEmoji(f)}<span class="nav-name">${esc(f.name)}</span>
        ${f.readOnly ? '<span class="tag" title="View only">view</span>' : ''}
        ${ownMixMark(f, true)}
        <span class="nav-count">${openCountIn(f.id)}</span>
      </button>
      ${f.readOnly ? '' : `<button class="nav-add" data-add-task-field="${f.id}" aria-label="New task in ${esc(f.name)}" title="New task in ${esc(f.name)}">${icon('plus', 13)}</button>`}
    </div>`;
  }).join('');

  return `
  <aside class="sidebar">
    <div class="brand">
      <img class="brand-logo" src="/logo.svg" alt="" width="34" height="34">
      <div class="brand-text">
        <div class="brand-name">Mr. TaskField</div>
        <div class="brand-sub">Always knows what’s next.</div>
      </div>
    </div>
    <button class="btn btn-primary btn-block" data-action="new-field">${icon('plus', 15)} New field</button>
    <nav class="nav" aria-label="Fields">
      <div class="nav-row nav-toggle-row ${kind === 'fields' ? 'active' : ''}">
        <button class="nav-main" data-nav-all-fields${kind === 'fields' ? ' aria-current="page"' : ''}>
          ${icon('grid', 14)}<span class="nav-name">All fields</span><span class="nav-count">${store.fields.length}</span>
        </button>
        <button class="nav-caret" type="button" data-action="toggle-fields" aria-controls="nav-fields" aria-expanded="${fieldsOpen}" aria-label="${fieldsOpen ? 'Fold the fields' : 'Show the fields'}" title="${fieldsOpen ? 'Fold the fields' : 'Show the fields'}">${icon('chevronRight', 14)}</button>
      </div>
      <div class="nav-fields" id="nav-fields"${fieldsOpen ? '' : ' hidden'}>
        ${rows}
      </div>
    </nav>
    <nav class="nav" aria-label="Views">
      <button class="nav-row ${kind === 'timeline' ? 'active' : ''}" data-nav-timeline${kind === 'timeline' ? ' aria-current="page"' : ''}>
        ${icon('calendar', 14)}<span class="nav-name">Timeline</span>
      </button>
      <button class="nav-row ${kind === 'graph' ? 'active' : ''}" data-nav-graph${kind === 'graph' ? ' aria-current="page"' : ''}>
        ${icon('layers', 14)}<span class="nav-name">Graph</span>
      </button>
      <button class="nav-row ${kind === 'all' ? 'active' : ''}" data-nav-all${kind === 'all' ? ' aria-current="page"' : ''}>
        ${icon('inbox', 14)}<span class="nav-name">All tasks</span><span class="nav-count">${openTasks().length}</span>
      </button>
      <button class="nav-row" data-nav-reminders aria-haspopup="dialog">
        ${icon('bell', 14)}<span class="nav-name">Reminders</span><span class="nav-count" data-reminder-count hidden>0</span>
      </button>
      <button class="nav-row" data-nav-settings>
        ${icon('settings', 14)}<span class="nav-name">Settings</span>
      </button>
    </nav>
    <div class="sidebar-foot">
      <div class="theme-row">
        <span>Theme</span>
        <div class="segmented" role="group" aria-label="Theme">
          <button type="button" data-action="theme" data-theme-choice="light" aria-pressed="${!dark}">Light</button>
          <button type="button" data-action="theme" data-theme-choice="dark" aria-pressed="${dark}">Dark</button>
        </div>
      </div>
      <div class="kbd-hint"><span>Quick search</span><kbd>⌘K</kbd></div>
      <div class="kbd-hint"><span>Next / previous field</span><span><kbd>[</kbd> <kbd>]</kbd></span></div>
    </div>
  </aside>`;
}

/* ---------- toolbar ---------- */

export function toolbarHtml(view) {
  const { filters, query } = view;
  const showCompleted = filters.status !== 'open';
  return `
  <div class="toolbar">
    <div class="search">
      ${icon('search', 14)}
      <input type="search" id="task-search" value="${esc(query)}" placeholder="Search tasks, descriptions and steps"
             aria-label="Search tasks" data-input="search" autocomplete="off">
    </div>
    <button class="select-btn" data-action="filters" aria-haspopup="dialog">${icon('filter', 14)} Filters</button>
    <button class="select-btn" data-action="sort" aria-haspopup="dialog">${icon('sort', 14)} ${esc(sortLabel(view.sort))}</button>
    <button class="select-btn" data-action="toggle-completed" aria-pressed="${showCompleted}" title="Show completed tasks">
      ${icon('check', 14)} Show completed
    </button>
  </div>`;
}

export function chipRow(view) {
  const chips = activeFilterChips(view.filters, view.kind);
  if (!chips.length) return '';
  return `
  <div class="filter-chips">
    ${chips.map((c) => `
      <span class="chip" title="${esc(c.title || '')}">${esc(c.label)}
        <button data-chip="${esc(c.key)}" aria-label="Remove ${esc(c.label)}">${icon('x', 11)}</button>
      </span>`).join('')}
    <button class="chip-clear" data-action="clear-filters">Clear all</button>
  </div>`;
}

/* ---------- rows ---------- */

/** The four scores in one line, for the tip the score group shows on keyboard focus. */
const scoresTip = (task) => ATTRS
  .map((a) => `${a.label} ${task[a.key] === null || task[a.key] === undefined ? 'not set' : `${task[a.key]} of 10`}`)
  .join(' · ');

function metaBits(task) {
  const bits = [];
  const p = stepProgress(task.id);
  if (p) bits.push(`<span>${icon('steps', 12)} ${p.done}/${p.total} steps</span>`);
  const { blocked, blockers } = blockedInfo(task);
  if (blocked) {
    bits.push(`<span class="warn">${icon('lock', 12)} blocked by ${blockers.length}</span>`);
  }
  const waiting = dependentsOf(task.id).map(taskOf).filter((t) => t && !t.completedAt);
  if (waiting.length) {
    const bottleneck = waiting.length >= 3;
    bits.push(`<span class="${bottleneck ? 'warn' : ''}">${icon('layers', 12)} ${waiting.length} waiting${bottleneck ? ' · bottleneck' : ''}</span>`);
  }
  const reminder = reminderInfo(task);
  if (reminder && !task.completedAt) {
    bits.push(`<span class="${reminder.fired ? 'warn' : ''}">${icon('bell', 12)} ${esc(reminder.fired ? `Reminded ${formatDateTime(task.reminderAt)}` : formatDateTime(task.reminderAt))}</span>`);
  }
  if (task.repeatFrequency !== 'none') {
    const every = task.repeatInterval > 1 ? `every ${task.repeatInterval} ` : '';
    const unit = { daily: 'day', weekly: 'week', monthly: 'month' }[task.repeatFrequency] || task.repeatFrequency;
    bits.push(`<span>${icon('refresh', 12)} ${esc(every + unit + (task.repeatInterval > 1 ? 's' : ''))}</span>`);
  }
  if (task.resumeDueAt) {
    bits.push(`<span class="warn">${icon('refresh', 12)} series paused · resumes ${esc(formatDateTime(task.resumeDueAt))}</span>`);
  }
  if (task.completedAt) bits.push(`<span>Done ${esc(formatDate(task.completedAt))}</span>`);
  const missing = [];
  if (ATTRS.every((a) => task[a.key] === null)) missing.push('no scores');
  if (task.duration === null) missing.push('no estimate');
  if (missing.length && !task.completedAt) {
    bits.push(`<button class="chip-clear" data-action="add-detail" data-id="${task.id}">${esc(missing.join(', '))} — add detail</button>`);
  }
  return bits.join('');
}

export function rowHtml(task, view) {
  const selected = view.selected.has(task.id);
  const { blocked } = blockedInfo(task);
  const depCount = dependsOnOf(task.id).length;
  const done = !!task.completedAt;
  const horizon = HORIZONS.find((h) => h.key === task.goalHorizon) || HORIZONS[0];
  const field = fieldOf(task.fieldId);
  const p = stepProgress(task.id);
  const prio = priorityScore(task);

  return `
  <div class="row ${done ? 'done' : ''} ${selected ? 'selected' : ''}" data-task-row="${task.id}">
    <input class="row-check" type="checkbox" ${selected ? 'checked' : ''} data-select="${task.id}"
           aria-label="Select ${esc(task.title)}">
    <button class="row-icon-btn row-complete" data-action="toggle-complete" data-id="${task.id}"
            title="${done ? 'Reopen task' : 'Complete task'}"
            aria-label="${done ? 'Reopen task' : 'Complete task'}">${icon(done ? 'refresh' : 'check', 14)}</button>
    <div class="row-title-wrap">
      <div class="row-title">
        <button class="btn-ghost btn-sm" style="padding:0;border:0;background:none;font-weight:inherit;text-align:left;min-width:0"
                data-action="open-task" data-id="${task.id}">
          <span class="title-text">${esc(task.title)}</span>
        </button>
        <span class="badge ${task.goalHorizon}">${horizon.label}</span>
        ${(view.kind === 'all' || view.kind === 'timeline') && field ? `<span class="field-badge"><span class="swatch" style="background:${esc(field.color || '#9aa3b2')}"></span>${fieldEmoji(field)}${esc(field.name)}</span>` : ''}
      </div>
      <div class="row-meta">${metaBits(task)}</div>
    </div>
    <div class="row-scores" tabindex="0" data-tip="${esc(scoresTip(task))}" aria-label="${esc(scoresTip(task))}">
      ${ATTRS.map((a) => scoreBars(a.key, task[a.key])).join('')}
    </div>
    <div class="row-extras">
      ${prio === null
        ? '<span class="muted">—</span>'
        : `<span class="metric-badge prio-badge energy-priority" style="--level:${prio}" title="Priority ${prio} \u00b7 ${esc(priorityFormula(task.fieldId))}" aria-label="Priority ${prio}">${prio}</span>`}
      <span class="row-duration">${task.duration === null ? '<span class="muted">—</span>' : esc(formatDuration(task.duration))}</span>
      <span class="row-dep">${depCount ? `<span class="${blocked ? 'warn' : 'muted'}" title="${blocked ? 'Blocked' : 'Waiting on a task that is done'}">${icon('lock', 12)} ${depCount}</span>` : ''}</span>
      <span class="row-rep">${task.repeatFrequency !== 'none' ? icon('calendar', 13) : ''}</span>
    </div>
    <button class="row-icon-btn row-menu" data-action="row-menu" data-id="${task.id}" aria-haspopup="menu"
            aria-label="Actions for ${esc(task.title)}">${icon('more', 15)}</button>
  </div>`;
}

/** Rows built per pass. Keeps a large list small in the DOM. */
export const ROWS_PAGE = 100;

/** The cap a chosen view puts on the list; null means no view is on. */
const viewCap = (view) => {
  const preset = view.savedView ? viewByKey(view.savedView) : null;
  return preset ? preset.limit : null;
};

export function visibleRows(view) {
  const limit = Math.min(viewCap(view) || view.rowsLimit || ROWS_PAGE, view.rows.length);
  return view.rows.slice(0, limit);
}

export function viewChipsHtml(view) {
  if (view.kind === 'timeline' || view.kind === 'graph' || view.kind === 'none') return '';
  const chip = (key, label, blurb, active) => `
    <button type="button" class="view-chip ${active ? 'active' : ''}" data-action="view" data-view="${key}"
      aria-pressed="${active}" title="${esc(blurb)}">${esc(label)}</button>`;
  return `
  <div class="view-chips" role="group" aria-label="Views">
    ${chip('', 'All', 'Every task in the default order', !view.savedView)}
    ${VIEWS.map((v) => chip(v.key, v.label, v.blurb, view.savedView === v.key)).join('')}
  </div>`;
}

export function rowsRegionHtml(view) {
  const rows = visibleRows(view);
  const cap = viewCap(view);
  const preset = cap ? viewByKey(view.savedView) : null;
  const hidden = view.rows.length - rows.length;
  const list = rows.length
    ? `<div class="task-list">${rows.map((t) => rowHtml(t, view)).join('')}</div>`
    : emptyState(view);
  const allSelected = rows.length > 0 && rows.every((t) => view.selected.has(t.id));
  return `
    ${viewChipsHtml(view)}
    ${chipRow(view)}
    ${selectionBarHtml(view)}
    ${list}
    <div class="spread" style="margin-top:10px">
      <span class="small muted">Showing ${rows.length} of ${view.rows.length} task${view.rows.length === 1 ? '' : 's'}${view.totalInScope !== view.rows.length ? ` (filtered from ${view.totalInScope})` : ''}${preset ? ` · ${esc(preset.blurb)}` : ''}.</span>
      <span class="inline">
        ${cap && hidden > 0 ? `<button class="btn btn-sm" data-action="show-all-rows">Show all ${view.rows.length}</button>` : ''}
        ${!cap && hidden > 0 ? `<button class="btn btn-sm" data-action="show-more-rows">Show ${Math.min(ROWS_PAGE, hidden)} more</button>` : ''}
        ${rows.length ? `<label class="check-line small muted" style="margin:0">
          <input type="checkbox" data-select-all ${allSelected ? 'checked' : ''}> Select all shown
        </label>` : ''}
      </span>
    </div>`;
}

function emptyState(view) {
  const preset = view.savedView ? viewByKey(view.savedView) : null;
  if (preset) {
    return `<div class="empty-state">
      <h3>${esc(preset.label)}: nothing to show</h3>
      <p>${esc(preset.empty)}</p>
      <button class="btn btn-sm" data-action="view" data-view="">Show all tasks</button>
    </div>`;
  }
  const anyInScope = view.kind === 'field'
    ? store.tasks.some((t) => t.fieldId === view.fieldId)
    : store.tasks.some((t) => !fieldOf(t.fieldId)?.readOnly);
  if (!anyInScope) {
    return `<div class="empty-state">
      <h3>Nothing here yet</h3>
      <p>${view.kind === 'field' ? 'This field has no tasks. Capture one in the bar above, or add it with a full form.' : 'No tasks anywhere yet.'}</p>
      <button class="btn btn-primary" data-action="new-task">${icon('plus', 14)} New task</button>
    </div>`;
  }
  return `<div class="empty-state">
    <h3>Nothing matches these filters</h3>
    <p>There are tasks here, but the current search and filters hide them.</p>
    <button class="btn" data-action="clear-filters">Clear filters</button>
  </div>`;
}

/* ---------- pages ---------- */

export function selectionBarHtml(view) {
  if (!view.selected.size) return '';
  const ids = [...view.selected];
  const completeable = ids.filter((id) => {
    const t = store.taskMap.get(id);
    return t && !t.completedAt;
  }).length;
  return `
  <div class="selection-bar">
    <b>${ids.length}</b><span>selected</span>
    <span class="grow"></span>
    <button class="btn btn-sm" data-action="bulk-move">Move to field…</button>
    <button class="btn btn-sm" data-action="bulk-complete" ${completeable ? '' : 'disabled'}>Complete ${completeable}</button>
    <button class="btn btn-sm btn-danger" data-action="bulk-delete">Delete ${ids.length}</button>
    <button class="btn btn-sm btn-ghost" data-action="clear-selection">Clear</button>
  </div>`;
}

function sharedTaskCardHtml(task) {
  const done = !!task.completedAt;
  const steps = stepsOf(task.id);
  const notes = notesOf(task.id);
  const prio = priorityScore(task);
  const due = task.dueAt ? formatDate(task.dueAt) : '';
  const every = Number(task.repeatInterval) || 1;
  const unit = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' }[task.repeatFrequency] || task.repeatFrequency;
  const repeat = task.repeatFrequency && task.repeatFrequency !== 'none'
    ? `Repeats every ${every === 1 ? unit : `${every} ${unit}s`}` : '';
  return `
  <article class="readonly-task${done ? ' done' : ''}" data-shared-task="${task.id}" style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:14px 16px;margin-bottom:10px">
    <div style="display:flex;justify-content:space-between;gap:12px;align-items:flex-start">
      <h3 style="margin:0;font-size:15.5px;line-height:1.35;overflow-wrap:anywhere;${done ? 'text-decoration:line-through;text-decoration-color:var(--muted)' : ''}">${esc(task.title)}</h3>
      <span class="tag">${done ? 'Done' : 'Open'}</span>
    </div>
    ${task.description ? `<p class="small" style="margin:8px 0 0;color:var(--muted);white-space:pre-wrap;overflow-wrap:anywhere">${esc(task.description)}</p>` : ''}
    ${(due || repeat || done || prio !== null) ? `<div class="row-meta" style="margin-top:8px;gap:6px 14px">
      ${prio === null ? '' : `<span>Priority ${prio}</span>`}
      ${due ? `<span>Due ${esc(due)}</span>` : ''}
      ${repeat ? `<span>${esc(repeat)}</span>` : ''}
      ${done ? `<span>Done ${esc(formatDate(task.completedAt))}</span>` : ''}
    </div>` : ''}
    ${steps.length ? `<ul class="small" style="list-style:none;margin:10px 0 0;padding:0;display:flex;flex-direction:column;gap:5px">
      ${steps.map((s) => `<li style="display:flex;gap:8px;${s.done ? 'color:var(--muted);text-decoration:line-through' : ''}"><span aria-hidden="true">${s.done ? '\u2713' : '\u25cb'}</span><span>${esc(s.title)}</span>${s.estimatedMinutes ? `<span class="muted" style="margin-left:auto">${esc(s.estimatedMinutes)} min</span>` : ''}</li>`).join('')}
    </ul>` : ''}
    ${notes.length ? `<div style="margin-top:10px;border-top:1px solid var(--border);padding-top:8px">
      <span class="small muted">Notes</span>
      ${notes.map((n) => `<p class="small" style="margin:4px 0 0;white-space:pre-wrap;overflow-wrap:anywhere">${esc(n.body)}</p>`).join('')}
    </div>` : ''}
  </article>`;
}

function sharedFieldPageHtml(view, field) {
  const tasks = store.tasks.filter((t) => t.fieldId === field.id);
  const open = tasks.filter((t) => !t.completedAt).sort((a, b) => {
    const ad = a.dueAt ? new Date(a.dueAt).getTime() : Infinity;
    const bd = b.dueAt ? new Date(b.dueAt).getTime() : Infinity;
    return ad - bd;
  });
  const done = tasks.filter((t) => t.completedAt).sort((a, b) =>
    new Date(b.completedAt).getTime() - new Date(a.completedAt).getTime());
  return `
  <main class="main">
    <div class="page" data-readonly-field="${field.id}">
      <p class="crumbs"><a href="#/fields">All fields</a><span aria-hidden="true">›</span><span>${fieldEmoji(field)}${esc(field.name)}</span></p>
      <header class="page-head">
        <div>
          <h1 id="page-title" tabindex="-1">${fieldEmoji(field)}${esc(field.name)} <span class="tag">View only</span></h1>
          ${field.description ? `<p class="sub">${esc(field.description)}</p>` : ''}
        </div>
      </header>
      <div class="banner" style="display:block;margin-bottom:16px">
        <strong>View only.</strong> Shared by ${esc(field.sharedBy || 'the owner')}. You can read this field and its tasks, but you cannot change them.
      </div>
      <section aria-label="Open tasks">
        <h2 style="font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);margin:0 0 10px">Open tasks (${open.length})</h2>
        ${open.length ? open.map(sharedTaskCardHtml).join('') : '<p class="small muted">No open tasks in this field.</p>'}
      </section>
      ${done.length ? `<section aria-label="Done tasks" style="margin-top:24px">
        <h2 style="font-size:13px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted);margin:0 0 10px">Done (${done.length})</h2>
        ${done.map(sharedTaskCardHtml).join('')}
      </section>` : ''}
    </div>
  </main>`;
}

export function fieldPageHtml(view) {
  const field = fieldOf(view.fieldId);
  if (!field) return `<main class="main"><div class="page"><div class="empty-state"><h3>That field is gone</h3></div></div></main>`;
  if (field.readOnly) return sharedFieldPageHtml(view, field);
  const ownShare = fieldOwnShare(field);
  const avg = averagesFor(field.id);
  const avgCell = (label, cell, iconName, isDuration = false, metric = '') => {
    const level = cell.value === null ? 0 : Math.max(0, Math.min(10, cell.value));
    const effect = metric && metric !== 'duration' ? `energy-${metric}` : '';
    return `
    <div class="avg ${effect}" data-action="ai-ask-metric" data-metric="${esc(metric)}" title="Ask AI to rank tasks by ${esc(label.toLowerCase())} · ${cell.count} open task${cell.count === 1 ? '' : 's'} with this value set" style="--level:${level}; cursor:pointer">
      <span class="avg-label">${icon(iconName, 12)} ${esc(label)}</span>
      <span class="avg-value ${cell.value === null ? 'empty' : ''}">${cell.value === null ? '—' : esc(isDuration ? formatDuration(cell.value) : String(cell.value))}</span>
    </div>`;
  };

  return `
  <main class="main">
    <div class="page">
      <p class="crumbs"><a href="#/fields">All fields</a><span aria-hidden="true">›</span><span>${fieldEmoji(field)}${esc(field.name)}</span></p>
      <header class="page-head">
        <div>
          <h1 id="page-title" tabindex="-1">${fieldEmoji(field)}${esc(field.name)} ${ownMixMark(field)}</h1>
          ${field.description ? `<p class="sub">${esc(field.description)}</p>` : ''}
          ${ownShare === null ? '' : `<p class="sub own-mix-line">Priority uses urgency ${ownShare}% \u00b7 value ${100 - ownShare}% in this field, not the default mix.</p>`}
        </div>
        <div class="head-actions">
          <button class="btn" data-action="ai-next" data-id="${field.id}">${icon('sparkle', 14)} What next?</button>
          <button class="btn" data-action="edit-field" data-id="${field.id}">Edit field</button>
          <button class="btn btn-primary" data-action="new-task">${icon('plus', 14)} New task</button>
        </div>
      </header>

      <div class="averages" aria-label="Field averages">
        ${avgCell('Priority', avg.priority, 'target', false, 'priority')}
        ${avgCell('Urgency', avg.urgency, 'zap', false, 'urgency')}
        ${avgCell('Value', avg.value, 'dollar', false, 'value')}
        ${avgCell('Interest', avg.interest, 'heart', false, 'interest')}
        ${avgCell('Influence', avg.influence, 'speaker', false, 'influence')}
        ${avgCell('Duration', avg.duration, 'clock', true, 'duration')}
      </div>

      <form class="capture" data-action="capture">
        <input type="text" name="title" placeholder="Add a task by title — Enter to save, Esc to clear"
               aria-label="New task title" autocomplete="off">
        <button class="btn btn-primary" type="submit">Add task</button>
      </form>

      ${toolbarHtml(view)}
      <div id="rows">${rowsRegionHtml(view)}</div>
    </div>
  </main>`;
}

export function allTasksPageHtml(view) {
  const s = summaries();
  return `
  <main class="main">
    <div class="page">
      <header class="page-head">
        <div>
          <h1 id="page-title" tabindex="-1">All tasks</h1>
          <p class="sub">Every field at once. Sort, filter and search behave exactly as they do inside a field.</p>
        </div>
        <div class="head-actions">
          <button class="btn" data-action="ai-ask">${icon('sparkle', 14)} Ask AI</button>
          <button class="btn btn-primary" data-action="new-task">${icon('plus', 14)} New task</button>
        </div>
      </header>

      ${firstRunHtml()}

      <div class="pills">
        <span class="pill"><b>${s.open}</b> open tasks</span>
        <span class="pill"><b>${s.blocked}</b> blocked</span>
        <span class="pill"><b>${s.recurring}</b> recurring</span>
        <span class="pill">avg duration <b>${s.avgDuration === null ? '—' : esc(formatDuration(s.avgDuration))}</b></span>
      </div>

      ${toolbarHtml(view)}
      <div id="rows">${rowsRegionHtml(view)}</div>
    </div>
  </main>`;
}

/** Task rows built per timeline pass. */
export const TIMELINE_PAGE = 100;

export function timelineGroupsHtml(view) {
  const range = timelineRange(view);
  return timelineGroupsHtmlForRange(view, range.from, range.to);
}

function timelineGroupsHtmlForRange(view, from, to) {
  if (from > to) {
    return `<div class="empty-state"><h3>Invalid date range</h3><p>From is after To. Swap the dates or pick a new range.</p></div>`;
  }
  const filteredAll = filterTasks(store.tasks.filter((t) => !fieldOf(t.fieldId)?.readOnly), view.filters, view.query);
  const inScopeAll = filteredAll.filter((t) => t.dueAt);
  const undated = filteredAll.filter((t) => !t.dueAt && !t.completedAt);
  // Completed recurring occurrences are noise in the date view: their successor
  // already shows the upcoming work. Keep them in the dedicated Completed filter.
  const hideCompletedRecurring = view.filters.status !== 'completed';
  const scopedTasks = inScopeAll
    .map((t) => ({ t, d: new Date(t.dueAt) }))
    .filter(({ d }) => d >= from && d <= to)
    .filter(({ t }) => !(hideCompletedRecurring && t.completedAt && t.repeatFrequency && t.repeatFrequency !== 'none'))
    .sort((a, b) => a.d - b.d);
  const overdue = inScopeAll
    .filter((t) => !t.completedAt && new Date(t.dueAt) < from)
    .sort((a, b) => new Date(a.dueAt) - new Date(b.dueAt));

  const groups = new Map();
  for (const { t, d } of scopedTasks) {
    const key = d.toDateString();
    if (!groups.has(key)) groups.set(key, { date: d, tasks: [] });
    groups.get(key).tasks.push(t);
  }

  const taskMeta = (t) => {
    const bits = [t.title];
    if (t.repeatFrequency && t.repeatFrequency !== 'none') {
      const every = t.repeatInterval > 1 ? `every ${t.repeatInterval} ` : '';
      const unit = { daily: 'day', weekly: 'week', monthly: 'month' }[t.repeatFrequency] || t.repeatFrequency;
      bits.push(`recurring · ${every}${unit}${t.repeatInterval > 1 ? 's' : ''}`);
    }
    if (t.resumeDueAt) bits.push(`paused · resumes ${formatDateTime(t.resumeDueAt)}`);
    const p = stepProgress(t.id);
    if (p) bits.push(`steps ${p.done}/${p.total}`);
    return bits.length > 1 ? bits.join(' · ') : '';
  };
  const renderTask = (t) => {
    const meta = taskMeta(t);
    const dot = meta
      ? `<span class="timeline-dot" tabindex="0" data-tip-content="${esc(meta)}" aria-label="${esc(meta)}"></span>`
      : `<span class="timeline-dot timeline-dot-plain" aria-hidden="true"></span>`;
    return `
    <div class="timeline-task">
      ${dot}
      ${rowHtml(t, view)}
    </div>`;
  };
  const groupBadges = (tasks) => {
    const recurring = tasks.filter((t) => t.repeatFrequency !== 'none').length;
    const paused = tasks.filter((t) => t.resumeDueAt).length;
    const withSteps = tasks.filter((t) => stepProgress(t.id)).length;
    const badges = [];
    if (recurring) badges.push(`<span class="timeline-badge" title="${recurring} recurring">${icon('refresh', 11)} ${recurring}</span>`);
    if (paused) badges.push(`<span class="timeline-badge warn" title="${paused} paused">${icon('lock', 11)} ${paused}</span>`);
    if (withSteps) badges.push(`<span class="timeline-badge" title="${withSteps} with steps">${icon('steps', 11)} ${withSteps}</span>`);
    return badges.join(' ');
  };
  const renderGroup = (title, tasks) => `
    <section class="timeline-group">
      <span class="timeline-group-dot" aria-hidden="true"></span>
      <h3 class="timeline-date">${esc(title)} ${groupBadges(tasks)}</h3>
      <div class="task-list">${tasks.map((t) => renderTask(t)).join('')}</div>
    </section>`;

  // One budget across overdue, dated days and undated, in display order.
  const totalTasks = overdue.length + scopedTasks.length + undated.length;
  const limit = Math.min(view.timelineLimit || TIMELINE_PAGE, totalTasks);
  let budget = limit;
  const overdueShown = overdue.slice(0, budget);
  budget -= overdueShown.length;
  const dayGroups = [];
  for (const { date, tasks } of groups.values()) {
    if (budget <= 0) break;
    const shownTasks = tasks.slice(0, budget);
    budget -= shownTasks.length;
    dayGroups.push({ date, tasks: shownTasks });
  }
  const undatedShown = undated.slice(0, budget);
  budget -= undatedShown.length;
  const shownTasks = limit - budget;
  const remaining = totalTasks - shownTasks;

  const daySections = dayGroups.map(({ date, tasks }) =>
    renderGroup(formatLocalDate(date), tasks)
  ).join('');

  const overdueSection = overdueShown.length
    ? `<section class="timeline-group timeline-overdue">
        <span class="timeline-group-dot" aria-hidden="true"></span>
        <h3 class="timeline-date">Overdue ${groupBadges(overdueShown)}</h3>
        <div class="task-list">${overdueShown.map((t) => renderTask(t)).join('')}</div>
      </section>` : '';

  const undatedSection = undatedShown.length
    ? `<section class="timeline-group timeline-undated">
        <span class="timeline-group-dot" aria-hidden="true"></span>
        <h3 class="timeline-date">Undated ${groupBadges(undatedShown)}</h3>
        <div class="task-list">${undatedShown.map((t) => renderTask(t)).join('')}</div>
      </section>` : '';

  const empty = (!scopedTasks.length && !overdue.length && !undated.length)
    ? `<div class="empty-state"><h3>No tasks in this range</h3><p>Tasks need a due date inside the selected scope.</p></div>`
    : '';

  return `
      ${chipRow(view)}
      <div class="timeline">
        ${overdueSection}
        ${daySections}
        ${undatedSection}
      </div>
      ${totalTasks ? `<div class="spread" style="margin-top:10px">
        <span class="small muted">Showing ${shownTasks} of ${totalTasks} task${totalTasks === 1 ? '' : 's'}.</span>
        ${remaining > 0 ? `<button class="btn btn-sm" data-action="show-more-timeline">Show ${Math.min(TIMELINE_PAGE, remaining)} more</button>` : ''}
      </div>` : ''}
      ${empty}`;
}

export function timelinePageHtml(view) {
  const scope = view.timelineScope || 'week';
  const range = timelineRange(view);
  const from = range.from;
  const to = range.to;

  const scopeButtons = [
    ['week', 'Week'], ['month', 'Month'], ['3months', '3 months'], ['6months', '6 months'], ['custom', 'Custom'],
  ].map(([key, label]) => `
    <button type="button" class="btn btn-sm ${scope === key ? 'btn-primary' : ''}"
            data-action="timeline-scope" data-scope="${key}" aria-pressed="${scope === key}">${label}</button>`).join('');

  const customBlock = scope === 'custom' ? `
    <form class="spread" style="gap:8px;margin-top:10px" data-action="timeline-custom">
      <label class="small muted" style="margin:0">From
        <input type="date" data-timeline-from value="${esc(view.timelineCustomFrom || dateInputValue(from))}"></label>
      <label class="small muted" style="margin:0">To
        <input type="date" data-timeline-to value="${esc(view.timelineCustomTo || dateInputValue(to))}"></label>
      <button type="button" class="btn btn-sm btn-primary" data-action="timeline-apply">Apply</button>
    </form>` : '';

  return `
  <main class="main">
    <div class="page">
      <header class="page-head">
        <div>
          <h1 id="page-title" tabindex="-1">Timeline</h1>
          <p class="sub">Tasks by due date. Default scope is one week.</p>
        </div>
        <div class="head-actions">
          <button class="btn btn-primary" data-action="new-task">${icon('plus', 14)} New task</button>
        </div>
      </header>

      <div class="timeline-scope">
        ${scopeButtons}
        ${customBlock}
      </div>

      <p class="small muted" style="margin:8px 0 14px">
        ${esc(formatLocalDate(from))} – ${esc(formatLocalDate(to))}
      </p>

      ${toolbarHtml(view)}
      <div id="timeline-groups">${timelineGroupsHtml(view)}</div>
    </div>
  </main>`;
}

function timelineRange(view) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const scope = view.timelineScope || 'week';
  let from = new Date(today);
  let to;
  if (scope === 'custom') {
    from = view.timelineCustomFrom ? new Date(view.timelineCustomFrom + 'T00:00:00') : new Date(today);
    to = view.timelineCustomTo ? new Date(view.timelineCustomTo + 'T23:59:59') : new Date(today.getTime() + 7 * 86400000);
  } else if (scope === 'month') {
    to = new Date(today); to.setMonth(to.getMonth() + 1);
  } else if (scope === '3months') {
    to = new Date(today); to.setMonth(to.getMonth() + 3);
  } else if (scope === '6months') {
    to = new Date(today); to.setMonth(to.getMonth() + 6);
  } else {
    to = new Date(today.getTime() + 7 * 86400000);
  }
  if (!to) to = new Date(today.getTime() + 7 * 86400000);
  to.setHours(23, 59, 59, 999);
  return { from, to };
}

function dateInputValue(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function bottomNavHtml() {
  return `
  <nav class="bottom-nav" aria-label="Quick navigation">
    <button class="bottom-nav-btn" type="button" data-nav-fields>
      ${icon('layers', 18)}<span>Fields</span>
    </button>
    <button class="bottom-nav-btn" type="button" data-nav-all>
      ${icon('inbox', 18)}<span>All tasks</span>
    </button>
  </nav>`;
}

export function computeRows(view) {
  const scope = view.kind === 'field'
    ? store.tasks.filter((t) => t.fieldId === view.fieldId)
    : store.tasks.filter((t) => !fieldOf(t.fieldId)?.readOnly);
  const totalInScope = scope.length;
  const filtered = filterTasks(scope, view.filters, view.query);
  const sorted = sortTasks(filtered, view.sort);
  return { rows: sorted, totalInScope };
}

/* ---------- all fields ---------- */

/** One Today card: the top rows of a view, each a link to its task. */
function todayCard(preset) {
  const { rows } = computeRows({
    kind: 'all', fieldId: null, filters: preset.filters, query: '', sort: preset.sort,
  });
  const items = rows.slice(0, preset.limit).map((t) => {
    const prio = priorityScore(t);
    return `<li>
      <a class="today-task" href="#/task/${t.id}">${esc(t.title)}</a>
      ${prio === null ? '' : `<span class="metric-badge prio-badge energy-priority" style="--level:${prio}" aria-label="Priority ${prio}">${prio}</span>`}
      ${t.dueAt ? `<span class="small muted">${esc(formatDate(t.dueAt))}</span>` : ''}
    </li>`;
  }).join('');
  return `<article class="today-card">
    <div class="today-card-head">
      <span class="today-title">${esc(preset.label)}</span>
      <a class="link-btn" href="#/all?view=${preset.key}">See all ${rows.length === 1 ? '1 task' : `${rows.length} tasks`}</a>
    </div>
    <span class="small muted today-blurb">${esc(preset.blurb)}.</span>
    ${items ? `<ol class="today-list">${items}</ol>` : `<span class="small muted">${esc(preset.empty)}</span>`}
  </article>`;
}

export function fieldsPageHtml(view) {
  const layout = view.fieldsLayout === 'list' ? 'list' : 'grid';
  const cards = store.fields.map((f) => {
    const total = store.tasks.filter((t) => t.fieldId === f.id).length;
    const open = openCountIn(f.id);
    if (layout === 'list') {
      return `<div class="field-list-row">
        <a class="field-list-main" href="#/field/${f.id}">
          <span class="swatch" style="background:${esc(f.color || '#9aa3b2')}"></span>
          <span class="field-list-name">${fieldEmoji(f)}${esc(f.name)} ${ownMixMark(f)}</span>
          <span class="field-list-desc">${esc(f.description || '')}</span>
          <span class="field-list-count">${open} open</span>
        </a>
        <span class="field-list-actions">
          ${f.readOnly
            ? `<span class="small muted">View only · shared by ${esc(f.sharedBy || 'an account')}</span>`
            : `<button class="link-btn" data-action="edit-field" data-id="${f.id}">Edit</button>
          <button class="link-btn danger" data-action="delete-field" data-id="${f.id}">Delete</button>`}
        </span>
      </div>`;
    }
    const a = averagesFor(f.id);
    const metrics = [
      ['priority', 'Priority', a.priority.value],
      ['urgency', 'Urgency', a.urgency.value],
      ['value', 'Value', a.value.value],
      ['interest', 'Interest', a.interest.value],
      ['influence', 'Influence', a.influence.value],
      ['duration', 'Duration', a.duration.total === null ? null : formatDuration(a.duration.total)],
    ].filter(([, , v]) => v !== null && v !== undefined);
    const badges = metrics.length
      ? metrics.map(([key, label, v]) => {
          const level = typeof v === 'number' ? Math.max(0, Math.min(10, v)) : 0;
          const effect = key !== 'duration' ? ` energy-${key}` : '';
          return `<span class="metric-badge${effect}" style="--level:${level}"><span>${esc(label)}</span> <strong>${esc(String(v))}</strong></span>`;
        }).join('')
      : '<span class="small muted">No ratings yet</span>';
    return `<div class="field-card">
      <span class="field-card-bar" style="background:${esc(f.color || '#9aa3b2')}"></span>
      <div class="field-card-top">
        <a class="field-card-body" href="#/field/${f.id}">
          <span class="field-card-name">${fieldEmoji(f)}<span class="field-card-title">${esc(f.name)} ${ownMixMark(f)} ${f.readOnly ? '<span class="tag">View only</span>' : ''}</span></span>
          <span class="field-card-desc">${esc(f.description || 'No description')}</span>
          ${f.readOnly ? `<span class="small muted">Shared by ${esc(f.sharedBy || 'an account')}</span>` : ''}
        </a>
        <span class="field-card-tools">
          ${f.readOnly ? '' : `<button class="card-icon-btn" data-action="edit-field" data-id="${f.id}" title="Edit field" aria-label="Edit ${esc(f.name)}">${icon('pencil', 14)}</button>
          <button class="card-icon-btn danger" data-action="delete-field" data-id="${f.id}" title="Delete field" aria-label="Delete ${esc(f.name)}">${icon('trash', 14)}</button>`}
        </span>
      </div>
      <div class="field-card-foot">
        <span class="field-card-count">${open} open · ${total} total</span>
        <span class="metric-badges">${badges}</span>
      </div>
    </div>`;
  }).join('');

  return `
  <main class="main">
    <div class="page">
      <header class="page-head">
        <div>
          <h1 id="page-title" tabindex="-1">All fields</h1>
          <p class="sub">${store.fields.length} field${store.fields.length === 1 ? '' : 's'}. Open one to see its tasks.</p>
        </div>
        <div class="head-actions">
          <div class="inline" role="group" aria-label="View">
            <a class="icon-btn ${layout === 'grid' ? 'active' : ''}" href="#/fields?view=grid" aria-label="Card view" title="Card view"${layout === 'grid' ? ' aria-current="true"' : ''}>${icon('grid', 15)}</a>
            <a class="icon-btn ${layout === 'list' ? 'active' : ''}" href="#/fields?view=list" aria-label="List view" title="List view"${layout === 'list' ? ' aria-current="true"' : ''}>${icon('list', 15)}</a>
          </div>
          <button class="btn" data-action="ai-ask">${icon('sparkle', 14)} Ask AI</button>
          <button class="btn btn-primary" data-action="new-field">${icon('plus', 14)} New field</button>
        </div>
      </header>
      ${firstRunHtml()}
      <section class="today" aria-label="Today">
        <div class="today-head">
          <h2>Today</h2>
          <span class="small muted">The next work, the nearest dates and what is blocked.</span>
        </div>
        <div class="today-grid">${VIEWS.map(todayCard).join('')}</div>
      </section>
      <div class="fields-${layout}">${cards || '<p class="small muted">No fields yet. Create one to start.</p>'}</div>
    </div>
  </main>`;
}

/* ---------- graph ---------- */

export function graphPageHtml(view) {
  return `
  <main class="main">
    <div class="page">
      <header class="page-head">
        <div>
          <h1 id="page-title" tabindex="-1">Dependency graph</h1>
          <p class="sub">Each box is a field. An arrow points from a task to the tasks that wait for it. Click a task to open it.</p>
        </div>
      </header>
      <div class="inline" style="gap:8px;margin-bottom:12px">
        <button class="btn btn-sm" data-graph-zoom="out">−</button>
        <span class="small" id="graph-zoom-label">100%</span>
        <button class="btn btn-sm" data-graph-zoom="in">+</button>
        <button class="btn btn-sm" data-graph-zoom="reset">Reset</button>
        <span class="small muted" id="graph-gran-label"></span>
      </div>
      <div id="graph-root" style="overflow:hidden;border:1px solid var(--border);border-radius:12px;background:var(--surface);position:relative;height:70vh;min-height:400px;"></div>
    </div>
  </main>`;
}
