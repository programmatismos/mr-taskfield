/*
 * Bring-your-own-key storage.
 *
 * A provider key is a secret: the browser hands it over once, the server keeps it
 * encrypted at rest and never sends it back. Every read names the provider, the
 * label, the model and the last four characters, so an account can keep several
 * keys — one per provider, or one per project — and the primary flag says which
 * one the app should use. Making another key primary is the whole switch.
 *
 * The model is stored with the key because access differs per account: a saved
 * default can go stale, and an account may not be allowed to use it at all. The
 * provider list below is the one place that says which model fills the field.
 *
 * Keys are owned by a user id like every other row, which also gives local mode
 * (no account) its own set. Nothing here reads or writes the task rules.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { db, HttpError, tx } from './db.js';

/*
 * The encryption secret follows the licence secret's pattern: an environment
 * value in a real deployment, a development value otherwise, with a warning at
 * boot so a build never looks protected when it is not.
 */
const SECRET = process.env.KEY_ENCRYPTION_SECRET || 'dev-key-encryption-secret';
if (!process.env.KEY_ENCRYPTION_SECRET) {
  console.warn('[keys] KEY_ENCRYPTION_SECRET is not set; saved keys use the development secret');
}

const MAX_KEYS = 20;
const MAX_LABEL = 60;
const MAX_MODEL = 80;
const MIN_SECRET = 8;
const MAX_SECRET = 512;
const NOW = () => new Date().toISOString();

const PROVIDERS = [
  { id: 'openai', name: 'OpenAI', defaultModel: 'gpt-4o-mini' },
  { id: 'anthropic', name: 'Anthropic', defaultModel: 'claude-3-5-haiku-latest' },
  { id: 'google', name: 'Google Gemini', defaultModel: 'gemini-2.0-flash' },
  { id: 'openrouter', name: 'OpenRouter', defaultModel: 'openai/gpt-4o-mini' },
  { id: 'nvidia', name: 'NVIDIA NIM', defaultModel: 'nvidia/nemotron-3.5-bolt-e4b' },
  { id: 'custom', name: 'Custom (OpenAI-compatible)', defaultModel: null },
];

db.exec(`
CREATE TABLE IF NOT EXISTS provider_keys (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  label TEXT,
  key_enc TEXT NOT NULL,
  key_hint TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  model TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  checked_at TEXT,
  check_status TEXT,
  check_detail TEXT,
  key_guess TEXT
);

CREATE INDEX IF NOT EXISTS idx_provider_keys_user ON provider_keys(user_id);
-- The same key saved twice on one account is a mistake, not a second slot.
CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_keys_hash ON provider_keys(user_id, key_hash);
-- One primary per account; an account with keys always has exactly one.
CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_keys_primary ON provider_keys(user_id) WHERE is_primary = 1;
`);

// A table made before the check columns existed is widened in place, so an
// existing data/app.db keeps its rows.
for (const [column, type] of [['model', 'TEXT'], ['checked_at', 'TEXT'], ['check_status', 'TEXT'], ['check_detail', 'TEXT'], ['key_guess', 'TEXT']]) {
  if (!db.prepare('PRAGMA table_info(provider_keys)').all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE provider_keys ADD COLUMN ${column} ${type}`);
  }
}

/* ---------- encryption ---------- */

const cipherKey = createHash('sha256').update(SECRET).digest();
const ENC_VERSION = 'v1';

/** AES-256-GCM, with the owner as associated data so a row cannot be re-pointed. */
function encrypt(userId, plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', cipherKey, iv);
  cipher.setAAD(Buffer.from(userId));
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [ENC_VERSION, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
}

function decrypt(userId, payload) {
  const [version, iv, tag, body] = String(payload).split('.');
  if (version !== ENC_VERSION) throw new HttpError(500, 'That saved key cannot be read');
  const decipher = createDecipheriv('aes-256-gcm', cipherKey, Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(userId));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
}

/* ---------- provider hint ---------- */

const KEY_PREFIXES = [
  ['nvapi-', 'nvidia'], ['sk-ant-', 'anthropic'], ['sk-or-', 'openrouter'],
  ['sk-proj-', 'openai'], ['sk-', 'openai'], ['AIza', 'google'],
];

/** The provider a key looks like it belongs to, or '' when the shape is unknown. */
function guessProvider(secret) {
  const text = String(secret ?? '').trim();
  for (const [prefix, provider] of KEY_PREFIXES) if (text.startsWith(prefix)) return provider;
  return '';
}

/** Fills the safe provider hint for rows saved before the column existed. */
export function backfillKeyGuesses() {
  const rows = db.prepare('SELECT id, user_id, key_enc FROM provider_keys WHERE key_guess IS NULL').all();
  for (const row of rows) {
    try {
      const guess = guessProvider(decrypt(row.user_id, row.key_enc));
      db.prepare('UPDATE provider_keys SET key_guess = ? WHERE id = ?').run(guess, row.id);
    } catch { /* leave null when this secret cannot read the saved key */ }
  }
}

backfillKeyGuesses();

/* ---------- input ---------- */

function readProvider(value) {
  const id = String(value ?? '').trim().toLowerCase();
  if (!PROVIDERS.some((p) => p.id === id)) throw new HttpError(400, 'Choose a provider from the list');
  return id;
}

function readLabel(value) {
  const label = String(value ?? '').trim().replace(/\s+/g, ' ');
  if (label.length > MAX_LABEL) throw new HttpError(400, `A label is at most ${MAX_LABEL} characters`);
  return label || null;
}

const defaultModelOf = (providerId) => PROVIDERS.find((p) => p.id === providerId)?.defaultModel ?? null;

// An empty value means the provider's default, which is also what an older row
// without a model falls back to.
function readModel(value, providerId) {
  const model = String(value ?? '').trim();
  if (!model) return defaultModelOf(providerId);
  if (/\s/.test(model)) throw new HttpError(400, 'A model name cannot contain spaces');
  if (model.length > MAX_MODEL) throw new HttpError(400, `A model name is at most ${MAX_MODEL} characters`);
  return model;
}

function readSecret(value) {
  const key = String(value ?? '').trim();
  if (key.length < MIN_SECRET) throw new HttpError(400, 'That key is too short');
  if (key.length > MAX_SECRET) throw new HttpError(400, `A key is at most ${MAX_SECRET} characters`);
  if (/\s/.test(key)) throw new HttpError(400, 'A key cannot contain spaces');
  return key;
}

/* ---------- reads ---------- */

const nameOf = (providerId) => PROVIDERS.find((p) => p.id === providerId)?.name ?? providerId;

function publicKey(row) {
  return {
    id: row.id,
    provider: row.provider,
    providerName: nameOf(row.provider),
    label: row.label ?? null,
    model: row.model ?? defaultModelOf(row.provider),
    hint: row.key_hint,
    primary: !!row.is_primary,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at ?? null,
    checkStatus: row.check_status ?? null,
    checkDetail: row.check_detail ?? null,
    checkedAt: row.checked_at ?? null,
    providerGuess: row.key_guess || null,
  };
}

export function listKeys(userId) {
  return db.prepare(`SELECT * FROM provider_keys WHERE user_id = ?
    ORDER BY is_primary DESC, created_at, rowid`).all(userId).map(publicKey);
}

/** Everything the Settings panel renders, in one read. */
export function keysSnapshot(userId) {
  return { keys: listKeys(userId), providers: PROVIDERS };
}

/* ---------- writes ---------- */

/**
 * Saves a key. The first key on an account becomes the primary one, so there is
 * never a set of keys with none of them selected.
 */
export function addKey(userId, { provider, label, key, model }) {
  const providerId = readProvider(provider);
  const cleanLabel = readLabel(label);
  const cleanModel = readModel(model, providerId);
  const secret = readSecret(key);
  const hash = createHash('sha256').update(secret).digest('hex');

  const count = db.prepare('SELECT COUNT(*) AS c FROM provider_keys WHERE user_id = ?').get(userId).c;
  if (count >= MAX_KEYS) throw new HttpError(400, `Keep at most ${MAX_KEYS} keys`);
  if (db.prepare('SELECT id FROM provider_keys WHERE user_id = ? AND key_hash = ?').get(userId, hash)) {
    throw new HttpError(409, 'That key is already saved');
  }

  db.prepare(`INSERT INTO provider_keys (id, user_id, provider, label, key_enc, key_hint, key_hash, model, is_primary, created_at, key_guess)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
    `key-${randomUUID()}`, userId, providerId, cleanLabel, encrypt(userId, secret),
    secret.slice(-4), hash, cleanModel, count === 0 ? 1 : 0, NOW(), guessProvider(secret),
  );
}

/**
 * Removes a key. If it was the primary one, the oldest remaining key is promoted,
 * so the app still has a primary to use whenever the account has any key at all.
 */
export function removeKey(userId, id) {
  const row = db.prepare('SELECT * FROM provider_keys WHERE id = ? AND user_id = ?').get(String(id ?? ''), userId);
  if (!row) throw new HttpError(404, 'No such key');

  tx(() => {
    db.prepare('DELETE FROM provider_keys WHERE id = ? AND user_id = ?').run(row.id, userId);
    if (row.is_primary) {
      const next = db.prepare('SELECT id FROM provider_keys WHERE user_id = ? ORDER BY created_at, rowid LIMIT 1').get(userId);
      if (next) db.prepare('UPDATE provider_keys SET is_primary = 1 WHERE id = ? AND user_id = ?').run(next.id, userId);
    }
  });
}

/** Changes the model a saved key drafts with; an empty value restores the default. */
export function setKeyModel(userId, id, model) {
  const row = db.prepare('SELECT * FROM provider_keys WHERE id = ? AND user_id = ?').get(String(id ?? ''), userId);
  if (!row) throw new HttpError(404, 'No such key');
  db.prepare('UPDATE provider_keys SET model = ? WHERE id = ?').run(readModel(model, row.provider), row.id);
}

/** Moves the primary flag: clear it everywhere, set it once, in one commit. */
export function setPrimaryKey(userId, id) {
  const row = db.prepare('SELECT * FROM provider_keys WHERE id = ? AND user_id = ?').get(String(id ?? ''), userId);
  if (!row) throw new HttpError(404, 'No such key');
  if (row.is_primary) return;

  tx(() => {
    db.prepare('UPDATE provider_keys SET is_primary = 0 WHERE user_id = ? AND is_primary = 1').run(userId);
    db.prepare('UPDATE provider_keys SET is_primary = 1 WHERE id = ? AND user_id = ?').run(row.id, userId);
  });
}

/* ---------- checks ---------- */

/*
 * Each provider has a cheap authenticated read — the model list, or the key's own
 * record — so a check costs no tokens and still proves the key is accepted. A custom
 * key has no endpoint saved, so it cannot be checked yet.
 */
const CHECK_TIMEOUT_MS = 8000;
const CHECKS = {
  openai: {
    url: () => 'https://api.openai.com/v1/models',
    headers: (key) => ({ authorization: `Bearer ${key}` }),
  },
  anthropic: {
    url: () => 'https://api.anthropic.com/v1/models',
    headers: (key) => ({ 'x-api-key': key, 'anthropic-version': '2023-06-01' }),
  },
  google: {
    url: (key) => `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`,
    headers: () => ({}),
  },
  openrouter: {
    url: () => 'https://openrouter.ai/api/v1/key',
    headers: (key) => ({ authorization: `Bearer ${key}` }),
  },
  nvidia: {
    url: () => 'https://integrate.api.nvidia.com/v1/models',
    headers: (key) => ({ authorization: `Bearer ${key}` }),
  },
};

function refusal(status) {
  if (status === 401 || status === 403) return `The provider refused this key (${status})`;
  if (status === 429) return 'The provider is rate limiting right now (429); try again later';
  return `The provider answered ${status}`;
}

const saveCheck = (id, status, detail) => db.prepare(
  'UPDATE provider_keys SET check_status = ?, check_detail = ?, checked_at = ? WHERE id = ?',
).run(status, detail, NOW(), id);

/**
 * Calls the provider with the saved key and keeps the answer in the row, so the
 * list can show it after a reload.
 */
export async function checkKey(userId, id) {
  const row = db.prepare('SELECT * FROM provider_keys WHERE id = ? AND user_id = ?').get(String(id ?? ''), userId);
  if (!row) throw new HttpError(404, 'No such key');

  const check = CHECKS[row.provider];
  if (!check) {
    saveCheck(row.id, 'unsupported', 'A custom key has no endpoint saved to check');
    return;
  }

  const key = decrypt(userId, row.key_enc);
  let status;
  let detail;
  try {
    const res = await fetch(check.url(key), {
      headers: check.headers(key),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
    if (res.ok) {
      status = 'ok';
      detail = `${nameOf(row.provider)} accepted the key`;
    } else {
      status = 'failed';
      detail = refusal(res.status);
    }
  } catch (err) {
    status = 'failed';
    detail = err?.name === 'TimeoutError'
      ? 'The provider did not answer in time'
      : 'Could not reach the provider';
  }
  saveCheck(row.id, status, detail);
}

/*
 * The primary key, decrypted, for the code that will call a provider. This is the
 * only way out of the table, and it is server-only: no route returns it.
 */
export function primaryKeyFor(userId) {
  const row = db.prepare('SELECT * FROM provider_keys WHERE user_id = ? AND is_primary = 1').get(userId);
  if (!row) return null;
  // Handing the key out is the moment it is used, so Settings can name that moment.
  db.prepare('UPDATE provider_keys SET last_used_at = ? WHERE id = ?').run(NOW(), row.id);
  return {
    id: row.id,
    provider: row.provider,
    model: row.model ?? defaultModelOf(row.provider),
    key: decrypt(userId, row.key_enc),
  };
}
