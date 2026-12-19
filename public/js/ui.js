import { icon } from './icons.js';

export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[c]));

const overlay = document.getElementById('overlay');
const toastEl = document.getElementById('toast');
const toastLive = document.getElementById('toast-live');
/* ---------- toasts: one at a time, in order, so none cuts another short ---------- */

const TOAST_MS = 2600;
const TOAST_ACTION_MS = 6000;
const TOAST_IMPORTANT_MS = 4500;
const TOAST_MAX_MS = 10000;
const TOAST_ACTION_MAX_MS = 12000;
const TOAST_MS_PER_CHAR = 55;
let toastTimer;
let toastLiveTimer;
let currentToast = null;
const toastQueue = [];

/** Longer messages stay up longer; important ones have a higher floor. */
export function toastDuration(message, { action = false, important = false } = {}) {
  const base = action ? TOAST_ACTION_MS : (important ? TOAST_IMPORTANT_MS : TOAST_MS);
  const max = action ? TOAST_ACTION_MAX_MS : TOAST_MAX_MS;
  const read = String(message ?? '').length * TOAST_MS_PER_CHAR;
  return Math.min(max, Math.max(base, read));
}

function announceToast(item) {
  if (!toastLive) return;
  // Clear first, then set after a tick, so a repeated message is announced again.
  toastLive.textContent = '';
  clearTimeout(toastLiveTimer);
  toastLiveTimer = setTimeout(() => {
    toastLive.textContent = item.label ? `${item.message}. ${item.label}.` : item.message;
  }, 20);
}

function finishToast(item) {
  if (item && currentToast !== item) return;
  clearTimeout(toastTimer);
  toastTimer = null;
  currentToast = null;
  toastEl.hidden = true;
  showNextToast();
}

function showNextToast() {
  if (currentToast || !toastQueue.length) return;
  currentToast = toastQueue.shift();
  const item = currentToast;
  if (item.label) {
    toastEl.innerHTML = '';
    const text = document.createElement('span');
    text.textContent = item.message;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = item.label;
    btn.addEventListener('click', async () => {
      if (currentToast !== item) return;
      finishToast(item);
      await item.onAction();
    });
    toastEl.append(text, btn);
  } else {
    toastEl.textContent = item.message;
  }
  toastEl.hidden = false;
  announceToast(item);
  toastTimer = setTimeout(() => finishToast(item), item.duration);
}

export function toast(message, { important = false } = {}) {
  toastQueue.push({ message, duration: toastDuration(message, { important }) });
  showNextToast();
}

/** A toast with one action button, e.g. Undo after a delete. */
export function toastAction(message, label, onAction, { important = false } = {}) {
  // An action such as Undo must be usable at once, not after earlier messages.
  if (currentToast) {
    clearTimeout(toastTimer);
    currentToast = null;
    toastEl.hidden = true;
  }
  toastQueue.unshift({ message, label, onAction, duration: toastDuration(message, { action: true, important }) });
  showNextToast();
}

/* ---------- Escape stack: the topmost surface eats the key ---------- */

const escapeStack = [];

export function onEscape(handler) {
  escapeStack.push(handler);
  return () => {
    const i = escapeStack.indexOf(handler);
    if (i >= 0) escapeStack.splice(i, 1);
  };
}

export function handleEscape() {
  const top = escapeStack[escapeStack.length - 1];
  if (!top) return false;
  top();
  return true;
}

/* ---------- popovers ---------- */

let openPop = null;

export function closePopover() {
  if (!openPop) return;
  const pop = openPop;
  openPop = null;
  if (pop.cleanup) pop.cleanup();
  pop.el.remove();
  if (pop.onClose) pop.onClose();
}

export function openPopover(anchor, html, { align = 'right', onMount, onClose } = {}) {
  closePopover();
  const el = document.createElement('div');
  el.className = 'popover';
  el.setAttribute('role', 'dialog');
  el.innerHTML = html;
  document.body.appendChild(el);

  const rect = anchor.getBoundingClientRect();
  const width = el.offsetWidth;
  const top = rect.bottom + window.scrollY + 6;
  let left = align === 'right' ? rect.right + window.scrollX - width : rect.left + window.scrollX;
  left = Math.max(8, Math.min(left, window.scrollX + document.documentElement.clientWidth - width - 8));
  el.style.top = `${top}px`;
  el.style.left = `${left}px`;

  const offEscape = onEscape(() => { closePopover(); anchor.focus(); });
  const onDocClick = (ev) => {
    if (el.contains(ev.target) || anchor.contains(ev.target)) return;
    closePopover();
  };
  setTimeout(() => document.addEventListener('mousedown', onDocClick), 0);

  openPop = {
    el,
    onClose,
    cleanup: () => {
      document.removeEventListener('mousedown', onDocClick);
      offEscape();
    },
  };

  el.addEventListener('click', (ev) => {
    if (ev.target.closest('[data-pop-close]')) {
      closePopover();
      anchor.focus();
    }
  });

  if (onMount) onMount(el, () => closePopover());
  const focusTarget = el.querySelector('[autofocus]') || el.querySelector('input, select, textarea, button');
  if (focusTarget) focusTarget.focus();
  return { el, close: () => closePopover() };
}

/* ---------- dialogs ---------- */

export function openDialog({ title, sub = '', body, footer = '', wide = false, className = '', onMount, onClose }) {
  const opener = document.activeElement;
  const backdrop = document.createElement('div');
  backdrop.className = 'backdrop';
  backdrop.innerHTML = `
    <div class="dialog ${wide ? 'wide' : ''} ${className}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="dialog-head">
        <div>
          <h2>${esc(title)}</h2>
          ${sub ? `<p class="sub">${esc(sub)}</p>` : ''}
        </div>
        <button class="btn btn-ghost btn-sm" style="margin-left:auto" data-dialog-close aria-label="Close">${icon('x', 16)}</button>
      </div>
      <div class="dialog-body">${body}</div>
      ${footer ? `<div class="dialog-foot">${footer}</div>` : ''}
    </div>`;
  overlay.appendChild(backdrop);

  const close = (result) => {
    backdrop.remove();
    offEscape();
    document.removeEventListener('keydown', onKey);
    if (opener && opener.focus) opener.focus();
    if (onClose) onClose(result);
  };

  const offEscape = onEscape(() => close('escape'));

  const onKey = (ev) => {
    if (ev.key !== 'Tab' || !backdrop.isConnected) return;
    const focusables = [...backdrop.querySelectorAll('button, input, select, textarea, a[href]')]
      .filter((n) => !n.disabled && n.offsetParent !== null);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
    else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
  };
  document.addEventListener('keydown', onKey);

  backdrop.addEventListener('click', (ev) => {
    if (ev.target === backdrop || ev.target.closest('[data-dialog-close]')) close('dismiss');
  });

  if (onMount) onMount(backdrop, close);
  const target = backdrop.querySelector('[autofocus]') || backdrop.querySelector('input, textarea, select, button');
  if (target) target.focus();
  return { close, el: backdrop };
}

/* ---------- score tooltips ---------- */

export function mountTips(root = document.body) {
  let tip = null;
  const hide = () => { if (tip) { tip.remove(); tip = null; } };
  const show = (target) => {
    if (!target || target.hasAttribute('data-notip')) { hide(); return; }
    hide();
    tip = document.createElement('div');
    tip.className = 'score-tip';
    tip.textContent = target.dataset.tip;
    document.body.appendChild(tip);
    const r = target.getBoundingClientRect();
    tip.style.left = `${r.left + r.width / 2 + window.scrollX}px`;
    tip.style.top = `${r.top + window.scrollY - 4}px`;
  };
  root.addEventListener('mouseover', (ev) => show(ev.target.closest('[data-tip]')));
  root.addEventListener('mouseout', (ev) => {
    if (ev.target.closest('[data-tip]')) hide();
  });
  // The same tip for a keyboard: a tip target can take focus and show it.
  // Focusing can scroll the page, and a scroll hides tips, so that one scroll
  // is ignored.
  let quietScrollUntil = 0;
  root.addEventListener('focusin', (ev) => {
    const target = ev.target.closest('[data-tip]');
    if (!target) return;
    quietScrollUntil = Date.now() + 400;
    show(target);
  });
  root.addEventListener('focusout', (ev) => {
    if (ev.target.closest('[data-tip]')) hide();
  });
  document.addEventListener('scroll', () => {
    if (Date.now() > quietScrollUntil) hide();
  }, true);
}
