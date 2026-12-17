import { esc } from './ui.js';

const deviceCount = (n) => `${n} device${n === 1 ? '' : 's'}`;

// Warn when the replacement key has fewer seats than the old one.
export function reissueSignOutText(notice) {
  if (!notice || notice.newSeats >= notice.seats) return '';
  if (!notice.signedOut) {
    return `The new key covers ${deviceCount(notice.newSeats)}. No devices will be signed out when you activate it.`;
  }
  return `The new key covers ${deviceCount(notice.newSeats)}. Activating it will sign out ${deviceCount(notice.signedOut)} of the ${deviceCount(notice.liveDevices)} signed in to your account.`;
}

// Shown on every Settings tab while the store's replacement key is not activated.
export function reissueBanner(notice) {
  if (!notice) return '';
  const signOut = reissueSignOutText(notice);
  return `<div class="banner warn" style="margin-bottom:12px">
            <div class="stack" style="gap:6px">
              <span><b>Your licence key was replaced.</b> Your old key no longer works. Your devices are still signed in. Activate the new key from the store on the Licence tab to keep Pro.${signOut ? ` ${esc(signOut)}` : ''}</span>
              <div><button class="btn btn-sm" data-action="settings-tab" data-tab="license">Activate new key</button></div>
            </div>
          </div>`;
}

// Shown on the Licence tab while the account has no active licence and a replacement is pending.
export function reissueLicenceStatus(notice) {
  const signOut = notice ? reissueSignOutText(notice) : '';
  return `<span class="small warn">Your licence key was replaced. Activate the new key from the store to keep Pro. Your devices stay signed in until you do.${signOut ? ` ${esc(signOut)}` : ''}</span>`;
}
