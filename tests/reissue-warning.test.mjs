import test from 'node:test';
import assert from 'node:assert/strict';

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

globalThis.document = {
  getElementById() { return stubElement(); },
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

const { reissueBanner, reissueLicenceStatus, reissueSignOutText } = await import('../public/js/reissue.js');

const warning = 'The new key covers 2 devices. Activating it will sign out 2 devices of the 4 devices signed in to your account.';

test('replacement banner and Licence tab show the smaller seat count and sign-out warning when seats drop', () => {
  const notice = { at: '2026-12-17T00:00:00.000Z', seats: 4, newSeats: 2, liveDevices: 4, signedOut: 2, expiresAt: null };
  assert.equal(reissueSignOutText(notice), warning);

  const banner = reissueBanner(notice);
  assert.match(banner, /Your licence key was replaced\./);
  assert.ok(banner.includes(warning));

  const licenceStatus = reissueLicenceStatus(notice);
  assert.ok(licenceStatus.includes(warning));
});

test('replacement banner and Licence tab hide the seat warning when seats do not drop', () => {
  for (const notice of [
    { at: '2026-12-17T00:00:00.000Z', seats: 4, newSeats: 4, liveDevices: 4, signedOut: 2, expiresAt: null },
    { at: '2026-12-17T00:00:00.000Z', seats: 4, newSeats: 6, liveDevices: 4, signedOut: 2, expiresAt: null },
  ]) {
    assert.equal(reissueSignOutText(notice), '');
    const banner = reissueBanner(notice);
    assert.match(banner, /Your licence key was replaced\./);
    assert.doesNotMatch(banner, /The new key covers|Activating it will sign out|No devices will be signed out/);
    const licenceStatus = reissueLicenceStatus(notice);
    assert.match(licenceStatus, /Your licence key was replaced\./);
    assert.doesNotMatch(licenceStatus, /The new key covers|Activating it will sign out|No devices will be signed out/);
  }
});
