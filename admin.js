/*
 * Admin portal: licences and orders.
 *
 * It is off unless both ADMIN_PATH and ADMIN_PASSWORD are set in the environment.
 * Customers get no link to it: the server imports this module only when it is
 * configured, and the desktop bundle leaves it out. The path is a secret, but the
 * password is the lock: every admin API call needs a signed session cookie.
 *
 * An order is a record kept by hand or paid online. Marking it paid signs a
 * licence key for the customer; refunding it revokes that key and the activation
 * it holds. Issued keys are rebuilt from their stored fields (id, seats, expiry);
 * the raw key is never stored in the database.
 *
 * With Polar set (POLAR_ACCESS_TOKEN, POLAR_PRODUCT_ID, POLAR_WEBHOOK_SECRET), a
 * pending order gets a hosted checkout link. Polar's signed webhooks then mark
 * the order paid and issue its licence key, or refund and revoke it.
 * With Resend set (RESEND_API_KEY, MAIL_FROM), a paid order also emails the key
 * to the customer once. The portal can send it again by hand.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { db, HttpError, tx } from './db.js';
import { keyForLicence, sendResendEmail } from './licence-helpers.js';
import { cancelLicenceRecoverySends } from './licence-email.js';
import { expiryReminderDays } from './licence-reminders.js';
import { enforceSeats } from './auth.js';
import { alert, warnAndAlert } from './alerts.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_DIR = path.join(ROOT, 'admin');
const COOKIE = 'mtf_admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
// A new payment link stays out of the Needs attention card for this long.
const UNPAID_GRACE_MS = 10 * 60 * 1000;
const envInt = (name, fallback) => {
  const raw = process.env[name];
  const value = Number(raw);
  return raw === undefined || raw === '' || !Number.isFinite(value)
    ? fallback
    : Math.max(1, Math.floor(value));
};
const ACTION_LOG_LIMIT = envInt('ADMIN_ACTION_LOG_LIMIT', 200);
const ACTION_RETENTION_DAYS = envInt('ADMIN_ACTION_RETENTION_DAYS', 180);
const WEBHOOK_PATH = '/api/payments/polar/webhook';
const WEBHOOK_TOLERANCE_SECONDS = 300;

const FILES = {
  'index.html': 'text/html; charset=utf-8',
  'admin.css': 'text/css; charset=utf-8',
  'admin.js': 'text/javascript; charset=utf-8',
};

const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const now = () => new Date().toISOString();
const sha = (value) => createHash('sha256').update(value).digest('hex');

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

function parseEmail(value) {
  const email = String(value ?? '').trim().toLowerCase();
  if (!EMAIL.test(email) || email.length > 254) throw new HttpError(400, 'Enter a valid customer email');
  return email;
}

function parseSeats(value) {
  const n = Number(value ?? 1);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new HttpError(400, 'Seats must be a whole number from 1 to 100');
  return n;
}

function parseCents(value) {
  if (value === '' || value === null || value === undefined) return 0;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'Amount must be zero or more');
  const cents = Math.round(n * 100);
  if (cents > 100_000_000) throw new HttpError(400, 'Amount is too large');
  return cents;
}

function parseCurrency(value) {
  const code = String(value ?? 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) throw new HttpError(400, 'Currency must be a 3-letter code');
  return code;
}

function parseExpiry(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const when = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? new Date(`${raw}T23:59:59.999Z`) : new Date(raw);
  if (Number.isNaN(when.getTime())) throw new HttpError(400, 'Expiry must be a valid date');
  return when.toISOString();
}

function parseText(value, max) {
  const text = String(value ?? '').trim();
  return text ? text.slice(0, max) : null;
}

export function setupAdmin({ basePath, password, readBody, readRawBody, send, callerIp, isHttps = (req) => Boolean(req.socket && req.socket.encrypted), polar = null, email = null, buy = null }) {
  const cleanPath = String(basePath ?? '').trim().replace(/\/+$/, '');
  if (!/^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(cleanPath)
    || cleanPath.length < 8
    || cleanPath.split('/')[1].toLowerCase() === 'api') {
    throw new Error('ADMIN_PATH must start with /, use only letters, numbers, - and _, be at least 8 characters long, and not start with /api');
  }
  if (typeof password !== 'string' || password.length < 12) {
    throw new Error('ADMIN_PASSWORD must have at least 12 characters');
  }

  const base = cleanPath;
  const passwordDigest = createHash('sha256').update(password).digest();
  // A fresh key per server run: a restart signs the admin out everywhere.
  const sessionKey = randomBytes(32);
  const revokedSessions = new Set();
  const failures = new Map();

  db.exec(`
CREATE TABLE IF NOT EXISTS admin_orders (
  id TEXT PRIMARY KEY,
  customer_email TEXT NOT NULL,
  customer_name TEXT,
  seats INTEGER NOT NULL DEFAULT 1,
  amount_cents INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'USD',
  expires_at TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  licence_id TEXT,
  provider TEXT,
  provider_order_id TEXT,
  checkout_id TEXT,
  checkout_url TEXT,
  checkout_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  paid_at TEXT,
  refunded_at TEXT,
  email_sent_at TEXT,
  email_error TEXT,
  email_claim_at TEXT,
  email_claim_key TEXT
);

CREATE TABLE IF NOT EXISTS admin_licences (
  id TEXT PRIMARY KEY,
  customer_email TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'pro',
  seats INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  order_id TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  revoked_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_admin_licences_order ON admin_licences(order_id);

CREATE TABLE IF NOT EXISTS payment_events (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  type TEXT,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admin_actions (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  action TEXT NOT NULL,
  order_id TEXT,
  licence_id TEXT,
  customer_email TEXT,
  reason TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_actions_created ON admin_actions(created_at);
`);
  pruneActionLog();

  // Orders made before payments existed lack these columns.
  const orderColumns = db.prepare('PRAGMA table_info(admin_orders)').all().map((c) => c.name);
  for (const [column, decl] of [
    ['provider', 'TEXT'],
    ['provider_order_id', 'TEXT'],
    ['checkout_id', 'TEXT'],
    ['checkout_url', 'TEXT'],
    ['checkout_at', 'TEXT'],
    ['email_sent_at', 'TEXT'],
    ['email_error', 'TEXT'],
    ['email_claim_at', 'TEXT'],
    ['email_claim_key', 'TEXT'],
  ]) {
    if (!orderColumns.includes(column)) db.exec(`ALTER TABLE admin_orders ADD COLUMN ${column} ${decl}`);
  }

  // A send claim left by an earlier run is no longer in flight. Keep its claim
  // key so the next try reuses the same Resend idempotency key.
  db.prepare('UPDATE admin_orders SET email_claim_at = NULL WHERE email_claim_at IS NOT NULL').run();

  // account.js adds this column on first account use; the overview reads it directly.
  const userColumns = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (userColumns.length && !userColumns.includes('display_name')) db.exec('ALTER TABLE users ADD COLUMN display_name TEXT');

  /* ---------- session ---------- */

  function signedIn(req) {
    const raw = readCookie(req, COOKIE);
    if (!raw || revokedSessions.has(raw)) return false;
    const dot = raw.lastIndexOf('.');
    if (dot < 1) return false;
    const exp = Number(raw.slice(0, dot));
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = createHmac('sha256', sessionKey).update(String(exp)).digest('base64url');
    const a = Buffer.from(raw.slice(dot + 1));
    const b = Buffer.from(expected);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function setSessionCookie(req, res) {
    const exp = Date.now() + SESSION_TTL_MS;
    const sig = createHmac('sha256', sessionKey).update(String(exp)).digest('base64url');
    const secure = isHttps(req) ? '; Secure' : '';
    res.setHeader('set-cookie', `${COOKIE}=${exp}.${sig}; Path=${base}; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`);
  }

  function clearSessionCookie(req, res) {
    const secure = isHttps(req) ? '; Secure' : '';
    res.setHeader('set-cookie', `${COOKIE}=; Path=${base}; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
  }

  function blockedFor(ip) {
    const entry = failures.get(ip);
    if (!entry) return 0;
    if (Date.now() >= entry.resetAt) { failures.delete(ip); return 0; }
    return entry.count >= LOGIN_MAX_FAILURES ? entry.resetAt - Date.now() : 0;
  }

  function recordFailure(ip) {
    const entry = failures.get(ip);
    if (!entry || Date.now() >= entry.resetAt) failures.set(ip, { count: 1, resetAt: Date.now() + LOGIN_WINDOW_MS });
    else entry.count += 1;
  }

  /* ---------- licences ---------- */

  function insertLicence({ customer_email, seats, expires_at, order_id }) {
    const id = `lic-${randomUUID()}`;
    db.prepare(`INSERT INTO admin_licences (id, customer_email, plan, seats, expires_at, order_id, created_at)
      VALUES (?,?,?,?,?,?,?)`).run(id, customer_email, 'pro', seats, expires_at, order_id ?? null, now());
    return db.prepare('SELECT * FROM admin_licences WHERE id = ?').get(id);
  }

  function publicLicence(row) {
    const key = keyForLicence(row);
    const hash = sha(key);
    const stamp = now();
    const activation = db.prepare(`SELECT l.id AS activation_id, l.activated_at, u.email
      FROM licenses l JOIN users u ON u.id = l.user_id
      WHERE l.key_hash = ? AND l.revoked_at IS NULL ORDER BY l.activated_at DESC LIMIT 1`).get(hash);
    const status = row.revoked_at ? 'revoked' : (row.expires_at && row.expires_at <= stamp ? 'expired' : 'active');
    return {
      id: row.id,
      customerEmail: row.customer_email,
      plan: row.plan,
      seats: row.seats,
      expiresAt: row.expires_at,
      orderId: row.order_id,
      createdAt: row.created_at,
      revokedAt: row.revoked_at,
      revokedReason: row.revoked_reason,
      status,
      key,
      hint: key.slice(-4),
      activatedBy: activation ? activation.email : null,
      activationId: activation ? activation.activation_id : null,
    };
  }

  /*
   * A revoked key stays blocked even though its signature is still valid, and any
   * account using it drops to free in the same transaction. enforceSeats then
   * signs out the devices the smaller plan no longer covers.
   */
  function revokeKeyHash(hash, reason, { enforce = true, reissueSeats = null } = {}) {
    const stamp = now();
    db.prepare(`INSERT INTO revoked_keys (key_hash, revoked_at, reason) VALUES (?,?,?)
      ON CONFLICT(key_hash) DO UPDATE SET revoked_at = excluded.revoked_at, reason = excluded.reason`)
      .run(hash, stamp, reason);
    const userIds = db.prepare('SELECT DISTINCT user_id FROM licenses WHERE key_hash = ? AND revoked_at IS NULL')
      .all(hash).map((r) => r.user_id);
    if (reissueSeats === null) {
      db.prepare('UPDATE licenses SET revoked_at = ?, revoked_reason = ? WHERE key_hash = ? AND revoked_at IS NULL')
        .run(stamp, reason, hash);
    } else {
      db.prepare('UPDATE licenses SET revoked_at = ?, revoked_reason = ?, reissue_seats = ? WHERE key_hash = ? AND revoked_at IS NULL')
        .run(stamp, reason, reissueSeats, hash);
    }
    cancelLicenceRecoverySends(hash);
    if (enforce) for (const userId of userIds) enforceSeats(userId);
  }

  function revokeLicenceRow(licenceId, reason, opts = {}) {
    const licence = db.prepare('SELECT * FROM admin_licences WHERE id = ?').get(licenceId);
    if (!licence) return;
    if (!licence.revoked_at) {
      db.prepare('UPDATE admin_licences SET revoked_at = ?, revoked_reason = ? WHERE id = ?').run(now(), reason, licenceId);
    }
    revokeKeyHash(sha(keyForLicence(licence)), reason, opts);
  }

  // A reissue revoked the old key and holds its seats and notice until the new key
  // activates. When the order ends without that activation, clear the hold so the
  // account drops back to Free. Returns the accounts whose hold was cleared.
  function clearReissueHolds(orderId, reason) {
    if (!orderId) return [];
    const users = new Set();
    for (const row of db.prepare('SELECT * FROM admin_licences WHERE order_id = ?').all(orderId)) {
      const hash = sha(keyForLicence(row));
      for (const r of db.prepare("SELECT user_id FROM licenses WHERE key_hash = ? AND revoked_reason = 'reissue'").all(hash)) {
        users.add(r.user_id);
      }
      db.prepare("UPDATE licenses SET revoked_reason = ?, reissue_seats = NULL WHERE key_hash = ? AND revoked_reason = 'reissue'").run(reason, hash);
    }
    return [...users];
  }

  // Keep the action log small: drop old rows and anything past the newest limit.
  function pruneActionLog() {
    const cutoff = new Date(Date.now() - ACTION_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    db.prepare('DELETE FROM admin_actions WHERE created_at < ?').run(cutoff);
    db.prepare(`DELETE FROM admin_actions WHERE rowid NOT IN (
      SELECT rowid FROM admin_actions ORDER BY created_at DESC, rowid DESC LIMIT ?
    )`).run(ACTION_LOG_LIMIT);
  }

  function logAction(action, { orderId = null, licenceId = null, customerEmail = null, reason }) {
    db.prepare(`INSERT INTO admin_actions (id, created_at, action, order_id, licence_id, customer_email, reason)
      VALUES (?,?,?,?,?,?,?)`).run(`act-${randomUUID()}`, now(), action, orderId, licenceId, customerEmail, reason);
    pruneActionLog();
  }

  /* ---------- orders ---------- */

  function getOrder(id) {
    const order = db.prepare('SELECT * FROM admin_orders WHERE id = ?').get(id);
    if (!order) throw new HttpError(404, 'No such order');
    return order;
  }

  function shapeOrder(o, licence, reissueHold = null) {
    return {
      id: o.id,
      customerEmail: o.customer_email,
      customerName: o.customer_name,
      seats: o.seats,
      amountCents: o.amount_cents,
      currency: o.currency,
      expiresAt: o.expires_at,
      notes: o.notes,
      status: o.status,
      licenceId: o.licence_id,
      provider: o.provider ?? null,
      providerOrderId: o.provider_order_id ?? null,
      checkoutId: o.checkout_id ?? null,
      checkoutUrl: o.checkout_url ?? null,
      checkoutAt: o.checkout_at ?? null,
      createdAt: o.created_at,
      updatedAt: o.updated_at,
      paidAt: o.paid_at,
      refundedAt: o.refunded_at,
      emailSentAt: o.email_sent_at ?? null,
      emailError: o.email_error ?? null,
      licence: licence ?? null,
      reissueHold: reissueHold ?? null,
    };
  }

  function createOrder(body) {
    const id = `ord-${randomUUID()}`;
    const stamp = now();
    db.prepare(`INSERT INTO admin_orders
      (id, customer_email, customer_name, seats, amount_cents, currency, expires_at, notes, status, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      id,
      parseEmail(body.customerEmail),
      parseText(body.customerName, 120),
      parseSeats(body.seats),
      parseCents(body.amount),
      parseCurrency(body.currency),
      parseExpiry(body.expiresAt),
      parseText(body.notes, 1000),
      'pending',
      stamp,
      stamp,
    );
    return shapeOrder(getOrder(id), null);
  }

  function markOrderPaid(id) {
    return tx(() => {
      const order = getOrder(id);
      if (order.status === 'paid') return;
      if (order.status !== 'pending') throw new HttpError(400, `This order is ${order.status} and cannot be marked paid`);
      const licence = insertLicence({
        customer_email: order.customer_email,
        seats: order.seats,
        expires_at: order.expires_at,
        order_id: order.id,
      });
      const stamp = now();
      db.prepare(`UPDATE admin_orders SET status = 'paid', licence_id = ?, paid_at = ?, updated_at = ? WHERE id = ?`)
        .run(licence.id, stamp, stamp, id);
    });
  }

  function refundOrder(id) {
    return tx(() => {
      const order = getOrder(id);
      if (order.status !== 'paid') throw new HttpError(400, 'Only a paid order can be refunded');
      if (order.provider === 'polar') throw new HttpError(400, 'Refund this order in Polar. Its webhook marks the order refunded and revokes the key.');
      const stamp = now();
      db.prepare(`UPDATE admin_orders SET status = 'refunded', refunded_at = ?, updated_at = ? WHERE id = ?`).run(stamp, stamp, id);
      if (order.licence_id) revokeLicenceRow(order.licence_id, 'refund');
      // A reissued order can be refunded before the new key is activated. Clear
      // the old activation's reissue hold, so the account drops back to Free.
      for (const userId of clearReissueHolds(id, 'refund')) enforceSeats(userId);
      logAction('refund', {
        orderId: order.id,
        licenceId: order.licence_id,
        customerEmail: order.customer_email,
        reason: 'Refunded in the admin portal; licence key revoked.',
      });
    });
  }

  function cancelOrder(id) {
    const order = getOrder(id);
    if (order.status !== 'pending') throw new HttpError(400, 'Only a pending order can be cancelled. Refund a paid order instead.');
    db.prepare("UPDATE admin_orders SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now(), id);
  }

  // End the old key's seat hold without refunding the order or revoking the
  // replacement key. The account drops to Free and extra devices are signed out;
  // the replacement key stays valid and can still be activated later.
  function endReissueHold(id) {
    return tx(() => {
      const order = getOrder(id);
      if (order.status !== 'paid') {
        throw new HttpError(400, `This order is ${order.status}; only a paid order can have a replacement-key hold`);
      }
      const users = clearReissueHolds(id, 'hold_ended');
      if (!users.length) throw new HttpError(400, 'This order has no pending replacement-key hold to end');
      for (const userId of users) enforceSeats(userId);
      logAction('end_hold', {
        orderId: order.id,
        licenceId: order.licence_id,
        customerEmail: order.customer_email,
        reason: `Ended the old key seat hold (${users.length} account${users.length === 1 ? '' : 's'} dropped to Free); order stays paid and replacement key stays valid.`,
      });
      return { accounts: users.length };
    });
  }

  // Fix a typo or change details on a pending or paid order. Changing the seats
  // or expiry of a paid order revokes the old licence key and issues a new one,
  // because both values are inside the signed key. Changing the email of a paid
  // order moves the licence email address. Any change that affects the key clears
  // the old email state, so the key can be emailed again. The amount and currency
  // stay fixed after payment.
  function updateOrder(id, body = {}) {
    return tx(() => {
      const order = getOrder(id);
      if (order.status !== 'pending' && order.status !== 'paid') {
        throw new HttpError(400, `This order is ${order.status}; only a pending or paid order can be edited`);
      }
      const paid = order.status === 'paid';
      const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
      const sets = [];
      const args = [];
      const changes = [];
      const expiryLabel = (value) => (value ? value.slice(0, 10) : 'never');
      let newEmail = order.customer_email;
      let emailChanged = false;
      if (has('customerEmail')) {
        newEmail = parseEmail(body.customerEmail);
        if (newEmail !== order.customer_email) {
          emailChanged = true;
          sets.push('customer_email = ?');
          args.push(newEmail);
          changes.push(`email ${order.customer_email} -> ${newEmail}`);
        }
      }
      if (has('customerName')) {
        const newName = parseText(body.customerName, 120);
        sets.push('customer_name = ?');
        args.push(newName);
        if (newName !== (order.customer_name ?? null)) changes.push('customer name updated');
      }
      if (has('notes')) {
        const newNotes = parseText(body.notes, 1000);
        sets.push('notes = ?');
        args.push(newNotes);
        if (newNotes !== (order.notes ?? null)) changes.push('notes updated');
      }

      const newSeats = has('seats') ? parseSeats(body.seats) : order.seats;
      const newExpires = has('expiresAt') ? parseExpiry(body.expiresAt) : order.expires_at;
      const seatsChanged = newSeats !== order.seats;
      const expiryChanged = newExpires !== order.expires_at;
      if (seatsChanged) changes.push(`seats ${order.seats} -> ${newSeats}`);
      if (expiryChanged) changes.push(`expiry ${expiryLabel(order.expires_at)} -> ${expiryLabel(newExpires)}`);
      if (has('amount')) {
        const cents = parseCents(body.amount);
        if (cents !== order.amount_cents) {
          if (paid) throw new HttpError(400, 'The amount stays fixed on a paid order. Refund this order and make a new one to change it.');
          sets.push('amount_cents = ?');
          args.push(cents);
        }
      }
      if (has('currency')) {
        const currency = parseCurrency(body.currency);
        if (currency !== order.currency) {
          if (paid) throw new HttpError(400, 'The currency stays fixed on a paid order. Refund this order and make a new one to change it.');
          sets.push('currency = ?');
          args.push(currency);
        }
      }

      const reissue = paid && (seatsChanged || expiryChanged);
      if (!paid) {
        if (seatsChanged) { sets.push('seats = ?'); args.push(newSeats); }
        if (expiryChanged) { sets.push('expires_at = ?'); args.push(newExpires); }
      }
      if (!sets.length && !reissue) return { changed: false, emailCleared: false, keyReissued: false };

      const stamp = now();
      let emailCleared = false;
      let licenceId = order.licence_id;
      if (paid) {
        // Any change to the key or the address clears the old email state and the
        // Resend idempotency key, so the key can be sent again.
        if (reissue) {
          // No seat check until the replacement key is activated: the old seats
          // stay in force meanwhile, so extra devices are not signed out.
          if (order.licence_id) revokeLicenceRow(order.licence_id, 'reissue', { enforce: false, reissueSeats: newSeats });
          const licence = insertLicence({ customer_email: newEmail, seats: newSeats, expires_at: newExpires, order_id: order.id });
          licenceId = licence.id;
          sets.push('licence_id = ?', 'seats = ?', 'expires_at = ?');
          args.push(licence.id, newSeats, newExpires);
        }
        if (reissue || emailChanged) {
          sets.push('email_sent_at = NULL', 'email_error = NULL', 'email_claim_at = NULL', 'email_claim_key = NULL');
          emailCleared = true;
        }
      }

      sets.push('updated_at = ?');
      args.push(stamp, id);
      db.prepare(`UPDATE admin_orders SET ${sets.join(', ')} WHERE id = ?`).run(...args);
      if (paid && emailChanged && !reissue && order.licence_id) {
        db.prepare('UPDATE admin_licences SET customer_email = ? WHERE id = ?').run(newEmail, order.licence_id);
      }
      if (reissue) {
        console.log(`[payments] Order ${order.id} edited: old key revoked and a new key issued (${newSeats} seats, expires ${newExpires ? newExpires.slice(0, 10) : 'never'})`);
        logAction('reissue', {
          orderId: order.id,
          licenceId,
          customerEmail: newEmail,
          reason: `Reissued key after paid order edit: ${changes.join('; ')}. Old key revoked; new key issued.`,
        });
      } else if (paid && changes.length) {
        logAction('paid_order_edit', {
          orderId: order.id,
          licenceId,
          customerEmail: newEmail,
          reason: `Paid order edited: ${changes.join('; ')}.`,
        });
      }
      return { changed: true, emailCleared, keyReissued: reissue, licenceId };
    });
  }

  /* ---------- Polar payments ---------- */

  const polarCheckoutOn = () => Boolean(polar?.accessToken && polar?.productId);
  const polarWebhookOn = () => Boolean(polar?.webhookSecret);
  const buyConfig = {
    valid: buy?.valid !== false,
    price: Number(buy?.price ?? 20),
    currency: String(buy?.currency ?? 'USD').toUpperCase(),
    seats: Number(buy?.seats ?? 2),
    termDays: Number(buy?.termDays ?? 365),
  };
  // The public Buy page turns on only when a payment can be paid and delivered.
  const buyOn = () => buyConfig.valid && buyConfig.price > 0 && polarCheckoutOn() && polarWebhookOn() && emailOn();
  const BUY_WINDOW_MS = 10 * 60 * 1000;
  const BUY_MAX_PER_IP = 20;
  const buyHits = new Map();

  function checkBuyLimit(ip) {
    const key = String(ip || 'unknown');
    const nowMs = Date.now();
    const recent = (buyHits.get(key) || []).filter((t) => nowMs - t < BUY_WINDOW_MS);
    if (recent.length >= BUY_MAX_PER_IP) {
      const wait = Math.max(1, Math.ceil((recent[0] + BUY_WINDOW_MS - nowMs) / 1000));
      warnAndAlert(`[buy] Checkout limit reached for ${key}; try again in ${wait}s`);
      const err = new HttpError(429, 'Too many checkout requests. Try again later.');
      err.retryAfter = wait;
      throw err;
    }
    recent.push(nowMs);
    buyHits.set(key, recent);
    if (buyHits.size > 1000) {
      for (const [k, list] of buyHits) {
        if (!list.some((t) => nowMs - t < BUY_WINDOW_MS)) buyHits.delete(k);
      }
    }
  }

  function publicBuyOffer() {
    return {
      enabled: buyOn(),
      price: buyConfig.price,
      currency: buyConfig.currency,
      seats: buyConfig.seats,
      termDays: buyConfig.termDays,
    };
  }

  // A public checkout makes a real pending order first, so the webhook can find it.
  async function createPublicCheckout({ email, name, ip = null, successUrl = null } = {}) {
    if (!buyOn()) throw new HttpError(503, 'Buying is not open right now. Try again later.');
    checkBuyLimit(ip);
    const order = createOrder({
      customerEmail: email,
      customerName: name,
      seats: buyConfig.seats,
      amount: buyConfig.price,
      currency: buyConfig.currency,
      expiresAt: new Date(Date.now() + buyConfig.termDays * 24 * 60 * 60 * 1000).toISOString(),
      notes: 'Public Buy page',
    });
    let checkout;
    try {
      checkout = await createCheckout(order.id, { successUrl });
    } catch (err) {
      // Do not leave a pending order with no payment link behind a failed call.
      try { cancelOrder(order.id); } catch { /* keep the Polar error */ }
      throw err;
    }
    return { checkoutUrl: checkout.checkoutUrl };
  }

  async function createCheckout(id, { successUrl = null } = {}) {
    if (!polarCheckoutOn()) {
      throw new HttpError(400, 'Polar checkout is not set. Set POLAR_ACCESS_TOKEN and POLAR_PRODUCT_ID.');
    }
    const order = getOrder(id);
    if (order.status !== 'pending') throw new HttpError(400, `This order is ${order.status} and cannot take a new payment link`);
    if (!(order.amount_cents > 0)) throw new HttpError(400, 'The order amount must be more than zero to make a payment link');
    const body = {
      products: [polar.productId],
      customer_email: order.customer_email,
      prices: {
        [polar.productId]: [{
          amount_type: 'fixed',
          price_amount: order.amount_cents,
          price_currency: order.currency.toLowerCase(),
        }],
      },
      metadata: {
        order_id: order.id,
        seats: String(order.seats),
        ...(order.expires_at ? { expires_at: order.expires_at } : {}),
      },
    };
    if (order.customer_name) body.customer_name = order.customer_name;
    if (successUrl || polar.successUrl) body.success_url = successUrl || polar.successUrl;
    let response;
    try {
      response = await fetch(`${polar.apiBase}/v1/checkouts/`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${polar.accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      warnAndAlert(`[payments] Polar checkout failed for order ${id}: could not reach Polar (${err.message})`);
      throw new HttpError(502, `Could not reach Polar: ${err.message}`);
    }
    let data = {};
    try { data = await response.json(); } catch { /* not JSON */ }
    if (!response.ok || typeof data?.url !== 'string') {
      const detail = typeof data?.detail === 'string'
        ? data.detail
        : (data?.error_description || data?.error || data?.detail?.[0]?.msg || '');
      warnAndAlert(`[payments] Polar checkout failed for order ${id}: ${response.status}${detail ? ` ${detail}` : ''}`);
      throw new HttpError(502, `Polar did not create the checkout (${response.status})${detail ? `: ${detail}` : ''}`);
    }
    const stamp = now();
    const info = db.prepare("UPDATE admin_orders SET provider = 'polar', checkout_id = ?, checkout_url = ?, checkout_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'")
      .run(String(data.id ?? ''), data.url, stamp, stamp, id);
    if (!info.changes) {
      const latest = getOrder(id);
      throw new HttpError(409, `This order is now ${latest.status}; the new payment link was not saved.`);
    }
    return { checkoutUrl: data.url, checkoutId: String(data.id ?? '') };
  }

  const polarProductOf = (data) => String(data?.product_id ?? data?.product?.id ?? '').trim();
  const orderIsOurProduct = (data) => Boolean(polar?.productId) && polarProductOf(data) === String(polar.productId);

  function findOrderForProvider(data) {
    const meta = data && typeof data.metadata === 'object' && data.metadata ? data.metadata : {};
    if (typeof meta.order_id === 'string' && meta.order_id) {
      const byId = db.prepare('SELECT * FROM admin_orders WHERE id = ?').get(meta.order_id);
      if (byId) return byId;
    }
    if (data?.id) {
      const byProvider = db.prepare('SELECT * FROM admin_orders WHERE provider_order_id = ?').get(String(data.id));
      if (byProvider) return byProvider;
    }
    if (data?.checkout_id) {
      const byCheckout = db.prepare('SELECT * FROM admin_orders WHERE checkout_id = ?').get(String(data.checkout_id));
      if (byCheckout) return byCheckout;
    }
    return null;
  }

  // A payment from a Polar checkout link not made by this portal still gets an order and a key.
  function orderFromProvider(data) {
    const meta = data && typeof data.metadata === 'object' && data.metadata ? data.metadata : {};
    const email = String(data?.customer?.email ?? '').trim().toLowerCase();
    if (!EMAIL.test(email) || email.length > 254) return null;
    let seats = 1;
    try { seats = parseSeats(meta.seats ?? data.seats ?? 1); } catch { seats = 1; }
    let expiresAt = null;
    try { expiresAt = parseExpiry(meta.expires_at ?? ''); } catch { expiresAt = null; }
    const currency = /^[A-Z]{3}$/.test(String(data?.currency ?? '').toUpperCase()) ? String(data.currency).toUpperCase() : 'USD';
    const total = Number(data?.total_amount);
    const amountCents = Number.isFinite(total) && total >= 0 ? Math.round(total) : 0;
    const name = String(data?.customer?.name ?? data?.billing_name ?? '').trim().slice(0, 120) || null;
    const id = `ord-${randomUUID()}`;
    const stamp = now();
    db.prepare(`INSERT INTO admin_orders
      (id, customer_email, customer_name, seats, amount_cents, currency, expires_at, notes, status, provider, provider_order_id, checkout_id, created_at, updated_at, paid_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, email, name, seats, amountCents, currency, expiresAt, null, 'paid',
      'polar', data?.id ? String(data.id) : null, data?.checkout_id ? String(data.checkout_id) : null,
      stamp, stamp, stamp,
    );
    const licence = insertLicence({ customer_email: email, seats, expires_at: expiresAt, order_id: id });
    db.prepare('UPDATE admin_orders SET licence_id = ? WHERE id = ?').run(licence.id, id);
    return id;
  }

  // Returns the order id when this call issued a new licence, so its key is emailed once.
  function applyProviderPaid(data) {
    let order = findOrderForProvider(data);
    if (!order) {
      // A payment for another product in the same Polar organization is not ours.
      if (!orderIsOurProduct(data)) {
        console.warn(`[payments] Polar order ${data?.id ?? '?'} is not for product ${polar?.productId || '(not set)'}; no licence was issued`);
        return null;
      }
      const created = orderFromProvider(data);
      if (!created) {
        warnAndAlert(`[payments] Polar order ${data?.id ?? '?'} has no valid customer email; no licence was issued`);
      }
      return created;
    }
    order = db.prepare('SELECT * FROM admin_orders WHERE id = ?').get(order.id);
    const productId = polarProductOf(data);
    if (productId && !orderIsOurProduct(data)) {
      console.warn(`[payments] Polar order ${data?.id ?? '?'} is for product ${productId}, not ours. Order ${order.id} was not changed.`);
      return null;
    }
    const providerOrderId = data?.id ? String(data.id) : null;
    const checkoutId = data?.checkout_id ? String(data.checkout_id) : null;
    if (order.status === 'paid') {
      db.prepare(`UPDATE admin_orders SET provider = 'polar',
        provider_order_id = COALESCE(?, provider_order_id), checkout_id = COALESCE(?, checkout_id), updated_at = ? WHERE id = ?`)
        .run(providerOrderId, checkoutId, now(), order.id);
      return null;
    }
    if (order.status === 'refunded') return null;
    // A cancelled order paid through an old link is reopened: the customer paid,
    // so the key is issued. Refund it in Polar to undo the payment and the key.
    if (order.status === 'cancelled') {
      console.log(`[payments] Cancelled order ${order.id} was paid in Polar; reopened it and issued a licence. Refund in Polar to undo.`);
    }
    const licence = insertLicence({
      customer_email: order.customer_email,
      seats: order.seats,
      expires_at: order.expires_at,
      order_id: order.id,
    });
    const stamp = now();
    db.prepare(`UPDATE admin_orders SET status = 'paid', licence_id = ?, provider = 'polar',
      provider_order_id = ?, checkout_id = COALESCE(?, checkout_id), paid_at = ?, updated_at = ? WHERE id = ?`)
      .run(licence.id, providerOrderId, checkoutId, stamp, stamp, order.id);
    return order.id;
  }

  // Ask Polar whether a pending order's payment link was paid, in case a webhook was missed.
  async function checkOrderWithPolar(id) {
    if (!polarCheckoutOn()) {
      throw new HttpError(400, 'Polar checkout is not set. Set POLAR_ACCESS_TOKEN and POLAR_PRODUCT_ID.');
    }
    const order = getOrder(id);
    if (order.status !== 'pending') throw new HttpError(400, `This order is ${order.status}; only a pending order can be checked with Polar`);
    if (!order.checkout_id) throw new HttpError(400, 'This order has no payment link to check. Make a payment link first.');
    let response;
    try {
      response = await fetch(`${polar.apiBase}/v1/orders/?checkout_id=${encodeURIComponent(order.checkout_id)}&limit=100`, {
        headers: { authorization: `Bearer ${polar.accessToken}`, accept: 'application/json' },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      throw new HttpError(502, `Could not reach Polar: ${err.message}`);
    }
    let data = {};
    try { data = await response.json(); } catch { /* not JSON */ }
    if (!response.ok) {
      const detail = typeof data?.detail === 'string'
        ? data.detail
        : (data?.error_description || data?.error || data?.detail?.[0]?.msg || '');
      throw new HttpError(502, `Polar did not answer the order check (${response.status})${detail ? `: ${detail}` : ''}`);
    }
    const items = Array.isArray(data?.items) ? data.items : [];
    // A paid order wins over a refunded one. A partial refund still counts as paid.
    const paid = items.find((item) => item?.status === 'paid' || item?.status === 'partially_refunded');
    const refunded = paid ? null : items.find((item) => item?.status === 'refunded');
    const found = paid || refunded;
    if (!found) return { state: 'unpaid', issued: false };
    if (!orderIsOurProduct(found)) {
      console.warn(`[payments] Polar order ${found?.id ?? '?'} is not for product ${polar?.productId || '(not set)'}; no licence was issued`);
      return { state: 'other', issued: false };
    }
    let emailOrderId = null;
    const state = tx(() => {
      const latest = getOrder(id);
      if (!latest || latest.status !== 'pending') {
        // A webhook got there first, or the order was cancelled while we asked.
        if (latest?.status === 'paid') return 'paid';
        if (latest?.status === 'refunded') return 'refunded';
        return 'changed';
      }
      if (refunded) {
        applyProviderPaid(found);
        applyProviderRefunded(found);
        return 'refunded';
      }
      emailOrderId = applyProviderPaid(found);
      return 'paid';
    });
    if (emailOrderId) queueLicenceEmail(emailOrderId);
    return { state, issued: Boolean(emailOrderId) };
  }

  function applyProviderRefunded(data) {
    const order = findOrderForProvider(data);
    if (!order) {
      console.warn(`[payments] Refund for unknown Polar order ${data?.id ?? '?'}`);
      return;
    }
    if (order.status !== 'paid') return;
    const total = Number(data?.total_amount);
    const refunded = Number(data?.refunded_amount);
    const full = data?.status === 'refunded'
      || (Number.isFinite(total) && total > 0 && Number.isFinite(refunded) && refunded >= total);
    if (!full) {
      console.log(`[payments] Partial refund on order ${order.id}; its licence stays active`);
      return;
    }
    const stamp = now();
    db.prepare(`UPDATE admin_orders SET status = 'refunded', provider = 'polar',
      provider_order_id = COALESCE(?, provider_order_id), refunded_at = ?, updated_at = ? WHERE id = ?`)
      .run(data?.id ? String(data.id) : null, stamp, stamp, order.id);
    if (order.licence_id) revokeLicenceRow(order.licence_id, 'refund');
    for (const userId of clearReissueHolds(order.id, 'refund')) enforceSeats(userId);
    logAction('refund', {
      orderId: order.id,
      licenceId: order.licence_id,
      customerEmail: order.customer_email,
      reason: 'Refunded by a Polar webhook; licence key revoked.',
    });
  }

  function webhookKeys(secret) {
    const keys = [];
    if (secret.startsWith('whsec_')) {
      const standard = Buffer.from(secret.slice(6), 'base64');
      if (standard.length) keys.push(standard);
    }
    // Secrets made before Polar moved to Standard Webhooks use the full string as the key.
    keys.push(Buffer.from(secret, 'utf8'));
    return keys;
  }

  function validWebhookSignature(headers, rawBody) {
    const id = headers['webhook-id'];
    const timestamp = headers['webhook-timestamp'];
    const signatureHeader = headers['webhook-signature'];
    if (typeof id !== 'string' || !id || typeof timestamp !== 'string' || !timestamp
      || typeof signatureHeader !== 'string' || !signatureHeader) return false;
    const when = Number(timestamp);
    if (!Number.isFinite(when) || Math.abs(Math.floor(Date.now() / 1000) - when) > WEBHOOK_TOLERANCE_SECONDS) return false;
    const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`, 'utf8'), rawBody]);
    const given = signatureHeader.split(/\s+/).map((part) => {
      const comma = part.indexOf(',');
      return comma > 0 && part.slice(0, comma) === 'v1' ? part.slice(comma + 1) : null;
    }).filter(Boolean);
    if (!given.length) return false;
    for (const key of webhookKeys(polar.webhookSecret)) {
      const expected = createHmac('sha256', key).update(signed).digest('base64');
      for (const sig of given) {
        const a = Buffer.from(sig);
        const b = Buffer.from(expected);
        if (a.length === b.length && timingSafeEqual(a, b)) return true;
      }
    }
    return false;
  }

  async function handleWebhook(req, res, pathname) {
    if (pathname !== WEBHOOK_PATH) return false;
    if (!polarWebhookOn()) return false;
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' }).end('Method not allowed');
      return true;
    }
    try {
      const rawBody = await readRawBody(req);
      if (!validWebhookSignature(req.headers, rawBody)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Invalid signature');
        return true;
      }
      let event;
      try {
        event = JSON.parse(rawBody.toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end('Body must be JSON');
        return true;
      }
      const type = String(event?.type ?? '');
      const eventId = String(req.headers['webhook-id'] || '');
      let emailOrderId = null;
      if (type === 'order.paid' || type === 'order.refunded') {
        emailOrderId = tx(() => {
          if (db.prepare('SELECT 1 AS seen FROM payment_events WHERE id = ?').get(eventId)) return null;
          const data = event.data ?? {};
          let paidOrderId = null;
          if (type === 'order.paid') paidOrderId = applyProviderPaid(data);
          else applyProviderRefunded(data);
          db.prepare('INSERT INTO payment_events (id, provider, type, received_at) VALUES (?,?,?,?)')
            .run(eventId, 'polar', type, now());
          return paidOrderId;
        });
      }
      res.writeHead(202).end();
      // Send the key after the reply so Polar is never kept waiting.
      if (emailOrderId) queueLicenceEmail(emailOrderId);
      return true;
    } catch (err) {
      if (err instanceof HttpError) {
        // For example a body over the size limit. Not a server fault, so do not log it as one.
        if (!res.headersSent) res.writeHead(err.status, { 'content-type': 'text/plain; charset=utf-8' }).end(err.message || 'Bad request');
        else res.end();
        return true;
      }
      console.error('[payments] Polar webhook failed:', err);
      alert(`[payments] Polar webhook failed: ${err.message}`);
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end('Webhook failed');
      else res.end();
      return true;
    }
  }

  /* ---------- licence emails ---------- */

  const emailOn = () => Boolean(email?.apiKey && email?.from);
  // A claim older than this belongs to a send that stopped. Startup clears claims.
  const EMAIL_CLAIM_MS = 2 * 60 * 1000;

  function licenceEmailText(order, licence, key) {
    const hello = order.customer_name ? `Hello ${order.customer_name},` : 'Hello,';
    return [
      hello,
      '',
      'Thank you for your order. Here is your Mr. TaskField licence key:',
      '',
      key,
      '',
      `Seats: ${licence.seats}`,
      `Expires: ${licence.expires_at ? licence.expires_at.slice(0, 10) : 'Never'}`,
      '',
      'Open Mr. TaskField and enter the key under Account to turn on the pro plan.',
      '',
      'If you need help, contact us and keep this key safe.',
      '',
    ].join('\n');
  }

  // The licence if the order is paid and its key can still be used, else null.
  function activeLicenceFor(order) {
    if (order.status !== 'paid' || !order.licence_id) return null;
    const licence = db.prepare('SELECT * FROM admin_licences WHERE id = ?').get(order.licence_id);
    if (!licence || licence.revoked_at) return null;
    if (licence.expires_at && licence.expires_at <= now()) return null;
    return licence;
  }

  // Claim the send in the database before calling Resend. The claim key is also
  // the Resend idempotency key, so a retry of an unfinished attempt cannot email
  // the same order twice. Returns null when another send holds the claim, or
  // when a first send was already made.
  function claimLicenceEmail(order, manual) {
    const stamp = now();
    const cutoff = new Date(Date.now() - EMAIL_CLAIM_MS).toISOString();
    const claimKey = order.email_claim_key || `licence-key/${order.id}/${randomUUID()}`;
    const info = db.prepare(`UPDATE admin_orders
      SET email_claim_at = ?, email_claim_key = ?, email_error = NULL, updated_at = ?
      WHERE id = ? AND status = 'paid'
        AND (email_claim_at IS NULL OR email_claim_at <= ?)${manual ? '' : ' AND email_sent_at IS NULL'}`)
      .run(stamp, claimKey, stamp, order.id, cutoff);
    return info.changes ? claimKey : null;
  }

  // Drop the claim. keepKey stays true when the result is unknown (the request
  // may have reached Resend), so the next try sends the same idempotency key.
  function releaseLicenceEmail(orderId, message, { keepKey = false } = {}) {
    const stamp = now();
    const error = message ? message.slice(0, 300) : null;
    if (keepKey) {
      db.prepare('UPDATE admin_orders SET email_claim_at = NULL, email_error = ?, updated_at = ? WHERE id = ?')
        .run(error, stamp, orderId);
    } else {
      db.prepare('UPDATE admin_orders SET email_claim_at = NULL, email_claim_key = NULL, email_error = ?, updated_at = ? WHERE id = ?')
        .run(error, stamp, orderId);
    }
  }

  async function sendLicenceEmail(orderId, { manual = false } = {}) {
    if (!emailOn()) throw new HttpError(400, 'Licence email is off. Set RESEND_API_KEY and MAIL_FROM.');
    const order = getOrder(orderId);
    if (order.status !== 'paid') throw new HttpError(400, `This order is ${order.status}; only a paid order can have its key emailed`);
    if (!manual && order.email_sent_at) return { sent: false };
    const claimKey = claimLicenceEmail(order, manual);
    if (!claimKey) {
      if (!manual) return { sent: false };
      const latest = getOrder(orderId);
      if (latest.status !== 'paid') throw new HttpError(400, `This order is ${latest.status}; only a paid order can have its key emailed`);
      throw new HttpError(409, 'A licence email for this order is already being sent. Try again in a minute.');
    }
    // Re-check under the claim: the order may have been refunded, the key revoked or expired.
    const claimed = getOrder(orderId);
    const licence = activeLicenceFor(claimed);
    if (!licence) {
      releaseLicenceEmail(orderId, null);
      if (!manual) return { sent: false };
      if (claimed.status !== 'paid') throw new HttpError(400, `This order is ${claimed.status}; only a paid order can have its key emailed`);
      throw new HttpError(400, 'This order has no active licence to email');
    }
    try {
      await sendResendEmail(email, {
        to: claimed.customer_email,
        subject: 'Your Mr. TaskField licence key',
        text: licenceEmailText(claimed, licence, keyForLicence(licence)),
        idempotencyKey: claimKey,
      });
    } catch (err) {
      warnAndAlert(`[email] Licence email failed for order ${orderId}${manual ? ' (manual resend)' : ''}: ${err.message}`);
      // A network error may have reached Resend, so keep the claim key for the retry.
      // Resend answering with an error means no email went out; the next try gets a new key.
      releaseLicenceEmail(orderId, err.message, { keepKey: !err.reached });
      throw new HttpError(502, err.message);
    }
    const stamp = now();
    db.prepare(`UPDATE admin_orders SET email_sent_at = ?, email_claim_at = NULL, email_claim_key = NULL,
      email_error = NULL, updated_at = ? WHERE id = ?`).run(stamp, stamp, orderId);
    return { sent: true, emailSentAt: stamp };
  }

  // Background send after a Polar payment. A failure stays on the order for the portal.
  function queueLicenceEmail(orderId) {
    if (!emailOn()) return;
    sendLicenceEmail(orderId).then(
      (out) => { if (out.sent) console.log(`[email] Licence key emailed for order ${orderId}`); },
      () => { /* sendLicenceEmail already logged the failure */ },
    );
  }

  function issueLicence(body) {
    return tx(() => insertLicence({
      customer_email: parseEmail(body.customerEmail),
      seats: parseSeats(body.seats),
      expires_at: parseExpiry(body.expiresAt),
      order_id: null,
    }));
  }

  function revokeLicence(id) {
    return tx(() => {
      const licence = db.prepare('SELECT * FROM admin_licences WHERE id = ?').get(id);
      if (!licence) throw new HttpError(404, 'No such licence');
      if (licence.revoked_at) throw new HttpError(400, 'This licence is already revoked');
      // Revoking an unactivated replacement key ends the reissue, so the old
      // activation no longer holds the seats or shows the notice.
      const pending = clearReissueHolds(licence.order_id, 'admin');
      revokeLicenceRow(id, 'admin');
      for (const userId of pending) enforceSeats(userId);
      logAction('revoke', {
        orderId: licence.order_id,
        licenceId: licence.id,
        customerEmail: licence.customer_email,
        reason: pending.length
          ? 'Licence key revoked in the admin portal; old key seat hold ended.'
          : 'Licence key revoked in the admin portal.',
      });
    });
  }

  function deactivateActivation(activationId) {
    return tx(() => {
      const row = db.prepare('SELECT * FROM licenses WHERE id = ?').get(activationId);
      if (!row) throw new HttpError(404, 'No such licence activation');
      if (!row.revoked_at) {
        db.prepare('UPDATE licenses SET revoked_at = ? WHERE id = ?').run(now(), activationId);
        enforceSeats(row.user_id);
        const user = db.prepare('SELECT email FROM users WHERE id = ?').get(row.user_id);
        const licence = db.prepare('SELECT * FROM admin_licences').all()
          .find((l) => sha(keyForLicence(l)) === row.key_hash);
        logAction('deactivate', {
          orderId: licence?.order_id ?? null,
          licenceId: licence?.id ?? null,
          customerEmail: licence?.customer_email ?? user?.email ?? null,
          reason: 'Licence deactivated from the Accounts tab; account dropped to Free.',
        });
      }
    });
  }

  /* ---------- reads ---------- */

  // An old key activation still holding seats while its replacement key waits to be
  // activated. The hold counts only while that old row is still the account's newest
  // licence and has not expired, the same rule the customer's account uses.
  function reissueHoldForOrder(orderId) {
    const licences = db.prepare('SELECT * FROM admin_licences WHERE order_id = ?').all(orderId);
    if (!licences.length) return null;
    const hashes = licences.map((l) => sha(keyForLicence(l)));
    const marks = hashes.map(() => '?').join(',');
    const held = db.prepare(`SELECT user_id, key_hash, seats, expires_at FROM licenses
      WHERE key_hash IN (${marks}) AND revoked_reason = 'reissue'`).all(...hashes);
    if (!held.length) return null;
    const stamp = now();
    const users = new Map();
    for (const row of held) {
      if (row.expires_at && row.expires_at <= stamp) continue;
      const latest = db.prepare(`SELECT key_hash FROM licenses WHERE user_id = ?
        ORDER BY activated_at DESC, rowid DESC LIMIT 1`).get(row.user_id);
      if (latest?.key_hash === row.key_hash) users.set(row.user_id, row);
    }
    if (!users.size) return null;
    let seats = 0;
    let devices = 0;
    for (const [userId, row] of users) {
      seats += row.seats;
      devices += db.prepare('SELECT COUNT(*) AS c FROM devices WHERE user_id = ? AND revoked_at IS NULL').get(userId).c;
    }
    return { accounts: users.size, seats, devices };
  }

  function overview() {
    const licences = db.prepare('SELECT * FROM admin_licences ORDER BY created_at DESC').all().map(publicLicence);
    const byId = new Map(licences.map((l) => [l.id, l]));
    const orders = db.prepare('SELECT * FROM admin_orders ORDER BY created_at DESC').all()
      .map((o) => shapeOrder(o, o.licence_id ? (byId.get(o.licence_id) ?? null) : null, reissueHoldForOrder(o.id)));

    const stamp = now();
    const accounts = db.prepare(`SELECT u.id, u.email, u.display_name, u.created_at, u.last_seen_at,
        (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id AND d.revoked_at IS NULL) AS live_devices,
        l.id AS licence_row_id, l.key_hint, l.seats, l.expires_at, l.activated_at
      FROM users u
      LEFT JOIN licenses l ON l.id = (
        SELECT l2.id FROM licenses l2 WHERE l2.user_id = u.id AND l2.revoked_at IS NULL
        ORDER BY l2.activated_at DESC LIMIT 1
      )
      ORDER BY u.created_at DESC`).all().map((u) => {
      const licence = u.licence_row_id ? {
        activationId: u.licence_row_id,
        hint: u.key_hint,
        seats: u.seats,
        expiresAt: u.expires_at,
        activatedAt: u.activated_at,
        expired: !!(u.expires_at && u.expires_at <= stamp),
      } : null;
      const active = !!(licence && !licence.expired);
      return {
        id: u.id,
        email: u.email,
        name: u.display_name ?? null,
        createdAt: u.created_at,
        lastSeenAt: u.last_seen_at ?? null,
        liveDevices: u.live_devices,
        plan: active ? 'pro' : 'free',
        licence,
      };
    });

    // Orders that need a look: unpaid payment links and paid orders whose key email
    // failed. A link made in the last few minutes is left out so new orders do not
    // look like problems. Orders with no recorded link time (made before it was
    // stored) count as old.
    const recentCutoff = new Date(Date.now() - UNPAID_GRACE_MS).toISOString();
    const pendingLinks = orders.filter((o) => o.status === 'pending' && o.checkoutUrl);
    const expiryDays = expiryReminderDays();
    const expiryCutoff = new Date(Date.now() + expiryDays * 24 * 60 * 60 * 1000).toISOString();
    const expiring = licences
      .filter((l) => l.status === 'active' && l.expiresAt && l.expiresAt > stamp && l.expiresAt <= expiryCutoff)
      .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
    const attention = {
      unpaid: pendingLinks.filter((o) => !o.checkoutAt || o.checkoutAt <= recentCutoff).reverse(),
      unpaidRecent: pendingLinks.filter((o) => o.checkoutAt && o.checkoutAt > recentCutoff).length,
      emailFailed: emailOn() ? orders.filter((o) => o.status === 'paid' && o.emailError) : [],
      replacementPending: orders.filter((o) => o.reissueHold),
      expiring,
    };

    const actions = db.prepare('SELECT * FROM admin_actions ORDER BY created_at DESC, rowid DESC LIMIT ?').all(ACTION_LOG_LIMIT).map((a) => ({
      id: a.id,
      createdAt: a.created_at,
      action: a.action,
      orderId: a.order_id ?? null,
      licenceId: a.licence_id ?? null,
      customerEmail: a.customer_email ?? null,
      reason: a.reason,
    }));

    const usage = {
      signups: accounts.length,
      paidOrders: orders.filter((o) => o.status === 'paid').length,
      failedEmails: orders.filter((o) => o.status === 'paid' && o.emailError).length,
    };

    return {
      orders,
      licences,
      accounts,
      actions,
      attention,
      usage,
      payments: {
        polar: {
          checkout: polarCheckoutOn(),
          webhook: polarWebhookOn(),
          sandbox: Boolean(polar?.sandbox),
        },
        email: emailOn(),
      },
    };
  }

  /* ---------- HTTP ---------- */

  async function handleApi(req, res, rest) {
    const method = req.method;

    if (rest === '/api/session' && method === 'GET') {
      return send(res, 200, { signedIn: signedIn(req) });
    }

    if (rest === '/api/login' && method === 'POST') {
      const ip = callerIp(req);
      const blocked = blockedFor(ip);
      if (blocked) {
        res.setHeader('retry-after', String(Math.ceil(blocked / 1000)));
        throw new HttpError(429, 'Too many attempts. Try again later.');
      }
      const body = await readBody(req);
      const given = createHash('sha256').update(String(body?.password ?? '')).digest();
      if (!timingSafeEqual(given, passwordDigest)) {
        recordFailure(ip);
        throw new HttpError(401, 'Wrong password');
      }
      failures.delete(ip);
      setSessionCookie(req, res);
      return send(res, 200, { ok: true });
    }

    if (rest === '/api/logout' && method === 'POST') {
      const raw = readCookie(req, COOKIE);
      if (raw) revokedSessions.add(raw);
      clearSessionCookie(req, res);
      return send(res, 200, { ok: true });
    }

    if (!signedIn(req)) throw new HttpError(401, 'Sign in first');

    if (rest === '/api/overview' && method === 'GET') {
      return send(res, 200, overview());
    }

    let m;
    if (rest === '/api/orders' && method === 'POST') {
      const order = createOrder((await readBody(req)) ?? {});
      return send(res, 201, { ok: true, order });
    }

    if (method === 'POST' && (m = /^\/api\/orders\/([^/]+)\/checkout$/.exec(rest))) {
      const checkout = await createCheckout(decodeURIComponent(m[1]));
      return send(res, 200, { ok: true, ...checkout });
    }

    if (method === 'POST' && (m = /^\/api\/orders\/([^/]+)\/email$/.exec(rest))) {
      const result = await sendLicenceEmail(decodeURIComponent(m[1]), { manual: true });
      return send(res, 200, { ok: true, ...result });
    }

    if (method === 'POST' && (m = /^\/api\/orders\/([^/]+)\/check$/.exec(rest))) {
      const result = await checkOrderWithPolar(decodeURIComponent(m[1]));
      return send(res, 200, { ok: true, ...result });
    }

    if (method === 'PATCH' && (m = /^\/api\/orders\/([^/]+)$/.exec(rest))) {
      const result = updateOrder(decodeURIComponent(m[1]), (await readBody(req)) ?? {});
      return send(res, 200, { ok: true, ...result });
    }

    if (method === 'POST' && (m = /^\/api\/orders\/([^/]+)\/(pay|refund|cancel)$/.exec(rest))) {
      const id = decodeURIComponent(m[1]);
      if (m[2] === 'pay') markOrderPaid(id);
      if (m[2] === 'refund') refundOrder(id);
      if (m[2] === 'cancel') cancelOrder(id);
      return send(res, 200, { ok: true });
    }

    if (method === 'POST' && (m = /^\/api\/orders\/([^/]+)\/end-hold$/.exec(rest))) {
      const result = endReissueHold(decodeURIComponent(m[1]));
      return send(res, 200, { ok: true, ...result });
    }

    if (rest === '/api/licences' && method === 'POST') {
      const licence = issueLicence((await readBody(req)) ?? {});
      return send(res, 201, { ok: true, licence: publicLicence(licence) });
    }

    if (method === 'POST' && (m = /^\/api\/licences\/([^/]+)\/revoke$/.exec(rest))) {
      revokeLicence(decodeURIComponent(m[1]));
      return send(res, 200, { ok: true });
    }

    if (method === 'POST' && (m = /^\/api\/accounts\/([^/]+)\/deactivate$/.exec(rest))) {
      deactivateActivation(decodeURIComponent(m[1]));
      return send(res, 200, { ok: true });
    }

    throw new HttpError(404, 'No such endpoint');
  }

  async function serveStatic(res, req, name) {
    const type = FILES[name];
    if (!type) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    const data = await fs.readFile(path.join(ADMIN_DIR, name));
    const headers = {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
    };
    if (name.endsWith('.html')) headers['content-security-policy'] = CSP;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : data);
  }

  async function handle(req, res, pathname) {
    if (pathname !== base && !pathname.startsWith(`${base}/`)) return false;
    try {
      if (pathname === base) {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return true; }
        res.writeHead(302, { location: `${base}/`, 'cache-control': 'no-store' });
        res.end();
        return true;
      }
      const rest = pathname.slice(base.length);
      if (!rest.startsWith('/api/')) {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return true; }
        await serveStatic(res, req, rest === '/' ? 'index.html' : rest.slice(1));
        return true;
      }
      await handleApi(req, res, rest);
      return true;
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      if (res.headersSent) { res.end(); return true; }
      send(res, status, { error: err.message || 'Something went wrong' });
      return true;
    }
  }

  return { basePath: base, webhookPath: WEBHOOK_PATH, handle, handleWebhook, buyOffer: publicBuyOffer, createPublicCheckout };
}
