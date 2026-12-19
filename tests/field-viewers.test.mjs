import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const OWNER_EMAIL = 'owner@example.com';
const VIEWER_EMAIL = 'viewer@example.com';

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
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-viewers-server-'));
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

async function signIn(base, email) {
  const linkRes = await fetch(`${base}/api/auth/magic-link`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const { devLink } = await json(linkRes);
  const verify = await fetch(devLink, { redirect: 'manual' });
  assert.equal(verify.status, 302);
  const sid = cookieHeader(verify, 'sid');
  const did = cookieHeader(verify, 'did');
  assert.ok(sid && did);
  return `${sid}; ${did}`;
}

async function call(base, cookie, urlPath, { method = 'GET', body } = {}) {
  return fetch(`${base}${urlPath}`, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test('a field shared with an account is read-only for the viewer and stays private otherwise', async (t) => {
  const { base } = await startServer(t);
  const owner = await signIn(base, OWNER_EMAIL);
  const viewer = await signIn(base, VIEWER_EMAIL);

  // Owner builds one shared field and one private field.
  const ownerState = await json(await call(base, owner, '/api/fields', {
    method: 'POST',
    body: { name: 'Roadmap', description: 'Shared with the viewer' },
  }));
  const field = ownerState.fields.find((f) => f.name === 'Roadmap');
  const privateState = await json(await call(base, owner, '/api/fields', {
    method: 'POST',
    body: { name: 'Private', description: 'Owner only' },
  }));
  const privateField = privateState.fields.find((f) => f.name === 'Private');

  const withTask = await json(await call(base, owner, '/api/tasks', {
    method: 'POST',
    body: {
      fieldId: field.id,
      title: 'Shared task',
      description: 'Visible to the viewer',
      dueAt: '2027-02-01T10:00:00.000Z',
      steps: [{ title: 'Shared step', estimatedMinutes: 20 }],
    },
  }));
  const task = withTask.tasks.find((x) => x.title === 'Shared task');
  await json(await call(base, owner, `/api/tasks/${task.id}/notes`, {
    method: 'POST',
    body: { body: 'A note on the shared task' },
  }));
  await json(await call(base, owner, '/api/tasks', {
    method: 'POST',
    body: { fieldId: privateField.id, title: 'Private task' },
  }));
  const ownerFull = await json(await call(base, owner, '/api/state'));
  const ownerField = ownerFull.fields.find((f) => f.id === field.id);
  const ownerTask = ownerFull.tasks.find((x) => x.id === task.id);
  const ownerStep = ownerFull.steps.find((s) => s.taskId === task.id);
  const ownerNote = ownerFull.notes.find((n) => n.taskId === task.id);

  // Before sharing, the viewer sees nothing of the owner's data.
  const viewerBefore = await json(await call(base, viewer, '/api/state'));
  assert.equal(viewerBefore.shared.fields.length, 0);
  assert.ok(!JSON.stringify(viewerBefore).includes('Roadmap'));

  // Only a signed-in owner manages viewers; local mode is refused.
  const localList = await call(base, null, `/api/fields/${field.id}/viewers`);
  assert.equal(localList.status, 401);

  const empty = await json(await call(base, owner, `/api/fields/${field.id}/viewers`));
  assert.deepEqual(empty.viewers, []);

  // An email with no account yet is accepted as a pending viewer, so the
  // endpoint does not reveal which emails have accounts.
  const pending = await json(await call(base, owner, `/api/fields/${field.id}/viewers`, {
    method: 'POST', body: { email: 'nobody@example.com' },
  }));
  assert.deepEqual(pending.viewers.map((v) => v.email), ['nobody@example.com']);
  const pendingRemoved = await json(await call(base, owner, `/api/fields/${field.id}/viewers/${encodeURIComponent('nobody@example.com')}`, { method: 'DELETE' }));
  assert.deepEqual(pendingRemoved.viewers, []);
  assert.equal((await call(base, owner, `/api/fields/${field.id}/viewers`, {
    method: 'POST', body: { email: OWNER_EMAIL },
  })).status, 400);
  assert.equal((await call(base, owner, `/api/fields/${field.id}/viewers`, {
    method: 'POST', body: { email: 'not-an-email' },
  })).status, 400);

  const added = await json(await call(base, owner, `/api/fields/${field.id}/viewers`, {
    method: 'POST', body: { email: 'Viewer@Example.com' },
  }));
  assert.deepEqual(added.viewers.map((v) => v.email), [VIEWER_EMAIL]);
  assert.ok(added.viewers[0].addedAt);

  // The viewer now gets the field and its tasks as read-only state, and not
  // the owner's private field, share token or account email.
  const viewerState = await json(await call(base, viewer, '/api/state'));
  assert.equal(viewerState.shared.fields.length, 1);
  const sharedField = viewerState.shared.fields[0];
  assert.equal(sharedField.id, field.id);
  assert.equal(sharedField.name, 'Roadmap');
  assert.equal(sharedField.readOnly, true);
  assert.equal(sharedField.sharedBy, OWNER_EMAIL);
  assert.ok(!('shareToken' in sharedField));
  assert.deepEqual(viewerState.shared.tasks.map((x) => x.title), ['Shared task']);
  assert.ok(viewerState.shared.steps.some((s) => s.title === 'Shared step'));
  // Shared rows carry only what the read-only field page shows; notes stay private.
  assert.deepEqual(Object.keys(sharedField).sort(), ['color', 'description', 'emoji', 'id', 'name', 'priorityUrgency', 'readOnly', 'sharedBy']);
  assert.deepEqual(Object.keys(viewerState.shared.tasks[0]).sort(), ['completedAt', 'description', 'dueAt', 'fieldId', 'id', 'repeatFrequency', 'repeatInterval', 'title', 'urgency', 'value']);
  assert.deepEqual(Object.keys(viewerState.shared.steps[0]).sort(), ['done', 'estimatedMinutes', 'id', 'taskId', 'title']);
  assert.deepEqual(Object.keys(viewerState.shared).sort(), ['fields', 'steps', 'tasks']);
  assert.ok(!('deps' in viewerState.shared));
  assert.ok(!JSON.stringify(viewerState).includes('A note on the shared task'), 'notes stay private');
  for (const hidden of ['interest', 'influence', 'duration', 'durationSource', 'goalHorizon', 'reminderMode', 'reminderAt', 'remindedAt', 'seriesId', 'skippedAt', 'resumeDueAt', 'createdAt', 'updatedAt', 'rev']) {
    assert.ok(!(hidden in viewerState.shared.tasks[0]), `shared task omits ${hidden}`);
  }
  const viewerRaw = JSON.stringify(viewerState);
  assert.ok(!viewerRaw.includes('Private field') && !viewerRaw.includes('Private task'));
  assert.equal(viewerState.fields.length, 0);
  assert.equal(viewerState.tasks.length, 0);

  // Sync pull carries the same read-only slice, so a signed-in device loads it.
  const pulled = await json(await call(base, viewer, '/api/sync/pull?cursor=0'));
  assert.equal(pulled.shared.fields.length, 1);
  assert.equal(pulled.shared.fields[0].id, field.id);
  assert.equal(pulled.shared.fields[0].readOnly, true);
  assert.deepEqual(pulled.shared.tasks.map((x) => x.title), ['Shared task']);

  // Every write by the viewer against the shared field or task is refused.
  assert.equal((await call(base, viewer, `/api/fields/${field.id}`, { method: 'PATCH', body: { name: 'Hacked' } })).status, 404);
  // Delete is idempotent on the route: it reports ok but must not touch another account's row.
  const viewerFieldDelete = await call(base, viewer, `/api/fields/${field.id}`, { method: 'DELETE' });
  assert.ok([200, 404].includes(viewerFieldDelete.status));
  assert.equal((await call(base, viewer, `/api/fields/${field.id}/share`, { method: 'POST' })).status, 404);
  assert.equal((await call(base, viewer, `/api/fields/${field.id}/viewers`, { method: 'POST', body: { email: VIEWER_EMAIL } })).status, 404);
  assert.equal((await call(base, viewer, '/api/tasks', { method: 'POST', body: { fieldId: field.id, title: 'Injected' } })).status, 400);
  assert.equal((await call(base, viewer, `/api/tasks/${task.id}`, { method: 'PATCH', body: { title: 'Hacked' } })).status, 404);
  assert.equal((await call(base, viewer, `/api/tasks/${task.id}/complete`, { method: 'POST', body: {} })).status, 404);
  const viewerTaskDelete = await call(base, viewer, `/api/tasks/${task.id}`, { method: 'DELETE' });
  assert.ok([200, 404].includes(viewerTaskDelete.status));
  assert.equal((await call(base, viewer, `/api/steps/${ownerStep.id}`, { method: 'PATCH', body: { done: true } })).status, 404);
  assert.equal((await call(base, viewer, `/api/tasks/${task.id}/notes`, { method: 'POST', body: { body: 'Viewer note' } })).status, 404);
  assert.equal((await call(base, viewer, `/api/notes/${ownerNote.id}`, { method: 'POST', body: { mode: 'make-task' } })).status, 404);
  await call(base, viewer, `/api/notes/${ownerNote.id}`, { method: 'DELETE' });
  const viewerCreated = await json(await call(base, viewer, '/api/fields', { method: 'POST', body: { name: 'Viewer field', id: field.id } }));
  assert.equal(viewerCreated.shared.fields.length, 1, 'write responses also carry shared rows');
  const viewerOwnField = viewerCreated.fields.find((f) => f.name === 'Viewer field');
  assert.ok(viewerOwnField && viewerOwnField.id !== field.id);

  // Sync push from the viewer cannot overwrite the owner's rows.
  const pushed = await json(await call(base, viewer, '/api/sync/push', {
    method: 'POST',
    body: {
      cursor: 0,
      rows: [
        { entity: 'field', id: field.id, baseRev: ownerField.rev, rev: ownerField.rev, name: 'Hacked', deleted: false },
        { entity: 'task', id: task.id, baseRev: ownerTask.rev, rev: ownerTask.rev, fieldId: field.id, title: 'Hacked', deleted: false },
      ],
    },
  }));
  assert.equal(pushed.applied.length, 0);
  assert.equal(pushed.conflicts.length + pushed.rejected.length, 2);

  // Nothing changed for the owner.
  const ownerAfter = await json(await call(base, owner, '/api/state'));
  assert.equal(ownerAfter.fields.find((f) => f.id === field.id).name, 'Roadmap');
  assert.equal(ownerAfter.tasks.find((x) => x.id === task.id).title, 'Shared task');
  assert.equal(ownerAfter.tasks.find((x) => x.id === task.id).completedAt, null);
  assert.equal(ownerAfter.steps.find((s) => s.id === ownerStep.id).done, false);
  assert.ok(ownerAfter.notes.some((n) => n.id === ownerNote.id && n.body === 'A note on the shared task'));

  // Removing the viewer takes effect on the next read and pull.
  const removed = await json(await call(base, owner, `/api/fields/${field.id}/viewers/${encodeURIComponent(VIEWER_EMAIL)}`, { method: 'DELETE' }));
  assert.deepEqual(removed.viewers, []);
  const viewerAfter = await json(await call(base, viewer, '/api/state'));
  assert.equal(viewerAfter.shared.fields.length, 0);
  assert.ok(!JSON.stringify(viewerAfter).includes('Roadmap'));
  const pullAfter = await json(await call(base, viewer, '/api/sync/pull?cursor=0'));
  assert.equal(pullAfter.shared.fields.length, 0);

  // Share again, then deleting the field closes the viewer's access too.
  await json(await call(base, owner, `/api/fields/${field.id}/viewers`, { method: 'POST', body: { email: VIEWER_EMAIL } }));
  assert.equal((await json(await call(base, viewer, '/api/state'))).shared.fields.length, 1);
  await json(await call(base, owner, `/api/fields/${field.id}`, { method: 'DELETE' }));
  assert.equal((await json(await call(base, viewer, '/api/state'))).shared.fields.length, 0);

  // Another account that was not added never sees the share. Restoring the
  // deleted field does not bring old viewers back automatically.
  const stranger = await signIn(base, 'stranger@example.com');
  await json(await call(base, owner, `/api/fields/${field.id}/restore`, { method: 'POST', body: {} }));
  assert.equal((await json(await call(base, viewer, '/api/state'))).shared.fields.length, 0);
  await json(await call(base, owner, `/api/fields/${field.id}/viewers`, { method: 'POST', body: { email: VIEWER_EMAIL } }));
  assert.equal((await json(await call(base, stranger, '/api/state'))).shared.fields.length, 0);
  assert.equal((await json(await call(base, viewer, '/api/state'))).shared.fields.length, 1);
});

test('pending viewer emails work after sign-in, with caps on viewers and shared fields', async (t) => {
  const { base } = await startServer(t);
  const owner = await signIn(base, OWNER_EMAIL);

  const createField = async (name) => {
    const state = await json(await call(base, owner, '/api/fields', { method: 'POST', body: { name } }));
    return state.fields.find((f) => f.name === name);
  };
  const addViewer = (fieldId, email) => call(base, owner, `/api/fields/${fieldId}/viewers`, {
    method: 'POST', body: { email },
  });

  // A field takes at most 5 viewers, counting pending emails.
  const capped = await createField('Capped');
  const emails = ['one@example.com', 'two@example.com', 'three@example.com', 'four@example.com', 'five@example.com'];
  for (const email of emails) {
    const added = await json(await addViewer(capped.id, email));
    assert.ok(added.viewers.some((v) => v.email === email));
  }
  // Adding the same viewer again is idempotent and still works at the cap.
  const again = await json(await addViewer(capped.id, 'ONE@example.com'));
  assert.equal(again.viewers.length, 5);
  const overCap = await addViewer(capped.id, 'six@example.com');
  assert.equal(overCap.status, 400);
  assert.match((await overCap.json()).error, /5 viewers/);

  // A pending email gets the field only after that person signs in, and it
  // counts toward the cap on shared fields per account.
  const heavy = 'heavy@example.com';
  for (let i = 0; i < 10; i += 1) {
    const field = await createField(`Extra ${i}`);
    await json(await addViewer(field.id, heavy));
  }
  const eleventh = await createField('Extra 10');
  const overShareCap = await addViewer(eleventh.id, heavy);
  assert.equal(overShareCap.status, 400);
  assert.match((await overShareCap.json()).error, /10 shared fields/);

  const heavyCookie = await signIn(base, heavy);
  const heavyState = await json(await call(base, heavyCookie, '/api/state'));
  assert.equal(heavyState.shared.fields.length, 10);
  assert.ok(heavyState.shared.fields.every((f) => f.readOnly && f.name.startsWith('Extra ')));
  assert.ok(!heavyState.shared.fields.some((f) => f.name === 'Capped'));

  const fiveCookie = await signIn(base, 'five@example.com');
  const fiveState = await json(await call(base, fiveCookie, '/api/state'));
  assert.deepEqual(fiveState.shared.fields.map((f) => f.name), ['Capped']);
});

test('sync pull sends shared rows only on the last page', async (t) => {
  const { base } = await startServer(t);
  const owner = await signIn(base, OWNER_EMAIL);
  const viewer = await signIn(base, VIEWER_EMAIL);
  const ownerState = await json(await call(base, owner, '/api/fields', { method: 'POST', body: { name: 'Shared pull' } }));
  const field = ownerState.fields.find((f) => f.name === 'Shared pull');
  await json(await call(base, owner, `/api/fields/${field.id}/viewers`, { method: 'POST', body: { email: VIEWER_EMAIL } }));
  // Two own changes for the viewer, so a limit=1 pull needs two pages.
  await json(await call(base, viewer, '/api/fields', { method: 'POST', body: { name: 'Viewer one' } }));
  await json(await call(base, viewer, '/api/fields', { method: 'POST', body: { name: 'Viewer two' } }));

  const first = await json(await call(base, viewer, '/api/sync/pull?cursor=0&limit=1'));
  assert.equal(first.hasMore, true);
  assert.ok(!('shared' in first));
  const last = await json(await call(base, viewer, `/api/sync/pull?cursor=${first.cursor}&limit=1`));
  assert.equal(last.hasMore, false);
  assert.equal(last.shared.fields.length, 1);
  assert.equal(last.shared.fields[0].id, field.id);
  assert.equal(last.shared.fields[0].readOnly, true);
});
