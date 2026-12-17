import { store, api, formatDateTime } from './store.js';
import { esc, toast, toastAction, openPopover, toastBusy, toastRemaining } from './ui.js';
import { icon } from './icons.js';

/*
 * A reminder is only useful when it reaches the person. The app checks the
 * stored reminder times on load, every thirty seconds, and when the tab comes
 * back. A due reminder shows a browser notification; the sidebar bell counts
 * the ones still waiting, so the count is visible even when alerts are off.
 */

let timer = null;
let toastWait = null;
let openTaskCb = null;
let saidThisSession = 0;

const at = (iso) => new Date(iso).getTime();
const hasReminder = (t) => !t.completedAt && !t.remindedAt
  && t.reminderMode && t.reminderMode !== 'off' && !!t.reminderAt;

/** Reminders whose moment has come and that have not been shown yet. */
export function dueReminders() {
  const now = Date.now();
  return (store.tasks || []).filter((t) => hasReminder(t) && at(t.reminderAt) <= now)
    .sort((a, b) => at(a.reminderAt) - at(b.reminderAt));
}

/** Reminders still to come, inside the next seven days. */
function upcomingReminders(days = 7) {
  const now = Date.now();
  const until = now + days * 86400000;
  return (store.tasks || []).filter((t) => hasReminder(t) && at(t.reminderAt) > now && at(t.reminderAt) <= until)
    .sort((a, b) => at(a.reminderAt) - at(b.reminderAt));
}

/** Paints the sidebar count. Called after every render and every check. */
export function refreshReminderBadge() {
  const count = dueReminders().length;
  document.querySelectorAll('[data-reminder-count]').forEach((el) => {
    el.textContent = String(count);
    el.hidden = count === 0;
  });
  document.querySelector('[data-nav-reminders]')?.classList.toggle('due', count > 0);
}

export const notificationsAllowed = () => typeof Notification !== 'undefined'
  && Notification.permission === 'granted';

export async function askNotifications() {
  if (typeof Notification === 'undefined') {
    toast('This browser cannot show alerts. The bell still counts reminders.');
    return false;
  }
  if (Notification.permission === 'denied') {
    toast('Alerts are blocked for this site. Allow them in the browser settings.');
    return false;
  }
  let answer = 'default';
  try { answer = await Notification.requestPermission(); } catch { /* older browsers */ }
  if (answer !== 'granted') {
    toast('Alerts are off. The bell still counts reminders.');
    return false;
  }
  toast('Browser alerts are on');
  await checkReminders();
  return true;
}

/** Shows what is due, then marks it shown so it does not repeat. */
export async function checkReminders() {
  refreshReminderBadge();
  const due = dueReminders();
  if (!due.length || !openTaskCb) return;

  if (!notificationsAllowed()) {
    // One line per page load, not one per check. A browser that never asked
    // gets the switch right on the toast, so the alerts are one click away.
    if (!saidThisSession) {
      // Let the toast on screen finish first, so it keeps its full time.
      if (toastBusy()) {
        clearTimeout(toastWait);
        toastWait = setTimeout(checkReminders, toastRemaining() + 50);
        return;
      }
      saidThisSession = 1;
      const count = `${due.length} reminder${due.length === 1 ? '' : 's'} due`;
      const canAsk = typeof Notification !== 'undefined' && Notification.permission === 'default';
      if (canAsk) toastAction(count, 'Turn on alerts', askNotifications);
      else toast(`${count} — open Reminders in the sidebar.`);
    }
    return;
  }

  // A burst of old reminders must not fill the screen.
  const batch = due.slice(0, 3);
  for (const task of batch) {
    try {
      const note = new Notification('Mr. TaskField', {
        body: task.title,
        tag: task.id,
        icon: '/logo.svg',
      });
      note.onclick = () => {
        window.focus();
        if (openTaskCb) openTaskCb(task.id);
        note.close();
      };
    } catch { /* a refused alert still leaves the badge and the list */ }
  }
  for (const task of batch) {
    try { await api.markReminded(task.id); } catch { /* the badge keeps counting it */ }
  }
  refreshReminderBadge();
}

/** The bell: what is due, what is next, and the switch for alerts. */
export function openRemindersPanel(anchor) {
  const due = dueReminders();
  const soon = upcomingReminders();
  const line = (t) => `
      <button data-open-reminder="${t.id}" title="${esc(t.title)}">
        ${icon('bell', 14)}
        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(t.title)}</span>
        <span class="small muted" style="flex:none">${esc(formatDateTime(t.reminderAt))}</span>
      </button>`;
  const footer = typeof Notification === 'undefined'
    ? '<div class="small muted" style="padding:6px 8px">This browser cannot show alerts.</div>'
    : notificationsAllowed()
      ? '<div class="small muted" style="padding:6px 8px">Browser alerts are on.</div>'
      : `<button data-reminder-allow>${icon('bell', 14)} Turn on browser alerts</button>`;

  const html = `
    <div class="menu" role="menu" style="min-width:300px">
      <div class="small muted" style="padding:4px 8px">${due.length ? `${due.length} due now` : 'Nothing due now'}</div>
      ${due.map(line).join('')}
      ${soon.length ? `<div class="sep"></div><div class="small muted" style="padding:4px 8px">Next seven days</div>${soon.map(line).join('')}` : ''}
      ${!due.length && !soon.length ? '<div class="small muted" style="padding:4px 8px">Set a reminder on a task and it shows here.</div>' : ''}
      <div class="sep"></div>
      ${footer}
    </div>`;

  openPopover(anchor, html, {
    align: 'left',
    onMount(el, close) {
      el.addEventListener('click', async (ev) => {
        const open = ev.target.closest('[data-open-reminder]');
        if (open) {
          close();
          if (openTaskCb) openTaskCb(open.dataset.openReminder);
          return;
        }
        if (ev.target.closest('[data-reminder-allow]')) {
          await askNotifications();
          close();
        }
      });
    },
  });
}

export function initReminders({ openTask } = {}) {
  openTaskCb = openTask || null;
  // Every render replaces the sidebar, so the count is painted again with it.
  const app = document.getElementById('app');
  if (app && typeof MutationObserver !== 'undefined') {
    new MutationObserver(refreshReminderBadge).observe(app, { childList: true });
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkReminders();
  });
  if (!timer) timer = setInterval(checkReminders, 30000);
  // After the first paint, so a toast does not collide with the boot one.
  setTimeout(checkReminders, 1200);
}
