// Pins myBooks' write path to Hardcover: api/_lib/bookupdate.mjs and
// api/fam.js `POST resource=bookupdate`. What is sent was settled by
// scripts/probe-hardcover-writes.mjs RUN 2/3, so these checks are about
// keeping to it:
//   - only progress_pages goes to update_user_book_read, only
//     review_markdown to update_user_book, except "finish with this
//     rating": rating (+ review) in one update_user_book, never with
//     progress, since Hardcover takes a rating as "finished" (RUN 2/3);
//   - only Currently Reading rows of the token's own user, checked on
//     Hardcover's copy;
//   - login first, then HARDCOVER_TOKEN, then the body, and nothing reaches
//     Hardcover before all three pass;
//   - Add a book (RUN 6): search writes nothing; an add sends only book_id,
//     the shelf's status (1, 2, 4 or 5, never 3 = Read) and Public, and is
//     refused for a book already in the library (Hardcover would move it);
//     the record shown matches the sync's.
// Offline: Hardcover is a fake fetch.

import assert from 'node:assert/strict';
import { validateBookUpdate, updateReadingBook, openRead, pageFields, progressPages, MAX_REVIEW_CHARS, HARDCOVER_ENDPOINT } from '../api/_lib/bookupdate.mjs';
import { HARDCOVER_ENDPOINT as SYNC_ENDPOINT, roundedPopularity as syncPopularity, toBookRecord, STATUS_KEYS } from './lib/hardcover.mjs';
import { validateBookResume, resumeBook, pauseBook, stopBook, rateBook, validateBookRate, PAUSED_STATUS_ID, MOVABLE_TO_READING } from '../api/_lib/bookupdate.mjs';
import { hardcoverQuery, retryAfterMs, callName, HARDCOVER_TIMEOUT_MS, ADD_READBACK_WAITS_MS } from '../api/_lib/bookupdate.mjs';
import { validateBookSearch, validateBookAdd, searchHit, searchBooks, addBook, addedRecord, ADD_SHELVES, roundedPopularity, SHELF_NAMES, SEARCH_RESULTS } from '../api/_lib/bookupdate.mjs';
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
  assert.deepEqual(validateBookUpdate({ userBookId: 5, rating: 4.5 }).value, { userBookId: 5, rating: 4.5 });
  assert.deepEqual(validateBookUpdate({ userBookId: 5, rating: 0.5, review: ' Done. ' }).value, { userBookId: 5, rating: 0.5, review: 'Done.' });
  const bad = [
    [{ userBookId: 5, pages: 10, percent: 50 }, /not both/],
    [{ userBookId: 5, percent: 100 }, /under 100/],
    [{ userBookId: 5, percent: -1 }, /percent/],
    [{ userBookId: 5, percent: '50' }, /percent/],
    [{ userBookId: 5, percent: NaN }, /percent/],
    [{ userBookId: 5 }, /Nothing to change/],
    [{ userBookId: 5, rating: 6 }, /half stars/],
    [{ userBookId: 5, rating: 0 }, /half stars/],
    [{ userBookId: 5, rating: 4.25 }, /half stars/],
    [{ userBookId: 5, rating: '4' }, /half stars/],
    [{ userBookId: 5, rating: 4, pages: 10 }, /without progress/],
    [{ userBookId: 5, rating: 4, percent: 50 }, /without progress/],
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
  assert.equal(openRead(row).id, 3, 'the unfinished read with the most progress');
  // RUN 8: resuming from Did Not Finish leaves the page-10 read open and opens an empty one.
  const dnfResumed = { user_book_reads: [{ id: 8140138, finished_at: null, progress: 2.58, progress_pages: 10 }, { id: 8140140, finished_at: null, progress: null, progress_pages: null }] };
  assert.equal(openRead(dnfResumed).id, 8140138, 'the read with the page, not the newer empty one');
  assert.equal(openRead({ user_book_reads: [{ id: 1, finished_at: null, progress: null }, { id: 2, finished_at: null, progress: null }] }).id, 2, 'a tie goes to the newest');
  assert.deepEqual(pageFields(row), { status: 'reading', progressPct: 6, progressPages: 20, review: { text: 'Nice.', date: '2026-12-07T20:13:44' } });
  assert.deepEqual(pageFields({ status_id: 3, has_review: false, review_raw: null, user_book_reads: [] }), { status: 'read', progressPct: null, progressPages: null, review: null, rating: null, finished: null, editionPages: null, popularity: null });
  assert.deepEqual(pageFields({ status_id: 3, rating: '4.5', has_review: false, user_book_reads: [{ id: 1, finished_at: '2024-01-01' }, { id: 2, finished_at: '2026-12-08' }] }),
    { status: 'read', progressPct: null, progressPages: null, review: null, rating: 4.5, finished: '2026-12-08', editionPages: null, popularity: null }, 'Read: rating and the newest finish, Reading-only fields cleared');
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
      if (variables.o.status_id !== undefined) current.status_id = variables.o.status_id;
      if (variables.o.review_markdown !== undefined) Object.assign(current, { review_raw: variables.o.review_markdown, has_review: true, reviewed_at: '2026-12-08T10:00:00' });
      // RUN 2/3: a rating moves Currently Reading to Read and finishes the read at 100%.
      if (variables.o.rating !== undefined) {
        Object.assign(current, { rating: variables.o.rating, status_id: 3, last_read_date: '2026-12-08' });
        for (const r of current.user_book_reads) if (r.finished_at == null) Object.assign(r, { finished_at: '2026-12-08', progress: 100, progress_pages: 309 });
      }
      data = { update_user_book: mutationError ? { id: null, error: mutationError } : { id: current.id, error: null } };
    } else if (query.includes('user_books(where')) {
      data = { user_books: current && variables.id === current.id && variables.u === current.user_id ? [current] : [] };
    } else throw new Error(`unexpected query ${query}`);
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  return { fetchImpl, calls, get row() { return current; } };
}
const READING = { id: 21639300, user_id: 214771, status_id: 2, has_review: false, review_raw: null, reviewed_at: null, user_book_reads: [{ id: 8100000, started_at: '2026-12-01', finished_at: null, progress: 3.2, progress_pages: 10 }] };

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
  // Finish with this rating: rating + review in ONE update_user_book, no read mutation.
  const hc = fakeHardcover({ row: READING });
  const out = await updateReadingBook('t', { userBookId: READING.id, rating: 4.5, review: 'Loved it.' }, hc.fetchImpl);
  const muts = hc.calls.filter((c) => c.query.startsWith('mutation'));
  assert.equal(muts.length, 1);
  assert.deepEqual(muts[0].variables, { id: READING.id, o: { rating: 4.5, review_markdown: 'Loved it.' } }, 'rating and review only, nothing else');
  assert.deepEqual(out, { userBookId: READING.id, status: 'read', progressPct: null, progressPages: null, review: { text: 'Loved it.', date: '2026-12-08T10:00:00' }, rating: 4.5, finished: '2026-12-08', editionPages: null, popularity: null });
  const lone = fakeHardcover({ row: READING });
  await updateReadingBook('t', { userBookId: READING.id, rating: 3 }, lone.fetchImpl);
  assert.deepEqual(lone.calls.find((c) => c.query.startsWith('mutation')).variables.o, { rating: 3 }, 'a rating alone sends no review');
  await assert.rejects(updateReadingBook('t', { userBookId: READING.id, rating: 3 }, fakeHardcover({ row: { ...READING, status_id: 3 } }).fetchImpl), (err) => err.status === 409, 'only a Currently Reading book is rated here');
}
{
  // Resume: ONLY status_id 2 on the user's own Paused row; the open read is read back.
  assert.equal(PAUSED_STATUS_ID, 4);
  assert.deepEqual(MOVABLE_TO_READING, [1, 4, 5], 'Want to Read, Paused, Did Not Finish; never from Read');
  assert.deepEqual(validateBookResume({ resource: 'bookresume', userBookId: 5 }).value, { userBookId: 5 });
  for (const [body, re] of [[{ userBookId: '5' }, /userBookId/], [{}, /userBookId/], [{ userBookId: 5, status_id: 3 }, /Unexpected/], [null, /userBookId/]]) assert.match(validateBookResume(body).error || '', re);
  const PAUSED = { ...READING, status_id: 4 };
  const hc = fakeHardcover({ row: PAUSED });
  const out = await resumeBook('t', { userBookId: PAUSED.id }, hc.fetchImpl);
  const muts = hc.calls.filter((c) => c.query.startsWith('mutation'));
  assert.equal(muts.length, 1);
  assert.deepEqual(muts[0].variables, { id: PAUSED.id, o: { status_id: 2 } }, 'status_id 2 and nothing else');
  assert.deepEqual(out, { userBookId: PAUSED.id, status: 'reading', progressPct: 3, progressPages: 10, review: null, started: '2026-12-01' });
  for (const status_id of [1, 5]) {
    const hc2 = fakeHardcover({ row: { ...READING, status_id } });
    assert.equal((await resumeBook('t', { userBookId: READING.id }, hc2.fetchImpl)).status, 'reading', `from status ${status_id}`);
    assert.deepEqual(hc2.calls.find((c) => c.query.startsWith('mutation')).variables.o, { status_id: 2 });
  }
  for (const status_id of [2, 3]) {
    const other = fakeHardcover({ row: { ...READING, status_id } });
    await assert.rejects(resumeBook('t', { userBookId: READING.id }, other.fetchImpl), (err) => err.status === 409 && /no longer on Want to Read, Paused or Did Not Finish/.test(err.message));
    assert.ok(!other.calls.some((c) => c.query.startsWith('mutation')), `status ${status_id}: nothing sent`);
  }
  await assert.rejects(resumeBook('t', { userBookId: 1 }, fakeHardcover({ row: PAUSED }).fetchImpl), (err) => err.status === 404);
}
{
  // Pause: ONLY status_id 4 on a Currently Reading row; the read (page 10) is read back (RUN 7).
  const hc = fakeHardcover({ row: READING });
  const out = await pauseBook('t', { userBookId: READING.id }, hc.fetchImpl);
  const muts = hc.calls.filter((c) => c.query.startsWith('mutation'));
  assert.equal(muts.length, 1);
  assert.deepEqual(muts[0].variables, { id: READING.id, o: { status_id: 4 } }, 'status_id 4 and nothing else');
  assert.deepEqual(out, { userBookId: READING.id, status: 'paused', progressPct: 3, progressPages: 10, review: null, started: '2026-12-01' });
  for (const status_id of [1, 3, 4, 5]) {
    const other = fakeHardcover({ row: { ...READING, status_id } });
    await assert.rejects(pauseBook('t', { userBookId: READING.id }, other.fetchImpl), (err) => err.status === 409 && /no longer Currently Reading/.test(err.message));
    assert.ok(!other.calls.some((c) => c.query.startsWith('mutation')), `status ${status_id}: nothing sent`);
  }
}
{
  // Did not finish: ONLY status_id 5, from Currently Reading or Paused.
  for (const status_id of [2, 4]) {
    const hc = fakeHardcover({ row: { ...READING, status_id } });
    const out = await stopBook('t', { userBookId: READING.id }, hc.fetchImpl);
    const muts = hc.calls.filter((c) => c.query.startsWith('mutation'));
    assert.equal(muts.length, 1);
    assert.deepEqual(muts[0].variables, { id: READING.id, o: { status_id: 5 } }, 'status_id 5 and nothing else');
    assert.equal(out.status, 'dnf');
  }
  for (const status_id of [1, 3, 5]) {
    const other = fakeHardcover({ row: { ...READING, status_id } });
    await assert.rejects(stopBook('t', { userBookId: READING.id }, other.fetchImpl), (err) => err.status === 409 && /no longer Currently Reading or Paused/.test(err.message));
    assert.ok(!other.calls.some((c) => c.query.startsWith('mutation')), `status ${status_id}: nothing sent`);
  }
}
{
  // Re-rate: ONLY rating, on a Read row; a finish date Hardcover moves is put back.
  const done = () => ({ ...READING, status_id: 3, rating: 3, last_read_date: '2026-03-04', user_book_reads: [{ id: 1, finished_at: '2026-03-04', progress: 100, progress_pages: 309 }] });
  for (const moves of [false, true]) {
    const hc = fakeHardcover({ row: done() });
    const fetchImpl = async (url, opt) => {
      const res = await hc.fetchImpl(url, opt);
      if (opt.body.includes('update_user_book(')) {
        hc.row.last_read_date = '2026-03-04';
        if (moves) Object.assign(hc.row.user_book_reads[0], { finished_at: '2026-12-25' });
      }
      return res;
    };
    const out = await rateBook('t', { userBookId: READING.id, rating: 4.5 }, fetchImpl);
    const muts = hc.calls.filter((c) => c.query.startsWith('mutation'));
    assert.deepEqual(muts[0].variables, { id: READING.id, o: { rating: 4.5 } }, 'the rating and nothing else');
    assert.equal(muts.length, moves ? 2 : 1);
    if (moves) assert.deepEqual(muts[1].variables, { id: 1, o: { finished_at: '2026-03-04' } });
    assert.equal(hc.row.user_book_reads[0].finished_at, '2026-03-04');
    assert.deepEqual(out, { userBookId: READING.id, rating: 4.5 });
  }
  // A last-read date that stays moved is reported, with what it was.
  const moved = fakeHardcover({ row: done() });
  assert.match((await rateBook('t', { userBookId: READING.id, rating: 5 }, moved.fetchImpl)).warning, /it was 2026-03-04/);
  for (const status_id of [1, 2, 4, 5]) {
    const other = fakeHardcover({ row: { ...done(), status_id } });
    await assert.rejects(rateBook('t', { userBookId: READING.id, rating: 4 }, other.fetchImpl), (err) => err.status === 409);
    assert.ok(!other.calls.some((c) => c.query.startsWith('mutation')), `status ${status_id}: nothing sent`);
  }
  assert.match(validateBookRate({ userBookId: 5, rating: 0 }).error, /half stars/);
  assert.match(validateBookRate({ userBookId: 5, rating: 4, review: 'x' }).error, /Unexpected/);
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

// ---- Want to Read: search and add (RUN 6) -------------------------------------
{
  assert.deepEqual(validateBookSearch({ resource: 'booksearch', query: '  piranesi   clarke ' }).value, { query: 'piranesi clarke' });
  for (const [body, re] of [[{ query: 'a' }, /two characters/], [{ query: 5 }, /two characters/], [{ query: 'x'.repeat(121) }, /120/], [{ query: 'ok', page: 2 }, /Unexpected/], [null, /two characters/]]) {
    assert.match(validateBookSearch(body).error || '', re);
  }
  assert.deepEqual(validateBookAdd({ resource: 'bookadd', bookId: 175280 }).value, { bookId: 175280, shelf: 'want' }, 'no shelf is Want to Read');
  for (const shelf of ['want', 'reading', 'paused', 'dnf', 'read']) assert.deepEqual(validateBookAdd({ bookId: 1, shelf }).value, { bookId: 1, shelf });
  assert.deepEqual(ADD_SHELVES, { want: 1, reading: 2, paused: 4, dnf: 5, read: 3 });
  // A Read add (the Finished card) may carry a finish date and a rating (RUN 10).
  const now = new Date('2026-12-08T20:00:00Z');
  assert.deepEqual(validateBookAdd({ bookId: 1, shelf: 'read', finished: '2026-11-15', rating: 4.5 }, now).value, { bookId: 1, shelf: 'read', finished: '2026-11-15', rating: 4.5 });
  assert.deepEqual(validateBookAdd({ bookId: 1, shelf: 'read', finished: '2026-12-09' }, now).value.finished, '2026-12-09', "tomorrow in UTC is today somewhere: the page sends its own local day");
  for (const [body, re] of [[{ finished: '2026-12-10' }, /not in the future/], [{ finished: '2026-02-30' }, /real date/], [{ finished: '11/15/2026' }, /YYYY-MM-DD/], [{ finished: '1899-12-31' }, /real date/], [{ rating: 6 }, /half stars/], [{ rating: 0 }, /half stars/], [{ rating: '4' }, /half stars/]]) {
    assert.match(validateBookAdd({ bookId: 1, shelf: 'read', ...body }, now).error || '', re, JSON.stringify(body));
  }
  for (const shelf of ['want', 'reading', undefined]) {
    assert.match(validateBookAdd({ bookId: 1, shelf, rating: 4 }, now).error || '', /only with shelf read/, `no rating on ${shelf}`);
    assert.match(validateBookAdd({ bookId: 1, shelf, finished: '2026-11-15' }, now).error || '', /only with shelf read/, `no finish date on ${shelf}`);
  }
  for (const [body, re] of [[{ bookId: '175280' }, /bookId/], [{ bookId: 0 }, /bookId/], [{ bookId: 1, status_id: 3 }, /Unexpected.*status_id/], [{ bookId: 1, privacy_setting_id: 3 }, /Unexpected/], [{}, /bookId/],
    [{ bookId: 1, shelf: 'Read' }, /shelf must be/], [{ bookId: 1, shelf: 3 }, /shelf must be/], [{ bookId: 1, shelf: 'toString' }, /shelf must be/], [{ bookId: 1, shelf: null }, /shelf must be/]]) {
    assert.match(validateBookAdd(body).error || '', re, JSON.stringify(body));
  }

  // The copy of roundedPopularity and the Want to Read record must match the sync's.
  for (const n of [null, 0, -3, 7, 99, 100, 149, 151, 9363, 20611, 123456]) assert.equal(roundedPopularity(n), syncPopularity(n), `roundedPopularity(${n})`);
  const row = { id: 21800000, status_id: 1, privacy_setting_id: 1, date_added: '2026-12-08', book: { id: 175280, title: 'Piranesi', subtitle: 'Piranesi', slug: 'piranesi', pages: 245, release_year: 2020, ratings_count: 9363, image: { url: 'https://assets.hardcover.app/x.jpg' }, contributions: [{ author: { name: 'Susanna Clarke' } }, { author: { name: 'Susanna Clarke' } }] } };
  assert.deepEqual(addedRecord({ ...row, user_book_reads: [] }), toBookRecord({ ...row, user_book_reads: [] }), 'the page shows the same record the next sync writes');
  const bare = { id: 1, status_id: 1, book: { id: 2 } };
  assert.deepEqual(addedRecord(bare), toBookRecord({ ...bare, user_book_reads: [] }));
  // RUN 2: a Currently Reading add opens a read started today; Paused/DNF alike.
  const reads = [{ started_at: '2026-12-08', finished_at: null, progress: 0, progress_pages: 0, edition_id: 77 }];
  for (const status_id of [2, 4, 5]) {
    const r = { ...row, status_id, last_read_date: null, user_book_reads: reads };
    assert.deepEqual(addedRecord(r, { 77: 271 }), toBookRecord(r, { 77: 271 }), `status ${status_id} record matches the sync's`);
  }
  assert.equal(addedRecord({ ...row, status_id: 2, user_book_reads: reads }, { 77: 271 }).editionPages, 271);
  for (const [id, name] of Object.entries(STATUS_KEYS)) assert.ok(SHELF_NAMES[id], `a shelf name for status ${id} (${name})`);

  assert.deepEqual(searchHit({ id: '175280', title: 'Piranesi', author_names: ['Susanna Clarke', 'Susanna Clarke'], release_year: 2019, pages: 245, image: { url: 'u' }, users_count: 9363, slug: 'piranesi' }),
    { bookId: 175280, title: 'Piranesi', authors: ['Susanna Clarke'], year: 2019, pages: 245, cover: 'u', readers: 9363, slug: 'piranesi' });
  assert.deepEqual(searchHit({ id: 9, users_count: 0 }), { bookId: 9, title: '(untitled)', readers: 0 }, 'zero readers kept: it marks a summary');
  assert.equal(searchHit({ id: 'x' }), null);
  assert.equal(searchHit(null), null);
}
function fakeLibrary({ library = [], books = [175280, 984550], insertError = null, searchError = null, readLag = 0, failDate = false, failRating = false } = {}) {
  const calls = [];
  let inserted = false;
  const rows = structuredClone(library);
  const fetchImpl = async (url, opt) => {
    const { query, variables } = JSON.parse(opt.body);
    calls.push({ query, variables });
    let data;
    if (query.includes('me {') && !query.includes('search(')) data = { me: [{ id: 214771 }] };
    else if (query.includes('search(')) {
      data = { me: [{ id: 214771 }], search: { error: searchError, results: { hits: [
        { document: { id: '984550', title: 'Piranesi by Susanna Clarke', author_names: ['William J. Collopy'], pages: 13, users_count: 24 } },
        { document: { id: '175280', title: 'Piranesi', author_names: ['Susanna Clarke'], release_year: 2019, pages: 245, users_count: 9363, image: { url: 'c' } } },
        { document: { id: '175280', title: 'Piranesi (dup)' } },
        { document: { title: 'no id' } },
      ] } } };
    } else if (query.includes('book_id: {_in')) data = { user_books: rows.filter((r) => r.user_id === variables.u && variables.ids.includes(r.book_id)).map((r) => ({ book_id: r.book_id, status_id: r.status_id })) };
    else if (query.includes('editions(where')) data = { editions: variables.id === 77 ? [{ id: 77, pages: 271 }] : [] };
    else if (query.includes('books(where: {id')) data = { books: books.includes(variables.id) ? [{ id: variables.id }] : [] };
    else if (query.includes('insert_user_book')) {
      if (!insertError) inserted = true;
      if (!insertError) rows.push({ id: 21800000, user_id: 214771, book_id: variables.o.book_id, status_id: variables.o.status_id, privacy_setting_id: variables.o.privacy_setting_id, date_added: '2026-12-08', user_book_reads: [2, 4].includes(variables.o.status_id) ? [{ id: 900, started_at: '2026-12-08', finished_at: null, progress: 0, progress_pages: 0, edition_id: 77 }] : variables.o.status_id === 3 ? [{ id: 901, started_at: null, finished_at: '2026-12-08', progress: 100, progress_pages: 245, edition_id: 77 }] : [], book: { id: variables.o.book_id, title: 'Piranesi', slug: 'piranesi', pages: 245, ratings_count: 9363, contributions: [{ author: { name: 'Susanna Clarke' } }] } });
      data = { insert_user_book: insertError ? { id: null, error: insertError } : { id: 21800000, error: null } };
    } else if (query.includes('update_user_book_read')) {
      // RUN 10: only finished_at, on the Read add's one finished read.
      const read = rows.flatMap((r) => r.user_book_reads || []).find((x) => x.id === variables.id);
      if (!failDate && read) read.finished_at = variables.o.finished_at;
      data = { update_user_book_read: failDate ? { id: null, error: 'nope' } : { id: variables.id, error: null } };
    } else if (query.includes('update_user_book(')) {
      const row = rows.find((r) => r.id === variables.id);
      if (!failRating && row) Object.assign(row, variables.o);
      data = { update_user_book: failRating ? { id: null, error: 'nope' } : { id: variables.id, error: null } };
    } else if (query.includes('user_books(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}')) {
      // readLag: reads right after the insert don't see it yet (Hardcover's lag).
      const lagging = inserted && readLag > 0 && readLag--;
      data = { user_books: lagging ? [] : rows.filter((r) => r.user_id === variables.u && r.book_id === variables.b) };
    }
    else throw new Error(`unexpected query ${query}`);
    return new Response(JSON.stringify({ data }), { status: 200 });
  };
  return { fetchImpl, calls, rows };
}
{
  const hc = fakeLibrary({ library: [{ id: 1, user_id: 214771, book_id: 175280, status_id: 3 }, { id: 2, user_id: 99, book_id: 984550, status_id: 1 }] });
  const out = await searchBooks('t', { query: 'piranesi clarke' }, hc.fetchImpl);
  assert.deepEqual(out.results.map((r) => [r.bookId, r.shelf || null]), [[984550, null], [175280, 'Read']], "deduped, id-less hits dropped, Hardcover's order kept, own shelf marked (not another user's)");
  assert.equal(hc.calls.find((c) => c.query.includes('search(')).variables.n, SEARCH_RESULTS);
  assert.ok(!hc.calls.some((c) => c.query.startsWith('mutation')), 'search writes nothing');
  await assert.rejects(searchBooks('t', { query: 'x y' }, fakeLibrary({ searchError: 'boom' }).fetchImpl), /search failed: boom/);
  // `me` rides in the search request: two calls a search, not three (the
  // Free tier's per-second limit, probe RUN 9).
  assert.equal(hc.calls.length, 2, 'search = (me + search) + the shelf lookup');
}
{
  // hardcoverQuery's retries (probe RUN 9: ~100ms a call normally, yet the
  // page once saw a ~30s search and then "fetch failed").
  const noWait = { wait: async () => {}, log: () => {} };
  const ok = () => new Response(JSON.stringify({ data: { me: [{ id: 1 }] } }), { status: 200 });
  const limited = () => new Response(JSON.stringify({ error: 'Too Many Requests', message: "API rate limit exceeded for tier 'Free'. Try again in 1 seconds." }), { status: 429 });
  const dropped = () => { throw new TypeError('fetch failed', { cause: new Error('other side closed') }); };
  const scripted = (...steps) => { const sent = []; return { sent, fetchImpl: async (url, opt) => { sent.push(JSON.parse(opt.body).query); assert.ok(opt.signal, 'every call carries a timeout signal'); return steps.shift()(); } }; };

  let f = scripted(dropped, ok);
  assert.deepEqual(await hardcoverQuery('t', '{ me { id } }', {}, f.fetchImpl, noWait), { me: [{ id: 1 }] }, 'a query is retried once after a dropped connection');
  f = scripted(dropped, dropped);
  await assert.rejects(hardcoverQuery('t', '{ me { id } }', {}, f.fetchImpl, noWait), /didn't answer \(other side closed\), twice/);
  assert.equal(f.sent.length, 2, 'only once');

  f = scripted(dropped, ok);
  await assert.rejects(hardcoverQuery('t', 'mutation { x }', {}, f.fetchImpl, noWait), /may or may not have been made\. Reload/, 'a mutation is never resent after no answer: it may have landed, and a re-add MOVES a book');
  assert.equal(f.sent.length, 1);

  const waits = [];
  f = scripted(limited, limited, ok);
  assert.ok(await hardcoverQuery('t', 'mutation { x }', {}, f.fetchImpl, { wait: async (ms) => { waits.push(ms); }, log: () => {} }), 'a 429 is a refusal, so even a mutation is resent');
  assert.deepEqual(waits, [1000, 1000], "waits as long as Hardcover's message says");
  f = scripted(limited, limited, limited, ok);
  await assert.rejects(hardcoverQuery('t', '{ me { id } }', {}, f.fetchImpl, noWait), /limiting how often/);
  assert.equal(f.sent.length, 3, 'two retries on 429, then a plain message');

  assert.equal(retryAfterMs('Try again in 2 seconds.'), 2000);
  assert.equal(retryAfterMs('Try again in 60 seconds.'), 3000, 'capped, so a request never sits for a minute');
  assert.equal(retryAfterMs('nothing useful'), 1000);

  // A stall is cut off by the timeout, then retried (a query). The timeout's
  // timer doesn't hold Node's event loop open, so this interval does.
  const hold = setInterval(() => {}, 1000);
  let calls = 0;
  const stallThenOk = async (url, opt) => {
    calls++;
    if (calls === 1) return new Promise((_, reject) => opt.signal.addEventListener('abort', () => reject(opt.signal.reason)));
    return ok();
  };
  assert.ok(await hardcoverQuery('t', '{ me { id } }', {}, stallThenOk, { timeoutMs: 20, log: () => {} }));
  assert.equal(calls, 2, 'a stalled call times out and is retried');
  calls = 0;
  await assert.rejects(hardcoverQuery('t', 'mutation { x }', {}, stallThenOk, { timeoutMs: 20, log: () => {} }), /no answer within 0s.*may or may not/);
  clearInterval(hold);

  // The log: one line per failed, retried or slow call, naming the call,
  // never the token or the variables (a search's text is the user's).
  const lines = [];
  f = scripted(dropped, ok);
  await hardcoverQuery('SECRET-TOKEN', 'query($q: String!) { me { id } search(query: $q) { results } }', { q: 'my private search' }, f.fetchImpl, { wait: async () => {}, log: (l) => lines.push(l) });
  assert.equal(lines.length, 1, 'the retried call logs; the answered retry does not');
  assert.match(lines[0], /^\[hardcover\] query me attempt 1: transport error \(TypeError: other side closed\), retrying after \d+ms$/);
  assert.ok(!/SECRET|private/.test(lines.join()), 'no token, no variables');
  lines.length = 0;
  f = scripted(limited, ok);
  await hardcoverQuery('t', 'mutation($o: X!) { insert_user_book(object: $o) { id } }', {}, f.fetchImpl, { wait: async () => {}, log: (l) => lines.push(l) });
  assert.match(lines[0], /^\[hardcover\] mutation insert_user_book attempt 1: HTTP 429, retrying/);
  lines.length = 0;
  f = scripted(ok);
  await hardcoverQuery('t', '{ me { id } }', {}, f.fetchImpl, { log: (l) => lines.push(l) });
  assert.deepEqual(lines, [], 'a quick answer logs nothing');
  assert.equal(callName('{ me { id } }'), 'query me');
  assert.ok(HARDCOVER_TIMEOUT_MS >= 5000, 'far above the ~100ms a call takes');
}
{
  const hc = fakeLibrary();
  const book = await addBook('t', { bookId: 175280 }, hc.fetchImpl);
  const muts = hc.calls.filter((c) => c.query.startsWith('mutation'));
  assert.equal(muts.length, 1);
  assert.deepEqual(muts[0].variables, { o: { book_id: 175280, status_id: 1, privacy_setting_id: 1 } }, 'added as Want to Read, Public, nothing else');
  assert.deepEqual(book, { id: 21800000, bookId: 175280, slug: 'piranesi', title: 'Piranesi', authors: ['Susanna Clarke'], pages: 245, status: 'want', dateAdded: '2026-12-08', popularity: 9400 });

  // RUN 6: an add on a book already in the library MOVES it. Never sent.
  for (const status of [1, 2, 3, 4, 5]) {
    const lib = fakeLibrary({ library: [{ id: 1, user_id: 214771, book_id: 175280, status_id: status }] });
    await assert.rejects(addBook('t', { bookId: 175280, shelf: 'reading' }, lib.fetchImpl), (err) => {
      assert.equal(err.status, 409);
      assert.match(err.message, new RegExp(`already on your ${SHELF_NAMES[status]} shelf`));
      return true;
    });
    assert.ok(!lib.calls.some((c) => c.query.startsWith('mutation')), `a book on shelf ${status} is never re-added`);
  }
  const lib = fakeLibrary();
  await assert.rejects(addBook('t', { bookId: 5 }, lib.fetchImpl), (err) => err.status === 404 && /no book with that id/.test(err.message));
  assert.ok(!lib.calls.some((c) => c.query.startsWith('mutation')));
  await assert.rejects(addBook('t', { bookId: 175280 }, fakeLibrary({ insertError: 'nope' }).fetchImpl), /refused the add: nope/);
  // Each card's shelf is the status sent; Reading/Paused read the edition's pages.
  for (const [shelf, status] of Object.entries(ADD_SHELVES)) {
    const lib = fakeLibrary();
    const added = await addBook('t', { bookId: 175280, shelf }, lib.fetchImpl);
    assert.deepEqual(lib.calls.find((c) => c.query.startsWith('mutation')).variables, { o: { book_id: 175280, status_id: status, privacy_setting_id: 1 } }, `${shelf}: status ${status}, Public, nothing else`);
    assert.equal(added.status, shelf);
    if (status === 2 || status === 4) assert.deepEqual([added.started, added.progressPages, added.editionPages], ['2026-12-08', 0, 271], `${shelf}: the opened read and its edition`);
    if (status === 3) assert.deepEqual([added.finished, added.rating, added.popularity], ['2026-12-08', undefined, undefined], 'read: finished today by Hardcover, unrated, no popularity (not a Read field)');
  }
  // A Read add with a past finish date and a rating: one insert, then ONLY
  // finished_at on the read and ONLY rating on the book (RUN 10).
  {
    const lib = fakeLibrary();
    const added = await addBook('t', { bookId: 175280, shelf: 'read', finished: '2026-11-15', rating: 4.5 }, lib.fetchImpl);
    const muts = lib.calls.filter((c) => c.query.startsWith('mutation')).map((c) => c.variables);
    assert.deepEqual(muts, [{ o: { book_id: 175280, status_id: 3, privacy_setting_id: 1 } }, { id: 901, o: { finished_at: '2026-11-15' } }, { id: 21800000, o: { rating: 4.5 } }]);
    assert.deepEqual([added.status, added.finished, added.rating, added.warning], ['read', '2026-11-15', 4.5, undefined]);
  }
  {
    const lib = fakeLibrary();
    await addBook('t', { bookId: 175280, shelf: 'read', finished: '2026-12-08' }, lib.fetchImpl);
    assert.equal(lib.calls.filter((c) => c.query.startsWith('mutation')).length, 1, "today's date is Hardcover's own: nothing more is sent");
  }
  {
    // A follow-up that fails leaves the add standing, with a warning.
    const added = await addBook('t', { bookId: 175280, shelf: 'read', finished: '2026-11-15', rating: 3 }, fakeLibrary({ failRating: true }).fetchImpl);
    assert.deepEqual([added.status, added.finished, added.rating], ['read', '2026-11-15', undefined]);
    assert.match(added.warning, /the rating couldn't be set\. Set it in Hardcover/);
    const both = await addBook('t', { bookId: 175280, shelf: 'read', finished: '2026-11-15', rating: 3 }, fakeLibrary({ failRating: true, failDate: true }).fetchImpl);
    assert.match(both.warning, /the finish date and rating couldn't be set\. Set them in Hardcover/);
    const late = await addBook('t', { bookId: 175280, shelf: 'read', rating: 3 }, fakeLibrary({ readLag: 99 }).fetchImpl, { wait: async () => {} });
    assert.ok(late.pending && /rating weren't set/.test(late.warning), 'not readable yet: nothing set, and the page is told');
  }
}
{
  // Hardcover's reads lag its writes: the read-back is retried, and a row
  // still unreadable is reported as added (pending), never as an error.
  const waits = [];
  const noWait = { wait: async (ms) => { waits.push(ms); } };
  let lib = fakeLibrary({ readLag: 2 });
  const late = await addBook('t', { bookId: 175280 }, lib.fetchImpl, noWait);
  assert.equal(late.title, 'Piranesi', 'found on the third read');
  assert.deepEqual(waits, ADD_READBACK_WAITS_MS.slice(0, 2));
  waits.length = 0;
  lib = fakeLibrary({ readLag: 99 });
  const pending = await addBook('t', { bookId: 175280, shelf: 'paused' }, lib.fetchImpl, noWait);
  assert.deepEqual(pending, { pending: true, bookId: 175280, userBookId: 21800000, shelf: 'paused' });
  assert.deepEqual(waits, ADD_READBACK_WAITS_MS, 'gives up after the last wait');
  assert.equal(lib.calls.filter((c) => c.query.startsWith('mutation')).length, 1, 'the insert is never resent');
  assert.ok(ADD_READBACK_WAITS_MS.reduce((a, b) => a + b, 0) <= 5000, 'a few seconds at most');
}
{
  // Gating for the two new resources: login, token and body before Hardcover.
  async function call(body, token, fetchFn, method = 'POST') {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method, query: method === 'GET' ? body : {}, body: method === 'POST' ? body : {}, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, fetchFn);
    return res;
  }
  const saved = { ...process.env };
  process.env.SESSION_SECRET = 'test-secret';
  process.env.HARDCOVER_TOKEN = 'hc-secret';
  const good = createToken('test-secret');
  let hits = 0;
  const hc = fakeLibrary();
  const counting = async (...a) => { hits++; return hc.fetchImpl(...a); };
  try {
    for (const body of [{ resource: 'booksearch', query: 'piranesi' }, { resource: 'bookadd', bookId: 175280 }, { resource: 'bookresume', userBookId: 5 }, { resource: 'bookpause', userBookId: 5 }, { resource: 'bookstop', userBookId: 5 }, { resource: 'bookrate', userBookId: 5, rating: 4 }]) {
      assert.equal((await call(body, null, counting)).code, 401, `${body.resource}: no login → 401`);
      assert.equal((await call(body, 'bogus', counting)).code, 401);
      assert.equal((await call({ resource: body.resource }, null, counting, 'GET')).code, 405, `${body.resource}: GET refused`);
    }
    assert.equal((await call({ resource: 'booksearch', query: 'p' }, good, counting)).code, 400);
    assert.equal((await call({ resource: 'bookadd', bookId: 175280, status_id: 3 }, good, counting)).code, 400, 'no raw status id');
    assert.equal((await call({ resource: 'bookadd', bookId: 175280, shelf: 'want', rating: 4 }, good, counting)).code, 400, 'a rating only with the Read shelf');
    assert.equal(hits, 0, 'nothing reached Hardcover before login and body passed');
    const found = await call({ resource: 'booksearch', query: 'piranesi' }, good, counting);
    assert.equal(found.code, 200);
    assert.equal(found.body.search.results.length, 2);
    const added = await call({ resource: 'bookadd', bookId: 175280 }, good, counting);
    assert.equal(added.code, 200, JSON.stringify(added.body));
    assert.equal(added.body.book.status, 'want');
    assert.equal(added.headers['Cache-Control'], 'no-store');
    const again = await call({ resource: 'bookadd', bookId: 175280 }, good, counting);
    assert.equal(again.code, 409, 'the second add is refused: the book is now on Want to Read');
    assert.ok(!JSON.stringify([found.body, added.body, again.body]).includes('hc-secret'));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

console.log('test-books-write: ok');
