// Pins mybooks.html's pure logic (the "mybooks-logic" script block), run in a
// vm without a browser, plus a pass over the committed data/books.json so a
// sync that changes the record shape is caught here rather than on screen.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const html = readFileSync(new URL('../mybooks.html', import.meta.url), 'utf8');
const m = html.match(/<script id="mybooks-logic">([\s\S]*?)<\/script>/);
assert.ok(m, 'mybooks.html keeps its logic in <script id="mybooks-logic">');
const ctx = {};
vm.createContext(ctx);
vm.runInContext(m[1], ctx);
const M = ctx.MyBooks;

// ---- sortNewest: dated first (newest), then undated by dateAdded ----------
{
  const books = [
    { title: 'B', finished: '2024-01-01' },
    { title: 'A', dateAdded: '2025-01-01' },
    { title: 'C', finished: '2026-03-01' },
    { title: 'D', dateAdded: '2023-01-01' },
  ];
  assert.deepEqual(M.sortNewest(books).map(b => b.title), ['C', 'B', 'A', 'D']);
}

// ---- sortTopRated: rating desc, unrated last, ties by newest ---------------
{
  const books = [
    { title: 'x', rating: 4, finished: '2020-01-01' },
    { title: 'y' , finished: '2026-01-01' },
    { title: 'z', rating: 4.5, finished: '2019-01-01' },
    { title: 'w', rating: 4, finished: '2025-01-01' },
  ];
  assert.deepEqual(M.sortTopRated(books).map(b => b.title), ['z', 'w', 'x', 'y']);
}

// ---- perYear: gaps filled with 0, undated counted --------------------------
{
  const py = M.perYear([{ finished: '2021-05-01' }, { finished: '2023-01-01T00:00:00' }, { finished: '2023-02-01' }, {}]);
  assert.deepEqual(JSON.parse(JSON.stringify(py)), { years: [{ year: 2021, n: 1 }, { year: 2022, n: 0 }, { year: 2023, n: 2 }], undated: 1 });
  assert.deepEqual(JSON.parse(JSON.stringify(M.perYear([]))), { years: [], undated: 0 });
}

// ---- ratings, stars, excerpt, dates ----------------------------------------
{
  assert.deepEqual(JSON.parse(JSON.stringify(M.ratingBuckets([{ rating: 4 }, { rating: 4.5 }, { rating: 4 }, {}]))), [{ rating: 4.5, n: 1 }, { rating: 4, n: 2 }]);
  assert.equal(M.stars(3.5), '★★★½');
  assert.equal(M.stars(5), '★★★★★');
  assert.equal(M.stars(null), '');
  assert.deepEqual({ ...M.excerpt('short', 280) }, { text: 'short', cut: false });
  const long = M.excerpt('word '.repeat(100), 50);
  assert.ok(long.cut && long.text.endsWith('…') && long.text.length <= 51, 'cut at a word, with an ellipsis');
  assert.equal(M.shortDate('2026-12-04'), 'Dec 4, 2026');
  assert.equal(M.shortDate('2026-01-01T00:00:00'), 'Jan 1, 2026', 'a calendar date, never shifted by time zone');
  assert.equal(M.shortDate(undefined), '');
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(M.timeAgo('2026-12-05T11:30:00Z', now), '30 min ago');
  assert.equal(M.timeAgo('2026-12-05T09:00:00Z', now), '3 hours ago');
  assert.equal(M.timeAgo('2026-12-01T12:00:00Z', now), '4 days ago');
  assert.equal(M.timeAgo('garbage', now), '');
  assert.equal(M.bookUrl({ slug: 'the-forever-war' }), 'https://hardcover.app/books/the-forever-war');
  assert.equal(M.bookUrl({}), null);
  assert.equal(M.progressLine({ progressPct: 40, progressPages: 100, pages: 250, started: '2026-11-01' }), '40% · page 100 of 250 · started Nov 1, 2026');
}

// ---- the committed snapshot: every book has what the page needs -----------
{
  const snap = JSON.parse(readFileSync(new URL('../data/books.json', import.meta.url), 'utf8'));
  assert.ok(Array.isArray(snap.books));
  const g = M.byStatus(snap.books);
  for (const b of snap.books) {
    assert.ok(b.id != null && typeof b.title === 'string' && b.title, `book ${b.id} has a title`);
    assert.ok(M.STATUS_ORDER.includes(b.status), `book ${b.id}: status "${b.status}" is one the page shows`);
    if (b.rating != null) assert.equal(typeof b.rating, 'number');
    if (b.authors) assert.ok(Array.isArray(b.authors));
  }
  for (const k of M.STATUS_ORDER) assert.equal(g[k].length, snap.counts[k] || 0, `counts.${k} matches the books`);
}

console.log('test-mybooks: ok');
