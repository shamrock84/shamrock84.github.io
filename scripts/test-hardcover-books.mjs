// Pins scripts/lib/hardcover.mjs and scripts/fetch-books.mjs: the Hardcover
// library → data/books.json conversion behind myBooks. Rows here mirror
// what probe-hardcover.mjs RUN 2 saw from the real API.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toBookRecord, roundedPopularity, POPULARITY_SHELVES, LIBRARY_QUERY, buildBooks, serializeBooks, looksTruncated, bareToken, hardcoverQuery, fetchHardcoverLibrary, fetchEditionPages, PUBLIC_PRIVACY_ID } from './lib/hardcover.mjs';

const row = (over = {}) => ({
  id: 1, status_id: 3, rating: '4.5', review: null, review_raw: '', has_review: false, reviewed_at: null,
  date_added: '2023-01-23', last_read_date: null, privacy_setting_id: 1,
  created_at: '2026-12-05T01:09:16Z', // the import day; must never surface
  user_book_reads: [],
  book: { id: 10, title: 'The Forever War', subtitle: 'Private Mandella', slug: 'the-forever-war', pages: 203, release_year: 1974,
    image: { url: 'https://assets.hardcover.app/a.jpg' }, cached_image: { url: 'https://assets.hardcover.app/a.jpg' },
    contributions: [{ author: { name: 'Joe Haldeman' } }] },
  ...over,
});

// ---- a Read book: rating as a number, dates, empty fields dropped ----------
{
  const r = toBookRecord(row({ user_book_reads: [
    { started_at: '2024-01-02', finished_at: '2024-02-01', progress: 100 },
    { started_at: '2025-05-01', finished_at: '2025-06-01', progress: 100 },
  ] }));
  assert.equal(r.status, 'read');
  assert.equal(r.rating, 4.5, 'numeric, not the API\'s string');
  assert.equal(r.finished, '2025-06-01', 'the latest finished read');
  assert.equal(r.started, '2025-05-01');
  assert.equal(r.dateAdded, '2023-01-23', 'date_added, never created_at');
  assert.ok(!JSON.stringify(r).includes('2026-12-05'), 'the import day never appears');
  assert.deepEqual(r.authors, ['Joe Haldeman']);
  assert.equal(r.subtitle, 'Private Mandella');
  assert.ok(!('progressPct' in r), 'no progress on a finished book');
  assert.ok(!('review' in r), 'no review without has_review');
}

// ---- no finish date in reads: falls back to last_read_date, else absent ----
{
  assert.equal(toBookRecord(row({ last_read_date: '2021-02-20' })).finished, '2021-02-20');
  assert.ok(!('finished' in toBookRecord(row())), 'half the Read shelf has no date; the key is simply absent');
}

// ---- Paused / Reading: progress from the open read ------------------------
{
  const r = toBookRecord(row({ status_id: 4, rating: null, user_book_reads: [
    { started_at: '2026-12-04', finished_at: null, progress: 20.4, progress_pages: 52 },
    { started_at: '2020-01-01', finished_at: '2020-02-01', progress: 100, progress_pages: 203 },
  ] }));
  assert.equal(r.status, 'paused');
  assert.equal(r.progressPct, 20);
  assert.equal(r.progressPages, 52, 'the open read, not the finished one');
  assert.ok(!('rating' in r));
  assert.equal(toBookRecord(row({ status_id: 2, user_book_reads: [{ finished_at: null, progress: 70, progress_pages: 910 }] })).progressPct, 70);
}

// ---- covers: image, else cached_image, else absent (6 of 164 at RUN 2) -----
{
  assert.equal(toBookRecord(row({ book: { ...row().book, image: null, cached_image: { url: 'https://c/x.jpg' } } })).cover, 'https://c/x.jpg');
  assert.ok(!('cover' in toBookRecord(row({ book: { ...row().book, image: null, cached_image: {} } }))));
}

// ---- reviews: text from review_raw, else review; only with has_review ------
{
  assert.deepEqual(toBookRecord(row({ has_review: true, review_raw: '  Loved it.  ', reviewed_at: '2026-11-01' })).review, { text: 'Loved it.', date: '2026-11-01' });
  assert.equal(toBookRecord(row({ has_review: true, review_raw: '', review: 'From the other field' })).review.text, 'From the other field');
  assert.ok(!('review' in toBookRecord(row({ has_review: true, review_raw: '', review: null }))), 'has_review with no text is no review');
}

// ---- statuses, including an unknown id ------------------------------------
{
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(s => toBookRecord(row({ status_id: s })).status), ['want', 'reading', 'read', 'paused', 'dnf', 'status-9']);
}

// ---- buildBooks: private rows never leave Hardcover; stable order; counts --
{
  const out = buildBooks([row({ id: 3 }), row({ id: 1, status_id: 1 }), row({ id: 2, privacy_setting_id: 3 })]);
  assert.equal(PUBLIC_PRIVACY_ID, 1);
  assert.deepEqual(out.books.map(b => b.id), [1, 3], 'id order; the private row is gone');
  assert.equal(out.hidden, 1);
  assert.deepEqual(out.counts, { want: 1, read: 1 });
  assert.ok(!JSON.stringify(out).includes('"id":2'), 'nothing of the private row remains');
}

// ---- serializeBooks: valid JSON, one book per line --------------------------
{
  const snap = { version: 1, updatedAt: 'x', ...buildBooks([row({ id: 1 }), row({ id: 2 })]) };
  const text = serializeBooks(snap);
  assert.deepEqual(JSON.parse(text), snap, 'round-trips');
  const bookLines = text.split('\n').filter(l => l.startsWith('  {'));
  assert.equal(bookLines.length, 2, 'one line per book');
  assert.ok(text.endsWith('\n'));
  assert.deepEqual(JSON.parse(serializeBooks({ version: 1, books: [] })).books, [], 'an empty library still serializes');
}

// ---- the truncation guard ---------------------------------------------------
{
  assert.equal(looksTruncated(164, 0), true);
  assert.equal(looksTruncated(164, 81), true);
  assert.equal(looksTruncated(164, 160), false, 'a few books moving to private is fine');
  assert.equal(looksTruncated(0, 0), false, 'first run');
  assert.equal(looksTruncated(5, 0), false, 'too small to judge');
}

// ---- the client: token prefix, me as an array, errors surfaced -------------
{
  assert.equal(bareToken('Bearer abc'), 'abc');
  assert.equal(bareToken(' abc '), 'abc');
  const calls = [];
  const fake = (replies) => async (url, opts) => {
    calls.push(opts);
    const body = replies.shift();
    return { ok: body.status === 200, status: body.status, text: async () => JSON.stringify(body.json) };
  };
  const lib = await fetchHardcoverLibrary('Bearer tok', fake([
    { status: 200, json: { data: { me: [{ id: 7, username: 'reader' }] } } },
    { status: 200, json: { data: { user_books: [row()] } } },
  ]));
  assert.equal(lib.username, 'reader');
  assert.equal(lib.rows.length, 1);
  assert.equal(calls[0].headers.authorization, 'Bearer tok', 'no doubled prefix');
  assert.equal(JSON.parse(calls[1].body).variables.u, 7);
  await assert.rejects(hardcoverQuery('t', '{x}', {}, fake([{ status: 200, json: { errors: [{ message: 'bad field' }] } }])), /bad field/);
  await assert.rejects(hardcoverQuery('t', '{x}', {}, fake([{ status: 429, json: { error: 'throttled' } }])), /HTTP 429/, 'a reply with no data is an error (probe RUN 1)');
}

// ---- fetch-books.mjs end to end, with a fake Hardcover ----------------------
{
  const dir = mkdtempSync(join(tmpdir(), 'books-'));
  const out = join(dir, 'books.json');
  const mock = join(dir, 'mock.mjs');
  const script = fileURLToPath(new URL('./fetch-books.mjs', import.meta.url));
  const run = (env, rows) => {
    writeFileSync(mock, `const rows = ${JSON.stringify(rows)};
globalThis.fetch = async (url, opts) => {
  const q = JSON.parse(opts.body).query;
  const json = q.includes('me {') ? { data: { me: [{ id: 7, username: 'reader' }] } } : rows === 'fail' ? { errors: [{ message: 'unauthorized' }] } : { data: { user_books: rows } };
  return { ok: true, status: 200, text: async () => JSON.stringify(json) };
};`);
    return spawnSync(process.execPath, ['--import', mock, script], { encoding: 'utf8', env: { ...process.env, BOOKS_PATH: out, ...env } });
  };
  try {
    const many = Array.from({ length: 20 }, (_, i) => row({ id: i + 1 }));
    let r = run({ HARDCOVER_TOKEN: '' }, many);
    assert.notEqual(r.status, 0, 'no token is a failure');
    assert.equal(existsSync(out), false);

    r = run({ HARDCOVER_TOKEN: 't' }, many);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const first = readFileSync(out, 'utf8');
    assert.equal(JSON.parse(first).books.length, 20);

    r = run({ HARDCOVER_TOKEN: 't' }, many);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /not rewritten/);
    assert.equal(readFileSync(out, 'utf8'), first, 'unchanged library: identical file, updatedAt kept');

    r = run({ HARDCOVER_TOKEN: 't' }, 'fail');
    assert.notEqual(r.status, 0, 'a Hardcover error fails the run');
    assert.match(r.stdout, /unauthorized/);
    assert.equal(readFileSync(out, 'utf8'), first, 'and leaves the file');

    r = run({ HARDCOVER_TOKEN: 't' }, many.slice(0, 3));
    assert.notEqual(r.status, 0, 'a library that shrank by more than half is refused');
    assert.equal(readFileSync(out, 'utf8'), first);

    r = run({ HARDCOVER_TOKEN: 't' }, [...many.slice(0, 19), row({ id: 20, rating: '3' })]);
    assert.equal(r.status, 0);
    const changed = readFileSync(out, 'utf8');
    assert.notEqual(changed, first, 'a rating change rewrites the file');
    assert.equal(changed.split('\n').filter((l, i) => l !== first.split('\n')[i]).length, 2, 'as a two-line diff: updatedAt and that book');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}


// ---- popularity: every shelf but Read, rounded so it doesn't churn the file
{
  assert.ok(/\bratings_count\b/.test(LIBRARY_QUERY), 'the query asks for ratings_count');
  assert.equal(roundedPopularity(12345), 12000);
  assert.equal(roundedPopularity(12499), 12000);
  assert.equal(roundedPopularity(987), 990);
  assert.equal(roundedPopularity(150), 150);
  assert.equal(roundedPopularity(42), 42);
  assert.equal(roundedPopularity(0), null);
  assert.equal(roundedPopularity(null), null);
  assert.equal(roundedPopularity('x'), null);
  const want = toBookRecord(row({ status_id: 1, book: { ...row().book, ratings_count: 54321 } }));
  assert.equal(want.popularity, 54000, 'kept on a Want to read book');
  assert.deepEqual(POPULARITY_SHELVES, ['want', 'reading', 'paused', 'dnf']);
  for (const status_id of [2, 4, 5]) {
    assert.equal(toBookRecord(row({ status_id, book: { ...row().book, ratings_count: 54321 } })).popularity, 54000, `kept on status ${status_id}`);
  }
  const read = toBookRecord(row({ status_id: 3, book: { ...row().book, ratings_count: 54321 } }));
  assert.ok(!('popularity' in read), 'left off Read');
  assert.ok(!('popularity' in toBookRecord(row({ status_id: 1 }))), 'absent when Hardcover has no count');
}

// ---- edition page counts: Now reading and Paused, from the open read ------
// Piranesi showed "52% · page 141 of 245": 245 is the book, ~271 the
// edition read, and Hardcover's % is computed from the edition.
{
  assert.ok(/user_book_reads \{[^}]*\bedition_id\b/.test(LIBRARY_QUERY), 'the query asks for the read\'s edition_id');
  const reading = row({ status_id: 2, book: { ...row().book, pages: 245 }, user_book_reads: [
    { finished_at: null, progress: 52, progress_pages: 141, edition_id: 30480426 },
    { finished_at: '2020-01-01', progress: 100, progress_pages: 245, edition_id: 1 },
  ] });
  const r = toBookRecord(reading, { 30480426: 271, 1: 245 });
  assert.equal(r.editionPages, 271, 'the open read\'s edition');
  assert.equal(r.pages, 245, 'the book\'s own count stays');
  assert.ok(!('editionPages' in toBookRecord(reading)), 'absent when unknown');
  assert.ok(!('editionPages' in toBookRecord(row({ status_id: 3, user_book_reads: [{ finished_at: '2020-01-01', edition_id: 1 }] }), { 1: 245 })), 'only Now reading and Paused');
  assert.equal(toBookRecord(row({ status_id: 4, user_book_reads: [{ finished_at: null, edition_id: 9 }] }), { 9: 300 }).editionPages, 300, 'Paused too');
  assert.equal(buildBooks([{ ...reading, privacy_setting_id: 1 }], { 30480426: 271 }).books[0].editionPages, 271);

  const calls = [];
  const reply = (json) => async (url, opts) => { calls.push(JSON.parse(opts.body)); return { ok: true, status: 200, text: async () => JSON.stringify(json) }; };
  const rows = [reading, row({ status_id: 4, user_book_reads: [{ finished_at: null, edition_id: 9 }] }), row({ status_id: 3, user_book_reads: [{ finished_at: '2020-01-01', edition_id: 5 }] })];
  let got = await fetchEditionPages('t', rows, reply({ data: { editions: [{ id: 30480426, pages: 271 }, { id: 9, pages: null }] } }));
  assert.deepEqual(calls[0].variables, { ids: [30480426, 9] }, 'open reads of Reading/Paused only, once each');
  assert.deepEqual(got, { editionPages: { 30480426: 271 }, editionError: null }, 'no count → left out');
  got = await fetchEditionPages('t', rows, reply({ errors: [{ message: 'nope' }] }));
  assert.deepEqual(got.editionPages, {});
  assert.match(got.editionError, /nope/, 'a failed lookup degrades, never throws');
  got = await fetchEditionPages('t', rows, reply({ data: { user_books: [] } }));
  assert.deepEqual(got, { editionPages: {}, editionError: null }, 'an odd answer is just "no counts"');
  calls.length = 0;
  got = await fetchEditionPages('t', [row({ status_id: 3 })], reply({}));
  assert.equal(calls.length, 0, 'no Reading/Paused book, no request');
}

console.log('test-hardcover-books: ok');
