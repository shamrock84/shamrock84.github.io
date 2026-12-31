// Pins myBooks' Discover card: api/_lib/booksdiscover.mjs, api/fam.js
// `resource=booksdiscover` and the page's side of it. Hardcover's answers are
// shaped as scripts/probe-hardcover-discover.mjs saw them. Offline: Hardcover
// and the store are fake.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as D from '../api/_lib/booksdiscover.mjs';
import handler from '../api/fam.js';
import { createToken } from '../api/_lib/auth.mjs';

const now = Date.parse('2026-12-31T12:00:00Z');
const quiet = { wait: async () => {}, log: () => {} };
const book = (id, extra = {}) => ({ id, title: `B${id}`, slug: `b${id}`, release_date: '2027-03-09', release_year: 2027, compilation: false, image: { url: `https://assets.hardcover.app/${id}.jpg` }, contributions: [{ contribution: 'Author', author: { name: `A${id}` } }], ...extra });

let calls = []; let down = {};
const hardcover = async (url, init) => {
  assert.equal(url, 'https://api.hardcover.app/v1/graphql');
  const { query, variables } = JSON.parse(init.body);
  assert.ok(!/mutation/.test(query), 'Discover only reads');
  const kind = query.includes('books_trending') ? 'trending' : query.includes('$ids') ? 'byId' : 'anticipated';
  calls.push([kind, variables]);
  if (down[kind]) return new Response(JSON.stringify({ errors: [{ message: `${kind} down` }] }), { status: 500 });
  const data = kind === 'trending' ? { books_trending: { ids: [3, 1, 99, 2, 3], error: null } }
    : kind === 'byId' ? { books: [book(1), book(2), book(3)] }
      : { books: [book(10), book(11, { title: 'Untitled Stormlight Archive #6' }), book(12, { compilation: true }), book(13)] };
  return new Response(JSON.stringify({ data }), { status: 200 });
};
const ids = (list) => list.map((b) => b.bookId);

// ---- The lists ---------------------------------------------------------------
{
  assert.deepEqual(D.discoverBook(book(7, { contributions: [{ contribution: 'Illustrator', author: { name: 'Erik' } }, { contribution: 'Author', author: { name: 'Ryan  Cahill' } }] })),
    { bookId: 7, title: 'B7', authors: ['Ryan Cahill'], slug: 'b7', cover: 'https://assets.hardcover.app/7.jpg', released: '2027-03-09', year: 2027 }, 'the author, not the illustrator');
  assert.deepEqual(D.discoverBook({ id: 8, title: 'Bare' }), { bookId: 8, title: 'Bare' });
  for (const bad of [null, {}, { id: 1, title: ' ' }, book(1, { title: 'Untitled' })]) assert.equal(D.discoverBook(bad), null);

  assert.deepEqual(ids(await D.anticipatedBooks('t', hardcover, now, quiet)), [10, 13], 'order kept; placeholders and box sets dropped');
  assert.deepEqual(calls[0][1], { from: '2026-12-31', to: '2028-12-30', n: 100 });
  calls = [];
  assert.deepEqual(ids(await D.popularBooks('t', hardcover, quiet)), [3, 1, 2], "the chart's order, not the query's; an id with no book is skipped");
  assert.equal(calls[0][1].d, 'month', 'duration: from/to are ignored by Hardcover');
  assert.ok(!/from|to:/.test(D.TRENDING_QUERY));
  await assert.rejects(D.popularBooks('t', async () => new Response(JSON.stringify({ data: { books_trending: { ids: [], error: null } } })), quiet), /empty/);

  down = { trending: true };
  const half = await D.buildBooksDiscover('t', hardcover, now, quiet);
  assert.deepEqual(ids(half.anticipated), [10, 13]);
  assert.equal(half.popular, null);
  assert.match(half.errors.popular, /trending down/);
  assert.ok(D.booksDiscoverFresh(half, now));
  assert.ok(!D.booksDiscoverFresh(half, now + D.BOOKS_DISCOVER_MAX_AGE_MS + 1));
  assert.ok(!D.booksDiscoverFresh(null, now));
  down = { trending: true, anticipated: true };
  await assert.rejects(D.buildBooksDiscover('t', hardcover, now, quiet), /down/);
  down = {};
  assert.deepEqual(D.validateBooksDiscoverWrite({ action: 'ignore', bookId: 5 }).value, { action: 'ignore', bookId: 5 });
  for (const bad of [null, { action: 'ignore' }, { action: 'ignore', bookId: '5' }, { action: 'hide', bookId: 5 }]) assert.ok(D.validateBooksDiscoverWrite(bad).error);
}

// ---- The endpoint --------------------------------------------------------------
{
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_|HARDCOVER_)/.test(k)) delete process.env[k];
  Object.assign(process.env, { SESSION_SECRET: 's', KV_REST_API_URL: 'https://fake-upstash.test', KV_REST_API_TOKEN: 'tok' });
  const kv = new Map();
  const run = ([cmd, key, ...a]) => {
    if (cmd === 'GET') return kv.get(key) ?? null;
    if (cmd === 'SET') { kv.set(key, a[0]); return 'OK'; }
    if (cmd === 'HGETALL') return [...(kv.get(key) || new Map())].flat();
    if (cmd === 'HSET') { if (!kv.has(key)) kv.set(key, new Map()); kv.get(key).set(a[0], a[1]); return 1; }
    if (cmd === 'HDEL') return kv.get(key)?.delete(a[0]) ? 1 : 0;
    throw new Error(`fake redis: ${cmd}`);
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    assert.ok(u.startsWith('https://fake-upstash.test'), u);
    if (u.includes('/get/')) return new Response(JSON.stringify({ result: run(['GET', decodeURIComponent(u.split('/get/')[1])]) }));
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(u.endsWith('/pipeline') ? body.map((c) => ({ result: run(c) })) : { result: run(body) }));
  };
  const call = async (method, body, token) => {
    const res = { setHeader() {}, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method, query: method === 'GET' ? { resource: 'booksdiscover' } : {}, body: { resource: 'booksdiscover', ...body }, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, hardcover);
    return res;
  };
  const good = createToken('s');
  calls = [];
  assert.equal((await call('GET')).code, 503, 'no token and nothing cached: say so');
  process.env.HARDCOVER_TOKEN = 'hc-token';
  const first = await call('GET');
  assert.equal(first.code, 200, 'GET is public');
  assert.deepEqual([ids(first.body.anticipated), ids(first.body.popular), first.body.stale], [[10, 13], [3, 1, 2], false]);
  assert.equal(calls.length, 3, 'three requests a rebuild');
  await call('GET');
  assert.equal(calls.length, 3, 'then the cache');
  kv.set(D.BOOKS_DISCOVER_CACHE_KEY, JSON.stringify({ ...JSON.parse(kv.get(D.BOOKS_DISCOVER_CACHE_KEY)), at: '2020-01-01T00:00:00Z' }));
  down = { trending: true, anticipated: true };
  const stale = await call('GET');
  assert.deepEqual([stale.code, stale.body.stale, ids(stale.body.popular)], [200, true, [3, 1, 2]], 'Hardcover down: the old lists');
  assert.ok(!JSON.stringify(stale.body).includes('hc-token'));
  down = {};
  assert.equal((await call('POST', { action: 'ignore', bookId: 3 })).code, 401);
  assert.equal((await call('POST', { action: 'ignore', bookId: 'x' }, good)).code, 400);
  assert.deepEqual((await call('POST', { action: 'ignore', bookId: 3 }, good)).body, { ignored: [3] });
  assert.deepEqual((await call('GET')).body.ignored, [3]);
  assert.deepEqual((await call('POST', { action: 'unignore', bookId: 3 }, good)).body, { ignored: [] });
  assert.equal((await call('PUT')).code, 405);
}

// ---- The page --------------------------------------------------------------------
{
  const html = readFileSync(new URL('../mybooks.html', import.meta.url), 'utf8');
  const ctx = {};
  runInNewContext(html.match(/<script id="mybooks-logic">([\s\S]*?)<\/script>/)[1], ctx);
  const M = ctx.MyBooks;
  assert.deepEqual([...M.discoverRows([{ bookId: 1 }, { bookId: 2 }, { bookId: 3 }], [{ id: 3, bookId: 1, status: 'dnf' }], { 2: true })].map((b) => b.bookId), [3], 'library books (by bookId, any shelf) and hidden ones are out');
  assert.equal(M.discoverRows(null, [], {}).length, 0);
  assert.deepEqual(['2027-03-09', '2028-01-01', '2027-12-31', undefined].map(M.releaseDay), ['03/09/27', '2028', '2027', ''], 'a year-only date reads as the year');
  const at = (id) => html.indexOf(`id="${id}"`);
  assert.ok(at('h-dnf') < at('h-discover') && at('h-discover') < at('h-years'), 'just above History, as on myTV');
  assert.equal((html.match(/class="strip-btn" data-strip="discover"/g) || []).length, 2);
}

console.log('test-books-discover: ok');
