// Pins mytv.html (myTV), a skeleton so far: a static Shows tab and the Admin
// tab copied from mybooks.html. What can drift silently:
//  - the tv keys on api/fam.js colliding with another page's (each page would
//    then show the other's tasks and toolbar);
//  - who may do what (quick-links GET public, the tasks GET and every POST
//    login-gated), the same gating as myBooks and myFish;
//  - the page reaching another site's resources (a copy-paste from
//    mybooks.html that kept a books resource name);
//  - TV_TASKS=1 not reaching the task scripts and their workflows;
//  - the Trakt link (api/_lib/trakt.mjs): PKCE, the device-flow states, the
//    single-use refresh token being saved before use, the read allowlist, and
//    the tvtrakt resource's gating. Trakt itself is faked here; the real
//    answers are scripts/probe-trakt.mjs's job.
// The header switcher entry is pinned by test-site-switcher.mjs and the Dev
// quick-links entry by test-sync-dev-quicklinks.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import handler, { TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY, TV_TASKS_KEY, TV_QUICKLINKS_KEY } from '../api/fam.js';
import { TASKS_KEY as VIKINGS_TASKS_KEY, QUICKLINKS_KEY as VIKINGS_QUICKLINKS_KEY } from '../api/vikings.js';
import { TASKS_KEY as BANGERS_TASKS_KEY, QUICKLINKS_KEY as BANGERS_QUICKLINKS_KEY } from '../api/bangers.js';
import { createToken } from '../api/_lib/auth.mjs';
import { pkceChallenge, pkcePair, startLink, pollLink, accessToken, traktGet, validReadPath, unlink, PENDING_KEY, TOKENS_KEY } from '../api/_lib/trakt.mjs';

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

// ---- Trakt: PKCE ---------------------------------------------------------------
{
  // RFC 7636 appendix B.
  assert.equal(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'), 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  const a = pkcePair(), b = pkcePair();
  assert.ok(a.verifier.length >= 43 && a.verifier.length <= 128 && /^[A-Za-z0-9_-]+$/.test(a.verifier), 'verifier is RFC-shaped');
  assert.equal(a.challenge, pkceChallenge(a.verifier));
  assert.notEqual(a.verifier, b.verifier, 'a fresh verifier per link');
}

// ---- Trakt: the device flow and the refresh, against a fake Trakt and store ------
function fakeKv() {
  const data = new Map();
  return { data, get: async (k) => (data.has(k) ? structuredClone(data.get(k)) : null), set: async (k, v) => { data.set(k, structuredClone(v)); }, del: async (k) => { data.delete(k); } };
}
function fakeTrakt(routes) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const path = url.replace('https://api.trakt.tv', '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method, body, headers: init.headers });
    const [status, json] = routes[path.split('?')[0]] ? routes[path.split('?')[0]](body, calls) : [404, null];
    return { status, text: async () => (json == null ? '' : JSON.stringify(json)), headers: new Map([['x-pagination-page', '1']]) };
  };
  return { fetchFn, calls };
}
{
  const kv = fakeKv();
  let polls = 0;
  const { fetchFn, calls } = fakeTrakt({
    '/oauth/device/code': () => [200, { device_code: 'dev1', user_code: 'ABCD1234', verification_url: 'https://trakt.tv/activate', expires_in: 600, interval: 5 }],
    '/oauth/device/token': () => (++polls < 2 ? [400, null] : [200, { access_token: 'acc1', refresh_token: 'ref1', expires_in: 86400, created_at: 1000 }]),
  });
  const ctx = { kv, fetchFn, clientId: 'cid' };
  const started = await startLink(ctx);
  assert.deepEqual({ ...started }, { userCode: 'ABCD1234', verificationUrl: 'https://trakt.tv/activate', expiresIn: 600, interval: 5 });
  assert.ok(!('verifier' in started) && !('device_code' in started), 'the page never sees the verifier or device code');
  const start = calls[0];
  assert.equal(start.body.code_challenge_method, 'S256');
  assert.ok(!('client_secret' in start.body), 'no client secret: PKCE');
  assert.equal(start.headers['trakt-api-key'], 'cid');
  assert.equal(start.headers['trakt-api-version'], '2');
  assert.ok(start.headers['User-Agent'], 'a User-Agent for Cloudflare');
  const pending = kv.data.get(PENDING_KEY);
  assert.equal(start.body.code_challenge, pkceChallenge(pending.verifier), 'the stored verifier matches the challenge sent');
  assert.equal((await pollLink(ctx)).state, 'pending');
  assert.equal((await pollLink(ctx)).state, 'linked');
  assert.equal(calls[2].body.code_verifier, pending.verifier, 'the poll proves the verifier');
  assert.ok(!('client_secret' in calls[2].body));
  assert.deepEqual(kv.data.get(TOKENS_KEY), { access_token: 'acc1', refresh_token: 'ref1', expires_at: 1000 * 1000 + 86400 * 1000, scope: null });
  assert.ok(!kv.data.has(PENDING_KEY), 'the pending link is cleared');
  assert.equal((await pollLink(ctx)).state, 'none');
}
{
  for (const [code, state] of [[418, 'denied'], [410, 'expired'], [404, 'expired'], [409, 'expired'], [429, 'slow_down']]) {
    const kv = fakeKv();
    await kv.set(PENDING_KEY, { device_code: 'd', verifier: 'v' });
    const { fetchFn } = fakeTrakt({ '/oauth/device/token': () => [code, null] });
    assert.equal((await pollLink({ kv, fetchFn, clientId: 'c' })).state, state, `HTTP ${code} is ${state}`);
    assert.equal(kv.data.has(PENDING_KEY), state === 'slow_down', `${state} ${state === 'slow_down' ? 'keeps' : 'clears'} the pending link`);
  }
}
{
  // A fresh token is used as is; one near expiry is refreshed, and the new pair saved.
  const kv = fakeKv();
  const now = 5_000_000_000;
  await kv.set(TOKENS_KEY, { access_token: 'old', refresh_token: 'r-old', expires_at: now + 10 * 3600 * 1000 });
  const { fetchFn, calls } = fakeTrakt({
    '/oauth/token': (body) => [200, { access_token: 'new', refresh_token: 'r-new', expires_in: 604800, created_at: now / 1000 }],
    '/sync/watched/shows': () => [200, [{ show: { title: 'X' } }]],
  });
  const ctx = { kv, fetchFn, clientId: 'c', now };
  assert.equal(await accessToken(ctx), 'old', 'well before expiry: no refresh');
  assert.equal(calls.length, 0);
  await kv.set(TOKENS_KEY, { access_token: 'old', refresh_token: 'r-old', expires_at: now + 30 * 60 * 1000 });
  const r = await traktGet({ ...ctx, path: '/sync/watched/shows?extended=noseasons' });
  assert.equal(calls[0].path, '/oauth/token');
  assert.equal(calls[0].body.refresh_token, 'r-old');
  assert.equal(calls[0].body.grant_type, 'refresh_token');
  assert.ok(!('client_secret' in calls[0].body));
  assert.equal(kv.data.get(TOKENS_KEY).refresh_token, 'r-new', 'the new single-use refresh token is saved');
  assert.equal(calls[1].headers.Authorization, 'Bearer new', 'and the new access token used');
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-pagination-page'], '1');
}
{
  // A dead refresh token: unless a racing refresh saved a newer pair, say reconnect.
  const kv = fakeKv();
  const now = 5_000_000_000;
  await kv.set(TOKENS_KEY, { access_token: 'a', refresh_token: 'dead', expires_at: now });
  const { fetchFn } = fakeTrakt({ '/oauth/token': () => [401, { error: 'invalid_grant' }] });
  await assert.rejects(accessToken({ kv, fetchFn, clientId: 'c', now }), (e) => e.status === 409 && /Connect it again/.test(e.message));
  await assert.rejects(accessToken({ kv: fakeKv(), fetchFn, clientId: 'c', now }), (e) => e.status === 409, 'not connected');
}
{
  for (const ok of ['/users/settings', '/sync/watched/shows?extended=noseasons', '/shows/breaking-bad/progress/watched', '/calendars/my/shows/2026-12-10/14']) assert.ok(validReadPath(ok), ok);
  for (const bad of ['/oauth/token', '/sync/../oauth/revoke', '//evil.com/x', 'users/settings', '/checkin', '/users/settings#x', '/sync/history remove', 42, null]) assert.ok(!validReadPath(bad), String(bad));
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'a', refresh_token: 'r' });
  await kv.set(PENDING_KEY, { device_code: 'd' });
  const { fetchFn, calls } = fakeTrakt({ '/oauth/revoke': () => [200, {}] });
  await unlink({ kv, fetchFn, clientId: 'c' });
  assert.equal(kv.data.size, 0, 'disconnect forgets the tokens and any pending link');
  assert.equal(calls[0].path, '/oauth/revoke');
}

// ---- Trakt: the tvtrakt resource's gating ----------------------------------------
{
  const res = () => ({ code: null, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } });
  const call = async (method, body, token) => { const r = res(); await handler({ method, query: method === 'GET' ? { resource: 'tvtrakt' } : {}, body, headers: token ? { authorization: `Bearer ${token}` } : {} }, r); return r; };
  const savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_|TRAKT_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  const good = createToken('test-secret');
  try {
    assert.equal((await call('GET')).code, 405, 'POST only');
    assert.equal((await call('POST', { resource: 'tvtrakt', action: 'status' })).code, 401, 'login-gated');
    assert.equal((await call('POST', { resource: 'tvtrakt', action: 'status' }, good)).code, 503, 'needs TRAKT_CLIENT_ID');
    process.env.TRAKT_CLIENT_ID = 'cid';
    assert.equal((await call('POST', { resource: 'tvtrakt', action: 'refresh' }, good)).code, 400, 'unknown actions refused');
    assert.equal((await call('POST', { resource: 'tvtrakt', action: 'status' }, good)).code, 500, 'then the store');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
  assert.ok(html.includes("resource: 'tvtrakt'") && html.includes("action: 'start'") && html.includes("action: 'poll'"), 'the Admin tab connects Trakt');
  assert.ok(!/client_secret|TRAKT_CLIENT/.test(html), 'the page holds no Trakt credential');
}

console.log('test-mytv: ok');
