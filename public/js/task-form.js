import { icon, ATTRS } from './icons.js';
import {
  store, fieldOf, taskOf, stepsOf, notesOf, dependsOnOf, dependentsOf, blockedInfo,
  formatDateTime, formatDate, formatDuration, reminderInfo, api, HORIZONS, load,
} from './store.js';
import { esc, toast, openDialog } from './ui.js';
import { confirmAsync } from './dialogs.js';
import { captureTasks, offerStateUndo } from './undo.js';

export const form = {
  draft: null,
  baseline: '',
  ctx: null,
  dirty: false,
};

// Set while the form is bound, so a draft can repaint it without a reload.
let rerenderForm = null;

const pad = (n) => String(n).padStart(2, '0');
function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInput(value) {
  return value ? new Date(value).toISOString() : null;
}

function blankDraft(fieldId) {
  return {
    id: null,
    fieldId,
    title: '',
    description: '',
    urgency: null,
    value: null,
    interest: null,
    influence: null,
    goalHorizon: 'short_term',
    duration: null,
    durationSource: 'manual',
    dueLocal: '',
    repeatFrequency: 'none',
    repeatInterval: 1,
    reminderMode: 'off',
    reminderLocal: '',
    steps: [],
    dependsOn: [],
    seriesScope: 'one',
  };
}

function draftFromTask(task) {
  return {
    id: task.id,
    fieldId: task.fieldId,
    title: task.title,
    description: task.description || '',
    urgency: task.urgency,
    value: task.value,
    interest: task.interest,
    influence: task.influence,
    goalHorizon: task.goalHorizon,
    duration: task.duration,
    durationSource: task.durationSource,
    dueLocal: toLocalInput(task.dueAt),
    repeatFrequency: task.repeatFrequency,
    repeatInterval: task.repeatInterval,
    reminderMode: task.reminderMode === 'off' ? 'off' : task.reminderMode,
    reminderLocal: task.reminderMode === 'custom' ? toLocalInput(task.reminderAt) : '',
    steps: stepsOf(task.id).map((s) => ({ id: s.id, title: s.title, estimatedMinutes: s.estimatedMinutes, done: s.done })),
    dependsOn: dependsOnOf(task.id),
    seriesScope: 'one',
  };
}

const writableFields = () => store.fields.filter((f) => !f.readOnly);

export function startForm({ taskId, fieldId, from }) {
  const task = taskId ? taskOf(taskId) : null;
  const ownFieldId = fieldId && !fieldOf(fieldId)?.readOnly ? fieldId : writableFields()[0]?.id || null;
  form.draft = task ? draftFromTask(task) : blankDraft(ownFieldId);
  form.ctx = { taskId: taskId || null, from: from || 'field', returnFieldId: task ? task.fieldId : fieldId };
  form.baseline = JSON.stringify(form.draft);
  form.dirty = false;
}

export const formIsDirty = () => JSON.stringify(form.draft) !== form.baseline;

export function markClean() {
  form.baseline = JSON.stringify(form.draft);
  form.dirty = false;
}

/* ---------- pieces ---------- */

const card = (id, title, body, hint = '') => `
  <section class="score-card" id="${id}" aria-labelledby="${id}-h">
    <div style="display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid var(--border)">
      <h2 id="${id}-h" style="font-size:13.5px">${esc(title)}</h2>
      ${hint ? `<span class="small muted">${esc(hint)}</span>` : ''}
    </div>
    <div style="padding:12px">${body}</div>
  </section>`;

function scoreRow(attr) {
  const d = form.draft;
  const value = d[attr.key];
  const marks = [1, 2, 3, 4, 5].map((i) => {
    const point = i * 2;
    const filled = value !== null && value >= point;
    const half = value !== null && value === point - 1;
    return `<button type="button" class="${filled ? 'filled' : ''} ${half ? 'half' : ''}"
      data-score="${attr.key}" data-point="${point}" aria-label="${attr.label} ${point}"
      title="${attr.blurb.replace('1–10', String(point))}">${icon(attr.icon, 20, filled ? 2 : 1.6)}</button>`;
  }).join('');
  return `
  <div class="score-row">
    <span class="score-name">${icon(attr.icon, 14)} ${esc(attr.label)}</span>
    <div class="score-marks" role="group" aria-label="${esc(attr.label)}">${marks}</div>
    <button type="button" class="score-value" data-score="clear" data-attr="${attr.key}"
      style="border:0;background:none" title="Clear ${esc(attr.label.toLowerCase())}">
      ${value === null ? '<span class="muted">unset</span>' : `${value} <span class="muted">/ 10</span>`}
    </button>
  </div>`;
}

function stepsBlock() {
  const d = form.draft;
  const rows = d.steps.map((s, i) => `
    <div class="step ${s.done ? 'done' : ''}">
      <input type="checkbox" ${s.done ? 'checked' : ''} data-step-done="${i}" aria-label="Step done">
      <div class="step-title"><input type="text" value="${esc(s.title)}" data-step-title="${i}" placeholder="What happens in this step" aria-label="Step ${i + 1}"></div>
      <div><input type="number" min="0" step="5" value="${s.estimatedMinutes ?? ''}" data-step-minutes="${i}" placeholder="min" aria-label="Minutes for step ${i + 1}"></div>
      <button type="button" class="row-icon-btn" data-step-remove="${i}" aria-label="Remove step">${icon('x', 13)}</button>
    </div>`).join('');

  const sum = d.steps.reduce((s, x) => s + (Number(x.estimatedMinutes) || 0), 0);
  const missing = d.steps.filter((s) => s.estimatedMinutes === null || s.estimatedMinutes === '').length;

  return `
  <div class="stack">
    <div class="segmented" role="group" aria-label="How duration is set">
      <button type="button" data-effort="manual" aria-pressed="${d.durationSource === 'manual'}">Enter duration</button>
      <button type="button" data-effort="steps" aria-pressed="${d.durationSource === 'steps'}">Break into steps</button>
    </div>
    ${d.durationSource === 'manual'
      ? `<div class="field-row" style="max-width:220px">
           <label for="duration-input">Duration in minutes</label>
           <input id="duration-input" type="number" min="1" step="5" value="${d.duration ?? ''}" data-input="duration" placeholder="45">
           <span class="small muted">${d.duration ? esc(formatDuration(d.duration)) : 'No estimate yet'}</span>
         </div>`
      : `<div class="stack">
           ${rows}
           <div class="spread">
             <button type="button" class="btn btn-sm" data-step-add>${icon('plus', 13)} Add step</button>
             <span class="small muted">${d.steps.length ? `Total ${esc(formatDuration(sum))}` : 'No steps yet'}${missing ? ` · ${missing} step${missing === 1 ? '' : 's'} without an estimate` : ''}</span>
           </div>
         </div>`}
  </div>`;
}

function statusBlock() {
  const d = form.draft;
  return `
  <div class="stack">
    <div class="segmented" role="group" aria-label="Goal horizon">
      ${HORIZONS.map((h) => `<button type="button" data-horizon="${h.key}" aria-pressed="${d.goalHorizon === h.key}">${h.label}</button>`).join('')}
    </div>
    <p class="small muted" style="margin:0">Horizon is a bucket, not a magnitude: it is never part of a field average.</p>
    ${d.id ? `<button type="button" class="btn btn-sm" data-action="form-toggle-complete">
        ${icon(taskOf(d.id)?.completedAt ? 'refresh' : 'check', 13)}
        ${taskOf(d.id)?.completedAt ? 'Reopen task' : 'Mark complete'}
      </button>` : ''}
  </div>`;
}

function repeatsBlock() {
  const d = form.draft;
  return `
  <div class="two-col">
    <div class="field-row">
      <label for="repeat-frequency">Repeats</label>
      <select id="repeat-frequency" data-input="repeatFrequency">
        ${[['none', 'Never'], ['daily', 'Daily'], ['weekly', 'Weekly'], ['monthly', 'Monthly']]
    .map(([v, l]) => `<option value="${v}" ${d.repeatFrequency === v ? 'selected' : ''}>${l}</option>`).join('')}
      </select>
    </div>
    <div class="field-row">
      <label for="repeat-interval">Every</label>
      <input id="repeat-interval" type="number" min="1" value="${d.repeatInterval}" data-input="repeatInterval"
             ${d.repeatFrequency === 'none' ? 'disabled' : ''}>
    </div>
  </div>
  ${d.repeatFrequency !== 'none' ? `<p class="small muted" style="margin:0">Completing this task creates the next occurrence, due ${esc(formatDateTime(nextDue()))}. Skipping closes this occurrence without creating the next one.</p>` : ''}
  ${d.id && d.repeatFrequency !== 'none' ? `
    <div class="field-row">
      <label for="series-scope">Apply changes to</label>
      <select id="series-scope" data-input="seriesScope">
        <option value="one" ${d.seriesScope === 'one' ? 'selected' : ''}>This occurrence only</option>
        <option value="series" ${d.seriesScope === 'series' ? 'selected' : ''}>Whole series (all occurrences)</option>
      </select>
    </div>
    <p class="small muted" style="margin:0">"Whole series" updates every occurrence. Due dates and completion stay per occurrence.</p>` : ''}
  ${d.id && d.repeatFrequency !== 'none' && !taskOf(d.id)?.completedAt
    ? `<div class="spread">
         <span class="small muted">This occurrence can be skipped instead of completed.</span>
         <button type="button" class="btn btn-sm" data-action="form-skip">${icon('calendar', 13)} Skip this occurrence</button>
       </div>`
    : ''}
  ${d.id && taskOf(d.id)?.resumeDueAt
    ? `<div class="banner warn" style="display:block">
         <p style="margin:0 0 6px">Series paused. The next occurrence was held back and would fall on
         <strong>${esc(formatDateTime(taskOf(d.id).resumeDueAt))}</strong>.</p>
         <button type="button" class="btn btn-sm" data-action="form-resume">${icon('refresh', 13)} Resume series</button>
       </div>`
    : ''}`;
}

function nextDue() {
  const d = form.draft;
  const base = d.dueLocal ? new Date(d.dueLocal) : new Date();
  const n = Math.max(1, Number(d.repeatInterval) || 1);
  if (d.repeatFrequency === 'daily') base.setDate(base.getDate() + n);
  if (d.repeatFrequency === 'weekly') base.setDate(base.getDate() + 7 * n);
  if (d.repeatFrequency === 'monthly') base.setMonth(base.getMonth() + n);
  return base.toISOString();
}

function reminderBlock() {
  const d = form.draft;
  const hasDue = !!d.dueLocal;
  const options = [
    ['off', 'No reminder'],
    ...(hasDue ? [['due_time', 'At the due time'], ['before_1h', '1 hour before'], ['before_1d', '1 day before']] : []),
    ['custom', 'Custom moment'],
  ];
  const mode = d.reminderMode === 'off' ? 'off' : d.reminderMode;
  const resolved = reminderResolved();
  return `
  <div class="stack">
    <div class="field-row">
      <label for="reminder-mode">Reminder</label>
      <select id="reminder-mode" data-input="reminderMode">
        ${options.map(([v, l]) => `<option value="${v}" ${mode === v ? 'selected' : ''}>${l}${resolvedLabel(v) ? ` · ${resolvedLabel(v)}` : ''}</option>`).join('')}
      </select>
    </div>
    ${mode === 'custom' ? `<div class="field-row" style="max-width:260px">
        <label for="reminder-at">Custom moment</label>
        <input id="reminder-at" type="datetime-local" value="${esc(d.reminderLocal)}" data-input="reminderLocal">
      </div>` : ''}
    <div class="banner ${resolved && resolved.fired ? 'warn' : ''}">
      ${icon('bell', 14)}
      <span>${mode === 'off' ? 'No nudge will fire for this task.' : resolved ? `${resolved.fired ? 'Fired' : 'Fires'} ${esc(formatDateTime(resolved.at))}${resolved.fired ? ' — snooze it or complete the task to clear it.' : '.'}` : 'Pick a moment, or set a due date first: the relative options need one.'}</span>
    </div>
    ${!hasDue && mode !== 'custom' && mode !== 'off' ? `<p class="small muted" style="margin:0">Relative reminders need a due date, so this one will not fire until there is one.</p>` : ''}
    ${d.id && resolved && resolved.fired && !taskOf(d.id)?.completedAt
    ? `<div><button type="button" class="btn btn-sm" data-action="snooze-reminder">${icon('clock', 13)} Snooze 10 minutes</button></div>`
    : ''}
  </div>`;
}

function resolvedLabel(mode) {
  const d = form.draft;
  if (!d.dueLocal || mode === 'custom' || mode === 'off') return '';
  const base = new Date(d.dueLocal).getTime();
  const at = mode === 'due_time' ? base : mode === 'before_1h' ? base - 3600000 : base - 86400000;
  return formatDateTime(new Date(at).toISOString());
}

function reminderResolved() {
  const d = form.draft;
  if (d.reminderMode === 'off') return null;
  if (d.reminderMode === 'custom') {
    if (!d.reminderLocal) return null;
    const at = new Date(d.reminderLocal);
    return { at, fired: at.getTime() <= Date.now() };
  }
  if (!d.dueLocal) return null;
  const base = new Date(d.dueLocal).getTime();
  const at = d.reminderMode === 'due_time' ? base : d.reminderMode === 'before_1h' ? base - 3600000 : base - 86400000;
  return { at, fired: at <= Date.now() };
}

function depsBlock() {
  const d = form.draft;
  const blockers = d.dependsOn.map(taskOf).filter(Boolean);
  const { blocked } = blockers.length
    ? { blocked: blockers.some((t) => !t.completedAt) }
    : { blocked: false };
  const dependents = d.id ? dependentsOf(d.id).map(taskOf).filter(Boolean) : [];
  const taskNode = `<div style="border:2px solid var(--accent);border-radius:9px;padding:7px 10px;background:var(--accent-soft);font-weight:600">${esc(d.title || 'This task')}</div>`;
  const blockerNodes = blockers.map((t) => {
    const f = fieldOf(t.fieldId);
    return `<div class="spread" style="border:1px solid var(--border);border-radius:9px;padding:7px 10px">
        <span class="inline"><span class="swatch" style="background:${esc(f?.color || '#9aa3b2')}"></span>
          ${esc(t.title)} ${t.completedAt ? '<span class="small muted">(done)</span>' : ''}</span>
        <button type="button" class="row-icon-btn" data-dep-remove="${t.id}" aria-label="Remove dependency">${icon('x', 13)}</button>
      </div>`;
  }).join('');
  const dependentNodes = dependents.map((t) => {
    const f = fieldOf(t.fieldId);
    return `<div class="spread" style="border:1px solid var(--border);border-radius:9px;padding:7px 10px">
        <span class="inline"><span class="swatch" style="background:${esc(f?.color || '#9aa3b2')}"></span>${esc(t.title)} ${t.completedAt ? '<span class="small muted">(done)</span>' : ''}</span>
      </div>`;
  }).join('');
  return `
  <div class="stack">
    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
      <div class="stack" style="gap:6px;min-width:120px">
        ${blockerNodes || '<p class="small muted" style="margin:0">Nothing blocks this task.</p>'}
      </div>
      ${blockers.length ? '<span class="small muted">→</span>' : ''}
      ${taskNode}
      ${dependents.length ? '<span class="small muted">→</span>' : ''}
      <div class="stack" style="gap:6px;min-width:120px">
        ${dependentNodes || '<p class="small muted" style="margin:0">Nothing waits on this.</p>'}
      </div>
    </div>
    <div class="inline">
      <button type="button" class="btn btn-sm" data-action="add-dependency">${icon('plus', 13)} Add dependency…</button>
      ${blocked ? `<span class="badge" style="background:var(--warn-soft);color:var(--warn)">${icon('lock', 11)} blocked</span>` : ''}
      ${dependents.length ? `<span class="small muted">${dependents.length} task${dependents.length === 1 ? '' : 's'} wait on this one</span>` : ''}
    </div>
  </div>`;
}

function notesBlock() {
  const d = form.draft;
  if (!d.id) return '<p class="small muted" style="margin:0">Save the task first, then notes can be captured against it.</p>';
  const notes = notesOf(d.id);
  return `
  <div class="stack">
    <div class="field-row">
      <label for="note-input">New note</label>
      <textarea id="note-input" placeholder="A thought that is not work yet"></textarea>
      <div style="display:flex;gap:6px"><button type="button" class="btn btn-sm" data-action="add-note">Add note</button><button type="button" class="btn btn-sm" data-action="ai-ask-note">${icon('sparkle', 13)} Ask AI</button></div>
    </div>
    ${notes.length ? notes.map((n) => `
      <div class="note">
        <div class="note-body">${esc(n.body)}</div>
        <div class="note-meta">
          <span>${esc(formatDate(n.createdAt))}</span>
          ${n.promotedTaskId ? `<span class="note-promoted">Became a task</span>` : ''}
          ${n.promotedStepId ? `<span class="note-promoted">Became a step</span>` : ''}
          ${n.refinedAt ? '<span>Applied to the task</span>' : ''}
          <span class="grow"></span>
          <button class="chip-clear" data-note-promote="${n.id}" data-mode="make-task">Make task</button>
          <button class="chip-clear" data-note-promote="${n.id}" data-mode="make-step">Make step</button>
          <button class="chip-clear" data-note-promote="${n.id}" data-mode="refine">Refine</button>
          <button class="chip-clear" data-note-delete="${n.id}">Delete</button>
        </div>
      </div>`).join('') : '<p class="small muted" style="margin:0">No notes yet.</p>'}
  </div>`;
}

/* ---------- page ---------- */

export function taskFormHtml(nav) {
  const d = form.draft;
  const field = fieldOf(d.fieldId);
  const fromAll = form.ctx?.from === 'all';
  const editing = !!d.id;
  const title = editing ? (taskOf(d.id)?.title || d.title) : 'New task';

  return `
  <main class="main" id="form-root">
    <div class="page">
      <p class="crumbs">
        ${fromAll
    ? `<a href="#/all" data-action="crumb-back">All tasks</a>`
    : `<a href="#/field/${esc(field?.id || '')}" data-action="crumb-back">${esc(field?.name || 'Field')}</a>`}
        <span aria-hidden="true">›</span><span>${esc(editing ? title : 'New task')}</span>
      </p>
      <header class="page-head">
        <div>
          <h1 id="page-title" tabindex="-1">${esc(editing ? title : 'New task')}</h1>
        </div>
        <div class="head-actions">
          <button class="btn" data-action="ai-draft">${icon('sparkle', 14)} Draft with AI</button>
          <button class="btn" data-action="ai-ask-task">${icon('sparkle', 14)} Ask AI</button>
          <button class="btn" data-action="cancel-form">Cancel</button>
          <button class="btn btn-primary" data-action="save-task" ${d.title.trim() ? '' : 'disabled'}>Save task</button>
        </div>
      </header>

      <div id="form-body" class="stack" style="gap:14px">
        ${card('form-task', 'Task', `
          <div class="stack">
            <div class="field-row">
              <label for="title-input">Title</label>
              <input id="title-input" type="text" value="${esc(d.title)}" data-input="title" placeholder="What needs doing" autofocus>
            </div>
            <div class="field-row">
              <label for="desc-input">Description</label>
              <textarea id="desc-input" data-input="description" placeholder="Optional, but it is searched">${esc(d.description)}</textarea>
            </div>
            <div class="two-col">
              <div class="field-row">
                <label for="field-select">Field</label>
                <select id="field-select" data-input="fieldId">
                  ${writableFields().map((f) => `<option value="${f.id}" ${f.id === d.fieldId ? 'selected' : ''}>${f.emoji ? `${f.emoji} ` : ''}${esc(f.name)}</option>`).join('')}
                </select>
              </div>
              <div class="field-row">
                <label for="due-input">Due date</label>
                <input id="due-input" type="datetime-local" value="${esc(d.dueLocal)}" data-input="dueLocal">
              </div>
            </div>
          </div>`)}

        ${card('form-scores', 'Scores', ATTRS.map(scoreRow).join(''), 'click a mark for 2× its position, click again for the odd value')}

        ${card('form-effort', 'Effort', stepsBlock())}

        ${card('form-status', 'Status', statusBlock())}

        ${card('form-repeats', 'Repeats', repeatsBlock())}

        ${card('form-reminder', 'Reminder', reminderBlock())}

        ${card('form-deps', 'Blocked by', depsBlock())}

        ${card('form-notes', 'Notes', notesBlock())}
      </div>
    </div>
  </main>`;
}

/* ---------- behaviour ---------- */

export function bindForm(root, { rerender, nav }) {
  rerenderForm = rerender;
  const body = () => root.querySelector('#form-body');
  const repaint = () => {
    const scroll = window.scrollY;
    body().innerHTML = `
      ${card('form-task', 'Task', bodyTask())}
      ${card('form-scores', 'Scores', ATTRS.map(scoreRow).join(''), 'click a mark for 2× its position, click again for the odd value')}
      ${card('form-effort', 'Effort', stepsBlock())}
      ${card('form-status', 'Status', statusBlock())}
      ${card('form-repeats', 'Repeats', repeatsBlock())}
      ${card('form-reminder', 'Reminder', reminderBlock())}
      ${card('form-deps', 'Blocked by', depsBlock())}
      ${card('form-notes', 'Notes', notesBlock())}`;
    window.scrollTo(0, scroll);
    syncSave();
  };

  function bodyTask() {
    const d = form.draft;
    const editing = !!d.id;
    return `
      <div class="stack">
        <div class="field-row">
          <label for="title-input">Title</label>
          <input id="title-input" type="text" value="${esc(d.title)}" data-input="title" placeholder="What needs doing">
        </div>
        <div class="field-row">
          <label for="desc-input">Description</label>
          <textarea id="desc-input" data-input="description" placeholder="Optional, but it is searched">${esc(d.description)}</textarea>
        </div>
        <div class="two-col">
          <div class="field-row">
            <label for="field-select">Field</label>
            <select id="field-select" data-input="fieldId">
              ${writableFields().map((f) => `<option value="${f.id}" ${f.id === d.fieldId ? 'selected' : ''}>${esc(f.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field-row">
            <label for="due-input">Due date</label>
            <input id="due-input" type="datetime-local" value="${esc(d.dueLocal)}" data-input="dueLocal">
          </div>
        </div>
      </div>`;
  }

  function syncSave() {
    const btn = root.querySelector('[data-action="save-task"]');
    if (btn) btn.disabled = !form.draft.title.trim();
  }

  const onInput = (ev) => {
    const key = ev.target.dataset.input;
    if (!key) return;
    const d = form.draft;
    if (key === 'repeatInterval' || key === 'duration') {
      d[key] = ev.target.value === '' ? null : Number(ev.target.value);
    } else if (key === 'reminderMode') {
      d.reminderMode = ev.target.value;
      repaint();
      return;
    } else if (key === 'repeatFrequency') {
      d.repeatFrequency = ev.target.value;
      repaint();
      return;
    } else {
      d[key] = ev.target.value;
    }
    syncSave();
  };

  const onClick = async (ev) => {
    const el = ev.target.closest('[data-score], [data-effort], [data-horizon], [data-step-add], [data-step-remove], [data-dep-remove], [data-action], [data-note-promote], [data-note-delete]');
    if (!el) return;

    if (el.dataset.score === 'clear') {
      form.draft[el.dataset.attr] = null;
      repaint();
      return;
    }
    if (el.dataset.score) {
      const point = Number(el.dataset.point);
      const key = el.dataset.score;
      const current = form.draft[key];
      form.draft[key] = current === point ? point - 1 : point;
      repaint();
      return;
    }
    if (el.dataset.effort) {
      const d = form.draft;
      if (el.dataset.effort === 'steps' && d.durationSource === 'manual') {
        d.durationSource = 'steps';
        if (d.duration && !d.steps.length) {
          d.steps = [{ id: null, title: '', estimatedMinutes: d.duration, done: false }];
        }
      } else if (el.dataset.effort === 'manual') {
        d.durationSource = 'manual';
        if (d.duration === null) {
          d.duration = d.steps.reduce((s, x) => s + (Number(x.estimatedMinutes) || 0), 0) || null;
        }
      }
      repaint();
      return;
    }
    if (el.dataset.horizon) {
      form.draft.goalHorizon = el.dataset.horizon;
      repaint();
      return;
    }
    if (el.hasAttribute('data-step-add')) {
      form.draft.steps.push({ id: null, title: '', estimatedMinutes: null, done: false });
      form.draft.durationSource = 'steps';
      repaint();
      return;
    }
    if (el.dataset.stepRemove !== undefined) {
      form.draft.steps.splice(Number(el.dataset.stepRemove), 1);
      repaint();
      return;
    }
    if (el.dataset.depRemove) {
      form.draft.dependsOn = form.draft.dependsOn.filter((id) => id !== el.dataset.depRemove);
      repaint();
      return;
    }
    if (el.dataset.notePromote) {
      try {
        await api.promoteNote(el.dataset.notePromote, el.dataset.mode);
        toast(el.dataset.mode === 'make-task' ? 'Note turned into a task in this field'
          : el.dataset.mode === 'make-step' ? 'Note turned into a step' : 'Note applied to the task');
        rerender();
      } catch (err) { toast(err.message); }
      return;
    }
    if (el.dataset.noteDelete) {
      await api.deleteNote(el.dataset.noteDelete);
      rerender();
      return;
    }

    switch (el.dataset.action) {
      case 'form-toggle-complete': {
        const t = taskOf(form.draft.id);
        const snap = captureTasks([t.id]);
        if (t.completedAt) {
          await api.reopenTask(t.id);
          rerender();
          offerStateUndo('Task reopened', snap, [], () => rerender());
          break;
        }
        const waiting = dependentsOf(t.id).map(taskOf).filter((x) => x && !x.completedAt);
        if (waiting.length) {
          const ok = await confirmAsync({
            title: 'Complete this task?',
            body: `${waiting.length} open task${waiting.length === 1 ? '' : 's'} still wait${waiting.length === 1 ? 's' : ''} on it: ${esc(waiting.map((x) => x.title).join(', '))}. They stay blocked until each is done.`,
            confirmLabel: 'Complete anyway',
          });
          if (!ok) break;
        }
        const out = await api.completeTask(t.id);
        rerender();
        offerStateUndo('Task completed', snap, out.created || [], () => rerender());
        break;
      }
      case 'form-skip': {
        if (formIsDirty()) {
          const ok = await confirmAsync({
            title: 'Skip this occurrence?',
            body: 'This closes the occurrence and drops the edits still unsaved on this form. No next occurrence is created.',
            confirmLabel: 'Skip occurrence',
          });
          if (!ok) return;
        }
        const fieldId = form.draft.fieldId;
        const snap = captureTasks([form.draft.id]);
        const out = await api.completeTask(form.draft.id, { skip: true });
        markClean();
        if (nav.afterTaskDone) nav.afterTaskDone(fieldId);
        else rerender();
        offerStateUndo('Occurrence skipped', snap, out.created || [], () => { if (nav.afterTaskDone) nav.afterTaskDone(fieldId); else rerender(); });
        break;
      }
      case 'form-resume': {
        const snap = captureTasks([form.draft.id]);
        try {
          const out = await api.resumeSeries(form.draft.id);
          rerender();
          offerStateUndo('Next occurrence created', snap, out.created || [], () => rerender());
        } catch (err) {
          toast(err.message);
          rerender();
        }
        break;
      }
      case 'snooze-reminder': {
        await api.snooze(form.draft.id);
        const fresh = taskOf(form.draft.id);
        if (fresh) {
          form.draft.reminderLocal = toLocalInput(fresh.reminderAt);
          form.baseline = JSON.stringify(form.draft);
        }
        toast('Reminder pushed back 10 minutes');
        repaint();
        break;
      }
      case 'add-dependency':
        nav.openDependencyPicker(form.draft.id, form.draft.dependsOn, (ids) => {
          form.draft.dependsOn = ids;
          repaint();
        });
        break;
      case 'add-note': {
        const input = root.querySelector('#note-input');
        if (!input.value.trim()) return;
        await api.addNote(form.draft.id, input.value.trim());
        rerender();
        break;
      }
      default:
        break;
    }
  };

  const onChange = (ev) => {
    if (ev.target.dataset.stepTitle !== undefined) {
      form.draft.steps[Number(ev.target.dataset.stepTitle)].title = ev.target.value;
    } else if (ev.target.dataset.stepMinutes !== undefined) {
      const i = Number(ev.target.dataset.stepMinutes);
      form.draft.steps[i].estimatedMinutes = ev.target.value === '' ? null : Number(ev.target.value);
    } else if (ev.target.dataset.input) {
      onInput(ev);
    }
  };
  const onStepDone = (ev) => {
    if (ev.target.dataset.stepDone === undefined) return;
    const i = Number(ev.target.dataset.stepDone);
    form.draft.steps[i].done = ev.target.checked;
  };

  root.addEventListener('input', onInput);
  root.addEventListener('change', onChange);
  root.addEventListener('click', onClick);
  root.addEventListener('change', onStepDone);
  return () => {
    root.removeEventListener('input', onInput);
    root.removeEventListener('change', onChange);
    root.removeEventListener('click', onClick);
    root.removeEventListener('change', onStepDone);
  };
}

export function formPayload() {
  const d = form.draft;
  return {
    fieldId: d.fieldId,
    title: d.title.trim(),
    description: d.description || null,
    urgency: d.urgency,
    value: d.value,
    interest: d.interest,
    influence: d.influence,
    goalHorizon: d.goalHorizon,
    dueAt: fromLocalInput(d.dueLocal),
    repeatFrequency: d.repeatFrequency,
    repeatInterval: Number(d.repeatInterval) || 1,
    reminderMode: d.reminderMode,
    reminderAt: d.reminderMode === 'custom' ? fromLocalInput(d.reminderLocal) : null,
    duration: d.durationSource === 'manual' ? (d.duration ?? null) : undefined,
    steps: d.durationSource === 'steps'
      ? d.steps.filter((s) => s.title.trim()).map((s) => ({ id: s.id, title: s.title, estimatedMinutes: s.estimatedMinutes, done: s.done }))
      : [],
    dependsOn: d.dependsOn,
    seriesScope: (d.id && d.repeatFrequency !== 'none') ? d.seriesScope : undefined,
  };
}

export async function saveForm(nav) {
  const payload = formPayload();
  if (!payload.title) { toast('A task needs a title'); return; }
  if (form.draft.id && form.draft.seriesScope === 'series') {
    const ok = await confirmAsync({
      title: 'Update whole series?',
      body: 'This changes every occurrence of this recurring task. Due dates and completion stay per occurrence.',
      confirmLabel: 'Update series',
    });
    if (!ok) return;
  }
  try {
    const out = form.draft.id ? await api.updateTask(form.draft.id, payload) : await api.createTask(payload);
    markClean();
    nav.afterSave(form.draft.id, form.draft.fieldId, form.ctx);
    if (out?.conflict) toast(out.replaced
      ? 'Your data was replaced on another device. The change from this device was dropped.'
      : out.deleted
        ? 'Another device deleted this task. The change from this device was dropped.'
        : 'Another device changed this task. The newer version was kept.', { important: true });
    else if (out?.rejected) toast('That change was not saved. Open Settings → Sync for details.', { important: true });
    else if (out?.queued) toast('Saved on this device. It will sync when the connection returns.', { important: true });
  } catch (err) {
    toast(err.message);
  }
}

/**
 * Puts the approved parts of a draft into the open form. The person chose them in
 * the preview and still presses Save task, so a draft never writes to the server.
 */
export function applyAiDraft(patch) {
  const d = form.draft;
  if (!d || !patch) return;
  if (patch.title) d.title = patch.title;
  if (patch.description) d.description = patch.description;
  for (const key of ['urgency', 'value', 'interest', 'influence']) {
    if (patch[key] !== null && patch[key] !== undefined) d[key] = patch[key];
  }
  if (patch.goalHorizon) d.goalHorizon = patch.goalHorizon;
  if (patch.steps?.length) {
    d.steps = patch.steps.map((title) => ({ id: null, title, estimatedMinutes: null, done: false }));
    d.durationSource = 'steps';
  } else if (patch.duration) {
    d.duration = patch.duration;
    d.durationSource = 'manual';
  }
  if (patch.dueAt) d.dueLocal = toLocalInput(patch.dueAt);
  if (patch.reminderMode) d.reminderMode = patch.reminderMode;
  if (Array.isArray(patch.dependsOn)) d.dependsOn = patch.dependsOn;
  if (rerenderForm) rerenderForm();
  // The repaint rebuilds the note box, so its text goes in after it.
  if (patch.note) {
    const box = document.getElementById('note-input');
    if (box) box.value = patch.note;
  }
}

export function confirmDiscard(onDiscard) {
  if (!formIsDirty()) { onDiscard(); return; }
  openDialog({
    title: 'Discard your edits?',
    sub: 'This task has unsaved changes. Leaving now drops them.',
    body: '<p class="small muted" style="margin:0">The form never saves silently and never drops edits without saying so.</p>',
    footer: `
      <span class="grow"></span>
      <button class="btn" data-dialog-close>Keep editing</button>
      <button class="btn btn-danger" data-confirm-discard>Discard changes</button>`,
    onMount(el, close) {
      el.querySelector('[data-confirm-discard]').addEventListener('click', () => { close('discard'); onDiscard(); });
    },
  });
}
