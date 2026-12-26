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
//   - So a RATING is offered only as "finish with this rating": it is sent
//     with nothing but the review (as RUN 2 did), never with pages, and
//     the read-back says where Hardcover put the book. Rating values are
//     Hardcover's halves, 0.5 to 5.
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

// Measured (probe-hardcover-writes.mjs TIMING_TEST, RUN 9): a call takes
// ~100ms and a whole search ~300ms, from Actions and through Vercel alike.
// Yet one search took ~30s on the page and the next died with "fetch
// failed" (Node's fetch, thrown when the connection itself fails), so the
// Vercel → Hardcover leg can stall or drop. Hence, per call:
//   - a timeout (HARDCOVER_TIMEOUT_MS), far above the measured time, so a
//     stall fails fast instead of holding the page for half a minute;
//   - one retry of a QUERY after a transport failure or timeout. Never of a
//     MUTATION: it may have landed before the connection dropped, and a
//     repeated insert_user_book MOVES a book (RUN 6). A mutation that gets no
//     answer says so, so the user reloads before trying again;
//   - up to two retries of anything on HTTP 429. The token is on Hardcover's
//     Free tier, which allows only a few calls a second ("Try again in 1
//     seconds", RUN 9: five searches in a row tripped it); a 429 is a
//     refusal, so nothing was done and even a mutation is safe to resend.
export const HARDCOVER_TIMEOUT_MS = 8000;
export const HARDCOVER_429_RETRIES = 2;
// One log line per call that fails, retries or takes longer than
// HARDCOVER_SLOW_MS, so the next stall shows up in Vercel's runtime logs
// (Hobby keeps an hour; the function logged nothing when RUN 9's ~30s
// search happened). The line names the call (its first root field), never
// the token or the variables (a search's text is the user's).
export const HARDCOVER_SLOW_MS = 2000;
export function callName(query) {
  const m = String(query).match(/^\s*(query|mutation)?[^{]*\{\s*(\w+)/);
  return `${m?.[1] || 'query'} ${m?.[2] || '?'}`;
}
const isMutation = (query) => /^\s*mutation\b/.test(query);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// "Try again in N seconds" → ms, capped at 3s; 1s when Hardcover says nothing.
export function retryAfterMs(text) {
  const n = Number(String(text || '').match(/try again in (\d+(?:\.\d+)?) second/i)?.[1]);
  return Math.min(Number.isFinite(n) && n > 0 ? n * 1000 : 1000, 3000);
}

export async function hardcoverQuery(token, query, variables = {}, fetchImpl = fetch, { timeoutMs = HARDCOVER_TIMEOUT_MS, wait = pause, log = console.warn } = {}) {
  let transportRetried = false;
  const name = callName(query);
  for (let rateRetries = 0, attempt = 1; ; attempt++) {
    let res;
    let text;
    const t0 = Date.now();
    const note = (outcome) => log(`[hardcover] ${name} attempt ${attempt}: ${outcome} after ${Date.now() - t0}ms`);
    try {
      res = await fetchImpl(HARDCOVER_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${String(token || '').trim().replace(/^Bearer\s+/i, '')}`, 'user-agent': 'melbostads-mybooks/1.0' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      const why = timedOut ? `no answer within ${Math.round(timeoutMs / 1000)}s` : (err?.cause?.message || err?.message || 'connection failed');
      const retry = !isMutation(query) && !transportRetried;
      note(`${timedOut ? 'timed out' : `transport error (${err?.cause?.code || err?.name || 'Error'}: ${why})`}, ${retry ? 'retrying' : 'giving up'}`);
      if (retry) { transportRetried = true; continue; }
      throw new Error(isMutation(query)
        ? `Hardcover didn't answer (${why}), so the change may or may not have been made. Reload the page to check before trying again.`
        : `Hardcover didn't answer (${why}), twice. Try again in a moment.`);
    }
    if (res.status === 429) note(`HTTP 429, ${rateRetries < HARDCOVER_429_RETRIES ? 'retrying' : 'giving up'}`);
    else if (!res.ok) note(`HTTP ${res.status}`);
    else if (Date.now() - t0 > HARDCOVER_SLOW_MS) note('slow but answered');
    if (res.status === 429 && rateRetries < HARDCOVER_429_RETRIES) {
      rateRetries++;
      await wait(retryAfterMs(text));
      continue;
    }
    if (res.status === 429) throw new Error('Hardcover is limiting how often it can be asked (a few times a second). Wait a few seconds and try again.');
    let body;
    try { body = JSON.parse(text); } catch { throw new Error(`Hardcover HTTP ${res.status}, not JSON: ${text.slice(0, 200)}`); }
    if (body.errors?.length) throw new Error(`Hardcover HTTP ${res.status}: ${body.errors.map((e) => e.message).join(' | ')}`);
    if (!res.ok || !body.data) throw new Error(`Hardcover HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`);
    return body.data;
  }
}

export const READING_STATUS_ID = 2;
export const MAX_PAGES = 100000;
export const MAX_REVIEW_CHARS = 20000;
export const RATINGS = [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5];

// { userBookId, pages?|percent?, review?, rating? } → { value } or
// { error }. At least one change; a rating (which finishes the book) goes
// with a review at most, never with progress; nothing else is accepted.
export function validateBookUpdate(body) {
  const b = body && typeof body === 'object' ? body : {};
  const extra = Object.keys(b).filter((k) => !['resource', 'userBookId', 'pages', 'percent', 'review', 'rating'].includes(k));
  if (extra.length) return { error: `Unexpected field(s): ${extra.join(', ')}. Only pages, percent, review and rating can be changed here.` };
  if (b.rating !== undefined && (b.pages !== undefined || b.percent !== undefined)) return { error: 'A rating finishes the book, so it is sent without progress.' };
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
  if (b.rating !== undefined) {
    if (!RATINGS.includes(b.rating)) return { error: 'rating must be 0.5 to 5 in half stars.' };
    value.rating = b.rating;
  }
  if (value.pages === undefined && value.percent === undefined && value.review === undefined && value.rating === undefined) return { error: 'Nothing to change: send pages or percent, a review, a rating, or a mix.' };
  return { value };
}

const ROW_QUERY = `query($id: Int!, $u: Int!) {
  user_books(where: {id: {_eq: $id}, user_id: {_eq: $u}}) {
    id status_id rating review_raw has_review reviewed_at last_read_date
    user_book_reads { id started_at finished_at progress progress_pages edition_id }
  }
}`;

// The read still open: no finish date; with several, the one with the most
// progress (newest on a tie). The same rule as the sync's openReadOf in
// scripts/lib/hardcover.mjs, so progress is written to the read the page
// shows. Resuming a Did Not Finish book opens a second, empty read beside
// the one with the page (probe-hardcover-writes.mjs RUN 8); this keeps
// using the one with the page, and the empty one is left alone.
export function openRead(row) {
  return (row?.user_book_reads || []).filter((r) => r.finished_at == null)
    .sort((a, b) => (b.progress ?? -1) - (a.progress ?? -1) || b.id - a.id)[0] || null;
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
    // Once Read (a rating finished it): the rating and finish date, and the
    // Reading-only fields dropped, as the sync's record for Read has them.
    ...(statusKey === 'read' ? {
      rating: row.rating != null ? Number(row.rating) : null,
      finished: (row.user_book_reads || []).map((r) => r.finished_at).filter(Boolean).sort().pop() || row.last_read_date || null,
      editionPages: null,
      popularity: null,
    } : {}),
  };
}

// ---- Remove from Want to read (api/fam.js resource=bookremove) ----------
//
// delete_user_book (probe-hardcover-writes.mjs RUN 2: the row and its reads
// go, the reading journal stays). Only a row that is still Want to Read and
// holds nothing to lose: no rating, review or read. Anything else is removed
// in Hardcover by hand.
export async function removeWantedBook(token, value, fetchImpl = fetch) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const q = (query, variables) => hardcoverQuery(token, query, variables, fetchImpl);
  const uid = await myId(q);
  const row = (await q(ROW_QUERY, { id: value.userBookId, u: uid })).user_books?.[0];
  if (!row) throw fail(404, 'That book is not in your Hardcover library (it may already be gone). Sync to check.');
  if (row.status_id !== 1) throw fail(409, 'That book is no longer Want to Read in Hardcover, so it was not removed. Sync to see where it is now.');
  if (row.rating != null || row.has_review || row.last_read_date || (row.user_book_reads || []).length) {
    throw fail(409, 'That book has a rating, review or read history in Hardcover, so it was not removed. Remove it there if you mean to.');
  }
  const r = await q('mutation($id: Int!) { delete_user_book(id: $id) { id error } }', { id: row.id });
  checkIdResult(r.delete_user_book, 'the removal');
  return { userBookId: row.id, removed: true };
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
  if (value.review !== undefined || value.rating !== undefined) {
    // One call, as RUN 2 measured: rating (finishes the book) and/or review.
    const o = {};
    if (value.rating !== undefined) o.rating = value.rating;
    if (value.review !== undefined) o.review_markdown = value.review;
    const r = await q('mutation($id: Int!, $o: UserBookUpdateInput!) { update_user_book(id: $id, object: $o) { id error } }', { id: row.id, o });
    checkIdResult(r.update_user_book, value.rating !== undefined ? 'the rating' : 'the review');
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

// ---- Resume / Read: → Currently Reading (api/fam.js resource=bookresume) ----
//
// The Paused and Did not finish cards' Resume and Want to read's Read.
// Sends ONLY status_id 2 on the user's own row when it is Want to Read
// (1), Paused (4) or Did Not Finish (5) (MOVABLE_TO_READING), checked on
// Hardcover's copy (data/books.json can be hours old), then reads it back:
// the page shows where Hardcover put the book and what its open read says.
// probe-hardcover-writes.mjs RUN 7: the paused read is KEPT, page and start
// date intact; a Paused book with no read gets one opened, started today.

export const PAUSED_STATUS_ID = 4;
export const MOVABLE_TO_READING = [1, 4, 5];

// { userBookId } → { value } or { error }.
export function validateBookResume(body) {
  const b = body && typeof body === 'object' ? body : {};
  const extra = Object.keys(b).filter((k) => !['resource', 'userBookId'].includes(k));
  if (extra.length) return { error: `Unexpected field(s): ${extra.join(', ')}. Only a userBookId can be sent.` };
  if (!Number.isInteger(b.userBookId) || b.userBookId <= 0) return { error: 'userBookId must be a positive whole number.' };
  return { value: { userBookId: b.userBookId } };
}

// One shelf move: ONLY status_id `to`, on the user's own row when it is on
// one of `from` (checked on Hardcover's copy), then read back.
async function moveBook(token, value, from, to, fromText, what, fetchImpl) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const q = (query, variables) => hardcoverQuery(token, query, variables, fetchImpl);
  const uid = await myId(q);
  const row = (await q(ROW_QUERY, { id: value.userBookId, u: uid })).user_books?.[0];
  if (!row) throw fail(404, 'That book is not in your Hardcover library (it may have been removed). Sync and try again.');
  if (!from.includes(row.status_id)) throw fail(409, `That book is no longer ${fromText} in Hardcover. Sync to see where it is now.`);
  const r = await q('mutation($id: Int!, $o: UserBookUpdateInput!) { update_user_book(id: $id, object: $o) { id error } }', { id: row.id, o: { status_id: to } });
  checkIdResult(r.update_user_book, `the ${what}`);
  const after = (await q(ROW_QUERY, { id: row.id, u: uid })).user_books?.[0];
  if (!after) throw fail(502, `The ${what} was sent, but the book could not be read back from Hardcover.`);
  // The open read's start date too, so "started …" shows before the sync.
  const started = openRead(after)?.started_at;
  return { userBookId: row.id, ...pageFields(after), ...(started ? { started } : {}) };
}

export function resumeBook(token, value, fetchImpl = fetch) {
  return moveBook(token, value, MOVABLE_TO_READING, READING_STATUS_ID, 'on Want to Read, Paused or Did Not Finish', 'resume', fetchImpl);
}

// ---- Pause: Currently Reading → Paused (api/fam.js resource=bookpause) ------
// The Update form's Pause. ONLY status_id 4 on a Currently Reading row;
// probe-hardcover-writes.mjs RUN 7: the read is kept, page and start date
// intact, so Resume later carries on from it. Same body as bookresume.
export function pauseBook(token, value, fetchImpl = fetch) {
  return moveBook(token, value, [READING_STATUS_ID], PAUSED_STATUS_ID, 'Currently Reading', 'pause', fetchImpl);
}

// ---- Did not finish: Reading or Paused → Did Not Finish (resource=bookstop) -
// ONLY status_id 5. probe-hardcover-writes.mjs RUN 8 measured it from a
// Currently Reading row at page 10: the read stays open with its page. A
// Paused row takes the same mutation (not measured on its own). Resume from
// there opens an empty second read, which openRead passes over (RUN 8).
export const DNF_STATUS_ID = 5;
export function stopBook(token, value, fetchImpl = fetch) {
  return moveBook(token, value, [READING_STATUS_ID, PAUSED_STATUS_ID], DNF_STATUS_ID, 'Currently Reading or Paused', 'stop', fetchImpl);
}

// ---- Re-rate a finished book (api/fam.js resource=bookrate) -----------------
// ONLY rating, on a Read row (checked on Hardcover). RUN 2: it keeps the
// review, status and privacy; RUN 10: the book stays Read. Whether it leaves
// an OLD finish date alone was never measured (every test read was finished
// the day of the test), so the dates are compared and a moved one is put
// back (update_user_book_read with only finished_at, RUN 10).
export function validateBookRate(body) {
  const b = body && typeof body === 'object' ? body : {};
  const extra = Object.keys(b).filter((k) => !['resource', 'userBookId', 'rating'].includes(k));
  if (extra.length) return { error: `Unexpected field(s): ${extra.join(', ')}. Only a userBookId and a rating can be sent.` };
  if (!Number.isInteger(b.userBookId) || b.userBookId <= 0) return { error: 'userBookId must be a positive whole number.' };
  if (!RATINGS.includes(b.rating)) return { error: 'rating must be 0.5 to 5 in half stars.' };
  return { value: { userBookId: b.userBookId, rating: b.rating } };
}

export async function rateBook(token, value, fetchImpl = fetch) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const q = (query, variables) => hardcoverQuery(token, query, variables, fetchImpl);
  const uid = await myId(q);
  const read = async () => (await q(ROW_QUERY, { id: value.userBookId, u: uid })).user_books?.[0];
  const before = await read();
  if (!before) throw fail(404, 'That book is not in your Hardcover library (it may have been removed). Sync and try again.');
  if (before.status_id !== 3) throw fail(409, 'That book is no longer Read in Hardcover, so it was not rated (a rating would finish it). Sync to see where it is now.');
  const r = await q('mutation($id: Int!, $o: UserBookUpdateInput!) { update_user_book(id: $id, object: $o) { id error } }', { id: before.id, o: { rating: value.rating } });
  checkIdResult(r.update_user_book, 'the rating');
  const out = { userBookId: before.id, rating: value.rating };
  // Past here the rating is saved: a failed check warns, never errors.
  const check = 'Rated, but check the finish date in Hardcover: ';
  try {
    let after = await read();
    const dates = (row) => new Map((row?.user_book_reads || []).map((x) => [x.id, x.finished_at]));
    const moved = (before.user_book_reads || []).filter((x) => x.finished_at && dates(after).get(x.id) !== x.finished_at);
    for (const x of moved) {
      checkIdResult((await q('mutation($id: Int!, $o: DatesReadInput!) { update_user_book_read(id: $id, object: $o) { id error } }', { id: x.id, o: { finished_at: x.finished_at } })).update_user_book_read, 'the finish date');
    }
    if (moved.length) after = await read();
    if (!after) return { ...out, warning: `${check}the book could not be read back.` };
    const added = (after.user_book_reads || []).length > (before.user_book_reads || []).length;
    if (added || after.last_read_date !== before.last_read_date) return { ...out, warning: `${check}Hardcover changed it${before.last_read_date ? ` (it was ${before.last_read_date})` : ''}.` };
  } catch {
    return { ...out, warning: `${check}it could not be confirmed unchanged${before.last_read_date ? ` (it was ${before.last_read_date})` : ''}.` };
  }
  return out;
}

// ---- Add a book: search and add (api/fam.js resource=booksearch|bookadd) ----
//
// The add goes to the shelf of the card it was made from (`shelf`: want,
// reading, paused, dnf, read; default want). A Read add (the Finished card)
// may carry `finished` (YYYY-MM-DD) and `rating`; a review stays Hardcover's.
// Measured in RUN 10 (three private books, deleted):
//   - insert_user_book with status_id 3 makes ONE read, finished today
//     (Hardcover's date), progress 100, no start date; last_read_date today.
//   - update_user_book_read with ONLY finished_at moves that read's finish
//     date, and last_read_date follows (2026-11-15 tested).
//   - update_user_book with ONLY rating on the Read book keeps it on Read.
//   - The row was readable on the first read-back, ~1s after the insert.
// Both follow-ups are separate mutations after the insert. One that fails
// leaves the book on Read (finished today, unrated) and the answer carries
// a `warning` saying what to set in Hardcover; the add itself stands.
//
// Measured in probe-hardcover-writes.mjs RUN 6:
//   - search(query, query_type: "Book", per_page) returns Typesense hits
//     whose `document` has id, title, author_names, release_year, pages,
//     image.url, users_count, ratings_count, slug. Text relevance first, so a
//     13-page "Piranesi by Susanna Clarke" summary outranked the real book:
//     the page shows each hit's reader count (users_count) to tell them apart.
//   - insert_user_book with status_id 1 adds the book to Want to Read with the
//     privacy sent, and creates no read.
//   - With status_id 2 (RUN 2) it opens a read by itself, started today with
//     an edition, so Reading's Update form works on the book at once.
//   - With status_id 4 (Paused) or 5 (Did Not Finish) it shelves the book
//     and makes NO read (RUN 7), so a Paused add shows no progress until
//     it is resumed.
//   - insert_user_book on a book ALREADY in the library returns that same row
//     and MOVES it to the status sent (Want to Read → Read finished the read).
//     So the add is refused whenever the book is in the library at all,
//     checked on Hardcover, never on the page's hours-old copy. Picking a
//     book you have read must never pull it off the Read shelf.
//   - Added as Public (1), the only privacy the sync publishes, so the book
//     appears on the card. Hardcover then shows it in the activity feed as it
//     does any public shelving (the account's activity privacy is Public).

export const ADD_SHELVES = { want: 1, reading: 2, paused: 4, dnf: 5, read: 3 };
export const PUBLIC_PRIVACY_ID = 1;
export const SEARCH_RESULTS = 8;
export const SHELF_NAMES = { 1: 'Want to Read', 2: 'Currently Reading', 3: 'Read', 4: 'Paused', 5: 'Did Not Finish' };

// { query } → { value: { query } } or { error }.
export function validateBookSearch(body) {
  const b = body && typeof body === 'object' ? body : {};
  const extra = Object.keys(b).filter((k) => !['resource', 'query'].includes(k));
  if (extra.length) return { error: `Unexpected field(s): ${extra.join(', ')}.` };
  const q = typeof b.query === 'string' ? b.query.trim().replace(/\s+/g, ' ') : '';
  if (q.length < 2) return { error: 'Type at least two characters to search.' };
  if (q.length > 120) return { error: 'That search is longer than 120 characters.' };
  return { value: { query: q } };
}

// { bookId, shelf?, finished?, rating? } → { value } or { error }. No raw
// status id is accepted, only a shelf name from ADD_SHELVES. `finished`
// (a real calendar date, 1900 to tomorrow: the page sends its own local
// day, which can be a day ahead of UTC) and `rating` (half stars) only with
// shelf 'read'.
export function validateBookAdd(body, now = new Date()) {
  const b = body && typeof body === 'object' ? body : {};
  const extra = Object.keys(b).filter((k) => !['resource', 'bookId', 'shelf', 'finished', 'rating'].includes(k));
  if (extra.length) return { error: `Unexpected field(s): ${extra.join(', ')}. Only a bookId, a shelf, and for Read a finish date and rating can be sent.` };
  if (!Number.isInteger(b.bookId) || b.bookId <= 0) return { error: 'bookId must be a positive whole number.' };
  const shelf = b.shelf === undefined ? 'want' : b.shelf;
  if (!Object.hasOwn(ADD_SHELVES, shelf)) return { error: 'shelf must be want, reading, paused, dnf or read.' };
  const value = { bookId: b.bookId, shelf };
  if ((b.finished !== undefined || b.rating !== undefined) && shelf !== 'read') return { error: 'A finish date and rating go only with shelf read.' };
  if (b.finished !== undefined) {
    const d = typeof b.finished === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(b.finished) ? new Date(`${b.finished}T00:00:00Z`) : null;
    const tomorrow = new Date(now.getTime() + 86400000).toISOString().slice(0, 10);
    if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== b.finished || b.finished < '1900-01-01' || b.finished > tomorrow) return { error: 'finished must be a real date (YYYY-MM-DD), not in the future.' };
    value.finished = b.finished;
  }
  if (b.rating !== undefined) {
    if (!RATINGS.includes(b.rating)) return { error: 'rating must be 0.5 to 5 in half stars.' };
    value.rating = b.rating;
  }
  return { value };
}

async function myId(q) {
  const me = await q('{ me { id } }');
  const uid = (Array.isArray(me.me) ? me.me[0] : me.me)?.id;
  if (!uid) throw Object.assign(new Error('Hardcover returned no user for this token.'), { status: 502 });
  return uid;
}

// One search hit → what the page lists. null when it has no usable id.
export function searchHit(doc) {
  const d = doc && typeof doc === 'object' ? doc : {};
  const id = Number(d.id);
  if (!Number.isInteger(id) || id <= 0) return null;
  const authors = Array.isArray(d.author_names) ? [...new Set(d.author_names.filter((n) => typeof n === 'string' && n))] : [];
  const out = {
    bookId: id,
    title: typeof d.title === 'string' && d.title ? d.title : '(untitled)',
    authors,
    year: Number.isInteger(d.release_year) ? d.release_year : null,
    pages: Number.isInteger(d.pages) && d.pages > 0 ? d.pages : null,
    cover: typeof d.image?.url === 'string' && d.image.url ? d.image.url : null,
    readers: Number.isInteger(d.users_count) ? d.users_count : null,
    slug: typeof d.slug === 'string' && d.slug ? d.slug : null,
  };
  for (const k of Object.keys(out)) if (out[k] === null || (Array.isArray(out[k]) && !out[k].length)) delete out[k];
  return out;
}

// Search, with each hit marked by the shelf it is already on (`shelf`), so
// the page offers Add only for books not in the library.
export async function searchBooks(token, value, fetchImpl = fetch) {
  const q = (query, variables) => hardcoverQuery(token, query, variables, fetchImpl);
  // `me` rides along in the search request: one call fewer against the
  // Free tier's per-second limit (RUN 9 timed the pair at one search's cost).
  const found = await q('query($q: String!, $n: Int) { me { id } search(query: $q, query_type: "Book", per_page: $n) { results error } }', { q: value.query, n: SEARCH_RESULTS });
  const uid = (Array.isArray(found.me) ? found.me[0] : found.me)?.id;
  if (!uid) throw Object.assign(new Error('Hardcover returned no user for this token.'), { status: 502 });
  if (found.search?.error) throw new Error(`Hardcover search failed: ${found.search.error}`);
  const hits = (found.search?.results?.hits || []).map((h) => searchHit(h?.document)).filter(Boolean);
  const unique = hits.filter((h, i) => hits.findIndex((x) => x.bookId === h.bookId) === i).slice(0, SEARCH_RESULTS);
  if (unique.length) {
    const mine = await q('query($u: Int!, $ids: [Int!]) { user_books(where: {user_id: {_eq: $u}, book_id: {_in: $ids}}) { book_id status_id } }', { u: uid, ids: unique.map((h) => h.bookId) });
    const shelfOf = new Map((mine.user_books || []).map((r) => [r.book_id, r.status_id]));
    for (const h of unique) if (shelfOf.has(h.bookId)) h.shelf = SHELF_NAMES[shelfOf.get(h.bookId)] || 'your library';
  }
  return { query: value.query, results: unique };
}

// A copy of scripts/lib/hardcover.mjs's roundedPopularity (api/ imports
// nothing from scripts/); test-books-write.mjs pins the two together.
export function roundedPopularity(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return null;
  if (v < 100) return Math.round(v);
  const scale = 10 ** (Math.floor(Math.log10(v)) - 1);
  return Math.round(v / scale) * scale;
}

const ADDED_QUERY = `query($u: Int!, $b: Int!) {
  user_books(where: {user_id: {_eq: $u}, book_id: {_eq: $b}}) {
    id status_id privacy_setting_id date_added last_read_date rating
    user_book_reads { id started_at finished_at progress progress_pages edition_id }
    book { id title subtitle slug pages release_year ratings_count image { url } cached_image contributions { author { name } } }
  }
}`;

// The added row as data/books.json records it (toBookRecord in
// scripts/lib/hardcover.mjs, for a row with no rating or review yet), so
// the page can show it before the sync publishes it. editionPages is the
// { editionId: pages } map the sync builds for Reading and Paused.
const STATUS_KEYS = { 1: 'want', 2: 'reading', 3: 'read', 4: 'paused', 5: 'dnf' };
const has = (v) => v !== null && v !== undefined && v !== '';
export function addedRecord(row, editionPages = {}) {
  const book = row.book || {};
  const reads = row.user_book_reads || [];
  const latest = (key) => reads.filter((x) => has(x[key])).sort((a, b) => String(b[key]).localeCompare(String(a[key])))[0];
  const open = reads.filter((r) => !has(r.finished_at)).sort((a, b) => (b.progress ?? -1) - (a.progress ?? -1))[0];
  const status = STATUS_KEYS[row.status_id] || `status-${row.status_id}`;
  const inProgress = status === 'reading' || status === 'paused';
  const authors = [...new Set((book.contributions || []).map((c) => c?.author?.name).filter(Boolean))];
  const record = {
    id: row.id,
    bookId: book.id,
    slug: book.slug || null,
    title: book.title || '(untitled)',
    subtitle: book.subtitle && book.subtitle !== book.title ? book.subtitle : null,
    authors,
    cover: book.image?.url || book.cached_image?.url || null,
    pages: book.pages || null,
    year: book.release_year || null,
    status,
    rating: has(row.rating) ? Number(row.rating) : null,
    dateAdded: row.date_added || null,
    started: latest('started_at')?.started_at || null,
    finished: latest('finished_at')?.finished_at || row.last_read_date || null,
    progressPct: (inProgress || status === 'dnf') && has(open?.progress) ? Math.round(Number(open.progress)) : null,
    progressPages: inProgress && has(open?.progress_pages) ? open.progress_pages : null,
    editionPages: inProgress ? editionPages[open?.edition_id] ?? null : null,
    popularity: status !== 'read' ? roundedPopularity(book.ratings_count) : null,
  };
  for (const k of Object.keys(record)) if (record[k] === null || (Array.isArray(record[k]) && !record[k].length)) delete record[k];
  return record;
}

// Throws an Error with `.status` on refusal.
// Hardcover's reads lag its writes by a moment: right after insert_user_book
// answered with an id and no error, the read-back found no row (on the page,
// 2026-12-08, The Strength of the Few; the next sync showed it on the shelf;
// probe RUN 8 hit the same lag on a new read). So the read-back is retried
// on these waits (~3s in all), and if the row is still not readable the add
// is reported as done ({ pending: true }), never as an error: it landed, and
// an error invites a second tap. The page then waits for the sync.
export const ADD_READBACK_WAITS_MS = [500, 1000, 1500];

export async function addBook(token, value, fetchImpl = fetch, { wait = pause } = {}) {
  const fail = (status, message) => Object.assign(new Error(message), { status });
  const q = (query, variables) => hardcoverQuery(token, query, variables, fetchImpl);
  const uid = await myId(q);
  const existing = (await q(ADDED_QUERY, { u: uid, b: value.bookId })).user_books || [];
  if (existing.length) {
    const shelf = SHELF_NAMES[existing[0].status_id];
    throw fail(409, `That book is already on your ${shelf ? `${shelf} shelf` : 'library'} in Hardcover, so it was not added (adding would move it).`);
  }
  const book = (await q('query($id: Int!) { books(where: {id: {_eq: $id}}) { id } }', { id: value.bookId })).books?.[0];
  if (!book) throw fail(404, 'Hardcover has no book with that id. Search again.');
  const r = await q('mutation($o: UserBookCreateInput!) { insert_user_book(object: $o) { id error } }', { o: { book_id: value.bookId, status_id: ADD_SHELVES[value.shelf || 'want'], privacy_setting_id: PUBLIC_PRIVACY_ID } });
  checkIdResult(r.insert_user_book, 'the add');
  let after = (await q(ADDED_QUERY, { u: uid, b: value.bookId })).user_books?.[0];
  for (const ms of ADD_READBACK_WAITS_MS) {
    if (after) break;
    await wait(ms);
    after = (await q(ADDED_QUERY, { u: uid, b: value.bookId })).user_books?.[0];
  }
  const wanted = [value.finished && 'finish date', value.rating !== undefined && 'rating'].filter(Boolean);
  if (!after) {
    const out = { pending: true, bookId: value.bookId, userBookId: r.insert_user_book.id, shelf: value.shelf || 'want' };
    if (wanted.length) out.warning = `Added, but Hardcover hadn't shown the book yet, so its ${wanted.join(' and ')} weren't set. Set them in Hardcover.`;
    return out;
  }
  // A Read add's finish date and rating (RUN 10): each its own mutation,
  // after the insert. A failure leaves the add standing, with a warning.
  const missed = [];
  if (value.finished && after.status_id === ADD_SHELVES.read) {
    const read = (after.user_book_reads || []).filter((x) => has(x.finished_at)).sort((a, b) => String(b.finished_at).localeCompare(String(a.finished_at)))[0];
    if (!read) missed.push('finish date');
    else if (read.finished_at !== value.finished) {
      try {
        checkIdResult((await q('mutation($id: Int!, $o: DatesReadInput!) { update_user_book_read(id: $id, object: $o) { id error } }', { id: read.id, o: { finished_at: value.finished } })).update_user_book_read, 'the finish date');
      } catch { missed.push('finish date'); }
    }
  }
  if (value.rating !== undefined && after.status_id === ADD_SHELVES.read) {
    try {
      checkIdResult((await q('mutation($id: Int!, $o: UserBookUpdateInput!) { update_user_book(id: $id, object: $o) { id error } }', { id: after.id, o: { rating: value.rating } })).update_user_book, 'the rating');
    } catch { missed.push('rating'); }
  }
  if (missed.length < wanted.length) after = (await q(ADDED_QUERY, { u: uid, b: value.bookId })).user_books?.[0] || after;
  const warning = missed.length ? `Added to Read, but the ${missed.join(' and ')} couldn't be set. Set ${missed.length > 1 ? 'them' : 'it'} in Hardcover.` : null;
  // The edition's page count, as the sync records it for Reading/Paused;
  // a failed lookup just leaves it off (the sync fills it in).
  const editionPages = {};
  const open = (after.user_book_reads || []).find((r) => !has(r.finished_at));
  if ([2, 4].includes(after.status_id) && Number.isInteger(open?.edition_id)) {
    try {
      const e = (await q('query($id: Int!) { editions(where: {id: {_eq: $id}}) { id pages } }', { id: open.edition_id })).editions?.[0];
      if (Number.isInteger(e?.pages) && e.pages > 0) editionPages[e.id] = e.pages;
    } catch { /* left off */ }
  }
  const record = addedRecord(after, editionPages);
  return warning ? { ...record, warning } : record;
}
