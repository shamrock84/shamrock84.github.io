// Pins mygames.html (myGames), a skeleton so far: a static Games tab and the
// Admin tab copied from mytv.html's skeleton (itself from mybooks.html). What
// can drift silently:
//  - the games keys on api/fam.js colliding with another page's (each page
//    would then show the other's tasks and toolbar);
//  - who may do what (quick-links GET public, the tasks GET and every POST
//    login-gated), the same gating as myTV, myBooks and myFish;
//  - the page reaching another site's resources (a copy-paste from mytv.html
//    that kept a tv resource name or storage key);
//  - GAMES_TASKS=1 not reaching the task scripts and their workflows.
// The header switcher entry is pinned by test-site-switcher.mjs and the Dev
// quick-links entry by test-sync-dev-quicklinks.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import handler, { TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY, TV_TASKS_KEY, TV_QUICKLINKS_KEY, GAMES_TASKS_KEY, GAMES_QUICKLINKS_KEY } from '../api/fam.js';
import { TASKS_KEY as VIKINGS_TASKS_KEY, QUICKLINKS_KEY as VIKINGS_QUICKLINKS_KEY } from '../api/vikings.js';
import { TASKS_KEY as BANGERS_TASKS_KEY, QUICKLINKS_KEY as BANGERS_QUICKLINKS_KEY } from '../api/bangers.js';
import { createToken } from '../api/_lib/auth.mjs';

const html = readFileSync(new URL('../mygames.html', import.meta.url), 'utf8');

// ---- Admin: the games keys are their own -------------------------------------
{
  const games = [GAMES_TASKS_KEY, GAMES_QUICKLINKS_KEY];
  const others = [TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY, TV_TASKS_KEY, TV_QUICKLINKS_KEY, VIKINGS_TASKS_KEY, VIKINGS_QUICKLINKS_KEY, BANGERS_TASKS_KEY, BANGERS_QUICKLINKS_KEY];
  for (const k of games) assert.ok(!others.includes(k), `${k} is shared with another page`);
  assert.notEqual(GAMES_TASKS_KEY, GAMES_QUICKLINKS_KEY);
  for (const k of games) assert.ok(k.startsWith('games:'), `${k} lives under games:*`);
}

// ---- Admin: who may do what ---------------------------------------------------
// No store credentials are set, so a request past the auth checks stops at "No
// store is configured" (500): 401 vs 500 tells the outcomes apart offline.
{
  async function call(method, { query, body, token } = {}) {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method, query: query || {}, body: body || {}, headers: token ? { authorization: `Bearer ${token}` } : {} }, res);
    return res.code;
  }
  const savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  const good = createToken('test-secret');
  try {
    assert.equal(await call('GET', { query: { resource: 'gamesquicklinks' } }), 500, 'quick-links GET is public');
    assert.equal(await call('GET', { query: { resource: 'gamestasks' } }), 401, 'tasks GET needs a login');
    assert.equal(await call('GET', { query: { resource: 'gamestasks' }, token: 'bogus' }), 401);
    assert.equal(await call('GET', { query: { resource: 'gamestasks' }, token: good }), 500);
    assert.equal(await call('POST', { body: { resource: 'gamesquicklinks', links: [] } }), 401, 'every POST needs a login');
    assert.equal(await call('POST', { body: { resource: 'gamestasks', tasks: {} } }), 401);
    assert.equal(await call('POST', { body: { resource: 'gamestasks', tasks: {} }, token: good }), 500);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- The page: its own resources, tabs and storage keys --------------------------
{
  for (const r of ['gamestasks', 'gamesquicklinks']) assert.ok(html.includes(`resource=${r}`) || html.includes(`resource: '${r}'`), `mygames.html uses ${r}`);
  assert.ok(!/resource(=|: ')(tasks|quicklinks|fishtasks|fishquicklinks|bookstasks|booksquicklinks|tvtasks|tvquicklinks|tvtrakt)\b/.test(html), "mygames.html must not touch another site's resources");
  assert.ok(!/'(tv|books)(Tab|View)'|(tv|books)CardCollapsed|trigger-sync|my(TV|Books)(Auth|Rerender|Render)|mytvlogo/.test(html), 'no myTV or myBooks storage key or hook survived the copy');
  assert.ok(html.includes("const TABS = [['games', 'Games', false], ['admin', 'Admin', true]];"), 'Games for everyone, Admin when logged in');
  assert.ok(html.includes("syncHash('games');") && html.includes("document.getElementById('games-view')") && html.includes('<div id="games-view"'), 'the default tab is Games');
  assert.ok(html.includes('<script src="/analytics.js" async></script>'), 'pages with a login load analytics.js');
}

// ---- Home-screen and tab icons -----------------------------------------------------
// Every linked file is in the repo, and the touch icon is 180×180 and opaque
// (iOS fills transparency with black, hiding the logo). Read through git: CI's
// sparse checkout leaves gamesicons/ out of the working tree, but git still
// lists and serves it (blobless, fetched on demand). Same check as myTV's.
{
  const { execFileSync } = await import('node:child_process');
  const git = (...args) => execFileSync('git', args, { cwd: new URL('..', import.meta.url), maxBuffer: 1 << 20 });
  const links = [...html.matchAll(/href="\/(gamesicons\/[^"?]+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(links, ['gamesicons/apple-touch-icon.png', 'gamesicons/favicon-16x16.png', 'gamesicons/favicon-32x32.png', 'gamesicons/favicon.ico']);
  const tracked = git('ls-files', 'gamesicons').toString().trim().split('\n');
  for (const f of links) assert.ok(tracked.includes(f), `${f} is committed`);
  const png = git('cat-file', 'blob', 'HEAD:gamesicons/apple-touch-icon.png');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [180, 180]);
  assert.equal(png[25], 2, 'colour type 2: RGB, no alpha');
  assert.ok(html.includes('<meta name="apple-mobile-web-app-title" content="myGames">'));
  assert.ok(!/rel="manifest"/.test(html), 'no manifest: a standalone home-screen app would need its own login');
}

// ---- The task scripts and workflows know GAMES_TASKS ------------------------------
{
  for (const f of ['fetch-tasks', 'mark-tasks-done', 'rename-task-category']) {
    const src = readFileSync(new URL(`./${f}.mjs`, import.meta.url), 'utf8');
    assert.ok(src.includes("process.env.GAMES_TASKS === '1'") && src.includes('gamestasks'), `${f}.mjs handles GAMES_TASKS`);
    const wf = readFileSync(new URL(`../.github/workflows/${f}.yml`, import.meta.url), 'utf8');
    assert.ok(/GAMES_TASKS: \$\{\{ github\.event\.inputs\.games == 'true'/.test(wf), `${f}.yml passes GAMES_TASKS`);
  }
}

console.log('test-mygames: ok');
