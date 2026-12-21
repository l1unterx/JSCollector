// Build the installable packages for Chrome and Firefox into dist/.
//
//   node scripts/build.mjs
//
//   dist/chrome/                  unpacked Chrome extension ("Load unpacked")
//   dist/firefox/                 unpacked Firefox add-on (about:debugging)
//   dist/JSCollector-chrome.zip   dist/chrome zipped, for the release page and the Chrome Web Store
//   dist/JSCollector-firefox.xpi  dist/firefox zipped, unsigned (see README: Firefox)
//
// manifest.json in the repo is the Chrome manifest, so the repo folder itself
// still loads unpacked in Chrome. The Firefox manifest is derived from it here.
// No dependencies: Node 18+ and the `zip` command.

import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'dist');

// Firefox add-on ID. Keep it once published: Firefox matches updates by it.
const GECKO_ID = 'jscollector@l1unterx';

const SHARED = ['background.js', 'content.js', 'popup.html', 'popup.js', 'dashboard.html', 'dashboard.js', 'ui.css', 'lib', 'icons'];
const CHROME_ONLY = ['offscreen.html', 'offscreen.js'];

/** Firefox: background page instead of a service worker; StreamFilter instead of the debugger. */
function firefoxManifest(chrome) {
  const m = structuredClone(chrome);
  delete m.minimum_chrome_version;
  m.background = { scripts: [chrome.background.service_worker], type: 'module' };
  const chromeOnly = new Set(['debugger', 'offscreen', 'declarativeNetRequestWithHostAccess']);
  m.permissions = [...chrome.permissions.filter((p) => !chromeOnly.has(p)), 'webRequestBlocking', 'webRequestFilterResponse'];
  m.browser_specific_settings = {
    gecko: { id: GECKO_ID, strict_min_version: '128.0', data_collection_permissions: { required: ['none'] } },
  };
  return m;
}

function pack(name, files, manifest) {
  const dir = join(dist, name);
  mkdirSync(dir, { recursive: true });
  for (const f of files) cpSync(join(root, f), join(dir, f), { recursive: true });
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

function zipDir(dir, out) {
  // Files at the archive root: what Firefox and the Chrome Web Store expect.
  execFileSync('zip', ['-q', '-r', '-X', out, '.', '-x', '*.DS_Store'], { cwd: dir, stdio: 'inherit' });
}

const chrome = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
rmSync(dist, { recursive: true, force: true });

const chromeDir = pack('chrome', [...SHARED, ...CHROME_ONLY], chrome);
const firefoxDir = pack('firefox', SHARED, firefoxManifest(chrome));
zipDir(chromeDir, join(dist, 'JSCollector-chrome.zip'));
zipDir(firefoxDir, join(dist, 'JSCollector-firefox.xpi'));

console.log(`JSCollector ${chrome.version}`);
for (const f of ['chrome/', 'firefox/', 'JSCollector-chrome.zip', 'JSCollector-firefox.xpi']) console.log(`  dist/${f}`);
