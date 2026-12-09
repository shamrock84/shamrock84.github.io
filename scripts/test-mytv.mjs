// Pins mytv.html (myTV), a skeleton so far: a static Shows tab and the Admin
// tab copied from mybooks.html. What can drift silently:
//  - the tv keys on api/fam.js colliding with another page's (each page would
//    then show the other's tasks and toolbar);
//  - who may do what (quick-links GET public, the tasks GET and every POST
//    login-gated), the same gating as myBooks and myFish;
//  - the page reaching another site's resources (a copy-paste from
//    mybooks.html that kept a books resource name);
//  - TV_TASKS=1 not reaching the task scripts and their workflows.
// The header switcher entry is pinned by test-site-switcher.mjs and the Dev
// quick-links entry by test-sync-dev-quicklinks.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import handler, { TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY, TV_TASKS_KEY, TV_QUICKLINKS_KEY } from '../api/fam.js';
import { TASKS_KEY as VIKINGS_TASKS_KEY, QUICKLINKS_KEY as VIKINGS_QUICKLINKS_KEY } from '../api/vikings.js';
import { TASKS_KEY as BANGERS_TASKS_KEY, QUICKLINKS_KEY as BANGERS_QUICKLINKS_KEY } from '../api/bangers.js';
import { createToken } from '../api/_lib/auth.mjs';

const html = readFileSync(new URL('../mytv.html', import.meta.url), 'utf8');

// ---- Admin: the tv keys are their own --------------------------------------
{
  const tv = [TV_TASKS_KEY, TV_QUICKLINKS_KEY];
  const others = [TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY, VIKINGS_TASKS_KEY, VIKINGS_QUICKLINKS_KEY, BANGERS_TASKS_KEY, BANGERS_QUICKLINKS_KEY];
  for (const k of tv) assert.ok(!others.includes(k), `${k} is shared with another page`);
  assert.notEqual(TV_TASKS_KEY, TV_QUICKLINKS_KEY);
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
    assert.equal(await call('GET', { query: { resource: 'tvquicklinks' } }), 500, 'quick-links GET is public');
    assert.equal(await call('GET', { query: { resource: 'tvtasks' } }), 401, 'tasks GET needs a login');
    assert.equal(await call('GET', { query: { resource: 'tvtasks' }, token: 'bogus' }), 401);
    assert.equal(await call('GET', { query: { resource: 'tvtasks' }, token: good }), 500);
    assert.equal(await call('POST', { body: { resource: 'tvquicklinks', links: [] } }), 401, 'every POST needs a login');
    assert.equal(await call('POST', { body: { resource: 'tvtasks', tasks: {} } }), 401);
    assert.equal(await call('POST', { body: { resource: 'tvtasks', tasks: {} }, token: good }), 500);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- The page: its own resources, tabs and storage keys --------------------------
{
  for (const r of ['tvtasks', 'tvquicklinks']) assert.ok(html.includes(`resource=${r}`) || html.includes(`resource: '${r}'`), `mytv.html uses ${r}`);
  assert.ok(!/resource(=|: ')(tasks|quicklinks|fishtasks|fishquicklinks|bookstasks|booksquicklinks)\b/.test(html), "mytv.html must not touch another site's resources");
  assert.ok(!/'books(Tab|View)'|booksCardCollapsed|trigger-sync|myBooks(Auth|Rerender|Render)/.test(html), "no myBooks storage key or hook survived the copy");
  assert.ok(html.includes("const TABS = [['shows', 'Shows', false], ['admin', 'Admin', true]];"), 'Shows for everyone, Admin when logged in');
  assert.ok(html.includes("syncHash('shows');") && html.includes("document.getElementById('shows-view')"), 'the default tab is Shows');
  assert.ok(html.includes('<script src="/analytics.js" async></script>'), 'pages with a login load analytics.js');
}

// ---- The task scripts and workflows know TV_TASKS ---------------------------------
{
  for (const f of ['fetch-tasks', 'mark-tasks-done', 'rename-task-category']) {
    const src = readFileSync(new URL(`./${f}.mjs`, import.meta.url), 'utf8');
    assert.ok(src.includes("process.env.TV_TASKS === '1'") && src.includes('tvtasks'), `${f}.mjs handles TV_TASKS`);
    const wf = readFileSync(new URL(`../.github/workflows/${f}.yml`, import.meta.url), 'utf8');
    assert.ok(/TV_TASKS: \$\{\{ github\.event\.inputs\.tv == 'true'/.test(wf), `${f}.yml passes TV_TASKS`);
  }
}

console.log('test-mytv: ok');
