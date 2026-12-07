// Pins myBooks' write path to Hardcover: api/_lib/bookupdate.mjs and
// api/fam.js `POST resource=bookupdate`. What is sent was settled by
// scripts/probe-hardcover-writes.mjs RUN 2/3, so these checks are about
// keeping to it:
//   - only progress_pages goes to update_user_book_read, only
//     review_markdown to update_user_book (never a rating: on a Currently
//     Reading book Hardcover takes it as "finished");
//   - only Currently Reading rows of the token's own user, checked on
//     Hardcover's copy;
//   - login first, then HARDCOVER_TOKEN, then the body, and nothing reaches
//     Hardcover before all three pass.
// Offline: Hardcover is a fake fetch.

import assert from 'node:assert/strict';
import { validateBookUpdate, updateReadingBook, openRead, pageFields, progressPages, MAX_REVIEW_CHARS, HARDCOVER_ENDPOINT } from '../api/_lib/bookupdate.mjs';
import { HARDCOVER_ENDPOINT as SYNC_ENDPOINT } from './lib/hardcover.mjs';
import handler, { validTokenText } from '../api/fam.js';
import { createToken } from '../api/_lib/auth.mjs';

// The endpoint's GraphQL call is a copy of the sync's (see bookupdate.mjs).
assert.equal(HARDCOVER_ENDPOINT, SYNC_ENDPOINT, 'bookupdate.mjs and lib/hardcover.mjs call the same endpoint');
for (const f of ['../api/_lib/bookupdate.mjs', '../api/fam.js']) {
  const src = (await import('node:fs')).readFileSync(new URL(f, import.meta.url), 'utf8');
  assert.ok(!/from '\.\.\/(\.\.\/)?scripts\//.test(src), `${f} must not import from scripts/ (vercel.json's ignoreCommand doesn't watch it)`);
}

// ---- validateBookUpdate ------------------------------------------------------
{
  assert.deepEqual(validateBookUpdate({ resource: 'bookupdate', userBookId: 5, pages: 10 }).value, { userBookId: 5, pages: 10 });
  assert.deepEqual(validateBookUpdate({ userBookId: 5, review: '  Good.  ' }).value, { userBookId: 5, review: 'Good.' });
  assert.deepEqual(validateBookUpdate({ userBookId: 5, pages: 0, review: 'x' }).value, { userBookId: 5, pages: 0, review: 'x' });
  assert.deepEqual(validateBookUpdate({ userBookId: 5, percent: 42.5 }).value, { userBookId: 5, percent: 42.5 });
  assert.deepEqual(validateBookUpdate({ userBookId: 5, percent: 0 }).value, { userBookId: 5, percent: 0 });
  const bad = [
    [{ userBookId: 5, pages: 10, percent: 50 }, /not both/],
    [{ userBookId: 5, percent: 100 }, /under 100/],
    [{ userBookId: 5, percent: -1 }, /percent/],
    [{ userBookId: 5, percent: '50' }, /percent/],
    [{ userBookId: 5, percent: NaN }, /percent/],
    [{ userBookId: 5 }, /Nothing to change/],
    [{ userBookId: 5, rating: 4 }, /Unexpected field.*rating/],
    [{ userBookId: 5, pages: 10, status_id: 3 }, /Unexpected field/],
    [{ userBookId: '5', pages: 1 }, /userBookId/],
    [{ userBookId: 0, pages: 1 }, /userBookId/],
    [{ userBookId: 5, pages: -1 }, /pages/],
    [{ userBookId: 5, pages: 1.5 }, /pages/],
    [{ userBookId: 5, pages: '12' }, /pages/],
    [{ userBookId: 5, review: '   ' }, /non-empty/],
    [{ userBookId: 5, review: 7 }, /non-empty/],
    [{ userBookId: 5, review: 'x'.repeat(MAX_REVIEW_CHARS + 1) }, /longer/],
    [null, /userBookId/],
  ];
  for (const [body, re] of bad) assert.match(validateBookUpdate(body).error || '', re, JSON.stringify(body)?.slice(0, 60));
}

// ---- progressPages: percent → pages, never the last page (RUN 5) -----------
{
  assert.deepEqual(progressPages({ percent: 50 }, 309), { pages: 155 }, 'RUN 5: 155 of 309 read back as 50.16%');
  assert.deepEqual(progressPages({ percent: 0 }, 309), { pages: 0 });
  assert.deepEqual(progressPages({ percent: 99.9 }, 309), { pages: 308 }, 'rounding never reaches the last page');
  assert.deepEqual(progressPages({ percent: 99.9 }, 1), { pages: 0 });
  assert.match(progressPages({ percent: 50 }, null).error, /no page count/);
  assert.match(progressPages({ percent: 50 }, 0).error, /no page count/);
  assert.deepEqual(progressPages({ pages: 308 }, 309), { pages: 308 });
  assert.match(progressPages({ pages: 309 }, 309).error, /end of this edition.*mark the book Read/, 'the last page finishes the book');
  assert.match(progressPages({ pages: 400 }, 309).error, /end of this edition/);
  assert.deepEqual(progressPages({ pages: 400 }, null), { pages: 400 }, 'no edition count: pages pass as Hardcover would take them');
}

// ---- openRead / pageFields ---------------------------------------------------
{
  const row = { id: 9, status_id: 2, has_review: true, review_raw: ' Nice. ', reviewed_at: '2026-12-07T20:13:44', user_book_reads: [
    { id: 1, finished_at: '2025-01-01', progress: 100, progress_pages: 300 },
    { id: 3, finished_at: null, progress: 6.47, progress_pages: 20 },
    { id: 2, finished_at: null, progress: 1, progress_pages: 3 },
  ] };
  assert.equal(openRead(row).id, 3, 'the newest unfinished read');
  assert.deepEqual(pageFields(row), { status: 'reading', progressPct: 6, progressPages: 20, review: { text: 'Nice.', date: '2026-12-07T20:13:44' } });
  assert.deepEqual(pageFields({ status_id: 3, has_review: false, review_raw: null, user_book_reads: [] }), { status: 'read', progressPct: null, progressPages: null, review: null });
}

// ---- updateReadingBook against a fake Hardcover ------------------------------
function fakeHardcover({ row, me = [{ id: 214771 }], mutationError = null } = {}) {
  const calls = [];
  let current = row ? structuredClone(row) : null;
  const fetchImpl = async (url, opt) => {
    const { query, variables } = JSON.parse(opt.body);
    calls.push({ query, variables, auth: opt.headers.authorization });
    let data;
    if (query.includes('me {')) data = { me };
    else if (query.includes('editions(where')) data = { editions: variables.id === 31675283 ? [{ id: 31675283, pages: 309 }] : [] };
    else if (query.includes('update_user_book_read')) {
      const read = current.user_book_reads.find((r) => r.id === variables.id);
      Object.assign(read, variables.o, { progress: (variables.o.progress_pages / 309) * 100 });
      data = { update_user_book_read: mutationError ? { id: null, error: mutationError } : { id: read.id, error: null } };
    } else if (query.includes('update_user_book(')) {
      Object.assign(current, { review_raw: variables.o.review_markdown, has_review: true, reviewed_at: '2026-12-08T10:00:00' });
      data = { update_user_book: mutationError ? { id: null, error: mutationError } : { id: current.id, error: null } };
    } else if (query.includes('user_books(where')) {
      data = { user_books: current && variables.id === current.id && variables.u === current.user_id ? [current] : [] };
    } else throw new Error(`unexpected query ${query}`);
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  return { fetchImpl, calls, get row() { return current; } };
}
const READING = { id: 21639300, user_id: 214771, status_id: 2, has_review: false, review_raw: null, reviewed_at: null, user_book_reads: [{ id: 8100000, finished_at: null, progress: 3.2, progress_pages: 10 }] };

{
  const hc = fakeHardcover({ row: READING });
  const out = await updateReadingBook('Bearer tok', { userBookId: READING.id, pages: 20, review: 'Loving it.' }, hc.fetchImpl);
  assert.deepEqual(out, { userBookId: READING.id, status: 'reading', progressPct: 6, progressPages: 20, review: { text: 'Loving it.', date: '2026-12-08T10:00:00' } });
  const muts = hc.calls.filter((c) => c.query.startsWith('mutation'));
  assert.equal(muts.length, 2);
  assert.deepEqual(muts[0].variables, { id: 8100000, o: { progress_pages: 20 } }, 'progress: ONLY progress_pages, on the open read');
  assert.deepEqual(muts[1].variables, { id: READING.id, o: { review_markdown: 'Loving it.' } }, 'review: ONLY review_markdown');
  assert.ok(!hc.calls.some((c) => /rating|status_id\s*:/.test(JSON.stringify(c.variables))), 'never a rating or a status');
  assert.ok(hc.calls.every((c) => c.auth === 'Bearer tok'), 'the token is sent once, prefix not doubled');
  const lookup = hc.calls.find((c) => c.query.includes('user_books(where'));
  assert.equal(lookup.variables.u, 214771, 'the row is looked up for the token\'s own user');
}
{
  // pages only → no review mutation; review only → no read mutation.
  const a = fakeHardcover({ row: READING });
  await updateReadingBook('t', { userBookId: READING.id, pages: 11 }, a.fetchImpl);
  assert.equal(a.calls.filter((c) => c.query.includes('update_user_book(')).length, 0);
  const b = fakeHardcover({ row: READING });
  await updateReadingBook('t', { userBookId: READING.id, review: 'x' }, b.fetchImpl);
  assert.equal(b.calls.filter((c) => c.query.includes('update_user_book_read')).length, 0);
}
async function refused(row, value, status, re, extra = {}) {
  const hc = fakeHardcover({ row, ...extra });
  await assert.rejects(updateReadingBook('t', value, hc.fetchImpl), (err) => {
    assert.equal(err.status, status, err.message);
    assert.match(err.message, re);
    return true;
  });
  return hc;
}
{
  let hc = await refused({ ...READING, status_id: 3 }, { userBookId: READING.id, review: 'x' }, 409, /no longer Currently Reading/);
  assert.ok(!hc.calls.some((c) => c.query.startsWith('mutation')), 'a book that moved on is never written');
  hc = await refused({ ...READING, user_id: 1 }, { userBookId: READING.id, pages: 5 }, 404, /not in your Hardcover library/);
  assert.ok(!hc.calls.some((c) => c.query.startsWith('mutation')), "someone else's row is never written");
  await refused(READING, { userBookId: 999, pages: 5 }, 404, /not in your/);
  await refused({ ...READING, user_book_reads: [{ id: 1, finished_at: '2026-01-01', progress: 100, progress_pages: 300 }] }, { userBookId: READING.id, pages: 5 }, 409, /no open read/);
  await refused(READING, { userBookId: READING.id, pages: 5 }, 502, /no user/, { me: [] });
  // An *IdType error inside `data` is a failure, not a success.
  const hc2 = fakeHardcover({ row: READING, mutationError: 'not allowed' });
  await assert.rejects(updateReadingBook('t', { userBookId: READING.id, pages: 5 }, hc2.fetchImpl), /refused the progress update: not allowed/);
}

// ---- api/fam.js resource=bookupdate: gating order -----------------------------
{
  async function call(method, { body, query, token, fetchFn } = {}) {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method, query: query || {}, body: body || {}, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, fetchFn);
    return res;
  }
  const saved = { ...process.env };
  process.env.SESSION_SECRET = 'test-secret';
  delete process.env.HARDCOVER_TOKEN;
  const good = createToken('test-secret');
  let hits = 0;
  const counting = async (...args) => { hits++; return hc.fetchImpl(...args); };
  const hc = fakeHardcover({ row: READING });
  const body = { resource: 'bookupdate', userBookId: READING.id, pages: 42 };
  try {
    assert.equal((await call('GET', { query: { resource: 'bookupdate' } })).code, 405, 'GET is refused');
    assert.equal((await call('POST', { body, fetchFn: counting })).code, 401, 'no login → 401');
    assert.equal((await call('POST', { body, token: 'bogus', fetchFn: counting })).code, 401);
    const noTok = await call('POST', { body, token: good, fetchFn: counting });
    assert.equal(noTok.code, 503, 'no HARDCOVER_TOKEN → 503');
    assert.match(noTok.body.error, /HARDCOVER_TOKEN/);
    // The first real save failed inside fetch on a "…" in the token
    // (8230 at index 25 of the Authorization header). Caught before fetch now.
    assert.equal(validTokenText('Bearer abc.DEF-123_xyz'), true);
    assert.equal(validTokenText('eyJhbGciOiJIUzI1NiIs…'), false, 'a shortened copy');
    assert.equal(validTokenText('abc def'), false, 'a space inside');
    assert.equal(validTokenText('  '), false);
    process.env.HARDCOVER_TOKEN = 'eyJhbGciOiJIUzI1NiIs…';
    const mangled = await call('POST', { body, token: good, fetchFn: counting });
    assert.equal(mangled.code, 503);
    assert.match(mangled.body.error, /shortened or mangled/);
    assert.ok(!mangled.body.error.includes('eyJ'), 'the token is never echoed');
    process.env.HARDCOVER_TOKEN = 'hc-secret';
    const badBody = await call('POST', { body: { ...body, rating: 5 }, token: good, fetchFn: counting });
    assert.equal(badBody.code, 400, 'a rating is refused');
    assert.equal(hits, 0, 'nothing reached Hardcover before login, token and body all passed');
    const ok = await call('POST', { body, token: good, fetchFn: counting });
    assert.equal(ok.code, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.book.progressPages, 42);
    assert.equal(ok.headers['Cache-Control'], 'no-store');
    assert.ok(hc.calls.every((c) => c.auth === 'Bearer hc-secret'));
    const gone = await call('POST', { body: { ...body, userBookId: 1 }, token: good, fetchFn: counting });
    assert.equal(gone.code, 404);
    assert.ok(!JSON.stringify(gone.body).includes('hc-secret'), 'the token never appears in an answer');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

// ---- percent and the last page, end to end -----------------------------------
{
  const withEdition = { ...READING, user_book_reads: [{ ...READING.user_book_reads[0], edition_id: 31675283 }] };
  const hc = fakeHardcover({ row: withEdition });
  const out = await updateReadingBook('t', { userBookId: READING.id, percent: 50 }, hc.fetchImpl);
  const mut = hc.calls.find((c) => c.query.includes('update_user_book_read'));
  assert.deepEqual(mut.variables, { id: 8100000, o: { progress_pages: 155 } }, 'percent is sent as pages of the read\'s edition, never as `progress`');
  assert.equal(out.progressPages, 155);
  assert.equal(out.editionPages, 309, 'the edition count rides along for the page');
  let hc2 = await refused(withEdition, { userBookId: READING.id, pages: 309 }, 409, /end of this edition/);
  assert.ok(!hc2.calls.some((c) => c.query.startsWith('mutation')), 'the last page is never sent');
  hc2 = await refused(READING, { userBookId: READING.id, percent: 50 }, 409, /no page count/);
  assert.ok(!hc2.calls.some((c) => c.query.startsWith('mutation')));
}

console.log('test-books-write: ok');
