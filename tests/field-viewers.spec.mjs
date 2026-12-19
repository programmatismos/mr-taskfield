import { test, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OWNER_EMAIL = 'owner-ui@example.com';
const VIEWER_EMAIL = 'viewer-ui@example.com';

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

const cookieValue = (res, name) => {
  const part = res.headers.getSetCookie().map((h) => h.split(';')[0]).find((h) => h.startsWith(`${name}=`));
  return part ? part.slice(name.length + 1) : null;
};

async function startServer() {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-viewers-browser-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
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
  return {
    base: `http://127.0.0.1:${port}`,
    async stop() {
      await new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        const force = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
        force.unref();
        child.once('exit', () => { clearTimeout(force); resolve(); });
        child.kill('SIGTERM');
      });
      await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

async function signInCookies(base, email) {
  const linkRes = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const { devLink } = await linkRes.json();
  const verify = await fetch(devLink, { redirect: 'manual' });
  expect(verify.status).toBe(302);
  const sid = cookieValue(verify, 'sid');
  const did = cookieValue(verify, 'did');
  expect(sid && did).toBeTruthy();
  return { sid, did, header: `sid=${sid}; did=${did}` };
}

async function api(base, cookie, urlPath, { method = 'GET', body } = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(res.ok, `${method} ${urlPath} -> ${res.status}`).toBeTruthy();
  return res.json();
}

async function contextWithCookies(browser, base, cookies) {
  const context = await browser.newContext();
  await context.addCookies([
    { name: 'sid', value: cookies.sid, url: base },
    { name: 'did', value: cookies.did, url: base },
  ]);
  return context;
}

test('owner shares a field with a viewer account and the viewer sees it read-only', async ({ browser }) => {
  const server = await startServer();
  try {
    const ownerAuth = await signInCookies(server.base, OWNER_EMAIL);
    const viewerAuth = await signInCookies(server.base, VIEWER_EMAIL);

    const state = await api(server.base, ownerAuth.header, '/api/fields', {
      method: 'POST', body: { name: 'Team Plan', description: 'Shared with a viewer' },
    });
    const field = state.fields.find((f) => f.name === 'Team Plan');
    const privateState = await api(server.base, ownerAuth.header, '/api/fields', {
      method: 'POST', body: { name: 'Owner Secret', description: 'Private' },
    });
    const privateField = privateState.fields.find((f) => f.name === 'Owner Secret');
    const withTask = await api(server.base, ownerAuth.header, '/api/tasks', {
      method: 'POST',
      body: {
        fieldId: field.id,
        title: 'Visible task',
        description: 'Read this only',
        steps: [{ title: 'Step one', estimatedMinutes: 10 }],
      },
    });
    const task = withTask.tasks.find((t) => t.title === 'Visible task');
    await api(server.base, ownerAuth.header, `/api/tasks/${task.id}/notes`, {
      method: 'POST', body: { body: 'Note for the viewer' },
    });
    await api(server.base, ownerAuth.header, '/api/tasks', {
      method: 'POST', body: { fieldId: privateField.id, title: 'Hidden task' },
    });

    // Owner adds the viewer in the Edit field dialog.
    const ownerContext = await contextWithCookies(browser, server.base, ownerAuth);
    const ownerPage = await ownerContext.newPage();
    await ownerPage.goto(`${server.base}/#/field/${field.id}`);
    await ownerPage.getByRole('button', { name: 'Edit field' }).click();
    await expect(ownerPage.locator('[data-field-viewers]')).toBeVisible();
    await ownerPage.locator('[data-viewer-email]').fill(VIEWER_EMAIL);
    await ownerPage.locator('[data-viewer-add]').click();
    await expect(ownerPage.locator('[data-viewer-remove]')).toBeVisible();
    await expect(ownerPage.locator('[data-field-viewers]')).toContainText(VIEWER_EMAIL);

    // Viewer signs in, sees the shared field in the sidebar and fields page.
    const viewerContext = await contextWithCookies(browser, server.base, viewerAuth);
    const viewerPage = await viewerContext.newPage();
    await viewerPage.goto(`${server.base}/#/fields`);
    await expect(viewerPage.locator('.field-card-title', { hasText: 'Team Plan' })).toBeVisible();
    await expect(viewerPage.locator('.field-card', { hasText: 'Team Plan' }).getByText('View only')).toBeVisible();
    await expect(viewerPage.getByText('Owner Secret')).toHaveCount(0);
    await expect(viewerPage.locator(`[data-action="edit-field"][data-id="${field.id}"]`)).toHaveCount(0);
    await expect(viewerPage.locator(`[data-action="delete-field"][data-id="${field.id}"]`)).toHaveCount(0);

    // The shared field page is read-only: content visible, no edit controls.
    await viewerPage.goto(`${server.base}/#/field/${field.id}`);
    await expect(viewerPage.locator(`[data-readonly-field="${field.id}"]`)).toBeVisible();
    await expect(viewerPage.getByText('Shared by owner-ui@example.com')).toBeVisible();
    await expect(viewerPage.getByText('Visible task')).toBeVisible();
    await expect(viewerPage.getByText('Read this only')).toBeVisible();
    await expect(viewerPage.getByText('Step one')).toBeVisible();
    await expect(viewerPage.getByText('Note for the viewer')).toHaveCount(0);
    await expect(viewerPage.getByRole('button', { name: 'Edit field' })).toHaveCount(0);
    await expect(viewerPage.getByRole('button', { name: 'New task' })).toHaveCount(0);
    await expect(viewerPage.locator('[data-action="toggle-complete"], [data-action="open-task"], [data-action="row-menu"]')).toHaveCount(0);
    await expect(viewerPage.locator('form.capture, input, textarea, select')).toHaveCount(0);
    await expect(viewerPage.getByText('Hidden task')).toHaveCount(0);
    await expect(viewerPage.getByText('Owner Secret')).toHaveCount(0);

    // A direct task address for the shared task goes to the read-only field page.
    await viewerPage.goto(`${server.base}/#/task/${task.id}`);
    await expect(viewerPage).toHaveURL(new RegExp(`#/field/${field.id}$`));
    await expect(viewerPage.locator(`[data-readonly-field="${field.id}"]`)).toBeVisible();
    await expect(viewerPage.locator('form')).toHaveCount(0);

    // With no own fields, #/task/new goes to the shared field page, not a form.
    await viewerPage.goto(`${server.base}/#/task/new`);
    await expect(viewerPage).toHaveURL(new RegExp(`#/field/${field.id}$`));
    await expect(viewerPage.locator('[data-readonly-field]')).toBeVisible();
    await expect(viewerPage.locator('form')).toHaveCount(0);

    // With an own field, the task form opens there and hides the view-only field.
    const ownState = await api(server.base, viewerAuth.header, '/api/fields', {
      method: 'POST', body: { name: 'Viewer Own' },
    });
    const ownField = ownState.fields.find((f) => f.name === 'Viewer Own');
    await viewerPage.reload();
    await viewerPage.goto(`${server.base}/#/task/new?field=${ownField.id}`);
    await expect(viewerPage.locator('#title-input')).toBeVisible();
    await expect(viewerPage.locator('#field-select option')).toHaveCount(1);
    await expect(viewerPage.locator('#field-select option').first()).toHaveText('Viewer Own');
    await expect(viewerPage.locator('#field-select')).not.toContainText('Team Plan');

    // Shared tasks do not leak into the viewer's all-tasks workspace.
    await viewerPage.goto(`${server.base}/#/all`);
    await expect(viewerPage.getByText('Visible task')).toHaveCount(0);
    await expect(viewerPage.getByText('Hidden task')).toHaveCount(0);

    // Owner removes the viewer; after reload the field is gone for the viewer.
    await ownerPage.locator('[data-viewer-remove]').click();
    await expect(ownerPage.locator('[data-field-viewers]')).toContainText('No account viewers yet.');

    await viewerPage.goto(`${server.base}/#/fields`);
    await viewerPage.reload();
    await expect(viewerPage.getByText('Team Plan')).toHaveCount(0);
    await expect(viewerPage.getByText('Owner Secret')).toHaveCount(0);

    await ownerContext.close();
    await viewerContext.close();
  } finally {
    await server.stop();
  }
});
