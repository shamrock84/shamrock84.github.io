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
import { pkceChallenge, pkcePair, startLink, pollLink, accessToken, traktGet, validReadPath, unlink, traktWrite, validateHistoryAdd, validateShowIds, PENDING_KEY, TOKENS_KEY } from '../api/_lib/trakt.mjs';
import vm from 'node:vm';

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
  const onTrakt = [{ show: { ids: { trakt: 3 } }, seasons: [{ number: 1, episodes: [{ number: 1, plays: 1 }] }] }];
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
  await assert.rejects(traktWrite({ ...ctx, action: 'history-remove', body: {} }), (e) => e.status === 400, 'no other writes exist');
}
{
  assert.ok(html.includes("action: 'history-add'") && html.includes("action, shows: piece") && html.includes("path: MyTV.pagedPath('/sync/watched/shows'"), 'the import reads Trakt first, then writes');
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
  assert.ok(run.includes("MyTV.pagedPath('/sync/watched/shows', page, 100)") && run.includes('MyTV.hasMorePages(r.headers'), 'the import pages through the whole history before planning');
  assert.ok(!run.includes("path: '/sync/watched/shows' }"), 'never a single unpaged read');
  // A not-found show is named from the backup's shows.csv.
  const b = T.backupFrom({ 'watched-episodes.csv': 'show_trakt_id,season,episode,watched_at\n', 'shows.csv': 'trakt_id,title,year,slug,tvdb_id,imdb_id,tmdb_id\n61,"The Challenge, Again",1998,x,1,tt,2\n' });
  assert.deepEqual(plain(T.notFoundNames({ not_found: { shows: [{ ids: { trakt: 61 } }, { ids: { trakt: 7 } }] } }, b.titles)), ['The Challenge, Again (1998)', 'Trakt id 7']);
}

console.log('test-mytv: ok');
