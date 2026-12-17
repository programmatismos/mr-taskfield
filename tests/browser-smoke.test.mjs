import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
const EMAIL = 'smoke@example.com';
const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:120.0) Gecko/20100101 Firefox/120.0';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function findBrowser() {
  if (process.env.BROWSER_PATH) {
    try { await access(process.env.BROWSER_PATH); return process.env.BROWSER_PATH; } catch { /* fall through */ }
  }
  const candidates = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  for (const candidate of candidates) {
    try { await access(candidate); return candidate; } catch { /* try the next one */ }
  }
  return null;
}

const browserPath = await findBrowser();

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

const cookieHeader = (res, name) => res.headers.getSetCookie()
  .map((part) => part.split(';')[0])
  .find((part) => part.startsWith(`${name}=`));

async function startServer(t) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-browser-server-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
      ADMIN_PATH,
      ADMIN_PASSWORD,
      AUTH_DEV: '1',
      AUTH_LINK_COOLDOWN_MS: '0',
      AUTH_LINK_HOUR_MAX: '100',
      AUTH_CALLER_MAX: '100',
      POLAR_ACCESS_TOKEN: '',
      POLAR_PRODUCT_ID: '',
      POLAR_WEBHOOK_SECRET: '',
      RESEND_API_KEY: '',
      MAIL_FROM: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stderr.on('data', (chunk) => { output += chunk; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 10_000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Server exited with code ${code}:\n${output}`));
    });
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.includes(`on http://127.0.0.1:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  t.after(async () => {
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const force = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      force.unref();
      child.once('exit', () => {
        clearTimeout(force);
        resolve();
      });
      child.kill('SIGTERM');
    });
    await rm(dataDir, { recursive: true, force: true });
  });
  return {
    base: `http://127.0.0.1:${port}`,
    adminBase: `http://127.0.0.1:${port}${ADMIN_PATH}`,
  };
}

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
}

async function adminLogin(adminBase) {
  const res = await fetch(`${adminBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  assert.equal(res.status, 200);
  const cookie = cookieHeader(res, 'mtf_admin');
  return async (urlPath, { method = 'GET', body } = {}) => fetch(`${adminBase}${urlPath}`, {
    method,
    headers: {
      cookie,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function devLinkFor(base, email, userAgent = null) {
  const res = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(userAgent ? { 'user-agent': userAgent } : {}),
    },
    body: JSON.stringify({ email }),
  });
  return (await json(res)).devLink;
}

async function signInHttp(base, email, userAgent) {
  const devLink = await devLinkFor(base, email, userAgent);
  const verify = await fetch(devLink, { redirect: 'manual', headers: { 'user-agent': userAgent } });
  assert.equal(verify.status, 302);
  return [cookieHeader(verify, 'sid'), cookieHeader(verify, 'did')].filter(Boolean).join('; ');
}

async function waitFor(check, { timeout = 15_000, label = 'condition' } = {}) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeout) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function launchBrowser(t) {
  const port = await freePort();
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-browser-profile-'));
  const child = spawn(browserPath, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--disable-extensions',
    '--mute-audio',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let output = '';
  child.stderr.on('data', (chunk) => { output += chunk; });

  let target = null;
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`Browser exited with code ${child.exitCode}:\n${output}`);
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      target = list.find((item) => item.type === 'page');
      return target;
    } catch {
      return false;
    }
  }, { label: 'browser debugging endpoint' });

  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'Browser evaluation failed');
    }
    return result.result.value;
  };
  const navigate = async (url) => {
    await send('Page.navigate', { url });
  };
  const setViewport = async (width, height = 900) => {
    await send('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false,
    });
    await evaluate(`new Promise((resolve) => requestAnimationFrame(() => resolve(true)))`);
  };

  t.after(async () => {
    try { ws.close(); } catch { /* already closed */ }
    if (child.exitCode === null) {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill('SIGTERM');
      }
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(2000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { evaluate, navigate, setViewport };
}

test('browser smoke: sign-in, sync notices and the admin Action log', {
  skip: browserPath ? false : 'No Chrome or Edge found. Set BROWSER_PATH to run this test.',
}, async (t) => {
  const server = await startServer(t);
  const admin = await adminLogin(server.adminBase);

  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Smoke Customer', seats: 3, amount: 18, currency: 'USD' },
  }), 201);
  const orderId = created.order.id;
  await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
  await json(await admin(`/api/orders/${orderId}`, { method: 'PATCH', body: { notes: 'Smoke note' } }));
  await json(await admin(`/api/orders/${orderId}`, { method: 'PATCH', body: { seats: 2 } }));
  const issued = await json(await admin('/api/licences', {
    method: 'POST',
    body: { customerEmail: 'revoked@example.com', seats: 1 },
  }), 201);
  await json(await admin(`/api/licences/${issued.licence.id}/revoke`, { method: 'POST', body: {} }));

  const seeded = await json(await admin('/api/overview'));
  const licenceKey = seeded.orders.find((o) => o.id === orderId).licence.key;
  const actionLicenceIds = seeded.actions.map((a) => a.licenceId).filter(Boolean);
  assert.equal(actionLicenceIds.length, 3, 'seeded paid edit, reissue and revoke actions');

  const page = await launchBrowser(t);

  // Admin sign-in through the form.
  await page.navigate(`${server.adminBase}/`);
  await waitFor(async () => page.evaluate(`Boolean(document.querySelector('form[data-form="login"] input[name="password"]'))`), {
    label: 'admin login form',
  });
  await page.evaluate(`(() => {
    const form = document.querySelector('form[data-form="login"]');
    form.querySelector('input[name="password"]').value = ${JSON.stringify(ADMIN_PASSWORD)};
    form.requestSubmit();
  })()`);
  await waitFor(async () => page.evaluate(`Boolean(document.querySelector('button[data-action="logout"]'))`), {
    label: 'admin dashboard after sign-in',
  });

  // Open the Action log tab and check the Licence column and action rows.
  await page.evaluate(`document.querySelector('[data-tab="actions"]').click()`);
  const actionTable = await waitFor(async () => {
    const table = await page.evaluate(`(() => {
      const t = document.querySelector('.table-wrap table');
      return t ? { head: t.querySelector('thead').innerText, body: t.querySelector('tbody').innerText } : null;
    })()`);
    return table && /licence/i.test(table.head) ? table : null;
  }, { label: 'admin Action log table' });
  assert.match(actionTable.head, /Time\s+Action\s+Order\s+Licence\s+Customer\s+Reason/i);
  assert.match(actionTable.body, /Paid order edit/);
  assert.match(actionTable.body, /Reissue/);
  assert.match(actionTable.body, /Revoke key/);
  for (const licenceId of actionLicenceIds) {
    assert.ok(actionTable.body.includes(licenceId), `the Action log shows licence ${licenceId}`);
  }

  // Customer sign-in through a one-time link.
  const devLink = await devLinkFor(server.base, EMAIL);
  await page.navigate(devLink);
  await waitFor(async () => page.evaluate(`(async () => {
    const res = await fetch('/api/auth/me');
    if (!res.ok) return false;
    const me = await res.json();
    return Boolean(me.signedIn && me.user?.email === ${JSON.stringify(EMAIL)});
  })()`), { label: 'customer sign-in' });

  // Activate the licence, create a task, and make a newer version from a second device.
  const setup = await page.evaluate(`(async () => {
    const me = await (await fetch('/api/auth/me')).json();
    const activation = await fetch('/api/account/license', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: ${JSON.stringify(licenceKey)} }),
    });
    if (!activation.ok) return { error: 'licence activation status ' + activation.status };
    const state = await (await fetch('/api/state')).json();
    const created = await fetch('/api/tasks', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fieldId: state.fields[0].id, title: 'Smoke task' }),
    });
    const data = await created.json();
    if (!created.ok) return { error: 'task creation status ' + created.status + ': ' + JSON.stringify(data) };
    const task = data.tasks.find((row) => row.title === 'Smoke task');
    return { me, task };
  })()`);
  assert.equal(setup.error, undefined, setup.error);
  assert.ok(setup.me?.user?.id);
  assert.ok(setup.task?.id, 'smoke task exists');

  const firefoxCookie = await signInHttp(server.base, EMAIL, FIREFOX_UA);
  const pushed = await fetch(`${server.base}/api/sync/push`, {
    method: 'POST',
    headers: { cookie: firefoxCookie, 'content-type': 'application/json', 'user-agent': FIREFOX_UA },
    body: JSON.stringify({
      rows: [{ entity: 'task', id: setup.task.id, baseRev: setup.task.rev, title: 'Server version from Firefox' }],
      cursor: 0,
    }),
  });
  const pushData = await json(pushed);
  assert.equal(pushData.applied.length, 1, 'second device advanced the task revision');

  // Open the Sync card, queue a stale edit and a bad new task, then sync from the button.
  await page.navigate(`${server.base}/#/settings?tab=sync`);
  await waitFor(async () => page.evaluate(`(() => {
    const button = document.querySelector('button[data-action="sync-now"]');
    const text = document.body.innerText;
    return Boolean(button && !text.includes('Local mode') && !text.includes('Checking for updates'));
  })()`), { label: 'Sync card on the Settings page' });

  await page.evaluate(`(() => {
    const rows = [
      { entity: 'task', id: ${JSON.stringify(setup.task.id)}, title: 'Browser stale edit', baseRev: ${setup.task.rev} },
      { entity: 'task', id: 'tsk-smoke-missing', title: 'Missing task', baseRev: 0 },
    ];
    localStorage.setItem('fields.sync.outbox.' + ${JSON.stringify(setup.me.user.id)}, JSON.stringify(rows));
    document.querySelector('button[data-action="sync-now"]').click();
  })()`);

  const syncText = await waitFor(async () => {
    const text = await page.evaluate(`document.querySelector('button[data-action="sync-now"]')?.closest('section.score-card')?.innerText || ''`);
    return text.includes('Another device changed the same item.')
      && text.includes('Some changes were not saved.')
      ? text
      : null;
  }, { label: 'sync conflict and reject notices' });

  assert.match(syncText, /the version from Firefox on Windows won/);
  assert.match(syncText, /Browser stale edit/);
  assert.match(syncText, /Some changes were not saved\./);
  assert.match(syncText, /Missing task/);

  // Block the network and sync again to show the error state.
  await page.evaluate(`(() => {
    window.fetch = () => Promise.reject(new TypeError('Failed to fetch'));
    document.querySelector('button[data-action="sync-now"]').click();
  })()`);
  const errorText = await waitFor(async () => {
    const text = await page.evaluate(`document.querySelector('button[data-action="sync-now"]')?.closest('section.score-card')?.innerText || ''`);
    return text.includes('This device has not synced since ')
      && text.includes('This device could not reach the server.')
      ? text
      : null;
  }, { label: 'sync error state' });
  assert.equal((errorText.match(/could not reach the server/g) || []).length, 1, 'the error line is shown once');

  for (const width of [420, 360, 320]) {
    await page.setViewport(width);
    const layout = await page.evaluate(`(() => {
      const button = document.querySelector('button[data-action="sync-now"]');
      const rect = button.getBoundingClientRect();
      const style = getComputedStyle(button);
      const card = button.closest('section.score-card')?.innerText || '';
      return {
        width: innerWidth,
        height: rect.height,
        scrollWidth: button.scrollWidth,
        clientWidth: button.clientWidth,
        whiteSpace: style.whiteSpace,
        overflowX: document.documentElement.scrollWidth > innerWidth,
        text: button.innerText.trim(),
        hasError: card.includes('This device could not reach the server.'),
      };
    })()`);
    assert.equal(layout.width, width);
    assert.equal(layout.text, 'Sync now');
    assert.ok(layout.height <= 30, `Sync now button stays on one line at ${width}px (height ${layout.height})`);
    assert.ok(layout.scrollWidth <= layout.clientWidth + 1, `Sync now text fits inside the button at ${width}px`);
    assert.equal(layout.whiteSpace, 'nowrap');
    assert.equal(layout.hasError, true, `the error state is still shown at ${width}px`);
    assert.equal(layout.overflowX, false, `the page has no horizontal overflow at ${width}px`);
  }
});
