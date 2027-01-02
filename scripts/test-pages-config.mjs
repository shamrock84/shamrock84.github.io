// Pins _config.yml's `exclude`, which decides what deploy-pages.yml publishes.
//
// Three silent failures it guards against:
//   - Setting `exclude` replaces Jekyll's default list, so dropping a default
//     (node_modules above all: the deploy npm-installs acorn) would publish it.
//   - An excluded path that is renamed or moved stops matching, and the file
//     is published again (the PSDs made the Pages artifact ~133MB per deploy).
//     So every entry must still name something git tracks.
//   - Excluding something a page loads by URL breaks the live site with no
//     error at build time: config/leagues.json (myffl.html's
//     LEAGUES_CONFIG_URL), data/, images/, the icon folders, the shared scripts.
//
// The file is parsed by hand (only the `exclude:` block of `- item` lines) to
// keep the repository dependency-free; a YAML shape this can't read fails here.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = new URL('../', import.meta.url);
const text = readFileSync(new URL('_config.yml', root), 'utf8');

const exclude = [];
let inExclude = false;
for (const line of text.split('\n')) {
  if (/^\s*(#|$)/.test(line)) continue;
  if (/^exclude:\s*$/.test(line)) { inExclude = true; continue; }
  if (!/^\s/.test(line)) inExclude = false;
  if (!inExclude) continue;
  const m = line.match(/^\s+-\s+(.+?)\s*$/);
  assert.ok(m, `unreadable line in _config.yml exclude: ${JSON.stringify(line)}`);
  exclude.push(m[1].replace(/^"(.*)"$/, '$1'));
}
assert.ok(exclude.length > 0, '_config.yml has no exclude list');

const DEFAULTS = ['Gemfile', 'Gemfile.lock', 'node_modules', 'vendor/bundle/', 'vendor/cache/', 'vendor/gems/', 'vendor/ruby/', 'CNAME'];
for (const d of DEFAULTS) assert.ok(exclude.includes(d), `Jekyll default "${d}" missing from exclude (setting exclude replaces the defaults)`);

for (const p of ['mfl/PSD', 'mfl/MFL Developers Program - General Info.pdf', 'mfl/MFL Developers Program - Request Details.pdf']) {
  assert.ok(exclude.includes(p), `"${p}" must stay excluded from Pages`);
}

const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean);
const covers = (entry, file) => file === entry.replace(/\/$/, '') || file.startsWith(entry.replace(/\/$/, '') + '/');
for (const e of exclude) {
  if (DEFAULTS.includes(e) && e !== 'CNAME') continue; // tool output, not tracked
  assert.ok(tracked.some(f => covers(e, f)), `exclude entry "${e}" matches no tracked file — renamed? It would be published again`);
}

const MUST_PUBLISH = ['myffl.html', 'index.html', 'site-switcher.js', 'analytics.js', 'goatcounter.js', 'config/leagues.json', 'data/rosters.json', 'images', 'fflicons', 'mfl/logos'];
for (const p of MUST_PUBLISH) {
  const hit = exclude.find(e => covers(e, p));
  assert.ok(!hit, `"${p}" is loaded by URL but excluded by "${hit}"`);
}

// The root icons are melbostads.com's default icon (see index.html's head):
// published, and byte-identical to famicons/, so a FAM icon change can't leave
// the domain default behind. Compared by git blob id, which the index holds for
// every tracked file: syntax-check.yml's sparse checkout has no famicons/.
const blob = (f) => execFileSync('git', ['ls-files', '-s', '--', f], { cwd: root, encoding: 'utf8' }).split(/\s+/)[1];
for (const [rootFile, src] of [['apple-touch-icon.png', 'famicons/apple-touch-icon.png'], ['apple-touch-icon-precomposed.png', 'famicons/apple-touch-icon.png'], ['favicon.ico', 'famicons/favicon.ico']]) {
  assert.ok(tracked.includes(rootFile), `${rootFile} must be tracked at the site root`);
  assert.ok(!exclude.find(e => covers(e, rootFile)), `${rootFile} must be published`);
  assert.ok(blob(src), `${src} must be tracked`);
  assert.equal(blob(rootFile), blob(src), `${rootFile} must match ${src}`);
}

console.log(`pages config ok (${exclude.length} excludes)`);
