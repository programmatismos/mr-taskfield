/*
 * Copies what the desktop shell runs into desktop/app, so the Tauri bundle
 * carries one folder: the server, its modules and the front end.
 *
 * Also puts the Node runtime next to the Rust code as a sidecar. Tauri adds the
 * target triple to the name, which is why the file is called node-<triple>.exe.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DEST = path.join(ROOT, 'desktop', 'app');
const BIN_DIR = path.join(ROOT, 'src-tauri', 'binaries');
const TRIPLE = process.env.TAURI_ENV_TARGET_TRIPLE || 'x86_64-pc-windows-msvc';

const FILES = ['server.js', 'db.js', 'account.js', 'ai.js', 'auth.js', 'backup.js', 'keys.js', 'sync.js'];
const DIRS = ['storage', 'public'];

fs.rmSync(DEST, { recursive: true, force: true });
fs.mkdirSync(DEST, { recursive: true });

for (const file of FILES) fs.copyFileSync(path.join(ROOT, file), path.join(DEST, file));
for (const dir of DIRS) fs.cpSync(path.join(ROOT, dir), path.join(DEST, dir), { recursive: true });

// The server reads its version from package.json and needs the module type.
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
fs.writeFileSync(
  path.join(DEST, 'package.json'),
  `${JSON.stringify({ name: pkg.name, version: pkg.version, type: 'module' }, null, 2)}\n`,
);

// The runtime the shell starts. Sidecars carry the target triple in their name.
fs.mkdirSync(BIN_DIR, { recursive: true });
const nodeExe = path.join(BIN_DIR, `node-${TRIPLE}.exe`);
fs.copyFileSync(process.execPath, nodeExe);

const size = (p) => `${(fs.statSync(p).size / 1024 / 1024).toFixed(1)} MB`;
console.log(`desktop/app  ${FILES.length} files + ${DIRS.join(', ')}`);
console.log(`sidecar      ${path.relative(ROOT, nodeExe)} (${size(nodeExe)})`);
