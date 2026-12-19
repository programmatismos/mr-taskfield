import {
  store, load, aiApi, fieldOf, taskOf, stepsOf, notesOf, openTasks, dependsOnOf, dependentsOf, isOpen, blockedInfo,
  formatDateTime, formatDuration, HORIZONS,
} from './store.js';
import { esc, toast, openDialog } from './ui.js';
import { icon, ATTRS } from './icons.js';
import { form, applyAiDraft } from './task-form.js';

const PLACEHOLDER = 'Optional: say what matters. For example: ring the plumber about the leak, half an hour, urgent, before Thursday';
const REMINDER_LABELS = {
  off: 'No reminder',
  due_time: 'At the due time',
  before_1h: '1 hour before',
  before_1d: '1 day before',
};

const short = (value, max = 240) => {
  const text = String(value ?? '').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** Add the new text under the old one when the person chose that, otherwise replace it. */
const merge = (current, next, mode) => (mode === 'add' && String(current ?? '').trim()
  ? `${String(current).trim()}\n\n${String(next).trim()}`
  : next);

/** Open tasks that could block this one; this task and its current blockers are left out. */
function dependencyCandidates(currentId, fieldId) {
  const taken = new Set(currentId ? dependsOnOf(currentId) : []);
  return openTasks()
    .filter((t) => t.id !== currentId && !taken.has(t.id))
    .sort((a, b) => (a.fieldId === fieldId ? 0 : 1) - (b.fieldId === fieldId ? 0 : 1) || a.title.localeCompare(b.title))
    .slice(0, 40)
    .map((t) => ({ id: t.id, title: t.title, field: fieldOf(t.fieldId)?.name || '' }));
}

const horizonLabel = (key) => HORIZONS.find((h) => h.key === key)?.label || key;

/* ---------- preview pieces ---------- */

function partRow(part, label, body) {
  const id = `ai-part-${part}`;
  return `
    <div class="ai-part">
      <input type="checkbox" id="${esc(id)}" data-part="${esc(part)}" checked>
      <div class="ai-part-body">
        <label class="small" for="${esc(id)}">${esc(label)}</label>
        ${body}
      </div>
    </div>`;
}

/** Replace or add, only when there is already text to decide about. */
function modeHtml(part, current) {
  if (!String(current ?? '').trim()) return '';
  return `
    <div class="ai-mode">
      <label class="small"><input type="radio" name="mode-${part}" value="replace" checked> Replace it</label>
      <label class="small"><input type="radio" name="mode-${part}" value="add"> Add below it</label>
    </div>`;
}

function previewHtml(kind, draft, state) {
  if (kind === 'dependencies') {
    const rows = draft.dependsOn.map((id) => {
      const candidate = state.candidates.find((c) => c.id === id);
      return partRow(`dep-${id}`, candidate?.title || 'Task',
        `<p class="small muted" style="margin:0">${esc(candidate?.field || '')}</p>`);
    }).join('');
    return `
      <p class="small muted" style="margin:0 0 8px">Tick the blockers to add and press Apply chosen.</p>
      <div class="ai-parts">${rows || '<p class="small muted" style="margin:0">The model found no blocking task.</p>'}</div>
      ${draft.reason ? `<p class="small muted" style="margin:8px 0 0">${esc(draft.reason)}</p>` : ''}`;
  }

  if (kind === 'note') {
    return `
      <div class="ai-parts">
        ${partRow('note', 'Note', `
          <p class="small" style="margin:0">${esc(short(draft.note, 400))}</p>
          ${modeHtml('note', state.noteText)}`)}
      </div>`;
  }

  const rows = [];
  if (draft.title && draft.title !== state.title) {
    rows.push(partRow('title', 'Title', `<p class="small" style="margin:0">${esc(draft.title)}</p>`));
  }
  if (draft.description && draft.description !== state.description) {
    rows.push(partRow('description', 'Description', `
      <p class="small" style="margin:0">${esc(short(draft.description))}</p>
      ${modeHtml('description', state.description)}`));
  }
  const scores = ATTRS.map((a) => (draft[a.key] ? `${a.label} ${draft[a.key]}` : '')).filter(Boolean);
  if (scores.length) {
    rows.push(partRow('scores', 'Scores', `<p class="small" style="margin:0">${esc(scores.join(' · '))}</p>`));
  }
  if (draft.goalHorizon) {
    rows.push(partRow('horizon', 'Horizon', `<p class="small" style="margin:0">${esc(horizonLabel(draft.goalHorizon))}</p>`));
  }
  if (draft.steps?.length) {
    rows.push(partRow('effort', 'Steps', `<p class="small" style="margin:0">${esc(draft.steps.join(' · '))}</p>`));
  } else if (draft.duration) {
    rows.push(partRow('effort', 'Duration', `<p class="small" style="margin:0">${esc(formatDuration(draft.duration))}</p>`));
  }
  if (draft.dueAt) {
    rows.push(partRow('due', 'Due date', `<p class="small" style="margin:0">${esc(formatDateTime(draft.dueAt))}</p>`));
  }
  if (draft.reminderMode) {
    rows.push(partRow('reminder', 'Reminder',
      `<p class="small" style="margin:0">${esc(REMINDER_LABELS[draft.reminderMode] || draft.reminderMode)}</p>`));
  }
  return `
    <p class="small muted" style="margin:0 0 8px">Tick what to keep. Nothing changes until you press Apply chosen.</p>
    <div class="ai-parts">${rows.join('') || '<p class="small muted" style="margin:0">The model returned nothing to apply.</p>'}</div>`;
}

/* ---------- draft dialog ---------- */

/**
 * Asks the provider for a draft and shows it for approval. Only the parts the
 * person ticks reach the form, and the form still needs Save task, so nothing
 * here writes to the server.
 */
export function openAiDraft({ providerName, savedTask }) {
  const d = form.draft;
  if (!d) return;

  const candidates = dependencyCandidates(d.id, d.fieldId);
  const noteBox = () => document.getElementById('note-input');
  const state = {
    title: d.title.trim(),
    description: d.description || '',
    noteText: noteBox()?.value || '',
    candidates,
  };

  const kinds = [
    ['task', 'Task details'],
    ['goal', 'Goal'],
    ['reminder', 'Reminder'],
    ...(savedTask ? [['note', 'Note on this task']] : []),
    ...(candidates.length ? [['dependencies', 'Blocking tasks']] : []),
  ];

  openDialog({
    title: 'Draft with AI',
    sub: 'Your key, your provider. Only your request and the task on screen are sent.',
    wide: true,
    body: `
      <div class="stack" style="gap:10px">
        <div id="ai-form" class="stack" style="gap:10px">
          <div class="field-row">
            <label for="ai-kind">What to draft</label>
            <select id="ai-kind">${kinds.map(([id, label]) => `<option value="${id}">${esc(label)}</option>`).join('')}</select>
          </div>
          <div class="field-row">
            <label for="ai-prompt">Your request (optional)</label>
            <textarea id="ai-prompt" placeholder="${esc(PLACEHOLDER)}"></textarea>
          </div>
          <p class="small muted" style="margin:0">A title is enough: with no request, the model works from the title and description on the form. It uses your primary key (${esc(providerName)}); change that in Settings → AI keys.</p>
        </div>
        <div id="ai-preview" hidden></div>
        <p class="small warn" id="ai-error" hidden style="margin:0"></p>
      </div>`,
    footer: `
      <span class="grow"></span>
      <button class="btn" data-ai-back hidden>Back</button>
      <button class="btn" data-dialog-close>Cancel</button>
      <button class="btn btn-primary" data-ai-run>Draft</button>
      <button class="btn btn-primary" data-ai-apply hidden>Apply chosen</button>`,
    onMount(el, close) {
      const formBox = el.querySelector('#ai-form');
      const preview = el.querySelector('#ai-preview');
      const error = el.querySelector('#ai-error');
      const promptBox = el.querySelector('#ai-prompt');
      const runBtn = el.querySelector('[data-ai-run]');
      const backBtn = el.querySelector('[data-ai-back]');
      const applyBtn = el.querySelector('[data-ai-apply]');
      let out = null;
      promptBox.focus();

      const showError = (message) => {
        error.textContent = message;
        error.hidden = !message;
      };
      const showForm = () => {
        out = null;
        preview.innerHTML = '';
        preview.hidden = true;
        formBox.hidden = false;
        runBtn.hidden = false;
        backBtn.hidden = true;
        applyBtn.hidden = true;
        showError('');
      };

      runBtn.addEventListener('click', async () => {
        const kind = el.querySelector('#ai-kind').value;
        const prompt = promptBox.value.trim();
        showError('');
        if (!prompt && !state.title) {
          showError('Type a request, or give the task a title first');
          promptBox.focus();
          return;
        }
        runBtn.disabled = true;
        runBtn.textContent = 'Drafting…';
        try {
          const body = {
            kind,
            prompt,
            context: { title: state.title, description: state.description, field: fieldOf(d.fieldId)?.name || '' },
          };
          if (kind === 'dependencies') body.candidates = candidates;
          const result = await aiApi.draft(body);
          out = { kind, payload: result.draft };
          preview.innerHTML = previewHtml(kind, result.draft, state);
          preview.hidden = false;
          formBox.hidden = true;
          runBtn.hidden = true;
          backBtn.hidden = false;
          applyBtn.hidden = false;
        } catch (err) {
          showError(err.message);
        } finally {
          runBtn.disabled = false;
          runBtn.textContent = 'Draft';
          if (out) runBtn.hidden = true;
        }
      });

      backBtn.addEventListener('click', showForm);

      applyBtn.addEventListener('click', () => {
        if (!out) return;
        const { kind, payload } = out;
        const checked = (part) => !!preview.querySelector(`[data-part="${part}"]`)?.checked;
        const mode = (part) => preview.querySelector(`input[name="mode-${part}"]:checked`)?.value || 'replace';
        const patch = {};

        if (kind === 'dependencies') {
          const add = [...preview.querySelectorAll('[data-part^="dep-"]:checked')]
            .map((box) => box.dataset.part.slice(4));
          if (!add.length) { showError('Choose at least one task, or cancel.'); return; }
          patch.dependsOn = [...new Set([...(form.draft?.dependsOn || []), ...add])];
        } else if (kind === 'note') {
          if (!checked('note')) { showError('Tick the note to apply it, or cancel.'); return; }
          patch.note = merge(state.noteText, payload.note, mode('note'));
        } else {
          if (checked('title') && payload.title) patch.title = payload.title;
          if (checked('description') && payload.description) {
            patch.description = merge(state.description, payload.description, mode('description'));
          }
          if (checked('scores')) {
            for (const attr of ATTRS) if (payload[attr.key]) patch[attr.key] = payload[attr.key];
          }
          if (checked('horizon') && payload.goalHorizon) patch.goalHorizon = payload.goalHorizon;
          if (checked('effort')) {
            if (payload.steps?.length) patch.steps = payload.steps;
            else if (payload.duration) patch.duration = payload.duration;
          }
          if (checked('due') && payload.dueAt) patch.dueAt = payload.dueAt;
          if (checked('reminder') && payload.reminderMode) patch.reminderMode = payload.reminderMode;
          if (!Object.keys(patch).length) { showError('Tick at least one part to apply, or cancel.'); return; }
        }

        close('applied');
        applyAiDraft(patch);
        toast(kind === 'dependencies' ? 'Dependency added — remove it on the task if it is wrong'
          : kind === 'note' ? 'Note is in the note box — edit it, then press Add note'
            : 'Draft applied — check the fields, then press Save task');
      });

      // Dependencies need a task to compare with, and the list may hold a saved task only.
      el.querySelector('#ai-kind').addEventListener('change', (ev) => {
        if (ev.target.value === 'dependencies') promptBox.placeholder = 'Optional: explain what must happen first';
        else promptBox.placeholder = PLACEHOLDER;
      });
    },
  });
}

/* ---------- advice dialog ---------- */

/** One proposed change, with the value it replaces, so the person can judge it. */
function editRow(edit) {
  const task = taskOf(edit.id);
  if (!task) return '';
  const bits = [];
  if (edit.title && edit.title !== task.title) bits.push(`Title ${task.title} → ${edit.title}`);
  if (edit.description) bits.push(`Description: ${short(edit.description, 160)}`);
  for (const attr of ATTRS) {
    if (!edit[attr.key]) continue;
    const now = task[attr.key] === null || task[attr.key] === undefined ? 'unset' : task[attr.key];
    bits.push(`${attr.label} ${now} → ${edit[attr.key]}`);
  }
  if (edit.goalHorizon) bits.push(`Horizon ${horizonLabel(task.goalHorizon)} → ${horizonLabel(edit.goalHorizon)}`);
  if (edit.duration) {
    const now = task.duration ? formatDuration(task.duration) : 'no estimate';
    bits.push(`Duration ${now} → ${formatDuration(edit.duration)}`);
  }
  if (edit.dueAt) {
    const now = task.dueAt ? formatDateTime(task.dueAt) : 'no date';
    bits.push(`Due ${now} → ${formatDateTime(edit.dueAt)}`);
  }
  if (edit.dependsOn) {
    const names = edit.dependsOn.map((id) => taskOf(id)?.title).filter(Boolean);
    bits.push(names.length ? `Waits for: ${names.join(', ')}` : 'No waiting tasks');
  }
  if (edit.steps?.length) {
    bits.push(`Steps: ${edit.steps.map((s) => `${s.done === true ? '✓ ' : ''}${s.title}${s.estimatedMinutes ? ` (${s.estimatedMinutes} min)` : ''}`).join(' · ')}`);
  }
  if (!bits.length) return '';
  return `
    <div class="ai-part">
      <input type="checkbox" id="${esc(`ai-edit-${edit.id}`)}" data-edit="${esc(edit.id)}" checked>
      <div class="ai-part-body">
        <label class="small" for="${esc(`ai-edit-${edit.id}`)}">${esc(task.title)}</label>
        <p class="small" style="margin:0">${esc(bits.join(' · '))}</p>
        ${edit.why ? `<p class="small muted" style="margin:0">${esc(edit.why)}</p>` : ''}
      </div>
    </div>`;
}

/** One proposed new task. It is created only when its box is ticked. */
function createRow(create, index) {
  const fieldName = fieldOf(create.fieldId)?.name || 'Field';
  const bits = [];
  for (const attr of ATTRS) if (create[attr.key]) bits.push(`${attr.label} ${create[attr.key]}`);
  if (create.goalHorizon) bits.push(`Horizon ${horizonLabel(create.goalHorizon)}`);
  if (create.duration) bits.push(`Duration ${formatDuration(create.duration)}`);
  if (create.dueAt) bits.push(`Due ${formatDateTime(create.dueAt)}`);
  if (create.steps?.length) bits.push(`Steps: ${create.steps.map((s) => `${s.title}${s.estimatedMinutes ? ` (${s.estimatedMinutes} min)` : ''}`).join(' · ')}`);
  return `
    <div class="ai-part">
      <input type="checkbox" id="${esc(`ai-create-${index}`)}" data-create="${index}" checked>
      <div class="ai-part-body">
        <label class="small" for="${esc(`ai-create-${index}`)}">New task in ${esc(fieldName)}: ${esc(create.title)}</label>
        ${create.description ? `<p class="small" style="margin:0">${esc(short(create.description, 200))}</p>` : ''}
        ${bits.length ? `<p class="small muted" style="margin:0">${esc(bits.join(' · '))}</p>` : ''}
      </div>
    </div>`;
}

/** One proposed new note on an existing task. */
function noteAddRow(note, index) {
  const task = taskOf(note.taskId);
  if (!task) return '';
  return `
    <div class="ai-part">
      <input type="checkbox" id="${esc(`ai-note-${index}`)}" data-note-add="${index}" checked>
      <div class="ai-part-body">
        <label class="small" for="${esc(`ai-note-${index}`)}">New note on ${esc(task.title)}</label>
        <p class="small" style="margin:0">${esc(short(note.body, 300))}</p>
        ${note.why ? `<p class="small muted" style="margin:0">${esc(note.why)}</p>` : ''}
      </div>
    </div>`;
}

/** One proposed note removal, with the note text so the person can judge it. */
function noteDeleteRow(del) {
  const note = store.notes.find((n) => n.id === del.id);
  if (!note) return '';
  const task = taskOf(note.taskId);
  return `
    <div class="ai-part">
      <input type="checkbox" id="${esc(`ai-note-del-${del.id}`)}" data-note-delete-ai="${esc(del.id)}" checked>
      <div class="ai-part-body">
        <label class="small" for="${esc(`ai-note-del-${del.id}`)}">Remove note from ${esc(task?.title || 'Task')}</label>
        <p class="small" style="margin:0">${esc(short(note.body, 200))}</p>
        ${del.why ? `<p class="small muted" style="margin:0">${esc(del.why)}</p>` : ''}
      </div>
    </div>`;
}

/** One proposed field change with the values it replaces. */
function fieldEditRow(edit) {
  const field = fieldOf(edit.id);
  if (!field) return '';
  const bits = [];
  if (edit.name && edit.name !== field.name) bits.push(`Name ${field.name} → ${edit.name}`);
  if (edit.description && edit.description !== (field.description || '')) {
    bits.push(`Description: ${short(edit.description, 160)}`);
  }
  if (!bits.length) return '';
  return `
    <div class="ai-part">
      <input type="checkbox" id="${esc(`ai-field-${edit.id}`)}" data-field-edit="${esc(edit.id)}" checked>
      <div class="ai-part-body">
        <label class="small" for="${esc(`ai-field-${edit.id}`)}">Field ${esc(field.name)}</label>
        <p class="small" style="margin:0">${esc(bits.join(' · '))}</p>
        ${edit.why ? `<p class="small muted" style="margin:0">${esc(edit.why)}</p>` : ''}
      </div>
    </div>`;
}

function adviceHtml(draft) {
  const picks = draft.picks.map((pick) => {
    const task = taskOf(pick.id);
    const field = task ? fieldOf(task.fieldId)?.name : '';
    return `
      <li>
        <button type="button" class="ai-pick" data-ai-open="${esc(pick.id)}">
          <span class="ai-pick-title">${icon('corner', 13)} ${esc(task?.title || 'Task')}</span>
          <span class="small muted">${esc(field || '')}${pick.why ? ` · ${esc(pick.why)}` : ''}</span>
        </button>
      </li>`;
  }).join('');
  const edits = (draft.edits || []).map(editRow).filter(Boolean).join('');
  const creates = (draft.creates || []).map(createRow).join('');
  const noteAdds = (draft.notes || []).map(noteAddRow).filter(Boolean).join('');
  const noteDeletes = (draft.noteDeletes || []).map(noteDeleteRow).filter(Boolean).join('');
  const fieldEdits = (draft.fieldEdits || []).map(fieldEditRow).filter(Boolean).join('');
  const hasSomething = picks || edits || creates || noteAdds || noteDeletes || fieldEdits;
  return `
    ${draft.answer ? `<p class="ai-answer">${esc(draft.answer)}</p>` : ''}
    ${picks ? `<ol class="ai-picks">${picks}</ol>` : (hasSomething ? '' : '<p class="small muted" style="margin:0">The model named no single task.</p>')}
    ${edits ? `
      <p class="small muted" style="margin:14px 0 6px">Suggested edits: tick the ones you agree with, then press Apply chosen. The answer is asked again after the change.</p>
      <div class="ai-parts">${edits}</div>` : ''}
    ${creates ? `
      <p class="small muted" style="margin:14px 0 6px">Suggested new tasks: tick the ones to add, then press Apply chosen.</p>
      <div class="ai-parts">${creates}</div>` : ''}
    ${noteAdds || noteDeletes ? `
      <p class="small muted" style="margin:14px 0 6px">Suggested note changes: tick the ones you agree with, then press Apply chosen.</p>
      <div class="ai-parts">${noteAdds}${noteDeletes}</div>` : ''}
    ${fieldEdits ? `
      <p class="small muted" style="margin:14px 0 6px">Suggested field changes: tick the ones you agree with, then press Apply chosen.</p>
      <div class="ai-parts">${fieldEdits}</div>` : ''}
    <p class="small muted" style="margin:8px 0 0">Open a task to act on it. Tick changes, notes or new tasks, then press Apply chosen.</p>`;
}

/**
 * A free-form question about one field or every task. The client sends the open
 * tasks it shows with their scores, so the answer cannot name a task that is not
 * on screen, and nothing is written.
 */
export function openAiAdvice({ scope, providerName, openTask, onApplied, focus = '' }) {
  let base = openTasks();
  if (scope.kind === 'field') base = base.filter((t) => t.fieldId === scope.fieldId);
  else if (scope.kind === 'task') {
    const t = openTasks().find((x) => x.id === scope.taskId);
    base = t ? [t] : [];
  }
  const tasks = base;
  if (!tasks.length) {
    toast('There are no open tasks here yet');
    return;
  }
  const label = scope.kind === 'all' ? 'All tasks'
    : scope.kind === 'task' ? (taskOf(scope.taskId)?.title || 'This task')
      : (fieldOf(scope.fieldId)?.name || 'This field');
  // Built at each ask, so an approved edit is part of the next request.
  const scopeTasks = () => {
    let base = openTasks();
    if (scope.kind === 'field') base = base.filter((t) => t.fieldId === scope.fieldId);
    else if (scope.kind === 'task') base = base.filter((t) => t.id === scope.taskId);
    return base;
  };
  const payload = () => scopeTasks()
    .slice(0, 80)
    .map((t) => ({
      id: t.id,
      title: t.title,
      field: fieldOf(t.fieldId)?.name || '',
      urgency: t.urgency,
      value: t.value,
      interest: t.interest,
      influence: t.influence,
      duration: t.duration,
      dueAt: t.dueAt || '',
      horizon: t.goalHorizon,
      blocked: blockedInfo(t).blocked,
      dependsOn: dependsOnOf(t.id),
      waitingOn: dependentsOf(t.id).filter((id) => { const w = taskOf(id); return w && isOpen(w); }),
      steps: stepsOf(t.id).slice(0, 20).map((s) => ({ title: s.title, done: !!s.done })),
      notes: notesOf(t.id).slice(0, 12).map((n) => ({ id: n.id, body: short(n.body, 200) })),
      description: t.description || '',
    }));

  const title = focus ? 'Ask AI' : 'Ask AI what to work on';
  openDialog({
    title,
    sub: `${label}${focus ? ` · ${focus}` : ''} · ${tasks.length} open task${tasks.length === 1 ? '' : 's'}. Only their scores, dates, steps, notes, descriptions and dependency links are sent, with your request and the field list.`,
    wide: true,
    body: `
      <div class="stack" style="gap:10px">
        <div class="field-row">
          <label for="ai-ask-text">Your ask (optional)</label>
          <textarea id="ai-ask-text" placeholder="For example: I have an hour before the call. What moves the launch most?"></textarea>
        </div>
        <p class="small muted" style="margin:0">Uses your primary key (${esc(providerName)}). Change tasks or scores, then ask again to recalculate.</p>
        <div id="ai-ask-result" hidden></div>
        <p class="small warn" id="ai-error" hidden style="margin:0"></p>
      </div>`,
    footer: `
      <span class="grow"></span>
      <button class="btn" data-dialog-close>Close</button>
      <button class="btn" data-ai-apply-edits hidden>Apply chosen</button>
      <button class="btn btn-primary" data-ai-apply-all hidden>Apply all</button>
      <button class="btn btn-primary" data-ai-ask>Ask</button>`,
    onMount(el, close) {
      const askBtn = el.querySelector('[data-ai-ask]');
      const applyBtn = el.querySelector('[data-ai-apply-edits]');
      const applyAllBtn = el.querySelector('[data-ai-apply-all]');
      const result = el.querySelector('#ai-ask-result');
      const error = el.querySelector('#ai-error');
      const askBox = el.querySelector('#ai-ask-text');
      let out = null;
      askBox.focus();
      const showError = (message) => {
        error.textContent = message;
        error.hidden = !message;
      };

      const ask = async () => {
        showError('');
        askBtn.disabled = true;
        applyBtn.hidden = true;
        askBtn.textContent = 'Thinking…';
        try {
          out = await aiApi.draft({
            kind: 'next',
            prompt: askBox.value.trim(),
            context: { field: scope.kind === 'all' ? '' : label, focus },
            tasks: payload(),
            fields: store.fields.map((f) => ({ id: f.id, name: f.name, description: f.description || '' })),
          });
          result.innerHTML = adviceHtml(out.draft);
          result.hidden = false;
          askBtn.textContent = 'Ask again';
          const hasChanges = !!result.querySelector('[data-edit], [data-create], [data-note-add], [data-note-delete-ai], [data-field-edit]');
          applyBtn.hidden = !hasChanges;
          if (applyAllBtn) applyAllBtn.hidden = !hasChanges;
        } catch (err) {
          showError(err.message);
          askBtn.textContent = 'Ask';
        } finally {
          askBtn.disabled = false;
        }
      };

      askBtn.addEventListener('click', ask);

      // Existing steps keep their id and done flag unless the AI changes them.
      const editPayload = (edit, task) => {
        const patch = {};
        for (const key of [...ATTRS.map((a) => a.key), 'dueAt']) if (edit[key]) patch[key] = edit[key];
        if (edit.title) patch.title = edit.title;
        if (edit.description) patch.description = edit.description;
        if (edit.goalHorizon) patch.goalHorizon = edit.goalHorizon;
        if (edit.duration) patch.duration = edit.duration;
        if (edit.dependsOn) patch.dependsOn = edit.dependsOn.filter((id) => taskOf(id));
        if (edit.steps?.length) {
          const current = stepsOf(task.id);
          patch.steps = edit.steps.map((step) => {
            const old = current.find((s) => s.title.trim().toLowerCase() === step.title.trim().toLowerCase());
            return {
              id: old?.id || null,
              title: step.title,
              estimatedMinutes: step.estimatedMinutes ?? old?.estimatedMinutes ?? null,
              done: typeof step.done === 'boolean' ? step.done : !!(old?.done),
            };
          });
        }
        return patch;
      };

      const createPayload = (create) => {
        const payload = { fieldId: create.fieldId, title: create.title };
        if (create.description) payload.description = create.description;
        for (const key of ['urgency', 'value', 'interest', 'influence']) if (create[key]) payload[key] = create[key];
        if (create.goalHorizon) payload.goalHorizon = create.goalHorizon;
        if (create.duration) payload.duration = create.duration;
        if (create.dueAt) payload.dueAt = create.dueAt;
        if (create.steps?.length) {
          payload.steps = create.steps.map((step) => ({
            title: step.title,
            estimatedMinutes: step.estimatedMinutes ?? null,
            done: false,
          }));
        }
        return payload;
      };

      // Only the ticked changes are sent, all in one request, then the question is asked again.
      const applyChanges = async ({ all = false } = {}) => {
        if (!out) return;
        const editBoxes = [...result.querySelectorAll('[data-edit]')].filter((box) => all || box.checked);
        const createBoxes = [...result.querySelectorAll('[data-create]')].filter((box) => all || box.checked);
        const noteAddBoxes = [...result.querySelectorAll('[data-note-add]')].filter((box) => all || box.checked);
        const noteDeleteBoxes = [...result.querySelectorAll('[data-note-delete-ai]')].filter((box) => all || box.checked);
        const fieldBoxes = [...result.querySelectorAll('[data-field-edit]')].filter((box) => all || box.checked);
        if (!editBoxes.length && !createBoxes.length && !noteAddBoxes.length
          && !noteDeleteBoxes.length && !fieldBoxes.length) {
          showError('Tick at least one change to apply, or close.');
          return;
        }
        showError('');
        const buttons = [applyBtn, applyAllBtn].filter(Boolean);
        for (const button of buttons) button.disabled = true;
        applyBtn.textContent = 'Saving…';
        if (applyAllBtn) applyAllBtn.textContent = 'Saving…';
        try {
          const body = { edits: [], creates: [], notes: [], noteDeletes: [], fieldEdits: [] };
          for (const box of editBoxes) {
            const edit = out.draft.edits?.find((e) => e.id === box.dataset.edit);
            const task = edit && taskOf(edit.id);
            if (!edit || !task) continue;
            const patch = editPayload(edit, task);
            if (Object.keys(patch).length) body.edits.push({ id: edit.id, ...patch });
          }
          for (const box of createBoxes) {
            const create = out.draft.creates?.[Number(box.dataset.create)];
            if (create && fieldOf(create.fieldId)) body.creates.push(createPayload(create));
          }
          for (const box of noteAddBoxes) {
            const note = out.draft.notes?.[Number(box.dataset.noteAdd)];
            if (note && taskOf(note.taskId)) body.notes.push({ taskId: note.taskId, body: note.body });
          }
          for (const box of noteDeleteBoxes) {
            const del = out.draft.noteDeletes?.find((n) => n.id === box.dataset.noteDeleteAi);
            if (del && store.notes.some((n) => n.id === del.id)) body.noteDeletes.push({ id: del.id });
          }
          for (const box of fieldBoxes) {
            const edit = out.draft.fieldEdits?.find((f) => f.id === box.dataset.fieldEdit);
            const field = edit && fieldOf(edit.id);
            if (!edit || !field) continue;
            const patch = {};
            if (edit.name) patch.name = edit.name;
            if (edit.description) patch.description = edit.description;
            if (Object.keys(patch).length) body.fieldEdits.push({ id: edit.id, ...patch });
          }
          const total = body.edits.length + body.creates.length + body.notes.length
            + body.noteDeletes.length + body.fieldEdits.length;
          if (!total) {
            showError('Nothing in the ticked changes can be saved now. Ask again.');
            return;
          }
          const resultData = await aiApi.apply(body);
          const applied = resultData.applied || {};
          await load();
          if (onApplied) onApplied();
          const parts = [];
          if (applied.edits) parts.push(`${applied.edits} edit${applied.edits === 1 ? '' : 's'} saved`);
          if (applied.creates) parts.push(`${applied.creates} new task${applied.creates === 1 ? '' : 's'} added`);
          if (applied.notes) parts.push(`${applied.notes} note${applied.notes === 1 ? '' : 's'} added`);
          if (applied.noteDeletes) parts.push(`${applied.noteDeletes} note${applied.noteDeletes === 1 ? '' : 's'} removed`);
          if (applied.fieldEdits) parts.push(`${applied.fieldEdits} field${applied.fieldEdits === 1 ? '' : 's'} saved`);
          toast(`${parts.join(', ')} — asking again`);
          await ask();
        } catch (err) {
          showError(err.message);
        } finally {
          for (const button of buttons) button.disabled = false;
          applyBtn.textContent = 'Apply chosen';
          if (applyAllBtn) applyAllBtn.textContent = 'Apply all';
        }
      };

      applyBtn.addEventListener('click', () => applyChanges());
      if (applyAllBtn) applyAllBtn.addEventListener('click', () => applyChanges({ all: true }));

      el.addEventListener('click', (ev) => {
        const pick = ev.target.closest('[data-ai-open]');
        if (!pick) return;
        const taskId = pick.dataset.aiOpen;
        close('open');
        openTask(taskId);
      });
    },
  });
}
