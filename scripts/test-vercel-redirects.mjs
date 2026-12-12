// Pins vercel.json's redirect of every non-API path to melbostads.com.
//
// Vercel hosts only api/ (see .vercelignore): a page opened at
// shamrock84-github-io.vercel.app/mytv.html loads, but its icons, images and
// data/ files are not uploaded there, so Safari showed a stand-in tab icon and
// myffl.html couldn't fetch data/. The redirect sends every such path to the
// same path on GitHub Pages. It must never catch /api/* (the pages, cron-job.org
// and the workflows all call it) or /_vercel/* (Vercel's own internals).
// Temporary (307), so browsers don't cache it if it ever has to come out.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const cfg = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
assert.ok(cfg.ignoreCommand, 'ignoreCommand kept');
assert.equal(cfg.redirects.length, 1);
const r = cfg.redirects[0];
assert.equal(r.permanent, false, 'temporary redirect');
assert.equal(r.destination, 'https://melbostads.com/$1');

// Vercel matches the source against the whole path, as this anchored regex does.
const re = new RegExp('^' + r.source + '$');
const target = (path) => { const m = re.exec(path); return m ? r.destination.replace('$1', m[1]) : null; };

assert.equal(target('/mytv.html'), 'https://melbostads.com/mytv.html');
assert.equal(target('/'), 'https://melbostads.com/');
assert.equal(target('/tvicons/favicon-32x32.png'), 'https://melbostads.com/tvicons/favicon-32x32.png');
assert.equal(target('/data/rosters.json'), 'https://melbostads.com/data/rosters.json');
assert.equal(target('/apiary.html'), 'https://melbostads.com/apiary.html', 'only the api folder is spared');
for (const p of ['/api', '/api/', '/api/fam', '/api/trigger-sync', '/api/live-scoring', '/_vercel/insights/script.js']) {
  assert.equal(target(p), null, `${p} must not redirect`);
}
console.log('test-vercel-redirects: ok');
