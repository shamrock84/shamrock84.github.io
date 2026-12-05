// Checks whether the manager's Libby "want to read" tag could be synced
// one way into Hardcover's Want to Read shelf (status_id 1), so the list
// is kept in one place. READ-ONLY: it never sends a mutation. It only
// reports what a sync would do.
//
// Why one way: Libby has no API to write to, and Libby is where library
// books are found. The planned rules (not implemented here):
//   - add only, never remove: a book leaving the Libby tag (borrowed,
//     finished) is moved on in Hardcover by hand;
//   - never move a book that is already on ANY Hardcover shelf;
//   - never guess: ISBN match first, then title + author; anything
//     ambiguous is skipped and reported.
//
// Hosts: share.libbyapp.com and api.hardcover.app are unreachable from the
// sandbox this repo is edited from, so this runs on Actions.
//
// Inputs (env), both repository secrets:
//   LIBBY_WANT_TAG_URL: Libby → Tags → the tag → Actions → Export Tag →
//     Data (JSON). A capability URL: its uuid is never printed.
//   HARDCOVER_TOKEN: as for probe-hardcover.mjs.
//
// The questions it answers:
//   1. What does a Libby tag export look like (fields, ISBN/title/author)?
//      Do its caching headers suggest it updates without a re-export?
//      (Settled only by re-running after adding a book to the tag.)
//   2. For each tagged book: does Hardcover have it by ISBN, by title +
//      author, ambiguously, or not at all? Is it already on a shelf (skip)
//      or new (would add)?
//   3. What exactly does insert_user_book take? Read by introspection;
//      nothing is written.
//
// Output goes to the Actions log, which is public if the repository is.
// It prints two sample entries, plus the title of every book that did NOT
// match by ISBN (those are the cases the matching rules must be designed
// around). ISBN matches are counted, not listed.
//
// Hardcover pacing as in probe-hardcover.mjs (burst 10, 60/min,
// 5000/day). At most MAX_ENTRIES books are looked up.
//
// RUN 1 (2026-12-05):
//   - Tag export: HTTP 200, no session, same headers as the Timeline export
//     (ETag, `max-age=0, private, must-revalidate`). Shape { version: 1,
//     tag, titles: [...] }; entry fields cover, title {text, url, titleId},
//     author, publisher, isbn (NOT always present), timestamp (epoch ms,
//     when tagged), library. Same entry shape as the Timeline export.
//   - 2 entries, both "Sand" by Hugh Howey: two Libby editions (HarperCollins
//     with ISBN 9780063279599; NLA Digital with none). A sync must add the
//     Hardcover book once; the probe now reports the second as a duplicate.
//   - ISBN lookup works: the ISBN edition matched one Hardcover book, not on
//     any shelf → would add.
//   - Title lookup failed with HTTP 400: a quoting bug in this probe (the
//     query was a plain string, so "${titleOrder}" was sent literally).
//     Fixed; re-run.
//   - insert_user_book(object: UserBookCreateInput) → UserBookIdType. Input
//     includes book_id, status_id, edition_id, date_added,
//     privacy_setting_id, source (UserBookSourceSlug), imported, plus
//     rating/review/date fields a want-to-read add doesn't need.
//   - query_root.search exists (fields, filter_by, page, per_page, query,
//     query_type, sort, typos, weights → SearchOutput): a possible fallback
//     when exact title + author finds nothing.
//   - Freshness not settled: tagging timestamps are 2026-11-30.
// RUN 2 (2026-12-05): `_ilike` is refused by Hardcover (HTTP 403 "ilike and
//   related operations are not permitted on this server"). The title step
//   now uses `_eq`, then falls back to query_root.search.
// RUN 3 (2026-12-05): the ISBN-less "Sand" edition found 2 Hardcover books
//   with the exact title "Sand" and author Howey, so it was skipped as
//   ambiguous (correct: never guess); the ISBN edition already adds the book
//   once. Search fallback not exercised (exact title answered first). A sync
//   could treat an ambiguous set that contains a book already added this run
//   as a duplicate. Result: would add 1 (Sand), nothing wrong added.
// RUN 4 (2026-12-05), the freshness test: the manager added a book to the
//   tag in Libby WITHOUT re-exporting. The link returned the same 2 entries
//   and the identical ETag (W/"d4b4b7f9…"). The export link is a SNAPSHOT
//   taken at export time, not a live feed, despite `max-age=0`. A sync fed
//   by it needs a re-export to see new tags, so it is not automatic.

const HC = 'https://api.hardcover.app/v1/graphql';
const libbyUrl = (process.env.LIBBY_WANT_TAG_URL || '').trim();
const token = (process.env.HARDCOVER_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
const MAX_ENTRIES = 100;
const MIN_GAP_MS = Number(process.env.PROBE_GAP_MS ?? 1100);
const STATUS = { 1: 'Want to Read', 2: 'Currently Reading', 3: 'Read', 4: 'Paused', 5: 'Did Not Finish' };

const truncate = (s, n = 120) => {
  const str = typeof s === 'string' ? s : JSON.stringify(s);
  return str && str.length > n ? `${str.slice(0, n)}…` : str;
};

// ---------- Hardcover ----------

let lastStart = 0;
async function gql(query, variables = {}) {
  const wait = lastStart + MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastStart = Date.now();
  try {
    const res = await fetch(HC, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'user-agent': 'personal-site-probe/1.0' },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    try { return { status: res.status, ...JSON.parse(text) }; } catch { return { status: res.status, nonJson: text.slice(0, 300) }; }
  } catch (err) {
    return { transport: err.cause?.message || err.message };
  }
}
const errs = r => {
  if (r.transport) return `transport: ${r.transport}`;
  if (r.nonJson) return `HTTP ${r.status}, not JSON: ${r.nonJson}`;
  if (r.errors) return `HTTP ${r.status}: ${r.errors.map(e => e.message).join(' | ')}`;
  if (!r.data) return `HTTP ${r.status}, no data: ${truncate(r, 300)}`;
  return null;
};

async function typeFields(name) {
  const r = await gql('query($n: String!) { __type(name: $n) { fields { name args { name type { name kind ofType { name kind ofType { name } } } } type { name kind ofType { name } } } inputFields { name type { name kind ofType { name } } } } }', { n: name });
  return errs(r) ? { error: errs(r) } : r.data.__type;
}
const typeName = t => t?.name || t?.ofType?.name || t?.ofType?.ofType?.name || t?.kind;

// ---------- Libby ----------

// The biggest array of objects anywhere in the document is the tag's list,
// whatever its key turns out to be called.
function largestObjectArray(node, path = '$', best = { path: null, arr: [] }) {
  if (Array.isArray(node)) {
    if (node.length > best.arr.length && node.every(x => x && typeof x === 'object' && !Array.isArray(x))) best = { path, arr: node };
    node.forEach((x, i) => { if (i < 3) best = largestObjectArray(x, `${path}[${i}]`, best); });
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) best = largestObjectArray(v, `${path}.${k}`, best);
  }
  return best;
}

// Field guesses, from the Timeline export's shape (title {text}, author,
// isbn). Anything ISBN-shaped anywhere in the entry counts as a fallback.
function isbnOf(e) {
  const direct = [e.isbn, e.ISBN, e.isbn13, e.isbn_13].find(v => typeof v === 'string' || typeof v === 'number');
  if (direct) return String(direct).replace(/[^\dX]/gi, '');
  const m = JSON.stringify(e).match(/\b(97[89]\d{10})\b/);
  return m ? m[1] : '';
}
const titleOf = e => (typeof e.title === 'string' ? e.title : e.title?.text || e.name || e.sortTitle || '').trim();
const authorOf = e => (typeof e.author === 'string' ? e.author : e.author?.name || e.creator || e.firstCreatorName || (Array.isArray(e.authors) ? e.authors.join(', ') : '') || '').trim();
const norm = s => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

async function main() {
  console.log('######## Libby want-to-read tag → Hardcover (read-only) ########');
  if (!libbyUrl) { console.log('LIBBY_WANT_TAG_URL not set; skipped.'); return; }
  let parsed;
  try { parsed = new URL(libbyUrl); } catch { console.log('LIBBY_WANT_TAG_URL is not a URL; skipped.'); return; }
  console.log(`host ${parsed.host}, file ${parsed.pathname.split('/').pop()}`);

  // 1. The Libby tag export.
  console.log('\n=== Libby tag export');
  let res, body;
  try { res = await fetch(libbyUrl, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; personal-site-probe/1.0)' } }); body = await res.text(); } catch (err) { console.log(`fetch failed: ${err.cause?.message || err.message}`); return; }
  console.log(`HTTP ${res.status}, ${body.length} bytes`);
  console.log(['content-type', 'last-modified', 'etag', 'cache-control'].map(k => `${k}: ${res.headers.get(k) ?? '-'}`).join(' | '));
  let data;
  try { data = JSON.parse(body); } catch { console.log(`not JSON. Body starts: ${truncate(body.replace(/\s+/g, ' '), 500)}`); return; }
  console.log(`top-level: ${Array.isArray(data) ? `array of ${data.length}` : `keys ${Object.keys(data).join(', ')}`}`);
  if (!Array.isArray(data)) for (const [k, v] of Object.entries(data)) if (typeof v !== 'object') console.log(`  ${k}: ${truncate(v)}`);
  const { path, arr } = largestObjectArray(data);
  if (!arr.length) { console.log('no array of entries found.'); return; }
  console.log(`entries: ${arr.length} at ${path}`);
  const keys = [...new Set(arr.flatMap(Object.keys))];
  console.log(`entry fields: ${keys.map(k => `${k}(${arr.filter(e => e[k] !== undefined && e[k] !== null && e[k] !== '').length})`).join(', ')}`);
  const withIsbn = arr.filter(e => isbnOf(e)).length;
  console.log(`extracted: isbn ${withIsbn}/${arr.length}, title ${arr.filter(e => titleOf(e)).length}/${arr.length}, author ${arr.filter(e => authorOf(e)).length}/${arr.length}`);
  for (const e of arr.slice(0, 2)) {
    console.log('sample entry:');
    for (const [k, v] of Object.entries(e)) console.log(`  ${k}: ${truncate(v)}`);
  }
  const times = arr.flatMap(e => Object.values(e)).filter(v => typeof v === 'number' && v > 1e12 && v < 4e12).sort();
  if (times.length) console.log(`epoch-ms values span: ${new Date(times[0]).toISOString()} -> ${new Date(times.at(-1)).toISOString()} (newest = latest tagging? compare after adding a book)`);

  if (!token) { console.log('\nHARDCOVER_TOKEN not set; Hardcover half skipped.'); return; }

  // 3 first (cheap): the shapes a sync would need.
  console.log('\n=== Hardcover schema');
  const editions = await typeFields('editions');
  const edFields = new Set((editions?.fields || []).map(f => f.name));
  console.log(editions?.error ? `editions: ${editions.error}` : `editions has: ${['isbn_13', 'isbn_10', 'asin', 'book_id', 'title', 'edition_format', 'reading_format_id'].filter(f => edFields.has(f)).join(', ')}`);
  const books = await typeFields('books');
  const bookFields = new Set((books?.fields || []).map(f => f.name));
  // Sorting by a missing field fails the whole query, so only when confirmed.
  const titleOrder = bookFields.has('users_count') ? ', order_by: {users_count: desc}' : '';
  console.log(`books.users_count: ${bookFields.has('users_count') ? 'present (title lookups sorted by popularity)' : 'absent'}`);
  const queryRoot = await typeFields('query_root');
  const search = queryRoot?.fields?.find(f => f.name === 'search');
  console.log(search ? `query_root.search args: ${search.args.map(a => `${a.name}:${typeName(a.type)}`).join(', ')} → ${typeName(search.type)}` : `query_root.search: ${queryRoot?.error || 'absent'}`);
  const mutationRoot = await typeFields('mutation_root');
  const insert = mutationRoot?.fields?.find(f => f.name === 'insert_user_book');
  if (insert) {
    console.log(`mutation insert_user_book args: ${insert.args.map(a => `${a.name}:${typeName(a.type)}`).join(', ')} → ${typeName(insert.type)}`);
    for (const a of insert.args) {
      const t = await typeFields(typeName(a.type));
      if (t?.inputFields) console.log(`  input ${typeName(a.type)}: ${t.inputFields.map(f => `${f.name}:${typeName(f.type)}`).join(', ')}`);
    }
  } else {
    const similar = (mutationRoot?.fields || []).map(f => f.name).filter(n => /user_book/.test(n));
    console.log(`insert_user_book: ${mutationRoot?.error || 'absent'}; user_book mutations: ${similar.join(', ') || '(none)'}`);
  }

  // The library, to know what's already on a shelf.
  console.log('\n=== Hardcover library');
  const me = await gql('{ me { id } }');
  if (errs(me)) { console.log(errs(me)); return; }
  const uid = (Array.isArray(me.data.me) ? me.data.me[0] : me.data.me)?.id;
  const lib = await gql('query($u: Int!) { user_books(where: {user_id: {_eq: $u}}, limit: 1000) { status_id book { id title } } }', { u: uid });
  if (errs(lib)) { console.log(errs(lib)); return; }
  const shelfByBook = new Map(lib.data.user_books.map(r => [r.book.id, r.status_id]));
  console.log(`${shelfByBook.size} books on shelves`);

  // 2. Match each tagged book.
  console.log(`\n=== matching (first ${Math.min(arr.length, MAX_ENTRIES)} of ${arr.length})`);
  const tally = { isbn: 0, title: 0, search: 0, ambiguous: 0, none: 0, wouldAdd: 0, duplicate: 0, onShelf: {} };
  let searchShapeShown = false;
  const addedThisRun = new Set();
  const canIsbn = edFields.has('isbn_13') || edFields.has('isbn_10');
  for (const e of arr.slice(0, MAX_ENTRIES)) {
    const isbn = isbnOf(e), title = titleOf(e), author = authorOf(e);
    let bookId = null, how = 'none', detail = '';
    if (isbn && canIsbn) {
      const or = [edFields.has('isbn_13') && '{isbn_13: {_eq: $i}}', edFields.has('isbn_10') && '{isbn_10: {_eq: $i}}'].filter(Boolean).join(', ');
      const r = await gql(`query($i: String!) { editions(where: {_or: [${or}]}, limit: 5) { book_id } }`, { i: isbn });
      if (errs(r)) detail = `isbn lookup: ${errs(r)}`;
      else {
        const ids = [...new Set(r.data.editions.map(x => x.book_id))];
        if (ids.length === 1) { bookId = ids[0]; how = 'isbn'; }
        else if (ids.length > 1) { how = 'ambiguous'; detail = `isbn → ${ids.length} books`; }
      }
    }
    const surname = norm(author).split(' ').filter(Boolean).at(-1) || '';
    const note = s => { detail = detail ? `${detail}; ${s}` : s; };
    if (!bookId && how !== 'ambiguous' && title) {
      // Exact title (`_eq`, case-sensitive), then keep only candidates
      // whose contributors include the Libby author's surname. Run 2 found
      // `_ilike` refused: "ilike and related operations are not permitted
      // on this server" (HTTP 403).
      const r = await gql(`query($t: String!) { books(where: {title: {_eq: $t}}, limit: 10${titleOrder}) { id title contributions { author { name } } } }`, { t: title });
      if (errs(r)) note(`title _eq: ${errs(r)}`);
      else {
        const hits = r.data.books.filter(b => !surname || b.contributions.some(c => norm(c.author?.name || '').includes(surname)));
        if (hits.length === 1) { bookId = hits[0].id; how = 'title'; }
        else if (hits.length > 1) { how = 'ambiguous'; note(`${hits.length} exact-title+author candidates (of ${r.data.books.length})`); }
        else note(`${r.data.books.length} exact title, 0 with author "${author}"`);
      }
    }
    if (!bookId && how !== 'ambiguous' && title && search) {
      // Hardcover's own search (Typesense behind query_root.search).
      // `results` is JSON; its shape is printed once so a sync can rely on it.
      const r = await gql('query($q: String!) { search(query: $q, query_type: "Book", per_page: 5, page: 1) { results } }', { q: `${title} ${author}`.trim() });
      if (errs(r)) note(`search: ${errs(r)}`);
      else {
        const res = r.data.search?.results;
        if (!searchShapeShown) { console.log(`  (search results shape: keys ${Object.keys(res || {}).join(', ')}; first hit document keys: ${Object.keys(res?.hits?.[0]?.document || {}).join(', ') || '-'})`); searchShapeShown = true; }
        const docs = (res?.hits || []).map(h => h.document || {});
        const fits = docs.filter(d => norm(String(d.title || '')) === norm(title) && (!surname || norm(JSON.stringify(d.author_names || d.contributions || '')).includes(surname)));
        if (fits.length === 1) { bookId = Number(fits[0].id); how = 'search'; }
        else if (fits.length > 1) { how = 'ambiguous'; note(`search: ${fits.length} same-title+author hits`); }
        else note(`search: ${docs.length} hits, none with this exact title and author (top: ${truncate(docs.slice(0, 3).map(d => `${d.title} / ${d.author_names}`).join(' | '), 160)})`);
      }
    }
    tally[how]++;
    let action = 'skip (no match)';
    if (bookId && addedThisRun.has(bookId)) {
      // RUN 1: the tag held two Libby editions of one book (Sand, ebook
      // with an ISBN and another without). A sync adds a Hardcover book once.
      action = 'skip (another Libby edition of a book already counted)';
      tally.duplicate++;
    } else if (bookId) {
      addedThisRun.add(bookId);
      const shelf = shelfByBook.get(bookId);
      if (shelf) { action = `skip (already ${STATUS[shelf] || shelf})`; tally.onShelf[STATUS[shelf] || shelf] = (tally.onShelf[STATUS[shelf] || shelf] || 0) + 1; }
      else { action = 'WOULD ADD to Want to Read'; tally.wouldAdd++; }
    } else if (how === 'ambiguous') action = 'skip (ambiguous)';
    if (how !== 'isbn') console.log(`- [${how}] "${truncate(title, 70)}" / ${truncate(author, 40)} / isbn ${isbn || '-'} → ${action}${detail ? ` (${detail})` : ''}`);
  }
  console.log(`\nsummary: matched by isbn ${tally.isbn}, by exact title+author ${tally.title}, by search ${tally.search}, ambiguous ${tally.ambiguous}, no match ${tally.none}`);
  console.log(`already on a shelf: ${Object.entries(tally.onShelf).map(([k, v]) => `${k} ${v}`).join(', ') || '0'}; duplicate editions: ${tally.duplicate}; would add: ${tally.wouldAdd}`);
}

await main();
