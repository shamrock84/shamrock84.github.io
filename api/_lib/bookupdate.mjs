// myBooks' one write path to Hardcover: reading progress (pages) and a
// review, for a book on the Currently Reading shelf. Called by api/fam.js
// `POST resource=bookupdate`, which checks the login first.
//
// What is safe to send was measured, not assumed (scripts/probe-hardcover-
// writes.mjs, RUN 2 and 3, against the real API):
//   - update_user_book_read with ONLY progress_pages keeps the read's other
//     fields (started_at, edition_id); Hardcover recomputes `progress` (%).
//   - update_user_book with ONLY review_markdown stores the review (plain
//     text in, review_raw back) and leaves the status and the read alone.
//   - A RATING on a Currently Reading book moves it to Read and finishes the
//     read at 100%. That is why there is no rating here, and why anything
//     but pages, percent and review is refused rather than passed through.
//   - `progress` (percent) sent alone is accepted and IGNORED (RUN 4):
//     Hardcover derives it from progress_pages. So a percentage is turned
//     into pages here, against the open read's EDITION page count (RUN 5:
//     155 of 309 → 50.16%), as Hardcover's own Percent mode must do.
//   - The LAST page (progress_pages = the edition's pages) marks the book
//     Read and finishes the read (RUN 5); last-1 does not. So pages are
//     refused at or past the edition's count, and a percentage is capped
//     below it: finishing a book stays a deliberate act in Hardcover.
// Untested, so not offered: clearing a review (empty text), and a book with
// no open read (the update is refused with a message; Hardcover's own app
// handles that case).
//
// Only Currently Reading (status 2) is accepted, checked on Hardcover's
// copy of the row, not the page's: data/books.json can be hours old.
// The row must belong to the token's own user.
//
// The token is Vercel's HARDCOVER_TOKEN (the same personal token as the
// GitHub secret the sync uses; the two are set separately).

// One GraphQL call: a deliberate copy of scripts/lib/hardcover.mjs's
// hardcoverQuery, so api/ imports nothing outside api/. Importing it would
// mean adding the file to vercel.json's ignoreCommand, which would then be
// 258 characters, past Vercel's 256-character limit (test-vercel-ignore-
// command.mjs). test-books-write.mjs pins the endpoint to the sync's.
export const HARDCOVER_ENDPOINT = 'https://api.hardcover.app/v1/graphql';
export async function hardcoverQuery(token, query, variables = {}, fetchImpl = fetch) {
  const res = await fetchImpl(HARDCOVER_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${String(token || '').trim().replace(/^Bearer\s+/i, '')}`, 'user-agent': 'melbostads-mybooks/1.0' },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { throw new Error(`Hardcover HTTP ${res.status}, not JSON: ${text.slice(0, 200)}`); }
  if (body.errors?.length) throw new Error(`Hardcover HTTP ${res.status}: ${body.errors.map((e) => e.message).join(' | ')}`);
  if (!res.ok || !body.data) throw new Error(`Hardcover HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
  return body.data;
}

export const READING_STATUS_ID = 2;
export const MAX_PAGES = 100000;
export const MAX_REVIEW_CHARS = 20000;

// { userBookId, pages?, review? } → { value } or { error }. At least one of
// pages/review; nothing else is accepted.
export function validateBookUpdate(body) {
  const b = body && typeof body === 'object' ? body : {};
  const extra = Object.keys(b).filter((k) => !['resource', 'userBookId', 'pages', 'percent', 'review'].includes(k));
  if (extra.length) return { error: `Unexpected field(s): ${extra.join(', ')}. Only pages, percent and review can be changed here.` };
  if (b.pages !== undefined && b.percent !== undefined) return { error: 'Send pages or percent, not both.' };
  if (!Number.isInteger(b.userBookId) || b.userBookId <= 0) return { error: 'userBookId must be a positive whole number.' };
  const value = { userBookId: b.userBookId };
  if (b.pages !== undefined) {
    if (!Number.isInteger(b.pages) || b.pages < 0 || b.pages > MAX_PAGES) return { error: `pages must be a whole number from 0 to ${MAX_PAGES}.` };
    value.pages = b.pages;
  }
  if (b.percent !== undefined) {
    if (typeof b.percent !== 'number' || !Number.isFinite(b.percent) || b.percent < 0 || b.percent >= 100) return { error: 'percent must be a number from 0 to under 100 (100% would mark the book Read; finish it in Hardcover).' };
    value.percent = b.percent;
  }
  if (b.review !== undefined) {
    if (typeof b.review !== 'string' || !b.review.trim()) return { error: 'review must be non-empty text (clearing a review is done in Hardcover).' };
    if (b.review.length > MAX_REVIEW_CHARS) return { error: `review is longer than ${MAX_REVIEW_CHARS} characters.` };
    value.review = b.review.trim();
  }
  if (value.pages === undefined && value.percent === undefined && value.review === undefined) return { error: 'Nothing to change: send pages or percent, a review, or both.' };
  return { value };
}

const ROW_QUERY = `query($id: Int!, $u: Int!) {
  user_books(where: {id: {_eq: $id}, user_id: {_eq: $u}}) {
    id status_id review_raw has_review reviewed_at
    user_book_reads { id finished_at progress progress_pages edition_id }
  }
}`;

// The read still open: no finish date; the newest if there are several.
export function openRead(row) {
  return (row?.user_book_reads || []).filter((r) => r.finished_at == null).sort((a, b) => b.id - a.id)[0] || null;
}

// What the page merges into its copy of the book (the same field names as
// data/books.json's records).
export function pageFields(row) {
  const read = openRead(row);
  const statusKey = { 1: 'want', 2: 'reading', 3: 'read', 4: 'paused', 5: 'dnf' }[row.status_id] || `status-${row.status_id}`;
  const text = typeof row.review_raw === 'string' ? row.review_raw.trim() : '';
  return {
    status: statusKey,
    progressPct: read && read.progress != null ? Math.round(Number(read.progress)) : null,
    progressPages: read && read.progress_pages != null ? read.progress_pages : null,
    review: row.has_review && text ? { text, date: row.reviewed_at || null } : null,
  };
}

// The page to send for { pages } or { percent }, given the edition's page
// count (null when Hardcover has none): { pages } or { error }. Never the
// last page, which finishes the book (RUN 5).
export function progressPages(value, editionPages) {
  const total = Number.isInteger(editionPages) && editionPages > 0 ? editionPages : null;
  if (value.percent !== undefined) {
    if (!total) return { error: "This edition has no page count in Hardcover, so a percentage can't be converted. Use pages instead." };
    return { pages: Math.min(total - 1, Math.max(0, Math.round((value.percent / 100) * total))) };
  }
  if (total && value.pages >= total) return { error: `Page ${value.pages} is the end of this edition (${total} pages): Hardcover would mark the book Read. Finish it in Hardcover instead.` };
  return { pages: value.pages };
}

// An answer Hardcover gives as `{ error: "…" }` inside `data` instead of
// failing the request (the *IdType returns).
function checkIdResult(out, what) {
  if (!out) throw new Error(`Hardcover returned nothing for ${what}.`);
  if (out.error) throw new Error(`Hardcover refused ${what}: ${out.error}`);
}

// Throws an Error with `.status` (HTTP code for the page) on refusal.
export async function updateReadingBook(token, value, fetchImpl = fetch) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const q = (query, variables) => hardcoverQuery(token, query, variables, fetchImpl);

  const me = await q('{ me { id } }');
  const uid = (Array.isArray(me.me) ? me.me[0] : me.me)?.id;
  if (!uid) throw fail(502, 'Hardcover returned no user for this token.');

  const found = await q(ROW_QUERY, { id: value.userBookId, u: uid });
  const row = found.user_books?.[0];
  if (!row) throw fail(404, 'That book is not in your Hardcover library (it may have been removed). Sync and try again.');
  if (row.status_id !== READING_STATUS_ID) throw fail(409, 'That book is no longer Currently Reading in Hardcover. Sync to see where it is now.');

  let editionPages = null;
  if (value.pages !== undefined || value.percent !== undefined) {
    const read = openRead(row);
    if (!read) throw fail(409, 'Hardcover has no open read for this book, so there is no progress to update. Set it in Hardcover once; after that it works here.');
    if (read.edition_id) {
      const ed = await q('query($id: Int!) { editions(where: {id: {_eq: $id}}) { id pages } }', { id: read.edition_id });
      editionPages = ed.editions?.[0]?.pages ?? null;
    }
    const target = progressPages(value, editionPages);
    if (target.error) throw fail(409, target.error);
    const r = await q('mutation($id: Int!, $o: DatesReadInput!) { update_user_book_read(id: $id, object: $o) { id error } }', { id: read.id, o: { progress_pages: target.pages } });
    checkIdResult(r.update_user_book_read, 'the progress update');
  }
  if (value.review !== undefined) {
    const r = await q('mutation($id: Int!, $o: UserBookUpdateInput!) { update_user_book(id: $id, object: $o) { id error } }', { id: row.id, o: { review_markdown: value.review } });
    checkIdResult(r.update_user_book, 'the review');
  }

  const after = (await q(ROW_QUERY, { id: row.id, u: uid })).user_books?.[0];
  if (!after) throw fail(502, 'The change was sent, but the book could not be read back from Hardcover.');
  // The edition's page count rides along when it was looked up, so the
  // page's "page N of M" uses the same M Hardcover's % does (the sync
  // records it as editionPages too). Left out when unknown: the page keeps
  // what it had.
  const out = { userBookId: row.id, ...pageFields(after) };
  if (Number.isInteger(editionPages) && editionPages > 0) out.editionPages = editionPages;
  return out;
}
