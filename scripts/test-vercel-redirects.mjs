// Pins vercel.json's redirects and rewrites.
//
// Vercel hosts only api/ (see .vercelignore): a page opened at
// shamrock84-github-io.vercel.app/mytv.html loads, but its icons, images and
// data/ files are not uploaded there, so Safari showed a stand-in tab icon and
// myffl.html couldn't fetch data/. The redirect sends every such path to the
// same path on GitHub Pages. It must never catch /api/* (the pages, cron-job.org
// and the workflows all call it) or /_vercel/* (Vercel's own internals).
// Temporary (307), so browsers don't cache it if it ever has to come out.
//
// The one exception is tv.melbostads.com, a host of its own for the myTV shell
// (shells/tv.html; why, in its header): there / is rewritten to the shell, the
// root icon paths Safari may probe go to myTV's icons, and everything else
// redirects to Pages as on any other host. A real file beats a rewrite, which
// is why .vercelignore drops the root index.html; that is pinned here too.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const root = new URL('../', import.meta.url);
const cfg = JSON.parse(readFileSync(new URL('vercel.json', root), 'utf8'));
assert.ok(cfg.ignoreCommand, 'ignoreCommand kept');
assert.ok(cfg.ignoreCommand.includes(' shells/'), 'ignoreCommand watches shells/, or a shell-only change never deploys');
for (const r of cfg.redirects) assert.equal(r.permanent, false, `temporary redirect: ${r.source}`);

// Vercel matches the source against the whole path, and a host condition's
// value as a regex against the whole host. Sources here use only regex groups
// (no :named params), so a plain anchored RegExp models them.
const hostOk = (cond, host) => cond.every((c) => c.type === 'host' && new RegExp('^' + c.value + '$').test(host));
const applies = (rule, host) => (!rule.has || hostOk(rule.has, host)) && (!rule.missing || !rule.missing.some((c) => hostOk([c], host)));
const match = (rule, path, host) => {
  if (!applies(rule, host)) return null;
  const m = new RegExp('^' + rule.source.replace(/\./g, '\\.').replace(/\\\.\*/g, '.*').replace(/\\\.\+/g, '.+') + '$').exec(path);
  return m ? rule.destination.replace('$1', m[1] ?? '') : null;
};
// Redirects run first; then the filesystem (not modelled: see the index.html
// check below); then rewrites.
const route = (path, host) => {
  for (const r of cfg.redirects) { const t = match(r, path, host); if (t) return ['redirect', t]; }
  for (const r of cfg.rewrites || []) { const t = match(r, path, host); if (t) return ['rewrite', t]; }
  return ['serve', path];
};

const VERCEL = 'shamrock84-github-io.vercel.app';
const TV = 'tv.melbostads.com';

for (const host of [VERCEL, 'melbostads.com']) {
  assert.deepEqual(route('/mytv.html', host), ['redirect', 'https://melbostads.com/mytv.html']);
  assert.deepEqual(route('/', host), ['redirect', 'https://melbostads.com/']);
  assert.deepEqual(route('/tvicons/favicon-32x32.png', host), ['redirect', 'https://melbostads.com/tvicons/favicon-32x32.png']);
  assert.deepEqual(route('/data/rosters.json', host), ['redirect', 'https://melbostads.com/data/rosters.json']);
  assert.deepEqual(route('/apiary.html', host), ['redirect', 'https://melbostads.com/apiary.html'], 'only the api folder is spared');
  assert.deepEqual(route('/shells/tv.html', host), ['redirect', 'https://melbostads.com/shells/tv.html'], 'the shell is the tv host\'s alone');
  assert.deepEqual(route('/favicon.ico', host), ['redirect', 'https://melbostads.com/favicon.ico']);
}
assert.deepEqual(route('/', 'tvXmelbostads.com'), ['redirect', 'https://melbostads.com/'], 'host value is an escaped regex');

assert.deepEqual(route('/', TV), ['rewrite', '/shells/tv.html']);
assert.deepEqual(route('/apple-touch-icon.png', TV), ['redirect', 'https://melbostads.com/tvicons/apple-touch-icon.png?v=1']);
assert.deepEqual(route('/apple-touch-icon-precomposed.png', TV), ['redirect', 'https://melbostads.com/tvicons/apple-touch-icon.png?v=1']);
assert.deepEqual(route('/favicon.ico', TV), ['redirect', 'https://melbostads.com/tvicons/favicon.ico?v=1']);
assert.deepEqual(route('/mytv.html', TV), ['redirect', 'https://melbostads.com/mytv.html']);
assert.deepEqual(route('/images/mytvlogo.svg', TV), ['redirect', 'https://melbostads.com/images/mytvlogo.svg']);

for (const host of [VERCEL, TV]) {
  for (const p of ['/api', '/api/', '/api/fam', '/api/trigger-sync', '/api/live-scoring', '/_vercel/insights/script.js']) {
    assert.equal(route(p, host)[0], 'serve', `${p} must not redirect on ${host}`);
  }
}

// The filesystem check sits between redirects and rewrites, so an uploaded
// root index.html would answer tv.melbostads.com/ before the rewrite. Every
// rewrite destination, though, must be uploaded.
const ignored = new Set(execFileSync('git', ['ls-files', '-i', '-c', '--exclude-from=.vercelignore'], { cwd: root, encoding: 'utf8' }).split('\n'));
assert.ok(ignored.has('index.html'), '.vercelignore must drop the root index.html');
for (const r of cfg.rewrites || []) assert.ok(!ignored.has(r.destination.slice(1)), `${r.destination} must be uploaded to Vercel`);
console.log('test-vercel-redirects: ok');
