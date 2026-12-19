import { icon } from './icons.js';
import { store, openCountIn, openTasks, VIEWS } from './store.js';
import { esc, onEscape } from './ui.js';

export function openPalette({ onChoose }) {
  const items = [
    { kind: 'all', label: 'All tasks', count: openTasks().length, icon: 'inbox' },
    ...VIEWS.map((v) => ({ kind: 'view', id: v.key, label: `Show ${v.label.toLowerCase()}`, icon: 'target' })),
    ...store.fields.map((f) => ({ kind: 'field', id: f.id, label: `${f.emoji ? `${f.emoji} ` : ''}${f.name}`, count: openCountIn(f.id), color: f.color, icon: 'layers' })),
    ...store.tasks.filter((t) => !t.completedAt).map((t) => ({ kind: 'task', id: t.id, label: t.title, icon: 'check' })),
    { kind: 'new', label: 'New task', icon: 'plus' },
  ];

  const backdrop = document.createElement('div');
  backdrop.className = 'palette-backdrop';
  backdrop.innerHTML = `
    <div class="palette" role="dialog" aria-modal="true" aria-label="Quick search">
      <input type="text" placeholder="Quick search…" aria-label="Quick search" autocomplete="off">
      <div class="palette-list" role="listbox"></div>
      <div class="palette-foot"><span>↑↓ move · ↵ open · Esc close</span><span>type to filter</span></div>
    </div>`;
  document.body.appendChild(backdrop);

  const input = backdrop.querySelector('input');
  const list = backdrop.querySelector('.palette-list');
  let filtered = items;
  let cursor = 0;

  const paint = () => {
    list.innerHTML = filtered.length
      ? filtered.map((item, i) => `
        <button class="palette-item" role="option" aria-selected="${i === cursor}" data-index="${i}">
          <span style="color:${item.color || 'var(--muted)'}">${icon(item.icon, 14)}</span>
          <span class="grow">${esc(item.label)}</span>
          ${item.count !== undefined ? `<small>${item.count}</small>` : ''}
        </button>`).join('')
      : '<div class="palette-empty">Nothing matches that.</div>';
  };

  const close = () => {
    backdrop.remove();
    offEscape();
    document.removeEventListener('keydown', onKey, true);
  };

  const choose = (item) => {
    if (!item) return;
    close();
    onChoose(item);
  };

  const offEscape = onEscape(close);

  const onKey = (ev) => {
    if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      cursor = Math.min(cursor + 1, filtered.length - 1);
      paint();
    } else if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      cursor = Math.max(cursor - 1, 0);
      paint();
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      choose(filtered[cursor]);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      close();
    }
  };

  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    filtered = items.filter((i) => i.label.toLowerCase().includes(q));
    cursor = 0;
    paint();
  });
  list.addEventListener('click', (ev) => {
    const btn = ev.target.closest('[data-index]');
    if (btn) choose(filtered[Number(btn.dataset.index)]);
  });
  backdrop.addEventListener('mousedown', (ev) => { if (ev.target === backdrop) close(); });
  document.addEventListener('keydown', onKey, true);

  paint();
  input.focus();
}
