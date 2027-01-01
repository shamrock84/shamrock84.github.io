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
import { pkceChallenge, pkcePair, startLink, pollLink, accessToken, traktGet, validReadPath, unlink, traktWrite, validateHistoryAdd, validateShowIds, validateHistoryIds, validateRating, PENDING_KEY, TOKENS_KEY } from '../api/_lib/trakt.mjs';
import vm from 'node:vm';
import { newestPaths, newestChannel, publicShows, SHOWS_LAST_KEY, sortWatchlist, ignoreAnticipated, ANTICIPATED_IGNORED_KEY, buildShowsModel, loadShows, markWatched, unmarkWatched, addPosters, searchShows, addToWatchlist, restoreShow, dropShow, startShow, unstartShow, restoreWatchedDropped, STARTED_KEY, applyPendingHidden, HIDDEN_PENDING_KEY, clearStartedFromWatchlist, rateShow, setHold, validateHold, activeHolds, holdProgress, usEpisodeDay, WEEKLY_HOLD_WEEKS, MAX_PREMIERE_EPISODES, HOLDS_KEY, validSearchQuery, emptyIndex, indexPlays, unindexPlay, syncHistoryIndex, HISTORY_KEY, ctDay, SHOWS_CACHE_KEY, BULK_DAY, POSTERS_KEY, MAX_POSTER_FETCH, TMDB_IMAGE_BASE, NETWORK_LOGOS_KEY, TMDB_LOGO_BASE, UNKNOWN_DAY } from '../api/_lib/tvshows.mjs';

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
  for (const f of ['mark-tasks-done', 'rename-task-category']) {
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
  const ttls = new Map();
  return { data, ttls, get: async (k) => (data.has(k) ? structuredClone(data.get(k)) : null), set: async (k, v, ttl) => { data.set(k, structuredClone(v)); ttls.set(k, ttl); }, del: async (k) => { data.delete(k); ttls.delete(k); } };
}
function fakeTrakt(routes) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const path = url.replace('https://api.trakt.tv', '');
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method, body, headers: init.headers });
    const [status, json, hdrs] = routes[path.split('?')[0]] ? routes[path.split('?')[0]](body, calls) : [404, null];
    return { status, text: async () => (json == null ? '' : JSON.stringify(json)), headers: new Map(Object.entries({ 'x-pagination-page': '1', ...(hdrs || {}) })) };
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
    // Public: only the Shows tab's read; every other action still needs the login.
    assert.equal((await call('POST', { resource: 'tvtrakt', action: 'shows' })).code, 500, 'shows is public (reaches the store check)');
    assert.equal((await call('POST', { resource: 'tvtrakt', action: 'shows' }, 'bogus')).code, 500, 'a bad token reads as logged out');
    // The hourly refresh (cron-job.org): GAMETIME_CHECK_SECRET only, never a login token.
    const refresh = async (method, token) => { const r = res(); await handler({ method, query: method === 'GET' ? { resource: 'tvrefresh' } : {}, body: method === 'POST' ? { resource: 'tvrefresh' } : undefined, headers: token ? { authorization: `Bearer ${token}` } : {} }, r); return r.code; };
    delete process.env.GAMETIME_CHECK_SECRET;
    assert.equal(await refresh('GET', 'cron-secret'), 500, 'needs GAMETIME_CHECK_SECRET');
    process.env.GAMETIME_CHECK_SECRET = 'cron-secret';
    assert.equal(await refresh('GET'), 401, 'no token');
    assert.equal(await refresh('GET', good), 401, 'a login token is not the scheduler');
    assert.equal(await refresh('GET', 'wrong'), 401);
    assert.equal(await refresh('GET', 'cron-secret'), 500, 'the secret reaches the store check');
    assert.equal(await refresh('POST', 'cron-secret'), 500, 'POST too');
    for (const action of ['status', 'get', 'search', 'watched', 'rate', 'hold', 'disconnect', 'start', 'history-add', 'nonsense']) {
      assert.equal((await call('POST', { resource: 'tvtrakt', action })).code, 401, `${action} stays login-gated`);
    }
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
  assert.ok(html.includes("resource: 'tvtrakt'") && html.includes("action: 'start'") && html.includes("action: 'poll'"), 'the Admin tab connects Trakt');
  assert.ok(!/client_secret|TRAKT_CLIENT/.test(html), 'the page holds no Trakt credential');
}

// ---- Import planning (the mytv-logic block, in a vm) -------------------------------
const logic = html.match(/<script id="mytv-logic">([\s\S]*?)<\/script>/);
assert.ok(logic, 'mytv.html keeps its pure logic in <script id="mytv-logic">');
const vmCtx = {};
vm.createContext(vmCtx);
vm.runInContext(logic[1], vmCtx);
const T = vmCtx.MyTV;
const plain = (v) => JSON.parse(JSON.stringify(v));
{
  assert.deepEqual(plain(T.parseCsv('a,b\r\n1,"x, ""y"""\n2,\n')), [{ a: '1', b: 'x, "y"' }, { a: '2', b: '' }], 'quotes, doubled quotes, CRLF, empty last field');
  assert.deepEqual(plain(T.parseCsv('﻿a\n1')), [{ a: '1' }], 'a BOM and no final newline');
  assert.deepEqual(plain(T.parseCsv('')), []);
}
{
  const w = (show, season, episode, at = '2024-01-02T03:04:05.000Z') => ({ show_trakt_id: String(show), season: String(season), episode: String(episode), watched_at: at });
  const backup = {
    watched: [w(1, 1, 2), w(1, 1, 1), w(1, 0, 1), w(2, 1, 1), w(2, 1, 1, '2025-01-01T00:00:00.000Z'), w(3, 1, 1), w('x', 1, 1), w(4, 1, 1, '2024-01-02')],
    listItems: [{ list_id: 'watchlist', show_trakt_id: '9' }, { list_id: 'watchlist', show_trakt_id: '9' }, { list_id: 'television-time-archive', show_trakt_id: '8' }, { list_id: 'other', show_trakt_id: '7' }, { list_id: 'watchlist', show_trakt_id: '' }],
  };
  // What Trakt has: play-history items (/sync/history/episodes), not the watched list.
  const onTrakt = [{ id: 1, watched_at: '2024-01-02T03:04:05.000Z', show: { ids: { trakt: 3 } }, episode: { season: 1, number: 1 } }];
  // The old watched-list shape (seasons) is no longer read: it would hide nothing.
  assert.equal(T.watchedKeys([{ show: { ids: { trakt: 3 } }, seasons: [{ number: 1, episodes: [{ number: 1 }] }] }]).size, 0);
  const p = T.planImport(backup, onTrakt, 500);
  assert.equal(p.toSend, 4, 'four new episodes');
  assert.equal(p.already, 1, 'what Trakt has is skipped (a re-run never doubles a play)');
  assert.equal(p.bad, 3, 'a bad id, a date-only time and a blank list id are counted, never sent');
  assert.deepEqual(plain(p.batches[0].shows[0]), { ids: { trakt: 1 }, seasons: [{ number: 0, episodes: [{ number: 1, watched_at: '2024-01-02T03:04:05.000Z' }] }, { number: 1, episodes: [{ number: 1, watched_at: '2024-01-02T03:04:05.000Z' }, { number: 2, watched_at: '2024-01-02T03:04:05.000Z' }] }] }, 'grouped by season, sorted, specials kept');
  assert.equal(p.batches[0].shows[1].seasons[0].episodes[0].watched_at, '2024-01-02T03:04:05.000Z', 'a repeated row keeps the first time and sends once');
  assert.deepEqual(plain(p.watchlist), [{ ids: { trakt: 9 } }], 'watchlist, deduplicated');
  assert.deepEqual(plain(p.dropped), [{ ids: { trakt: 8 } }], 'Television Time Archive becomes Dropped');
  // Batches never pass the size, and a show may span two.
  const many = { watched: Array.from({ length: 7 }, (_, i) => w(5, 1, i + 1)).concat([w(6, 2, 1)]), listItems: [] };
  const q = T.planImport(many, [], 3);
  assert.deepEqual(plain(q.batches.map((b) => b.episodes)), [3, 3, 2]);
  assert.equal(q.batches.reduce((n, b) => n + b.shows.reduce((m, s) => m + s.seasons.reduce((k, se) => k + se.episodes.length, 0), 0), 0), 8, 'every episode lands in exactly one batch');
  assert.deepEqual(plain(T.chunks([1, 2, 3, 4, 5], 2)), [[1, 2], [3, 4], [5]]);
  assert.match(T.backupFrom({ 'shows.csv': 'x' }).error, /no watched-episodes\.csv/);
}
{
  // The real Television Time backup's shape (2026-12-09 export), header by header.
  const b = T.backupFrom({ 'watched-episodes.csv': 'show_trakt_id,season,episode,watched_at\n1388,1,1,2017-10-30T03:38:49.000Z\n', 'list-items.csv': 'list_id,show_trakt_id\nwatchlist,1418\n' });
  const p = T.planImport(b, [], 500);
  assert.equal(p.toSend, 1);
  assert.equal(p.watchlist.length, 1);
}

// ---- Trakt writes: validated, rebuilt, never passed through --------------------------
{
  const good = { shows: [{ ids: { trakt: 1388, slug: 'x' }, title: 'BB', seasons: [{ number: 1, episodes: [{ number: 1, watched_at: '2017-10-30T03:38:49.000Z', plays: 9 }] }] }] };
  const v = validateHistoryAdd(good);
  assert.deepEqual(v.value, { shows: [{ ids: { trakt: 1388 }, seasons: [{ number: 1, episodes: [{ number: 1, watched_at: '2017-10-30T03:38:49.000Z' }] }] }] }, 'only ids.trakt, numbers and watched_at survive');
  for (const bad of [{}, { shows: [] }, { shows: [{ ids: { trakt: 0 }, seasons: [] }] }, { shows: [{ ids: { trakt: 1 }, seasons: [{ number: 1, episodes: [{ number: -1 }] }] }] },
    { shows: [{ ids: { trakt: 1 }, seasons: [{ number: 1, episodes: [{ number: 1, watched_at: 'yesterday' }] }] }] },
    { shows: [{ ids: { trakt: 1 }, seasons: [{ number: 1, episodes: Array.from({ length: 1001 }, (_, i) => ({ number: i })) }] }] }]) {
    assert.ok(validateHistoryAdd(bad).error, JSON.stringify(bad).slice(0, 80));
  }
  assert.deepEqual(validateShowIds({ shows: [{ ids: { trakt: 5, imdb: 'tt1' }, extra: 1 }] }).value, { shows: [{ ids: { trakt: 5 } }] });
  assert.ok(validateShowIds({ shows: [{ ids: {} }] }).error);
}
{
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'a', refresh_token: 'r', expires_at: 9e15 });
  const { fetchFn, calls } = fakeTrakt({
    '/sync/history': () => [201, { added: { episodes: 1 }, not_found: { shows: [] } }],
    '/sync/watchlist': () => [420, null],
    '/users/hidden/dropped': () => [201, { added: { shows: 1 } }],
  });
  const ctx = { kv, fetchFn, clientId: 'c' };
  const r = await traktWrite({ ...ctx, action: 'history-add', body: { resource: 'tvtrakt', action: 'history-add', shows: [{ ids: { trakt: 1 }, seasons: [{ number: 1, episodes: [{ number: 1 }] }] }] } });
  assert.equal(r.body.added.episodes, 1);
  assert.deepEqual(calls[0].body, { shows: [{ ids: { trakt: 1 }, seasons: [{ number: 1, episodes: [{ number: 1 }] }] }] }, 'Trakt gets the rebuilt body, not the request');
  assert.equal(calls[0].method, 'POST');
  await assert.rejects(traktWrite({ ...ctx, action: 'watchlist-add', body: { shows: [{ ids: { trakt: 2 } }] } }), (e) => e.status === 420 && /500/.test(e.message), 'the free watchlist limit is named');
  await traktWrite({ ...ctx, action: 'drop', body: { shows: [{ ids: { trakt: 3 } }] } });
  assert.equal(calls[calls.length - 1].path, '/users/hidden/dropped');
  await assert.rejects(traktWrite({ ...ctx, action: 'history-add', body: { shows: [] } }), (e) => e.status === 400);
  assert.equal(calls.length, 3, 'a malformed write never reaches Trakt');
  await assert.rejects(traktWrite({ ...ctx, action: 'history-remove', body: {} }), (e) => e.status === 400, 'a remove needs exactly one history id');
}
{
  assert.ok(html.includes("action: 'history-add'") && html.includes("action, shows: piece") && html.includes("path: MyTV.pagedPath('/sync/history/episodes'"), 'the import reads Trakt first, then writes');
  assert.ok(/DecompressionStream\('deflate-raw'\)/.test(html), 'the backup .zip is read in the browser');
  assert.ok(!/retry/i.test(html.slice(html.indexOf('async function runImport'), html.indexOf('function importSection'))), 'the import never retries a write');
}

// ---- Paging: a re-run must read ALL of what Trakt has (probe-trakt RUN 2) ---------
{
  // Trakt pages /sync/watched/shows at 100 even unasked; the first import read one page.
  assert.equal(T.hasMorePages({ 'x-pagination-page-count': '5' }, 1, 100, 100), true);
  assert.equal(T.hasMorePages({ 'x-pagination-page-count': '5' }, 5, 48, 100), false);
  assert.equal(T.hasMorePages({ 'x-pagination-page-count': '0' }, 1, 0, 100), false, 'an empty account');
  assert.equal(T.hasMorePages({}, 1, 100, 100), true, 'no header: a full page may have more');
  assert.equal(T.hasMorePages({}, 1, 40, 100), false);
  assert.equal(T.pagedPath('/sync/watched/shows', 2, 100), '/sync/watched/shows?page=2&limit=100');
  assert.equal(T.pagedPath('/sync/watched/shows?extended=noseasons', 3, 100), '/sync/watched/shows?extended=noseasons&page=3&limit=100');
  const run = html.slice(html.indexOf('async function runImport'), html.indexOf('function importSection'));
  assert.ok(run.includes("MyTV.pagedPath('/sync/history/episodes', page, 250)") && run.includes('MyTV.hasMorePages(r.headers, page, r.body.length, 250)'), 'the import pages through the whole play history before planning');
  assert.ok(run.includes("if (reported > 0 && known.size === 0)") && run.includes("if (reported > 0 && history.length < reported)") && run.indexOf('Nothing was sent.') < run.indexOf('MyTV.planImport('), 'a history read that comes back empty or short stops the import before any write');
  assert.ok(!run.includes("'/sync/watched/shows'"), 'the watched list (no seasons any more) is never the import\'s source');
  assert.ok(!run.includes("path: '/sync/watched/shows' }"), 'never a single unpaged read');
  // A not-found show is named from the backup's shows.csv.
  const b = T.backupFrom({ 'watched-episodes.csv': 'show_trakt_id,season,episode,watched_at\n', 'shows.csv': 'trakt_id,title,year,slug,tvdb_id,imdb_id,tmdb_id\n61,"The Challenge, Again",1998,x,1,tt,2\n' });
  assert.deepEqual(plain(T.notFoundNames({ not_found: { shows: [{ ids: { trakt: 61 } }, { ids: { trakt: 7 } }] } }, b.titles)), ['The Challenge, Again (1998)', 'Trakt id 7']);
}

// ---- Shows tab: the model (api/_lib/tvshows.mjs) ------------------------------
const NOW = Date.parse('2026-12-10T12:00:00Z');
const daysAgo = (d) => new Date(NOW - d * 86400000).toISOString();
function wshow(id, { title = `Show ${id}`, status = 'returning series', aired = 10, eps = [], last } = {}) {
  // eps: [[season, number, watchedAt], …]
  const seasons = {};
  for (const [se, n, at] of eps) (seasons[se] ||= []).push({ number: n, plays: 1, last_watched_at: at });
  return {
    last_watched_at: last || eps.map((e) => e[2]).sort().pop() || null,
    show: { title, year: 2020, ids: { trakt: id, slug: `show-${id}` }, status, aired_episodes: aired, images: { poster: [`media.trakt.tv/p/${id}.jpg`] } },
    seasons: Object.entries(seasons).map(([n, episodes]) => ({ number: Number(n), episodes })),
  };
}
const range = (se, from, to, at) => Array.from({ length: to - from + 1 }, (_, i) => [se, from + i, at]);
// The fixtures' plays as Trakt's /sync/history/episodes items, and the index built from them.
let HID = 1;
const historyOf = (watched) => watched.flatMap((w) => (w.seasons || []).flatMap((se) => se.episodes.map((ep) => ({ id: HID++, watched_at: ep.last_watched_at, action: 'watch', show: { title: w.show.title, ids: w.show.ids }, episode: { season: se.number, number: ep.number } }))));
const indexFrom = (watched) => { const i = emptyIndex(); indexPlays(i, historyOf(watched)); return i; };
{
  const watched = [
    wshow(1, { aired: 10, eps: [...range(1, 1, 4, daysAgo(3)), [0, 1, daysAgo(3)]] }),        // in progress, recent; a special
    wshow(2, { aired: 10, eps: range(1, 1, 3, daysAgo(500)) }),                            // in progress, quiet a year+
    wshow(3, { aired: 5, status: 'ended', eps: range(1, 1, 5, daysAgo(40)) }),              // all watched, ended
    wshow(4, { aired: 5, status: 'returning series', eps: range(1, 1, 5, daysAgo(20)) }),   // all watched, more coming
    wshow(5, { aired: 8, eps: range(1, 1, 2, daysAgo(1)) }),                               // dropped though recent
    wshow(6, { aired: 3, status: 'canceled', eps: range(1, 1, 3, daysAgo(90)) }),           // canceled counts as finished
  ];
  const dropped = [{ show: { title: 'Show 5', ids: { trakt: 5, slug: 'show-5' } } }, { show: { title: 'Never watched', ids: { trakt: 9, slug: 'nw' } } }];
  const watchlist = [{ listed_at: daysAgo(10), show: { title: 'Old add', ids: { trakt: 20 } } }, { listed_at: daysAgo(1), show: { title: 'New add', ids: { trakt: 21 }, images: { poster: ['https://x/p.jpg'] } } }];
  const calendar = [
    { first_aired: '2026-12-12T02:00:00.000Z', episode: { season: 2, number: 1, title: 'Back' }, show: { title: 'Show 4', ids: { trakt: 4 } } },
    { first_aired: '2026-12-11T02:00:00.000Z', episode: { season: 1, number: 9, title: 'Nine' }, show: { title: 'Show 1', ids: { trakt: 1 } } },
    { first_aired: '2026-12-11T03:00:00.000Z', episode: { season: 1, number: 3 }, show: { title: 'Show 5', ids: { trakt: 5 } } },
  ];
  const progress = { 1: { aired: 10, completed: 4, next_episode: { season: 1, number: 5, title: 'Five', first_aired: daysAgo(30) } } };
  const m = buildShowsModel({ watched, dropped, watchlist, calendar, progress, index: indexFrom(watched), now: NOW });
  const ids = (k) => m[k].map((r) => r.id);
  assert.deepEqual(ids('watching'), [1]);
  assert.deepEqual(m.watching[0].next, { season: 1, number: 5, title: 'Five', firstAired: daysAgo(30) });
  assert.equal(m.watching[0].watched, 4, 'the special is not counted');
  assert.equal(m.watching[0].poster, 'https://media.trakt.tv/p/1.jpg', 'Trakt serves posters without a scheme');
  assert.deepEqual(ids('stalled'), [2], 'in progress but not watched in a year');
  assert.deepEqual(ids('finished'), [3, 6], 'ended and canceled, newest first');
  assert.deepEqual(ids('caughtUp'), [4], 'all watched but still returning');
  assert.deepEqual(ids('dropped').sort(), [5, 9], 'dropped, watched or not');
  assert.ok(!ids('watching').includes(5), 'a dropped show is never Watching');
  assert.deepEqual(m.upcoming.map((u) => u.id), [1, 4], 'time order, dropped show left out');
  assert.equal(m.upcoming[0].episodeTitle, 'Nine');
  assert.deepEqual(m.watchlist.map((r) => r.title), ['New add', 'Old add']);
  assert.equal(m.watchlist[0].poster, 'https://x/p.jpg');
  assert.deepEqual(m.stats, { watching: 1, episodesThisYear: 4 + 1 + 5 + 5 + 2 + 3, finished: 2, watchlist: 2 });
  assert.equal(m.history.recent.length, 12);
  assert.ok(m.history.recent.every((r) => r.id !== 5), 'a dropped show stays out of Recently watched');
  assert.equal(m.history.recent[0].id, 1);
  assert.equal(m.stalled[0].next, undefined, 'a quiet show with no progress read has no next episode');
  // A quiet show's progress read gives it a next episode (its ✓ in Watching); it stays Stalled.
  const mq = buildShowsModel({ watched, dropped, progress: { ...progress, 2: { aired: 10, completed: 3, next_episode: { season: 1, number: 4, title: 'Four' } } }, index: indexFrom(watched), now: NOW });
  assert.deepEqual(mq.stalled.map((r) => r.id), [2]);
  assert.deepEqual(mq.stalled[0].next, { season: 1, number: 4, title: 'Four', firstAired: null });
  // Progress overrides the sync counts: a show the progress read finds complete moves on.
  const m2 = buildShowsModel({ watched, dropped, progress: { 1: { aired: 4, completed: 4 } }, index: indexFrom(watched), now: NOW });
  assert.deepEqual(m2.caughtUp.map((r) => r.id).sort(), [1, 4]);
  // The header's totals: every show with a regular play (dropped show 5
  // too), seasons summed across shows, specials never a season.
  assert.equal(m.history.showsWatched, 6);
  assert.equal(m.history.seasonsWatched, 6);
  const multi = [wshow(1, { aired: 9, eps: [...range(1, 1, 2, daysAgo(9)), ...range(2, 1, 1, daysAgo(8)), ...range(3, 1, 1, daysAgo(7))] }), wshow(2, { aired: 5, eps: [[0, 1, daysAgo(3)]] }), wshow(3, { aired: 5, eps: range(4, 1, 1, daysAgo(2)) })];
  const mt = buildShowsModel({ watched: multi, index: indexFrom(multi), now: NOW }).history;
  assert.deepEqual([mt.showsWatched, mt.seasonsWatched], [2, 4], 'a specials-only show is not counted');
  // Anticipated: Trakt's chart in its order, with premiere date and list count; null stays null (a failed read).
  const anticipated = [
    { list_count: 900, show: { title: 'Big', year: 2026, first_aired: '2026-12-25T05:00:00.000Z', status: 'in production', ids: { trakt: 50, slug: 'big', tmdb: 7 }, images: { poster: ['media.trakt.tv/p/50.webp'] } } },
    { list_count: 10, show: { title: 'Small', ids: { trakt: 51 } } },
    { list_count: 5 },
  ];
  const ma = buildShowsModel({ watched, anticipated, index: indexFrom(watched), now: NOW });
  assert.deepEqual(ma.anticipated.map((r) => [r.id, r.listCount, r.firstAired]), [[50, 900, '2026-12-25T05:00:00.000Z'], [51, 10, null]]);
  assert.equal(ma.anticipated[0].poster, 'https://media.trakt.tv/p/50.webp');
  assert.equal(buildShowsModel({ watched, anticipated: null, index: indexFrom(watched), now: NOW }).anticipated, null);
  assert.deepEqual(buildShowsModel({ watched, index: indexFrom(watched), now: NOW }).anticipated, []);
  // Anime (Trakt's 'anime' genre) is left out; 'animation' is not.
  const genred = [{ show: { title: 'Kagura', genres: ['anime', 'action'], ids: { trakt: 70 } } }, { show: { title: 'ted', genres: ['animation', 'comedy'], ids: { trakt: 71 } } }, { show: { title: 'Plain', ids: { trakt: 72 } } }];
  assert.deepEqual(buildShowsModel({ anticipated: genred, now: NOW }).anticipated.map((r) => r.id), [71, 72]);
  // Popular: bare shows (no { show } wrapper), the same rules; null stays null.
  const pop = buildShowsModel({ popular: [{ title: 'Pitt', year: 2025, first_aired: '2025-01-09T02:00:00.000Z', ids: { trakt: 80 } }, { title: 'Anime', genres: ['anime'], ids: { trakt: 81 } }, { title: 'Gone', ids: { trakt: 82 } }, { title: 'no id' }], ignoredAnticipated: { 82: { at: NOW } }, now: NOW }).popular;
  assert.deepEqual(pop.map((r) => [r.id, r.title, r.firstAired]), [[80, 'Pitt', '2025-01-09T02:00:00.000Z']]);
  assert.equal(pop[0].listCount, undefined);
  assert.equal(buildShowsModel({ popular: null, now: NOW }).popular, null);
  // Newest: calendar entries, latest premiere first, whatever order they came
  // in; nothing yet to air, one tile a show, anime and ignored shows out.
  const prem = (id, days, extra = {}) => ({ first_aired: daysAgo(days), episode: { season: 1, number: 1 }, show: { title: `N${id}`, ids: { trakt: id }, ...extra } });
  const season = (id, days, n) => ({ ...prem(id, days, { first_aired: '2020-01-01T00:00:00.000Z' }), episode: { season: n, number: 1 } });
  const fresh = [prem(90, 40), season(91, 60, 2), season(91, 2, 3), prem(92, -1), prem(93, 5, { genres: ['anime'] }), prem(94, 3), season(91, 2, 3), prem(95, 1), { first_aired: daysAgo(1) }];
  const nw = buildShowsModel({ newest: fresh, ignoredAnticipated: { 94: { at: NOW } }, now: NOW }).newest;
  assert.deepEqual(nw.map((r) => r.id), [95, 91, 90]);
  assert.deepEqual(nw.map((r) => r.premiere.season), [1, 3, 1], "a new season counts, a show's latest one");
  assert.deepEqual([nw[1].premiere.at, nw[1].firstAired], [daysAgo(2), '2020-01-01T00:00:00.000Z']);
  assert.equal(nw[0].listCount, undefined);
  assert.equal(buildShowsModel({ newest: null, now: NOW }).newest, null);
  // No skipped channel (HGTV, …) and no foreign one; a foreign show on a US service stays.
  for (const [country, network, want] of [['us', 'HGTV', false], ['us', 'Travel Channel', false], ['us', 'Adult Swim', false], ['us', 'A&E', false], ['gb', 'National Geographic', false], ['us', 'Bravo', true], ['us', 'CBS', true], ['us', 'NBC', true], ['us', 'Some New Service', true], ['de', 'Prime Video', true], ['kr', 'Netflix', true], ['gb', 'BBC One', false], ['au', 'ABC TV', false], ['kr', null, false], [null, null, true]]) {
    assert.equal(newestChannel({ country, network }), want, `${country} ${network}`);
  }
  const bbc = { title: 'B', country: 'gb', network: 'BBC One', ids: { trakt: 98 } };
  const byChannel = buildShowsModel({ newest: [{ ...prem(98, 1), show: bbc }, prem(99, 1, { country: 'gb', network: 'Netflix' })], popular: [bbc], now: NOW });
  assert.deepEqual([byChannel.newest.map((r) => r.id), byChannel.popular.map((r) => r.id)], [[99], [98]]);
  // Soaps are left out of Newest only; a long run alone is no reason to be.
  const soap = { title: 'Soap', genres: ['drama', 'soap'], ids: { trakt: 96 } };
  const long = buildShowsModel({ newest: [{ ...season(96, 1, 43), show: soap }, season(97, 1, 284)], popular: [soap], now: NOW });
  assert.deepEqual([long.newest.map((r) => r.id), long.popular.map((r) => r.id)], [[97], [96]]);
  // Its reads: 30-day windows, back to back, the first ending today. One
  // longer read is cut short by Trakt without an error.
  assert.deepEqual(newestPaths(Date.parse('2026-12-31T12:00:00Z')).map((p) => p.match(/all\/shows\/premieres\/(.+)\?extended=full,images$/)[1]), ['2026-12-02/30', '2026-11-02/30', '2026-10-03/30']);
  // An ignored show (the card's −) is left out.
  assert.deepEqual(buildShowsModel({ watched, anticipated, ignoredAnticipated: { 50: { at: NOW } }, index: indexFrom(watched), now: NOW }).anticipated.map((r) => r.id), [51]);
}
{
  // ignoreAnticipated: stored (never Trakt), the cache patched; Undo rebuilds
  // with the show back.
  const t = await watchSetup();
  const chart = [{ list_count: 9, show: { title: 'Soon', ids: { trakt: 50 } } }, { list_count: 8, show: { title: 'Later', ids: { trakt: 51 } } }];
  const popChart = [{ title: 'Soon', ids: { trakt: 50 } }, { title: 'Hit', ids: { trakt: 52 } }];
  let popularPath = '';
  let newestFails = '';
  const newChart = [{ first_aired: new Date(NOW - 86400000).toISOString(), show: { title: 'Soon', ids: { trakt: 50 } } }, { first_aired: new Date(NOW - 2 * 86400000).toISOString(), show: { title: 'Fresh', ids: { trakt: 53 } } }];
  const answer = (body) => ({ status: 200, text: async () => JSON.stringify(body), headers: new Map() });
  const fetchFn = async (url, init) => (url.includes('/shows/anticipated') ? answer(chart) : url.includes('/shows/popular') ? (popularPath = url, answer(popChart)) : url.includes('/calendars/all/shows/premieres/') ? (newestFails && url.includes(newestFails) ? { ...answer(null), status: 500 } : answer(newChart)) : t.ctx.fetchFn(url, init));
  const ctx = { ...t.ctx, fetchFn };
  const charts = buildShowsModel({ anticipated: chart, popular: popChart, newest: newChart, now: NOW });
  await t.kv.set(SHOWS_CACHE_KEY, { ...t.model, anticipated: charts.anticipated, popular: charts.popular, newest: charts.newest });
  await t.kv.set(ANTICIPATED_IGNORED_KEY, { 99: { at: 'x' } });
  const before = t.calls.length;
  const r = await ignoreAnticipated({ ...ctx, show: 50 });
  assert.deepEqual(r.model.anticipated.map((x) => x.id), [51]);
  assert.deepEqual(r.model.popular.map((x) => x.id), [52], 'one − hides it from every chart');
  assert.deepEqual(r.model.newest.map((x) => x.id), [53]);
  assert.deepEqual(Object.keys(await t.kv.get(ANTICIPATED_IGNORED_KEY)).sort(), ['50', '99'], 'added; an earlier ignore kept (never pruned)');
  assert.equal((await t.kv.get(ANTICIPATED_IGNORED_KEY))[50].title, 'Soon');
  assert.equal(t.calls.length, before, 'no Trakt call at all: a cache patch');
  assert.deepEqual((await t.kv.get(SHOWS_CACHE_KEY)).anticipated.map((x) => x.id), [51]);
  // A rebuild keeps it out.
  const rebuiltModel = await loadShows({ ...ctx, refresh: true });
  assert.deepEqual(rebuiltModel.anticipated.map((x) => x.id), [51]);
  assert.deepEqual(rebuiltModel.popular.map((x) => x.id), [52]);
  assert.deepEqual(rebuiltModel.newest.map((x) => x.id), [53], 'the three windows, each show once');
  // One window failing says so (null), never a list with a silent gap; the rest of the page loads.
  newestFails = newestPaths(ctx.now)[1].split('?')[0];
  const partial = await loadShows({ ...ctx, refresh: true });
  assert.equal(partial.newest, null);
  assert.deepEqual(partial.popular.map((x) => x.id), [52]);
  newestFails = '';
  assert.ok(/\/shows\/popular\?extended=full,images&page=1&limit=100$/.test(popularPath), `Popular reads one page of 100: ${popularPath}`);
  // Undo: back on the card.
  const u = await ignoreAnticipated({ ...ctx, show: 50, ignore: false });
  assert.deepEqual(u.model.anticipated.map((x) => x.id), [50, 51]);
  assert.deepEqual(u.model.popular.map((x) => x.id), [50, 52]);
  assert.deepEqual(Object.keys(await t.kv.get(ANTICIPATED_IGNORED_KEY)), ['99'], 'Undo takes out only its show');
  assert.ok(!t.calls.slice(before).some((c) => c.method === 'POST'), 'nothing written to Trakt');
  await assert.rejects(ignoreAnticipated({ ...ctx, show: '50' }), /Not saved/);
  // Hiding one show never un-hides another. The cached charts already leave
  // ignored shows out, so pruning against them erased every earlier ignore
  // on each new −, and the shows came back on the next rebuild.
  await ignoreAnticipated({ ...ctx, show: 50 });
  await ignoreAnticipated({ ...ctx, show: 51 });
  await ignoreAnticipated({ ...ctx, show: 52 });
  assert.deepEqual(Object.keys(await t.kv.get(ANTICIPATED_IGNORED_KEY)).sort(), ['50', '51', '52', '99'], 'every ignore kept');
  const after = await loadShows({ ...ctx, refresh: true });
  assert.deepEqual([after.anticipated.length, after.popular.length], [0, 0], 'none come back on a rebuild');
}
{
  // Want to watch: yet to premiere first (soonest first), then the rest
  // (aired or no date) newest added first.
  const w = (id, firstAired, listedAt) => ({ id, firstAired, listedAt });
  const rows = [w(1, '2015-10-10T00:00:00.000Z', '2026-12-12T00:00:00Z'), w(2, null, '2026-12-11T00:00:00Z'), w(3, '2027-01-21T00:00:00.000Z', '2026-12-01T00:00:00Z'),
    w(4, '2026-12-18T00:00:00.000Z', '2026-12-02T00:00:00Z'), w(5, '2026-12-01T00:00:00.000Z', '2026-12-13T00:00:00Z'), w(6, '2026-12-18T00:00:00.000Z', '2026-12-05T00:00:00Z')];
  assert.deepEqual(sortWatchlist(rows, NOW).map((r) => r.id), [6, 4, 3, 5, 1, 2], 'premieres soonest first (ties newest added), then newest added');
  // The model carries first_aired and sorts that way.
  const wl = [{ listed_at: '2026-12-12T00:00:00Z', show: { title: 'Aired', first_aired: '2020-01-01T00:00:00.000Z', ids: { trakt: 31 } } }, { listed_at: '2026-12-01T00:00:00Z', show: { title: 'Soon', first_aired: '2027-01-06T00:00:00.000Z', ids: { trakt: 32 } } }, { listed_at: '2026-12-11T00:00:00Z', show: { title: 'No date', ids: { trakt: 33 } } }];
  const mw = buildShowsModel({ watchlist: wl, now: NOW });
  assert.deepEqual(mw.watchlist.map((r) => r.id), [32, 31, 33]);
  assert.equal(mw.watchlist[0].firstAired, '2027-01-06T00:00:00.000Z');
}
{
  // The search box's × (clears the words) and the card's × (closes the results).
  assert.ok(/<span class="search-field">\s*<input type="search" id="search-input"[^>]*>\s*<button type="button" class="search-clear hidden" id="search-clear"/.test(html), 'the box × sits inside the field, after the input');
  assert.ok(html.includes('id="search-close"') && html.indexOf('id="search-close"') < html.indexOf('id="search-form"'), 'the close × is in the card head');
  assert.ok(html.includes('::-webkit-search-cancel-button'), "the browser's own × is hidden");
  assert.ok(!html.includes("text: 'Clear results'"), 'the old Clear results button is gone');
}
{
  // The page shows only the chart's shows not already on another card.
  const a = (id) => ({ id, title: `A${id}` });
  const model = { watching: [a(1)], stalled: [a(2)], caughtUp: [a(3)], finished: [a(4)], dropped: [a(5)], watchlist: [a(6)], anticipated: [a(1), a(7), a(2), a(3), a(4), a(5), a(6), a(8)] };
  assert.deepEqual([...T.chartRows(model, 'anticipated').map((r) => r.id)], [7, 8]);
  assert.equal(T.chartRows({ anticipated: null }, 'anticipated').length, 0);
  assert.deepEqual([...T.chartRows({ ...model, popular: [a(6), a(9)] }, 'popular').map((r) => r.id)], [9], 'Popular the same');
  assert.ok(html.includes("action: 'anticipated-ignore'"), 'the page sends the − as anticipated-ignore');
}
{
  // Every action the page sends gets past api/fam.js's allowlist
  // (TV_TRAKT_ACTIONS answers anything else 400 before the dispatch): the
  // Anticipated − shipped without it once, tested only through
  // ignoreAnticipated directly. With no store configured, an allowed action
  // stops right after, at "No store", so nothing runs.
  const sent = [...new Set([...html.matchAll(/action: '([a-z-]+)'/g)].map((m) => m[1]))];
  assert.ok(sent.includes('anticipated-ignore') && sent.length > 10);
  const savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  process.env.TRAKT_CLIENT_ID = 'cid';
  try {
    for (const action of sent) {
      const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
      await handler({ method: 'POST', query: {}, headers: { authorization: `Bearer ${createToken('test-secret')}` }, body: { resource: 'tvtrakt', action } }, res);
      assert.ok(!/Unknown action/.test(res.body && res.body.error), `mytv.html sends action '${action}', which api/fam.js refuses`);
      assert.equal(res.code, 500, `${action}: stops at the missing store`);
    }
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}
{
  // History: a bulk-add day is left out of the years and reported apart.
  const bulkAt = '2017-10-30T18:00:00.000Z';
  const watched = [wshow(1, { aired: 400, status: 'ended', eps: range(1, 1, BULK_DAY + 1, bulkAt) }), wshow(2, { aired: 20, eps: [...range(1, 1, 3, '2021-05-01T20:00:00.000Z'), ...range(1, 4, 5, daysAgo(2))] })];
  const h = buildShowsModel({ watched, index: indexFrom(watched), now: NOW }).history;
  assert.deepEqual(h.perYear, [{ year: 2021, episodes: 3 }, { year: 2026, episodes: 2 }]);
  assert.deepEqual(h.bulkDays, [{ day: '2017-10-30', episodes: BULK_DAY + 1 }]);
  assert.equal(h.bulkEpisodes, BULK_DAY + 1);
  assert.equal(h.totalEpisodes, BULK_DAY + 6);
  assert.equal(h.showsWatched, 2);
  assert.equal(h.seasonsWatched, 2);
  const nb = [wshow(1, { aired: 400, eps: range(1, 1, BULK_DAY, bulkAt) })];
  const notBulk = buildShowsModel({ watched: nb, index: indexFrom(nb), now: NOW }).history;
  assert.equal(notBulk.bulkEpisodes, 0, `exactly ${BULK_DAY} in a day is still viewing`);
}
{
  // History: plays dated time zero (Trakt's "no date", 1969-12-31 in CT) are
  // undated: out of the years and never a bulk-add day, still in the total.
  assert.equal(UNKNOWN_DAY, '1969-12-31');
  const zero = '1970-01-01T00:00:00.000Z';
  const watched = [wshow(1, { aired: 400, eps: range(1, 1, BULK_DAY + 3, zero) }), wshow(2, { aired: 20, eps: range(1, 1, 3, '2021-05-01T20:00:00.000Z') })];
  const h = buildShowsModel({ watched, index: indexFrom(watched), now: NOW }).history;
  assert.deepEqual(h.perYear, [{ year: 2021, episodes: 3 }], 'no 1969 column');
  assert.equal(h.unknownEpisodes, BULK_DAY + 3);
  assert.deepEqual(h.bulkDays, [], 'undated plays are not a bulk-add day, however many');
  assert.equal(h.totalEpisodes, BULK_DAY + 6, 'still counted in the total');
  assert.equal(h.showsWatched, 2, 'and in shows watched');
  const dated = buildShowsModel({ watched: [watched[1]], index: indexFrom([watched[1]]), now: NOW }).history;
  assert.equal(dated.unknownEpisodes, 0);
  // The History card has no note under its chart (the manager's call).
  assert.ok(!html.includes('history-bulk'), 'no History note');
}
{
  // loadShows: every page read, the token refreshed once, the cache honoured.
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'old', refresh_token: 'r1', expires_at: NOW - 1000 });
  let refreshes = 0;
  const page = (n) => Array.from({ length: n }, (_, i) => wshow(1000 + i, { aired: 2, status: 'ended', eps: range(1, 1, 2, daysAgo(5)) }));
  const { fetchFn, calls } = fakeTrakt({
    '/oauth/token': (body) => { refreshes++; return body.refresh_token === 'r1' ? [200, { access_token: 'new', refresh_token: 'r2', expires_in: 604800, created_at: NOW / 1000 }] : [401, null]; },
    '/sync/watched/shows': (b, c) => [200, c[c.length - 1].path.includes('page=1&') ? page(100) : page(30)],
    '/sync/history/episodes': () => [200, historyOf(page(100))],
    '/users/hidden/dropped': () => [200, []],
    '/sync/watchlist/shows': () => [200, []],
  });
  const routesFetch = async (url, init) => (url.includes('/calendars/') ? { status: 200, text: async () => '[]', headers: new Map() } : fetchFn(url, init));
  const ctx = { kv, fetchFn: routesFetch, clientId: 'cid', now: NOW };
  const first = await loadShows(ctx);
  assert.equal(refreshes, 1, 'an expired token is refreshed once, not by each parallel read');
  assert.equal((await kv.get(TOKENS_KEY)).refresh_token, 'r2');
  assert.equal(first.cached, false);
  assert.equal(first.finished.length, 130, 'both pages of watched shows');
  assert.ok(calls.filter((c) => c.path.startsWith('/sync/watched/shows')).every((c) => c.headers.Authorization === 'Bearer new'));
  const before = calls.length;
  const again = await loadShows(ctx);
  assert.equal(again.cached, true);
  assert.equal(calls.length, before, 'a cached model costs no Trakt call');
  await loadShows({ ...ctx, refresh: true });
  assert.ok(calls.length > before, 'refresh skips the cache');
  assert.ok(await kv.get(SHOWS_CACHE_KEY));
  assert.equal((await kv.get(SHOWS_LAST_KEY)).builtAt, (await kv.get(SHOWS_CACHE_KEY)).builtAt, 'every build also saves the last model');
}
{
  // The public (logged-out) read: the cache, else the last model built, never Trakt.
  const kv = fakeKv();
  await assert.rejects(publicShows({ kv }), (e) => e.status === 503, 'nothing built yet');
  const last = { builtAt: '2026-12-01T00:00:00.000Z', watching: [] };
  await kv.set(SHOWS_LAST_KEY, last);
  assert.equal((await publicShows({ kv })).builtAt, last.builtAt, 'an expired cache falls back to the last model');
  await kv.set(SHOWS_CACHE_KEY, { builtAt: '2026-12-10T00:00:00.000Z' }, 600);
  assert.equal((await publicShows({ kv })).builtAt, '2026-12-10T00:00:00.000Z', 'a fresh cache wins');
  assert.equal(publicShows.length, 1, 'takes only the store: no fetch, so no Trakt call is possible');
}
{
  // loadShows reads progress for the quiet shows too (Watching first), so
  // each gets a ✓ in the Watching card.
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'a', refresh_token: 'r', expires_at: NOW + 86400000 });
  const shows = [wshow(1, { aired: 10, eps: range(1, 1, 2, daysAgo(3)) }), wshow(2, { aired: 10, eps: range(1, 1, 3, daysAgo(500)) })];
  const { fetchFn, calls } = fakeTrakt({
    '/sync/watched/shows': () => [200, shows],
    '/sync/history/episodes': () => [200, historyOf(shows)],
    '/users/hidden/dropped': () => [200, []],
    '/sync/watchlist/shows': () => [200, []],
    '/shows/1/progress/watched': () => [200, { aired: 10, completed: 2, next_episode: { season: 1, number: 3, title: 'Three' } }],
    '/shows/2/progress/watched': () => [200, { aired: 10, completed: 3, next_episode: { season: 1, number: 4, title: 'Four' } }],
  });
  const routesFetch = async (url, init) => (url.includes('/calendars/') ? { status: 200, text: async () => '[]', headers: new Map() } : fetchFn(url, init));
  const m = await loadShows({ kv, fetchFn: routesFetch, clientId: 'cid', now: NOW });
  assert.equal(m.progressRead, 2);
  assert.ok(calls.some((c) => c.path.startsWith('/shows/2/progress/watched')), 'the quiet show gets a progress read');
  assert.deepEqual(m.stalled.map((r) => [r.id, r.next && r.next.number]), [[2, 4]]);
  assert.deepEqual(m.watching.map((r) => [r.id, r.next && r.next.number]), [[1, 3]]);
}
{
  // The endpoint: 'shows' is an action, and a write or disconnect clears the cache.
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  assert.ok(/TV_TRAKT_ACTIONS = \[[^\]]*'shows'/.test(src));
  assert.ok(/action === 'disconnect'\) \{ await unlink\(ctx\); await kv\.del\(SHOWS_CACHE_KEY\)/.test(src), 'disconnect clears the cached shows');
  const writeBranch = src.slice(src.indexOf("const out = await traktWrite"), src.indexOf("const out = await traktWrite") + 300);
  assert.ok(writeBranch.includes('kv.del(SHOWS_CACHE_KEY)'), 'a write clears the cached shows');
}
// ---- Shows tab: the page's helpers -------------------------------------------
{
  assert.equal(T.epCode(1, 5), 'S01E05');
  assert.equal(T.epCode(12, 101), 'S12E101');
  assert.equal(T.plural(1, 'show'), '1 show');
  assert.equal(T.plural(11667, 'episode'), '11,667 episodes');
  assert.equal(T.timeAgo(new Date(NOW - 30000).toISOString(), NOW), 'just now');
  assert.equal(T.timeAgo(new Date(NOW - 3 * 3600000).toISOString(), NOW), '3 hours ago');
  assert.equal(T.timeAgo(new Date(NOW - 3 * 86400000).toISOString(), NOW), '3 days ago');
  assert.equal(T.timeAgo('', NOW), '');
  assert.equal(T.pct(4, 10), 40);
  assert.equal(T.pct(5, 0), 0);
  assert.equal(T.pct(12, 10), 100);
  assert.equal(T.traktUrl({ id: 1, slug: 'breaking-bad' }), 'https://trakt.tv/shows/breaking-bad');
  assert.equal(T.traktUrl({ id: 1, slug: null }), 'https://trakt.tv/shows/1');
  // Central Time, whatever the machine's zone (December: CST, UTC−6).
  const ct = (d, h, m = 0) => Date.UTC(2026, 11, d, h + 6, m);
  const noon = ct(10, 12);
  const g = plain(T.groupByDay([
    { firstAired: new Date(ct(10, 21)).toISOString() },
    { firstAired: new Date(ct(11, 1)).toISOString() },
    { firstAired: new Date(ct(11, 22)).toISOString() },
    { firstAired: new Date(ct(14, 20)).toISOString() },
  ], noon));
  assert.deepEqual(g.map((x) => [x.label, x.items.length]), [['Today', 1], ['Tomorrow', 2], ['Mon, Dec 14', 1]]);
}
{
  // The page is public: Shows loads logged out (no token sent, never a
  // refresh), and every control is logged-in only.
  const at = html.indexOf('function renderAll()');
  const shell = html.slice(at, html.indexOf('\n\t}\n', at));
  assert.ok(!shell.includes('shows = null'), 'logging out keeps the shows');
  assert.ok(/if \(tab === 'shows' && showsState === 'idle' && !shows\) \{ loadShows\(false\)/.test(shell), 'loaded logged out too');
  const load = html.slice(html.indexOf('async function loadShows'), html.indexOf('function poster('));
  assert.ok(!load.includes('if (!isLoggedIn()) return;') && load.includes('token !== showsToken'), 'loads logged out; a stale answer is dropped');
  assert.ok(load.includes("refresh: !!refresh && isLoggedIn()"), 'never asks a refresh logged out');
  assert.ok(html.includes('...(authToken ? { Authorization: `Bearer ${authToken}` } : {})'), 'no token, no header');
  const fn = (name) => html.slice(html.indexOf(`function ${name}(`), html.indexOf(`function ${name}(`) + 200);
  for (const name of ['startButton', 'restoreButton', 'chartActions']) assert.ok(fn(name).includes('if (!isLoggedIn()) return null;'), `${name}: logged in only`);
  assert.ok(html.includes("const actions = !isLoggedIn() ? null : el('div', { class: 'row-actions' }"), 'Watching rows: no ✓ or stop logged out');
  assert.ok(!html.includes("getElementById('h-search').closest('.card').classList.toggle('hidden'"), 'the Search card shows logged out too: its box filters the page');
  assert.ok(html.includes('<button type="submit" id="search-btn">Search Trakt</button>'));
  assert.ok(html.includes("document.getElementById('search-btn').classList.toggle('hidden', !isLoggedIn());"), 'only Trakt search needs a login');
  assert.ok(/async function runSearch\(query\) \{[^}]*if \(!q \|\| !isLoggedIn\(\)\) return;/.test(html), 'Enter logged out searches nothing');
  assert.ok(html.includes("searchInput.addEventListener('input', applyPageFilter);"), 'typing filters every card');
  for (const call of ['byPageQuery(watchingAll)', 'byPageQuery(shows.caughtUp)', 'byPageQuery(upAll)', 'byPageQuery(reviewAll)', 'byPageQuery(chartAll)', 'byPageQuery(shows.watchlist)', 'byPageQuery(cardView.dropped']) assert.ok(html.includes(call), `every card is filtered: ${call}`);
  {
    const { runInNewContext: run } = await import('node:vm');
    const pick = (re) => html.match(re)[1];
    const c = { searchInput: { value: '' }, MyTV: { plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}` } };
    run(`${pick(/\t(const foldName = [^\n]*)/)}\n${pick(/\t(const pageQuery = [^\n]*)/)}\n${pick(/\t(const byPageQuery = [^\n]*)/)}\n${pick(/\t(const countNote = [^\n]*)/)}\n${pick(/\t(const emptyText = [^\n]*)/)}\nthis.f = byPageQuery; this.n = countNote; this.e = emptyText;`, c);
    const rows = [{ title: 'Pokémon Concierge' }, { title: 'Severance' }, { title: 'The Bear' }];
    assert.equal(c.f(rows).length, 3, 'empty box: every show');
    c.searchInput.value = '  pokemon ';
    assert.equal(JSON.stringify(c.f(rows).map((r) => r.title)), '["Pokémon Concierge"]', 'case and accents ignored');
    c.searchInput.value = 'BEAR';
    assert.equal(c.f(rows).length, 1);
    assert.equal(c.n(2, 20), '2 of 20 shows');
    assert.equal(c.n(3, 3), '3 shows');
    assert.equal(c.n(0, 3), '');
    assert.equal(c.e(rows, [], 'Nothing yet.'), 'No show here matches “BEAR”.');
    assert.equal(c.e([], [], 'Nothing yet.'), 'Nothing yet.', 'an empty card keeps its own text');
  }
  const fam = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  assert.ok(fam.includes("const TV_PUBLIC_ACTIONS = ['shows'];") && fam.includes('loggedIn ? await loadShows({ ...ctx, refresh: req.body.refresh === true }) : await publicShows(ctx)'), 'only shows is public, and never a sync');
  assert.ok(/async function handleTvRefresh[\s\S]*?cronAuthorized\(req, process\.env\.GAMETIME_CHECK_SECRET\)[\s\S]*?loadShows\(\{ \.\.\.ctx, refresh: true \}\)/.test(fam), 'tvrefresh: the scheduler rebuilds the model');
}

// ---- The watched button and Undo (tvshows.mjs markWatched / unmarkWatched) ------
{
  assert.deepEqual(validateHistoryIds({ ids: [42] }), { value: { ids: [42] } });
  for (const bad of [{}, { ids: [] }, { ids: [1, 2] }, { ids: ['4'] }, { ids: [0] }, { ids: [1.5] }]) assert.ok(validateHistoryIds(bad).error, JSON.stringify(bad));
}
async function watchSetup({ progress = [], history = [{ id: 777, episode: { season: 1, number: 5 } }], added = 1, writeThrows = false, cache = true } = {}) {
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'acc', refresh_token: 'r', expires_at: NOW + 7 * 86400000 });
  const watched = [
    wshow(1, { title: 'The Bear', aired: 10, eps: range(1, 1, 4, daysAgo(3)) }),
    wshow(2, { title: 'Ended', aired: 3, status: 'ended', eps: range(1, 1, 2, daysAgo(1)) }),
  ];
  const model = buildShowsModel({ watched, index: indexFrom(watched), progress: {
    1: { aired: 10, completed: 4, next_episode: { season: 1, number: 5, title: 'Five' } },
    2: { aired: 3, completed: 2, next_episode: { season: 1, number: 3, title: 'Last' } },
  }, now: NOW });
  if (cache) await kv.set(SHOWS_CACHE_KEY, model);
  let progressReads = 0;
  const { fetchFn, calls } = fakeTrakt({
    '/sync/history': () => { if (writeThrows) throw new Error('The operation was aborted due to timeout'); return [201, { added: { episodes: added }, not_found: { episodes: [] } }]; },
    '/sync/history/remove': (b) => [200, { deleted: { episodes: b.ids[0] === 777 ? 1 : 0 }, not_found: { ids: [] } }],
    '/sync/history/shows/1': () => [200, history],
    '/sync/history/shows/2': () => [200, [{ id: 888, episode: { season: 1, number: 3 } }]],
    '/shows/1/progress/watched': () => [200, progress[Math.min(progressReads++, progress.length - 1)]],
    '/shows/2/progress/watched': () => [200, { aired: 3, completed: 3, next_episode: null }],
    '/sync/watched/shows': () => [200, watched], '/users/hidden/dropped': () => [200, []], '/sync/watchlist/shows': () => [200, []],
    '/sync/history/episodes': () => [200, historyOf(watched)],
  });
  const f = async (url, init) => (url.includes('/calendars/') ? { status: 200, text: async () => '[]', headers: new Map() } : fetchFn(url, init));
  return { kv, calls, model, ctx: { kv, fetchFn: f, clientId: 'cid', now: NOW + 1234, retryMs: 0 }, reads: () => progressReads };
}
const posts = (calls, path) => calls.filter((c) => c.method === 'POST' && c.path === path);
{
  // The ordinary case: the row moves on to the next episode.
  const t = await watchSetup({ progress: [{ aired: 10, completed: 5, next_episode: { season: 1, number: 6, title: 'Six' } }] });
  const r = await markWatched({ ...t.ctx, show: 1, season: 1, number: 5 });
  const sent = posts(t.calls, '/sync/history');
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body, { shows: [{ ids: { trakt: 1 }, seasons: [{ number: 1, episodes: [{ number: 5, watched_at: new Date(Math.floor((NOW + 1234) / 1000) * 1000).toISOString() }] }] }] }, 'one episode, watched now, to the second');
  assert.equal(r.historyId, 777);
  assert.equal(r.behind, false);
  const row = r.model.watching.find((x) => x.id === 1);
  assert.deepEqual(row.next, { season: 1, number: 6, title: 'Six', firstAired: null });
  assert.equal(row.watched, 5);
  assert.equal(r.model.watching[0].id, 1, 'just watched sorts first');
  assert.deepEqual(r.model.history.recent[0], { id: 1, title: 'The Bear', season: 1, number: 5, at: row.lastWatched, historyId: 777, prevLastWatched: t.model.watching.find((x) => x.id === 1).lastWatched });
  assert.equal(r.model.stats.episodesThisYear, t.model.stats.episodesThisYear + 1);
  assert.equal(r.model.history.totalEpisodes, t.model.history.totalEpisodes + 1);
  assert.equal((await t.kv.get(SHOWS_CACHE_KEY)).watching.find((x) => x.id === 1).watched, 5, 'the cache is patched, not dropped');
  assert.ok(!t.calls.some((c) => c.path.startsWith('/sync/watched/shows')), 'no full read');

  // Undo: the one play removed by its history id; the row goes back.
  const t2Calls = t.calls.length;
  const progressBack = [{ aired: 10, completed: 4, next_episode: { season: 1, number: 5, title: 'Five' } }];
  const u = await watchSetup({ progress: progressBack });
  await u.kv.set(SHOWS_CACHE_KEY, await t.kv.get(SHOWS_CACHE_KEY));
  const back = await unmarkWatched({ ...u.ctx, show: 1, season: 1, number: 5, historyId: 777 });
  assert.deepEqual(posts(u.calls, '/sync/history/remove').map((c) => c.body), [{ ids: [777] }], 'removed by history id, never by episode');
  const row2 = back.model.watching.find((x) => x.id === 1);
  assert.equal(row2.watched, 4);
  assert.equal(row2.lastWatched, t.model.watching.find((x) => x.id === 1).lastWatched, 'Undo restores the last watch');
  assert.deepEqual(row2.next, { season: 1, number: 5, title: 'Five', firstAired: null });
  assert.ok(!back.model.history.recent.some((x) => x.historyId === 777));
  assert.equal(back.model.stats.episodesThisYear, t.model.stats.episodesThisYear);
  assert.ok(t2Calls > 0);
  await assert.rejects(unmarkWatched({ ...u.ctx, show: 1, season: 1, number: 5, historyId: 999 }), (e) => e.status === 409, 'nothing to remove');
}
{
  // Trakt's progress still from before the write: read twice, then adjust by one and say so.
  const stale = { aired: 10, completed: 4, next_episode: { season: 1, number: 5 } };
  const t = await watchSetup({ progress: [stale, stale] });
  const r = await markWatched({ ...t.ctx, show: 1, season: 1, number: 5 });
  assert.equal(t.reads(), 2, 'one re-read');
  assert.equal(r.behind, true);
  const row = r.model.watching.find((x) => x.id === 1);
  assert.equal(row.watched, 5);
  assert.equal(row.next, null, 'next unknown rather than guessed');
  // …but a second read that has caught up is used.
  const t2 = await watchSetup({ progress: [stale, { aired: 10, completed: 5, next_episode: { season: 1, number: 6 } }] });
  const r2 = await markWatched({ ...t2.ctx, show: 1, season: 1, number: 5 });
  assert.equal(r2.behind, false);
  assert.equal(r2.model.watching.find((x) => x.id === 1).next.number, 6);
}
{
  // The last episode of an ended show moves it to Finished.
  const t = await watchSetup();
  const r = await markWatched({ ...t.ctx, show: 2, season: 1, number: 3 });
  assert.ok(!r.model.watching.some((x) => x.id === 2));
  assert.equal(r.model.finished[0].id, 2);
  assert.equal(r.model.stats.finished, t.model.stats.finished + 1);
  assert.equal(r.historyId, 888);
}
{
  // No answer: one write only, never retried, and the error says to check first.
  const t = await watchSetup({ writeThrows: true });
  await assert.rejects(markWatched({ ...t.ctx, show: 1, season: 1, number: 5 }), (e) => e.status === 504 && /may or may not/.test(e.message));
  assert.equal(posts(t.calls, '/sync/history').length, 1);
  // Trakt added nothing (unknown episode): an error, cache kept.
  const t2 = await watchSetup({ added: 0 });
  await assert.rejects(markWatched({ ...t2.ctx, show: 1, season: 1, number: 99 }), (e) => e.status === 422);
  assert.ok(await t2.kv.get(SHOWS_CACHE_KEY));
  // A history read that isn't this episode gives no Undo.
  const t3 = await watchSetup({ history: [{ id: 5, episode: { season: 1, number: 2 } }], progress: [{ aired: 10, completed: 5, next_episode: { season: 1, number: 6 } }] });
  assert.equal((await markWatched({ ...t3.ctx, show: 1, season: 1, number: 5 })).historyId, null);
  // Bad input never reaches Trakt.
  const t4 = await watchSetup();
  for (const bad of [{ show: '1', season: 1, number: 5 }, { show: 1, season: -1, number: 5 }, { show: 1, season: 1, number: 2.5 }]) {
    await assert.rejects(markWatched({ ...t4.ctx, ...bad }), (e) => e.status === 400);
  }
  await assert.rejects(unmarkWatched({ ...t4.ctx, show: 1, season: 1, number: 5 }), (e) => e.status === 400, 'Undo needs a history id');
  assert.equal(t4.calls.length, 0);
  // No cached model (expired): rebuilt from Trakt after the write.
  const t5 = await watchSetup({ cache: false, progress: [{ aired: 10, completed: 5, next_episode: { season: 1, number: 6 } }] });
  const r5 = await markWatched({ ...t5.ctx, show: 1, season: 1, number: 5 });
  assert.equal(r5.rebuilt, true);
  assert.ok(t5.calls.some((c) => c.path.startsWith('/sync/watched/shows')));
}
{
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  assert.ok(/TV_TRAKT_ACTIONS = \[[^\]]*'watched', 'unwatched'/.test(src));
  assert.ok(!/TV_TRAKT_ACTIONS = \[[^\]]*'history-remove'/.test(src), 'no raw remove from the page: only Undo, by history id');
  // The page: one write at a time, never retried, locked after an unclear failure.
  const mw = html.slice(html.indexOf('async function markWatched'), html.indexOf('async function unmarkWatched'));
  // No delay: the row moves on at once, and Undo is a link in the status line
  // (as on Discover's −), offered only with a history id to remove by.
  assert.ok(!/UNDO_MS|undoTimer|undoButton|departedRow/.test(html), 'no timed ✗ in the row');
  assert.ok(mw.includes("if (r.historyId) {") && mw.includes("class: 'undo-link', text: 'Undo'") && mw.includes('unmarkWatched(entry)') && mw.includes('statusEl.appendChild(undo)'), 'Undo in the status line');
  assert.ok(mw.indexOf("setStatus(`Marked ${name} watched.") < mw.indexOf('statusEl.appendChild(undo)'), 'the link follows the status it belongs to');
  const um = html.slice(html.indexOf('async function unmarkWatched'), html.indexOf('function plainRow'));
  assert.ok(um.includes('if (watchBusy !== null || !isLoggedIn()) return;'), 'Undo: one write at a time, logged in only');
  const wr = html.slice(html.indexOf('function watchingRow'), html.indexOf('function watchButton'));
  assert.ok(wr.includes("el('div', { class: 'row-actions' }, [row.next ? watchButton(row) : null, stopButton(row)])"), '✓ then stop');
  assert.ok(mw.includes('if (watchBusy !== null || !row.next) return;'));
  assert.equal((mw.match(/postTrakt\(/g) || []).length, 1, 'one write per click');
  assert.ok(mw.includes('lockedShows.add(row.id)'));
}

// ---- Posters from TMDB (tvshows.mjs addPosters) -----------------------------------
function fakeTmdb(answers) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const id = Number(url.match(/\/tv\/(\d+)/)[1]);
    const a = answers[id];
    if (a === 'throw') throw new Error('timeout');
    const [status, body] = a || [404, { status_message: 'not found' }];
    return { status, text: async () => JSON.stringify(body) };
  };
  return { fetchFn, calls };
}
const prow = (id, tmdb, poster = null) => ({ id, slug: `s${id}`, title: `T${id}`, tmdb, poster });
{
  // Bearer for the read access token, api_key for a v3 key; '' remembered for none; failures retried later.
  const kv = fakeKv();
  const model = { watching: [prow(1, 11)], upcoming: [prow(1, 11)], finished: [prow(2, 22, 'https://trakt/p.jpg')], watchlist: [prow(3, 33)], caughtUp: [prow(4, 44)], stalled: [], dropped: [prow(5, null)] };
  const { fetchFn, calls } = fakeTmdb({ 11: [200, { poster_path: '/eleven.jpg' }], 22: [200, { poster_path: '/twenty2.jpg' }], 33: [200, { poster_path: null }], 44: 'throw' });
  const stats = await addPosters(model, { kv, fetchFn, tmdbToken: 'eyJhbGciOiJIUzI1NiJ9.long.token' });
  assert.equal(calls.length, 4, 'each TMDB id once, even when a show is on two cards; none without an id');
  assert.ok(calls.every((c) => c.headers.Authorization === 'Bearer eyJhbGciOiJIUzI1NiJ9.long.token' && !c.url.includes('api_key')));
  assert.equal(model.watching[0].poster, `${TMDB_IMAGE_BASE}/eleven.jpg`);
  assert.equal(model.upcoming[0].poster, `${TMDB_IMAGE_BASE}/eleven.jpg`);
  assert.equal(model.finished[0].poster, `${TMDB_IMAGE_BASE}/twenty2.jpg`, 'TMDB wins over Trakt');
  assert.equal(model.watchlist[0].poster, null, 'TMDB has none: title tile');
  assert.equal(model.caughtUp[0].poster, null, 'a failed lookup leaves it');
  assert.deepEqual(await kv.get(POSTERS_KEY), { 11: '/eleven.jpg', 22: '/twenty2.jpg', 33: '' }, 'the failure is not remembered');
  assert.deepEqual({ ...stats }, { source: 'tmdb', known: 3, fetched: 3, missing: 1, failed: 1 });
  // The next load asks TMDB only for what it doesn't know yet.
  const again = fakeTmdb({ 44: [200, { poster_path: '/forty4.jpg' }] });
  const model2 = { watching: [prow(1, 11)], caughtUp: [prow(4, 44)], watchlist: [prow(3, 33)] };
  await addPosters(model2, { kv, fetchFn: again.fetchFn, tmdbToken: 'eyJx' });
  assert.deepEqual(again.calls.map((c) => c.url.match(/\/tv\/(\d+)/)[1]), ['44']);
  assert.equal(model2.watching[0].poster, `${TMDB_IMAGE_BASE}/eleven.jpg`);
  // A v3 API key goes in the query string.
  const v3 = fakeTmdb({ 7: [200, { poster_path: '/s.jpg' }] });
  await addPosters({ watching: [prow(7, 7)] }, { kv: fakeKv(), fetchFn: v3.fetchFn, tmdbToken: '0123456789abcdef0123456789abcdef' });
  assert.ok(v3.calls[0].url.endsWith('/3/tv/7?api_key=0123456789abcdef0123456789abcdef') && !v3.calls[0].headers.Authorization);
  // A poster path is only ever a plain file name.
  const odd = fakeTmdb({ 8: [200, { poster_path: '//evil.example/x.jpg' }] });
  const m8 = { watching: [prow(8, 8)] };
  await addPosters(m8, { kv: fakeKv(), fetchFn: odd.fetchFn, tmdbToken: 'eyJx' });
  assert.equal(m8.watching[0].poster, null);
  // No token: nothing asked, Trakt's poster kept.
  const none = fakeTmdb({});
  const m9 = { finished: [prow(9, 9, 'https://trakt/p.jpg')] };
  assert.equal((await addPosters(m9, { kv: fakeKv(), fetchFn: none.fetchFn, tmdbToken: null })).source, 'trakt');
  assert.equal(none.calls.length, 0);
  assert.equal(m9.finished[0].poster, 'https://trakt/p.jpg');
}
{
  // Network logos ride the same TMDB answer: the first network with a logo,
  // kept per show; a show whose poster was cached before logos is asked once more.
  const kv = fakeKv();
  await kv.set(POSTERS_KEY, { 11: '/eleven.jpg' }); // cached before logos existed
  const model = { watching: [prow(1, 11)], finished: [prow(2, 22)], watchlist: [prow(3, 33)], dropped: [prow(4, 44)] };
  const { fetchFn, calls } = fakeTmdb({
    11: [200, { poster_path: '/eleven.jpg', networks: [{ id: 49, name: 'HBO', logo_path: '/hbo.png' }] }],
    22: [200, { poster_path: '/t.jpg', networks: [{ id: 1, name: 'No logo', logo_path: null }, { id: 2, name: 'Apple TV', logo_path: '/apple.svg' }] }],
    33: [200, { poster_path: '/x.jpg', networks: [{ id: 3, name: 'Odd', logo_path: '//evil.example/l.png' }] }],
    44: [200, { poster_path: '/y.jpg' }],
  });
  await addPosters(model, { kv, fetchFn, tmdbToken: 'eyJx' });
  assert.equal(calls.length, 4, 'the poster-only show is asked again for its logo');
  assert.deepEqual([model.watching[0].networkLogo, model.watching[0].networkName], [`${TMDB_LOGO_BASE}/hbo.png`, 'HBO']);
  assert.deepEqual([model.finished[0].networkLogo, model.finished[0].networkName], [`${TMDB_LOGO_BASE}/apple.svg`, 'Apple TV'], 'the first network with a logo');
  assert.equal(model.watchlist[0].networkLogo, undefined, 'a logo path is only ever a plain file name');
  assert.equal(model.dropped[0].networkLogo, undefined, 'no networks: no logo');
  assert.deepEqual(await kv.get(NETWORK_LOGOS_KEY), { 11: { n: 'HBO', l: '/hbo.png' }, 22: { n: 'Apple TV', l: '/apple.svg' }, 33: '', 44: '' });
  // Known now: the next load asks TMDB for nothing, and still sets the logos.
  const again = fakeTmdb({});
  const m2 = { watching: [prow(1, 11)], watchlist: [prow(3, 33)] };
  await addPosters(m2, { kv, fetchFn: again.fetchFn, tmdbToken: 'eyJx' });
  assert.equal(again.calls.length, 0);
  assert.equal(m2.watching[0].networkLogo, `${TMDB_LOGO_BASE}/hbo.png`);
  // The page draws it beside the title.
  assert.ok(html.includes("el('img', { class: 'net-logo', src: row.networkLogo"));
}
{
  // At most MAX_POSTER_FETCH a load, Watching first.
  const finished = Array.from({ length: MAX_POSTER_FETCH + 20 }, (_, i) => prow(100 + i, 1000 + i));
  const answers = {}; for (let i = 0; i < MAX_POSTER_FETCH + 21; i++) answers[1000 + i] = [200, { poster_path: `/${i}.jpg` }];
  answers[5] = [200, { poster_path: '/w.jpg' }];
  const { fetchFn, calls } = fakeTmdb(answers);
  const model = { finished, watching: [prow(1, 5)] };
  const stats = await addPosters(model, { kv: fakeKv(), fetchFn, tmdbToken: 'eyJx' });
  assert.equal(calls.length, MAX_POSTER_FETCH);
  assert.equal(model.watching[0].poster, `${TMDB_IMAGE_BASE}/w.jpg`, 'Watching is fetched first');
  assert.equal(stats.missing, 21);
}
{
  // The endpoint hands the optional token on; loadShows and the rebuild paths use it.
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  assert.ok(src.includes("tmdbToken: (process.env.TMDB_API_TOKEN || '').trim() || null"));
  const lib = readFileSync(new URL('../api/_lib/tvshows.mjs', import.meta.url), 'utf8');
  const rebuilds = lib.match(/await loadShows\(\{[^}]*\}\)/g) || [];
  assert.ok(rebuilds.length >= 4, 'rebuild paths: watched, unwatched, watchlist, restore');
  for (const call of rebuilds) assert.equal(call, 'await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now })', 'every rebuild passes the token');
  assert.ok(lib.includes('model.posters = await addPosters(model, { kv, fetchFn, tmdbToken });'));
}

// ---- The history index (Trakt's watched list lost its seasons: probe-trakt RUN 3) ----
const play = (id, show, season, number, at, title = `Show ${show}`) => ({ id, watched_at: at, action: 'watch', show: { title, ids: { trakt: show } }, episode: { season, number } });
{
  const idx = emptyIndex();
  assert.equal(indexPlays(idx, [play(1, 10, 1, 1, '2020-01-01T10:00:00.000Z'), play(2, 10, 1, 1, '2021-01-01T10:00:00.000Z'), play(3, 10, 0, 1, '2021-01-01T10:00:00.000Z'), { id: 4, watched_at: 'x', movie: {} }]), 3, 'a movie or malformed item is skipped');
  assert.deepEqual(idx.shows[10].e, { '1.1': 2, '0.1': 1 }, 'a rewatch is a second play of the same episode');
  assert.deepEqual(idx.perDay, { '2020-01-01': 1, '2021-01-01': 2 });
  assert.equal(idx.total, 3);
  assert.equal(idx.newestAt, '2021-01-01T10:00:00.000Z');
  assert.deepEqual([...idx.newestIds].sort(), [2, 3]);
  // An incremental read starts at newestAt (inclusive): plays already counted there are skipped.
  assert.equal(indexPlays(idx, [play(2, 10, 1, 1, '2021-01-01T10:00:00.000Z'), play(5, 10, 1, 2, '2021-01-01T10:00:00.000Z'), play(6, 10, 1, 3, '2022-01-01T10:00:00.000Z')]), 2);
  assert.equal(idx.total, 5);
  assert.deepEqual(idx.newestIds, [6]);
  // The model: counts are distinct regular episodes; History counts plays.
  const watchedList = [{ last_watched_at: '2022-01-01T10:00:00.000Z', show: { title: 'Show 10', ids: { trakt: 10 }, status: 'ended', aired_episodes: 3 } }];
  const m = buildShowsModel({ watched: watchedList, index: idx, now: NOW });
  assert.equal(m.finished[0].watched, 3, 'S01E01–03 watched (a rewatch and a special don\'t add)');
  assert.deepEqual(m.history.perYear, [{ year: 2020, episodes: 1 }, { year: 2021, episodes: 3 }, { year: 2022, episodes: 1 }]);
  assert.equal(m.history.totalEpisodes, 5);
  assert.equal(m.history.recent[0].historyId, 6);
  // Undo takes one play out.
  assert.equal(unindexPlay(idx, 6), true);
  assert.equal(idx.total, 4);
  assert.equal(idx.shows[10].e['1.3'], undefined);
  assert.equal(idx.perDay['2022-01-01'], undefined);
  assert.equal(unindexPlay(idx, 999), false);
}
{
  // syncHistoryIndex: built from every page once, then only what's new; rebuilt when the totals disagree.
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'acc', refresh_token: 'r', expires_at: NOW + 7 * 86400000 });
  let plays = Array.from({ length: 600 }, (_, i) => play(i + 1, 1 + (i % 7), 1, i + 1, new Date(Date.UTC(2020, 0, 1) + i * 3600000).toISOString()));
  const { fetchFn, calls } = fakeTrakt({
    '/sync/history/episodes': (b, c) => {
      const q = new URLSearchParams(c[c.length - 1].path.split('?')[1]);
      const since = q.get('start_at');
      const list = plays.filter((p) => !since || p.watched_at >= since).sort((a, b2) => b2.watched_at.localeCompare(a.watched_at));
      const page = Number(q.get('page')), limit = Number(q.get('limit'));
      return [200, list.slice((page - 1) * limit, page * limit), { 'x-pagination-page-count': String(Math.max(1, Math.ceil(list.length / limit))), 'x-pagination-item-count': String(list.length) }];
    },
  });
  const ctx = { kv, fetchFn, clientId: 'cid', now: NOW };
  const r1 = await syncHistoryIndex(ctx);
  assert.equal(r1.rebuilt, true);
  assert.equal(r1.index.total, 600);
  assert.equal(calls.filter((c) => c.path.startsWith('/sync/history/episodes')).length, 3, '600 plays = 3 pages of 250');
  assert.ok(calls.every((c) => /limit=250/.test(c.path)));
  // Nothing new: one incremental page and one count, no rebuild.
  let before = calls.length;
  const r2 = await syncHistoryIndex(ctx);
  assert.equal(r2.rebuilt, false);
  assert.equal(r2.index.total, 600);
  assert.equal(calls.length - before, 2);
  assert.ok(calls[before].path.includes('start_at='));
  // A new play arrives: picked up incrementally.
  plays = [...plays, play(601, 3, 2, 1, '2026-12-10T20:00:00.000Z')];
  before = calls.length;
  const r3 = await syncHistoryIndex(ctx);
  assert.equal(r3.rebuilt, false);
  assert.equal(r3.index.total, 601);
  assert.equal(r3.index.shows[3].e['2.1'], 1);
  // A play removed on trakt.tv: totals disagree, so the index is rebuilt whole.
  plays = plays.filter((p) => p.id !== 10);
  const r4 = await syncHistoryIndex(ctx);
  assert.equal(r4.rebuilt, true);
  assert.equal(r4.index.total, 600);
  assert.equal((await kv.get(HISTORY_KEY)).total, 600, 'saved');
}
{
  // Undo also takes the play out of the index, so the next load needn't rebuild.
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'acc', refresh_token: 'r', expires_at: NOW + 7 * 86400000 });
  const idx = emptyIndex();
  indexPlays(idx, [play(1, 1, 1, 1, '2026-12-01T10:00:00.000Z'), play(777, 1, 1, 2, '2026-12-10T10:00:00.000Z')]);
  await kv.set(HISTORY_KEY, idx);
  const watchedList = [{ last_watched_at: '2026-12-10T10:00:00.000Z', show: { title: 'Show 1', ids: { trakt: 1 }, status: 'returning series', aired_episodes: 5 } }];
  await kv.set(SHOWS_CACHE_KEY, buildShowsModel({ watched: watchedList, index: idx, now: NOW }));
  const { fetchFn } = fakeTrakt({
    '/sync/history/remove': () => [200, { deleted: { episodes: 1 } }],
    '/shows/1/progress/watched': () => [200, { aired: 5, completed: 1, next_episode: { season: 1, number: 2 } }],
  });
  await unmarkWatched({ kv, fetchFn, clientId: 'cid', now: NOW, retryMs: 0, show: 1, season: 1, number: 2, historyId: 777 });
  const after = await kv.get(HISTORY_KEY);
  assert.equal(after.total, 1);
  assert.deepEqual(after.shows[1].e, { '1.1': 1 });
}
{
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  assert.ok(src.includes('export const config = { maxDuration: 60 };'), 'room for the one-time history rebuild');
  const lib = readFileSync(new URL('../api/_lib/tvshows.mjs', import.meta.url), 'utf8');
  assert.ok(!/item\.seasons|\.seasons \|\| \[\]/.test(lib), 'nothing reads the watched list\'s seasons any more');
}

// ---- Airing soon: five shows a page ------------------------------------------------
{
  const ct = (d, h, m = 0) => Date.UTC(2026, 11, d, h + 6, m);   // CST, UTC−6
  const now = ct(10, 15);                                          // Thu Dec 10, 3pm CT
  const at = (d, h, id = d * 100 + h, number = 1, season = 1) => ({ id, season, number, firstAired: new Date(ct(d, h)).toISOString() });
  const items = [at(10, 1), at(10, 21), at(12, 23), at(13, 0), at(15, 20), at(23, 20), at(24, 2)];
  assert.equal(plain(T.airings(items, now)).length, 6, 'today (aired or not) through the 14th day, no gaps for empty days');
  // A show's episodes on one day are one entry; the same show another day, or another show, is its own.
  const batch = plain(T.airings([at(14, 2, 7, 1, 2), at(14, 2, 8, 4), at(14, 2, 7, 2, 2), at(14, 2, 7, 3, 2), at(15, 2, 7, 4, 2)], now));
  assert.deepEqual(batch.map((x) => [x.id, x.number, x.count, T.epRange(x)]), [[7, 1, 3, 'S02E01–E03'], [8, 4, 1, 'S01E04'], [7, 4, 1, 'S02E04']]);
  assert.ok(html.includes('id="upcoming-pager"') && /PAGE_SIZE = \{[^}]*upcoming: 5/.test(html), 'five a page');
  assert.ok(html.includes("MyTV.groupByDay(pageOf('upcoming', upList), now)"), 'paged, then headed by day');
  // Last night's airings (the calendar starts a UTC day early) are never shown as "Airing soon".
  const lastNight = [{ firstAired: new Date(ct(9, 21)).toISOString() }, { firstAired: new Date(ct(9, 23, 59)).toISOString() }, ...items];
  // CT, not the device's zone: 11:30pm CT on the 23rd (the last day) is 05:30 UTC on the 24th, and still in.
  assert.equal(plain(T.airings([{ id: 1, firstAired: new Date(ct(23, 23, 30)).toISOString() }], now)).length, 1);
  assert.equal(T.ctTime(new Date(ct(10, 20)).toISOString()), '8:00 PM CT');
  assert.equal(T.ctDay(ct(31, 23)), '2026-12-31');
  assert.equal(T.ctYear(Date.UTC(2027, 0, 1, 3)), 2026, 'New Year in UTC is still 2026 in CT');
  assert.equal(T.TIME_ZONE, 'America/Chicago');
  assert.ok(!/getFullYear\(\)|getMonth\(\)|getDate\(\)/.test(html.slice(html.indexOf('<script id="mytv-logic">'))), 'no device-zone date parts anywhere in the page\'s script');
  assert.equal(plain(T.airings(lastNight, now)).length, 6, 'Dec 9 is gone on Dec 10');
  assert.ok(!plain(T.groupByDay(plain(T.airings(lastNight, now)), now)).some((g) => g.label.includes('Dec 9')));
}

// ---- Search and add (tvshows.mjs searchShows / addToWatchlist) -------------------------
{
  assert.equal(validSearchQuery('  the   bear '), 'the bear');
  for (const bad of ['', '   ', 5, null, 'x'.repeat(101)]) assert.equal(validSearchQuery(bad), null);
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'acc', refresh_token: 'r', expires_at: NOW + 7 * 86400000 });
  const { fetchFn, calls } = fakeTrakt({
    '/search/show': () => [200, [
      { type: 'show', score: 1, show: { title: 'The Bear', year: 2022, ids: { trakt: 1, slug: 'the-bear', tmdb: 136315 }, status: 'returning series', aired_episodes: 38, network: 'FX', country: 'us', overview: 'A chef…' } },
      { type: 'show', score: 0.5, show: { title: 'No id' } },
    ]],
  });
  const r = await searchShows({ kv, fetchFn, clientId: 'cid', tmdbToken: null, query: ' the  bear ', now: NOW });
  assert.equal(r.query, 'the bear');
  assert.equal(calls[0].path, '/search/show?query=the%20bear&extended=full&limit=10', 'the query is encoded into an allowlisted read');
  assert.deepEqual(plain(r.results), [{ id: 1, slug: 'the-bear', title: 'The Bear', year: 2022, poster: null, tmdb: 136315, country: 'us', status: 'returning series', aired: 38, network: 'FX', overview: 'A chef…' }], 'a result without an id is dropped');
  await assert.rejects(searchShows({ kv, fetchFn, clientId: 'cid', query: '', now: NOW }), (e) => e.status === 400);
  // An odd query can't step outside /search/.
  await searchShows({ kv, fetchFn, clientId: 'cid', query: '../sync/history #x', now: NOW });
  assert.ok(calls[calls.length - 1].path.startsWith('/search/show?query=%2E%2E%2Fsync%2Fhistory%20%23x&'));
}
{
  // + Watchlist: one write, the cached Watchlist card patched (not rebuilt).
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'acc', refresh_token: 'r', expires_at: NOW + 7 * 86400000 });
  const model = buildShowsModel({ watched: [], watchlist: [{ listed_at: daysAgo(3), show: { title: 'Old', ids: { trakt: 9 } } }], now: NOW });
  await kv.set(SHOWS_CACHE_KEY, model);
  const { fetchFn, calls } = fakeTrakt({
    '/sync/watchlist': () => [201, { added: { shows: 1 }, existing: { shows: 0 }, not_found: { shows: [] } }],
    '/shows/5': () => [200, { title: 'New One', year: 2025, ids: { trakt: 5, slug: 'new-one' }, status: 'returning series' }],
  });
  const r = await addToWatchlist({ kv, fetchFn, clientId: 'cid', show: 5, now: NOW });
  assert.equal(r.added, true);
  assert.deepEqual(r.model.watchlist.map((x) => x.title), ['New One', 'Old'], 'newest first');
  assert.equal(r.model.stats.watchlist, 2);
  assert.deepEqual(calls.filter((c) => c.method === 'POST').map((c) => c.body), [{ shows: [{ ids: { trakt: 5 } }] }]);
  assert.equal((await kv.get(SHOWS_CACHE_KEY)).watchlist.length, 2);
  // Already there: no second row.
  const again = fakeTrakt({ '/sync/watchlist': () => [201, { added: { shows: 0 }, existing: { shows: 1 } }] });
  const r2 = await addToWatchlist({ kv, fetchFn: again.fetchFn, clientId: 'cid', show: 5, now: NOW });
  assert.equal(r2.added, false);
  assert.equal(r2.model.watchlist.length, 2);
  await assert.rejects(addToWatchlist({ kv, fetchFn, clientId: 'cid', show: '5', now: NOW }), (e) => e.status === 400);
  const unknown = fakeTrakt({ '/sync/watchlist': () => [201, { added: { shows: 0 }, existing: { shows: 0 }, not_found: { shows: [{ ids: { trakt: 7 } }] } }] });
  await assert.rejects(addToWatchlist({ kv, fetchFn: unknown.fetchFn, clientId: 'cid', show: 7, now: NOW }), (e) => e.status === 422);
}
{
  // ✓ S01E01 on a show the model doesn't hold: rebuilt, so it lands on its card.
  const t = await watchSetup({ progress: [{ aired: 10, completed: 1, next_episode: { season: 1, number: 2 } }] });
  const before = t.calls.length;
  const r = await markWatched({ ...t.ctx, show: 4242, season: 1, number: 1 }).catch((e) => e);
  assert.equal(r.rebuilt, true);
  assert.ok(t.calls.slice(before).some((c) => c.path.startsWith('/sync/watched/shows')), 'a full read, not a patch');
}
{
  // The page: where a result already is, and what it offers.
  const m = { watching: [{ id: 1 }], stalled: [], caughtUp: [], finished: [{ id: 2 }], dropped: [{ id: 3 }], watchlist: [{ id: 4 }] };
  assert.deepEqual(plain(T.libraryState(m, 1)), { list: 'watching', label: 'Watching' });
  assert.equal(T.libraryState(m, 2).label, 'Finished');
  assert.equal(T.libraryState(m, 3).label, 'Did not finish');
  assert.equal(T.libraryState(m, 4).label, 'Want to watch');
  assert.equal(T.libraryState(m, 5), null);
  assert.equal(T.libraryState(null, 1), null);
  const rr = html.slice(html.indexOf('function resultRow'), html.indexOf('function renderSearch'));
  assert.ok(rr.includes("if (!state || state.list === 'watchlist')"), 'only a show not started yet can be started or listed');
  assert.ok(rr.includes('markWatched({ ...row, next: { season: 1, number: 1, title: null } })'), '✓ S01E01 is the watched button (one write, its Undo)');
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  assert.ok(/TV_TRAKT_ACTIONS = \[[^\]]*'search', 'watchlist'/.test(src));
}

// ---- Restore (tvshows.mjs restoreShow) ----
// watchSetup's Trakt plus the writes these send; `writes` answers each POST by path.
async function moveSetup(writes, opts) {
  const t = await watchSetup(opts);
  const extra = fakeTrakt(writes);
  const fetchFn = (url, init) => (init.method === 'POST' && writes[url.replace('https://api.trakt.tv', '').split('?')[0]] ? extra.fetchFn(url, init) : t.ctx.fetchFn(url, init));
  return { ...t, ctx: { ...t.ctx, fetchFn }, writes: extra.calls };
}
const rebuiltIn = (calls, from) => calls.slice(from).some((c) => c.path.startsWith('/sync/watched/shows'));
{
  // Restore a watched show: un-hidden, then rebuilt; it doesn't go on the watchlist.
  const t = await moveSetup({ '/users/hidden/dropped/remove': () => [200, { deleted: { shows: 1 }, not_found: { shows: [] } }], '/sync/watchlist': () => [201, { added: { shows: 1 } }] });
  const m = await t.kv.get(SHOWS_CACHE_KEY);
  m.dropped.push(m.watching.shift());
  await t.kv.set(SHOWS_CACHE_KEY, m);
  const before = t.calls.length;
  const r = await restoreShow({ ...t.ctx, show: 1 });
  assert.deepEqual(t.writes.map((c) => [c.path, c.body]), [['/users/hidden/dropped/remove', { shows: [{ ids: { trakt: 1 } }] }]]);
  assert.equal(r.toWatchlist, false);
  assert.ok(rebuiltIn(t.calls, before), 'rebuilt: it needs its progress and calendar back');
  assert.ok(r.model.watching.some((x) => x.id === 1));
  // Never watched (a Television Time archive): back on the watchlist.
  const u = await moveSetup({ '/users/hidden/dropped/remove': () => [200, { deleted: { shows: 1 } }], '/sync/watchlist': () => [201, { added: { shows: 1 } }] });
  const m2 = await u.kv.get(SHOWS_CACHE_KEY);
  m2.dropped.push({ id: 50, title: 'Archived', watched: 0, aired: 0, status: null, lastWatched: null });
  await u.kv.set(SHOWS_CACHE_KEY, m2);
  const r2 = await restoreShow({ ...u.ctx, show: 50 });
  assert.deepEqual(u.writes.map((c) => c.path), ['/users/hidden/dropped/remove', '/sync/watchlist']);
  assert.equal(r2.toWatchlist, true);
  // No cache: Trakt's history decides (none → watchlist).
  const v = await moveSetup({ '/users/hidden/dropped/remove': () => [200, { deleted: { shows: 1 } }], '/sync/watchlist': () => [201, { added: { shows: 1 } }] }, { cache: false });
  const vf = v.ctx.fetchFn;
  v.ctx.fetchFn = (url, init) => (url.includes('/sync/history/shows/51') ? Promise.resolve({ status: 200, text: async () => '[]', headers: new Map() }) : vf(url, init));
  assert.equal((await restoreShow({ ...v.ctx, show: 51 })).toWatchlist, true);
}
{
  // A ✓ on a show that's on the watchlist takes it off (`unlist`); its ✗ puts it back (`relist`).
  const t = await moveSetup({ '/sync/watchlist/remove': () => [200, { deleted: { shows: 1 } }], '/sync/watchlist': () => [201, { added: { shows: 1 } }] },
    { progress: [{ aired: 10, completed: 5, next_episode: { season: 1, number: 6, title: 'Six' } }] });
  const m = await t.kv.get(SHOWS_CACHE_KEY);
  m.watchlist = [{ id: 1, title: 'The Bear' }, { id: 9, title: 'Other' }];
  await t.kv.set(SHOWS_CACHE_KEY, m);
  const r = await markWatched({ ...t.ctx, show: 1, season: 1, number: 5, unlist: true });
  assert.equal(r.unlisted, true);
  assert.deepEqual(t.writes.map((c) => [c.path, c.body]), [['/sync/watchlist/remove', { shows: [{ ids: { trakt: 1 } }] }]]);
  assert.deepEqual(r.model.watchlist.map((x) => x.id), [9], 'gone from the cached Watchlist card');
  assert.equal(posts(t.calls, '/sync/history').length, 1, 'the play itself sent once');
  const u = await unmarkWatched({ ...t.ctx, show: 1, season: 1, number: 5, historyId: 777, relist: true });
  assert.equal(u.relisted, true);
  assert.equal(u.rebuilt, true);
  assert.deepEqual(t.writes.map((c) => c.path), ['/sync/watchlist/remove', '/sync/watchlist']);
  // A show not on the watchlist: no watchlist write.
  const plainT = await moveSetup({ '/sync/watchlist/remove': () => [200, {}] }, { progress: [{ aired: 10, completed: 5, next_episode: { season: 1, number: 6 } }] });
  const r3 = await markWatched({ ...plainT.ctx, show: 1, season: 1, number: 5 });
  assert.equal(r3.unlisted, false);
  assert.equal(plainT.writes.length, 0);
  // A failed removal still reports the play (it was recorded).
  const fail = await moveSetup({ '/sync/watchlist/remove': () => [500, null] }, { progress: [{ aired: 10, completed: 5, next_episode: { season: 1, number: 6 } }] });
  const r4 = await markWatched({ ...fail.ctx, show: 1, season: 1, number: 5, unlist: true });
  assert.equal(r4.unlisted, false);
  assert.ok(r4.historyId);
  // The endpoint passes only a literal true; the page decides by the Watchlist card.
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  assert.ok(src.includes('unlist: req.body.unlist === true') && src.includes('relist: req.body.relist === true'));
  const mw = html.slice(html.indexOf('async function markWatched'), html.indexOf('async function unmarkWatched'));
  assert.ok(mw.includes('const unlist = !!(shows && shows.watchlist && shows.watchlist.some((r) => r.id === row.id));'));
  assert.ok(mw.includes('...ep, unlist });') && mw.includes('relist: !!r.unlisted'));
}
{
  // One-off cleanup: every watchlist show with a play leaves it; dry run only lists.
  const listed = [{ listed_at: daysAgo(40), show: { title: 'The Bear', ids: { trakt: 1 }, aired_episodes: 10 } }, { listed_at: daysAgo(5), show: { title: 'Unstarted', ids: { trakt: 9 }, aired_episodes: 4 } }];
  let removed = false;
  const t = await moveSetup({ '/sync/watchlist/remove': (b) => { removed = true; return [200, { deleted: { shows: b.shows.length }, not_found: { shows: [] } }]; } });
  const f = t.ctx.fetchFn;
  const fetchFn = (url, init) => (init.method !== 'POST' && url.includes('/sync/watchlist/shows')
    ? Promise.resolve({ status: 200, text: async () => JSON.stringify(removed ? listed.slice(1) : listed), headers: new Map() }) : f(url, init));
  const dry = await clearStartedFromWatchlist({ ...t.ctx, fetchFn });
  assert.equal(dry.dryRun, true, 'a dry run by default');
  assert.deepEqual(plain(dry.started), [{ id: 1, title: 'The Bear', list: 'watching' }]);
  assert.equal(t.writes.length, 0, 'a dry run writes nothing');
  const real = await clearStartedFromWatchlist({ ...t.ctx, fetchFn, dryRun: false });
  assert.deepEqual(t.writes.map((c) => [c.path, c.body]), [['/sync/watchlist/remove', { shows: [{ ids: { trakt: 1 } }] }]], 'one write, started shows only');
  assert.equal(real.deleted, 1);
  assert.equal(real.watchlistAfter, 1, 'rebuilt from Trakt afterwards');
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  assert.ok(src.includes('dryRun: req.body.dryRun !== false'), 'the endpoint only writes on a literal false');
  const wf = readFileSync(new URL('../.github/workflows/clear-watchlist-started.yml', import.meta.url), 'utf8');
  assert.ok(!/schedule:/.test(wf) && /workflow_dispatch:/.test(wf), 'manual only');
}
{
  // Only the import's writes are raw; the new ones go through tvshows.mjs.
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  const actions = src.match(/TV_TRAKT_ACTIONS = \[([^\]]*)\]/)[1];
  assert.ok(actions.includes("'restore-show'"));
  for (const raw of ['undrop', 'history-remove', 'watchlist-remove']) assert.ok(!actions.includes(`'${raw}'`), `${raw} is not callable raw`);
  // The page: Restore on Dropped rows, stop only on Watching rows, no Start button (tried and removed).
  assert.ok(html.includes("fillPaged('dropped', droppedRows, (r) => plainRow(r, now, '', restoreButton(r), [starsLine(r, 'dropped', true)]));"));
  assert.ok(/fillPaged\('watchlist', watchlistRows, \(r\) => plainRow\(r, now, .*, .*\[startButton\(r\), unlistButton\(r\)\].*\)\);/.test(html), 'Start on Want to watch rows');
  assert.ok(actions.includes("'start-show'"));
  assert.ok(actions.includes("'watchlist-off'") && html.includes("action: 'watchlist-off'"), 'Want to watch can be taken off');
  assert.equal((html.match(/[ (]stopButton\(\w+\)[\],)]/g) || []).length, 1, 'the stop button is on Watching only');
  assert.ok(actions.includes("'drop-show'"));
  const sb = html.slice(html.indexOf('function stopButton'), html.indexOf('async function dropShow'));
  assert.ok(sb.includes("btn.addEventListener('click', () => dropShow(row));") && !sb.includes('confirm('), 'no confirm (tried and removed at the manager\'s request)');
  const ds = html.slice(html.indexOf('async function dropShow'), html.indexOf('async function dropShow') + 900);
  assert.ok(ds.includes('if (watchBusy !== null) return;'), 'one write at a time');
  assert.equal((ds.match(/postTrakt\(/g) || []).length, 1);
  const mv = html.slice(html.indexOf('async function restoreShow'), html.indexOf('async function restoreShow') + 1200);
  assert.ok(mv.includes('if (watchBusy !== null) return;'), 'one write at a time');
  assert.equal((mv.match(/postTrakt\(/g) || []).length, 1);
  // Watchlist rows now carry an episode count but no watched count: the row
  // text must not read row.watched (it threw, blanking every card below).
  assert.ok(html.includes("row.watched == null ? MyTV.plural(row.aired, 'episode')"));
}

// ---- Airing soon's dates, server side ---------------------------------------------
{
  // The calendar is read from the UTC day before, for 16 days.
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'acc', refresh_token: 'r', expires_at: NOW + 7 * 86400000 });
  const { fetchFn, calls } = fakeTrakt({ '/sync/watched/shows': () => [200, []], '/users/hidden/dropped': () => [200, []], '/sync/watchlist/shows': () => [200, []], '/sync/history/episodes': () => [200, []] });
  const f = async (url, init) => (url.includes('/calendars/') ? (calls.push({ path: url.replace('https://api.trakt.tv', '') }), { status: 200, text: async () => '[]', headers: new Map() }) : fetchFn(url, init));
  await loadShows({ kv, fetchFn: f, clientId: 'cid', now: Date.parse('2026-12-10T05:00:00Z') });
  assert.ok(calls.some((c) => c.path === '/calendars/my/shows/2026-12-09/16?extended=full,images'), calls.map((c) => c.path).join(' '));
  // A patched model keeps its first expiry, and an expired one isn't re-saved.
  const t = await watchSetup({ progress: [{ aired: 10, completed: 5, next_episode: { season: 1, number: 6 } }] });
  const built = Date.parse((await t.kv.get(SHOWS_CACHE_KEY)).builtAt);
  await markWatched({ ...t.ctx, now: built + 4 * 60000, show: 1, season: 1, number: 5 });
  assert.equal(t.kv.ttls.get(SHOWS_CACHE_KEY), 6 * 60, '10 minutes from when it was built, not from the ✓');
  const t2 = await watchSetup({ progress: [{ aired: 10, completed: 5, next_episode: { season: 1, number: 6 } }] });
  const built2 = Date.parse((await t2.kv.get(SHOWS_CACHE_KEY)).builtAt);
  await markWatched({ ...t2.ctx, now: built2 + 11 * 60000, show: 1, season: 1, number: 5 });
  assert.equal(await t2.kv.get(SHOWS_CACHE_KEY), null, 'past its time: dropped, so the next load reads Trakt afresh');
}

// ---- History in Central Time -------------------------------------------------------
{
  assert.equal(ctDay('2021-01-01T03:00:00.000Z'), '2020-12-31', '9pm CT on New Year\'s Eve');
  assert.equal(ctDay('2026-07-04T04:30:00.000Z'), '2026-07-03', 'CDT in summer (UTC−5)');
  const idx = emptyIndex();
  indexPlays(idx, [play(1, 10, 1, 1, '2021-01-01T03:00:00.000Z'), play(2, 10, 1, 2, '2021-01-01T07:00:00.000Z')]);
  assert.deepEqual(idx.perDay, { '2020-12-31': 1, '2021-01-01': 1 });
  const m = buildShowsModel({ watched: [], index: idx, now: Date.parse('2027-01-01T03:00:00Z') });
  assert.deepEqual(m.history.perYear, [{ year: 2020, episodes: 1 }, { year: 2021, episodes: 1 }]);
  assert.equal(m.stats.episodesThisYear, 0, 'still 2026 in CT, which has none here');
  unindexPlay(idx, 1);
  assert.deepEqual(idx.perDay, { '2021-01-01': 1 }, 'Undo takes it off the same CT day');
}
{
  // An index from before (UTC days) is rebuilt, not reused.
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'acc', refresh_token: 'r', expires_at: NOW + 7 * 86400000 });
  await kv.set(HISTORY_KEY, { v: 1, total: 1, newestAt: '2021-01-01T03:00:00.000Z', newestIds: [1], shows: {}, perDay: { '2021-01-01': 1 }, recent: [] });
  const { fetchFn } = fakeTrakt({ '/sync/history/episodes': () => [200, [play(1, 10, 1, 1, '2021-01-01T03:00:00.000Z')], { 'x-pagination-page-count': '1', 'x-pagination-item-count': '1' }] });
  const r = await syncHistoryIndex({ kv, fetchFn, clientId: 'cid', now: NOW });
  assert.equal(r.rebuilt, true);
  assert.deepEqual(r.index.perDay, { '2020-12-31': 1 });
}

// Each total at the top scrolls to its card by the card's heading id: a renamed
// heading id would leave its total doing nothing, with no error.
{
	const m = html.match(/\[\[\(s\.watching \|\| 0\) \+ shows\.stalled\.length, 'Watching', '([\w-]+)'\], \[finishedThisYear, 'Finished this year', '([\w-]+)'\], \[s\.finished, 'Finished', '([\w-]+)'\], \[s\.watchlist, 'Want to watch', '([\w-]+)'\]\]/);
	assert.ok(m, 'the four totals each name a target heading');
	assert.deepEqual(m.slice(1), ['h-watching', 'h-review', 'h-review', 'h-watchlist']);
	for (const id of m.slice(1)) assert.ok(html.includes(`<h2 class="card-heading" id="${id}">`), `heading #${id} exists`);
}

// Home-screen and tab icons: every linked file is in the repo, and the touch
// icon is 180×180 and opaque (iOS fills transparency with black, hiding the
// logo). Read through git: CI's sparse checkout leaves tvicons/ out of the
// working tree, but git still lists and serves it (blobless, fetched on demand).
{
  const { execFileSync } = await import('node:child_process');
  const git = (...args) => execFileSync('git', args, { cwd: new URL('..', import.meta.url), maxBuffer: 1 << 20 });
  const links = [...html.matchAll(/href="\/(tvicons\/[^"?]+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(links, ['tvicons/apple-touch-icon.png', 'tvicons/favicon-16x16.png', 'tvicons/favicon-32x32.png', 'tvicons/favicon.ico']);
  const tracked = git('ls-files', 'tvicons').toString().trim().split('\n');
  for (const f of links) assert.ok(tracked.includes(f), `${f} is committed`);
  const png = git('cat-file', 'blob', 'HEAD:tvicons/apple-touch-icon.png');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [180, 180]);
  assert.equal(png[25], 2, 'colour type 2: RGB, no alpha');
  assert.ok(html.includes('<meta name="apple-mobile-web-app-title" content="myTV">'));
  assert.ok(!/rel="manifest"/.test(html), 'no manifest: a standalone home-screen app would need its own login');
}

// Finished and Top rated are one Review card: a sideways strip (mybooks.html's,
// kept in step), not pages, with a toggle between the two lists. The Finished
// total at the top switches Review to Finished as it scrolls there.
{
  assert.ok(html.includes('<div class="strip strip-tiles" id="review"></div>'));
  assert.equal((html.match(/class="strip-btn" data-strip="review"/g) || []).length, 2, '‹ and ›');
  assert.ok(!html.includes('id="finished"') && !html.includes('id="rated"') && !html.includes('id="h-finished"') && !html.includes('id="h-rated"'), 'no separate Finished or Top Rated card');
  // Each toggle's buttons are its CARD_VIEWS entry's views, in order (the
  // first is the default), so a renamed view can't leave a dead button.
  const toggles = {};
  for (const m of html.matchAll(/data-card="(\w+)" data-view="(\w+)"/g)) (toggles[m[1]] ||= []).push(m[2]);
  assert.deepEqual(toggles, { review: ['recent', 'rating'], dropped: ['recent', 'rating'], discover: ['anticipated', 'popular', 'newest'] }, 'Finished: Recent, Rating; Did not finish: Recent, Rating; Discover: Anticipated, Popular, Newest');
  assert.ok(html.includes("review: { key: 'tvReviewView', views: ['recent', 'rating'], orders:"));
  assert.ok(html.includes("discover: { key: 'tvDiscoverView', views: ['anticipated', 'popular', 'newest'] },"));
  assert.ok(html.includes("const reviewRows = (m) => cardView.review === 'rating' ? MyTV.byRating(m.finished, cardReverse.review)"));
  assert.match(html, /review: reviewRows,/, 'the rating bar follows the view');
  assert.ok(!html.includes("setCardView('review'"), 'the totals leave the chosen sort alone');
  assert.ok(html.includes('id="h-review">Finished</h2>'));
  for (const steps of ["['unstart-show']", "['restore-show', 'start-show']", "['drop-show', 'watchlist-off']"]) assert.ok(html.includes(steps), `Undo runs ${steps}`);
  // The last view survives a reload; only a known view is honoured from storage.
  assert.match(html, /const saved = localStorage\.getItem\(key\); if \(views\.includes\(saved\)\) cardView\[card\] = saved;/);
  assert.match(html, /cardView\[card\] = view;\n\t\ttry \{\n\t\t\tlocalStorage\.setItem\(def\.key, view\);\n\t\t\tif \(def\.orders\) localStorage\.setItem\(`\$\{def\.key\}:reverse`/);
  assert.ok(!html.includes('review-pager') && !/PAGE_SIZE = \{[^}]*(finished|review)/.test(html), 'no pager for Review');
  assert.equal(T.ctDate(new Date(Date.UTC(2027, 0, 1, 3)).toISOString()), '12/31/26', 'the tile date is the CT date');
  const books = readFileSync(new URL('../mybooks.html', import.meta.url), 'utf8');
  for (const rule of ['.strip-wrap { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; align-items: center; gap: 0.5rem; }', '.strip-tiles > .tile { width: 4.5rem; }', '.strip-tiles > .tile { width: 3.25rem; }', '.strip-tiles { gap: 0.6rem; }', '.strip-tiles .tile-title { font-size: 0.7rem; }']) {
    assert.ok(books.includes(rule) && html.includes(rule), `strip CSS in step with myBooks: ${rule}`);
  }
}

// ---- Ratings (Trakt 1–10 as stars out of five) -------------------------------------
{
  assert.equal(T.stars(10), '★★★★★');
  assert.equal(T.stars(9), '★★★★½');
  assert.equal(T.stars(1), '½');
  assert.equal(T.stars(undefined), '');
  assert.deepEqual(validateRating({ shows: [{ ids: { trakt: 5 }, rating: 7 }] }).value, { shows: [{ ids: { trakt: 5 }, rating: 7 }] });
  for (const bad of [0, 11, 7.5, '7', null]) assert.ok(validateRating({ shows: [{ ids: { trakt: 5 }, rating: bad }] }).error, `rating ${bad} refused`);
  assert.ok(validateRating({ shows: [{ ids: { trakt: 5 }, rating: 7 }, { ids: { trakt: 6 }, rating: 7 }] }).error, 'one show at a time');
  // The model carries each show's rating on its row.
  const rw = [wshow(1, { aired: 2, status: 'ended', eps: range(1, 1, 2, daysAgo(2)) })];
  const m = buildShowsModel({ watched: rw, index: indexFrom(rw), ratings: [{ rating: 8, show: { ids: { trakt: 1 } } }], now: NOW });
  assert.equal(m.finished[0].rating, 8);
}
// Finished sits between Airing soon and Want to watch.
{
  assert.ok(html.indexOf('id="h-upcoming"') < html.indexOf('id="h-review"') && html.indexOf('id="h-review"') < html.indexOf('id="h-watchlist"'), 'Review sits between Airing soon and Want to watch');
  // Discover (Anticipated and Popular, one card), just above History (after Want to watch / Did not finish).
  const at = (id) => html.indexOf(`id="${id}"`);
  assert.ok(at('h-dropped') < at('h-discover') && at('h-discover') < at('h-history'), 'Discover just above History');
  assert.ok(!html.includes('id="h-anticipated"') && !html.includes('id="h-popular"') && !html.includes('id="anticipated"') && !html.includes('id="popular"'), 'no separate Anticipated or Popular card');
  assert.ok(html.includes('<div class="strip strip-tiles" id="discover"></div>'));
  assert.equal((html.match(/class="strip-btn" data-strip="discover"/g) || []).length, 2, '‹ and ›');
  assert.match(html, /const chartAll = MyTV\.chartRows\(shows, chart\), chartShown = byPageQuery\(chartAll\);\s*fillStrip\('discover', chartShown,/);
  assert.ok(!/<section[^>]*h-\w+[^>]*>/.test(html.slice(html.indexOf('</section>', at('h-discover')), at('h-history')).replace(/<section class="card" aria-labelledby="h-history">/, '')), 'nothing between Discover and History');
}
{
  // rateShow: one write, the cached rows patched; 0 clears through /sync/ratings/remove.
  const t = await moveSetup({ '/sync/ratings': () => [201, { added: { shows: 1 }, not_found: { shows: [] } }], '/sync/ratings/remove': () => [200, { deleted: { shows: 1 }, not_found: { shows: [] } }] });
  const before = t.calls.length;
  const r = await rateShow({ ...t.ctx, show: 1, rating: 9 });
  assert.deepEqual(t.writes.map((c) => [c.path, c.body]), [['/sync/ratings', { shows: [{ ids: { trakt: 1 }, rating: 9 }] }]]);
  assert.equal(r.model.watching.find((x) => x.id === 1).rating, 9);
  assert.ok(!rebuiltIn(t.calls, before), 'patched, not rebuilt');
  assert.equal((await t.kv.get(SHOWS_CACHE_KEY)).watching.find((x) => x.id === 1).rating, 9, 'saved');
  const c = await rateShow({ ...t.ctx, show: 1, rating: 0 });
  assert.equal(t.writes[1].path, '/sync/ratings/remove');
  assert.deepEqual(t.writes[1].body, { shows: [{ ids: { trakt: 1 } }] });
  assert.ok(!('rating' in c.model.watching.find((x) => x.id === 1)), 'cleared');
  for (const bad of [-1, 11, 4.5, '8']) await assert.rejects(rateShow({ ...t.ctx, show: 1, rating: bad }), (e) => e.status === 400);
  const nf = await moveSetup({ '/sync/ratings': () => [201, { added: { shows: 0 }, not_found: { shows: [{ ids: { trakt: 1 } }] } }] });
  await assert.rejects(rateShow({ ...nf.ctx, show: 1, rating: 6 }), (e) => e.status === 422);
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  const actions = src.match(/TV_TRAKT_ACTIONS = \[([^\]]*)\]/)[1];
  assert.ok(actions.includes("'rate'") && !actions.includes("'rating-add'") && !actions.includes("'rating-remove'"), 'rating writes only through rateShow');
  // A failed ratings read leaves the stars off, not the page.
  const lib = readFileSync(new URL('../api/_lib/tvshows.mjs', import.meta.url), 'utf8');
  assert.ok(lib.includes("getAll(ctx, '/sync/ratings/shows').catch(() => [])"));
  // The page: the stars line is a button only when logged in; one write at a time.
  const rs = html.slice(html.indexOf('async function rateShow'), html.indexOf('async function rateShow') + 1200);
  assert.ok(rs.includes('if (watchBusy !== null) return;') && (rs.match(/postTrakt\(/g) || []).length === 1);
  assert.ok(!/<a [^>]*class: 'tile'/.test(html), 'no button inside a link: the tile is a div holding the link');
}

// ---- US holds (a non-US show's season waits for its US date) ---------------------
{
  // NOW is 2026-12-10 (CT). Sweetpea-like: UK show, S1 watched, S2 airing in the UK.
  const uk = wshow(5, { title: 'Sweetpea', aired: 8, eps: range(1, 1, 6, daysAgo(30)) });
  uk.show.country = 'gb'; uk.show.network = 'Sky Showcase';
  const p = { aired: 8, completed: 6, seasons: [{ number: 1, aired: 6, completed: 6 }, { number: 2, aired: 2, completed: 0 }], next_episode: { season: 2, number: 1, title: 'One' } };
  const cal = [{ first_aired: '2026-12-12T21:00:00.000Z', episode: { season: 2, number: 3, title: 'Three' }, show: uk.show }];
  // No hold: S2 is aired, with a next episode, in Watching and Airing soon.
  const free = buildShowsModel({ watched: [uk], index: indexFrom([uk]), progress: { 5: p }, calendar: cal, now: NOW });
  assert.equal(free.watching[0].next.season, 2);
  assert.equal(free.watching[0].country, 'gb');
  assert.equal(free.watching[0].network, 'Sky Showcase');
  assert.equal(free.upcoming.length, 1);
  assert.equal(free.upcoming[0].country, 'gb', 'Airing soon rows carry the country for the flag');
  // Held from S2 until Jan 15: Caught up, S2 not counted, out of Airing soon.
  const holds = { 5: { season: 2, until: '2027-01-15' } };
  const m = buildShowsModel({ watched: [uk], index: indexFrom([uk]), progress: { 5: p }, calendar: cal, holds, now: NOW });
  assert.equal(m.watching.length, 0);
  assert.equal(m.caughtUp.length, 1);
  assert.deepEqual({ ...m.caughtUp[0].hold }, { season: 2, until: '2027-01-15' });
  assert.equal(m.caughtUp[0].aired, 6);
  assert.equal(m.caughtUp[0].watched, 6);
  assert.equal(m.upcoming.length, 0, 'a held season\'s UK airings are not "soon"');
  // An ended show that's held waits under Caught up, never Finished.
  const ended = structuredClone(uk); ended.show.status = 'ended';
  const me = buildShowsModel({ watched: [ended], index: indexFrom([ended]), progress: { 5: p }, holds, now: NOW });
  assert.equal(me.caughtUp.length, 1);
  assert.equal(me.finished.length, 0);
  // An earlier season still unwatched keeps its ✓: only the held seasons wait.
  const pS1 = { aired: 8, completed: 4, seasons: [{ number: 1, aired: 6, completed: 4 }, { number: 2, aired: 2, completed: 0 }], next_episode: { season: 1, number: 5 } };
  const m1 = buildShowsModel({ watched: [uk], index: indexFrom([uk]), progress: { 5: pS1 }, holds, now: NOW });
  assert.equal(m1.watching[0].next.number, 5);
  assert.equal(m1.watching[0].aired, 6);
  // On the US date (CT) the hold ends: the season counts as aired again.
  const onDay = Date.parse('2027-01-15T07:00:00Z'); // 1am CT Jan 15
  assert.deepEqual(Object.keys(activeHolds(holds, onDay)), []);
  assert.deepEqual(Object.keys(activeHolds(holds, Date.parse('2027-01-15T05:00:00Z'))), ['5'], '11pm CT Jan 14 is still before');
  // Pure helper: no hold or no progress is unchanged.
  assert.equal(holdProgress(p, null), p);
  assert.equal(holdProgress(null, holds[5]), null);
}
{
  // A weekly US run (Secret Service-like): all 5 aired in the UK, the US
  // premiere Nov 21 (past), one a week, so E04 is Dec 12 and E05 Dec 19.
  // NOW is 2026-12-10 CT: E01–E03 are out in the US, E04 and E05 wait.
  const uk = wshow(6, { title: 'Secret Service', aired: 5, eps: range(1, 1, 3, daysAgo(2)) });
  uk.show.country = 'gb';
  const eps = (done) => [1, 2, 3, 4, 5].map((n) => ({ number: n, completed: n <= done }));
  const p = { aired: 5, completed: 3, seasons: [{ number: 1, aired: 5, completed: 3, episodes: eps(3) }], next_episode: { season: 1, number: 4, title: 'Four' } };
  const hold = { season: 1, until: '2026-11-21', weekly: true };
  assert.equal(usEpisodeDay(hold, 1), '2026-11-21');
  assert.equal(usEpisodeDay(hold, 5), '2026-12-19');
  const holds = { 6: hold };
  const m = buildShowsModel({ watched: [uk], index: indexFrom([uk]), progress: { 6: p }, holds, now: NOW });
  assert.equal(m.watching.length, 0, 'E04 is not out in the US: no ✓');
  assert.equal(m.caughtUp.length, 1);
  assert.equal(m.caughtUp[0].aired, 3);
  assert.equal(m.caughtUp[0].watched, 3);
  assert.deepEqual({ ...m.caughtUp[0].hold }, { season: 1, until: '2026-11-21', weekly: true, next: { number: 4, day: '2026-12-12' } });
  // Airing soon: the US days in the window, as usDay rows (none from the UK calendar).
  assert.deepEqual(m.upcoming.map((u) => [u.number, u.usDay]), [[4, '2026-12-12'], [5, '2026-12-19']]);
  assert.equal(m.upcoming[0].firstAired, '2026-12-12T18:00:00.000Z');
  assert.deepEqual(m.upcoming[0].hold, hold, 'the row carries its hold');
  assert.equal(ctDay(m.upcoming[0].firstAired), '2026-12-12', 'sorts on its own CT day');
  // On Dec 12 (CT) E04 is out: Watching with its ✓; E05 still waits.
  const dec12 = Date.parse('2026-12-12T12:00:00Z');
  const m12 = buildShowsModel({ watched: [uk], index: indexFrom([uk]), progress: { 6: p }, holds, now: dec12 });
  assert.equal(m12.watching[0].next.number, 4);
  assert.equal(m12.watching[0].aired, 4);
  assert.equal(m12.watching[0].hold.next.number, 5);
  // Once every episode is out in the US the hold drops off the row; an ended show is Finished.
  const done = structuredClone(uk); done.show.status = 'ended';
  const pAll = { ...p, completed: 5, seasons: [{ number: 1, aired: 5, completed: 5, episodes: eps(5) }], next_episode: null };
  const mEnd = buildShowsModel({ watched: [done], index: indexFrom([done]), progress: { 6: pAll }, holds, now: Date.parse('2026-12-20T12:00:00Z') });
  assert.equal(mEnd.finished.length, 1);
  assert.equal(mEnd.finished[0].hold, undefined);
  assert.deepEqual(Object.keys(activeHolds(holds, Date.parse('2026-12-20T12:00:00Z'))), ['6'], 'kept in store for a year');
  assert.deepEqual(Object.keys(activeHolds(holds, Date.parse('2027-11-21T12:00:00Z'))), [], 'gone a year after the premiere');
  // A later season waits while the weekly one runs; a UK calendar airing ahead of its US day is not "soon".
  const p2 = { aired: 7, completed: 3, seasons: [{ number: 1, aired: 5, completed: 3, episodes: eps(3) }, { number: 2, aired: 2, completed: 0 }], next_episode: { season: 1, number: 4 } };
  const hp = holdProgress(p2, hold, NOW);
  assert.equal(hp.aired, 3);
  assert.equal(hp.next_episode, null);
  const cal = [{ first_aired: '2026-12-11T21:00:00.000Z', episode: { season: 2, number: 3 }, show: uk.show }];
  assert.ok(!buildShowsModel({ watched: [uk], index: indexFrom([uk]), progress: { 6: p2 }, calendar: cal, holds, now: NOW }).upcoming.some((u) => u.season === 2));
  // Without the episode list: episodes 1..aired, the completed ones the earliest.
  const bare = { aired: 5, completed: 3, seasons: [{ number: 1, aired: 5, completed: 3 }], next_episode: { season: 1, number: 4 } };
  assert.deepEqual([holdProgress(bare, hold, NOW).aired, holdProgress(bare, hold, NOW).completed], [3, 3]);
  // A watched-early US episode is not in Airing soon.
  const ahead = wshow(6, { title: 'Secret Service', aired: 5, eps: range(1, 1, 4, daysAgo(2)) }); ahead.show.country = 'gb';
  assert.deepEqual(buildShowsModel({ watched: [ahead], index: indexFrom([ahead]), progress: { 6: p }, holds, now: NOW }).upcoming.map((u) => u.number), [5]);
}
{
  // A double premiere: E01 and E02 both on Nov 21, then one a week from E03.
  const hold = { season: 1, until: '2026-11-21', weekly: true, premiere: 2 };
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => usEpisodeDay(hold, n)), ['2026-11-21', '2026-11-21', '2026-11-28', '2026-12-05', '2026-12-12']);
  assert.equal(usEpisodeDay({ ...hold, premiere: undefined }, 2), '2026-11-28', 'no premiere is one at premiere');
  // Stored only above 1, and kept through activeHolds and placement.
  assert.deepEqual(activeHolds({ 6: hold, 7: { ...hold, premiere: 1 } }, NOW), { 6: hold, 7: { season: 1, until: '2026-11-21', weekly: true } });
  const uk = wshow(6, { title: 'Secret Service', aired: 5, eps: range(1, 1, 3, daysAgo(2)) });
  const p = { aired: 5, completed: 3, seasons: [{ number: 1, aired: 5, completed: 3, episodes: [1, 2, 3, 4, 5].map((n) => ({ number: n, completed: n <= 3 })) }], next_episode: { season: 1, number: 4 } };
  const m = buildShowsModel({ watched: [uk], index: indexFrom([uk]), progress: { 6: p }, holds: { 6: hold }, now: NOW });
  assert.equal(m.watching[0].next.number, 4, 'E04 was out Dec 5');
  assert.deepEqual(m.watching[0].hold, { ...hold, next: { number: 5, day: '2026-12-12' } });
  // Validation: 1..MAX, weekly only.
  const ok = (b) => validateHold({ show: 6, season: 1, until: '2026-11-21', weekly: true, ...b }, NOW);
  assert.equal(ok({ premiere: 2 }), null);
  assert.equal(ok({ premiere: MAX_PREMIERE_EPISODES }), null);
  assert.ok(ok({ premiere: 0 }));
  assert.ok(ok({ premiere: MAX_PREMIERE_EPISODES + 1 }));
  assert.ok(ok({ premiere: 1.5 }));
  assert.match(validateHold({ show: 6, season: 1, until: '2027-01-15', premiere: 2 }, NOW), /weekly/);
}
{
  // Weekly validation: a past premiere is fine, within a year.
  assert.equal(validateHold({ show: 6, season: 1, until: '2026-11-21', weekly: true }, NOW), null);
  assert.equal(validateHold({ show: 6, season: 1, until: '2027-01-15', weekly: true }, NOW), null, 'a future premiere too');
  assert.match(validateHold({ show: 6, season: 1, until: '2026-11-21' }, NOW), /tick weekly/, 'a past date without weekly says what to do');
  assert.ok(validateHold({ show: 6, season: 1, until: '2025-11-01', weekly: true }, NOW), 'over a year ago');
  assert.ok(validateHold({ show: 6, season: 1, until: '2026-11-21', weekly: 'yes' }, NOW));
  assert.equal(WEEKLY_HOLD_WEEKS, 52);
}
{
  // Validation.
  const ok = (b) => validateHold(b, NOW);
  assert.equal(ok({ show: 5, season: 2, until: '2027-01-15' }), null);
  assert.equal(ok({ show: 5, until: null }), null, 'clearing needs only the show');
  assert.ok(ok({ show: 5, season: 2, until: '2026-12-10' }), 'today is not after today');
  assert.ok(ok({ show: 5, season: 2, until: '2027-02-30' }), 'no such day');
  assert.ok(ok({ show: 5, season: 0, until: '2027-01-15' }), 'season 0 is specials');
  assert.ok(ok({ show: 5, season: 2, until: '2031-01-01' }), 'too far ahead');
  assert.ok(ok({ show: '5', season: 2, until: '2027-01-15' }));
  assert.ok(ok({ show: 5, season: 2, until: '1/15/27' }));
}
{
  // setHold: saved in the store (never Trakt), expired holds dropped, the model rebuilt.
  const t = await watchSetup();
  await t.kv.set(HOLDS_KEY, { 9: { season: 1, until: '2026-12-01' } });
  const before = t.calls.length;
  const r = await setHold({ ...t.ctx, show: 1, season: 2, until: '2027-01-15' });
  assert.deepEqual(await t.kv.get(HOLDS_KEY), { 1: { season: 2, until: '2027-01-15' } });
  assert.ok(!t.calls.slice(before).some((c) => c.method === 'POST'), 'nothing written to Trakt');
  assert.ok(rebuiltIn(t.calls, before), 'the model is rebuilt');
  assert.ok(t.calls.slice(before).some((c) => c.path.startsWith('/shows/1/progress/watched')), 'a held show gets a progress read');
  assert.deepEqual({ ...r.hold }, { season: 2, until: '2027-01-15' });
  await setHold({ ...t.ctx, show: 1, until: null });
  assert.deepEqual(await t.kv.get(HOLDS_KEY), {});
  await assert.rejects(setHold({ ...t.ctx, show: 1, season: 2, until: '2020-01-01' }), /Not saved/);
  const w = await setHold({ ...t.ctx, show: 1, season: 1, until: '2026-11-21', weekly: true });
  assert.deepEqual(await t.kv.get(HOLDS_KEY), { 1: { season: 1, until: '2026-11-21', weekly: true } });
  assert.equal(w.hold.weekly, true);
  await setHold({ ...t.ctx, show: 1, season: 1, until: '2026-11-21', weekly: true, premiere: 2 });
  assert.deepEqual(await t.kv.get(HOLDS_KEY), { 1: { season: 1, until: '2026-11-21', weekly: true, premiere: 2 } });
  await setHold({ ...t.ctx, show: 1, season: 1, until: '2026-11-21', weekly: true, premiere: 1 });
  assert.deepEqual(await t.kv.get(HOLDS_KEY), { 1: { season: 1, until: '2026-11-21', weekly: true } }, '1 is not stored');
}

{
  // The page's flag and hold helpers.
  assert.equal(T.flag('gb'), '🇬🇧');
  assert.equal(T.flag('AU'), '🇦🇺');
  assert.equal(T.flag(null), '');
  assert.equal(T.abroad({ country: 'gb' }), 'gb');
  assert.equal(T.abroad({ country: 'us' }), null, 'US shows get no flag');
  assert.equal(T.abroad({ country: null }), null);
  assert.equal(T.countryName('gb'), 'United Kingdom');
  assert.equal(T.holdDate('2026-12-20'), '12/20/26');
  assert.equal(T.holdDate('2027-01-15'), '01/15/27');
  const src = readFileSync(new URL('../api/fam.js', import.meta.url), 'utf8');
  assert.ok(/'rate', 'hold',/.test(src), 'hold is an action');
}

{
  // dropShow: one Trakt write, the row moved to Did not finish in the cache, out of Airing soon.
  const t = await moveSetup({ '/users/hidden/dropped': () => [201, { added: { shows: 1 }, not_found: { shows: [] } }] });
  const m0 = await t.kv.get(SHOWS_CACHE_KEY);
  m0.upcoming.push({ id: 1, title: 'The Bear', season: 1, number: 6, firstAired: daysAgo(-1) });
  await t.kv.set(SHOWS_CACHE_KEY, m0);
  const before = t.calls.length;
  const r = await dropShow({ ...t.ctx, show: 1 });
  assert.deepEqual(t.writes.map((c) => [c.path, c.body]), [['/users/hidden/dropped', { shows: [{ ids: { trakt: 1 } }] }]]);
  assert.ok(!rebuiltIn(t.calls, before), 'patched, not rebuilt');
  assert.ok(!r.model.watching.some((x) => x.id === 1));
  assert.equal(r.model.dropped[0].id, 1);
  assert.ok(!('next' in r.model.dropped[0]));
  assert.ok(!r.model.upcoming.some((x) => x.id === 1));
  assert.equal(r.model.stats.watching, m0.watching.length - 1);
  // Trakt not knowing the show is an error, and nothing moves.
  const t2 = await moveSetup({ '/users/hidden/dropped': () => [201, { added: { shows: 0 }, not_found: { shows: [{ ids: { trakt: 1 } }] } }] });
  await assert.rejects(dropShow({ ...t2.ctx, show: 1 }), /didn't move it/);
  assert.ok((await t2.kv.get(SHOWS_CACHE_KEY)).watching.some((x) => x.id === 1));
  await assert.rejects(dropShow({ ...t2.ctx, show: 'x' }), /show must be a Trakt id/);
}

// ---- Watching early from Airing soon ----------------------------------------------
{
  // An episode already in the history index is left out of Airing soon (watched early).
  const ws = [wshow(1, { aired: 4, eps: range(1, 1, 4, daysAgo(1)) })];
  const idx = indexFrom(ws);
  const cal = [4, 5].map((n) => ({ first_aired: daysAgo(-n), episode: { season: 1, number: n }, show: ws[0].show }));
  const m = buildShowsModel({ watched: ws, index: idx, calendar: cal, now: NOW });
  assert.deepEqual(m.upcoming.map((u) => u.number), [5], 'S01E04 was watched early');
}
{
  // markWatched on an Airing soon episode takes it out; Undo puts it back.
  const t = await watchSetup({ progress: [{ aired: 10, completed: 5, next_episode: { season: 1, number: 6 } }, { aired: 10, completed: 4, next_episode: { season: 1, number: 5 } }] });
  const m0 = await t.kv.get(SHOWS_CACHE_KEY);
  const item = { id: 1, title: 'The Bear', season: 1, number: 5, firstAired: daysAgo(-2), episodeTitle: 'Five' };
  m0.upcoming = [item, { id: 2, title: 'Ended', season: 1, number: 3, firstAired: daysAgo(-3) }];
  await t.kv.set(SHOWS_CACHE_KEY, m0);
  const r = await markWatched({ ...t.ctx, show: 1, season: 1, number: 5 });
  assert.deepEqual(r.model.upcoming.map((u) => u.id), [2], 'gone from Airing soon');
  assert.deepEqual({ ...r.model.history.recent[0].upcoming }, item, 'kept for Undo');
  const u = await unmarkWatched({ ...t.ctx, show: 1, season: 1, number: 5, historyId: r.historyId });
  assert.deepEqual(u.model.upcoming.map((x) => [x.id, x.number]), [[1, 5], [2, 3]], 'back, in date order');
}
{
  // The page: Airing soon's ✓ only on a show's first episode there, and not past an unwatched aired one.
  assert.ok(html.includes("earlyWatchable(it) ? watchButton({ ...it, next: { season: it.season, number: it.number, title: it.episodeTitle || null } }, 'upcoming')"));
  const early = (model, it) => vm.runInNewContext(`(${html.match(/function earlyWatchable\(it\) \{[\s\S]*?\n\t\}/)[0]})`, { shows: { watching: [], stalled: [], caughtUp: [], finished: [], watchlist: [], upcoming: [it], ...model } })(it);
  const ep = (season, number) => ({ id: 1, season, number });
  const next = (season, number) => [{ id: 1, next: { season, number } }];
  for (const list of ['watching', 'stalled']) {
    assert.equal(early({ [list]: next(1, 4) }, ep(1, 4)), true, `${list}: it is the next one`);
    assert.equal(early({ [list]: next(1, 2) }, ep(1, 4)), false, `${list}: behind`);
  }
  assert.equal(early({ caughtUp: [{ id: 1 }] }, ep(2, 1)), true);
  assert.equal(early({ upcoming: [ep(2, 1), ep(2, 2)] }, ep(2, 2)), false, 'only its earliest there');
  // Want to watch: nothing watched, so behind once anything has aired (its first episode may have, today).
  assert.equal(early({ watchlist: [{ id: 1, aired: 3 }] }, ep(1, 4)), false);
  assert.equal(early({ watchlist: [{ id: 1, aired: 0 }] }, ep(1, 1)), true);
  assert.equal(early({ watchlist: [{ id: 1, aired: 1 }] }, ep(1, 1)), true);
  assert.equal(early({ caughtUp: [{ id: 1 }], watchlist: [{ id: 1, aired: 8 }] }, ep(2, 1)), true, 'listed but caught up');
}

// ---- Start (Want to watch → Watching without a play) ------------------------------
{
  // The model: a started show with no plays is in Watching, next from its progress, and off Want to watch.
  const lst = { listed_at: daysAgo(9), show: { title: 'New One', year: 2026, ids: { trakt: 40, slug: 'new-one' }, status: 'returning series', aired_episodes: 8, country: 'us' } };
  const started = { 40: { at: daysAgo(1), row: { slug: 'new-one', title: 'New One', year: 2026, poster: null, tmdb: null, country: 'us', network: null, status: 'returning series', aired: 8 } } };
  const p = { aired: 8, completed: 0, seasons: [], next_episode: { season: 1, number: 1, title: 'Pilot' } };
  const m = buildShowsModel({ watchlist: [lst], progress: { 40: p }, started, now: NOW });
  assert.equal(m.watchlist.length, 0, 'hidden from Want to watch even if Trakt still lists it');
  assert.equal(m.watching.length, 1);
  assert.deepEqual({ ...m.watching[0].next }, { season: 1, number: 1, title: 'Pilot', firstAired: null });
  assert.equal(m.watching[0].startedAt, daysAgo(1));
  assert.equal(m.watching[0].watched, 0);
  // Without a progress read it still sits in Watching (no ✓), never in "not watched in a year".
  const m2 = buildShowsModel({ started, now: NOW });
  assert.equal(m2.watching.length, 1);
  assert.equal(m2.stalled.length, 0);
  // Sorted by start date among shows by last watch.
  const w = [wshow(1, { aired: 10, eps: range(1, 1, 2, daysAgo(3)) })];
  const m3 = buildShowsModel({ watched: w, index: indexFrom(w), started, now: NOW });
  assert.deepEqual(m3.watching.map((r) => r.id), [40, 1]);
  // Dropped wins.
  const m4 = buildShowsModel({ dropped: [{ show: { title: 'New One', ids: { trakt: 40 } } }], started, now: NOW });
  assert.equal(m4.watching.length, 0);
}
{
  // startShow: stored, off the Trakt watchlist, into Watching in the cache (no history write).
  const t = await moveSetup({ '/sync/watchlist/remove': () => [200, { deleted: { shows: 1 } }] });
  const m0 = await t.kv.get(SHOWS_CACHE_KEY);
  m0.watchlist = [{ id: 40, slug: 'new-one', title: 'New One', year: 2026, poster: null, tmdb: null, country: 'us', network: null, listedAt: daysAgo(9), status: 'returning series', aired: 8 }];
  await t.kv.set(SHOWS_CACHE_KEY, m0);
  const extra = fakeTrakt({ '/shows/40/progress/watched': () => [200, { aired: 8, completed: 0, next_episode: { season: 1, number: 1, title: 'Pilot' } }] });
  const fetchFn = (url, init) => (url.includes('/shows/40/progress') ? extra.fetchFn(url, init) : t.ctx.fetchFn(url, init));
  const before = t.calls.length;
  const r = await startShow({ ...t.ctx, fetchFn, show: 40 });
  assert.deepEqual(t.writes.map((c) => c.path), ['/sync/watchlist/remove'], 'only the watchlist removal: no play');
  assert.ok(!rebuiltIn(t.calls, before), 'patched, not rebuilt');
  assert.equal(r.unlisted, true);
  assert.equal(r.model.watchlist.length, 0);
  assert.equal(r.model.watching[0].id, 40);
  assert.equal(r.model.watching[0].next.number, 1);
  assert.equal(r.model.stats.watching, m0.watching.length + 1);
  assert.equal(r.model.stats.watchlist, 0);
  const saved = await t.kv.get(STARTED_KEY);
  assert.equal(saved[40].row.title, 'New One');
  // The stop button clears it.
  const d = await moveSetup({ '/users/hidden/dropped': () => [201, { added: { shows: 1 } }] });
  await d.kv.set(STARTED_KEY, { 40: saved[40], 41: { at: NOW, row: {} } });
  await dropShow({ ...d.ctx, show: 40 });
  assert.deepEqual(Object.keys(await d.kv.get(STARTED_KEY)), ['41']);
  await assert.rejects(startShow({ ...t.ctx, show: 0 }), /show must be a Trakt id/);
}

{
  // unstartShow (Start's Undo): only a started show with no plays, and nothing changes on a refusal.
  const t = await moveSetup({});
  await assert.rejects(unstartShow({ ...t.ctx, show: 40 }), (e) => e.status === 409);
  const m0 = await t.kv.get(SHOWS_CACHE_KEY);
  m0.watching = [{ id: 40, title: 'New One', watched: 1, lastWatched: daysAgo(1) }];
  await t.kv.set(SHOWS_CACHE_KEY, m0);
  await t.kv.set(STARTED_KEY, { 40: { at: daysAgo(2), row: {} } });
  await assert.rejects(unstartShow({ ...t.ctx, show: 40 }), /watched since/);
  assert.equal(t.writes.length, 0);
  assert.ok((await t.kv.get(STARTED_KEY))[40]);
}

// ---- Trakt's hidden list lags: our recent drops and restores win -----------------
{
  const d = (id) => ({ show: { title: `S${id}`, ids: { trakt: id } } });
  const at = new Date(NOW - 60000).toISOString();
  const old = new Date(NOW - 2 * 3600000).toISOString();
  const pending = { 1: { dropped: false, at }, 2: { dropped: true, at, show: { title: 'Two', ids: { trakt: 2 } } }, 3: { dropped: false, at: old } };
  const out = applyPendingHidden([d(1), d(3)], pending, NOW);
  assert.deepEqual(out.map((x) => x.show.ids.trakt), [3, 2], 'restored 1 removed, dropped 2 added, stale entry for 3 ignored');
  assert.equal(applyPendingHidden([d(1)], {}, NOW).length, 1);
}
{
  // Restore while Trakt still lists the show as dropped: it lands where its plays put it anyway.
  const t = await moveSetup({ '/users/hidden/dropped/remove': () => [200, { deleted: { shows: 1 }, not_found: { shows: [] } }] });
  const m = await t.kv.get(SHOWS_CACHE_KEY);
  m.dropped.push(m.watching.shift());
  await t.kv.set(SHOWS_CACHE_KEY, m);
  let staleReads = 0;
  const stale = (url, init) => (init.method === 'GET' && url.includes('/users/hidden/dropped') && ++staleReads
    ? Promise.resolve({ status: 200, text: async () => JSON.stringify([{ show: { title: 'The Bear', ids: { trakt: 1 } } }]), headers: new Map([['x-pagination-page-count', '1']]) })
    : t.ctx.fetchFn(url, init));
  const r = await restoreShow({ ...t.ctx, fetchFn: stale, show: 1 });
  assert.ok(!r.model.dropped.some((x) => x.id === 1), 'not back on Did not finish');
  assert.ok(r.model.watching.some((x) => x.id === 1), 'back in Watching');
  assert.ok(staleReads > 0, 'the rebuild did read the stale list');
  assert.equal((await t.kv.get(HIDDEN_PENDING_KEY))[1].dropped, false);
}
{
  // Drop, then a rebuild while Trakt doesn't list it yet: it stays on Did not finish.
  const t = await moveSetup({ '/users/hidden/dropped': () => [201, { added: { shows: 1 } }] });
  await dropShow({ ...t.ctx, show: 1 });
  assert.equal((await t.kv.get(HIDDEN_PENDING_KEY))[1].show.title, 'The Bear');
  const m = await loadShows({ ...t.ctx, refresh: true });
  assert.ok(m.dropped.some((x) => x.id === 1) && !m.watching.some((x) => x.id === 1));
}

// ---- One-off: restore dropped shows watched to the end ------------------------------
{
  const kv = fakeKv();
  await kv.set(TOKENS_KEY, { access_token: 'acc', refresh_token: 'r', expires_at: NOW + 7 * 86400000 });
  const watched = [
    wshow(5, { title: 'Done', aired: 3, status: 'ended', eps: range(1, 1, 3, daysAgo(400)) }),
    wshow(6, { title: 'Half', aired: 10, eps: range(1, 1, 4, daysAgo(400)) }),
    wshow(7, { title: 'Running', aired: 2, eps: range(1, 1, 2, daysAgo(30)) }),
  ];
  const hidden = [5, 6, 7, 8].map((id) => ({ show: { title: `H${id}`, ids: { trakt: id } } }));
  const { fetchFn, calls } = fakeTrakt({
    '/sync/watched/shows': () => [200, watched], '/users/hidden/dropped': () => [200, hidden], '/sync/watchlist/shows': () => [200, []],
    '/sync/history/episodes': () => [200, historyOf(watched)], '/sync/ratings/shows': () => [200, []],
    '/users/hidden/dropped/remove': (b) => [200, { deleted: { shows: b.shows.length }, not_found: { shows: [] } }],
    '/shows/7/progress/watched': () => [200, { aired: 2, completed: 2, next_episode: null }],
  });
  const f = async (url, init) => (url.includes('/calendars/') ? { status: 200, text: async () => '[]', headers: new Map() } : fetchFn(url, init));
  const ctx = { kv, fetchFn: f, clientId: 'cid', now: NOW };
  const dry = await restoreWatchedDropped({ ...ctx });
  assert.deepEqual(dry.done.map((d) => d.id).sort(), [5, 7], 'every aired episode watched; half-watched and never-watched stay');
  assert.ok(!calls.some((c) => c.method === 'POST'), 'a dry run writes nothing');
  const run = await restoreWatchedDropped({ ...ctx, dryRun: false });
  assert.deepEqual(calls.filter((c) => c.method === 'POST').map((c) => c.body.shows.map((x) => x.ids.trakt).sort()), [[5, 7]], 'one write');
  assert.deepEqual(run.done.map((d) => [d.id, d.now]).sort((a, b) => a[0] - b[0]), [[5, 'finished'], [7, 'caughtUp']], 'landed despite Trakt still listing them (pending wins)');
  assert.equal(run.droppedAfter, 2);
}

// Ratings on Watching (and its "not watched in a year") and Did not finish rows:
// each card has its own rating bar, wired through RATE_HOME, and the rows
// carry the stars line (logged out, only when rated).
{
  for (const id of ['review', 'watching', 'dropped']) assert.ok(html.includes(`id="${id}-rate-bar"`), `${id} has a rating bar`);
  assert.match(html, /watching: \(m\) => \[\.\.\.m\.watching, \.\.\.m\.stalled, \.\.\.m\.caughtUp\]/);
  assert.match(html, /dropped: \(m\) => m\.dropped/);
  assert.match(html, /starsLine\(row, 'watching', true\)/, 'Watching rows');
  assert.match(html, /starsLine\(r, 'watching', true\), \.\.\.holdLines\(r, 'caughtup'\)/, 'Caught up rows');
  assert.match(html, /starsLine\(r, 'dropped', true\)/, 'Did not finish rows');
  // Did not finish is drawn best rating first, unrated last, ties in the
  // server's order (last watched first); the model's list isn't reordered.
  const dnf = [{ id: 1, rating: 6 }, { id: 2 }, { id: 3, rating: 9 }, { id: 4, rating: 6 }, { id: 5, rating: 10 }];
  assert.deepEqual([...T.byRating(dnf).map((r) => r.id)], [5, 3, 1, 4, 2]);
  assert.deepEqual(dnf.map((r) => r.id), [1, 2, 3, 4, 5], 'a copy');
  assert.equal(T.byRating(undefined).length, 0);
  assert.deepEqual([...T.byRating(dnf, true).map((r) => r.id)], [1, 4, 3, 5, 2], 'worst first, unrated still last, ties in order');
  // Its toggle: Recent (the server's order) or Rating, opening on Rating.
  assert.ok(html.includes("const droppedRows = byPageQuery(cardView.dropped === 'recent' ? (cardReverse.dropped ? [...shows.dropped].reverse() : shows.dropped) : MyTV.byRating(shows.dropped, cardReverse.dropped));"));
  assert.ok(html.includes("dropped: { key: 'tvDroppedView', views: ['recent', 'rating'], start: 'rating', orders: { recent: ['Most recent first', 'Oldest first'], rating: ['Best first', 'Worst first'] } },"));
  // Clicking the chosen button again reverses a sort card's order (only
  // cards with `orders`); a new view starts unreversed.
  assert.ok(html.includes("if (!def.views.includes(view) || (view === cardView[card] && !def.orders)) return;"));
  assert.ok(html.includes("cardReverse[card] = view === cardView[card] ? !cardReverse[card] : false;"));
  assert.match(html, /cardView\[card\] = start \|\| views\[0\];/);
  assert.match(html, /if \(card in showsPage\) showsPage\[card\] = 0;/, 'a switch goes back to page 1');
  assert.match(html, /if \(inRow && !r\.rating && !isLoggedIn\(\)\) return null;/);
}

// Watching holds the in-progress shows and the ones gone quiet for a year on
// the same pages, with Caught up behind a toggle at the bottom of the card
// (moved from Airing soon); there is no separate "not watched in a year" list.
{
  assert.match(html, /const watchingAll = \[\.\.\.shows\.watching, \.\.\.shows\.stalled\];\n\t\tconst watchingRows = byPageQuery\(watchingAll\);\n\t\tfillPaged\('watching', watchingRows,/);
  assert.ok(!html.includes('id="stalled'), 'no stalled list or button');
  const watchingCard = html.slice(html.indexOf('aria-labelledby="h-watching"'), html.indexOf('aria-labelledby="h-upcoming"'));
  assert.ok(watchingCard.includes('id="caughtup-btn"') && watchingCard.includes('id="caughtup"'), 'Caught up sits in the Watching card');
  const upcomingCard = html.slice(html.indexOf('aria-labelledby="h-upcoming"'), html.indexOf('aria-labelledby="h-review"'));
  assert.ok(!upcomingCard.includes('caughtup'), 'not in Airing soon');
}

console.log('test-mytv: ok');
