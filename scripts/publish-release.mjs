/*
 * Builds the update feed file (`latest.json`) from the signed installer that
 * `npm run desktop:release` made, and prints the command that publishes it.
 *
 * The app checks that file. A wrong file means no update reaches anyone, so this
 * script refuses to write one that is missing its signature.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
const version = conf.version;
const endpoint = conf.plugins?.updater?.endpoints?.[0] || '';
const repo = endpoint.match(/github\.com\/([^/]+\/[^/]+)\//)?.[1] || '';
const notes = process.argv.slice(2).join(' ') || `Mr. TaskField ${version}`;

const bundleDir = path.join(ROOT, 'src-tauri', 'target', 'release', 'bundle', 'nsis');
const files = fs.existsSync(bundleDir) ? fs.readdirSync(bundleDir) : [];
const setup = files.find((f) => f.includes(`_${version}_`) && f.endsWith('-setup.exe'));
const sigFile = setup && files.find((f) => f === `${setup}.sig`);

if (!setup || !sigFile) {
  console.error(`No signed installer for ${version} in ${path.relative(ROOT, bundleDir)}.`);
  console.error('Run `npm run desktop:release` first, with TAURI_SIGNING_PRIVATE_KEY set.');
  process.exit(1);
}
if (!repo || repo.includes('OWNER')) {
  console.error('Set the real GitHub repo in src-tauri/tauri.conf.json → plugins.updater.endpoints first.');
  process.exit(1);
}

const outDir = path.join(ROOT, 'release');
fs.mkdirSync(outDir, { recursive: true });

// GitHub turns spaces in uploaded asset names into dots, so upload copies
// without spaces and point the feed at those exact names.
const assetName = setup.replace(/\s+/g, '');
const assetPath = path.join(outDir, assetName);
const assetSigPath = path.join(outDir, `${assetName}.sig`);
fs.copyFileSync(path.join(bundleDir, setup), assetPath);
fs.copyFileSync(path.join(bundleDir, sigFile), assetSigPath);
const latest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': {
      signature: fs.readFileSync(path.join(bundleDir, sigFile), 'utf8').trim(),
      url: `https://github.com/${repo}/releases/download/v${version}/${encodeURIComponent(assetName)}`,
    },
  },
};
fs.writeFileSync(path.join(outDir, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`);

console.log(`release/latest.json  version ${version}  (${assetName})`);
console.log('\nPublish it as a GitHub release tagged v' + version + ':');
console.log(`  gh release create v${version} "${assetPath}" "${assetSigPath}" release/latest.json \\`);
console.log(`    --title "v${version}" --notes "${notes.replace(/"/g, '\\"')}"`);
