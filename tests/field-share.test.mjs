import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ADMIN_PATH = '/mtf-admin-test';
const ADMIN_PASSWORD = 'test-admin-password-123';

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startServer(t, extraEnv = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-share-server-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dataDir,
      LICENSE_SECRET: 'test-license-secret-xyz',
      POLAR_ACCESS_TOKEN: '',
      POLAR_PRODUCT_ID: '',
      POLAR_WEBHOOK_SECRET: '',
      RESEND_API_KEY: '',
      MAIL_FROM: '',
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
      const mainUp = output.includes(`on http://127.0.0.1:${port}`);
      const edgeUp = !extraEnv.PUBLIC_PORT || output.includes(`Public edge on http://127.0.0.1:${extraEnv.PUBLIC_PORT}`);
      if (mainUp && edgeUp) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  t.after(async () => {
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      const force = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
      force.unref();
      child.once('exit', () => { clearTimeout(force); resolve(); });
      child.kill('SIGTERM');
    });
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { base: `http://127.0.0.1:${port}` };
}

async function json(res, expectedStatus = 200) {
  const data = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(data));
  return data;
}

async function call(base, urlPath, { method = 'GET', body } = {}) {
  return fetch(`${base}${urlPath}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('a shared field has a read-only public view with only its own live tasks', async (t) => {
  const server = await startServer(t);

  const created = await json(await call(server.base, '/api/fields', {
    method: 'POST',
    body: { name: 'Public roadmap', description: 'What we ship next', color: '#2f4fd0', emoji: '🚀' },
  }));
  const field = created.fields.find((f) => f.name === 'Public roadmap');
  assert.ok(field);
  assert.equal(field.shareToken, null, 'a new field is private');

  const otherFieldRes = await json(await call(server.base, '/api/fields', {
    method: 'POST',
    body: { name: 'Private field', description: 'Not for sharing' },
  }));
  const otherField = otherFieldRes.fields.find((f) => f.name === 'Private field');

  const withTask = await json(await call(server.base, '/api/tasks', {
    method: 'POST',
    body: {
      fieldId: field.id,
      title: 'Ship the help page',
      description: 'Write and publish it',
      dueAt: '2027-01-15T10:00:00.000Z',
      steps: [
        { title: 'Draft the text', estimatedMinutes: 30 },
        { title: 'Review it', estimatedMinutes: 15, done: true },
      ],
    },
  }));
  const task = withTask.tasks.find((x) => x.title === 'Ship the help page');
  await json(await call(server.base, `/api/tasks/${task.id}/notes`, {
    method: 'POST',
    body: { body: 'Secret note that must not be public' },
  }));
  await json(await call(server.base, '/api/tasks', {
    method: 'POST',
    body: { fieldId: otherField.id, title: 'Other field task' },
  }));
  const withDone = await json(await call(server.base, '/api/tasks', {
    method: 'POST',
    body: { fieldId: field.id, title: 'Finished item' },
  }));
  const doneTask = withDone.tasks.find((x) => x.title === 'Finished item');
  await json(await call(server.base, `/api/tasks/${doneTask.id}/complete`, { method: 'POST', body: {} }));

  const shared = await json(await call(server.base, `/api/fields/${field.id}/share`, { method: 'POST' }));
  assert.match(shared.shareToken, /^[a-f0-9]{48}$/);
  const token = shared.shareToken;
  // Asking again keeps the same link.
  const again = await json(await call(server.base, `/api/fields/${field.id}/share`, { method: 'POST' }));
  assert.equal(again.shareToken, token);

  // Anyone with the link can read the view without a session.
  const viewRes = await call(server.base, `/api/public/fields/${token}`);
  assert.equal(viewRes.status, 200);
  assert.equal(viewRes.headers.get('cache-control'), 'no-store');
  assert.equal(viewRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  const view = await viewRes.json();
  assert.equal(view.field.name, 'Public roadmap');
  assert.equal(view.field.description, 'What we ship next');
  const titles = view.tasks.map((x) => x.title).sort();
  assert.deepEqual(titles, ['Finished item', 'Ship the help page']);
  const publicTask = view.tasks.find((x) => x.title === 'Ship the help page');
  assert.equal(publicTask.description, 'Write and publish it');
  assert.equal(publicTask.steps.length, 2);
  assert.equal(publicTask.steps[0].title, 'Draft the text');
  assert.equal(publicTask.steps[1].done, true);
  const finished = view.tasks.find((x) => x.title === 'Finished item');
  assert.ok(finished.completedAt);
  const raw = JSON.stringify(view);
  assert.ok(!raw.includes('Secret note'), 'notes stay private');
  assert.ok(!raw.includes('Other field task'), 'other fields stay private');
  assert.ok(!raw.includes('Private field'), 'other fields stay private');
  assert.ok(!raw.includes('reminder'), 'no reminder settings');

  // The public response carries only what the share page shows.
  assert.deepEqual(Object.keys(view.field).sort(), ['color', 'description', 'emoji', 'name']);
  for (const publicTask of view.tasks) {
    assert.deepEqual(Object.keys(publicTask).sort(), [
      'completedAt', 'description', 'dueAt', 'repeatFrequency', 'repeatInterval', 'steps', 'title',
    ]);
    for (const step of publicTask.steps) {
      assert.deepEqual(Object.keys(step).sort(), ['done', 'estimatedMinutes', 'title']);
    }
  }
  for (const hidden of ['urgency', 'value', 'interest', 'influence', 'duration', 'durationSource', 'goalHorizon', 'createdAt', 'updatedAt', 'seriesId', 'id']) {
    assert.ok(!raw.includes(`"${hidden}"`), `public response omits ${hidden}`);
  }

  // The public API is read-only.
  assert.equal((await call(server.base, `/api/public/fields/${token}`, { method: 'POST', body: {} })).status, 404);
  assert.equal((await call(server.base, `/api/public/fields/${token}`, { method: 'DELETE' })).status, 404);

  // The page shell is served for the share address and is marked noindex.
  const pageRes = await call(server.base, `/share/${token}`);
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get('content-type'), /text\/html/);
  assert.equal(pageRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  const pageHtml = await pageRes.text();
  assert.ok(pageHtml.includes('/js/share.js'));

  // A wrong or turned-off link gives 404, never data.
  assert.equal((await call(server.base, '/api/public/fields/000000000000000000000000000000000000000000000000')).status, 404);
  assert.equal((await call(server.base, '/api/public/fields/not-a-token')).status, 404);
  const off = await json(await call(server.base, `/api/fields/${field.id}/share`, { method: 'DELETE' }));
  assert.equal(off.shareToken, null);
  assert.equal((await call(server.base, `/api/public/fields/${token}`)).status, 404);
  const stateAfterOff = await json(await call(server.base, '/api/state'));
  assert.equal(stateAfterOff.fields.find((f) => f.id === field.id).shareToken, null);

  // Turning it back on makes a new link; deleting the field turns the link off.
  const back = await json(await call(server.base, `/api/fields/${field.id}/share`, { method: 'POST' }));
  assert.match(back.shareToken, /^[a-f0-9]{48}$/);
  assert.notEqual(back.shareToken, token);
  await json(await call(server.base, `/api/fields/${field.id}`, { method: 'DELETE' }));
  assert.equal((await call(server.base, `/api/public/fields/${back.shareToken}`)).status, 404);
});

test('a shared link keeps working after the field is renamed and stops after replace', async (t) => {
  const server = await startServer(t);

  const created = await json(await call(server.base, '/api/fields', {
    method: 'POST',
    body: { name: 'Before name', description: 'Before description' },
  }));
  const field = created.fields.find((f) => f.name === 'Before name');
  const { shareToken } = await json(await call(server.base, `/api/fields/${field.id}/share`, { method: 'POST' }));

  const renamed = await json(await call(server.base, `/api/fields/${field.id}`, {
    method: 'PATCH',
    body: { name: 'After name', description: 'After description' },
  }));
  assert.equal(renamed.fields.find((f) => f.id === field.id).shareToken, shareToken);
  const view = await json(await call(server.base, `/api/public/fields/${shareToken}`));
  assert.equal(view.field.name, 'After name');
  assert.equal(view.field.description, 'After description');

  // Export never carries the share token; replace clears the old link.
  const exported = await json(await call(server.base, '/api/export'));
  assert.equal(exported.fields.find((f) => f.id === field.id).shareToken, undefined);
  const backup = {
    app: 'Mr. TaskField', format: 1, fields: exported.fields, tasks: exported.tasks,
    steps: exported.steps, notes: exported.notes, deps: exported.deps,
  };
  await json(await call(server.base, '/api/import', { method: 'POST', body: { replace: true, data: backup } }));
  assert.equal((await call(server.base, `/api/public/fields/${shareToken}`)).status, 404);
  const state = await json(await call(server.base, '/api/state'));
  assert.equal(state.fields.find((f) => f.id === field.id).shareToken, null);
});

test('a share link works through the PUBLIC_PORT public edge while private paths stay hidden', async (t) => {
  const publicPort = await freePort();
  const server = await startServer(t, {
    PUBLIC_PORT: String(publicPort),
    ADMIN_PATH,
    ADMIN_PASSWORD,
  });
  const edge = `http://127.0.0.1:${publicPort}`;

  const created = await json(await call(server.base, '/api/fields', {
    method: 'POST',
    body: { name: 'Tunnel field', description: 'Reached through the edge' },
  }));
  const field = created.fields.find((f) => f.name === 'Tunnel field');
  await json(await call(server.base, '/api/tasks', {
    method: 'POST',
    body: { fieldId: field.id, title: 'Edge task' },
  }));
  const { shareToken } = await json(await call(server.base, `/api/fields/${field.id}/share`, { method: 'POST' }));

  // The page and the files it needs load through the edge.
  const pageRes = await call(edge, `/share/${shareToken}`);
  assert.equal(pageRes.status, 200);
  assert.match(pageRes.headers.get('content-type'), /text\/html/);
  assert.equal(pageRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.ok((await pageRes.text()).includes('/js/share.js'));
  for (const asset of ['/js/share.js', '/styles.css', '/logo.svg']) {
    const res = await call(edge, asset);
    assert.equal(res.status, 200, `${asset} loads through the edge`);
  }

  // The public field API answers through the edge with only the shared view.
  const apiRes = await call(edge, `/api/public/fields/${shareToken}`);
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.headers.get('cache-control'), 'no-store');
  assert.equal(apiRes.headers.get('x-robots-tag'), 'noindex, nofollow');
  const view = await apiRes.json();
  assert.equal(view.field.name, 'Tunnel field');
  assert.deepEqual(view.tasks.map((x) => x.title), ['Edge task']);
  assert.equal((await call(edge, `/api/public/fields/${shareToken}`, { method: 'POST', body: {} })).status, 405);

  // Private paths are still closed on the edge.
  assert.equal((await call(edge, '/api/state')).status, 404);
  assert.equal((await call(edge, '/api/export')).status, 404);
  assert.equal((await call(edge, '/')).status, 404);
  assert.equal((await call(edge, '/js/main.js')).status, 404);
  assert.equal((await call(edge, '/share')).status, 200);

  // Turning the link off closes it on the edge too.
  await json(await call(server.base, `/api/fields/${field.id}/share`, { method: 'DELETE' }));
  assert.equal((await call(edge, `/api/public/fields/${shareToken}`)).status, 404);
});
