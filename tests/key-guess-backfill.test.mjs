import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('a saved key keeps a safe provider hint, and old rows are filled in', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mtf-key-guess-'));
  process.env.DATA_DIR = dir;
  process.env.KEY_ENCRYPTION_SECRET = 'test-key-secret-for-guess';
  const { db, closeDb } = await import('../db.js');
  const { addKey, listKeys, backfillKeyGuesses } = await import('../keys.js');
  t.after(async () => {
    closeDb();
    await rm(dir, { recursive: true, force: true });
  });

  addKey('usr-guess', { provider: 'openai', label: 'Wrong', key: 'nvapi-test-key-1234567890', model: 'gpt-4o-mini' });
  let keys = listKeys('usr-guess');
  assert.equal(keys[0].providerGuess, 'nvidia');
  assert.equal(keys[0].hint, '7890');
  assert.equal(JSON.stringify(keys).includes('nvapi-test-key'), false, 'the key itself is never returned');

  // A row saved before the hint column existed has null until the backfill runs.
  db.prepare('UPDATE provider_keys SET key_guess = NULL').run();
  assert.equal(listKeys('usr-guess')[0].providerGuess, null);
  backfillKeyGuesses();
  keys = listKeys('usr-guess');
  assert.equal(keys[0].providerGuess, 'nvidia');
});
