import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const freePort = () => new Promise((resolve, reject) => {
  const probe = net.createServer();
  probe.on('error', reject);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

async function startServer(t, hostEnv) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'mtf-host-'));
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    LICENSE_SECRET: 'test-license-secret-xyz',
    AUTH_DEV: '1',
    ADMIN_PATH: '',
    ADMIN_PASSWORD: '',
    POLAR_ACCESS_TOKEN: '',
    POLAR_PRODUCT_ID: '',
    POLAR_WEBHOOK_SECRET: '',
    RESEND_API_KEY: '',
    MAIL_FROM: '',
  };
  if (hostEnv === undefined) delete env.HOST;
  else env.HOST = hostEnv;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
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
      if (output.includes(`:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  t.after(async () => {
    await new Promise((resolve) => {
      const force = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 1500);
      force.unref();
      child.once('exit', () => { clearTimeout(force); resolve(); });
      child.kill('SIGTERM');
    });
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { port, output: () => output };
}

test('server binds 127.0.0.1 when HOST is not set', async (t) => {
  const server = await startServer(t, undefined);
  assert.match(server.output(), new RegExp(`on http://127\\.0\\.0\\.1:${server.port}`));
  const res = await fetch(`http://127.0.0.1:${server.port}/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'up');
});

test('server binds HOST from the environment, such as 0.0.0.0', async (t) => {
  const server = await startServer(t, '0.0.0.0');
  assert.match(server.output(), new RegExp(`on http://0\\.0\\.0\\.0:${server.port}`));
  const res = await fetch(`http://127.0.0.1:${server.port}/health`);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, 'up');
});
