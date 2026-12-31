// myBooks' Discover card (mybooks.html, api/fam.js `resource=booksdiscover`):
// Hardcover's most wanted unreleased books (Anticipated) and its trending
// chart (Popular), the same two lists as myGames' (gamesdiscover.mjs) and
// myTV's. Measured by scripts/probe-hardcover-discover.mjs (RUN 1 and 2):
//   - Anticipated is a plain `books` query, release_date after today by
//     users_count (how many readers have the book shelved). Hardcover has no
//     such list of its own. Only ANTICIPATED_DAYS ahead: past that are
//     placeholders (Stormlight #10 in 2035, Saga 13 in 2100). A book still
//     called "Untitled…" is dropped.
//   - Popular is `books_trending`, which returns ids only, in order. Its
//     `from`/`to` arguments are IGNORED (7, 30 and 90 days gave the same
//     ids); `duration` is the one that works (week, month, three_month,
//     one_year, all). It counts reading, so old favourites chart high.
//   - `books(where: id in …)` answers in its own order: re-sorted here.
//   - Contributions list illustrators and translators too, sometimes first.
//
// Public, like the lists, so it is cached: one document in Upstash
// (`books:discover:cache`) rebuilt when older than DISCOVER_MAX_AGE_MS. A
// failed rebuild serves the old one; a list Hardcover refused is null with its
// reason and the other still shows. Three requests a rebuild.
//
// The manager's "not interested" (−) is ours, never Hardcover's:
// `books:discover:ignored`, one hash field per book id. The page hides those
// and everything in the library; both lists are sent whole, longer than
// myGames' because a big library hides more of them.

import { hardcoverQuery } from './bookupdate.mjs';

export const BOOKS_DISCOVER_CACHE_KEY = 'books:discover:cache';
export const BOOKS_DISCOVER_IGNORED_KEY = 'books:discover:ignored';
export const BOOKS_DISCOVER_MAX_AGE_MS = 6 * 3600 * 1000;
export const BOOKS_DISCOVER_LIMIT = 100;
export const ANTICIPATED_DAYS = 730;
export const TRENDING_DURATION = 'month';

const FIELDS = 'id title slug release_date release_year compilation image { url } contributions { contribution author { name } }';
export const ANTICIPATED_QUERY = `query($from: date!, $to: date!, $n: Int!) { books(where: {release_date: {_gt: $from, _lte: $to}}, order_by: {users_count: desc}, limit: $n) { ${FIELDS} } }`;
export const TRENDING_QUERY = 'query($d: TrendingDuration, $n: Int) { books_trending(duration: $d, limit: $n, offset: 0) { ids error } }';
export const BOOKS_BY_ID_QUERY = `query($ids: [Int!]) { books(where: {id: {_in: $ids}}) { ${FIELDS} } }`;

// One Hardcover book → a tile, with the field names a search hit has
// (bookupdate.mjs searchHit) plus `released`. null when it isn't one to show.
export function discoverBook(b) {
  if (!Number.isSafeInteger(b?.id) || b.id <= 0 || typeof b.title !== 'string' || !b.title.trim()) return null;
  if (b.compilation || /^untitled\b/i.test(b.title.trim())) return null;
  const people = (b.contributions || []).filter((c) => c?.author?.name);
  const writers = people.filter((c) => !c.contribution || c.contribution === 'Author');
  const authors = [...new Set((writers.length ? writers : people).map((c) => c.author.name.replace(/\s+/g, ' ').trim()))];
  const out = { bookId: b.id, title: b.title.trim() };
  if (authors.length) out.authors = authors;
  if (b.slug) out.slug = b.slug;
  if (b.image?.url) out.cover = b.image.url;
  if (b.release_date) out.released = b.release_date;
  if (Number.isInteger(b.release_year)) out.year = b.release_year;
  return out;
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

export async function anticipatedBooks(token, fetchImpl = fetch, now = Date.now(), opts = {}) {
  const data = await hardcoverQuery(token, ANTICIPATED_QUERY, { from: day(now), to: day(now + ANTICIPATED_DAYS * 86400000), n: BOOKS_DISCOVER_LIMIT }, fetchImpl, opts);
  return (data.books || []).map(discoverBook).filter(Boolean);
}

export async function popularBooks(token, fetchImpl = fetch, opts = {}) {
  const { books_trending: chart } = await hardcoverQuery(token, TRENDING_QUERY, { d: TRENDING_DURATION, n: BOOKS_DISCOVER_LIMIT }, fetchImpl, opts);
  if (chart?.error) throw new Error(`Hardcover's trending list failed: ${chart.error}`);
  const ids = [...new Set((chart?.ids || []).filter(Number.isSafeInteger))];
  // Trending is never truly empty, so nothing back is a fault, not a list.
  if (!ids.length) throw new Error("Hardcover's trending list came back empty.");
  const data = await hardcoverQuery(token, BOOKS_BY_ID_QUERY, { ids }, fetchImpl, opts);
  const byId = new Map((data.books || []).map((b) => [b.id, b]));
  return ids.map((id) => discoverBook(byId.get(id))).filter(Boolean);
}

export function booksDiscoverFresh(doc, now = Date.now()) {
  return !!(doc && Date.parse(doc.at) > now - BOOKS_DISCOVER_MAX_AGE_MS && (Array.isArray(doc.anticipated) || Array.isArray(doc.popular)));
}

// Both lists, each on its own: one failing leaves the other. Throws only when
// both fail, so the caller can fall back to the old document.
export async function buildBooksDiscover(token, fetchImpl = fetch, now = Date.now(), opts = {}) {
  const [a, p] = await Promise.allSettled([anticipatedBooks(token, fetchImpl, now, opts), popularBooks(token, fetchImpl, opts)]);
  if (a.status === 'rejected' && p.status === 'rejected') throw a.reason;
  const doc = { at: new Date(now).toISOString(), anticipated: a.value ?? null, popular: p.value ?? null, errors: {} };
  if (a.status === 'rejected') doc.errors.anticipated = a.reason.message;
  if (p.status === 'rejected') doc.errors.popular = p.reason.message;
  return doc;
}

export function validateBooksDiscoverWrite(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (b.action !== 'ignore' && b.action !== 'unignore') return { error: 'action must be "ignore" or "unignore".' };
  if (!Number.isSafeInteger(b.bookId) || b.bookId <= 0) return { error: 'bookId must be a positive whole number.' };
  return { value: { action: b.action, bookId: b.bookId } };
}
