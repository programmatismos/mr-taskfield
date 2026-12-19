/*
 * Read-only public page for a shared field. It reads the token from the
 * address, asks /api/public/fields/:token for the view, and never sends a write.
 */

const root = document.getElementById('share-root');
const token = location.pathname.split('/').filter(Boolean)[1] || '';

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[ch]));

function formatDate(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function repeatText(task) {
  const freq = task.repeatFrequency || 'none';
  if (freq === 'none') return '';
  const labels = { daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year' };
  const unit = labels[freq] || freq;
  const every = Number(task.repeatInterval) || 1;
  return every === 1 ? `Repeats every ${unit}` : `Repeats every ${every} ${unit}s`;
}

function taskHtml(task) {
  const done = !!task.completedAt;
  const due = formatDate(task.dueAt);
  const repeat = repeatText(task);
  const steps = Array.isArray(task.steps) ? task.steps : [];
  return `
    <article class="share-task${done ? ' done' : ''}">
      <div class="share-task-top">
        <h3>${esc(task.title)}</h3>
        <span class="share-status">${done ? 'Done' : 'Open'}</span>
      </div>
      ${task.description ? `<p>${esc(task.description)}</p>` : ''}
      ${(due || repeat || done) ? `<div class="share-meta">
        ${due ? `<span>Due ${esc(due)}</span>` : ''}
        ${repeat ? `<span>${esc(repeat)}</span>` : ''}
        ${done ? `<span>Finished ${esc(formatDate(task.completedAt))}</span>` : ''}
      </div>` : ''}
      ${steps.length ? `<ul class="share-steps">${steps.map((step) => `
        <li class="${step.done ? 'done' : ''}">
          <span aria-hidden="true">${step.done ? '✓' : '○'}</span>
          <span>${esc(step.title)}</span>
          ${step.estimatedMinutes ? `<span class="share-mins">${esc(step.estimatedMinutes)} min</span>` : ''}
        </li>`).join('')}</ul>` : ''}
    </article>`;
}

function unavailable() {
  document.title = 'Shared field not available · Mr. TaskField';
  root.innerHTML = `
    <div class="share-msg">
      <h1>This shared field is not available</h1>
      <p>The link may be turned off, or the field was deleted. Ask the person who shared it for a new link.</p>
    </div>`;
}

function render(data) {
  const field = data.field || {};
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const open = tasks.filter((t) => !t.completedAt).sort((a, b) => {
    const ad = a.dueAt ? new Date(a.dueAt).getTime() : Infinity;
    const bd = b.dueAt ? new Date(b.dueAt).getTime() : Infinity;
    return ad - bd;
  });
  const done = tasks.filter((t) => t.completedAt).sort((a, b) =>
    new Date(b.completedAt).getTime() - new Date(a.completedAt).getTime());

  document.title = `${field.name || 'Shared field'} · Mr. TaskField (view only)`;
  root.innerHTML = `
    <header class="share-head">
      <p class="share-kicker">Read-only view</p>
      <h1><span class="share-swatch" style="background:${esc(field.color || '#9aa3b2')}"></span>${field.emoji ? `${esc(field.emoji)} ` : ''}${esc(field.name)}</h1>
      ${field.description ? `<p class="share-desc">${esc(field.description)}</p>` : ''}
      <p class="share-counts">${open.length} open · ${done.length} done</p>
    </header>
    <section class="share-section" aria-label="Open tasks">
      <h2>Open tasks</h2>
      ${open.length ? open.map(taskHtml).join('') : '<p class="share-empty">No open tasks in this field.</p>'}
    </section>
    ${done.length ? `<section class="share-section" aria-label="Done tasks">
      <h2>Done</h2>
      ${done.map(taskHtml).join('')}
    </section>` : ''}
    <p class="share-foot">This is a read-only view. You cannot change these tasks. Notes are not included.</p>`;
}

async function load() {
  if (!/^[a-f0-9]{48}$/.test(token)) {
    unavailable();
    return;
  }
  try {
    const res = await fetch(`/api/public/fields/${token}`);
    if (!res.ok) {
      unavailable();
      return;
    }
    render(await res.json());
  } catch {
    root.innerHTML = `
      <div class="share-msg">
        <h1>Could not load the shared field</h1>
        <p>Check your connection, then reload this page.</p>
      </div>`;
  }
}

load();
