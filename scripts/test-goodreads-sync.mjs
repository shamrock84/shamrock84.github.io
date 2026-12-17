// Pins scripts/lib/goodreads.mjs and scripts/sync-goodreads.mjs: the
// Hardcover → Goodreads write-back. Page shapes mirror what
// probe-goodreads.mjs RUNs 1–3 saw signed in; the fake Goodreads below
// serves book pages and records mutations, so nothing here touches the network.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  desiredState, goodreadsStars, baselineState, planChanges, settled, pruneState, serializeState,
  parseBookPage, candidatePaths, writesNeeded, goodreadsClient, GoodreadsLimit, GoodreadsAuth,
  APPSYNC_ENDPOINT, APPSYNC_CALL_BUDGET, MAX_CANDIDATES,
} from './lib/goodreads.mjs';
import { HARDCOVER_ENDPOINT } from './lib/hardcover.mjs';
import { run, MAX_TRIES } from './sync-goodreads.mjs';

// A signed-in book page as RUN 1 saw it: __NEXT_DATA__ with the JWT, the
// page's Book (with viewerShelving), and other Book entries without it.
function page({ legacyId, shelf = null, rating = null, signedIn = true, title = `Book ${legacyId}` }) {
  const bookKey = `Book:kca://book/amzn1.gr.book.v1.${legacyId}`;
  const ap = {
    'Book:kca://book/amzn1.gr.book.v1.other': { __typename: 'Book', id: 'kca://book/amzn1.gr.book.v1.other', title: 'Similar book' },
    [bookKey]: {
      __typename: 'Book', id: `kca://book/amzn1.gr.book.v1.${legacyId}`, legacyId: Number(legacyId), title,
      viewerShelving: signedIn && shelf ? { __ref: `Shelving:${legacyId}` } : null,
    },
  };
  if (signedIn && shelf) {
    ap[`Shelving:${legacyId}`] = { __typename: 'Shelving', shelf: { __typename: 'Shelf', name: shelf }, review: rating ? { __ref: `Review:${legacyId}` } : null };
    if (rating) ap[`Review:${legacyId}`] = { __typename: 'Review', rating };
  }
  const nd = { props: { pageProps: { apolloState: ap, jwtToken: signedIn ? `jwt-${legacyId}` : null, authContextParams: { signedIn } } } };
  return `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify(nd)}</script></html>`;
}

// ---- desired state, stars, planning ----------------------------------------
{
  assert.deepEqual(desiredState({ status: 'want' }), { shelf: 'to-read', rating: null, progress: null });
  assert.deepEqual(desiredState({ status: 'reading' }), { shelf: 'currently-reading', rating: null, progress: null });
  assert.deepEqual(desiredState({ status: 'reading', progressPct: 6.4 }), { shelf: 'currently-reading', rating: null, progress: 6 });
  // Paused keeps a percent in Hardcover, but no Goodreads reading shelf.
  assert.equal(desiredState({ status: 'paused', progressPct: 70 }).progress, null);
  assert.deepEqual(desiredState({ status: 'read', rating: 4.5 }), { shelf: 'read', rating: 4.5, progress: null });
  // No Goodreads default shelf: left alone.
  assert.equal(desiredState({ status: 'paused' }).shelf, null);
  assert.equal(desiredState({ status: 'dnf' }).shelf, null);
  assert.equal(goodreadsStars(3.5), 4);
  assert.equal(goodreadsStars(0.5), 1);
  assert.equal(goodreadsStars(null), null);
}

{
  const books = [
    { id: 1, title: 'A', status: 'want' },
    { id: 2, title: 'B', status: 'read', rating: 4 },
    { id: 3, title: 'C', status: 'reading' },
  ];
  const base = baselineState(books, new Date('2026-12-15T00:00:00Z'));
  assert.equal(base.baselineAt, '2026-12-15T00:00:00.000Z');
  // Nothing changed: nothing to replay.
  assert.deepEqual(planChanges(books, base), []);

  const later = [
    { id: 1, title: 'A', status: 'reading' }, // started
    { id: 2, title: 'B', status: 'read', rating: 4.5 }, // half a star more: 5 on Goodreads
    { id: 3, title: 'C', status: 'paused' }, // no Goodreads shelf
    { id: 4, title: 'D', status: 'read', rating: 3 }, // new to Hardcover
  ];
  const plan = planChanges(later, base);
  assert.deepEqual(plan.map(c => [c.book.id, c.shelf, c.rating]), [
    [1, 'currently-reading', null],
    [2, null, 5],
    [3, null, null],
    [4, 'read', 3],
  ]);
  // 4 → 4.4 rounds the same on Goodreads: not a change.
  assert.deepEqual(planChanges([{ id: 2, status: 'read', rating: 4.4 }], base), []);
}

// ---- state: settle, prune, serialize ---------------------------------------
{
  assert.deepEqual(settled({ shelf: null, rating: null, tries: 2 }, { shelf: 'read', rating: 4 }, 123), { shelf: 'read', rating: 4, progress: null, gr: '123' });
  // A known edition is kept when this settle didn't find one.
  assert.deepEqual(settled({ shelf: 'to-read', rating: null, gr: '9' }, { shelf: null, rating: null }), { shelf: null, rating: null, progress: null, gr: '9' });
  const st = { version: 1, books: { 1: { shelf: 'read', rating: 5 }, 2: { shelf: 'to-read', rating: null } } };
  assert.deepEqual(Object.keys(pruneState(st, [{ id: 2 }]).books), ['2']);
  const text = serializeState({ version: 1, baselineAt: 'x', books: { 7: { shelf: 'read', rating: 4, gr: '1' }, 8: { shelf: null, rating: null } } });
  assert.deepEqual(JSON.parse(text), { version: 1, baselineAt: 'x', books: { 7: { shelf: 'read', rating: 4, gr: '1' }, 8: { shelf: null, rating: null } } });
  assert.equal(text.split('\n').length, 5, 'one line per book');
}

// ---- page parsing ------------------------------------------------------------
{
  const p = parseBookPage(page({ legacyId: '228665', shelf: 'read', rating: 5, title: 'The Eye of the World' }));
  assert.deepEqual(p, { signedIn: true, jwt: 'jwt-228665', legacyId: '228665', kcaId: 'kca://book/amzn1.gr.book.v1.228665', title: 'The Eye of the World', shelf: 'read', rating: 5 });
  const none = parseBookPage(page({ legacyId: '12978748' }));
  assert.equal(none.shelf, null);
  assert.equal(none.legacyId, '12978748', 'the page Book, not the similar-book entry');
  assert.equal(parseBookPage(page({ legacyId: '1', signedIn: false })).signedIn, false);
  assert.equal(parseBookPage('<html>WAF</html>'), null);
}

// ---- candidates and writes -----------------------------------------------------
{
  const ub = {
    edition: { isbn_13: '9780000000001', book_mappings: [{ external_id: '46202170' }, { external_id: '43523593' }] },
    book: { book_mappings: [{ external_id: '10052680' }] },
  };
  // Edition mappings, then book-level mappings, then the ISBN, capped.
  assert.deepEqual(candidatePaths(ub), ['/book/show/46202170', '/book/show/43523593', '/book/show/10052680', '/book/isbn/9780000000001']);
  const many = { edition: { book_mappings: [1, 2, 3, 4].map(n => ({ external_id: String(n) })) }, book: { book_mappings: [5, 6, 7, 8].map(n => ({ external_id: String(n) })) } };
  assert.equal(candidatePaths(many).length, MAX_CANDIDATES);
  assert.deepEqual(candidatePaths({ edition: { isbn_13: '9780000000002', book_mappings: [] }, book: { book_mappings: [] } }), ['/book/isbn/9780000000002']);
  assert.deepEqual(candidatePaths({ edition: { book_mappings: [{ external_id: '5' }] }, book: { book_mappings: [{ external_id: '5' }] } }), ['/book/show/5'], 'deduplicated');
  assert.deepEqual(candidatePaths(undefined), []);

  const pg = { kcaId: 'kca://book/x', shelf: 'to-read', rating: null };
  assert.deepEqual(writesNeeded({ shelf: 'read', rating: 4 }, pg).map(w => [w.kind, w.input]), [
    ['shelf', { id: 'kca://book/x', shelfName: 'read' }],
    ['rating', { id: 'kca://book/x', rating: 4 }],
  ]);
  // Already right on Goodreads: nothing sent.
  assert.deepEqual(writesNeeded({ shelf: 'to-read', rating: null }, pg), []);
}

// ---- a fake Goodreads + Hardcover ------------------------------------------------
// `sessions`: Goodreads' currently-reading positions by legacy id, as
// /home/load_reading_sessions answers (probe RUN 7). Shelving a book
// currently-reading adds one at page 0, as Goodreads would.
function fakeWorld({ pages = {}, wafAfter = Infinity, pageStatus = {}, mutationError = null, sessions = {}, postStatus = 200 } = {}) {
  const calls = { pages: [], mutations: [], hardcover: 0, home: 0, sessionReads: 0, progress: [] };
  const shelves = Object.fromEntries(Object.entries(pages).map(([id, p]) => [id, { ...p }]));
  const live = Object.fromEntries(Object.entries(sessions).map(([id, x]) => [id, { ...x }]));
  const fetchImpl = async (url, opts = {}) => {
    const reply = (status, body, headers = {}) => ({ status, ok: status >= 200 && status < 300, headers: new Headers(headers), text: async () => body, json: async () => JSON.parse(body) });
    if (url === HARDCOVER_ENDPOINT) {
      calls.hardcover++;
      const { variables } = JSON.parse(opts.body);
      return reply(200, JSON.stringify({ data: { user_books: variables.ids.map(id => ({ id, edition: { book_mappings: (pages[`hc${id}`]?.candidates || []).map(external_id => ({ external_id })) }, book: { book_mappings: [] } })) } }));
    }
    if (url === APPSYNC_ENDPOINT) {
      const { query, variables } = JSON.parse(opts.body);
      calls.mutations.push({ auth: opts.headers.authorization, query: query.match(/mutation (\w+)/)[1], input: variables.input });
      if (calls.mutations.length > wafAfter) return reply(202, '{"errors":[{"errorType":"WAFForbiddenException","message":"403 Forbidden"}]}', { 'x-amzn-waf-action': 'challenge' });
      if (mutationError) return reply(200, JSON.stringify({ errors: [{ message: mutationError }] }));
      const id = variables.input.id.split('.').pop();
      if (variables.input.shelfName) shelves[id].shelf = variables.input.shelfName;
      if (variables.input.shelfName === 'currently-reading' && !live[id]) live[id] = { positionType: 'page', currentPosition: 0, finalPosition: 300 };
      if (variables.input.rating) shelves[id].rating = variables.input.rating;
      return reply(200, JSON.stringify({ data: { ok: true } }));
    }
    if (url === 'https://www.goodreads.com/') {
      calls.home++;
      return reply(200, '<html><head><meta name="csrf-token" content="tok-123" /></head><body>home</body></html>', { 'set-cookie': '_session_id2=fresh; path=/' });
    }
    if (url === 'https://www.goodreads.com/home/load_reading_sessions') {
      calls.sessionReads++;
      assert.equal(opts.headers['x-csrf-token'], 'tok-123');
      assert.match(opts.headers.cookie, /_session_id2=fresh/, "the home page's session");
      const list = Object.entries(live).map(([id, x], i) => ({ sessionId: i, ...x, userStatusUrl: null, book: { bookId: Number(id) } }));
      return reply(200, JSON.stringify({ readingSessions: list, allReadingSessionsCount: list.length }));
    }
    if (url === 'https://www.goodreads.com/user_status.json') {
      const form = new URLSearchParams(opts.body);
      calls.progress.push({ bookId: form.get('user_status[book_id]'), percent: form.get('user_status[percent]'), body: form.get('user_status[body]'), csrf: opts.headers['x-csrf-token'], method: opts.method });
      if (postStatus !== 200) return reply(postStatus, '');
      const id = form.get('user_status[book_id]');
      live[id] = { positionType: 'percent', currentPosition: Number(form.get('user_status[percent]')), finalPosition: 100 };
      return reply(200, JSON.stringify({ updatedAt: 1, ...live[id] }));
    }
    const m = url.match(/\/book\/show\/(\d+)$/);
    calls.pages.push(m?.[1]);
    if (pageStatus[m?.[1]]) return reply(pageStatus[m[1]], '');
    if (!m || !shelves[m[1]]) return reply(404, 'not found');
    return reply(200, page({ legacyId: m[1], ...shelves[m[1]] }));
  };
  return { fetchImpl, calls, shelves, live };
}

const dir = mkdtempSync(join(tmpdir(), 'goodreads-sync-'));
const BOOKS = join(dir, 'books.json');
const STATE = join(dir, 'goodreads-sync.json');
const env = (over = {}) => ({ BOOKS_PATH: BOOKS, GOODREADS_STATE_PATH: STATE, GOODREADS_COOKIE: 'at-main=x; session-token=y', HARDCOVER_TOKEN: 't', ...over });
const writeBooks = books => writeFileSync(BOOKS, JSON.stringify({ books }));
const quiet = () => {};
const go = (world, over) => run({ env: env(over), fetchImpl: world.fetchImpl, sleep: async () => {}, log: quiet });

try {
  // No cookie: skipped, no state, no requests.
  {
    writeBooks([{ id: 1, title: 'The Egg', status: 'want' }]);
    const w = fakeWorld();
    assert.equal(await go(w, { GOODREADS_COOKIE: '' }), 0);
    assert.equal(existsSync(STATE), false);
    assert.equal(w.calls.pages.length, 0);
  }

  // First run: baseline only, nothing sent to Goodreads.
  {
    const w = fakeWorld();
    assert.equal(await go(w), 0);
    assert.deepEqual(JSON.parse(readFileSync(STATE, 'utf8')).books, { 1: { shelf: 'to-read', rating: null, progress: null } });
    assert.equal(w.calls.pages.length + w.calls.mutations.length + w.calls.hardcover, 0);
  }

  // Unchanged: no requests at all.
  {
    const w = fakeWorld();
    assert.equal(await go(w), 0);
    assert.equal(w.calls.pages.length + w.calls.mutations.length + w.calls.hardcover, 0);
  }

  // The Egg read and rated in Hardcover. Its edition has two Goodreads ids;
  // only the second is shelved, so that's the one written to and remembered.
  {
    writeBooks([{ id: 1, title: 'The Egg', status: 'read', rating: 4.5 }]);
    const w = fakeWorld({ pages: { hc1: { candidates: ['111', '17563539'] }, 111: {}, 17563539: { shelf: 'to-read' } } });
    assert.equal(await go(w), 0);
    assert.deepEqual(w.calls.pages, ['111', '17563539']);
    assert.deepEqual(w.calls.mutations.map(m => [m.query, m.input]), [
      ['ShelveBook', { id: 'kca://book/amzn1.gr.book.v1.17563539', shelfName: 'read' }],
      ['RateBook', { id: 'kca://book/amzn1.gr.book.v1.17563539', rating: 5 }],
    ]);
    assert.equal(w.calls.mutations[0].auth, 'jwt-17563539', "the page's own JWT");
    assert.deepEqual(JSON.parse(readFileSync(STATE, 'utf8')).books[1], { shelf: 'read', rating: 4.5, progress: null, gr: '17563539' });

    // Next change goes straight to the remembered edition: one page, no Hardcover.
    writeBooks([{ id: 1, title: 'The Egg', status: 'read', rating: 3 }]);
    const w2 = fakeWorld({ pages: { 17563539: { shelf: 'read', rating: 5 } } });
    assert.equal(await go(w2), 0);
    assert.deepEqual(w2.calls.pages, ['17563539']);
    assert.equal(w2.calls.hardcover, 0);
    assert.deepEqual(w2.calls.mutations.map(m => [m.query, m.input.rating]), [['RateBook', 3]]);
  }

  // The log names what Goodreads held before and how the edition was
  // chosen: remembered, the shelved candidate, or the first (never shelved).
  {
    const lines = [];
    const logTo = (world, over) => run({ env: env(over), fetchImpl: world.fetchImpl, sleep: async () => {}, log: l => lines.push(l) });
    const said = re => assert.ok(lines.some(l => re.test(l)), `expected a log line matching ${re}:\n${lines.join('\n')}`);

    writeBooks([{ id: 1, title: 'The Egg', status: 'reading' }]);
    assert.equal(await logTo(fakeWorld({ pages: { 17563539: { shelf: 'read', rating: 3 } } })), 0);
    said(/^"The Egg" → Goodreads #17563539 \(remembered edition; was read, 3★\): shelf → currently-reading$/);

    writeFileSync(STATE, serializeState({ version: 1, books: { 2: { shelf: 'to-read', rating: null } } }));
    writeBooks([{ id: 2, title: 'East of Eden', status: 'reading' }]);
    assert.equal(await logTo(fakeWorld({ pages: { hc2: { candidates: ['9', '4406'] }, 9: {}, 4406: { shelf: 'to-read' } } })), 0);
    said(/^"East of Eden" → Goodreads #4406 \(shelved edition; was to-read\): shelf → currently-reading$/);

    writeFileSync(STATE, serializeState({ version: 1, books: {} }));
    writeBooks([{ id: 3, title: 'New', status: 'want' }]);
    assert.equal(await logTo(fakeWorld({ pages: { hc3: { candidates: ['7', '8'] }, 7: {}, 8: {} } }), { GOODREADS_DRY_RUN: '1' }), 0);
    said(/^Dry run: "New" → Goodreads #7 \(first candidate edition; was unshelved\): shelf → to-read$/);
  }

  // Piranesi (2026-12-16): on record since the baseline, but no candidate
  // edition is shelved, so Goodreads has it under another edition. Nothing
  // is written (it would be a duplicate); the change settles with a warning.
  // A book new since the baseline may still take the first candidate.
  {
    const lines = [];
    writeFileSync(STATE, serializeState({ version: 1, books: { 5: { shelf: 'currently-reading', rating: null } } }));
    writeBooks([{ id: 5, title: 'Piranesi', status: 'read', rating: 4 }, { id: 6, title: 'Brand new', status: 'want' }]);
    const w = fakeWorld({ pages: { hc5: { candidates: ['50202953', '55421064'] }, 50202953: {}, 55421064: {}, hc6: { candidates: ['61'] }, 61: {} } });
    assert.equal(await run({ env: env(), fetchImpl: w.fetchImpl, sleep: async () => {}, log: l => lines.push(l) }), 0);
    assert.deepEqual(w.calls.mutations.map(m => [m.input.id.split('.').pop(), m.query]), [['61', 'ShelveBook']], 'only the new book is written');
    assert.ok(lines.some(l => /^::warning::"Piranesi": none of the 2 Goodreads editions/.test(l)), lines.join('\n'));
    const st = JSON.parse(readFileSync(STATE, 'utf8')).books;
    assert.deepEqual(st[5], { shelf: 'read', rating: 4, progress: null }, 'settled, no edition remembered');
    assert.equal(st[6].gr, '61');
    // Given its number by hand, the next change goes straight there.
    writeFileSync(STATE, serializeState({ version: 1, books: { 5: { shelf: 'read', rating: 4, gr: '7777' } } }));
    writeBooks([{ id: 5, title: 'Piranesi', status: 'read', rating: 5 }]);
    const w2 = fakeWorld({ pages: { 7777: { shelf: 'read', rating: 4 } } });
    assert.equal(await go(w2), 0);
    assert.deepEqual(w2.calls.mutations.map(m => [m.query, m.input.rating]), [['RateBook', 5]]);
  }

  // ---- progress ----------------------------------------------------------------
  // Records from before progress was tracked take Hardcover's value: nothing
  // posted for East of Eden's 6% (probe RUN 7 already posted it), no requests.
  {
    const lines = [];
    writeFileSync(STATE, serializeState({ version: 1, books: { 9: { shelf: 'currently-reading', rating: null, gr: '4406' } } }));
    writeBooks([{ id: 9, title: 'East of Eden', status: 'reading', progressPct: 6 }]);
    const w = fakeWorld();
    assert.equal(await run({ env: env(), fetchImpl: w.fetchImpl, sleep: async () => {}, log: l => lines.push(l) }), 0);
    assert.equal(w.calls.pages.length + w.calls.home + w.calls.progress.length, 0);
    assert.equal(JSON.parse(readFileSync(STATE, 'utf8')).books[9].progress, 6);
    assert.ok(lines.some(l => /^Recorded current Hardcover progress/.test(l)));
  }

  // 6% → 10%: Goodreads is read first (at 6%), then one post, as the home
  // page's form sends it; the log says where Goodreads was.
  {
    const lines = [];
    writeBooks([{ id: 9, title: 'East of Eden', status: 'reading', progressPct: 10 }]);
    const w = fakeWorld({ pages: { 4406: { shelf: 'currently-reading' } }, sessions: { 4406: { positionType: 'percent', currentPosition: 6, finalPosition: 100 } } });
    assert.equal(await run({ env: env(), fetchImpl: w.fetchImpl, sleep: async () => {}, log: l => lines.push(l) }), 0);
    assert.deepEqual(w.calls.progress, [{ bookId: '4406', percent: '10', body: '', csrf: 'tok-123', method: 'POST' }]);
    assert.equal(w.calls.mutations.length, 0, 'progress spends no API calls');
    assert.ok(lines.includes('"East of Eden" → Goodreads #4406 (remembered edition; was currently-reading, at 6%): progress → 10%'), lines.join('\n'));
    assert.equal(JSON.parse(readFileSync(STATE, 'utf8')).books[9].progress, 10);

    // Already there (posted by hand): settled, no second post.
    writeBooks([{ id: 9, title: 'East of Eden', status: 'reading', progressPct: 12 }]);
    const w2 = fakeWorld({ pages: { 4406: { shelf: 'currently-reading' } }, sessions: { 4406: { positionType: 'percent', currentPosition: 12, finalPosition: 100 } } });
    assert.equal(await go(w2), 0);
    assert.equal(w2.calls.progress.length, 0);
    assert.equal(JSON.parse(readFileSync(STATE, 'utf8')).books[9].progress, 12);

    // Goodreads doesn't have it currently-reading: warned, settled, no post.
    writeBooks([{ id: 9, title: 'East of Eden', status: 'reading', progressPct: 15 }]);
    const w3 = fakeWorld({ pages: { 4406: { shelf: 'currently-reading' } } });
    assert.equal(await go(w3), 0);
    assert.equal(w3.calls.progress.length, 0);
    assert.equal(JSON.parse(readFileSync(STATE, 'utf8')).books[9].progress, 15);
  }

  // Started and progressed in one save: shelved first, then posted.
  {
    writeFileSync(STATE, serializeState({ version: 1, books: { 9: { shelf: 'to-read', rating: null, progress: null, gr: '4406' } } }));
    writeBooks([{ id: 9, title: 'East of Eden', status: 'reading', progressPct: 3 }]);
    const w = fakeWorld({ pages: { 4406: { shelf: 'to-read' } } });
    assert.equal(await go(w), 0);
    assert.deepEqual(w.calls.mutations.map(m => m.input.shelfName), ['currently-reading']);
    assert.deepEqual(w.calls.progress.map(p => p.percent), ['3']);
  }

  // Paused keeps a percent in Hardcover but posts nothing; finishing
  // (100% marks Read in Hardcover) is a shelf change, not a progress post.
  {
    writeFileSync(STATE, serializeState({ version: 1, books: { 9: { shelf: 'currently-reading', rating: null, progress: 50, gr: '4406' } } }));
    writeBooks([{ id: 9, title: 'East of Eden', status: 'paused', progressPct: 55 }]);
    const w = fakeWorld();
    assert.equal(await go(w), 0);
    assert.equal(w.calls.pages.length + w.calls.home + w.calls.progress.length, 0);
    writeBooks([{ id: 9, title: 'East of Eden', status: 'read', rating: 5, progressPct: 100 }]);
    const w2 = fakeWorld({ pages: { 4406: { shelf: 'currently-reading' } } });
    assert.equal(await go(w2), 0);
    assert.equal(w2.calls.progress.length, 0);
    assert.deepEqual(w2.calls.mutations.map(m => m.query), ['ShelveBook', 'RateBook']);
  }

  // The run's progress budget: six books moved, five posts, the sixth waits.
  {
    const ids = [1, 2, 3, 4, 5, 6];
    writeFileSync(STATE, serializeState({ version: 1, books: Object.fromEntries(ids.map(i => [i, { shelf: 'currently-reading', rating: null, progress: 1, gr: String(100 + i) }])) }));
    writeBooks(ids.map(i => ({ id: i, title: `B${i}`, status: 'reading', progressPct: 20 })));
    const sessions = Object.fromEntries(ids.map(i => [100 + i, { positionType: 'percent', currentPosition: 1, finalPosition: 100 }]));
    const w = fakeWorld({ pages: Object.fromEntries(ids.map(i => [100 + i, { shelf: 'currently-reading' }])), sessions });
    assert.equal(await go(w), 0);
    assert.equal(w.calls.progress.length, 5);
    assert.equal(w.calls.home, 1, 'one home page a run');
    assert.equal(w.calls.sessionReads, 1, 'reading sessions read once a run');
    const st = JSON.parse(readFileSync(STATE, 'utf8')).books;
    assert.deepEqual(ids.map(i => st[i].progress), [20, 20, 20, 20, 20, 1]);
  }

  // A challenged post (202) stops the run; the book stays planned and the
  // next run, re-reading Goodreads, posts it once.
  {
    writeFileSync(STATE, serializeState({ version: 1, books: { 9: { shelf: 'currently-reading', rating: null, progress: 6, gr: '4406' } } }));
    writeBooks([{ id: 9, title: 'East of Eden', status: 'reading', progressPct: 9 }]);
    const sessions = { 4406: { positionType: 'percent', currentPosition: 6, finalPosition: 100 } };
    const w = fakeWorld({ pages: { 4406: { shelf: 'currently-reading' } }, sessions, postStatus: 202 });
    assert.equal(await go(w), 0);
    assert.equal(JSON.parse(readFileSync(STATE, 'utf8')).books[9].progress, 6);
    const w2 = fakeWorld({ pages: { 4406: { shelf: 'currently-reading' } }, sessions });
    assert.equal(await go(w2), 0);
    assert.equal(w2.calls.progress.length, 1);
    // A refused post (stale token, signed out) fails the run.
    writeBooks([{ id: 9, title: 'East of Eden', status: 'reading', progressPct: 11 }]);
    const w3 = fakeWorld({ pages: { 4406: { shelf: 'currently-reading' } }, sessions: { 4406: { positionType: 'percent', currentPosition: 9, finalPosition: 100 } }, postStatus: 422 });
    assert.equal(await go(w3), 1);
  }

  // Dry run: reads Goodreads' position, posts nothing.
  {
    const lines = [];
    writeFileSync(STATE, serializeState({ version: 1, books: { 9: { shelf: 'currently-reading', rating: null, progress: 6, gr: '4406' } } }));
    writeBooks([{ id: 9, title: 'East of Eden', status: 'reading', progressPct: 9 }]);
    const w = fakeWorld({ pages: { 4406: { shelf: 'currently-reading' } }, sessions: { 4406: { positionType: 'page', currentPosition: 36, finalPosition: 601 } } });
    assert.equal(await run({ env: env({ GOODREADS_DRY_RUN: '1' }), fetchImpl: w.fetchImpl, sleep: async () => {}, log: l => lines.push(l) }), 0);
    assert.equal(w.calls.progress.length, 0);
    assert.ok(lines.includes('Dry run: "East of Eden" → Goodreads #4406 (remembered edition; was currently-reading, at page 36 of 601): progress → 9%'), lines.join('\n'));
  }

  // Already right on Goodreads (changed there by hand): settled, nothing sent.
  {
    writeFileSync(STATE, serializeState({ version: 1, books: { 1: { shelf: 'to-read', rating: null, gr: '5' } } }));
    writeBooks([{ id: 1, title: 'X', status: 'reading' }]);
    const w = fakeWorld({ pages: { 5: { shelf: 'currently-reading' } } });
    assert.equal(await go(w), 0);
    assert.equal(w.calls.mutations.length, 0);
    assert.equal(JSON.parse(readFileSync(STATE, 'utf8')).books[1].shelf, 'currently-reading');
  }

  // Paused: settled with no request at all.
  {
    writeBooks([{ id: 1, title: 'X', status: 'paused' }]);
    const w = fakeWorld();
    assert.equal(await go(w), 0);
    assert.equal(w.calls.pages.length, 0);
    assert.deepEqual(JSON.parse(readFileSync(STATE, 'utf8')).books[1], { shelf: null, rating: null, progress: null, gr: '5' });
  }

  // The API budget: three books needing two writes each. Two fit in five
  // calls; the third waits, unsettled, for the next run.
  {
    const ids = [1, 2, 3];
    writeFileSync(STATE, serializeState({ version: 1, books: Object.fromEntries(ids.map(i => [i, { shelf: 'to-read', rating: null, gr: String(i * 10) }])) }));
    writeBooks(ids.map(i => ({ id: i, title: `B${i}`, status: 'read', rating: 4 })));
    const w = fakeWorld({ pages: Object.fromEntries(ids.map(i => [i * 10, { shelf: 'to-read' }])) });
    assert.equal(await go(w), 0);
    assert.equal(w.calls.mutations.length, 4);
    assert.ok(w.calls.mutations.length <= APPSYNC_CALL_BUDGET);
    const st = JSON.parse(readFileSync(STATE, 'utf8')).books;
    assert.equal(st[1].shelf, 'read');
    assert.equal(st[2].shelf, 'read');
    assert.equal(st[3].shelf, 'to-read', 'still planned');
    // Next run finishes it.
    const w2 = fakeWorld({ pages: { 30: { shelf: 'to-read' } } });
    assert.equal(await go(w2), 0);
    assert.equal(JSON.parse(readFileSync(STATE, 'utf8')).books[3].shelf, 'read');
  }

  // The WAF refuses mid-book: the run stops quietly, the book stays
  // planned, and the next run sends only what still differs.
  {
    writeFileSync(STATE, serializeState({ version: 1, books: { 1: { shelf: 'to-read', rating: null, gr: '10' } } }));
    writeBooks([{ id: 1, title: 'B', status: 'read', rating: 4 }]);
    const w = fakeWorld({ pages: { 10: { shelf: 'to-read' } }, wafAfter: 1 });
    assert.equal(await go(w), 0);
    assert.equal(JSON.parse(readFileSync(STATE, 'utf8')).books[1].shelf, 'to-read');
    const w2 = fakeWorld({ pages: { 10: { ...w.shelves[10] } } });
    assert.equal(await go(w2), 0);
    assert.deepEqual(w2.calls.mutations.map(m => m.query), ['RateBook'], 'the shelf already went through');
  }

  // Signed out: the run fails (red), and no write is attempted.
  {
    writeFileSync(STATE, serializeState({ version: 1, books: { 1: { shelf: 'to-read', rating: null, gr: '10' } } }));
    writeBooks([{ id: 1, title: 'B', status: 'reading' }]);
    const w = fakeWorld({ pages: { 10: { signedIn: false } } });
    assert.equal(await go(w), 1);
    assert.equal(w.calls.mutations.length, 0);
  }

  // A page challenged by the WAF (202): stops, not a failure.
  {
    const w = fakeWorld({ pages: { 10: {} }, pageStatus: { 10: 202 } });
    assert.equal(await go(w), 0);
    assert.equal(JSON.parse(readFileSync(STATE, 'utf8')).books[1].shelf, 'to-read');
  }

  // A book whose write keeps failing is given up on after MAX_TRIES runs.
  {
    writeFileSync(STATE, serializeState({ version: 1, books: { 1: { shelf: 'to-read', rating: null, gr: '10' } } }));
    for (let i = 1; i <= MAX_TRIES; i++) {
      const w = fakeWorld({ pages: { 10: { shelf: 'to-read' } }, mutationError: 'Validation error' });
      assert.equal(await go(w), 0);
      const rec = JSON.parse(readFileSync(STATE, 'utf8')).books[1];
      if (i < MAX_TRIES) assert.equal(rec.tries, i);
      else assert.deepEqual(rec, { shelf: 'currently-reading', rating: null, progress: null, gr: '10' });
    }
  }

  // Dry run: reads and plans, writes nothing, saves nothing.
  {
    writeFileSync(STATE, serializeState({ version: 1, books: { 1: { shelf: 'to-read', rating: null, gr: '10' } } }));
    const before = readFileSync(STATE, 'utf8');
    const w = fakeWorld({ pages: { 10: { shelf: 'to-read' } } });
    assert.equal(await go(w, { GOODREADS_DRY_RUN: '1' }), 0);
    assert.equal(w.calls.pages.length, 1);
    assert.equal(w.calls.mutations.length, 0);
    assert.equal(readFileSync(STATE, 'utf8'), before);
  }

  // The client's budgets, on their own.
  {
    const w = fakeWorld({ pages: { 1: {} } });
    const c = goodreadsClient('a=b', { fetchImpl: w.fetchImpl, sleep: async () => {}, pageBudget: 1 });
    await c.page('/book/show/1');
    await assert.rejects(c.page('/book/show/1'), GoodreadsLimit);
    const signedOut = fakeWorld({ pages: { 2: { signedIn: false } } });
    await assert.rejects(goodreadsClient('a=b', { fetchImpl: signedOut.fetchImpl, sleep: async () => {} }).page('/book/show/2'), GoodreadsAuth);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('goodreads sync ok');
