// Asks Hardcover's GraphQL API what a future myBooks page could read about
// the manager's own library. Hardcover replaced Goodreads as the source:
// Goodreads stopped issuing API keys in 2020 and retired its shelf RSS
// feeds in October 2026 (see the probe-books.mjs header).
//
// api.hardcover.app and docs.hardcover.app are unreachable from the sandbox
// this repo is edited from, so this runs on Actions. Read-only: queries
// only, never a mutation. Endpoint, statuses and limits below came from
// community write-ups, not the official docs, which is why the probe
// introspects the schema instead of trusting field names.
//
// Input (env): HARDCOVER_TOKEN, the personal token from
// hardcover.app/account/api. Accepted with or without a leading "Bearer ".
// The workflow passes it as a secret; it is never printed.
//
// The questions it answers:
//   1. Does the token work, and when does it expire? The token is a JWT, so
//      its `exp` claim is read locally (no request) and only the date is
//      printed. An expiry decides whether the sync needs a yearly renewal.
//   2. Which fields exist on user_books, user_book_reads and books? Wanted:
//      status, rating, review, date added, started/finished dates, title,
//      authors, cover, pages, release year. Missing ones are listed.
//   3. Does a library query nested to book → authors run, or does the
//      reported depth limit (3) reject it? If it's rejected, the probe tries
//      the flat cached_* JSON columns instead.
//   4. How big is the library per status, and does `limit`/`offset` paging
//      work? This decides how the sync walks it.
//   5. Do the rate-limit headers say anything?
//
// Output goes to the Actions log. If the repository is public, so is the
// log: it prints the username, counts per status, field names and three
// sample books with their status, rating and dates.
//
// RUN 1 (2026-12-05): partial; crashed at the library query.
//   - Token works (stored bare). It is NOT a JWT, so no expiry is readable
//     from it; whether it expires is still unknown.
//   - `me` returns an ARRAY: [{ id: 214771, username: "shamrock84" }].
//   - Rate limits, from headers: `ratelimit-policy: "Free";q=60;w=60;
//     burst=10, "daily";q=5000;w=86400` (x-ratelimit-limit=10). The
//     library query was request 11 and came back with neither `data` nor
//     `errors`, which crashed the probe. Requests are now paced 1.1s apart.
//   - Every wanted field exists. user_books: status_id Int, rating numeric,
//     review/review_raw, has_review, date_added date,
//     first_started_reading_date, last_read_date, read_count, owned,
//     privacy_setting_id (so private books can be filtered out), plus
//     first_read_date, reviewed_at. user_book_reads: started_at/finished_at
//     date, finished_at_precision, paused_at, progress, progress_pages,
//     progress_seconds, edition_id. books: title, subtitle, slug, pages,
//     release_year/date, cached_contributors json, cached_image jsonb,
//     image (object), contributions, rating, ratings_count, cached_tags.
//   - Library: 164 user_books: 17 Want to Read, 3 Currently Reading,
//     132 Read, 4 Paused, 8 Did Not Finish (sums to 164, so the status
//     labels are right).
//
// RUN 2 (2026-12-05, paced, plus the coverage summary): complete.
//   - The NESTED query works: user_books → user_book_reads, book →
//     image { url }, contributions { author { name } }. The reported
//     depth limit of 3 didn't bite at this depth.
//   - limit 500 returns all 164 rows in ONE request; offset paging also
//     works (no overlap). One query per sync is enough for this library.
//   - The Goodreads import keeps date_added (back to 2023) but stamps
//     created_at with the import day; never use created_at as "added".
//   - Coverage, Read (132): rating 116, review 1, cover 129, author 132,
//     pages 130, finished_at 74 (2021-02-20 → 2026-12-04; precision 0 or
//     1), started_at 0. last_read_date matches finished_at (74). So about
//     half the Read shelf has no finish date: sort by finished_at, then
//     date_added.
//   - Currently Reading (3) and Paused (4): progress lives on
//     user_book_reads (progress %, progress_pages); started_at mostly null.
//   - Want to Read 17, DNF 8: cover/author/pages nearly complete, no dates.
//   - Covers: missing on 6 of 164 (image null, cached_image {}); the page
//     needs a placeholder. book.image.url and cached_image.url agree.
//   - privacy_setting_id is 1 on every row: nothing is marked private
//     today, but a sync should still keep only 1 (public).

const ENDPOINT = 'https://api.hardcover.app/v1/graphql';
const raw = (process.env.HARDCOVER_TOKEN || '').trim();
const token = raw.replace(/^Bearer\s+/i, '');

// Status ids as reported by community docs. The probe prints the ids it
// actually sees, so a wrong label shows up as an unexpected id.
const STATUS = { 1: 'Want to Read', 2: 'Currently Reading', 3: 'Read', 4: 'Paused', 5: 'Did Not Finish' };

const WANT = {
  user_books: ['id', 'status_id', 'rating', 'review', 'review_raw', 'has_review', 'date_added', 'first_started_reading_date', 'first_read_date', 'last_read_date', 'read_count', 'created_at', 'updated_at', 'owned', 'privacy_setting_id'],
  user_book_reads: ['started_at', 'finished_at', 'finished_at_precision', 'paused_at', 'progress', 'progress_pages', 'progress_seconds', 'edition_id'],
  books: ['id', 'title', 'subtitle', 'slug', 'pages', 'release_year', 'release_date', 'cached_contributors', 'cached_image', 'image', 'contributions', 'rating', 'ratings_count', 'cached_tags'],
};

let lastHeaders = null;
// RUN 1's headers: `ratelimit-policy: "Free";q=60;w=60;burst=10, "daily";
// q=5000;w=86400`. The 11th back-to-back request came back with neither
// `data` nor `errors`, so requests start at least 1.1s apart (under 60/min,
// never a burst). The sync will need the same pacing.
const MIN_GAP_MS = 1100;
let lastStart = 0;
async function gql(query, variables = {}) {
  const wait = lastStart + MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastStart = Date.now();
  let res;
  try {
    res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'user-agent': 'personal-site-probe/1.0',
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch (err) {
    return { transport: err.cause?.message || err.message };
  }
  lastHeaders = res.headers;
  const text = await res.text();
  try {
    return { status: res.status, ...JSON.parse(text) };
  } catch {
    return { status: res.status, nonJson: text.slice(0, 400) };
  }
}

const truncate = (s, n = 120) => {
  const str = typeof s === 'string' ? s : JSON.stringify(s);
  return str && str.length > n ? `${str.slice(0, n)}…` : str;
};
// Anything without `data` is an error, whatever its shape: RUN 1 crashed
// on a response that had neither `data` nor `errors`.
const errs = r => {
  if (r.transport) return `transport: ${r.transport}`;
  if (r.nonJson) return `HTTP ${r.status}, not JSON: ${r.nonJson}`;
  if (r.errors) return `HTTP ${r.status}: ${r.errors.map(e => e.message).join(' | ')}`;
  if (!r.data) return `HTTP ${r.status}, no data: ${truncate(r, 300)}`;
  return null;
};

// 1. Token expiry, read locally from the JWT payload.
function tokenExpiry() {
  const parts = token.split('.');
  if (parts.length !== 3) return 'not a JWT (can’t read an expiry)';
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const fmt = s => (typeof s === 'number' ? new Date(s * 1000).toISOString() : '-');
    return `issued ${fmt(payload.iat)}, expires ${fmt(payload.exp)}${payload.exp ? ` (${Math.round((payload.exp * 1000 - Date.now()) / 86400000)} days from now)` : ' (no exp claim)'}`;
  } catch {
    return 'JWT payload unreadable';
  }
}

async function main() {
  console.log('######## Hardcover API ########');
  if (!token) {
    console.log('HARDCOVER_TOKEN not set; skipped.');
    return;
  }
  console.log(`token: ${raw.startsWith('Bearer') ? 'stored with "Bearer " prefix' : 'stored bare'}; ${tokenExpiry()}`);

  // 1. Who am I?
  console.log('\n=== me');
  const me = await gql('{ me { id username } }');
  if (errs(me)) { console.log(errs(me)); return; }
  const user = Array.isArray(me.data?.me) ? me.data.me[0] : me.data?.me;
  console.log(`HTTP ${me.status}; me: ${truncate(me.data?.me)} (${Array.isArray(me.data?.me) ? 'array' : 'object'})`);
  const rateHeaders = [...(lastHeaders?.entries() || [])].filter(([k]) => /rate|limit|retry/i.test(k));
  console.log(`rate-limit headers: ${rateHeaders.map(([k, v]) => `${k}=${v}`).join(', ') || '(none)'}`);
  if (!user?.id) { console.log('no user id; stopping.'); return; }

  // 2. Which wanted fields exist?
  console.log('\n=== schema');
  const present = {};
  for (const [type, wanted] of Object.entries(WANT)) {
    const r = await gql('query($n: String!) { __type(name: $n) { fields { name type { name kind ofType { name kind } } } } }', { n: type });
    if (errs(r) || !r.data?.__type) {
      console.log(`${type}: introspection unavailable (${errs(r) || 'no such type'}); assuming the wanted fields`);
      present[type] = new Set(wanted);
      continue;
    }
    const fields = new Map(r.data.__type.fields.map(f => [f.name, f.type.name || f.type.ofType?.name || f.type.kind]));
    present[type] = new Set(wanted.filter(f => fields.has(f)));
    console.log(`${type}: ${fields.size} fields. Wanted present: ${[...present[type]].map(f => `${f}:${fields.get(f)}`).join(', ')}`);
    const missing = wanted.filter(f => !fields.has(f));
    console.log(`  wanted missing: ${missing.join(', ') || '(none)'}`);
    const dateLike = [...fields.keys()].filter(f => /date|_at$|started|finished/.test(f) && !wanted.includes(f));
    if (dateLike.length) console.log(`  other date-like fields: ${dateLike.join(', ')}`);
  }

  // 4a. Counts per status.
  console.log('\n=== library size');
  const agg = await gql(`query($u: Int!) { user_books_aggregate(where: {user_id: {_eq: $u}}) { aggregate { count } } }`, { u: user.id });
  console.log(errs(agg) ? `aggregate: ${errs(agg)}` : `total user_books: ${agg.data.user_books_aggregate.aggregate.count}`);
  for (const id of Object.keys(STATUS)) {
    const r = await gql(`query($u: Int!, $s: Int!) { user_books_aggregate(where: {user_id: {_eq: $u}, status_id: {_eq: $s}}) { aggregate { count } } }`, { u: user.id, s: Number(id) });
    console.log(`  status ${id} (${STATUS[id]}): ${errs(r) || r.data.user_books_aggregate.aggregate.count}`);
  }

  // 3. The library query: nested authors first, then the flat cached_* fallback.
  const ub = [...present.user_books];
  const reads = [...present.user_book_reads];
  // Sorting by a field that doesn't exist fails the whole query, so only
  // sort reads when started_at is confirmed.
  const readsOrder = present.user_book_reads.has('started_at') ? '(order_by: {started_at: desc_nulls_last})' : '';
  const flatBook = [...present.books].filter(f => !['image', 'contributions'].includes(f));
  const nestedBook = [...flatBook, ...(present.books.has('image') ? ['image { url }'] : []), ...(present.books.has('contributions') ? ['contributions { author { name } }'] : [])];
  const buildQuery = bookFields => `query($u: Int!, $lim: Int!, $off: Int!) {
    user_books(where: {user_id: {_eq: $u}}, order_by: {updated_at: desc}, limit: $lim, offset: $off) {
      ${ub.join(' ')}
      ${reads.length ? `user_book_reads${readsOrder} { ${reads.join(' ')} }` : ''}
      book { ${bookFields.join(' ')} }
    }
  }`;

  console.log('\n=== library query');
  let shape = 'nested';
  let page1 = await gql(buildQuery(nestedBook), { u: user.id, lim: 25, off: 0 });
  if (errs(page1)) {
    console.log(`nested (book → image/contributions → author): ${errs(page1)}`);
    shape = 'flat';
    page1 = await gql(buildQuery(flatBook), { u: user.id, lim: 25, off: 0 });
  }
  if (errs(page1)) { console.log(`flat: ${errs(page1)}`); return; }
  const rows = page1.data.user_books;
  console.log(`${shape} query OK: ${rows.length} rows on page 1 (limit 25)`);
  const nullEverywhere = ub.filter(f => rows.every(r => r[f] === null || r[f] === undefined));
  console.log(`user_books fields null on every row: ${nullEverywhere.join(', ') || '(none)'}`);
  const statusIds = [...new Set(rows.map(r => r.status_id))];
  console.log(`status ids seen: ${statusIds.map(s => `${s}=${STATUS[s] || 'UNKNOWN'}`).join(', ')}`);
  const withReads = rows.filter(r => r.user_book_reads?.length);
  console.log(`rows with user_book_reads: ${withReads.length}/${rows.length}`);

  for (const r of rows.slice(0, 3)) {
    console.log('sample row:');
    for (const [k, v] of Object.entries(r)) {
      if (k === 'book') for (const [bk, bv] of Object.entries(v || {})) console.log(`  book.${bk}: ${truncate(bv)}`);
      else console.log(`  ${k}: ${truncate(v)}`);
    }
  }

  // 4b. Paging: does offset return different rows?
  console.log('\n=== paging');
  const p2 = await gql(buildQuery(shape === 'nested' ? nestedBook : flatBook), { u: user.id, lim: 25, off: 25 });
  if (errs(p2)) { console.log(`offset 25: ${errs(p2)}`); return; }
  const ids1 = new Set(rows.map(r => r.id));
  const overlap = p2.data.user_books.filter(r => ids1.has(r.id)).length;
  console.log(`offset 25: ${p2.data.user_books.length} rows, ${overlap} also on page 1`);
  const big = await gql(buildQuery(shape === 'nested' ? nestedBook : flatBook), { u: user.id, lim: 500, off: 0 });
  console.log(`limit 500: ${errs(big) || `${big.data.user_books.length} rows`}`);
  if (errs(big)) return;

  // 6. Coverage per status over the whole library: how much of what a book
  // card would show is actually filled in. Counts only, no titles.
  console.log('\n=== coverage per status (whole library)');
  const all = big.data.user_books;
  const has = v => v !== null && v !== undefined && v !== '' && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
  const checks = {
    rating: r => has(r.rating),
    review: r => has(r.review_raw) || has(r.review),
    cover: r => has(r.book?.image?.url) || has(r.book?.cached_image?.url),
    author: r => (r.book?.contributions?.length || 0) > 0 || (r.book?.cached_contributors?.length || 0) > 0,
    pages: r => has(r.book?.pages),
    'a read with started_at': r => (r.user_book_reads || []).some(x => has(x.started_at)),
    'a read with finished_at': r => (r.user_book_reads || []).some(x => has(x.finished_at)),
    last_read_date: r => has(r.last_read_date),
    date_added: r => has(r.date_added),
    'private (privacy_setting_id != 1)': r => r.privacy_setting_id !== 1,
  };
  for (const id of Object.keys(STATUS)) {
    const group = all.filter(r => String(r.status_id) === id);
    if (!group.length) continue;
    const parts = Object.entries(checks).map(([label, fn]) => `${label} ${group.filter(fn).length}`);
    console.log(`status ${id} (${STATUS[id]}), ${group.length} books: ${parts.join(', ')}`);
  }
  const privacy = [...new Set(all.map(r => r.privacy_setting_id))];
  console.log(`privacy_setting_id values seen: ${privacy.join(', ')}`);
  const finished = all.flatMap(r => (r.user_book_reads || []).map(x => x.finished_at)).filter(has).sort();
  if (finished.length) console.log(`finished_at span: ${finished[0]} -> ${finished.at(-1)} (${finished.length} reads)`);
  const precisions = [...new Set(all.flatMap(r => (r.user_book_reads || []).map(x => x.finished_at_precision)).filter(has))];
  if (precisions.length) console.log(`finished_at_precision values: ${precisions.join(', ')}`);
}

await main();
