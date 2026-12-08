// Can myBooks WRITE to Hardcover: post a review, rate a book, record
// reading progress? Answers it against the live API, which the sandbox this
// repo is edited from can't reach, so this runs on Actions
// (probe-hardcover-writes.yml).
//
// Two phases:
//   A. Schema (always; read-only). Introspects every user_book* mutation:
//      argument names and types, input fields, return fields. Also prints
//      the SHAPE of the one review already in the library (text replaced,
//      nothing of the review itself is printed), so a write can mimic it.
//   B. Write test (only with WRITE_TEST=true). On a throwaway book that is
//      NOT on any shelf, added as PRIVATE (so the sync, which keeps only
//      privacy_setting_id 1, can never publish it), it:
//        1. adds the book as Currently Reading. Does that create a read?
//        2. adds/uses a read with started_at = today, progress_pages 10;
//        3. updates the read with ONLY progress_pages 20, the null-overwrite
//           question: a third-party changelog (audiobookshelf-hardcover-
//           sync v2.0.1) says update_user_book_read NULLs every field left
//           out. If started_at survives, partial updates are safe;
//        4. sets a rating and a review, trying the review shapes the schema
//           offers, and reads back review_raw / has_review;
//        5. updates the user_book with ONLY a rating: does the review, the
//           status or the privacy survive (null-overwrite on user_book)?
//        6. moves it to Read with ONLY status_id: does Hardcover finish the
//           open read (finished_at) by itself?
//        7. deletes the user_book (always, in `finally`) and checks the row
//           and its reads are gone. Anything left is printed as REMOVE BY
//           HAND and the run fails.
//      It then lists the newest few activity-feed rows, if the schema has
//      them, to show whether the test left a trace on the profile.
//
// Inputs (env):
//   HARDCOVER_TOKEN: as for probe-hardcover.mjs (with or without "Bearer ").
//   WRITE_TEST: "true" to run phase B. Anything else: schema only.
//   SPLIT_TEST: "true" to run the rating-vs-review test (phaseSplit): two
//     more throwaway private books, deleted the same way.
//   PERCENT_TEST: "true" to test progress as a PERCENTAGE (phasePercent):
//     one more throwaway private book, deleted the same way.
//   ADD_TEST: "true" for the Want to Read add test (phaseAdd): book search,
//     adding one private throwaway book as Want to Read, adding it again,
//     and what the activity feed records. Deleted the same way.
//   SHELF_TEST: "true" for the shelf test (phaseShelf): five private
//     throwaway books (the last two: Did Not Finish at page 10 then back to
//     Currently Reading; Want to Read then Currently Reading). One added as Paused (status 4): is a read made? then
//     resumed with ONLY status_id 2 (myBooks' Resume) and paused again. One
//     read to page 10 as Currently Reading, paused, then resumed: is the
//     same read kept, page and all? One added as Did Not Finish (status 5).
//     All deleted the same way.
//   TIMING_TEST: "true" for the timing test (phaseTiming; READ-ONLY): the
//     exact calls myBooks' Add a book search makes (me, search, user_books
//     lookup) for a few titles, each timed, then the same after a 70s idle
//     gap (a reused keep-alive socket) to see whether a search can take
//     ~30s or die with "fetch failed" as it did on the page.
//   READ_TEST: "true" for the Read add test (phaseRead), for an Add a book
//     on the Finished card: three private throwaway books inserted straight
//     as Read (status 3). How long until the new row is readable (the read-
//     back lag the page hit twice)? Does a Read insert make a read, finished
//     when? Can that read's finish date be set to a past day? Does a rating
//     on a Read book keep it on Read? All deleted the same way.
//   TEST_BOOK_ID: optional Hardcover book id for phase B. Default: the most
//     popular book not on any of the manager's shelves. Refused if the book
//     is already on a shelf, so a real row is never touched.
//
// Pacing as in probe-hardcover.mjs: requests start >= 1.1s apart (burst 10,
// 60/min, 5000/day). About 15 requests for A, about 30 more for B.
//
// Output goes to the Actions log, which is public if the repository is:
// field names, the test book's title, and the test's own values.
//
// RUN 1 (2026-12-07, schema only; nothing written):
//   - 118 mutations. Per book: insert_user_book(object), update_user_book(
//     id, object), delete_user_book(id); per read: insert_user_book_read(
//     user_book_id, user_book_read), update_user_book_read(id, object),
//     delete_user_book_read(id), upsert_user_book_reads(user_book_id,
//     datesRead: [..]). All return *IdType { error, id, <row> }.
//   - Reviews: UserBookCreateInput and UserBookUpdateInput both take
//     rating, review_markdown (String), review_slate (jsonb),
//     review_has_spoilers, reviewed_at, plus private_notes. So a plain-text
//     review is possible without building Slate JSON.
//   - Progress: DatesReadInput takes started_at, finished_at, progress
//     (Float), progress_pages, progress_seconds, edition_id, action.
//   - There is also a reading journal (insert/update/delete_reading_journal,
//     delete_reading_journals_for_book), so the write test now deletes any
//     journal entry it created.
//   - privacy_settings: 1 Public, 2 Followers only, 3 Private.
//   - The existing review's review_slate is a Slate document:
//     {document: {object, children: [{object, type, data, children:
//     [{object, text}]}]}}.
// RUN 2 (2026-12-07, write test; test book 328491, private, deleted):
//   - insert_user_book with status 2 creates a read by itself (started_at
//     today, edition_id set) and a `user_book_read_started` journal entry.
//   - update_user_book_read with ONLY progress_pages KEEPS started_at and
//     edition_id: partial updates are safe here, contrary to the
//     audiobookshelf-hardcover-sync changelog. Hardcover computes
//     `progress` (%) from pages and the edition's page count (10 → 3.24).
//   - review_markdown works: plain text in, review_raw back verbatim,
//     `review` back as HTML (<p>…</p>), review_slate built by Hardcover,
//     has_review true, reviewed_at stamped.
//   - CAUTION: that same update (rating 4 + review_markdown, nothing else)
//     moved the Currently Reading book to Read: status_id 3, read_count 1,
//     last_read_date today, the open read finished with progress_pages
//     set to the book's 309 (100%). Whether the rating or the review does
//     it was not separated (one call sent both). So step 6's "finishes the
//     open read" result below came from step 4; status_id alone on an
//     already-finished book changed nothing. A page that lets you rate a
//     book you're still reading must expect it to be marked Read.
//   - update_user_book with ONLY rating KEEPS the review, status and privacy.
//   - delete_user_book removes the row and its reads but NOT the reading
//     journal: 5 entries (read_started, progress_updated, rated, reviewed,
//     read_finished) outlived it, all private, and delete_reading_journal
//     removed each. A remove-from-library feature must delete those too.
//   - Nothing reached the activity feed (newest activity predates the
//     test), presumably because the row was private; a public row is
//     untested.
// RUN 3 (2026-12-07, SPLIT_TEST; two private books, both deleted): it is
//   the RATING. On a Currently Reading book at page 10:
//   - ONLY rating 4 → status 3 (Read), read_count 1, last_read_date today,
//     the read finished today with progress_pages = the book's pages
//     (100%); journal: rated + user_book_read_finished.
//   - ONLY review_markdown → status stays 2, the read untouched (page 10),
//     review stored (has_review, review HTML, reviewed_at); journal:
//     reviewed.
//   So a myBooks review box is safe on a book in progress; a rating
//   control there must warn that rating finishes the book. Cleanup again
//   left nothing (journal entries deleted one by one).
// RUN 4 (2026-12-07, PERCENT_TEST; one private book, deleted): sending ONLY
//   `progress` (50, 33.3, 99, 100) is ACCEPTED (no error) but IGNORED: the
//   read stayed at progress 3.24 = page 10 of 309, status unchanged, other
//   fields intact. Hardcover derives `progress` from progress_pages, so its
//   own Percent mode must convert to pages; myBooks has to as well. The
//   test then reads the edition's page count and sets pages = 50%, last-1,
//   last (RUN 5).
// RUN 5 (2026-12-07, PERCENT_TEST again; one private book, deleted): the
//   read's edition page count is readable (editions(id) { pages } → 309).
//   progress_pages 155 → progress 50.16; 308 → 99.68, still Currently
//   Reading; 309 (the LAST page) → status 3 (Read), finished_at today. So
//   myBooks converts % to pages of that edition and never sends the last
//   page (api/_lib/bookupdate.mjs progressPages).
// RUN 6 (2026-12-07, ADD_TEST; one private book, deleted, journal entries
//   too): search(query, query_type "Book", per_page) → results.hits[].document
//   with id, title, author_names, release_year, pages, image.url,
//   users_count, ratings_count, slug. Text relevance first: "project hail
//   mary", "brandon sanderson" and a book's own title put the right book
//   first, but "piranesi clarke" ranked a 13-page summary (24 users) above
//   the real book (9,363). insert_user_book status 1 → Want to Read with the
//   privacy sent, no read. The same insert AGAIN returned the same row (no
//   duplicate); again with status 3 MOVED that row to Read and finished a
//   read. So an add must be refused for any book already in the library.
//   Account and activity privacy are both 1 (Public); 96 of the newest 100
//   activities are public UserBookActivity rows, so a public add very likely
//   reaches the feed (not written to prove it). api/_lib/bookupdate.mjs
//   addBook / searchBooks.
// RUN 7 (2026-12-08, SHELF_TEST, run twice; private books, all deleted,
//   journal entries too):
//   - insert_user_book status 4 (Paused) and status 5 (Did Not Finish):
//     the shelf sent, NO read made (unlike status 2, RUN 2).
//   - update_user_book with ONLY status_id 2 on a Paused book read to page
//     10 (as Currently Reading, then status_id 4): the SAME read is kept,
//     page 10 and started_at intact, paused_at stays null. Pausing with
//     ONLY status_id 4 also keeps it. On a Paused book with no read,
//     status_id 2 opens one, started today, no page.
//   So Resume (api/_lib/bookupdate.mjs resumeBook) sends only status_id 2.
//   Journal: status_paused / status_stopped / user_book_read_started.
// RUN 8 (2026-12-08, SHELF_TEST with five books; all deleted, nothing left):
//   - Want to Read → ONLY status_id 2: one read opened, started today, no page.
//   - Did Not Finish at page 10 → ONLY status_id 2: a SECOND read is opened
//     (no page); the page-10 read stays open beside it. myBooks' server
//     (openRead: newest unfinished) and the sync (openReadOf: most
//     progress) then picked different reads. Resolved by making the
//     server's openRead follow the sync's rule (most progress), so the
//     page-10 read carries on; the empty read is left in Hardcover.
//   - The Paused-at-page-10 case raced this run: the read made by the
//     status 2 insert was not readable yet, so page 10 was never set and
//     that case proves nothing. RUN 7's result stands.

// RUN 9 (2026-12-08, TIMING_TEST; read-only), after a page search took
//   ~30s and the next failed with "fetch failed":
//   - Direct from Actions: ~100ms a call (me, search, user_books lookup),
//     ~300ms a whole search; me + search in one request costs the same as
//     search alone. Unchanged after 20s and 70s idle (no stale socket).
//   - Through the deployed api/fam.js (probe-books-search-endpoint.mjs):
//     1.8s cold, ~300ms warm (Vercel sfo1 edge, iad1 function).
//   - Five searches back to back through Vercel got HTTP 429 on the 4th:
//     "API rate limit exceeded for tier 'Free'. Try again in 1 seconds."
//   So the slow/failed search was a transient Vercel → Hardcover failure,
//   not Hardcover's normal speed. bookupdate.mjs's hardcoverQuery now times
//   out, retries queries once and anything on 429, never a mutation on a
//   dropped connection; the search folds `me` into its request.

// RUN 10 (2026-12-08, READ_TEST; three private books, all deleted, their
//   journal entries too), for an Add a book on the Finished card:
//   - insert_user_book status 3 → status 3, ONE read: started -, finished
//     today, progress 100, the edition's pages; last_read_date today.
//   - update_user_book_read with ONLY finished_at 2026-11-15 on that read →
//     finished 2026-11-15, and last_read_date followed.
//   - update_user_book with ONLY rating 4 → still status 3, rating 4.
//   - Each row was readable on the first read-back (~1s after the insert,
//     with the probe's 1.1s pacing).

const ENDPOINT = 'https://api.hardcover.app/v1/graphql';
const token = (process.env.HARDCOVER_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
const WRITE_TEST = String(process.env.WRITE_TEST || '').trim().toLowerCase() === 'true';
const SPLIT_TEST = String(process.env.SPLIT_TEST || '').trim().toLowerCase() === 'true';
const PERCENT_TEST = String(process.env.PERCENT_TEST || '').trim().toLowerCase() === 'true';
const ADD_TEST = String(process.env.ADD_TEST || '').trim().toLowerCase() === 'true';
const SHELF_TEST = String(process.env.SHELF_TEST || '').trim().toLowerCase() === 'true';
const TIMING_TEST = String(process.env.TIMING_TEST || '').trim().toLowerCase() === 'true';
const READ_TEST = String(process.env.READ_TEST || '').trim().toLowerCase() === 'true';
const TEST_BOOK_ID = Number(process.env.TEST_BOOK_ID) || null;
const MIN_GAP_MS = Number(process.env.PROBE_GAP_MS ?? 1100);
const TEST_REVIEW = 'myBooks write probe: test review, deleted by the same run.';
const today = new Date().toISOString().slice(0, 10);

const truncate = (s, n = 160) => {
  const str = typeof s === 'string' ? s : JSON.stringify(s);
  return str && str.length > n ? `${str.slice(0, n)}…` : str;
};

// ---------- GraphQL ----------

let lastStart = 0;
async function gql(query, variables = {}) {
  const wait = lastStart + MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastStart = Date.now();
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'user-agent': 'personal-site-probe/1.0' },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    try { return { status: res.status, ms: ms(), ...JSON.parse(text) }; } catch { return { status: res.status, ms: ms(), nonJson: text.slice(0, 300) }; }
  } catch (err) {
    return { transport: err.cause?.message || err.message, ms: ms() };
  }
}
const errs = r => {
  if (r.transport) return `transport: ${r.transport}`;
  if (r.nonJson) return `HTTP ${r.status}, not JSON: ${r.nonJson}`;
  if (r.errors) return `HTTP ${r.status}: ${r.errors.map(e => e.message).join(' | ')}`;
  if (!r.data) return `HTTP ${r.status}, no data: ${truncate(r, 300)}`;
  return null;
};

// ---------- introspection ----------

const TYPE_REF = 'kind name ofType { kind name ofType { kind name ofType { kind name } } }';
const typeCache = new Map();
async function typeInfo(name) {
  if (!name) return null;
  if (typeCache.has(name)) return typeCache.get(name);
  const r = await gql(`query($n: String!) { __type(name: $n) { kind name
    fields { name args { name type { ${TYPE_REF} } } type { ${TYPE_REF} } }
    inputFields { name type { ${TYPE_REF} } } } }`, { n: name });
  const info = errs(r) ? { error: errs(r) } : (r.data.__type || { error: 'no such type' });
  typeCache.set(name, info);
  return info;
}
// `Int!`, `[String!]`, as a variable declaration needs it.
const typeStr = t => (!t ? '?' : t.kind === 'NON_NULL' ? `${typeStr(t.ofType)}!` : t.kind === 'LIST' ? `[${typeStr(t.ofType)}]` : t.name);
const base = t => (t?.ofType ? base(t.ofType) : t);
const fieldNames = info => new Set((info?.fields || []).map(f => f.name));

// The scalar fields of a type, for a selection set (no subfields needed).
async function scalarSelection(name) {
  const info = await typeInfo(name);
  return (info?.fields || [])
    .filter(f => ['SCALAR', 'ENUM'].includes(base(f.type).kind) && !f.args.some(a => a.type.kind === 'NON_NULL'))
    .map(f => f.name);
}

let mutationRoot = null;
const mutationField = name => mutationRoot?.fields?.find(f => f.name === name);

// Calls a mutation by name with { argName: value }, declaring each
// variable with the schema's own type so nothing is guessed. Argument
// NAMES are not guessed either: `$id` goes to the one scalar argument and
// `$input` to the one input-object argument, whatever they are called
// (e.g. update_user_book(id, object), insert_user_book_read(user_book_id,
// user_book_read)).
async function mutate(name, given) {
  const field = mutationField(name);
  if (!field) return { err: `mutation ${name} absent` };
  const values = { ...given };
  for (const [key, kind] of [['$id', 'SCALAR'], ['$input', 'INPUT_OBJECT']]) {
    if (!(key in values)) continue;
    const args = field.args.filter(a => base(a.type).kind === kind);
    if (args.length !== 1) return { err: `${name}: expected one ${kind} argument, found ${args.map(a => a.name).join(', ') || 'none'}` };
    values[args[0].name] = values[key];
    delete values[key];
  }
  const used = field.args.filter(a => a.name in values);
  const missing = field.args.filter(a => a.type.kind === 'NON_NULL' && !(a.name in values)).map(a => a.name);
  if (missing.length) return { err: `${name} needs ${missing.join(', ')}` };
  const ret = base(field.type);
  const sel = ret.kind === 'OBJECT' ? ` { ${(await scalarSelection(ret.name)).join(' ') || '__typename'} }` : '';
  const decl = used.length ? `(${used.map(a => `$${a.name}: ${typeStr(a.type)}`).join(', ')})` : '';
  const call = used.length ? `(${used.map(a => `${a.name}: $${a.name}`).join(', ')})` : '';
  const r = await gql(`mutation${decl} { ${name}${call}${sel} }`, values);
  if (errs(r)) return { err: errs(r) };
  const out = r.data[name];
  // Hardcover's *IdType returns carry an `error` string instead of failing.
  if (out && typeof out === 'object' && out.error) return { err: `${name} returned error: ${out.error}`, out };
  return { out };
}

// ---------- shapes ----------

// Structure of a JSON value with every string replaced, so a review's
// shape can be printed without its words.
function shapeOf(v, depth = 0) {
  if (depth > 6) return '…';
  if (Array.isArray(v)) return v.slice(0, 2).map(x => shapeOf(x, depth + 1)).concat(v.length > 2 ? [`…+${v.length - 2}`] : []);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shapeOf(x, depth + 1)]));
  return typeof v === 'string' ? '<str>' : v;
}
// The same structure with the first `text` leaf set to `text` and every
// other string leaf under a `text` key emptied.
function withText(v, text) {
  let done = false;
  const walk = x => {
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === 'object') {
      return Object.fromEntries(Object.entries(x).map(([k, y]) => {
        if (k === 'text' && typeof y === 'string') { const t = done ? '' : text; done = true; return [k, t]; }
        return [k, walk(y)];
      }));
    }
    return x;
  };
  const out = walk(v);
  return done ? out : null;
}

// ---------- phase A ----------

const USER_BOOK_WANT = ['id', 'book_id', 'status_id', 'privacy_setting_id', 'rating', 'review', 'review_raw', 'review_slate', 'review_has_spoilers', 'has_review', 'reviewed_at', 'date_added', 'first_started_reading_date', 'last_read_date', 'read_count', 'updated_at'];
const READ_WANT = ['id', 'started_at', 'finished_at', 'paused_at', 'progress', 'progress_pages', 'progress_seconds', 'edition_id'];
let ubFields = [], readFields = [];

async function phaseA() {
  console.log('\n=== A. write mutations (introspection only)');
  mutationRoot = await typeInfo('mutation_root');
  if (mutationRoot?.error) { console.log(`mutation_root: ${mutationRoot.error}`); return false; }
  const names = mutationRoot.fields.map(f => f.name);
  const relevant = names.filter(n => /user_book|review|reading_journal|list_book/i.test(n));
  console.log(`mutation_root: ${names.length} mutations; relevant: ${relevant.join(', ') || '(none)'}`);
  const inputsShown = new Set();
  for (const n of relevant) {
    const f = mutationField(n);
    console.log(`\n${n}(${f.args.map(a => `${a.name}: ${typeStr(a.type)}`).join(', ')}) → ${typeStr(f.type)}`);
    const ret = base(f.type);
    if (ret.kind === 'OBJECT') console.log(`  returns ${ret.name} { ${(await typeInfo(ret.name))?.fields?.map(x => `${x.name}: ${typeStr(x.type)}`).join(', ')} }`);
    for (const a of f.args) {
      const t = base(a.type);
      if (t.kind !== 'INPUT_OBJECT' || inputsShown.has(t.name)) continue;
      inputsShown.add(t.name);
      const info = await typeInfo(t.name);
      console.log(`  input ${t.name}: ${info?.error || info.inputFields.map(x => `${x.name}: ${typeStr(x.type)}`).join(', ')}`);
    }
  }

  const ub = await typeInfo('user_books');
  const rd = await typeInfo('user_book_reads');
  ubFields = USER_BOOK_WANT.filter(f => fieldNames(ub).has(f));
  readFields = READ_WANT.filter(f => fieldNames(rd).has(f));
  console.log(`\nreadable on user_books: ${ubFields.join(', ')}`);
  console.log(`readable on user_book_reads: ${readFields.join(', ')}`);
  const priv = await gql('{ privacy_settings { id setting } }');
  console.log(`privacy_settings: ${errs(priv) || JSON.stringify(priv.data.privacy_settings)}`);
  return true;
}

// ---------- phase B ----------

async function readBack(ubId) {
  const r = await gql(`query($id: Int!) { user_books(where: {id: {_eq: $id}}) { ${ubFields.join(' ')} user_book_reads { ${readFields.join(' ')} } } }`, { id: ubId });
  if (errs(r)) return { err: errs(r) };
  return { row: r.data.user_books[0] || null };
}
const showRow = (label, row) => {
  if (!row) { console.log(`  ${label}: (row not found)`); return; }
  const { user_book_reads: reads = [], review_slate, ...rest } = row;
  const slate = review_slate === undefined ? '' : `, review_slate shape ${truncate(shapeOf(review_slate), 200)}`;
  console.log(`  ${label}: ${JSON.stringify(rest)}${slate}`);
  console.log(`    reads (${reads.length}): ${reads.map(x => JSON.stringify(x)).join(' | ') || '-'}`);
};

async function phaseB(uid) {
  console.log('\n=== B. write test');
  const lib = await gql('query($u: Int!) { user_books(where: {user_id: {_eq: $u}}, limit: 1000) { id book_id } }', { u: uid });
  if (errs(lib)) { console.log(`library: ${errs(lib)}; write test skipped.`); return; }
  const shelved = new Set(lib.data.user_books.map(r => r.book_id));
  console.log(`library: ${shelved.size} books on shelves`);

  const priv = await gql('{ privacy_settings { id setting } }');
  const privateId = errs(priv) ? null : priv.data.privacy_settings.find(p => /private/i.test(p.setting))?.id;
  if (!privateId) { console.log(`no "private" privacy setting found (${errs(priv) || JSON.stringify(priv.data.privacy_settings)}); write test skipped rather than write a visible row.`); return; }
  console.log(`private privacy_setting_id: ${privateId}`);

  // The throwaway book.
  let book;
  if (TEST_BOOK_ID) {
    const r = await gql('query($id: Int!) { books(where: {id: {_eq: $id}}) { id title pages } }', { id: TEST_BOOK_ID });
    book = errs(r) ? null : r.data.books[0];
    if (!book) { console.log(`TEST_BOOK_ID ${TEST_BOOK_ID}: ${errs(r) || 'not found'}`); return; }
  } else {
    const bookInfo = await typeInfo('books');
    const order = fieldNames(bookInfo).has('users_count') ? ', order_by: {users_count: desc}' : '';
    const r = await gql(`query($ids: [Int!]) { books(where: {id: {_nin: $ids}, pages: {_gt: 100}}, limit: 1${order}) { id title pages } }`, { ids: [...shelved] });
    book = errs(r) ? null : r.data.books[0];
    if (!book) { console.log(`picking a test book: ${errs(r) || 'none found'}`); return; }
  }
  if (shelved.has(book.id)) { console.log(`book ${book.id} "${book.title}" is already on a shelf; refusing to touch a real row.`); return; }
  console.log(`test book: ${book.id} "${book.title}" (${book.pages ?? '?'} pages)`);

  // Journal entries already on this book (normally none: it is on no
  // shelf). Cleanup deletes only entries created after this list.
  journalsBefore = await journalIds(uid, book.id);
  console.log(`reading journal entries on this book before the test: ${journalsBefore ? journalsBefore.size : 'unreadable'}`);

  let ubId = null;
  const results = {};
  try {
    // 1. Add as Currently Reading, private.
    console.log('\n-- 1. insert_user_book (status 2, private)');
    const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 2, privacy_setting_id: privateId } });
    console.log(`  → ${ins.err || JSON.stringify(ins.out)}`);
    ubId = ins.out?.id ?? null;
    if (!ubId) {
      // Find it anyway, in case it was created but the id wasn't returned.
      const r = await gql('query($u: Int!, $b: Int!) { user_books(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}) { id } }', { u: uid, b: book.id });
      ubId = errs(r) ? null : r.data.user_books[0]?.id ?? null;
      if (!ubId) { console.log('  no user_book created; nothing else to test.'); return; }
      console.log(`  found the row anyway: id ${ubId}`);
    }
    let { row } = await readBack(ubId);
    showRow('after insert', row);
    results.autoRead = (row?.user_book_reads?.length || 0) > 0;

    // 2. A read with a start date and pages.
    console.log('\n-- 2. read with started_at + progress_pages 10');
    let readId = row?.user_book_reads?.[0]?.id ?? null;
    if (readId) {
      const up = await mutate('update_user_book_read', { $id: readId, $input: { started_at: today, progress_pages: 10 } });
      console.log(`  update_user_book_read (the auto-created read) → ${up.err || JSON.stringify(up.out)}`);
    } else {
      const ir = await mutate('insert_user_book_read', { $id: ubId, $input: { started_at: today, progress_pages: 10 } });
      console.log(`  insert_user_book_read → ${ir.err || JSON.stringify(ir.out)}`);
      readId = ir.out?.id ?? null;
    }
    ({ row } = await readBack(ubId));
    showRow('after progress 10', row);
    readId = readId || row?.user_book_reads?.[0]?.id || null;

    // 3. The null-overwrite question.
    if (readId) {
      console.log('\n-- 3. update_user_book_read with ONLY progress_pages 20');
      const up = await mutate('update_user_book_read', { $id: readId, $input: { progress_pages: 20 } });
      console.log(`  → ${up.err || JSON.stringify(up.out)}`);
      ({ row } = await readBack(ubId));
      showRow('after progress 20', row);
      const read = row?.user_book_reads?.find(x => x.id === readId);
      if (read && !up.err) {
        results.readPartial = read.started_at ? 'KEEPS omitted fields (started_at survived)' : 'WIPES omitted fields (started_at became null)';
        results.progressPct = read.progress ?? 'null';
      }
    }

    // 4. Rating + review. The review's input field is whatever the schema
    // offers; the existing review's shape (phase A) is tried first.
    console.log('\n-- 4. update_user_book: rating 4 + review');
    const updInput = base(mutationField('update_user_book')?.args.find(a => base(a.type).kind === 'INPUT_OBJECT')?.type);
    const updFields = new Set(((await typeInfo(updInput?.name))?.inputFields || []).map(f => f.name));
    const candidates = [];
    // RUN 1: review_markdown (String) exists on both inputs, and is what a
    // myBooks text box would send, so it goes first.
    if (updFields.has('review_markdown')) candidates.push(['review_markdown (string)', { review_markdown: TEST_REVIEW }]);
    if (updFields.has('review_slate')) {
      if (existingSlate) { const mimic = withText(existingSlate, TEST_REVIEW); if (mimic) candidates.push(['review_slate (shape of the existing review)', { review_slate: mimic }]); }
      candidates.push(['review_slate (array of paragraphs)', { review_slate: [{ type: 'paragraph', children: [{ text: TEST_REVIEW }] }] }]);
      candidates.push(['review_slate ({document: {children}})', { review_slate: { document: { children: [{ type: 'paragraph', children: [{ text: TEST_REVIEW }] }] } } }]);
    }
    if (updFields.has('review')) candidates.push(['review (string)', { review: TEST_REVIEW }]);
    if (updFields.has('review_raw')) candidates.push(['review_raw (string)', { review_raw: TEST_REVIEW }]);
    console.log(`  review-ish input fields: ${[...updFields].filter(f => /review|spoiler/.test(f)).join(', ') || '(none)'}`);
    for (const [label, fields] of candidates) {
      const up = await mutate('update_user_book', { $id: ubId, $input: { rating: 4, ...fields } });
      ({ row } = await readBack(ubId));
      const ok = !up.err && (row?.has_review || (row?.review_raw || '').includes('myBooks write probe'));
      console.log(`  ${label} → ${up.err || 'accepted'}; has_review ${row?.has_review}, review_raw ${truncate(row?.review_raw ?? null, 80)}`);
      if (ok) { results.review = label; break; }
    }
    if (!candidates.length) {
      const up = await mutate('update_user_book', { $id: ubId, $input: { rating: 4 } });
      console.log(`  no review field offered; rating only → ${up.err || 'accepted'}`);
    }
    showRow('after rating + review', row);

    // 5. Null-overwrite on user_book.
    console.log('\n-- 5. update_user_book with ONLY rating 3');
    const before = row;
    const up5 = await mutate('update_user_book', { $id: ubId, $input: { rating: 3 } });
    console.log(`  → ${up5.err || JSON.stringify(up5.out)}`);
    ({ row } = await readBack(ubId));
    showRow('after rating only', row);
    if (row && before && !up5.err) {
      const lost = ['status_id', 'privacy_setting_id', 'review_raw', 'has_review', 'reviewed_at']
        .filter(k => k in before && before[k] !== null && before[k] !== false && (row[k] === null || row[k] === false || row[k] === undefined));
      results.bookPartial = lost.length ? `WIPES omitted fields: ${lost.join(', ')}` : 'KEEPS omitted fields';
    }

    // 6. Mark as Read.
    console.log('\n-- 6. update_user_book with ONLY status_id 3 (Read)');
    const up6 = await mutate('update_user_book', { $id: ubId, $input: { status_id: 3 } });
    console.log(`  → ${up6.err || JSON.stringify(up6.out)}`);
    ({ row } = await readBack(ubId));
    showRow('after status Read', row);
    const r6 = row?.user_book_reads?.find(x => x.id === readId);
    if (row && !up6.err) results.finishOnRead = r6?.finished_at ? `yes (finished_at ${r6.finished_at})` : 'no (finished_at still null)';
  } finally {
    if (ubId) await cleanup(ubId, uid, book);
  }

  console.log('\n=== summary');
  console.log(`adding as Currently Reading creates a read by itself: ${results.autoRead ?? 'unknown'}`);
  console.log(`update_user_book_read, partial: ${results.readPartial ?? 'unknown'}`);
  console.log(`progress % after progress_pages 20: ${results.progressPct ?? 'unknown'}`);
  console.log(`review written via: ${results.review ?? 'NONE worked'}`);
  console.log(`update_user_book, partial: ${results.bookPartial ?? 'unknown'}`);
  console.log(`status → Read finishes the open read: ${results.finishOnRead ?? 'unknown'}`);
}

// Reading journal (RUN 1 found insert/update/delete_reading_journal):
// Hardcover may log status and progress changes there, and deleting the
// user_book may not take them along. null = couldn't read.
let journalsBefore = null;
async function journalRows(uid, bookId) {
  const q = await typeInfo('query_root');
  if (!fieldNames(q).has('reading_journals')) return null;
  const sel = (await scalarSelection('reading_journals')).filter(f => ['id', 'event', 'action_at', 'privacy_setting_id', 'created_at'].includes(f));
  const r = await gql(`query($u: Int!, $b: Int!) { reading_journals(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}, order_by: {id: asc}) { ${sel.join(' ')} } }`, { u: uid, b: bookId });
  if (errs(r)) { console.log(`  reading_journals: ${errs(r)}`); return null; }
  return r.data.reading_journals;
}
async function journalIds(uid, bookId) {
  const rows = await journalRows(uid, bookId);
  return rows ? new Set(rows.map(j => j.id)) : null;
}

// ---------- split test (SPLIT_TEST) ----------

// RUN 2 sent rating + review in one call and the Currently Reading book
// came back Read. This separates them: two fresh throwaway books, each
// added as Currently Reading at page 10, one given ONLY a rating, the
// other ONLY a review. Each is deleted (journal entries included) before
// the next starts.
async function phaseSplit(uid) {
  console.log('\n=== S. rating vs review on a Currently Reading book');
  const lib = await gql('query($u: Int!) { user_books(where: {user_id: {_eq: $u}}, limit: 1000) { id book_id } }', { u: uid });
  if (errs(lib)) { console.log(`library: ${errs(lib)}; split test skipped.`); return; }
  const shelved = new Set(lib.data.user_books.map(r => r.book_id));
  const priv = await gql('{ privacy_settings { id setting } }');
  const privateId = errs(priv) ? null : priv.data.privacy_settings.find(p => /private/i.test(p.setting))?.id;
  if (!privateId) { console.log('no "private" privacy setting found; split test skipped.'); return; }
  const order = fieldNames(await typeInfo('books')).has('users_count') ? ', order_by: {users_count: desc}' : '';
  const r = await gql(`query($ids: [Int!]) { books(where: {id: {_nin: $ids}, pages: {_gt: 100}}, limit: 2${order}) { id title pages } }`, { ids: [...shelved] });
  const books = errs(r) ? [] : r.data.books.filter(b => !shelved.has(b.id));
  if (books.length < 2) { console.log(`picking two test books: ${errs(r) || `found ${books.length}`}`); return; }

  const cases = [
    ['rating only', { rating: 4 }],
    ['review only', { review_markdown: TEST_REVIEW }],
  ];
  const verdicts = [];
  for (const [i, [label, input]] of cases.entries()) {
    const book = books[i];
    console.log(`\n-- ${label}: book ${book.id} "${book.title}" (${book.pages ?? '?'} pages)`);
    journalsBefore = await journalIds(uid, book.id);
    let ubId = null;
    try {
      const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 2, privacy_setting_id: privateId } });
      ubId = ins.out?.id ?? null;
      if (!ubId) {
        const f = await gql('query($u: Int!, $b: Int!) { user_books(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}) { id } }', { u: uid, b: book.id });
        ubId = errs(f) ? null : f.data.user_books[0]?.id ?? null;
      }
      console.log(`  insert_user_book → ${ins.err || JSON.stringify(ins.out)}`);
      if (!ubId) { verdicts.push(`${label}: not tested (insert failed)`); continue; }
      let { row } = await readBack(ubId);
      const readId = row?.user_book_reads?.[0]?.id ?? null;
      if (readId) {
        const up = await mutate('update_user_book_read', { $id: readId, $input: { progress_pages: 10 } });
        if (up.err) console.log(`  progress 10 → ${up.err}`);
      }
      ({ row } = await readBack(ubId));
      showRow('before', row);
      const up = await mutate('update_user_book', { $id: ubId, $input: input });
      console.log(`  update_user_book(${JSON.stringify(input)}) → ${up.err || JSON.stringify(up.out)}`);
      ({ row } = await readBack(ubId));
      showRow('after', row);
      const read = row?.user_book_reads?.find(x => x.id === readId) || row?.user_book_reads?.[0];
      if (up.err || !row) verdicts.push(`${label}: not tested (${up.err || 'row not found'})`);
      else verdicts.push(`${label}: status ${row.status_id === 3 ? 'MOVED TO Read' : `stayed ${row.status_id}`}, read finished_at ${read?.finished_at ?? 'null'}, progress_pages ${read?.progress_pages ?? 'null'}`);
    } finally {
      if (ubId) await cleanup(ubId, uid, book, { quiet: true });
    }
  }
  console.log('\n=== split summary');
  for (const v of verdicts) console.log(v);
}

// ---------- shelf test (SHELF_TEST) ----------

// Adds as Paused / Did Not Finish (myBooks' Add a book on those cards) and
// Resume (Paused → Currently Reading with ONLY status_id 2) were never
// measured. Two fresh private throwaway books, each deleted (journal
// entries included) before the next starts.
async function phaseShelf(uid) {
  console.log('\n=== H. Paused / Did Not Finish adds, and Resume');
  const lib = await gql('query($u: Int!) { user_books(where: {user_id: {_eq: $u}}, limit: 1000) { id book_id } }', { u: uid });
  if (errs(lib)) { console.log(`library: ${errs(lib)}; shelf test skipped.`); return; }
  const shelved = new Set(lib.data.user_books.map(r => r.book_id));
  const priv = await gql('{ privacy_settings { id setting } }');
  const privateId = errs(priv) ? null : priv.data.privacy_settings.find(p => /private/i.test(p.setting))?.id;
  if (!privateId) { console.log('no "private" privacy setting found; shelf test skipped.'); return; }
  const order = fieldNames(await typeInfo('books')).has('users_count') ? ', order_by: {users_count: desc}' : '';
  const r = await gql(`query($ids: [Int!]) { books(where: {id: {_nin: $ids}, pages: {_gt: 100}}, limit: 5${order}) { id title pages } }`, { ids: [...shelved] });
  const books = errs(r) ? [] : r.data.books.filter(b => !shelved.has(b.id));
  if (books.length < 5) { console.log(`picking five test books: ${errs(r) || `found ${books.length}`}`); return; }
  const verdicts = [];
  const findId = async (bookId) => {
    const f = await gql('query($u: Int!, $b: Int!) { user_books(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}) { id } }', { u: uid, b: bookId });
    return errs(f) ? null : f.data.user_books[0]?.id ?? null;
  };
  const readsOf = row => (row?.user_book_reads || []).map(x => `#${x.id} started ${x.started_at ?? '-'} finished ${x.finished_at ?? '-'} paused ${x.paused_at ?? '-'} pages ${x.progress_pages ?? '-'}`).join('; ') || 'no reads';

  // 1. Paused, then Resume, then pause again.
  {
    const book = books[0];
    console.log(`\n-- Paused + Resume: book ${book.id} "${book.title}"`);
    journalsBefore = await journalIds(uid, book.id);
    let ubId = null;
    try {
      const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 4, privacy_setting_id: privateId } });
      ubId = ins.out?.id ?? await findId(book.id);
      console.log(`  insert_user_book(status 4) → ${ins.err || JSON.stringify(ins.out)}`);
      if (!ubId) verdicts.push('Paused add: FAILED (no row)');
      else {
        let { row } = await readBack(ubId);
        showRow('added as Paused', row);
        verdicts.push(`Paused add: status ${row?.status_id}, ${readsOf(row)}`);
        const readId = row?.user_book_reads?.[0]?.id ?? null;
        if (readId) {
          const up = await mutate('update_user_book_read', { $id: readId, $input: { progress_pages: 10 } });
          console.log(`  progress 10 → ${up.err || 'ok'}`);
          ({ row } = await readBack(ubId));
          showRow('paused at page 10', row);
        }
        const res = await mutate('update_user_book', { $id: ubId, $input: { status_id: 2 } });
        console.log(`  update_user_book({status_id: 2}) → ${res.err || JSON.stringify(res.out)}`);
        ({ row } = await readBack(ubId));
        showRow('after Resume', row);
        verdicts.push(`Resume (status_id 2 only): ${res.err ? `ERROR ${res.err}` : `status ${row?.status_id}, ${readsOf(row)}`}`);
        const back = await mutate('update_user_book', { $id: ubId, $input: { status_id: 4 } });
        ({ row } = await readBack(ubId));
        showRow('paused again', row);
        verdicts.push(`Pause again (status_id 4 only): ${back.err ? `ERROR ${back.err}` : `status ${row?.status_id}, ${readsOf(row)}`}`);
      }
    } finally {
      if (ubId) await cleanup(ubId, uid, book, { quiet: true });
    }
  }
  // 3. The real case: read to page 10 as Currently Reading, paused, resumed.
  // Is the same read kept, page and all, or a new one opened?
  {
    const book = books[2];
    console.log(`\n-- Reading p.10 → Paused → Resume: book ${book.id} "${book.title}"`);
    journalsBefore = await journalIds(uid, book.id);
    let ubId = null;
    try {
      const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 2, privacy_setting_id: privateId } });
      ubId = ins.out?.id ?? await findId(book.id);
      console.log(`  insert_user_book(status 2) → ${ins.err || JSON.stringify(ins.out)}`);
      if (!ubId) verdicts.push('Reading→Paused→Resume: FAILED (no row)');
      else {
        let { row } = await readBack(ubId);
        const readId = row?.user_book_reads?.[0]?.id ?? null;
        if (readId) {
          const up = await mutate('update_user_book_read', { $id: readId, $input: { progress_pages: 10 } });
          console.log(`  progress 10 → ${up.err || 'ok'}`);
        }
        const pause = await mutate('update_user_book', { $id: ubId, $input: { status_id: 4 } });
        ({ row } = await readBack(ubId));
        showRow('paused at page 10', row);
        verdicts.push(`Pause at p.10 (status_id 4 only): ${pause.err ? `ERROR ${pause.err}` : `status ${row?.status_id}, ${readsOf(row)}`}`);
        const res = await mutate('update_user_book', { $id: ubId, $input: { status_id: 2 } });
        ({ row } = await readBack(ubId));
        showRow('after Resume', row);
        const same = (row?.user_book_reads || []).length === 1 && row.user_book_reads[0].id === readId;
        verdicts.push(`Resume after p.10 (status_id 2 only): ${res.err ? `ERROR ${res.err}` : `status ${row?.status_id}, ${same ? 'SAME read' : 'reads changed'}: ${readsOf(row)}`}`);
      }
    } finally {
      if (ubId) await cleanup(ubId, uid, book, { quiet: true });
    }
  }
  // 4. Did Not Finish at page 10, then back to Currently Reading (the DNF
  // card's Resume): same read kept, or a new one?
  {
    const book = books[3];
    console.log(`\n-- Reading p.10 → Did Not Finish → Reading: book ${book.id} "${book.title}"`);
    journalsBefore = await journalIds(uid, book.id);
    let ubId = null;
    try {
      const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 2, privacy_setting_id: privateId } });
      ubId = ins.out?.id ?? await findId(book.id);
      if (!ubId) verdicts.push('Reading→DNF→Reading: FAILED (no row)');
      else {
        let { row } = await readBack(ubId);
        const readId = row?.user_book_reads?.[0]?.id ?? null;
        if (readId) await mutate('update_user_book_read', { $id: readId, $input: { progress_pages: 10 } });
        const stop = await mutate('update_user_book', { $id: ubId, $input: { status_id: 5 } });
        ({ row } = await readBack(ubId));
        showRow('Did Not Finish at page 10', row);
        verdicts.push(`DNF at p.10 (status_id 5 only): ${stop.err ? `ERROR ${stop.err}` : `status ${row?.status_id}, ${readsOf(row)}`}`);
        const res = await mutate('update_user_book', { $id: ubId, $input: { status_id: 2 } });
        ({ row } = await readBack(ubId));
        showRow('after Resume from DNF', row);
        const same = (row?.user_book_reads || []).length === 1 && row.user_book_reads[0].id === readId;
        verdicts.push(`Resume from DNF (status_id 2 only): ${res.err ? `ERROR ${res.err}` : `status ${row?.status_id}, ${same ? 'SAME read' : 'reads changed'}: ${readsOf(row)}`}`);
      }
    } finally {
      if (ubId) await cleanup(ubId, uid, book, { quiet: true });
    }
  }
  // 5. Want to Read, then Currently Reading (Want to read's Read button).
  {
    const book = books[4];
    console.log(`\n-- Want to Read → Reading: book ${book.id} "${book.title}"`);
    journalsBefore = await journalIds(uid, book.id);
    let ubId = null;
    try {
      const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 1, privacy_setting_id: privateId } });
      ubId = ins.out?.id ?? await findId(book.id);
      if (!ubId) verdicts.push('Want→Reading: FAILED (no row)');
      else {
        const res = await mutate('update_user_book', { $id: ubId, $input: { status_id: 2 } });
        const { row } = await readBack(ubId);
        showRow('after Read from Want to Read', row);
        verdicts.push(`Read from Want (status_id 2 only): ${res.err ? `ERROR ${res.err}` : `status ${row?.status_id}, ${readsOf(row)}`}`);
      }
    } finally {
      if (ubId) await cleanup(ubId, uid, book, { quiet: true });
    }
  }
  // 2. Did Not Finish.
  {
    const book = books[1];
    console.log(`\n-- Did Not Finish add: book ${book.id} "${book.title}"`);
    journalsBefore = await journalIds(uid, book.id);
    let ubId = null;
    try {
      const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 5, privacy_setting_id: privateId } });
      ubId = ins.out?.id ?? await findId(book.id);
      console.log(`  insert_user_book(status 5) → ${ins.err || JSON.stringify(ins.out)}`);
      if (!ubId) verdicts.push('DNF add: FAILED (no row)');
      else {
        const { row } = await readBack(ubId);
        showRow('added as Did Not Finish', row);
        verdicts.push(`DNF add: status ${row?.status_id}, ${readsOf(row)}`);
      }
    } finally {
      if (ubId) await cleanup(ubId, uid, book, { quiet: true });
    }
  }
  console.log('\n=== shelf summary');
  for (const v of verdicts) console.log(v);
}

// ---------- percent test (PERCENT_TEST) ----------

// myBooks wants Hardcover's Page / Percent choice. DatesReadInput has
// `progress: Float` (RUN 1), never sent until now. On one fresh Currently
// Reading book (page 10 to start), each step sends ONLY `progress`:
//   50    → is it kept? does progress_pages follow, stay at 10, or go null?
//           do started_at / edition_id survive?
//   33.3  → are fractions kept or rounded?
//   99    → still Currently Reading?
//   100   → does 100% alone mark the book Read (as a rating does, RUN 3)?
// Then the book is deleted, journal entries included.
async function phasePercent(uid) {
  // (RUN 4 found `progress` ignored; the pages steps below were added after.)
  console.log('\n=== P. progress as a percentage');
  const lib = await gql('query($u: Int!) { user_books(where: {user_id: {_eq: $u}}, limit: 1000) { id book_id } }', { u: uid });
  if (errs(lib)) { console.log(`library: ${errs(lib)}; percent test skipped.`); return; }
  const shelved = new Set(lib.data.user_books.map(r => r.book_id));
  const priv = await gql('{ privacy_settings { id setting } }');
  const privateId = errs(priv) ? null : priv.data.privacy_settings.find(p => /private/i.test(p.setting))?.id;
  if (!privateId) { console.log('no "private" privacy setting found; percent test skipped.'); return; }
  const order = fieldNames(await typeInfo('books')).has('users_count') ? ', order_by: {users_count: desc}' : '';
  const r = await gql(`query($ids: [Int!]) { books(where: {id: {_nin: $ids}, pages: {_gt: 100}}, limit: 1${order}) { id title pages } }`, { ids: [...shelved] });
  const book = errs(r) ? null : r.data.books.find(b => !shelved.has(b.id));
  if (!book) { console.log(`picking a test book: ${errs(r) || 'none found'}`); return; }
  console.log(`test book: ${book.id} "${book.title}" (${book.pages ?? '?'} pages)`);
  journalsBefore = await journalIds(uid, book.id);

  const lines = [];
  let ubId = null;
  try {
    const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 2, privacy_setting_id: privateId } });
    ubId = ins.out?.id ?? null;
    console.log(`  insert_user_book → ${ins.err || JSON.stringify(ins.out)}`);
    if (!ubId) return;
    let { row } = await readBack(ubId);
    const readId = row?.user_book_reads?.[0]?.id ?? null;
    if (!readId) { console.log('  no read was created; nothing to test.'); return; }
    const base0 = await mutate('update_user_book_read', { $id: readId, $input: { progress_pages: 10 } });
    if (base0.err) console.log(`  baseline page 10 → ${base0.err}`);
    ({ row } = await readBack(ubId));
    showRow('baseline (page 10)', row);
    for (const pct of [50, 33.3, 99, 100]) {
      const up = await mutate('update_user_book_read', { $id: readId, $input: { progress: pct } });
      ({ row } = await readBack(ubId));
      showRow(`after ONLY progress ${pct}`, row);
      const read = row?.user_book_reads?.find(x => x.id === readId);
      lines.push(`progress ${pct} → ${up.err ? `ERROR ${up.err}` : `progress ${read?.progress ?? 'null'}, progress_pages ${read?.progress_pages ?? 'null'}, started_at ${read?.started_at ?? 'null'}, edition_id ${read?.edition_id ?? 'null'}, finished_at ${read?.finished_at ?? 'null'}, status_id ${row?.status_id}`}`);
      if (row?.status_id !== 2) break;
    }

    // RUN 4: `progress` alone is ignored, so Percent must become pages. Can
    // the read's edition page count be read, does pages = pct × that give
    // the percentage back, and does the LAST page mark the book Read?
    const read0 = row?.user_book_reads?.find(x => x.id === readId);
    const ed = read0?.edition_id ? await gql('query($id: Int!) { editions(where: {id: {_eq: $id}}) { id pages } }', { id: read0.edition_id }) : null;
    const edPages = ed && !errs(ed) ? ed.data.editions[0]?.pages ?? null : null;
    lines.push(`read's edition ${read0?.edition_id ?? 'none'}: pages ${ed ? (errs(ed) || edPages) : 'n/a'} (book pages ${book.pages ?? '?'})`);
    if (edPages && row?.status_id === 2) {
      for (const target of [Math.round(edPages * 0.5), edPages - 1, edPages]) {
        const up = await mutate('update_user_book_read', { $id: readId, $input: { progress_pages: target } });
        ({ row } = await readBack(ubId));
        showRow(`after ONLY progress_pages ${target} of ${edPages}`, row);
        const read = row?.user_book_reads?.find(x => x.id === readId);
        lines.push(`progress_pages ${target}/${edPages} → ${up.err ? `ERROR ${up.err}` : `progress ${read?.progress ?? 'null'}, finished_at ${read?.finished_at ?? 'null'}, status_id ${row?.status_id}`}`);
        if (row?.status_id !== 2) break;
      }
    }
  } finally {
    if (ubId) await cleanup(ubId, uid, book, { quiet: true });
  }
  console.log('\n=== percent summary');
  for (const l of lines) console.log(l);
}

// ---------- add test (ADD_TEST) ----------

// Could myBooks' Want to Read card add a book? Four questions:
//   1. SEARCH: what does query_root.search take and return, and are the
//      results good enough to pick a book from (title, author, year,
//      cover, pages)? Searched by title, by title + author, and by the
//      test book's own title (where does it rank?).
//   2. ADD: insert_user_book with status_id 1 (Want to Read), PRIVATE. Is
//      a read created? What does the row look like?
//   3. AGAIN: the same insert a second time. Refused, a duplicate row, or
//      the same row back? (A book already on another shelf is the real
//      case; the server must not create a second copy.)
//   4. FEED: read-only. Which activity events the manager's own past
//      shelving produced (do public Want to Read adds post one?), and the
//      account's default privacy. Nothing public is written to find out.
// Everything added is deleted, journal entries included.
async function phaseAdd(uid) {
  console.log('\n=== W. Want to Read: search and add');

  // 1. search
  const q = await typeInfo('query_root');
  const sField = q?.fields?.find(f => f.name === 'search');
  if (!sField) console.log('query_root.search: absent');
  else {
    console.log(`search(${sField.args.map(a => `${a.name}: ${typeStr(a.type)}`).join(', ')}) → ${typeStr(sField.type)}`);
    const ret = base(sField.type);
    const retSel = ret.kind === 'OBJECT' ? (await scalarSelection(ret.name)) : [];
    console.log(`  ${ret.name} fields: ${retSel.join(', ') || '(scalar)'}`);
    const argNames = new Set(sField.args.map(a => a.name));
    const run = async (label, query) => {
      const vars = { query };
      const decl = ['$query: String!'];
      const call = ['query: $query'];
      if (argNames.has('query_type')) { vars.qt = 'Book'; decl.push('$qt: String'); call.push('query_type: $qt'); }
      if (argNames.has('per_page')) { vars.pp = 5; decl.push('$pp: Int'); call.push('per_page: $pp'); }
      const r = await gql(`query(${decl.join(', ')}) { search(${call.join(', ')})${retSel.length ? ` { ${retSel.join(' ')} }` : ''} }`, vars);
      if (errs(r)) { console.log(`  search "${query}" (${label}): ${errs(r)}`); return null; }
      const out = r.data.search;
      const res = out?.results ?? out;
      const hits = res?.hits || [];
      console.log(`\n  search "${query}" (${label}): found ${res?.found ?? '?'}, ids ${truncate(out?.ids, 80)}, error ${out?.error ?? 'none'}`);
      if (hits[0]?.document) console.log(`    document keys: ${Object.keys(hits[0].document).join(', ')}`);
      for (const h of hits.slice(0, 5)) {
        const d = h.document || {};
        console.log(`    ${d.id} "${truncate(d.title, 60)}" by ${truncate(d.author_names ?? d.contributions?.map?.(c => c.author?.name), 60)} · ${d.release_year ?? '?'} · ${d.pages ?? '?'} p · users ${d.users_count ?? '?'} · cover ${d.image?.url ? 'yes' : 'no'}`);
      }
      if (!hits.length) console.log(`    raw: ${truncate(res, 400)}`);
      return hits.map(h => Number(h.document?.id));
    };
    await run('title', 'project hail mary');
    await run('title + author', 'piranesi clarke');
    await run('author only', 'brandon sanderson');
  }

  // The throwaway book, as in the other tests.
  const lib = await gql('query($u: Int!) { user_books(where: {user_id: {_eq: $u}}, limit: 1000) { id book_id status_id } }', { u: uid });
  if (errs(lib)) { console.log(`library: ${errs(lib)}; add test skipped.`); return; }
  const shelved = new Set(lib.data.user_books.map(r => r.book_id));
  const priv = await gql('{ privacy_settings { id setting } }');
  const privateId = errs(priv) ? null : priv.data.privacy_settings.find(p => /private/i.test(p.setting))?.id;
  if (!privateId) { console.log('no "private" privacy setting found; add test skipped.'); return; }
  const order = fieldNames(await typeInfo('books')).has('users_count') ? ', order_by: {users_count: desc}' : '';
  const br = await gql(`query($ids: [Int!]) { books(where: {id: {_nin: $ids}, pages: {_gt: 100}}, limit: 1${order}) { id title pages } }`, { ids: [...shelved] });
  const book = errs(br) ? null : br.data.books.find(b => !shelved.has(b.id));
  if (!book) { console.log(`picking a test book: ${errs(br) || 'none found'}`); return; }
  console.log(`\ntest book: ${book.id} "${book.title}" (${book.pages ?? '?'} pages)`);
  if (sField) {
    const ids = await (async () => {
      const r = await gql('query($q: String!) { search(query: $q, query_type: "Book", per_page: 10) { results } }', { q: book.title });
      return errs(r) ? null : (r.data.search?.results?.hits || []).map(h => Number(h.document?.id));
    })();
    console.log(`  searching its own title: ${ids ? (ids.includes(book.id) ? `rank ${ids.indexOf(book.id) + 1} of ${ids.length}` : `NOT in the top ${ids.length}`) : 'search failed'}`);
  }
  journalsBefore = await journalIds(uid, book.id);

  const lines = [];
  let ubId = null;
  const extra = [];
  try {
    // 2. add as Want to Read
    const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 1, privacy_setting_id: privateId } });
    ubId = ins.out?.id ?? null;
    console.log(`  insert_user_book(status 1, private) → ${ins.err || JSON.stringify(ins.out)}`);
    if (!ubId) { lines.push(`add: FAILED ${ins.err}`); return; }
    let { row } = await readBack(ubId);
    showRow('after add', row);
    lines.push(`add as Want to Read → user_book ${ubId}, status ${row?.status_id}, privacy ${row?.privacy_setting_id}, reads ${row?.user_book_reads?.length ?? '?'}, date_added ${row?.date_added ?? 'null'}`);

    // 3. the same insert again
    const again = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 1, privacy_setting_id: privateId } });
    const rows = await gql('query($u: Int!, $b: Int!) { user_books(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}) { id status_id } }', { u: uid, b: book.id });
    const all = errs(rows) ? [] : rows.data.user_books;
    for (const r of all) if (r.id !== ubId) extra.push(r.id);
    lines.push(`add AGAIN → ${again.err ? `ERROR ${again.err}` : JSON.stringify(again.out)}; rows for the book now: ${errs(rows) || all.length}`);

    // ...and as Read, the other real case (a book already on a shelf).
    const asRead = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 3, privacy_setting_id: privateId } });
    const rows2 = await gql('query($u: Int!, $b: Int!) { user_books(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}) { id status_id } }', { u: uid, b: book.id });
    const all2 = errs(rows2) ? [] : rows2.data.user_books;
    for (const r of all2) if (r.id !== ubId && !extra.includes(r.id)) extra.push(r.id);
    lines.push(`add again as Read (status 3) → ${asRead.err ? `ERROR ${asRead.err}` : JSON.stringify(asRead.out)}; rows now: ${errs(rows2) || JSON.stringify(all2)}`);
  } finally {
    for (const id of extra) {
      const d = await mutate('delete_user_book', { $id: id });
      console.log(`  delete duplicate user_book ${id} → ${d.err || JSON.stringify(d.out)}`);
    }
    if (ubId) await cleanup(ubId, uid, book, { quiet: true });
  }

  // 4. feed and privacy, read-only
  const userInfo = await typeInfo('users');
  const privFields = (userInfo?.fields || []).filter(f => /privacy/i.test(f.name) && ['SCALAR', 'ENUM'].includes(base(f.type).kind)).map(f => f.name);
  if (privFields.length) {
    const u = await gql(`query($u: Int!) { users(where: {id: {_eq: $u}}) { ${privFields.join(' ')} } }`, { u: uid });
    lines.push(`account privacy fields: ${errs(u) || JSON.stringify(u.data.users[0])}`);
  } else lines.push('account privacy fields: none found on users');
  const counts = {};
  for (const r of lib.data.user_books) counts[r.status_id] = (counts[r.status_id] || 0) + 1;
  lines.push(`library by status: ${JSON.stringify(counts)}`);
  if (fieldNames(q).has('activities')) {
    const sel = (await scalarSelection('activities')).filter(f => !/^(data|object)$/.test(f));
    const a = await gql(`query($u: Int!) { activities(where: {user_id: {_eq: $u}}, order_by: {id: desc}, limit: 200) { ${sel.join(' ')} } }`, { u: uid });
    if (errs(a)) lines.push(`activities: ${errs(a)}`);
    else {
      const acts = a.data.activities;
      const byEvent = {};
      for (const x of acts) {
        const k = `${x.event ?? '?'} (privacy ${x.privacy_setting_id ?? '?'})`;
        byEvent[k] = (byEvent[k] || 0) + 1;
      }
      lines.push(`activities (newest ${acts.length}; fields ${sel.join(', ')}): ${JSON.stringify(byEvent)}`);
      lines.push(`  newest 3: ${acts.slice(0, 3).map(x => truncate(x, 200)).join(' | ') || '(none)'}`);
    }
  } else lines.push('activities: absent');

  console.log('\n=== add summary');
  for (const l of lines) console.log(l);
}

// Read-only. How long each call of api/_lib/bookupdate.mjs's searchBooks
// takes, and whether any fails at the transport level ("fetch failed").
async function phaseTiming(uid) {
  console.log('\n######## Timing: the Add a book search, call by call (read-only) ########');
  const line = (label, r) => console.log(`  ${label.padEnd(34)} ${String(r.ms).padStart(6)} ms  ${errs(r) || 'ok'}`);
  const searchOnce = async (query) => {
    line('me', await gql('{ me { id } }'));
    const s = await gql('query($q: String!, $n: Int) { search(query: $q, query_type: "Book", per_page: $n) { results error } }', { q: query, n: 8 });
    line(`search "${query}"`, s);
    const ids = (s.data?.search?.results?.hits || []).map((h) => Number(h?.document?.id)).filter(Boolean);
    if (ids.length) line('user_books lookup', await gql('query($u: Int!, $ids: [Int!]) { user_books(where: {user_id: {_eq: $u}, book_id: {_in: $ids}}) { book_id status_id } }', { u: uid, ids }));
    const combined = await gql('query($q: String!, $n: Int) { me { id } search(query: $q, query_type: "Book", per_page: $n) { results error } }', { q: query, n: 8 });
    line('me + search in one request', combined);
  };
  for (const q of ['The Will of the Many', 'The strength', 'Piranesi', 'The Will of the Many']) await searchOnce(q);
  for (const gap of [20, 70]) {
    console.log(`  (idle ${gap}s, then the same calls on whatever socket is left)`);
    await new Promise((r) => setTimeout(r, gap * 1000));
    await searchOnce('The strength');
  }
}

// Inserting straight to Read (status 3), for the Finished card's Add a book.
async function phaseRead(uid) {
  console.log('\n=== R. Adds straight to Read (Finished card)');
  const lib = await gql('query($u: Int!) { user_books(where: {user_id: {_eq: $u}}, limit: 1000) { id book_id } }', { u: uid });
  if (errs(lib)) { console.log(`library: ${errs(lib)}; read test skipped.`); return; }
  const shelved = new Set(lib.data.user_books.map(r => r.book_id));
  const priv = await gql('{ privacy_settings { id setting } }');
  const privateId = errs(priv) ? null : priv.data.privacy_settings.find(p => /private/i.test(p.setting))?.id;
  if (!privateId) { console.log('no "private" privacy setting found; read test skipped.'); return; }
  const order = fieldNames(await typeInfo('books')).has('users_count') ? ', order_by: {users_count: desc}' : '';
  const r = await gql(`query($ids: [Int!]) { books(where: {id: {_nin: $ids}, pages: {_gt: 100}}, limit: 3${order}) { id title pages } }`, { ids: [...shelved] });
  const books = errs(r) ? [] : r.data.books.filter(b => !shelved.has(b.id));
  if (books.length < 3) { console.log(`picking three test books: ${errs(r) || `found ${books.length}`}`); return; }
  const verdicts = [];
  const readsOf = row => (row?.user_book_reads || []).map(x => `#${x.id} started ${x.started_at ?? '-'} finished ${x.finished_at ?? '-'} pages ${x.progress_pages ?? '-'} progress ${x.progress ?? '-'}`).join('; ') || 'no reads';
  // Insert as Read, then poll the row by book (as addBook does) until it is
  // readable: the lag, to about a second (requests are paced 1.1s apart).
  const insertRead = async (book) => {
    const t0 = Date.now();
    const ins = await mutate('insert_user_book', { $input: { book_id: book.id, status_id: 3, privacy_setting_id: privateId } });
    const answered = Date.now() - t0;
    let ubId = ins.out?.id ?? null;
    let row = null;
    let tries = 0;
    while (tries < 12) {
      tries++;
      const f = await gql(`query($u: Int!, $b: Int!) { user_books(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}) { ${ubFields.join(' ')} user_book_reads { ${readFields.join(' ')} } } }`, { u: uid, b: book.id });
      row = errs(f) ? null : f.data.user_books[0] || null;
      if (row) break;
    }
    if (!ubId) ubId = row?.id ?? null;
    console.log(`  insert_user_book(status 3) → ${ins.err || JSON.stringify(ins.out)} in ${answered}ms; row readable ${row ? `on read ${tries}, ${Date.now() - t0}ms after the insert started` : 'NEVER (12 reads)'}`);
    verdicts.push(`read-back lag: ${row ? `visible on read ${tries} (${Date.now() - t0}ms)` : 'not visible after 12 reads'}`);
    return { ubId, row };
  };

  // 1. Read, nothing else.
  {
    const book = books[0];
    console.log(`\n-- Read alone: book ${book.id} "${book.title}"`);
    journalsBefore = await journalIds(uid, book.id);
    let ubId = null;
    try {
      const got = await insertRead(book);
      ubId = got.ubId;
      showRow('added as Read', got.row);
      verdicts.push(`Read add: status ${got.row?.status_id}, last_read_date ${got.row?.last_read_date ?? '-'}, ${readsOf(got.row)}`);
    } finally {
      if (ubId) await cleanup(ubId, uid, book, { quiet: true });
    }
  }
  // 2. Read, then the finish date moved to a past day.
  {
    const book = books[1];
    const past = '2026-11-15';
    console.log(`\n-- Read, finished ${past}: book ${book.id} "${book.title}"`);
    journalsBefore = await journalIds(uid, book.id);
    let ubId = null;
    try {
      const got = await insertRead(book);
      ubId = got.ubId;
      const readId = got.row?.user_book_reads?.[0]?.id ?? null;
      const w = readId
        ? await mutate('update_user_book_read', { $id: readId, $input: { finished_at: past } })
        : await mutate('insert_user_book_read', { $id: ubId, $input: { finished_at: past } });
      console.log(`  ${readId ? 'update_user_book_read' : 'insert_user_book_read'}({finished_at: ${past}}) → ${w.err || JSON.stringify(w.out)}`);
      const { row } = await readBack(ubId);
      showRow('after the past finish date', row);
      verdicts.push(`Past finish date via ${readId ? 'update' : 'insert'}_user_book_read: ${w.err ? `ERROR ${w.err}` : `status ${row?.status_id}, last_read_date ${row?.last_read_date ?? '-'}, ${readsOf(row)}`}`);
    } finally {
      if (ubId) await cleanup(ubId, uid, book, { quiet: true });
    }
  }
  // 3. Read, then a rating.
  {
    const book = books[2];
    console.log(`\n-- Read, then rated 4: book ${book.id} "${book.title}"`);
    journalsBefore = await journalIds(uid, book.id);
    let ubId = null;
    try {
      const got = await insertRead(book);
      ubId = got.ubId;
      const w = await mutate('update_user_book', { $id: ubId, $input: { rating: 4 } });
      console.log(`  update_user_book({rating: 4}) → ${w.err || JSON.stringify(w.out)}`);
      const { row } = await readBack(ubId);
      showRow('after rating', row);
      verdicts.push(`Rating on a Read add: ${w.err ? `ERROR ${w.err}` : `status ${row?.status_id}, rating ${row?.rating}, ${readsOf(row)}`}`);
    } finally {
      if (ubId) await cleanup(ubId, uid, book, { quiet: true });
    }
  }
  console.log('\n  VERDICTS (read):');
  for (const v of verdicts) console.log(`    - ${v}`);
}

async function cleanup(ubId, uid, book, { quiet = false } = {}) {
  console.log('\n-- 7. cleanup');
  const { row } = await readBack(ubId);
  const readIds = (row?.user_book_reads || []).map(x => x.id);
  const del = await mutate('delete_user_book', { $id: ubId });
  console.log(`  delete_user_book(${ubId}) → ${del.err || JSON.stringify(del.out)}`);
  const left = await gql('query($u: Int!, $b: Int!) { user_books(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}) { id } }', { u: uid, b: book.id });
  const reads = readIds.length ? await gql('query($ids: [Int!]) { user_book_reads(where: {id: {_in: $ids}}) { id } }', { ids: readIds }) : { data: { user_book_reads: [] } };
  const rowsLeft = errs(left) ? null : left.data.user_books.length;
  const readsLeft = errs(reads) ? null : reads.data.user_book_reads.length;

  // Journal entries this run created, if the delete didn't take them.
  let journalsLeft = null;
  const journals = await journalRows(uid, book.id);
  if (journals && journalsBefore) {
    const mine = journals.filter(j => !journalsBefore.has(j.id));
    console.log(`  journal entries the test created that outlived delete_user_book: ${mine.length}${mine.length ? ` (${mine.map(j => JSON.stringify(j)).join(' | ')})` : ''}`);
    for (const j of mine) {
      const d = await mutate('delete_reading_journal', { $id: j.id });
      console.log(`  delete_reading_journal(${j.id}) → ${d.err || JSON.stringify(d.out)}`);
    }
    const after = await journalIds(uid, book.id);
    journalsLeft = after ? [...after].filter(id => !journalsBefore.has(id)).length : null;
  }
  console.log(`  left behind: user_books ${rowsLeft ?? errs(left)}, user_book_reads ${readsLeft ?? errs(reads)}, reading_journals ${journalsLeft ?? 'unknown'}`);
  if (rowsLeft !== 0 || readsLeft !== 0 || (journalsLeft ?? 0) !== 0) {
    console.log(`  !!! REMOVE BY HAND on hardcover.app: "${book.title}" (book ${book.id}, user_book ${ubId}). It is private, so the sync won't publish it.`);
    process.exitCode = 1;
  }

  // Did the test reach the activity feed?
  if (quiet) return;
  const q = await typeInfo('query_root');
  if (fieldNames(q).has('activities')) {
    const sel = (await scalarSelection('activities')).filter(f => !/^(data|object)$/.test(f));
    const a = await gql(`query($u: Int!) { activities(where: {user_id: {_eq: $u}}, order_by: {id: desc}, limit: 5) { ${sel.join(' ')} } }`, { u: uid });
    console.log(`  newest activities: ${errs(a) || a.data.activities.map(x => truncate(x, 200)).join('\n    ') || '(none)'}`);
  } else console.log('  query_root.activities: absent');
}

// ---------- main ----------

let existingSlate = null;

async function main() {
  console.log(`######## Hardcover write probe (${WRITE_TEST ? 'schema + WRITE TEST' : 'schema only'}) ########`);
  if (!token) { console.log('HARDCOVER_TOKEN not set; skipped.'); return; }
  const me = await gql('{ me { id username } }');
  if (errs(me)) { console.log(`me: ${errs(me)}`); process.exitCode = 1; return; }
  const user = Array.isArray(me.data.me) ? me.data.me[0] : me.data.me;
  console.log(`user ${user.username} (${user.id})`);

  if (!(await phaseA())) { process.exitCode = 1; return; }

  // The existing review's shape (probe-hardcover RUN 2 found one).
  const sel = ['review_slate', 'review_has_spoilers', 'reviewed_at'].filter(f => ubFields.includes(f));
  if (sel.length) {
    const r = await gql(`query($u: Int!) { user_books(where: {user_id: {_eq: $u}, has_review: {_eq: true}}, limit: 1) { ${sel.join(' ')} } }`, { u: user.id });
    const row = errs(r) ? null : r.data.user_books[0];
    existingSlate = row?.review_slate ?? null;
    console.log(`existing review: ${errs(r) || (row ? `review_slate shape ${truncate(shapeOf(existingSlate), 400)}; spoilers ${row.review_has_spoilers ?? '-'}` : 'none in the library')}`);
  }

  if (SPLIT_TEST) await phaseSplit(user.id);
  if (PERCENT_TEST) await phasePercent(user.id);
  if (ADD_TEST) await phaseAdd(user.id);
  if (SHELF_TEST) await phaseShelf(user.id);
  if (TIMING_TEST) await phaseTiming(user.id);
  if (READ_TEST) await phaseRead(user.id);
  if (WRITE_TEST) await phaseB(user.id);
  else console.log('\nWRITE_TEST is not "true": phase B skipped, nothing was written.');
}

await main();
