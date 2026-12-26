// Hardcover (hardcover.app) → data/books.json, the snapshot myBooks reads.
//
// Hardcover is the ONLY source for myBooks, by the manager's choice
// (2026-12): Goodreads retired its feeds (probe-books.mjs), and Libby's
// export links are snapshots that never update (probe-libby-want-sync.mjs
// RUN 4), so want-to-read lives in Hardcover and nothing syncs from Libby.
//
// Everything below about the API was observed by scripts/probe-hardcover.mjs
// (RUN 1 and 2); read its header before changing a query. In short:
//   - POST https://api.hardcover.app/v1/graphql, `Authorization: Bearer`.
//     The secret may be stored with or without the "Bearer " prefix.
//   - Limits: burst 10, 60/min, 5000/day. This file makes two requests.
//   - `me` returns an ARRAY.
//   - One user_books query with limit 1000 returns the whole library
//     (164 rows at RUN 2), nested to book → contributions → author.
//   - created_at is the IMPORT day for Goodreads imports; date_added keeps
//     the real date. Never use created_at as "added".
//   - About half the Read shelf has no finish date (Goodreads history), so
//     the page sorts by finished, then dateAdded.
//   - 6 of 164 books have no cover (image null, cached_image {}).
//   - privacy_setting_id was 1 on every row; anything else is left out,
//     because data/books.json is published on melbostads.com.
//
// Pinned by scripts/test-hardcover-books.mjs.

export const HARDCOVER_ENDPOINT = 'https://api.hardcover.app/v1/graphql';

// Hardcover's status ids (probe-hardcover.mjs RUN 1: the five counts sum
// to the library total, so the labels are right).
export const STATUS_KEYS = { 1: 'want', 2: 'reading', 3: 'read', 4: 'paused', 5: 'dnf' };

// 1 is public. The others (followers-only, private) never leave Hardcover.
export const PUBLIC_PRIVACY_ID = 1;

export const LIBRARY_QUERY = `query($u: Int!) {
  user_books(where: {user_id: {_eq: $u}}, limit: 1000, order_by: {id: asc}) {
    id status_id rating review review_raw has_review reviewed_at
    date_added last_read_date privacy_setting_id
    user_book_reads { started_at finished_at finished_at_precision paused_at progress progress_pages edition_id }
    book { id title subtitle slug pages release_year ratings_count image { url } cached_image contributions { author { name } } }
  }
}`;

export function bareToken(raw) {
  return String(raw || '').trim().replace(/^Bearer\s+/i, '');
}

// One GraphQL call. Throws with the server's words on anything that isn't
// a clean `data` answer (probe RUN 1 met a reply with neither `data` nor
// `errors`).
export async function hardcoverQuery(token, query, variables = {}, fetchImpl = fetch) {
  const res = await fetchImpl(HARDCOVER_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${bareToken(token)}`, 'user-agent': 'melbostads-mybooks-sync/1.0' },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`Hardcover HTTP ${res.status}, not JSON: ${text.slice(0, 200)}`); }
  if (body.errors?.length) throw new Error(`Hardcover HTTP ${res.status}: ${body.errors.map(e => e.message).join(' | ')}`);
  if (!res.ok || !body.data) throw new Error(`Hardcover HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return body.data;
}

export async function fetchHardcoverLibrary(token, fetchImpl = fetch) {
  const me = await hardcoverQuery(token, '{ me { id username } }', {}, fetchImpl);
  const user = Array.isArray(me.me) ? me.me[0] : me.me;
  if (!user?.id) throw new Error('Hardcover returned no user for this token');
  const lib = await hardcoverQuery(token, LIBRARY_QUERY, { u: user.id }, fetchImpl);
  const rows = lib.user_books || [];
  const { editionPages, editionError } = await fetchEditionPages(token, rows, fetchImpl);
  return { username: user.username, rows, editionPages, editionError };
}

// The page count of the EDITION being read, for Now reading and Paused.
// It can differ from the book's (Piranesi: 245 for the book, about 271 for
// the edition read), and it is what Hardcover's progress % is computed
// from (probe-hardcover-writes.mjs RUN 5: editions(id) { pages }). One extra
// request per sync. It degrades: a failed lookup leaves editionPages off
// the records (and is logged), never failing the sync.
export const EDITION_PAGE_STATUSES = [2, 4];
export async function fetchEditionPages(token, rows, fetchImpl = fetch) {
  const ids = [...new Set(rows.filter(r => EDITION_PAGE_STATUSES.includes(r.status_id))
    .map(r => openReadOf(r)?.edition_id).filter(id => Number.isInteger(id)))];
  if (!ids.length) return { editionPages: {}, editionError: null };
  try {
    const data = await hardcoverQuery(token, 'query($ids: [Int!]) { editions(where: {id: {_in: $ids}}) { id pages } }', { ids }, fetchImpl);
    const editionPages = {};
    for (const e of Array.isArray(data.editions) ? data.editions : []) if (Number.isInteger(e?.pages) && e.pages > 0) editionPages[e.id] = e.pages;
    return { editionPages, editionError: null };
  } catch (err) {
    return { editionPages: {}, editionError: err.message };
  }
}

const present = v => v !== null && v !== undefined && v !== '';
const latest = (xs, key) => xs.filter(x => present(x[key])).sort((a, b) => String(b[key]).localeCompare(String(a[key])))[0];

function coverUrl(book) {
  return book?.image?.url || book?.cached_image?.url || null;
}

function authorNames(book) {
  const names = (book?.contributions || []).map(c => c?.author?.name).filter(Boolean);
  return [...new Set(names)];
}

// Review text. `review_raw` is the plain text; `review` is used only when
// raw is empty. Probe RUN 2 saw one review in the library, so the exact
// field holding text is checked on both. Only kept when has_review.
function reviewOf(row) {
  if (!row.has_review) return null;
  const text = [row.review_raw, row.review].find(v => typeof v === 'string' && v.trim());
  if (!text) return null;
  return { text: text.trim(), date: row.reviewed_at || null };
}

// How many Hardcover readers rated the book, kept only on POPULARITY_SHELVES
// (the page sorted by it until it went to latest activity; everything but
// Read, whose 146 books would churn the most and which nothing sorts by
// popularity), and rounded to two significant figures. The raw count ticks
// up daily on every book, which would rewrite the file and move updatedAt
// on almost every sync; rounded, it changes only when a book's popularity
// really moves.
// `ratings_count` is a confirmed field (probe-hardcover.mjs RUN 1).
export function roundedPopularity(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return null;
  if (v < 100) return Math.round(v);
  const scale = 10 ** (Math.floor(Math.log10(v)) - 1);
  return Math.round(v / scale) * scale;
}

export const POPULARITY_SHELVES = ['want', 'reading', 'paused', 'dnf'];

// One row → one book record. Fields that are empty are left out, so the
// file stays small and the page treats "missing" as one case.
// The read still open: no finish date, the most progress.
function openReadOf(row) {
  return (row.user_book_reads || []).filter(r => !present(r.finished_at)).sort((a, b) => (b.progress ?? -1) - (a.progress ?? -1))[0];
}

export function toBookRecord(row, editionPages = {}) {
  const book = row.book || {};
  const reads = row.user_book_reads || [];
  const lastFinished = latest(reads, 'finished_at');
  const lastStarted = latest(reads, 'started_at');
  // Progress belongs to the read still open: no finish date, most progress.
  const open = openReadOf(row);
  const status = STATUS_KEYS[row.status_id] || `status-${row.status_id}`;
  const record = {
    id: row.id,
    bookId: book.id,
    slug: book.slug || null,
    title: book.title || '(untitled)',
    subtitle: book.subtitle && book.subtitle !== book.title ? book.subtitle : null,
    authors: authorNames(book),
    cover: coverUrl(book),
    pages: book.pages || null,
    year: book.release_year || null,
    status,
    rating: present(row.rating) ? Number(row.rating) : null,
    dateAdded: row.date_added || null,
    started: lastStarted?.started_at || null,
    finished: lastFinished?.finished_at || row.last_read_date || null,
    progressPct: (status === 'reading' || status === 'paused' || status === 'dnf') && present(open?.progress) ? Math.round(Number(open.progress)) : null,
    progressPages: (status === 'reading' || status === 'paused') && present(open?.progress_pages) ? open.progress_pages : null,
    editionPages: (status === 'reading' || status === 'paused') ? editionPages[open?.edition_id] ?? null : null,
    review: reviewOf(row),
    popularity: POPULARITY_SHELVES.includes(status) ? roundedPopularity(book.ratings_count) : null,
  };
  for (const k of Object.keys(record)) if (record[k] === null || (Array.isArray(record[k]) && !record[k].length)) delete record[k];
  return record;
}

// The whole snapshot body (without updatedAt): public rows only, in a
// stable order so an unchanged library writes an identical file.
export function buildBooks(rows, editionPages = {}) {
  const publicRows = rows.filter(r => r.privacy_setting_id === PUBLIC_PRIVACY_ID);
  const books = publicRows.map(r => toBookRecord(r, editionPages)).sort((a, b) => a.id - b.id);
  const counts = {};
  for (const b of books) counts[b.status] = (counts[b.status] || 0) + 1;
  return { counts, hidden: rows.length - publicRows.length, books };
}

// One book per line, like serializeSnapshot, so a sync's commit is a
// readable diff (a rating change is a one-line change).
export function serializeBooks(snapshot) {
  const { books, ...head } = snapshot;
  const headJson = JSON.stringify(head);
  const lines = books.map(b => `  ${JSON.stringify(b)}`).join(',\n');
  return `${headJson.slice(0, -1)},"books":[\n${lines}\n]}\n`;
}

// Whether a fresh read is safe to write over the previous file. A token
// that silently sees an empty or truncated library must not wipe the page.
export function looksTruncated(previousCount, nextCount) {
  return previousCount >= 10 && nextCount < previousCount * 0.5;
}
