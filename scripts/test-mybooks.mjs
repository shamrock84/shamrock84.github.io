// Pins mybooks.html's pure logic (the "mybooks-logic" script block), run in a
// vm without a browser, plus a pass over the committed data/books.json so a
// sync that changes the record shape is caught here rather than on screen.
//
// Also its Admin tab's backing on api/fam.js (`bookstasks` / `booksquicklinks`):
// the books keys colliding with another page's, who may do what (quick-links
// GET public, the tasks GET and every POST login-gated), the page reaching
// another site's resources, and BOOKS_TASKS=1 not reaching the task scripts.
// And the header: the count line and the sync button (api/trigger-sync.js
// ?target=books, whose own tests are in test-api-rate-limits.mjs).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import handler, { TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY } from '../api/fam.js';
import { TASKS_KEY as VIKINGS_TASKS_KEY, QUICKLINKS_KEY as VIKINGS_QUICKLINKS_KEY } from '../api/vikings.js';
import { TASKS_KEY as BANGERS_TASKS_KEY, QUICKLINKS_KEY as BANGERS_QUICKLINKS_KEY } from '../api/bangers.js';
import { createToken } from '../api/_lib/auth.mjs';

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

// ---- booksInYear: one year's Read books, in the order read ---------------
{
  const read = [
    { title: 'b', finished: '2023-06-01' }, { title: 'a', finished: '2023-06-01' },
    { title: 'c', finished: '2023-01-15T00:00:00' }, { title: 'd', finished: '2022-12-31' }, { title: 'e' },
  ];
  assert.deepEqual(M.booksInYear(read, 2023).map(b => b.title), ['c', 'a', 'b'], 'earliest first, title breaks ties');
  assert.deepEqual(M.booksInYear(read, 2021), [], 'an empty year');
  assert.equal(M.booksInYear(read, 2023).length, M.perYear(read).years.find(y => y.year === 2023).n, 'matches the bar');
}

// ---- booksWithRating: one rating's books, any shelf, newest first --------
{
  const books = [
    { title: 'a', rating: 4, finished: '2020-01-01' }, { title: 'b', rating: 4, finished: '2024-01-01' },
    { title: 'c', rating: 4.5, finished: '2025-01-01' }, { title: 'd', rating: 4, status: 'dnf' }, { title: 'e' },
  ];
  assert.deepEqual(M.booksWithRating(books, 4).map(b => b.title), ['b', 'a', 'd'], 'dated newest first, undated after');
  assert.deepEqual(M.booksWithRating(books, 3), [], 'nobody rated 3');
  assert.equal(M.booksWithRating(books, 4).length, M.ratingBuckets(books).find(r => r.rating === 4).n, 'matches the row');
}

// ---- yearPage: ten years at a time, latest first, full windows -----------
{
  const yrs = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ year: from + i, n: 1 }));
  const span = (pg) => [pg.shown[0]?.year, pg.shown.at(-1)?.year];
  assert.equal(M.YEAR_WINDOW, 10);
  const few = M.yearPage(yrs(2021, 2026), 0);
  assert.deepEqual(span(few), [2021, 2026], 'six years all show');
  assert.equal(few.earlier, null); assert.equal(few.later, null);
  const all = yrs(2004, 2026); // 23 years: three pages
  const latest = M.yearPage(all, 0);
  assert.deepEqual(span(latest), [2017, 2026], 'opens on the latest ten');
  assert.equal(latest.later, null, 'nothing later');
  const back1 = M.yearPage(all, latest.earlier);
  assert.deepEqual(span(back1), [2007, 2016], 'back a whole window');
  const back2 = M.yearPage(all, back1.earlier);
  assert.deepEqual(span(back2), [2004, 2013], 'the oldest window is still a full ten, overlapping');
  assert.equal(back2.earlier, null, 'nothing earlier');
  assert.deepEqual(span(M.yearPage(all, back2.later)), [2007, 2016], 'forward retraces the same windows');
  assert.deepEqual(span(M.yearPage(all, 99)), [2004, 2013], 'an out-of-range page clamps');
  assert.deepEqual(span(M.yearPage(all, undefined)), [2017, 2026], 'no page is the latest');
  assert.deepEqual(M.yearPage([], null).shown.length, 0);
}

// ---- sortRecent: latest start (else added) first, then title ----------------
{
  const books = [
    { title: 'Old start', started: '2024-01-01', dateAdded: '2026-05-01' },
    { title: 'B', dateAdded: '2025-01-01' },
    { title: 'A', dateAdded: '2025-01-01' },
    { title: 'New start', started: '2026-06-01', dateAdded: '2020-01-01' },
    { title: 'Undated' },
  ];
  assert.deepEqual([...M.sortRecent(books)].map(b => b.title), ['New start', 'A', 'B', 'Old start', 'Undated']);
  assert.ok(html.includes("pagedFill('reading', M.sortRecent("), 'reading sorts by recent activity');
  for (const id of ['paused', 'dnf']) assert.ok(html.includes(`pagedFill('${id}', M.sortShelf(`), `${id} has a sort toggle`);
  const rated = [{ title: 'a', started: '2026-03-01' }, { title: 'b', started: '2026-02-01', rating: 3 }, { title: 'c', started: '2026-01-01', rating: 5 }];
  const order = (s, r) => [...M.sortShelf(rated, s, r)].map(b => b.title).join('');
  assert.deepEqual([order('recent'), order('recent', true), order('rating'), order('rating', true)], ['abc', 'cba', 'cba', 'bca']);
  const data = { books: [{ id: 1, status: 'want' }, { id: 2, status: 'read' }] };
  const out = M.removeBook(data, 1);
  assert.deepEqual([[...out.books].map(b => b.id), { ...out.counts }], [[2], { read: 1 }]);
  assert.ok(html.includes("$('want-note').textContent = countNote(want.length, all.length);"), 'the Want to read note is just the count (or shown of all)');
}

// ---- readSince: earliest finished or added year among Read books -----------
{
  assert.equal(M.readSince([{ finished: '2023-04-01', dateAdded: '2026-12-05' }, { dateAdded: '2021-06-14' }, {}]), 2021);
  assert.equal(M.readSince([{ finished: '2019-01-01T00:00:00', dateAdded: '2022-01-01' }]), 2019);
  assert.equal(M.readSince([{}, { finished: 'garbage' }]), null);
  assert.equal(M.readSince([]), null);
}

{
  const books = [{ title: 'old', finished: '2020-01-01', rating: 5 }, { title: 'new', finished: '2025-01-01', rating: 2 }, { title: 'none' }];
  const titles = (sort, rev) => [...M.sortFinished(books, sort, rev)].map(b => b.title);
  assert.deepEqual(titles('recent', false), ['new', 'old', 'none']);
  assert.deepEqual(titles('recent', true), ['old', 'new', 'none'], 'undated stays last');
  assert.deepEqual(titles('rating', false), ['old', 'new', 'none']);
  assert.deepEqual(titles('rating', true), ['new', 'old', 'none'], 'unrated stays last');
}

// ---- the header: no Hardcover pill, a login-gated books sync button ---------
{
  assert.ok(!html.includes('Open in Hardcover'), 'the "Open in Hardcover" pill is gone');
  assert.ok(html.includes('id="books-count"') && html.includes("' and counting'"), 'the "X books read since Y and counting" line');
  assert.ok(/api\/trigger-sync\?target=books'/.test(html), 'the sync button dispatches the books target, never the rosters sync');
  assert.ok(/id="sync-btn" class="hidden"/.test(html), 'the sync button starts hidden (login-gated)');
  assert.ok(/var LIST_PAGE = 5;/.test(html), 'every list pages at five');
  for (const id of ['reading', 'paused', 'want', 'dnf']) {
    assert.ok(html.includes(`id="${id}-pager"`) && html.includes(`pagedFill('${id}'`), `${id} is paged`);
  }
  assert.ok(!html.includes('want-more'), "Want to read's Show all button is gone (the pager replaced it)");
  for (const id of ['finished', 'reviews']) {
    assert.ok(new RegExp(`class="strip [^"]*" id="${id}"`).test(html), `${id} is a one-row strip`);
    assert.equal((html.match(new RegExp(`class="strip-btn" data-strip="${id}"`, 'g')) || []).length, 2, `${id} has a ‹ and a › arrow`);
  }
  assert.ok(!html.includes('finished-more'), "Finished's Show more button is gone (the strip replaced it)");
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
  assert.equal(M.shortDate('2026-12-04'), '12/04/26');
  assert.equal(M.shortDate('2026-01-01T00:00:00'), '01/01/26', 'a calendar date, never shifted by time zone');
  assert.equal(M.shortDate(undefined), '');
  const now = Date.parse('2026-12-05T12:00:00Z');
  assert.equal(M.timeAgo('2026-12-05T11:30:00Z', now), '30 min ago');
  assert.equal(M.timeAgo('2026-12-05T09:00:00Z', now), '3 hours ago');
  assert.equal(M.timeAgo('2026-12-01T12:00:00Z', now), '4 days ago');
  assert.equal(M.timeAgo('garbage', now), '');
  assert.equal(M.bookUrl({ slug: 'the-forever-war' }), 'https://hardcover.app/books/the-forever-war');
  assert.equal(M.bookUrl({}), null);
  assert.equal(M.progressLine({ progressPct: 40, progressPages: 100, pages: 250, started: '2026-11-01' }), '40% · page 100 of 250 · started 11/01/26');
  assert.equal(M.progressLine({ progressPct: 52, progressPages: 141, pages: 245, editionPages: 271 }), '52% · page 141 of 271', 'the edition being read, when known');
  assert.equal(M.totalPages({ pages: 245 }), 245);
  assert.equal(M.totalPages({}), null);
}

// ---- Update form: Save sends progress only, when it changed ------------------
{
  const book = { id: 7, status: 'reading', progressPct: 4, progressPages: 10, pages: 300, review: { text: 'Old.', date: '2026-12-01' } };
  const body = (mode, p) => JSON.parse(JSON.stringify(M.editPayload(book, mode, p)));
  assert.deepEqual(body('pages', '25'), { body: { userBookId: 7, pages: 25 } }, 'pages only');
  assert.deepEqual(body('pages', '0'), { body: { userBookId: 7, pages: 0 } }, 'page 0 is a value');
  assert.deepEqual(body('pages', ''), { error: 'Nothing changed.' }, 'blank progress leaves it alone');
  assert.deepEqual(body('pages', '10'), { error: 'Nothing changed.' });
  assert.match(body('pages', '12a').error, /whole number/);
  assert.match(body('pages', '-3').error, /whole number/);
  assert.match(body('pages', '2.5').error, /whole number/);
  // Percent: sent as `percent` (the server converts to pages), never 100.
  assert.deepEqual(body('percent', '50'), { body: { userBookId: 7, percent: 50 } });
  assert.deepEqual(body('percent', '42.5'), { body: { userBookId: 7, percent: 42.5 } });
  assert.deepEqual(body('percent', '4'), { error: 'Nothing changed.' }, 'same percentage as shown');
  assert.match(body('percent', '100').error, /100% .*marks the book Read/);
  assert.match(body('percent', '150').error, /100%/);
  assert.match(body('percent', '5%').error, /must be a number/);
  assert.ok(!('pages' in (M.editPayload(book, 'percent', '50').body || {})), 'a percentage is never sent as pages');
  assert.deepEqual(JSON.parse(JSON.stringify(M.editPayload({ id: 8 }, 'pages', '5'))), { body: { userBookId: 8, pages: 5 } }, 'no progress yet');
  const sent = M.editPayload(book, 'pages', '25', 'New review').body;
  assert.ok(!('rating' in sent) && !('review' in sent), 'Save never sends a rating or a review: those finish the book');
}

// ---- Moves: myGames' round buttons, per list ---------------------------------
{
  assert.ok(html.includes("(paused ? moves(['resume', 'stop'], b) : readingActions(b))"), 'Paused: resume and stop; Reading: its own group; logged in only');
  assert.ok(html.includes("box.append(update, moveButton(b, 'pause'), finish, moveButton(b, 'stop'));"), 'Reading: Update, pause, finish, stop');
  assert.ok(html.includes("auth() && auth().loggedIn() ? moves(['resume'], b) : null,"), 'Did not finish rows get ▶, logged in');
  assert.ok(html.includes("el('div', { class: 'book-actions' }, [moveButton(b, 'resume'), removeButton(b)])"), 'Want to read rows get ▶ and −');
  assert.ok(html.includes("resume: { resource: 'bookresume'") && html.includes("pause: { resource: 'bookpause'") && html.includes("stop: { resource: 'bookstop'"), 'each move has its resource');
  assert.ok(!html.includes("'added ' + M.shortDate"), 'Want to read rows no longer show the added date');
  assert.ok(html.includes("resource: m.resource, userBookId: b.id"), 'posts only the userBookId');
}

// ---- The totals jump to their cards, below the quick links toolbar ------------
{
  for (const [label, id] of [['Reading', 'h-reading'], ['Finished this year', 'h-finished'], ['Finished', 'h-finished'], ['Want to read', 'h-want']]) {
    assert.ok(new RegExp(`'${label}', '${id}'`).test(html), `${label} jumps to #${id}'s card`);
  }
  assert.ok(html.includes("el('button', { type: 'button', class: 'stat'"), 'each total is a button');
  assert.ok(html.includes("var bar = $('quicklinks');") && html.includes('- barH - JUMP_GAP'), "the toolbar's height is measured at the click and left clear");
}

// ---- Pause from the Update form ------------------------------------------------
{
  assert.ok(html.includes("[save, pause, cancel, msg]"), 'Pause sits with Save progress and Cancel');
  assert.ok(html.includes("postHardcover({ resource: 'bookpause', userBookId: b.id })"), 'posts only the userBookId');
  assert.ok(/var saved = built\.body\s*\? postHardcover\(Object\.assign\(\{ resource: 'bookupdate' \}, built\.body\)\)/.test(html), 'a changed page is saved before pausing');
}

// ---- Rate & finish: its own payload, never with progress -----------------------
{
  const fp = (b, r, t) => JSON.parse(JSON.stringify(M.finishPayload(b, r, t)));
  assert.deepEqual(fp({ id: 7 }, 4.5, ''), { body: { userBookId: 7, rating: 4.5 } });
  assert.deepEqual(fp({ id: 7, review: { text: 'Old.' } }, 3, ' Old. '), { body: { userBookId: 7, rating: 3 } }, 'an unchanged review is not resent');
  assert.deepEqual(fp({ id: 7, review: { text: 'Old.' } }, 5, 'New.'), { body: { userBookId: 7, rating: 5, review: 'New.' } });
  assert.match(fp({ id: 7, review: { text: 'Old.' } }, 5, '').error, /delete a review/);
  for (const bad of [null, 0, 6, 4.25, '4']) assert.match(fp({ id: 7 }, bad, '').error, /Pick a rating/, String(bad));
  assert.equal(M.nextRating(null, 4), 4);
  assert.equal(M.nextRating(4, 4), 3.5, 'the same star again: a half less');
  assert.equal(M.nextRating(3.5, 4), 4, 'and back');
  assert.equal(M.nextRating(4, 2), 2);
  assert.equal(M.nextRating(1, 1), 0.5);
  assert.ok(html.includes("text: 'Finish with this rating'") && html.includes('window.confirm('), 'finishing is its own button, confirmed');
}

// ---- Update form: mergeBook patches the page's copy -------------------------
{
  const data = { updatedAt: 'u', counts: { reading: 2, read: 1 }, books: [
    { id: 1, status: 'reading', progressPct: 3, progressPages: 10, title: 'A' },
    { id: 2, status: 'reading', title: 'B' },
    { id: 3, status: 'read', title: 'C' },
  ] };
  const merged = M.mergeBook(data, 1, { userBookId: 1, status: 'reading', progressPct: 7, progressPages: 20, review: { text: 'Hi', date: 'd' } });
  assert.deepEqual(JSON.parse(JSON.stringify(merged.books[0])), { id: 1, status: 'reading', progressPct: 7, progressPages: 20, title: 'A', review: { text: 'Hi', date: 'd' } });
  assert.equal(merged.books[1], data.books[1], 'other books untouched');
  assert.equal(data.books[0].progressPages, 10, 'the original is not mutated');
  assert.equal(merged.updatedAt, 'u');
  const moved = M.mergeBook(data, 2, { status: 'read', progressPct: null, progressPages: null, review: null });
  assert.deepEqual(JSON.parse(JSON.stringify(moved.books[1])), { id: 2, status: 'read', title: 'B' }, 'null fields are dropped, like the sync');
  assert.deepEqual(JSON.parse(JSON.stringify(moved.counts)), { reading: 1, read: 2 }, 'counts follow a status change');
}

// ---- Update form: wired to bookupdate, never a rating -----------------------
{
  assert.ok(html.includes("resource: 'bookupdate'"), 'the Update form posts resource=bookupdate');
  // Save posts editPayload only; a rating (which finishes the book in
  // Hardcover) and the review go only through the confirmed Finish button.
  const submitSrc = html.slice(html.indexOf("form.addEventListener('submit'", html.indexOf('function editForm')), html.indexOf("finish.addEventListener('click'", html.indexOf('function editForm')));
  assert.ok(submitSrc.includes('M.editPayload(') && !/rating|review/i.test(submitSrc), 'Save never sends a rating or a review');
  assert.ok(html.includes("var update = editButton(b, box);") && html.split("editButton(b").length === 3, 'Update only on Reading');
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

// ---- Admin: the books keys are their own ---------------------------------
{
  const books = [BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY];
  const others = [TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, VIKINGS_TASKS_KEY, VIKINGS_QUICKLINKS_KEY, BANGERS_TASKS_KEY, BANGERS_QUICKLINKS_KEY];
  for (const k of books) assert.ok(!others.includes(k), `${k} is shared with another page`);
  assert.notEqual(BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY);
}

// ---- Admin: who may do what -------------------------------------------------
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
    assert.equal(await call('GET', { query: { resource: 'booksquicklinks' } }), 500, 'quick-links GET is public');
    assert.equal(await call('GET', { query: { resource: 'bookstasks' } }), 401, 'tasks GET needs a login');
    assert.equal(await call('GET', { query: { resource: 'bookstasks' }, token: 'bogus' }), 401);
    assert.equal(await call('GET', { query: { resource: 'bookstasks' }, token: good }), 500);
    assert.equal(await call('POST', { body: { resource: 'booksquicklinks', links: [] } }), 401, 'every POST needs a login');
    assert.equal(await call('POST', { body: { resource: 'bookstasks', tasks: {} } }), 401);
    assert.equal(await call('POST', { body: { resource: 'bookstasks', tasks: {} }, token: good }), 500);
    assert.equal(await call('GET', { query: { resource: 'constructor' } }), 405, 'an unknown resource is refused, prototype names included');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- Want to read: Add a book -------------------------------------------------
{
  const data = { updatedAt: 'u', counts: { want: 1, read: 1 }, books: [{ id: 5, status: 'read' }, { id: 9, status: 'want' }] };
  const added = M.insertBook(data, { id: 7, bookId: 77, title: 'New', status: 'want' });
  assert.deepEqual(JSON.parse(JSON.stringify(added.books.map((b) => b.id))), [5, 7, 9], 'inserted in id order, like the sync writes');
  assert.deepEqual(JSON.parse(JSON.stringify(added.counts)), { read: 1, want: 2 });
  assert.equal(added.updatedAt, 'u');
  assert.equal(data.books.length, 2, 'the original is untouched');
  assert.equal(M.insertBook(added, { id: 7, status: 'want', title: 'Again' }).books.length, 3, 'the same id is replaced, never doubled');
  assert.equal(M.searchMeta({ authors: ['Susanna Clarke'], year: 2019, pages: 245, readers: 9363 }), 'Susanna Clarke · 2019 · 245 pages · 9,363 readers');
  assert.equal(M.searchMeta({ readers: 1 }), '1 reader');
  assert.equal(M.searchMeta({ readers: 0 }), '0 readers', 'zero readers is shown: it is what marks a summary');
  assert.equal(M.searchMeta({}), '');
  assert.ok(html.includes("var ADD_SHELVES = ['want', 'reading', 'paused', 'dnf', 'read'];"), 'Finished (read) adds too (probe RUN 10)');
  assert.ok(/if \(shelf === 'read'\) openFinishForm\(hit, row\);/.test(html), 'a Finished add asks for the date and rating first');
  // The Search box's page filter: every word in the title or an author.
  const shelfful = [{ title: 'East of Eden', authors: ['John Steinbeck'] }, { title: 'Les Misérables', authors: ['Victor Hugo'] }, { title: 'Untitled' }];
  const titles = (q) => M.matchBooks(shelfful, q).map((x) => x.title).join();
  assert.equal(titles('eden steinbeck'), 'East of Eden');
  assert.equal(titles('MISERABLES'), 'Les Misérables', 'case and accents ignored');
  assert.equal(titles('hugo eden'), '');
  assert.equal(M.matchBooks(shelfful, '  ').length, 3, 'nothing typed keeps every book');
  // The viewer's own day, not UTC's (a US evening is already tomorrow in UTC).
  assert.equal(M.localDate(new Date(2026, 11, 8, 23, 30)), '2026-12-08');
  assert.equal(M.localDate(new Date(2026, 0, 5)), '2026-01-05');
  assert.ok(html.includes("resource: 'booksearch'") && html.includes("resource: 'bookadd', bookId: hit.bookId, shelf: shelf"), "search and add post to api/fam.js, the add with a bookId and the card's shelf");
  assert.ok(html.includes("if (hit.shelf) { actions.appendChild(chip('On your ' + hit.shelf + ' shelf')); return row; }"), 'a result already on a shelf gets no add controls');
  assert.ok(html.includes("$('search-btn').classList.toggle('hidden', !loggedIn)"), 'searching Hardcover is for logged-in viewers; filtering is for everyone');
  assert.ok(!/(reading|paused|read|want|dnf)-add-btn/.test(html), 'the Search card replaced the per-card Add a book buttons');
  assert.ok(html.includes('retryQuietSync(') && html.includes('quietPending = true'), 'a quiet sync refused by the cooldown, or arriving mid-sync, is retried');
  assert.ok(html.includes("fetch(TRIGGER_SYNC_URL + (quiet ? '&after=save' : '')"), "a save's sync asks for the 10-second floor, the button for the 2-minute cooldown");
}

// ---- The sync button stops at the books step, not the end of the run -----
{
  const step = (status, conclusion = null) => ({ name: 'Commit and push if changed', status, conclusion });
  const job = (status, steps, conclusion = null) => [{ status, conclusion, started_at: 'T', steps }];
  const plain = (x) => JSON.parse(JSON.stringify(x)); // out of the vm's realm
  const at = (jobs) => plain(M.syncProgress(jobs));
  assert.deepEqual(at([]), { state: 'waiting' }, 'no job yet');
  assert.deepEqual(at(job('queued', [])), { state: 'waiting' });
  assert.deepEqual(at(job('in_progress', [step('in_progress')])), { state: 'waiting' });
  assert.deepEqual(at(job('in_progress', [step('completed', 'success')])), { state: 'done', since: 'T' }, 'done while Goodreads still runs');
  assert.deepEqual(at(job('completed', [step('completed', 'success')], 'failure')), { state: 'done', since: 'T' }, 'a failed Goodreads replay is not a failed books sync');
  assert.deepEqual(at(job('completed', [step('completed', 'skipped')], 'failure')), { state: 'failed', conclusion: 'failure' }, 'Hardcover unreadable');
  assert.deepEqual(at(job('completed', [], 'cancelled')), { state: 'failed', conclusion: 'cancelled' });
  const wf = readFileSync(new URL('../.github/workflows/sync-books.yml', import.meta.url), 'utf8');
  const name = html.match(/BOOKS_STEP = '([^']+)'/)[1];
  assert.ok(wf.includes(`- name: ${name}\n`), 'the page watches a step the workflow has');
  assert.ok(wf.indexOf(name) < wf.indexOf('Replay changes to Goodreads'), 'which comes before the Goodreads replay');
}

// ---- Card names ----------------------------------------------------------------
{
  for (const [id, name] of [['h-years', 'History'], ['h-reading', 'Reading'], ['h-finished', 'Finished']]) {
    assert.ok(html.includes(`id="${id}">${name}</h2>`), `the ${id} card is called ${name}`);
  }
  assert.ok(/el\('div', \{ class: 'progress-meta' \}, \[\s*el\('span', \{ class: 'book-meta', text: M\.progressLine\(b\)[^\n]*\n\s*auth\(\) && auth\(\)\.loggedIn\(\) \? \(paused \? moves/.test(html), 'the row\'s buttons sit on the progress line');
  assert.ok(html.includes("btn.closest('.progress-meta').after(editForm(b, btn, hide))"), 'its form opens below that line, not inside it');
  assert.ok(html.includes("[g.reading.length, 'Reading', ") && !html.includes('Reading now'), "the stats row says Reading, like the card");
  assert.ok(!html.includes("years-note") && !html.includes('have a finish date'), "History has no finish-date footnote");
}

// ---- Admin: the page uses its own resources, and the task scripts know it ----
{
  for (const r of ['bookstasks', 'booksquicklinks']) assert.ok(html.includes(`resource=${r}`) || html.includes(`resource: '${r}'`), `mybooks.html uses ${r}`);
  assert.ok(!/resource(=|: ')(tasks|quicklinks|fishtasks|fishquicklinks)\b/.test(html), "mybooks.html must not touch another site's resources");
  assert.ok(html.includes('<script src="/analytics.js" async></script>'), 'pages with a login load analytics.js');
  for (const f of ['mark-tasks-done', 'rename-task-category']) {
    const src = readFileSync(new URL(`./${f}.mjs`, import.meta.url), 'utf8');
    assert.ok(src.includes("process.env.BOOKS_TASKS === '1'") && src.includes('bookstasks'), `${f}.mjs handles BOOKS_TASKS`);
    const wf = readFileSync(new URL(`../.github/workflows/${f}.yml`, import.meta.url), 'utf8');
    assert.ok(/BOOKS_TASKS: \$\{\{ github\.event\.inputs\.books == 'true'/.test(wf), `${f}.yml passes BOOKS_TASKS`);
  }
}

console.log('test-mybooks: ok');

// ---- bookremove: only a bare Want to Read row is deleted -----------------
{
  const { removeWantedBook } = await import('../api/_lib/bookupdate.mjs');
  const run = async (row) => {
    const sent = [];
    const fetchFn = async (url, o) => {
      const { query } = JSON.parse(o.body); sent.push(query);
      const data = query.includes('me {') ? { me: [{ id: 7 }] } : query.includes('delete_user_book') ? { delete_user_book: { id: 5 } } : { user_books: row ? [row] : [] };
      return { ok: true, status: 200, text: async () => JSON.stringify({ data }) };
    };
    const out = await removeWantedBook('t', { userBookId: 5 }, fetchFn).catch((e) => e);
    return { out, deleted: sent.some((q) => q.includes('delete_user_book')) };
  };
  const bare = { id: 5, status_id: 1, rating: null, has_review: false, last_read_date: null, user_book_reads: [] };
  const ok = await run(bare);
  assert.deepEqual([ok.deleted, ok.out.removed], [true, true]);
  for (const bad of [{ status_id: 2 }, { rating: 4 }, { has_review: true }, { last_read_date: '2020-01-01' }, { user_book_reads: [{ id: 1 }] }]) {
    const r = await run({ ...bare, ...bad });
    assert.deepEqual([r.deleted, r.out.status], [false, 409], JSON.stringify(bad));
  }
  assert.equal((await run(null)).out.status, 404);
}
