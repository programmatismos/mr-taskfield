import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';
const EMAIL = 'delete-me@example.com';
const OTHER_EMAIL = 'keep-me@example.com';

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

async function startServer(t, extraEnv = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-account-delete-'));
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
      SUPPORT_EMAIL: '',
      SELLER_NAME: '',
      SELLER_ADDRESS: '',
      REFUND_DAYS: '',
      ...extraEnv,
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
      const force = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 1500);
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
    dataDir,
  };
}

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
}

async function signIn(base, email) {
  const linkRes = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const { devLink } = await json(linkRes);
  const verify = await fetch(devLink, { redirect: 'manual' });
  const sid = cookieHeader(verify, 'sid');
  const did = cookieHeader(verify, 'did');
  assert.equal(verify.status, 302);
  assert.ok(sid && did, 'sign-in sets session and device cookies');
  return `${sid}; ${did}`;
}

async function browserFetch(base, cookie, urlPath, { method = 'GET', body, headers = {} } = {}) {
  return fetch(`${base}${urlPath}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function adminLogin(adminBase) {
  const res = await fetch(`${adminBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: ADMIN_PASSWORD }),
  });
  await json(res);
  const cookie = cookieHeader(res, 'mtf_admin');
  assert.ok(cookie);
  return async (urlPath, { method = 'GET', body } = {}) => browserFetch(adminBase, cookie, urlPath, { method, body });
}

test('legal and support pages show the configured support email, seller and refund window without sign-in', async (t) => {
  const supportEmail = 'help@mrtaskfield.test';
  const sellerName = 'Taskfield Studio Ltd';
  const sellerAddress = '12 High Street, Bristol, BS1 1AA, UK';
  const { base } = await startServer(t, {
    SUPPORT_EMAIL: supportEmail,
    SELLER_NAME: sellerName,
    SELLER_ADDRESS: sellerAddress,
    REFUND_DAYS: '21',
  });
  const pages = [
    ['privacy', ['Privacy policy', 'Delete your account', 'Polar', 'AI keys', sellerName, sellerAddress]],
    ['terms', ['Terms of use', 'MIT License', 'No warranty and liability', 'refunds', sellerName, sellerAddress, '21-day refund window']],
    ['refunds', ['Refund rule', 'When you can ask', '21 days of the payment date', 'Full refund', 'Partial refund', 'consumer law', sellerName, sellerAddress]],
    ['support', ['Support', 'Bugs and general help', 'Delete your account', 'Reset devices', sellerName, sellerAddress]],
    ['buy', ['Buy Mr. TaskField Pro', 'Polar is the merchant of record', '21 days of payment', sellerName, sellerAddress]],
  ];
  for (const [slug, needles] of pages) {
    const urls = [`/${slug}`, `/${slug}/`, `/${slug}.html`, `/${slug[0].toUpperCase()}${slug.slice(1)}.html`];
    for (const urlPath of urls) {
      const res = await fetch(`${base}${urlPath}`);
      assert.equal(res.status, 200, urlPath);
      assert.match(res.headers.get('content-type') || '', /text\/html/);
      const html = await res.text();
      for (const needle of needles) assert.ok(html.includes(needle), `${urlPath} includes ${needle}`);
      assert.ok(html.includes(`href="mailto:${supportEmail}"`), `${urlPath} has a mailto link`);
      assert.ok(html.includes(`>${supportEmail}</a>`), `${urlPath} shows the support email`);
      assert.ok(!html.includes('{{'), `${urlPath} has no unreplaced placeholder`);
      assert.ok(!html.includes('github.com/programmatismos/mr-taskfield/issues'), `${urlPath} does not send support to GitHub Issues`);
      assert.ok(!html.includes('payment receipt or licence email'), `${urlPath} does not point to receipt emails`);
      for (const link of ['/privacy', '/terms', '/refunds', '/support']) {
        assert.ok(html.includes(`href="${link}"`), `${urlPath} links to ${link}`);
      }
    }
  }
});

test('legal and support pages show clear messages when support, seller or refund details are not set', async (t) => {
  const { base } = await startServer(t, { SUPPORT_EMAIL: '', SELLER_NAME: '', SELLER_ADDRESS: '', REFUND_DAYS: 'not-a-number' });
  for (const slug of ['privacy', 'terms', 'refunds', 'support', 'buy']) {
    for (const urlPath of [`/${slug}`, `/${slug}/`, `/${slug}.html`]) {
      const res = await fetch(`${base}${urlPath}`);
      assert.equal(res.status, 200, urlPath);
      const html = await res.text();
      assert.ok(html.includes('Support email is not set on this server.'), `${urlPath} explains the missing email`);
      assert.ok(html.includes('Seller name and address are not set on this server.'), `${urlPath} explains the missing seller`);
      assert.ok(!html.includes('mailto:'), `${urlPath} has no broken mailto link`);
      assert.ok(!html.includes('{{'), `${urlPath} has no unreplaced placeholder`);
      if (['terms', 'refunds', 'buy'].includes(slug)) assert.ok(html.includes('14 days') || html.includes('14-day'), `${urlPath} uses the default refund window`);
    }
  }
});

test('account deletion removes private data, clears cookies and keeps order records', async (t) => {
  const { base, adminBase, dataDir } = await startServer(t);
  const admin = await adminLogin(adminBase);

  const created = await json(await admin('/api/orders', {
    method: 'POST',
    body: { customerEmail: EMAIL, customerName: 'Delete Me', seats: 2, amount: 20, currency: 'USD' },
  }), 201);
  const orderId = created.order.id;
  await json(await admin(`/api/orders/${orderId}/pay`, { method: 'POST', body: {} }));
  const licenceKey = (await json(await admin('/api/overview'))).orders.find((o) => o.id === orderId).licence.key;

  const cookie = await signIn(base, EMAIL);
  const me = await json(await browserFetch(base, cookie, '/api/auth/me'));
  const userId = me.user.id;

  const fieldState = await json(await browserFetch(base, cookie, '/api/fields', {
    method: 'POST',
    body: { name: 'Private field' },
  }));
  const field = fieldState.fields.find((f) => f.name === 'Private field');
  const taskAState = await json(await browserFetch(base, cookie, '/api/tasks', {
    method: 'POST',
    body: { fieldId: field.id, title: 'Private task', steps: [{ title: 'Step one', estimatedMinutes: 10 }], notes: ['Private note'] },
  }));
  const taskA = taskAState.tasks.find((task) => task.title === 'Private task');
  await json(await browserFetch(base, cookie, '/api/tasks', {
    method: 'POST',
    body: { fieldId: field.id, title: 'Second task', dependsOn: [taskA.id] },
  }));
  await json(await browserFetch(base, cookie, '/api/account/license', {
    method: 'POST',
    body: { key: licenceKey },
  }));
  await json(await browserFetch(base, cookie, '/api/keys', {
    method: 'POST',
    body: { provider: 'openai', label: 'Test key', key: 'sk-test-12345678' },
  }));
  const token = await json(await browserFetch(base, cookie, '/api/auth/tokens', {
    method: 'POST',
    body: { name: 'Test agent' },
  }), 201);
  await json(await browserFetch(base, cookie, '/api/preferences', {
    method: 'PATCH',
    body: { priorityUrgency: 70 },
  }));
  await json(await browserFetch(base, cookie, '/api/client-errors', {
    method: 'POST',
    body: { message: 'Private error', url: '/', version: 'test' },
  }));

  // Keep another account's data untouched.
  const otherCookie = await signIn(base, OTHER_EMAIL);
  await json(await browserFetch(base, otherCookie, '/api/fields', {
    method: 'POST',
    body: { name: 'Other field' },
  }));

  // An agent token cannot delete the account.
  await json(await browserFetch(base, null, '/api/account', {
    method: 'DELETE',
    headers: { authorization: `Bearer ${token.token.token}` },
    body: { confirmEmail: EMAIL },
  }), 401);

  // The typed email must match.
  await json(await browserFetch(base, cookie, '/api/account', {
    method: 'DELETE',
    body: { confirmEmail: 'wrong@example.com' },
  }), 400);
  assert.equal((await json(await browserFetch(base, cookie, '/api/account'))).profile.email, EMAIL);

  const deleted = await browserFetch(base, cookie, '/api/account', {
    method: 'DELETE',
    body: { confirmEmail: EMAIL.toUpperCase() },
  });
  const deleteBody = await json(deleted);
  assert.equal(deleteBody.ok, true);
  assert.equal(deleteBody.removedErrors, 1);
  const cookies = deleted.headers.getSetCookie();
  assert.ok(cookies.some((part) => part.startsWith('sid=') && /Max-Age=0/i.test(part)), 'session cookie cleared');
  assert.ok(cookies.some((part) => part.startsWith('did=') && /Max-Age=0/i.test(part)), 'device cookie cleared');

  assert.equal((await browserFetch(base, cookie, '/api/account')).status, 401, 'old session is gone');
  assert.equal((await browserFetch(base, null, '/api/account', {
    method: 'DELETE',
    body: { confirmEmail: EMAIL },
  })).status, 401, 'local mode has no account to delete');

  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  try {
    for (const [table, column] of [
      ['fields', 'user_id'], ['tasks', 'user_id'], ['provider_keys', 'user_id'],
      ['user_prefs', 'user_id'], ['local_adoption', 'user_id'], ['licenses', 'user_id'],
      ['agent_tokens', 'user_id'], ['login_tokens', 'user_id'], ['sessions', 'user_id'],
      ['devices', 'user_id'], ['sync_changes', 'user_id'], ['sync_row_devices', 'user_id'],
    ]) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} = ?`).get(userId).c, 0, table);
    }
    for (const table of ['task_steps', 'task_notes', 'task_dependencies']) {
      assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE task_id = ?`).get(taskA.id).c, 0, table);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM users WHERE id = ?').get(userId).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM fields WHERE name = ?').get('Other field').c, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM tasks WHERE user_id = ?').get(userId).c, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM admin_orders WHERE id = ?').get(orderId).c, 1);
  } finally {
    db.close();
  }

  const otherState = await json(await browserFetch(base, otherCookie, '/api/state'));
  assert.ok(otherState.fields.some((f) => f.name === 'Other field'), 'other account data stays');
  assert.ok((await json(await admin('/api/overview'))).orders.some((o) => o.id === orderId), 'admin order stays');

  // A fresh sign-in with the same email starts a new, empty account.
  const freshCookie = await signIn(base, EMAIL);
  const fresh = await json(await browserFetch(base, freshCookie, '/api/account'));
  assert.notEqual(fresh.profile.id, userId);
  assert.equal(fresh.usage.fields, 0);
  assert.equal(fresh.usage.tasks, 0);
  assert.equal(fresh.license, null);
});
