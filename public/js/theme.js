/*
 * Light and dark, chosen in the sidebar and remembered per browser.
 *
 * The palette lives in styles.css as tokens under `:root` and `:root[data-theme="dark"]`,
 * and the attribute on <html> is the single source of truth — index.html sets it from
 * the same key before the first paint, so a reload does not flash the other theme.
 */
const KEY = 'fields.theme';

/** Sets the theme and remembers it; anything but "dark" is light. */
export function applyTheme(choice) {
  const next = choice === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem(KEY, next); } catch { /* private mode */ }
}

/** Applies the stored choice at start-up, without writing one on a first visit. */
export function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(KEY); } catch { /* private mode */ }
  document.documentElement.dataset.theme = saved === 'dark' ? 'dark' : 'light';
}
