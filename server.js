import http from 'node:http';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getState, createField, updateField, deleteField, setFieldShare, getPublicField, createTask, updateTask,
  deleteTask, restoreTask, restoreField,   completeTask, reopenTask, moveTask, restoreTaskState, setStepDone, addNote, getTaskWithDeps,
  deleteNote, promoteNote, snoozeReminder, markReminded, resumeSeries, bulkTaskAction,
  closeDb, withUser, LOCAL_USER, HttpError, tx, db,
} from './db.js';
import {
  sendMagicLink, verifyMagicLink, sessionActor, endSession, agentActor,
  createAgentToken, listAgentTokens, revokeAgentToken,
  listDevices, revokeDevice, revokeOtherDevices, resetDevices, enforceSeats, clearRevokedDevices,
} from './auth.js';
import { pullChanges, pushChanges, requireDevice, acknowledgeDeviceCursor, storedCursor, dataEpochFor } from './sync.js';
import {
  accountSnapshot, setDisplayName, activateLicense, deactivateLicense, deleteAccount,
  readPreferences, setPriorityUrgency,
} from './account.js';
import { keysSnapshot, addKey, removeKey, setPrimaryKey, setKeyModel, checkKey } from './keys.js';
import { sendLicenceRecoveryEmail } from './licence-email.js';
import { sendResendEmail } from './licence-helpers.js';
import { startExpiryReminders, expiryReminderDays } from './licence-reminders.js';
import { draftFor, applyAiChanges } from './ai.js';
import { listFieldViewers, addFieldViewer, removeFieldViewer, shareStateFor } from './sharing.js';
import { exportBackup, importBackup, backupFile } from './backup.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const APP_VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.0.0';
// Short label for this server run; it changes on each restart.
const BUILD_LABEL = `${APP_VERSION}-${Math.floor(Date.now() / 1000).toString(36)}`;
const PORT = Number(process.env.PORT || 4178);
// Loopback by default. Set HOST=0.0.0.0 on a host that sends traffic through a proxy.
const HOST = String(process.env.HOST || '').trim() || '127.0.0.1';

/*
 * X-Forwarded-For is attacker-controlled input unless a proxy we run sets it, so
 * it is ignored by default. TRUST_PROXY=N means "N proxy hops in front of us"; the
 * caller is then read N entries from the right, which is the address our own proxy
 * actually observed. With one trusted hop, "spoofed, real-client" keys on the real
 * client and a spoofed prefix changes nothing.
 */
const TRUST_PROXY = Math.max(0, Math.floor(Number(process.env.TRUST_PROXY || 0)));
const OUTBOX = path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'outbox.log');

const AUTH_DEV = process.env.AUTH_DEV === '1';

/*
 * The public HTTPS origin for sign-in links. In production a missing or bad
 * PUBLIC_URL leaves sign-in off; it never falls back to the Host header, which
 * the caller controls. Only local dev may use the request origin.
 */
const PUBLIC_URL = (() => {
  const raw = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (!raw) {
    if (!AUTH_DEV) console.warn('[auth] PUBLIC_URL is not set; sign-in is off');
    return '';
  }
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && AUTH_DEV)) {
      console.warn('[auth] PUBLIC_URL must use https; sign-in is off');
      return '';
    }
    return url.origin;
  } catch {
    console.warn('[auth] PUBLIC_URL is not a valid URL; sign-in is off');
    return '';
  }
})();
const PUBLIC_URL_IS_HTTPS = PUBLIC_URL.startsWith('https://');

/*
 * Private support inbox shown on the legal and support pages. Keep it as one
 * setting so every page gives the same address. An empty or invalid value
 * shows a clear message instead of a broken mailto link.
 */
const SUPPORT_EMAIL = (() => {
  const raw = String(process.env.SUPPORT_EMAIL || '').trim();
  if (!raw) return '';
  if (raw.length > 254 || !/^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(raw)) {
    console.warn('[support] SUPPORT_EMAIL is not a valid email address; legal pages show no contact address');
    return '';
  }
  return raw;
})();
if (!SUPPORT_EMAIL) console.warn('[support] SUPPORT_EMAIL is not set; legal pages show no contact address');

/*
 * Seller name and address shown on the legal, support and Buy pages. Public
 * pages need a real seller, so a missing half shows a clear message and the
 * startup log warns. REFUND_DAYS is the window shown in the refund rule.
 */
const SELLER_NAME = String(process.env.SELLER_NAME || '').trim().slice(0, 120);
const SELLER_ADDRESS = String(process.env.SELLER_ADDRESS || '').trim().slice(0, 200);
if (!SELLER_NAME || !SELLER_ADDRESS) {
  console.warn('[legal] SELLER_NAME and SELLER_ADDRESS are not both set; legal pages show no seller name and address');
}
const REFUND_DAYS = (() => {
  const raw = process.env.REFUND_DAYS;
  if (raw === undefined || String(raw).trim() === '') return 14;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 3650) {
    console.warn('[refund] REFUND_DAYS must be a whole number from 1 to 3650; using 14');
    return 14;
  }
  return value;
})();
console.log(`[legal] Refund window: ${REFUND_DAYS} days`);

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function supportEmailLineHtml() {
  if (!SUPPORT_EMAIL) return '<span class="muted">Support email is not set on this server.</span>';
  const email = escapeHtml(SUPPORT_EMAIL);
  return `Email <a href="mailto:${email}">${email}</a>.`;
}

function sellerDetailsHtml() {
  if (!SELLER_NAME || !SELLER_ADDRESS) return '<span class="muted">Seller name and address are not set on this server.</span>';
  return `${escapeHtml(SELLER_NAME)}, ${escapeHtml(SELLER_ADDRESS)}`;
}

function callerIp(req) {
  const socket = req.socket.remoteAddress || 'unknown';
  if (!TRUST_PROXY) return socket;
  const header = req.headers['x-forwarded-for'];
  if (!header) return socket;
  const hops = String(header).split(',').map((part) => part.trim()).filter(Boolean);
  return hops[hops.length - TRUST_PROXY] || socket;
}

/*
 * True when the request used HTTPS, either directly or at a trusted proxy.
 * X-Forwarded-Proto is only read with TRUST_PROXY set; the rightmost entry is
 * what our own nearest proxy saw, so a value sent by the caller cannot add it.
 */
function requestIsHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  if (!TRUST_PROXY) return false;
  const header = req.headers['x-forwarded-proto'];
  if (!header) return false;
  const hops = String(header).split(',').map((part) => part.trim().toLowerCase()).filter(Boolean);
  return hops[hops.length - 1] === 'https';
}

function publicOrigin(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  if (!AUTH_DEV) return null;
  const host = req.headers.host || `${HOST}:${PORT}`;
  return `${requestIsHttps(req) ? 'https' : 'http'}://${host}`;
}

const signInEmailText = (link) => [
  'Hello,',
  '',
  'Use this link to sign in to Mr. TaskField:',
  '',
  link,
  '',
  'The link works once and expires in 15 minutes.',
  'If you did not ask for it, ignore this email.',
  '',
].join('\n');

async function writeDevLink(email, link) {
  try {
    await fs.mkdir(path.dirname(OUTBOX), { recursive: true });
    await fs.appendFile(OUTBOX, `${new Date().toISOString()}  ${email}  ${link}\n`);
  } catch { /* the response copy is enough to debug */ }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body must be JSON');
  }
}

// Webhook signatures cover the exact bytes sent, so keep the raw body.
async function readRawBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new HttpError(413, 'Body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const send = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
};

// Every state payload carries the build, so the app never hardcodes its version,
// and the path of the data file, so Settings can name it.
function withBuild(state) {
  return { ...state, appVersion: APP_VERSION, buildLabel: BUILD_LABEL, dataFile: backupFile() };
}

// One state shape for every state response: own rows, account preferences when
// signed in, and the read-only fields shared with this account. The client can
// then replace its whole copy instead of keeping old shared rows.
const EMPTY_SHARED = { fields: [], tasks: [], steps: [] };
function stateFor(actor) {
  const prefs = actor && !actor.local ? readPreferences(actor.userId) : {};
  return withBuild({
    ...getState(),
    ...prefs,
    shared: actor && !actor.local ? shareStateFor(actor.userId) : EMPTY_SHARED,
  });
}
function ok(res, actor) { return send(res, 200, stateFor(actor)); }

// Client errors go to one append-only log. Reporting must never fail a request.
const CLIENT_ERROR_LOG = path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'client-errors.log');
let clientErrorMinute = { at: 0, count: 0 };

/* ---------- session cookies ---------- */

const COOKIE_SESSION = 'sid';
const COOKIE_DEVICE = 'did';
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const DEVICE_MS = 365 * 24 * 60 * 60 * 1000;

function readCookie(req, name) {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return null; }
  }
  return null;
}

function appendCookie(req, res, name, value, maxAgeMs) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  // A public HTTPS origin means the browser only talks to us over HTTPS, even
  // when a proxy leaves out X-Forwarded-Proto.
  if (requestIsHttps(req) || PUBLIC_URL_IS_HTTPS) parts.push('Secure');
  if (maxAgeMs !== undefined) parts.push(`Max-Age=${Math.floor(maxAgeMs / 1000)}`);
  const prior = res.getHeader('set-cookie');
  res.setHeader('set-cookie', prior ? [...[].concat(prior), parts.join('; ')] : parts.join('; '));
}

/**
 * Who this request acts as. A session cookie names the user and the device; with
 * no session the app keeps its single-user local mode, which is what the desktop
 * build runs until an account exists.
 */
function bearerToken(req) {
  const header = req.headers.authorization;
  if (!header || !/^Bearer\s+/i.test(header)) return null;
  return header.replace(/^Bearer\s+/i, '').trim() || null;
}

function currentActor(req) {
  const session = sessionActor(readCookie(req, COOKIE_SESSION));
  if (session) return { ...session, local: false };
  const agent = agentActor(bearerToken(req));
  if (agent) return { ...agent, local: false };
  return { userId: LOCAL_USER, deviceId: null, sessionId: null, email: null, deviceName: null, local: true };
}

/* ---------- agent read helpers ----------
 * db.getState() is the one read every rule already agrees on; the shapes below
 * only re-group it (steps/notes/deps per task, waitingOn, bottleneck and
 * cross-field link summaries) and never touch the task rules themselves.
 */
function shapeAgentTask(task) {
  if (!task) return null;
  const shaped = agentTasksFromState(getState()).find((t) => t.id === task.id);
  return shaped || task;
}

function agentTasksFromState(state) {
  const fieldName = new Map(state.fields.map((f) => [f.id, f.name]));
  const noteByTask = new Map();
  for (const n of state.notes) {
    if (!noteByTask.has(n.taskId)) noteByTask.set(n.taskId, []);
    noteByTask.get(n.taskId).push(n);
  }
  const stepByTask = new Map();
  for (const s of state.steps) {
    if (!stepByTask.has(s.taskId)) stepByTask.set(s.taskId, []);
    stepByTask.get(s.taskId).push(s);
  }
  const waitingOn = new Map();
  const dependsOn = new Map();
  for (const d of state.deps) {
    if (!dependsOn.has(d.taskId)) dependsOn.set(d.taskId, []);
    dependsOn.get(d.taskId).push(d.dependsOnTaskId);
    if (!waitingOn.has(d.dependsOnTaskId)) waitingOn.set(d.dependsOnTaskId, []);
    waitingOn.get(d.dependsOnTaskId).push(d.taskId);
  }
  const openIds = new Set(state.tasks.filter((t) => !t.completedAt).map((t) => t.id));
  return state.tasks.map((t) => {
    const waits = dependsOn.get(t.id) || [];
    const waiters = (waitingOn.get(t.id) || []).filter((id) => openIds.has(id));
    return {
      ...t,
      field: fieldName.get(t.fieldId) || '',
      steps: stepByTask.get(t.id) || [],
      notes: noteByTask.get(t.taskId) || noteByTask.get(t.id) || [],
      dependsOn: waits,
      waitingOn: waiters,
      waitingCount: waiters.length,
      blocked: waits.some((id) => openIds.has(id)),
    };
  });
}

function agentOverview() {
  const state = getState();
  const tasks = agentTasksFromState(state);
  const titleOf = new Map(tasks.map((t) => [t.id, t.title]));
  const fieldOf = new Map(state.fields.map((f) => [f.id, f.name]));
  const fieldByTask = new Map(tasks.map((t) => [t.id, t.fieldId]));
  const open = tasks.filter((t) => !t.completedAt);
  const bottlenecks = open
    .filter((t) => t.waitingCount > 0)
    .map((t) => ({ id: t.id, title: t.title, field: t.field, waitingCount: t.waitingCount, waitingOn: t.waitingOn }))
    .sort((a, b) => b.waitingCount - a.waitingCount)
    .slice(0, 10);
  const links = [];
  const seenLink = new Set();
  for (const d of state.deps) {
    const fromField = fieldByTask.get(d.taskId);
    const toField = fieldByTask.get(d.dependsOnTaskId);
    if (!fromField || !toField || fromField === toField) continue;
    const key = `${fromField}|${toField}`;
    if (seenLink.has(key)) continue;
    seenLink.add(key);
    links.push({
      fromField: fieldOf.get(fromField) || fromField,
      toField: fieldOf.get(toField) || toField,
      example: `${titleOf.get(d.taskId) || d.taskId} waits for ${titleOf.get(d.dependsOnTaskId) || d.dependsOnTaskId}`,
    });
  }
  const goals = open.filter((t) => t.goalHorizon === 'ongoing' || t.goalHorizon === 'long_term')
    .map((t) => ({ id: t.id, title: t.title, field: t.field, horizon: t.goalHorizon }));
  return {
    fields: state.fields,
    counts: { open: open.length, done: tasks.length - open.length, goals: goals.length },
    bottlenecks,
    fieldLinks: links,
    goals,
  };
}

function listAgentTasks() {
  return agentTasksFromState(getState());
}

/** An agent route must never fall back to local mode: no token, no access. */
function requireAgent(actor) {
  if (!actor.agent) throw new HttpError(401, 'This endpoint needs a personal token: Authorization: Bearer <token>');
}

const routes = [
  ['GET', /^\/api\/buy$/, async (req, res) => {
    if (adminPortal && typeof adminPortal.buyOffer === 'function') return send(res, 200, adminPortal.buyOffer());
    return send(res, 200, {
      enabled: false, price: buyConfig.price, currency: buyConfig.currency,
      seats: buyConfig.seats, termDays: buyConfig.termDays,
    });
  }],
  ['POST', /^\/api\/buy\/checkout$/, async (req, res) => {
    if (!adminPortal) throw new HttpError(503, 'Buying is not open right now. Try again later.');
    const body = await readBody(req);
    const origin = publicOrigin(req);
    const result = await adminPortal.createPublicCheckout({
      email: body?.email,
      name: body?.name,
      ip: callerIp(req),
      successUrl: origin ? `${origin}/buy?paid=1` : null,
    });
    return send(res, 200, { ok: true, ...result });
  }],
  ['POST', /^\/api\/auth\/magic-link$/, async (req, res) => {
    const body = await readBody(req);
    const origin = publicOrigin(req);
    if (!origin) {
      console.warn('[auth] Sign-in is off. Set PUBLIC_URL to the public HTTPS address.');
      throw new HttpError(503, 'Sign-in is not set up. Try again later.');
    }
    if (!AUTH_DEV && (!emailConfig.apiKey || !emailConfig.from)) {
      console.warn('[auth] Sign-in email is off. Set RESEND_API_KEY and MAIL_FROM.');
      throw new HttpError(503, 'Sign-in email is not set up. Try again later.');
    }
    let result;
    try {
      result = sendMagicLink(body.email, origin, { ip: callerIp(req) });
    } catch (err) {
      if (err.retryAfter) res.setHeader('retry-after', String(err.retryAfter));
      throw err instanceof HttpError ? err : new HttpError(400, err.message);
    }
    if (AUTH_DEV) {
      await writeDevLink(result.user.email, result.link);
      return send(res, 200, { ok: true, devLink: result.link });
    }
    try {
      await sendResendEmail(emailConfig, {
        to: result.user.email,
        subject: 'Sign in to Mr. TaskField',
        text: signInEmailText(result.link),
        idempotencyKey: result.idempotencyKey,
      });
    } catch (err) {
      result.release();
      console.warn(`[auth] Sign-in email failed: ${err.message}`);
      throw new HttpError(502, 'Could not send the sign-in email. Try again shortly.');
    }
    return send(res, 200, { ok: true });
  }],
  ['GET', /^\/api\/auth\/verify$/, async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || HOST}`);
    let result;
    try {
      result = verifyMagicLink(url.searchParams.get('token'), {
        deviceId: readCookie(req, COOKIE_DEVICE),
        userAgent: req.headers['user-agent'] || '',
      });
    } catch (err) {
      // A browser lands here from an email, so a refusal is a redirect the app can
      // explain in Settings, not a JSON body.
      if (err.code === 'seat_limit') {
        res.writeHead(302, { location: `/?refused=seat_limit&seats=${encodeURIComponent(err.seats ?? '')}` });
        res.end();
        return;
      }
      throw err;
    }
    if (!result) {
      res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<p>That sign-in link has expired or has already been used. Request a new one from Settings.</p>');
      return;
    }
    appendCookie(req, res, COOKIE_SESSION, result.token, SESSION_MS);
    appendCookie(req, res, COOKIE_DEVICE, result.device.id, DEVICE_MS);
    res.writeHead(302, { location: '/' });
    res.end();
  }],
  // Signing out also gives this device's seat back (see endSession), so the cookie
  // is the only thing left to clear.
  ['POST', /^\/api\/auth\/sign-out$/, async (req, res) => {
    endSession(readCookie(req, COOKIE_SESSION));
    appendCookie(req, res, COOKIE_SESSION, '', 0);
    return send(res, 200, { ok: true });
  }],
  // The sign-in form's escape hatch when every seat is taken and there is no
  // signed-in device to revoke from. Answers identically for any address.
  ['POST', /^\/api\/auth\/devices\/reset$/, async (req, res) => {
    const body = await readBody(req);
    try {
      resetDevices(body.email, { ip: callerIp(req) });
    } catch (err) {
      if (err.retryAfter) res.setHeader('retry-after', String(err.retryAfter));
      throw err instanceof HttpError ? err : new HttpError(400, err.message);
    }
    return send(res, 200, { ok: true });
  }],
  // Personal tokens for outside agents (see the /api/agent/v1 routes below).
  // Shown once at creation; only the hash is stored.
  ['POST', /^\/api\/auth\/tokens$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    const body = await readBody(req);
    const token = createAgentToken(actor.userId, body.name);
    return send(res, 201, { token, tokens: listAgentTokens(actor.userId) });
  }],
  ['GET', /^\/api\/auth\/tokens$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    return send(res, 200, { tokens: listAgentTokens(actor.userId) });
  }],
  ['DELETE', /^\/api\/auth\/tokens\/([^/]+)$/, async (req, res, [id], actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    if (!revokeAgentToken(actor.userId, id)) throw new HttpError(404, 'No such token');
    return send(res, 200, { tokens: listAgentTokens(actor.userId) });
  }],

  ['GET', /^\/api\/auth\/me$/, async (req, res, _params, actor) => send(res, 200, {
    signedIn: !actor.local,
    local: actor.local,
    user: actor.email ? { id: actor.userId, email: actor.email } : null,
    device: actor.deviceId ? { id: actor.deviceId, name: actor.deviceName } : null,
  })],
  [
    'POST',
    /^\/api\/sync\/push$/,
    async (req, res, _params, actor) => {
      enforceSeats(actor.userId, { activeDeviceId: actor.deviceId });
      const deviceId = requireDevice(actor);
      const body = await readBody(req);
      const cursor = body.cursor === undefined ? null : Number(body.cursor);
      if (cursor !== null && (!Number.isFinite(cursor) || cursor < 0)) {
        throw new HttpError(400, 'cursor must be a number');
      }
      // Rows are the device's own writes; the cursor acknowledgement rides along.
      const result = pushChanges({
        userId: actor.userId,
        deviceId,
        cursor,
        rows: body.rows ?? [],
      });
      return send(res, 200, { ok: true, ...result });
    },
  ],
  ['GET', /^\/api\/sync\/pull$/, async (req, res, _params, actor) => {
    // A plan that shrank under this device must take effect before it syncs again.
    enforceSeats(actor.userId, { activeDeviceId: actor.deviceId });
    const deviceId = requireDevice(actor);
    const url = new URL(req.url, `http://${req.headers.host || HOST}`);
    const raw = url.searchParams.get('cursor');
    const cursor = raw === null || raw === '' ? null : Number(raw);
    if (cursor !== null && !Number.isFinite(cursor)) throw new HttpError(400, 'cursor must be a number');
    const limit = Number(url.searchParams.get('limit') ?? 200);
    const result = pullChanges({
      userId: actor.userId,
      deviceId,
      cursor,
      limit: Number.isFinite(limit) ? limit : 200,
    });
    // Shared rows ride once, on the last page of a pull.
    return send(res, 200, {
      ...result,
      ...(result.hasMore ? {} : { shared: shareStateFor(actor.userId) }),
    });
  }],
  ['GET', /^\/api\/auth\/devices$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    return send(res, 200, { devices: listDevices(actor.userId) });
  }],
  ['DELETE', /^\/api\/auth\/devices$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    if (!actor.deviceId) throw new HttpError(400, 'This session has no device to keep');
    return send(res, 200, { ok: true, revoked: revokeOtherDevices(actor.userId, actor.deviceId) });
  }],
  // Before the per-device route, so `revoked` is not read as a device id.
  ['DELETE', /^\/api\/auth\/devices\/revoked$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    return send(res, 200, { ok: true, removed: clearRevokedDevices(actor.userId) });
  }],
  ['DELETE', /^\/api\/auth\/devices\/([^/]+)$/, async (req, res, [deviceId], actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    if (!revokeDevice(actor.userId, deviceId)) throw new HttpError(404, 'No such device');
    return send(res, 200, { ok: true });
  }],

  ['GET', /^\/api\/account$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    // An expiry has no event of its own, so the plan and the devices that may sync are
    // reconciled whenever the account is read: Settings never shows Free while three
    // devices are still syncing.
    enforceSeats(actor.userId, { activeDeviceId: actor.deviceId });
    return send(res, 200, accountSnapshot(actor.userId));
  }],
  ['PATCH', /^\/api\/account$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    const body = await readBody(req);
    setDisplayName(actor.userId, body.displayName);
    return send(res, 200, accountSnapshot(actor.userId));
  }],
  // Self-serve delete: session only, email typed back, then every owned row goes.
  ['DELETE', /^\/api\/account$/, async (req, res, _params, actor) => {
    if (actor.local || actor.agent) throw new HttpError(401, 'Sign in first');
    const body = await readBody(req);
    deleteAccount(actor.userId, body.confirmEmail);
    const removed = await clearClientErrorsFor(actor.userId);
    appendCookie(req, res, COOKIE_SESSION, '', 0);
    appendCookie(req, res, COOKIE_DEVICE, '', 0);
    return send(res, 200, { ok: true, removedErrors: removed });
  }],
  // A licence that ends — deactivated, replaced by a smaller key — takes effect on the
  // devices in the same commit, and the answer names the ones it signed out.
  ['POST', /^\/api\/account\/license$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    const body = await readBody(req);
    const revokedDevices = tx(() => {
      activateLicense(actor.userId, body.key);
      return enforceSeats(actor.userId, { activeDeviceId: actor.deviceId });
    });
    return send(res, 200, { ...accountSnapshot(actor.userId), revokedDevices });
  }],
  ['DELETE', /^\/api\/account\/license$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    const revokedDevices = tx(() => {
      deactivateLicense(actor.userId);
      return enforceSeats(actor.userId, { activeDeviceId: actor.deviceId });
    });
    return send(res, 200, { ...accountSnapshot(actor.userId), revokedDevices });
  }],
  // Email the signed-in account its own licence key. No key goes back in the response.
  ['POST', /^\/api\/account\/license\/email$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in first');
    try {
      const result = await sendLicenceRecoveryEmail(actor.userId, emailConfig);
      return send(res, 200, { ok: true, ...result });
    } catch (err) {
      if (err?.retryAfter) res.setHeader('retry-after', String(err.retryAfter));
      throw err;
    }
  }],

  // Provider keys belong to whoever is acting, local mode included, so these routes
  // take the actor's user id instead of demanding a session.
  ['GET', /^\/api\/keys$/, async (req, res, _params, actor) => send(res, 200, keysSnapshot(actor.userId))],
  ['POST', /^\/api\/keys$/, async (req, res, _params, actor) => {
    const body = await readBody(req);
    addKey(actor.userId, body);
    return send(res, 200, keysSnapshot(actor.userId));
  }],
  ['POST', /^\/api\/keys\/([^/]+)\/primary$/, async (req, res, [id], actor) => {
    setPrimaryKey(actor.userId, id);
    return send(res, 200, keysSnapshot(actor.userId));
  }],
  // The model a saved key drafts with; an empty value restores the provider default.
  ['POST', /^\/api\/keys\/([^/]+)\/model$/, async (req, res, [id], actor) => {
    const body = await readBody(req);
    setKeyModel(actor.userId, id, body.model);
    return send(res, 200, keysSnapshot(actor.userId));
  }],
  // Calls the provider with the saved key; the answer stays in the row.
  ['POST', /^\/api\/keys\/([^/]+)\/check$/, async (req, res, [id], actor) => {
    await checkKey(actor.userId, id);
    return send(res, 200, keysSnapshot(actor.userId));
  }],
  ['DELETE', /^\/api\/keys\/([^/]+)$/, async (req, res, [id], actor) => {
    removeKey(actor.userId, id);
    return send(res, 200, keysSnapshot(actor.userId));
  }],

  // A draft is text from the user's own provider; it fills a form and is never stored.
  ['POST', /^\/api\/ai\/draft$/, async (req, res, _params, actor) => {
    const body = await readBody(req);
    return send(res, 200, await draftFor(actor.userId, body));
  }],
  // Every ticked Ask AI change lands in one transaction: all of them or none.
  ['POST', /^\/api\/ai\/apply$/, async (req, res) => {
    const body = await readBody(req);
    const applied = applyAiChanges(body);
    return send(res, 200, { ok: true, applied });
  }],

  // A signed-in account's priority weights ride along with the state, so every
  // device scores the same way. Signed out, the browser keeps its own copy.
  ['GET', /^\/api\/state$/, async (req, res, _params, actor) => send(res, 200, stateFor(actor))],
  ['GET', /^\/api\/preferences$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in to read the account settings');
    return send(res, 200, readPreferences(actor.userId));
  }],
  ['PATCH', /^\/api\/preferences$/, async (req, res, _params, actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in to save these with your account');
    const body = await readBody(req);
    setPriorityUrgency(actor.userId, body.priorityUrgency);
    return send(res, 200, { ok: true, ...readPreferences(actor.userId) });
  }],

  ['POST', /^\/api\/client-errors$/, async (req, res) => {
    const minute = Math.floor(Date.now() / 60000);
    if (clientErrorMinute.at !== minute) clientErrorMinute = { at: minute, count: 0 };
    if (clientErrorMinute.count++ > 60) return send(res, 200, { ok: false });
    const body = await readBody(req);
    const line = JSON.stringify({
      at: new Date().toISOString(),
      userId: currentActor(req).userId,
      version: APP_VERSION,
      build: BUILD_LABEL,
      message: String(body.message || '').slice(0, 500),
      stack: String(body.stack || '').slice(0, 2000),
      url: String(body.url || '').slice(0, 500),
      ua: String(body.ua || '').slice(0, 300),
    });
    try {
      await fs.mkdir(path.dirname(CLIENT_ERROR_LOG), { recursive: true });
      await fs.appendFile(CLIENT_ERROR_LOG, line + '\n');
    } catch { /* logging must not fail the request */ }
    return send(res, 200, { ok: true });
  }],

  // The caller's own reported errors, newest first.
  ['GET', /^\/api\/client-errors$/, async (req, res) => {
    const userId = currentActor(req).userId;
    let errors = [];
    try {
      const text = await fs.readFile(CLIENT_ERROR_LOG, 'utf8');
      errors = text.split('\n').filter(Boolean).flatMap((line) => {
        try {
          const entry = JSON.parse(line);
          return entry.userId === userId ? [entry] : [];
        } catch { return []; }
      }).slice(-50).reverse();
    } catch { /* no file yet means no errors */ }
    return send(res, 200, { errors });
  }],

  // Clear only the caller's entries; other accounts keep theirs.
  ['DELETE', /^\/api\/client-errors$/, async (req, res) => {
    const userId = currentActor(req).userId;
    return send(res, 200, { ok: true, removed: await clearClientErrorsFor(userId) });
  }],

  // One JSON file out and back in; see backup.js for what it holds.
  ['GET', /^\/api\/export$/, async (req, res) => {
    const body = JSON.stringify(exportBackup(), null, 2);
    const name = `mr-taskfield-${new Date().toISOString().slice(0, 10)}.json`;
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="${name}"`,
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  }],
  ['POST', /^\/api\/import$/, async (req, res, _params, actor) => {
    const body = await readBody(req);
    const replace = body.replace === true;
    const result = importBackup(body.data ?? body, actor.userId, { replace });
    return send(res, 200, { ...stateFor(actor), imported: result, ...(replace ? { epoch: dataEpochFor(actor.userId) } : {}) });
  }],
  ['POST', /^\/api\/fields$/, async (req, res, _params, actor) => {
    const body = await readBody(req);
    if (!String(body.name ?? '').trim()) throw new HttpError(400, 'A field needs a name');
    createField({ name: String(body.name).trim(), description: body.description, color: body.color, emoji: body.emoji, priorityUrgency: body.priorityUrgency });
    return ok(res, actor);
  }],
  ['PATCH', /^\/api\/fields\/([^/]+)$/, async (req, res, [id], actor) => {
    updateField(id, await readBody(req));
    return ok(res, actor);
  }],
  ['DELETE', /^\/api\/fields\/([^/]+)$/, async (req, res, [id], actor) => {
    deleteField(id);
    return ok(res, actor);
  }],
  ['POST', /^\/api\/fields\/([^/]+)\/restore$/, async (req, res, [id], actor) => {
    restoreField(id);
    return ok(res, actor);
  }],
  // Read-only public link for one field. POST makes or keeps it, DELETE turns it off.
  ['POST', /^\/api\/fields\/([^/]+)\/share$/, async (req, res, [id]) => {
    const shareToken = setFieldShare(id, true);
    return send(res, 200, { ok: true, shareToken });
  }],
  ['DELETE', /^\/api\/fields\/([^/]+)\/share$/, async (req, res, [id]) => {
    setFieldShare(id, false);
    return send(res, 200, { ok: true, shareToken: null });
  }],
  // Per-account viewer access. Only the signed-in owner manages the list, and a
  // viewer can only read the field through state and sync pull.
  ['GET', /^\/api\/fields\/([^/]+)\/viewers$/, async (req, res, [id], actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in to share a field with an account');
    return send(res, 200, { viewers: listFieldViewers(id, actor.userId) });
  }],
  ['POST', /^\/api\/fields\/([^/]+)\/viewers$/, async (req, res, [id], actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in to share a field with an account');
    const body = await readBody(req);
    return send(res, 200, { viewers: addFieldViewer(id, actor.userId, body.email) });
  }],
  ['DELETE', /^\/api\/fields\/([^/]+)\/viewers\/([^/]+)$/, async (req, res, [id, viewerId], actor) => {
    if (actor.local) throw new HttpError(401, 'Sign in to share a field with an account');
    return send(res, 200, { viewers: removeFieldViewer(id, actor.userId, viewerId) });
  }],
  // Public, read-only view of a shared field. No session is needed; the token is
  // the only key. It never includes notes, reminders or account data.
  ['GET', /^\/api\/public\/fields\/([a-f0-9]{48})$/, async (req, res, [token]) => {
    const shared = getPublicField(token);
    if (!shared) throw new HttpError(404, 'This shared field is not available');
    res.setHeader('x-robots-tag', 'noindex, nofollow');
    return send(res, 200, shared);
  }],

  ['POST', /^\/api\/tasks$/, async (req, res, _params, actor) => {
    createTask(await readBody(req));
    return ok(res, actor);
  }],
  ['POST', /^\/api\/tasks\/bulk$/, async (req, res, _params, actor) => {
    const body = await readBody(req);
    const result = bulkTaskAction(body);
    return send(res, 200, { ...stateFor(actor), bulk: result });
  }],
  ['PATCH', /^\/api\/tasks\/([^/]+)$/, async (req, res, [id], actor) => {
    updateTask(id, await readBody(req));
    return ok(res, actor);
  }],
  ['DELETE', /^\/api\/tasks\/([^/]+)$/, async (req, res, [id], actor) => {
    deleteTask(id);
    return ok(res, actor);
  }],
  ['POST', /^\/api\/tasks\/([^/]+)\/restore$/, async (req, res, [id], actor) => {
    const body = await readBody(req);
    restoreTask(id, body?.dependsOn);
    return ok(res, actor);
  }],
  // Complete and move answer with the rows they added, so Undo can remove them.
  ['POST', /^\/api\/tasks\/([^/]+)\/complete$/, async (req, res, [id], actor) => {
    const body = await readBody(req);
    const result = completeTask(id, { skip: !!body.skip });
    return send(res, 200, { ...stateFor(actor), created: result.nextTaskId ? [result.nextTaskId] : [] });
  }],
  ['POST', /^\/api\/tasks\/([^/]+)\/reopen$/, async (req, res, [id], actor) => {
    reopenTask(id);
    return ok(res, actor);
  }],
  // Undo of a completion: the old values go back with no new occurrence.
  ['POST', /^\/api\/tasks\/([^/]+)\/state$/, async (req, res, [id], actor) => {
    restoreTaskState(id, await readBody(req));
    return ok(res, actor);
  }],
  ['POST', /^\/api\/tasks\/([^/]+)\/move$/, async (req, res, [id], actor) => {
    const body = await readBody(req);
    const result = moveTask(id, { fieldId: body.fieldId, copy: !!body.copy, copyDependencies: !!body.copyDependencies });
    return send(res, 200, { ...stateFor(actor), created: result.taskId && result.taskId !== id ? [result.taskId] : [] });
  }],
  ['POST', /^\/api\/tasks\/([^/]+)\/snooze$/, async (req, res, [id], actor) => {
    snoozeReminder(id);
    return ok(res, actor);
  }],
  // The reminder was shown, so it never fires for this moment again.
  ['POST', /^\/api\/tasks\/([^/]+)\/reminded$/, async (req, res, [id], actor) => {
    markReminded(id);
    return ok(res, actor);
  }],
  // Resuming adds an occurrence; its id comes back so Undo can remove it.
  ['POST', /^\/api\/tasks\/([^/]+)\/resume-series$/, async (req, res, [id], actor) => {
    const result = resumeSeries(id);
    return send(res, 200, { ...stateFor(actor), created: result.nextTaskId ? [result.nextTaskId] : [] });
  }],
  ['POST', /^\/api\/tasks\/([^/]+)\/notes$/, async (req, res, [id], actor) => {
    const body = await readBody(req);
    if (!String(body.body ?? '').trim()) throw new HttpError(400, 'A note needs text');
    addNote(id, String(body.body).trim());
    return ok(res, actor);
  }],
  ['DELETE', /^\/api\/notes\/([^/]+)$/, async (req, res, [id], actor) => {
    deleteNote(id);
    return ok(res, actor);
  }],
  ['POST', /^\/api\/notes\/([^/]+)\/promote$/, async (req, res, [id], actor) => {
    const body = await readBody(req);
    promoteNote(id, body.mode);
    return ok(res, actor);
  }],
  ['PATCH', /^\/api\/steps\/([^/]+)$/, async (req, res, [id], actor) => {
    const body = await readBody(req);
    setStepDone(id, !!body.done);
    return ok(res, actor);
  }],

  /* ---------- agent API ----------
   * A clean read/write set for outside programs. Tasks are returned one by
   * one with their steps, dependsOn (ids this task waits for), waitingOn (ids
   * that wait on this task), notes and field. A goal is a task with
   * goalHorizon "ongoing" or "long_term".
   */
  ['GET', /^\/api\/agent\/v1\/tasks$/, async (req, res, _p, actor) => {
    requireAgent(actor);
    return send(res, 200, { tasks: listAgentTasks() });
  }],
  ['POST', /^\/api\/agent\/v1\/tasks$/, async (req, res, _p, actor) => {
    requireAgent(actor);
    const id = createTask(await readBody(req));
    const task = getTaskWithDeps(id);
    return send(res, 201, { task: shapeAgentTask(task) });
  }],
  ['GET', /^\/api\/agent\/v1\/tasks\/([^/]+)$/, async (req, res, [id], actor) => {
    requireAgent(actor);
    const task = getTaskWithDeps(id);
    if (!task) throw new HttpError(404, 'Task not found');
    return send(res, 200, { task: shapeAgentTask(task) });
  }],
  ['PATCH', /^\/api\/agent\/v1\/tasks\/([^/]+)$/, async (req, res, [id], actor) => {
    requireAgent(actor);
    const task = updateTask(id, await readBody(req));
    return send(res, 200, { task: shapeAgentTask(task) });
  }],
  ['DELETE', /^\/api\/agent\/v1\/tasks\/([^/]+)$/, async (req, res, [id], actor) => {
    requireAgent(actor);
    deleteTask(id);
    return send(res, 200, { ok: true });
  }],
  ['POST', /^\/api\/agent\/v1\/tasks\/([^/]+)\/complete$/, async (req, res, [id], actor) => {
    requireAgent(actor);
    const body = await readBody(req);
    const result = completeTask(id, { skip: !!body.skip });
    const task = getTaskWithDeps(id);
    return send(res, 200, { task: task ? shapeAgentTask(task) : null, nextTaskId: result.nextTaskId });
  }],
  ['POST', /^\/api\/agent\/v1\/tasks\/([^/]+)\/reopen$/, async (req, res, [id], actor) => {
    requireAgent(actor);
    reopenTask(id);
    const task = getTaskWithDeps(id);
    return send(res, 200, { task: task ? shapeAgentTask(task) : null });
  }],
  ['POST', /^\/api\/agent\/v1\/tasks\/([^/]+)\/notes$/, async (req, res, [id], actor) => {
    requireAgent(actor);
    const body = await readBody(req);
    if (!String(body.body ?? body.text ?? '').trim()) throw new HttpError(400, 'A note needs text');
    const noteId = addNote(id, String(body.body ?? body.text).trim());
    return send(res, 201, { noteId, task: shapeAgentTask(getTaskWithDeps(id)) });
  }],
  ['GET', /^\/api\/agent\/v1\/fields$/, async (req, res, _p, actor) => {
    requireAgent(actor);
    return send(res, 200, { fields: getState().fields });
  }],
  ['POST', /^\/api\/agent\/v1\/fields$/, async (req, res, _p, actor) => {
    requireAgent(actor);
    const body = await readBody(req);
    if (!String(body.name ?? '').trim()) throw new HttpError(400, 'A field needs a name');
    const id = createField({ name: String(body.name).trim(), description: body.description, color: body.color, emoji: body.emoji, priorityUrgency: body.priorityUrgency });
    return send(res, 201, { field: getState().fields.find((f) => f.id === id) || null });
  }],
  ['GET', /^\/api\/agent\/v1\/overview$/, async (req, res, _p, actor) => {
    requireAgent(actor);
    return send(res, 200, agentOverview());
  }],
];

async function clearClientErrorsFor(userId) {
  let removed = 0;
  try {
    const text = await fs.readFile(CLIENT_ERROR_LOG, 'utf8');
    const keep = [];
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        if (JSON.parse(line).userId === userId) { removed++; continue; }
      } catch { /* keep lines the log cannot parse */ }
      keep.push(line);
    }
    const tmp = CLIENT_ERROR_LOG + '.tmp';
    await fs.writeFile(tmp, keep.length ? keep.join('\n') + '\n' : '');
    await fs.rename(tmp, CLIENT_ERROR_LOG);
  } catch { /* no file means nothing to clear */ }
  return removed;
}

async function serveStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Bad request');
    return;
  }
  const rawRel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
      const legalSlug = rawRel.match(/^(privacy|terms|refunds|support|buy)(?:\.html)?\/?$/i)?.[1];
  const rel = legalSlug ? `${legalSlug.toLowerCase()}.html` : rawRel;
  const file = path.resolve(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) && file !== path.join(PUBLIC, 'index.html')) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    let data = await fs.readFile(file);
    // Replace by file type, not by URL, so every path form gets the email
    // (with or without .html, and any letter case on Windows).
    const ext = path.extname(file).toLowerCase();
    const type = MIME[ext] || 'application/octet-stream';
    if (type === MIME['.html']) {
      let text = data.toString('utf8');
      if (text.includes('{{SUPPORT_EMAIL_LINE}}')) text = text.replaceAll('{{SUPPORT_EMAIL_LINE}}', supportEmailLineHtml());
      if (text.includes('{{SELLER_DETAILS_LINE}}')) text = text.replaceAll('{{SELLER_DETAILS_LINE}}', sellerDetailsHtml());
      if (text.includes('{{REFUND_DAYS}}')) text = text.replaceAll('{{REFUND_DAYS}}', String(REFUND_DAYS));
      data = Buffer.from(text, 'utf8');
    }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(data);
  } catch {
    const html = await fs.readFile(path.join(PUBLIC, 'index.html'));
    res.writeHead(200, { 'content-type': MIME['.html'], 'cache-control': 'no-store' });
    res.end(html);
  }
}

/* ---------- Polar payments (optional) ----------
 * Checkout links need POLAR_ACCESS_TOKEN and POLAR_PRODUCT_ID. Webhooks need
 * POLAR_WEBHOOK_SECRET and a public HTTPS URL for /api/payments/polar/webhook.
 * POLAR_SERVER=sandbox points at the Polar sandbox; anything else uses production.
 */
const polarConfig = (() => {
  const accessToken = String(process.env.POLAR_ACCESS_TOKEN || '').trim();
  const productId = String(process.env.POLAR_PRODUCT_ID || '').trim();
  const webhookSecret = String(process.env.POLAR_WEBHOOK_SECRET || '').trim();
  const successUrl = String(process.env.POLAR_SUCCESS_URL || '').trim() || null;
  const sandbox = String(process.env.POLAR_SERVER || '').trim().toLowerCase() === 'sandbox';
  const apiBase = String(process.env.POLAR_API_BASE || (sandbox ? 'https://sandbox-api.polar.sh' : 'https://api.polar.sh')).replace(/\/+$/, '');
  return { accessToken, productId, webhookSecret, successUrl, sandbox, apiBase };
})();
const buyConfig = (() => {
  const num = (name, fallback) => {
    const raw = process.env[name];
    return raw === undefined || raw === '' ? fallback : Number(raw);
  };
  const price = num('BUY_PRICE', 20);
  const currency = String(process.env.BUY_CURRENCY || 'USD').trim().toUpperCase();
  const seats = num('BUY_SEATS', 2);
  const termDays = num('BUY_TERM_DAYS', 365);
  let valid = Number.isFinite(price) && price > 0 && price <= 1_000_000
    && /^[A-Z]{3}$/.test(currency)
    && Number.isInteger(seats) && seats >= 1 && seats <= 100
    && Number.isInteger(termDays) && termDays >= 1 && termDays <= 3650;
  if (!valid) console.warn('[buy] BUY_PRICE, BUY_CURRENCY, BUY_SEATS or BUY_TERM_DAYS is not valid; the Buy page is off');
  return { valid, price: Number.isFinite(price) ? price : 20, currency: /^[A-Z]{3}$/.test(currency) ? currency : 'USD', seats: Number.isInteger(seats) ? seats : 2, termDays: Number.isInteger(termDays) ? termDays : 365 };
})();
const polarTouched = Boolean(polarConfig.accessToken || polarConfig.productId || polarConfig.webhookSecret);
if (polarTouched) {
  const missing = [];
  if (!polarConfig.accessToken) missing.push('POLAR_ACCESS_TOKEN');
  if (!polarConfig.productId) missing.push('POLAR_PRODUCT_ID');
  if (!polarConfig.webhookSecret) missing.push('POLAR_WEBHOOK_SECRET');
  if (missing.length) {
    console.warn(`[payments] Polar is partly set. Missing: ${missing.join(', ')}`);
  } else {
    console.log(`[payments] Polar is on (${polarConfig.sandbox ? 'sandbox' : 'production'})`);
  }
  if (!process.env.ADMIN_PATH || !process.env.ADMIN_PASSWORD) {
    console.warn('[payments] Polar needs the admin portal for orders and licences. Set ADMIN_PATH and ADMIN_PASSWORD too.');
  }
}

/* ---------- Licence key email (optional) ----------
 * RESEND_API_KEY and MAIL_FROM turn on licence key emails through Resend.
 * RESEND_API_BASE overrides the API host (for tests).
 */
const emailConfig = (() => {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  const from = String(process.env.MAIL_FROM || '').trim();
  const apiBase = String(process.env.RESEND_API_BASE || 'https://api.resend.com').replace(/\/+$/, '');
  return { apiKey, from, apiBase };
})();
if (emailConfig.apiKey || emailConfig.from) {
  const missing = [];
  if (!emailConfig.apiKey) missing.push('RESEND_API_KEY');
  if (!emailConfig.from) missing.push('MAIL_FROM');
  if (missing.length) console.warn(`[email] Licence emails are off. Missing: ${missing.join(', ')}`);
  else console.log('[email] Licence key emails are on (Resend)');
}

if (emailConfig.apiKey && emailConfig.from) {
  console.log(`[email] Licence expiry reminders are on (${expiryReminderDays()} days before expiry)`);
}

// The admin portal exists only when both env vars are set. Without them this
// module is never loaded and every admin URL behaves like an ordinary app URL.
let adminPortal = null;
if (process.env.ADMIN_PATH || process.env.ADMIN_PASSWORD) {
  if (!process.env.ADMIN_PATH || !process.env.ADMIN_PASSWORD) {
    console.warn('[admin] Set both ADMIN_PATH and ADMIN_PASSWORD to turn on the admin portal; it is off.');
  } else {
    try {
      const { setupAdmin } = await import('./admin.js');
      adminPortal = setupAdmin({
        basePath: process.env.ADMIN_PATH,
        password: process.env.ADMIN_PASSWORD,
        readBody,
        readRawBody,
        send,
        callerIp,
        isHttps: requestIsHttps,
        polar: polarConfig,
        email: emailConfig,
        buy: buyConfig,
      });
      console.log('[admin] Admin portal is on');
      const buyOffer = adminPortal.buyOffer?.();
      if (buyOffer?.enabled) {
        console.log(`[buy] Public Buy page is on (${buyOffer.seats} seats, ${buyOffer.price} ${buyOffer.currency}, ${buyOffer.termDays} days)`);
      } else {
        console.log('[buy] Public Buy page is off. It needs Polar checkout, the Polar webhook, Resend email and valid BUY_* values.');
      }
    } catch (err) {
      console.error(`[admin] Admin portal is off: ${err.message}`);
    }
  }
}

async function handleHealth(req, res) {
  if (req.method !== 'GET') {
    res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', allow: 'GET' })
      .end(JSON.stringify({ ok: false, error: 'Method not allowed' }));
    return;
  }
  try {
    // Read the schema, not only the connection, so a closed or broken database fails here.
    const row = db.prepare('SELECT 1 AS ok FROM sqlite_master LIMIT 1').get();
    if (!row || Number(row.ok) !== 1) throw new Error('Database check returned no answer');
    send(res, 200, { ok: true, status: 'up', database: 'ok', version: APP_VERSION });
  } catch (err) {
    console.error(`[health] Database check failed: ${err.message}`);
    send(res, 503, { ok: false, status: 'down', database: 'down', version: APP_VERSION });
  }
}

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`);
  const pathname = url.pathname;

  if (pathname === '/health') {
    await handleHealth(req, res);
    return;
  }

  if (adminPortal && await adminPortal.handle(req, res, pathname)) return;
  if (adminPortal && await adminPortal.handleWebhook(req, res, pathname)) return;

  // The read-only public page for a shared field. The page reads the token from
  // its address, then asks the public API for the data.
  if (/^\/share(?:\/[^/]+)?\/?$/.test(pathname)) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    res.setHeader('x-robots-tag', 'noindex, nofollow');
    return serveStatic(req, res, '/share.html');
  }

  if (!pathname.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    return serveStatic(req, res, pathname);
  }

  for (const [method, pattern, handler] of routes) {
    const m = pathname.match(pattern);
    if (!m) continue;
    if (method !== req.method) continue;
    try {
      // Every rule runs for one user: the session's, or the local mode's.
      const actor = currentActor(req);
      await withUser(actor.userId, () => handler(req, res, m.slice(1).map(decodeURIComponent), actor));
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (err?.retryAfter) res.setHeader('retry-after', String(err.retryAfter));
      send(res, status, { error: err.message || 'Something went wrong' });
    }
    return;
  }
  send(res, 404, { error: 'No such endpoint' });
}

const server = http.createServer(handleRequest);

/*
 * Optional public edge for a tunnel (PUBLIC_PORT). It answers only for the
 * admin portal, the Polar webhook, GET /health, the read-only share page and
 * its public field API, plus the few static files that page needs. The app,
 * its other pages and its private API never reach the internet through the
 * tunnel. /health is public and read-only, so an outside uptime checker can
 * use the tunnel address. Every other path gets a plain 404.
 */
let publicServer = null;
if (process.env.PUBLIC_PORT) {
  const publicPort = Number(process.env.PUBLIC_PORT);
  if (!adminPortal) {
    console.warn('[admin] PUBLIC_PORT is set but the admin portal is off, so no public edge was started.');
  } else if (!Number.isInteger(publicPort) || publicPort < 1 || publicPort > 65535 || publicPort === PORT) {
    console.warn('[admin] PUBLIC_PORT must be a port number that differs from PORT; no public edge was started.');
  } else {
    publicServer = http.createServer(async (req, res) => {
      try {
        const pathname = new URL(req.url, `http://${req.headers.host || HOST}`).pathname;
        if (pathname === '/health') {
          await handleHealth(req, res);
          return;
        }
        // The read-only share page and the files it needs.
        if (/^\/share(?:\/[^/]+)?\/?$/.test(pathname)) {
          if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
          res.setHeader('x-robots-tag', 'noindex, nofollow');
          await serveStatic(req, res, '/share.html');
          return;
        }
        if (pathname === '/styles.css' || pathname === '/js/share.js' || pathname === '/logo.svg') {
          if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
          await serveStatic(req, res, pathname);
          return;
        }
        // Public field view for a shared field. The token is the only key.
        const publicField = pathname.match(/^\/api\/public\/fields\/([a-f0-9]{48})$/);
        if (publicField) {
          if (req.method !== 'GET') {
            send(res, 405, { ok: false, error: 'Method not allowed' });
            return;
          }
          const shared = getPublicField(publicField[1]);
          if (!shared) {
            res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              .end(JSON.stringify({ error: 'This shared field is not available' }));
            return;
          }
          res.setHeader('x-robots-tag', 'noindex, nofollow');
          send(res, 200, shared);
          return;
        }
        const base = adminPortal.basePath;
        if (pathname === base || pathname.startsWith(`${base}/`)) {
          await adminPortal.handle(req, res, pathname);
          return;
        }
        if (pathname === adminPortal.webhookPath) {
          const handled = await adminPortal.handleWebhook(req, res, pathname);
          if (!handled && !res.headersSent) res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
          return;
        }
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }).end('Not found');
      } catch (err) {
        console.error('[admin] Public edge request failed:', err);
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('Server error');
        else res.end();
      }
    });
    publicServer.on('error', (err) => console.error(`[admin] Public edge failed to start: ${err.message}`));
    publicServer.listen(publicPort, HOST, () => {
      console.log(`[admin] Public edge on http://${HOST}:${publicPort} (admin path, Polar webhook, /health and public share only)`);
    });
  }
}

startExpiryReminders(emailConfig);

server.listen(PORT, HOST, () => {
  console.log(`Mr. TaskField v${APP_VERSION} on http://${HOST}:${PORT}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (publicServer) publicServer.close();
    server.close(() => {
      closeDb();
      process.exit(0);
    });
    // A stuck keep-alive connection must not keep the process alive.
    setTimeout(() => { closeDb(); process.exit(0); }, 3000).unref();
  });
}
