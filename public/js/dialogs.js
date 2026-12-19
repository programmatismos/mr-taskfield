import { icon, ATTRS } from './icons.js';
import {
  store, fieldOf, taskOf, api, averagesFor, dependsOnOf, dependentsOf, blockedInfo,
  stepsOf, openCountIn, formatDuration, load, priorityWeights, auth,
} from './store.js';
import { esc, openDialog, toast } from './ui.js';
import { offerFieldUndo, offerFieldMixUndo, captureTasks, offerStateUndo } from './undo.js';

const COLORS = ['#6d4bb8', '#0f766e', '#a8480a', '#1f5fa8', '#b3366f', '#3f6212'];
const FIELD_EMOJIS = ['📋', '🚀', '🎯', '💼', '🏠', '📚', '💡', '🛠️', '📈', '🧪', '🎨', '✈️', '🧘', '💰', '📅', '📞', '🛒', '🎓', '🌱', '🔥', '⭐', '❤️', '🧠', '🗂️', '📝', '🔍', '🏗️', '🎉', '🌍', '🧹', '☕', '🐾'];

export function confirmAction({ title, body, confirmLabel, danger = true, onConfirm }) {
  openDialog({
    title,
    body: `<p class="small" style="margin:0">${body}</p>`,
    footer: `<span class="grow"></span>
      <button class="btn" data-dialog-close>Cancel</button>
      <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-confirm>${esc(confirmLabel)}</button>`,
    onMount(el, close) {
      el.querySelector('[data-confirm]').addEventListener('click', async () => {
        close('confirm');
        await onConfirm();
      });
    },
  });
}

export function confirmAsync({ title, body, confirmLabel, danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    openDialog({
      title,
      body: `<p class="small" style="margin:0">${body}</p>`,
      footer: `<span class="grow"></span>
        <button class="btn" data-dialog-close>Cancel</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-confirm>${esc(confirmLabel)}</button>`,
      onClose: () => { if (!settled) { settled = true; resolve(false); } },
      onMount(el, close) {
        el.querySelector('[data-confirm]').addEventListener('click', () => {
          settled = true;
          close('confirm');
          resolve(true);
        });
      },
    });
  });
}

/* ---------- field editor ---------- */

export function openFieldEditor({ fieldId = null, onDone } = {}) {
  const existing = fieldId ? fieldOf(fieldId) : null;
  let draft = {
    name: existing?.name || '',
    description: existing?.description || '',
    color: existing?.color || null,
    emoji: existing?.emoji || null,
    priorityUrgency: existing?.priorityUrgency ?? null,
  };
  let mode = 'form';
  // The read-only public link for this field; null means private.
  let shareToken = existing?.shareToken || null;
  // Accounts allowed to view this field (signed-in owners only).
  let viewers = [];
  let viewerMsg = '';
  // Read before the save replaces the store's field object.
  const mixBefore = existing?.priorityUrgency ?? null;

  const avg = existing ? averagesFor(existing.id) : null;
  const count = existing ? openCountIn(existing.id) : 0;

  const averagesBlock = existing ? `
    <div class="field-row">
      <label>Computed averages — read-only</label>
      <div class="averages averages-compact">
        ${[['Priority', avg.priority, 'target', false, 'priority'], ['Urgency', avg.urgency, 'zap', false, 'urgency'], ['Value', avg.value, 'dollar', false, 'value'], ['Interest', avg.interest, 'heart', false, 'interest'],
    ['Influence', avg.influence, 'speaker', false, 'influence'], ['Duration', avg.duration, 'clock', true, 'duration']].map(([label, cell, ic, isDuration, metric]) => {
      const level = cell.value === null ? 0 : Math.max(0, Math.min(10, cell.value));
      const effect = metric !== 'duration' ? `energy-${metric}` : '';
      return `
          <div class="avg ${effect}" style="--level:${level}" title="${cell.count} open task${cell.count === 1 ? '' : 's'} with this value set">
            <span class="avg-label">${icon(ic, 11)} ${label}</span>
            <span class="avg-value ${cell.value === null ? 'empty' : ''}">${cell.value === null ? '—' : esc(isDuration ? formatDuration(cell.value) : String(cell.value))}</span>
          </div>`;
    }).join('')}
      </div>
      <span class="small muted">From ${count} open task${count === 1 ? '' : 's'}; unset values are left out, never counted as zero.</span>
    </div>` : '';

  // Built from the draft every time, so a rebuild shows what is typed now.
  const formBody = () => {
    const own = draft.priorityUrgency !== null;
    const share = own ? draft.priorityUrgency : priorityWeights.urgency;
    const shareUrl = shareToken ? `${location.origin}/share/${shareToken}` : '';
    const shareBlock = existing ? `
    <div class="field-row" data-field-share-block>
      <label>Public view link</label>
      <span class="small muted">Anyone with this link can see this field and its tasks, read-only. They cannot change anything. Notes are not shown.</span>
      ${shareToken ? `
      <div class="inline" style="gap:8px">
        <input type="text" readonly data-share-url value="${esc(shareUrl)}" aria-label="Public view link" style="flex:1;min-width:0">
        <button type="button" class="btn btn-sm" data-share-copy>Copy link</button>
        <button type="button" class="btn btn-sm btn-danger" data-share-off>Turn off</button>
      </div>` : `
      <div><button type="button" class="btn btn-sm" data-share-on>Create public view link</button></div>`}
    </div>` : '';
    const viewerBlock = existing ? (!auth.signedIn ? `
    <div class="field-row" data-field-viewers>
      <label>Shared with accounts</label>
      <span class="small muted">Sign in to share this field with another account as a viewer. You can add an email before they sign in.</span>
    </div>` : `
    <div class="field-row" data-field-viewers>
      <label>Shared with accounts (view only)</label>
      <span class="small muted">Accounts you add can view this field and its tasks. They cannot change anything. You can add an email before that person signs in; they see the field after they sign in. Up to 5 viewers per field and 10 shared fields per account.</span>
      ${viewers.length ? `<div class="stack" style="gap:6px">${viewers.map((v) => `
        <div class="spread" style="gap:10px;align-items:center">
          <span class="small" style="overflow-wrap:anywhere">${esc(v.email)}</span>
          <button type="button" class="link-btn danger" data-viewer-remove="${esc(v.email)}">Remove</button>
        </div>`).join('')}</div>` : '<span class="small muted">No accounts added yet.</span>'}
      <div class="inline" style="gap:8px">
        <input type="email" data-viewer-email placeholder="Their account email" aria-label="Account email to share with" style="flex:1;min-width:0">
        <button type="button" class="btn btn-sm" data-viewer-add>Add viewer</button>
      </div>
      <span class="small" data-viewer-msg style="color:var(--danger);${viewerMsg ? '' : 'display:none'}">${esc(viewerMsg)}</span>
    </div>`) : '';
    return `
    <div class="field-row">
      <label for="field-name">Name</label>
      <input id="field-name" type="text" data-field-name value="${esc(draft.name)}" placeholder="e.g. Q1 Launch Prep" autofocus>
    </div>
    <div class="field-row">
      <label>Emoji</label>
      <div class="emoji-picker" role="group" aria-label="Field emoji">
        <button type="button" class="emoji-opt" data-emoji="" aria-pressed="${!draft.emoji}" aria-label="No emoji" title="No emoji">None</button>
        ${FIELD_EMOJIS.map((emoji) => `<button type="button" class="emoji-opt" data-emoji="${emoji}" aria-pressed="${draft.emoji === emoji}" aria-label="Use ${emoji}" title="Use ${emoji}">${emoji}</button>`).join('')}
      </div>
    </div>
    <div class="field-row">
      <label for="field-desc">Description</label>
      <textarea id="field-desc" data-field-desc placeholder="Optional">${esc(draft.description)}</textarea>
    </div>
    <div class="field-row">
      <label>Colour</label>
      <div class="inline" data-color-row>
        ${COLORS.map((c) => `<button type="button" class="row-icon-btn" data-color="${c}" aria-pressed="${draft.color === c}"
          style="border:2px solid ${draft.color === c ? 'var(--text)' : 'transparent'};width:30px;height:30px">
          <span class="swatch" style="width:16px;height:16px;background:${c}"></span></button>`).join('')}
      </div>
    </div>
    <div class="field-row" data-field-priority>
      <label>Priority mix</label>
      <label class="small" style="display:flex;gap:8px;align-items:center;margin-bottom:8px">
        <input type="checkbox" data-field-inherit ${own ? '' : 'checked'}>
        Use the default mix (urgency ${priorityWeights.urgency}% \u00b7 value ${priorityWeights.value}%)
      </label>
      <div class="spread" style="margin-bottom:4px">
        <span class="small">Urgency <strong data-field-share>${share}%</strong></span>
        <span class="small">Value <strong data-field-value>${100 - share}%</strong></span>
      </div>
      <input type="range" min="0" max="100" step="5" value="${share}" data-field-urgency ${own ? '' : 'disabled'}
             aria-label="Urgency share of this field's priority score" style="width:100%">
      <span class="small muted">Only tasks in this field use this mix.</span>
    </div>
    ${shareBlock}
    ${viewerBlock}
    ${averagesBlock}`;
  };

  const deleteBody = `
    <div class="banner danger" style="display:block">
      <p style="margin:0 0 6px"><strong>Delete “${esc(existing?.name)}”?</strong></p>
      <p style="margin:0">This deletes the field and <strong>${count} task${count === 1 ? '' : 's'}</strong> inside it,
      with their steps, notes and dependency links. You can undo this right after deleting.</p>
    </div>`;

  const dialog = openDialog({
    title: existing ? 'Edit field' : 'New field',
    sub: existing ? 'Name, emoji, description and colour. The five averages are computed, never typed.' : 'A field is a place for tasks. Nothing else is created yet.',
    body: `<div id="field-editor-body">${formBody()}</div>`,
    footer: `
      ${existing ? `<button class="btn btn-danger btn-sm" data-field-delete>${icon('trash', 13)} Delete field</button>` : ''}
      <span class="grow"></span>
      <button class="btn" data-dialog-close>Cancel</button>
      <button class="btn btn-primary" data-field-save ${draft.name.trim() ? '' : 'disabled'}>${existing ? 'Save changes' : 'Create field'}</button>`,
    onMount(el, close) {
      const save = el.querySelector('[data-field-save]');
      const body = el.querySelector('#field-editor-body');

      // The body can be rebuilt, so every handler listens on the body itself and
      // reads the control it needs from the fresh markup.
      const paintShare = (root) => {
        const range = root.querySelector('[data-field-urgency]');
        root.querySelector('[data-field-share]').textContent = `${range.value}%`;
        root.querySelector('[data-field-value]').textContent = `${100 - Number(range.value)}%`;
      };

      const syncSave = () => { save.disabled = !draft.name.trim(); };

      body.addEventListener('change', (ev) => {
        if (!ev.target.hasAttribute('data-field-inherit')) return;
        const range = body.querySelector('[data-field-urgency]');
        range.disabled = ev.target.checked;
        draft.priorityUrgency = ev.target.checked ? null : Number(range.value);
        paintShare(body);
      });

      body.addEventListener('input', (ev) => {
        if (ev.target.hasAttribute('data-field-name')) draft.name = ev.target.value;
        else if (ev.target.hasAttribute('data-field-desc')) draft.description = ev.target.value;
        else if (ev.target.hasAttribute('data-field-urgency')) {
          draft.priorityUrgency = Number(ev.target.value);
          paintShare(body);
        }
        syncSave();
      });

      body.addEventListener('click', async (ev) => {
        const viewerMsgEl = () => body.querySelector('[data-viewer-msg]');
        const showViewerMsg = (text) => {
          const el = viewerMsgEl();
          if (!el) return;
          el.textContent = text;
          el.style.display = text ? '' : 'none';
        };
        const viewerAdd = ev.target.closest('[data-viewer-add]');
        if (viewerAdd) {
          const input = body.querySelector('[data-viewer-email]');
          const email = input?.value.trim() || '';
          if (!email) {
            showViewerMsg('Enter the email address of their account');
            input?.focus();
            return;
          }
          viewerAdd.disabled = true;
          try {
            viewers = await api.addFieldViewer(existing.id, email);
            viewerMsg = '';
            body.innerHTML = formBody();
            syncSave();
            toast('Viewer added');
          } catch (err) {
            viewerAdd.disabled = false;
            showViewerMsg(err.message);
          }
          return;
        }
        const viewerRemove = ev.target.closest('[data-viewer-remove]');
        if (viewerRemove) {
          viewerRemove.disabled = true;
          try {
            viewers = await api.removeFieldViewer(existing.id, viewerRemove.dataset.viewerRemove);
            viewerMsg = '';
            body.innerHTML = formBody();
            syncSave();
            toast('Viewer removed');
          } catch (err) {
            viewerRemove.disabled = false;
            showViewerMsg(err.message);
          }
          return;
        }
        const shareToggle = ev.target.closest('[data-share-on], [data-share-off]');
        if (shareToggle) {
          shareToggle.disabled = true;
          try {
            shareToken = await api.setFieldShare(existing.id, shareToggle.hasAttribute('data-share-on'));
            body.innerHTML = formBody();
            syncSave();
            toast(shareToken ? 'Public view link is on' : 'Public view link is off');
          } catch (err) {
            shareToggle.disabled = false;
            toast(err.message);
          }
          return;
        }
        const copyBtn = ev.target.closest('[data-share-copy]');
        if (copyBtn) {
          const input = body.querySelector('[data-share-url]');
          if (!input) return;
          input.select();
          try {
            await navigator.clipboard.writeText(input.value);
          } catch {
            try { document.execCommand('copy'); } catch { /* the text is selected to copy by hand */ }
          }
          toast('Link copied');
          return;
        }
        const emoji = ev.target.closest('[data-emoji]');
        if (emoji) {
          draft.emoji = emoji.dataset.emoji || null;
          body.innerHTML = formBody();
          syncSave();
          return;
        }
        const colour = ev.target.closest('[data-color]');
        if (!colour) return;
        draft.color = colour.dataset.color;
        // Rebuild from the draft, so the name and description stay as typed.
        body.innerHTML = formBody();
        syncSave();
      });

      save.addEventListener('click', async () => {
        if (!draft.name.trim()) return;
        try {
          if (existing) await api.updateField(existing.id, draft);
          else {
            const state = await api.createField(draft);
            const created = state.fields[state.fields.length - 1];
            close('created');
            if (onDone) onDone(created);
            return;
          }
          close('saved');
          if (onDone) onDone(existing);
          const mixAfter = draft.priorityUrgency ?? null;
          if (mixAfter !== mixBefore) {
            offerFieldMixUndo(existing.id, mixBefore, onDone ? () => onDone(existing) : null);
          }
        } catch (err) { toast(err.message); }
      });

      if (existing && auth.signedIn) {
        api.listFieldViewers(existing.id).then((list) => {
          viewers = list;
          if (list.length) {
            body.innerHTML = formBody();
            syncSave();
          }
        }).catch((err) => {
          viewerMsg = err.message;
          const msg = body.querySelector('[data-viewer-msg]');
          if (msg) { msg.textContent = err.message; msg.style.display = ''; }
        });
      }

      const del = el.querySelector('[data-field-delete]');
      if (del) {
        del.addEventListener('click', () => {
          mode = 'delete';
          dialog.el.querySelector('.dialog-head h2').textContent = 'Delete field';
          el.querySelector('#field-editor-body').innerHTML = deleteBody;
          save.textContent = 'Delete field';
          save.classList.remove('btn-primary');
          save.classList.add('btn-danger');
          save.disabled = false;
          del.remove();
          save.dataset.confirmDelete = 'true';
          save.addEventListener('click', async () => {
            if (!save.dataset.confirmDelete) return;
            try {
              const depsByTask = store.tasks
                .filter((t) => t.fieldId === existing.id)
                .map((t) => ({ id: t.id, deps: dependsOnOf(t.id) }));
              await api.deleteField(existing.id);
              close('deleted');
              if (onDone) onDone(null);
              offerFieldUndo(existing.id, depsByTask, () => { location.hash = `#/field/${existing.id}`; });
            } catch (err) { toast(err.message); }
          }, { once: true });
        });
      }
    },
  });
  return dialog;
}

/* ---------- dependency picker ---------- */

function wouldCycle(taskId, candidateId, extra = []) {
  const edges = new Map();
  for (const d of store.deps) {
    if (!edges.has(d.taskId)) edges.set(d.taskId, []);
    edges.get(d.taskId).push(d.dependsOnTaskId);
  }
  for (const e of extra) {
    if (!edges.has(taskId)) edges.set(taskId, []);
    edges.get(taskId).push(e);
  }
  const stack = [candidateId];
  const seen = new Set();
  while (stack.length) {
    const cur = stack.pop();
    if (cur === taskId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of edges.get(cur) || []) stack.push(next);
  }
  return false;
}

export function openDependencyPicker(taskId, selected, onApply) {
  let picked = [...selected];
  const searchState = { q: '' };

  const dialog = openDialog({
    title: 'Add a dependency',
    sub: 'One search spans every field. A task you already wait on cannot be picked again, and a choice that would close a loop is refused.',
    wide: true,
    body: `
      <div class="field-row">
        <input type="search" data-dep-search placeholder="Search tasks by title" autofocus>
      </div>
      <div id="dep-list" class="stack" style="gap:6px;max-height:340px;overflow:auto"></div>`,
    footer: `<span class="grow"></span>
      <button class="btn" data-dialog-close>Cancel</button>
      <button class="btn btn-primary" data-dep-apply disabled>Add dependency</button>`,
    onMount(el, close) {
      const list = el.querySelector('#dep-list');
      const apply = el.querySelector('[data-dep-apply]');

      const renderList = () => {
        const q = searchState.q.toLowerCase();
        const candidates = store.tasks
          .filter((t) => t.id !== taskId)
          .filter((t) => !q || t.title.toLowerCase().includes(q))
          .slice(0, 40);
        if (!candidates.length) {
          list.innerHTML = '<p class="small muted" style="margin:0">No task matches that search.</p>';
          return;
        }
        list.innerHTML = candidates.map((t) => {
          const f = fieldOf(t.fieldId);
          const already = selected.includes(t.id);
          const loop = wouldCycle(taskId, t.id, picked.filter((id) => id !== t.id));
          const disabled = already || loop;
          return `<label class="check-line" style="justify-content:flex-start;gap:9px;padding:7px 9px;border:1px solid var(--border);border-radius:8px;${disabled ? 'opacity:.55' : ''}">
            <input type="checkbox" data-dep-pick="${t.id}" ${picked.includes(t.id) ? 'checked' : ''} ${disabled ? 'disabled' : ''}>
            <span class="swatch" style="background:${esc(f?.color || '#9aa3b2')}"></span>
            <span style="flex:1">${esc(t.title)}</span>
            <span class="small muted">${esc(f?.name || '')}</span>
            ${already ? '<span class="small muted">already waits</span>' : ''}
            ${loop ? '<span class="small" style="color:var(--danger)">would loop</span>' : ''}
          </label>`;
        }).join('');
      };

      const sync = () => {
        apply.disabled = picked.length === 0;
        apply.textContent = picked.length ? `Add ${picked.length} dependenc${picked.length === 1 ? 'y' : 'ies'}` : 'Add dependency';
      };

      el.querySelector('[data-dep-search]').addEventListener('input', (ev) => {
        searchState.q = ev.target.value;
        renderList();
      });

      list.addEventListener('change', (ev) => {
        const id = ev.target.dataset.depPick;
        if (!id) return;
        if (ev.target.checked) picked.push(id);
        else picked = picked.filter((p) => p !== id);
        renderList();
        sync();
      });

      apply.addEventListener('click', () => {
        close('applied');
        onApply(picked);
      });

      renderList();
      sync();
    },
  });
  return dialog;
}

/* ---------- move / copy ---------- */

export function openMoveCopy({ taskIds, onDone }) {
  const tasks = taskIds.map(taskOf).filter(Boolean);
  const originFieldId = tasks[0]?.fieldId;
  const others = store.fields.filter((f) => f.id !== originFieldId);
  let dest = others[0]?.id || null;
  let copy = false;
  let copyDeps = false;

  const origin = fieldOf(originFieldId);
  const originCount = openCountIn(originFieldId);
  const dependents = [...new Set(tasks.flatMap((t) => dependentsOf(t.id)))]
    .map(taskOf).filter((t) => t && !taskIds.includes(t.id));

  const warningFor = () => {
    const bits = [];
    if (!copy && originCount - tasks.filter((t) => !t.completedAt).length <= 0) {
      bits.push(`Moving the last task out leaves <strong>${esc(origin?.name)}</strong> with no tasks: its averages become empty (—), and the field stays rather than being deleted.`);
    }
    if (dependents.length) {
      bits.push(`${dependents.length} task${dependents.length === 1 ? '' : 's'} waiting on ${tasks.length === 1 ? 'it' : 'these'} (${esc(dependents.map((t) => t.title).join(', '))}) stay in the origin field and keep their cross-field link.`);
    }
    if (copy && tasks.length === 1) {
      bits.push('The copy starts unblocked unless you tick the box below: dependencies are not copied by default.');
    }
    return bits;
  };

  const body = () => {
    if (!others.length) {
      return `<div class="banner">There is no other field to move to. Create one and the move carries on with it selected.</div>`;
    }
    return `
      <div class="field-row">
        <label>Action</label>
        <div class="segmented" role="group" aria-label="Move or copy">
          <button type="button" data-mode="move" aria-pressed="${!copy}">Move</button>
          <button type="button" data-mode="copy" aria-pressed="${copy}">Copy</button>
        </div>
      </div>
      <div class="field-row">
        <label for="dest-field">Destination field</label>
        <select id="dest-field" data-dest>
          ${others.map((f) => `<option value="${f.id}" ${f.id === dest ? 'selected' : ''}>${esc(f.name)} (${openCountIn(f.id)} open)</option>`).join('')}
        </select>
      </div>
      ${copy ? `<label class="check-line"><input type="checkbox" data-copy-deps ${copyDeps ? 'checked' : ''}> Copy dependency links too</label>` : ''}
      ${warningFor().map((w) => `<div class="banner">${w}</div>`).join('')}`;
  };

  openDialog({
    title: tasks.length > 1 ? `Move or copy ${tasks.length} tasks` : (copy ? 'Copy task' : 'Move task'),
    sub: tasks.length === 1 ? tasks[0].title : 'The same rules run once per task, in one all-or-nothing commit.',
    body: `<div id="move-body">${body()}</div>`,
    footer: `
      <span class="grow"></span>
      <button class="btn" data-dialog-close>Cancel</button>
      ${others.length
    ? `<button class="btn btn-primary" data-do-move>${copy ? 'Copy' : 'Move'} ${tasks.length > 1 ? tasks.length + ' tasks' : 'task'}</button>`
    : '<button class="btn btn-primary" data-new-field>New field</button>'}`,
    onMount(el, close) {
      const content = el.querySelector('#move-body');
      const action = el.querySelector('[data-do-move]');
      const newField = el.querySelector('[data-new-field]');

      const paint = () => {
        content.innerHTML = body();
        if (action) action.textContent = `${copy ? 'Copy' : 'Move'} ${tasks.length > 1 ? `${tasks.length} tasks` : 'task'}`;
        // A single task swaps its heading with the mode; a bulk dialog names both.
        if (tasks.length === 1) {
          const heading = el.querySelector('.dialog-head h2');
          if (heading) heading.textContent = copy ? 'Copy task' : 'Move task';
        }
      };

      el.addEventListener('click', (ev) => {
        const mode = ev.target.closest('[data-mode]');
        if (mode) { copy = mode.dataset.mode === 'copy'; paint(); }
      });
      el.addEventListener('change', (ev) => {
        if (ev.target.matches('[data-dest]')) dest = ev.target.value;
        if (ev.target.matches('[data-copy-deps]')) copyDeps = ev.target.checked;
        paint();
      });

      if (action) {
        action.addEventListener('click', async () => {
          if (!dest) return;
          // Where each row lived, so Undo can put it back.
          const snap = captureTasks(tasks.map((t) => t.id));
          try {
            // One request, one commit: if a single move is refused, nothing moves (§16).
            const state = await api.bulkTask({
              action: 'move',
              ids: tasks.map((t) => t.id),
              fieldId: dest,
              copy,
              copyDependencies: copyDeps,
            });
            close('moved');
            const many = tasks.length > 1 ? ` ${tasks.length} tasks` : '';
            const label = `${copy ? 'Copied' : 'Moved'}${many || ' task'} to ${fieldOf(dest)?.name}`;
            if (onDone) onDone(dest);
            offerStateUndo(label, snap, state.bulk?.created || [], () => { if (onDone) onDone(dest); });
          } catch (err) {
            // Nothing moved, but the selection may name a task that is already gone:
            // refresh the snapshot, close, and let the list repaint without it.
            toast(err.message);
            close('error');
            await load();
            if (onDone) onDone(null);
          }
        });
      }
      if (newField) {
        newField.addEventListener('click', () => {
          close('new-field');
          openFieldEditor({
            onDone: (created) => {
              if (created) openMoveCopy({ taskIds, onDone });
            },
          });
        });
      }
      paint();
    },
  });
}
