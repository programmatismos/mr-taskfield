import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const REPLACEMENT = 'Your licence key was replaced. Activate the new key in Settings.';
const REMINDER = '1 reminder due — open Reminders in the sidebar.';
const SEAT_REFUSAL = 'Sign-in refused — every device seat is in use. Sign out a device below, then sign in again.';

function stubElement() {
  return {
    hidden: true,
    textContent: '',
    innerHTML: '',
    dataset: {},
    style: {},
    className: '',
    addEventListener() {},
    append() {},
    remove() {},
    setAttribute() {},
    hasAttribute() { return false; },
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
}

const toastEl = stubElement();
const liveEl = stubElement();
const appEl = stubElement();
globalThis.document = {
  getElementById(id) {
    if (id === 'toast') return toastEl;
    if (id === 'toast-live') return liveEl;
    if (id === 'app') return appEl;
    return null;
  },
  querySelector() { return null; },
  querySelectorAll() { return []; },
  createElement() { return stubElement(); },
  addEventListener() {},
  removeEventListener() {},
  documentElement: stubElement(),
  body: stubElement(),
  activeElement: null,
  visibilityState: 'visible',
};
globalThis.window = {
  addEventListener() {},
  removeEventListener() {},
  scrollY: 0,
  scrollX: 0,
};
globalThis.localStorage = {
  getItem() { return null; },
  setItem() {},
  removeItem() {},
};
globalThis.Notification = { permission: 'denied' };

const ui = await import('../public/js/ui.js');
const { store } = await import('../public/js/store.js');
const { initReminders } = await import('../public/js/reminders.js');
const { toastDuration } = ui;

test('the toast live region is present for screen readers', () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="toast-live"[^>]*role="status"[^>]*aria-live="polite"[^>]*aria-atomic="true"/);
});

test('long messages stay longer and important toasts have a higher floor', () => {
  assert.equal(toastDuration('Synced'), 2600);
  assert.ok(toastDuration('x'.repeat(100)) > 2600, 'a long message should stay longer');
  assert.equal(toastDuration('Short notice', { important: true }), 4500);
  assert.equal(toastDuration('x'.repeat(500)), 10000);
  assert.equal(toastDuration('x'.repeat(500), { action: true }), 12000);
});

test('a due reminder waits its turn while the replacement-key toast keeps its full time', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 10_000 });
  try {
    toastEl.hidden = true;
    toastEl.textContent = '';
    liveEl.textContent = '';
    store.tasks = [{
      id: 'tsk-due',
      title: 'Due reminder',
      completedAt: null,
      remindedAt: null,
      reminderMode: 'custom',
      reminderAt: new Date(9_000).toISOString(),
    }];
    const replacementMs = toastDuration(REPLACEMENT, { important: true });
    const reminderMs = toastDuration(REMINDER);

    ui.toast(REPLACEMENT, { important: true });
    assert.equal(toastEl.hidden, false);
    assert.equal(toastEl.textContent, REPLACEMENT);

    // initReminders checks due reminders 1200 ms later, inside the toast.
    initReminders({ openTask() {} });
    mock.timers.tick(1200);
    assert.equal(toastEl.textContent, REPLACEMENT, 'the reminder must wait its turn');
    assert.equal(toastEl.hidden, false);
    assert.equal(liveEl.textContent, REPLACEMENT, 'the live region should announce the toast');

    // One millisecond before the replacement toast ends, it is still on screen.
    mock.timers.tick(replacementMs - 1200 - 1);
    assert.equal(toastEl.textContent, REPLACEMENT);
    assert.equal(toastEl.hidden, false);

    // At its end time the replacement toast hides and the waiting reminder shows.
    mock.timers.tick(1);
    assert.equal(toastEl.textContent, REMINDER);
    assert.equal(toastEl.hidden, false);
    mock.timers.tick(20);
    assert.equal(liveEl.textContent, REMINDER);

    // The reminder toast gets its own full time, then hides.
    mock.timers.tick(reminderMs - 21);
    assert.equal(toastEl.hidden, false);
    mock.timers.tick(1);
    assert.equal(toastEl.hidden, true);
  } finally {
    mock.timers.reset();
  }
});

test('a boot notice like seat refusal waits behind the replacement-key toast', async () => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 20_000 });
  try {
    toastEl.hidden = true;
    toastEl.textContent = '';
    liveEl.textContent = '';
    const replacementMs = toastDuration(REPLACEMENT, { important: true });
    const refusalMs = toastDuration(SEAT_REFUSAL, { important: true });

    ui.toast(REPLACEMENT, { important: true });
    ui.toast(SEAT_REFUSAL, { important: true });
    assert.equal(toastEl.textContent, REPLACEMENT);

    mock.timers.tick(replacementMs - 1);
    assert.equal(toastEl.textContent, REPLACEMENT);
    assert.equal(toastEl.hidden, false);

    mock.timers.tick(1);
    assert.equal(toastEl.textContent, SEAT_REFUSAL);
    assert.equal(toastEl.hidden, false);
    mock.timers.tick(20);
    assert.equal(liveEl.textContent, SEAT_REFUSAL);

    mock.timers.tick(refusalMs - 21);
    assert.equal(toastEl.hidden, false);
    mock.timers.tick(1);
    assert.equal(toastEl.hidden, true);
  } finally {
    mock.timers.reset();
  }
});
