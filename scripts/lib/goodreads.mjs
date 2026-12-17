// Hardcover → Goodreads write-back: replays changes made in Hardcover
// (myBooks) onto the manager's Goodreads shelves, so friends who follow
// along on Goodreads see them. Goodreads has no API; everything below was
// observed by scripts/probe-goodreads.mjs (RUNs 1–3) — read its header
// before changing a request. In short:
//   - A saved login cookie (GOODREADS_COOKIE) signs a script in; the one
//     saved in 2026-12 expires in December 2027 (at-main; probe header),
//     and a signed-out run fails red so a replacement is noticed. A book page
//     (/book/show/<legacyId>) carries, in __NEXT_DATA__, a JWT for Goodreads'
//     AppSync GraphQL API that lives FIVE MINUTES, the book's kca:// id, and
//     the viewer's shelf and rating for that edition. Pages are read, never
//     the API, so reads cost nothing against the API's limit below.
//   - Writes are the web app's own mutations, ShelveBook {id, shelfName} and
//     RateBook {id, rating}, sent with that JWT.
//   - The AWS WAF in front of AppSync lets about SIX calls through per run
//     (a fresh runner IP) without the token its JavaScript challenge issues,
//     however they are paced (RUN 3: the 7th was refused, HTTP 202,
//     x-amzn-waf-action=challenge). Getting past that challenge is a line
//     this sync deliberately doesn't cross, so it spends at most
//     APPSYNC_CALL_BUDGET calls per run and leaves the rest for the next.
//   - Goodreads shelves per EDITION, and a Hardcover edition can carry
//     several Goodreads ids (RUN 2: 82 of 189). Writing to the wrong one
//     would put a duplicate on the manager's shelves, so the shelved edition
//     is found by reading each candidate's page, then remembered in the
//     state file.
//
// What it replays, and what it never does:
//   - Only changes made after it was switched on. The first run records
//     Hardcover's state as the baseline and writes nothing, because the two
//     libraries disagree in places today (Goodreads has no Paused) and a
//     bulk "fix" would flood friends' feeds.
//   - Shelf (Want to Read → to-read, Reading → currently-reading, Read →
//     read) and rating. Paused and Did Not Finish have no Goodreads default
//     shelf, so a move to either leaves Goodreads alone. Nothing is ever
//     removed from Goodreads, and dates aren't written (no call for them has
//     been seen; shelving as read happens within hours of the change, close
//     to the real day).
//   - Progress on a book being read, as a percent, on EVERY change (the
//     manager's choice, 2026-12-17), posted like the home page's "Update
//     progress" (probe RUNs 4–7): POST /user_status.json, legacy Rails, so
//     it doesn't spend the API budget; it has its own, PROGRESS_POST_BUDGET.
//     Posted only when the book is currently-reading on Goodreads and its
//     position there differs (read from /home/load_reading_sessions). Each
//     post is a feed update, so one is never retried within a run.
//
// Pinned by scripts/test-goodreads-sync.mjs.

export const GOODREADS = 'https://www.goodreads.com';
// The "Production" endpoint in the web app's bundles (probe-goodreads.mjs).
export const APPSYNC_ENDPOINT = 'https://kxbwmqov6jgg3daaamb744ycu4.appsync-api.us-east-1.amazonaws.com/graphql';
// RUN 3: six calls got through and the seventh was refused. One is kept spare.
export const APPSYNC_CALL_BUDGET = 5;
// Progress posts per run. Not under the API's WAF (RUN 7 posted without a
// challenge); a cap anyway, so a backlog can't flood the feed in one go.
export const PROGRESS_POST_BUDGET = 5;
// Book pages were never challenged in the probe runs (up to a dozen a run),
// but nothing promises that; a run stops reading at this many.
export const PAGE_BUDGET = 15;
export const PAGE_GAP_MS = 2000;
// Candidate Goodreads ids read per book before giving up on finding the
// shelved edition. Was 3: Piranesi (2026-12-16) was on Goodreads under an
// edition none of its first three candidates named, the sync took the
// first candidate, and the manager got a second copy. Hence six, book-level
// mappings included, and the on-record rule in sync-goodreads.mjs.
export const MAX_CANDIDATES = 6;
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// data/books.json status → Goodreads default shelf. Statuses missing here
// (paused, dnf) have none, and Goodreads is left alone.
export const SHELF_FOR_STATUS = { want: 'to-read', reading: 'currently-reading', read: 'read' };

export const SHELVE_MUTATION = `mutation ShelveBook($input: ShelveBookInput!) {
  shelveBook(input: $input) { shelving { id shelf { name } } }
}`;
export const RATE_MUTATION = `mutation RateBook($input: RateBookInput!) {
  rateBook(input: $input) { review { id rating } }
}`;

// What Goodreads should show for a data/books.json record.
// `progress` is a whole percent, only while Reading: Paused books keep a
// percent in Hardcover, but Goodreads has them on no reading shelf.
export function desiredState(book) {
  return {
    shelf: SHELF_FOR_STATUS[book.status] ?? null,
    rating: typeof book.rating === 'number' ? book.rating : null,
    progress: book.status === 'reading' && typeof book.progressPct === 'number' ? Math.round(book.progressPct) : null,
  };
}

// Records from before progress was tracked have no `progress`; they take
// Hardcover's current value, so switching progress on posts nothing for
// what was already there (East of Eden's 6% was posted by probe RUN 7).
// Returns true when anything was filled in, so the state is saved.
export function adoptProgress(state, books) {
  let changed = false;
  for (const b of books) {
    const rec = state.books[b.id];
    if (rec && !('progress' in rec)) { rec.progress = desiredState(b).progress; changed = true; }
  }
  return changed;
}

// Goodreads ratings are whole stars on the page (RUN 1: rating 5,
// preciseRating 5); a Hardcover half star is compared and sent rounded, so
// 3.5 and 4 on Goodreads count as agreeing and nothing is rewritten.
export const goodreadsStars = r => (r == null ? null : Math.min(5, Math.max(1, Math.round(r))));

// The first run's state: Hardcover as it is, nothing to replay.
export function baselineState(books, now = new Date()) {
  const state = { version: 1, baselineAt: now.toISOString(), books: {} };
  for (const b of books) state.books[b.id] = desiredState(b);
  return state;
}

// Each book whose Goodreads-visible state changed since it was last
// replayed (or since the baseline). A book new to Hardcover counts as moved
// from nothing. `writes` is what Goodreads may need; whether it does is
// decided against the book's page.
export function planChanges(books, state) {
  const plan = [];
  for (const b of books) {
    const want = desiredState(b);
    const had = state.books[b.id] || { shelf: null, rating: null, progress: null };
    const shelfMoved = want.shelf !== had.shelf;
    const ratingMoved = goodreadsStars(want.rating) !== goodreadsStars(had.rating);
    const progressMoved = want.progress !== (had.progress ?? null);
    if (!shelfMoved && !ratingMoved && !progressMoved) continue;
    plan.push({
      book: b,
      want,
      shelf: shelfMoved && want.shelf ? want.shelf : null,
      rating: ratingMoved && want.rating != null ? goodreadsStars(want.rating) : null,
      progress: progressMoved && want.progress != null ? want.progress : null,
    });
  }
  return plan;
}

// The record to keep for a book once its change is settled: Hardcover's
// state (so it isn't planned again) plus the Goodreads edition, once known.
export function settled(prev, want, gr) {
  return { shelf: want.shelf, rating: want.rating, progress: want.progress ?? null, ...(gr || prev?.gr ? { gr: String(gr || prev.gr) } : {}) };
}

// A book's entry in /home/load_reading_sessions (RUN 7: book.bookId, or
// bookId, is the legacy number), and its position as a log phrase.
export function findSession(sessions, legacyId) {
  return (sessions || []).find(x => String(x?.book?.bookId ?? x?.bookId ?? '') === String(legacyId)) || null;
}
export const sessionPosition = s => (s.positionType === 'percent' ? `${s.currentPosition}%` : `page ${s.currentPosition} of ${s.finalPosition}`);
export const progressMatches = (s, pct) => s.positionType === 'percent' && Number(s.currentPosition) === pct;

// Books gone from Hardcover's public list are dropped from the state;
// Goodreads keeps them (nothing is ever removed there).
export function pruneState(state, books) {
  const ids = new Set(books.map(b => String(b.id)));
  for (const id of Object.keys(state.books)) if (!ids.has(id)) delete state.books[id];
  return state;
}

// One line per book, like data/books.json, so a commit is a readable diff.
export function serializeState(state) {
  const { books, ...head } = state;
  const lines = Object.entries(books).map(([id, v]) => `  ${JSON.stringify(id)}:${JSON.stringify(v)}`);
  return `${JSON.stringify(head).slice(0, -1)},"books":{\n${lines.join(',\n')}\n}}\n`;
}

// The parts of a signed-in book page the sync uses, from __NEXT_DATA__.
export function parseBookPage(html) {
  const m = String(html).match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) return null;
  let nd;
  try { nd = JSON.parse(m[1]); } catch { return null; }
  const pp = nd?.props?.pageProps || {};
  const ap = pp.apolloState || {};
  const deref = v => (v && typeof v === 'object' && v.__ref ? ap[v.__ref] : v);
  // The page's own book is the one whose viewerShelving was resolved; the
  // other Book entries (series, similar books) don't carry the field.
  const books = Object.entries(ap).filter(([k]) => k.startsWith('Book:')).map(([, v]) => v);
  const book = books.find(v => v.viewerShelving !== undefined && v.legacyId) || null;
  const shelving = deref(book?.viewerShelving);
  return {
    signedIn: pp.authContextParams?.signedIn === true,
    jwt: pp.jwtToken || null,
    legacyId: book?.legacyId != null ? String(book.legacyId) : null,
    kcaId: book?.id || null,
    title: book?.title || null,
    shelf: deref(shelving?.shelf)?.name || null,
    rating: deref(shelving?.review)?.rating || null,
  };
}

export class GoodreadsLimit extends Error {}
export class GoodreadsAuth extends Error {}

// Reads pages and sends mutations, within the run's budgets. `fetchImpl`
// and `sleep` are injectable for the tests.
export function goodreadsClient(cookie, { fetchImpl = fetch, sleep = ms => new Promise(r => setTimeout(r, ms)), pageBudget = PAGE_BUDGET, callBudget = APPSYNC_CALL_BUDGET, progressBudget = PROGRESS_POST_BUDGET } = {}) {
  const bare = String(cookie || '').trim().replace(/^cookie:\s*/i, '').replace(/^["']|["']$/g, '');
  let pages = 0, calls = 0, posts = 0, lastPage = 0;
  // The legacy side (progress) needs the session the home page sets: Rails
  // ties the csrf token to it (probe RUN 7). Kept for the whole run.
  let legacy = null; // { jar: Map, csrf }
  // Every request to www.goodreads.com is spaced PAGE_GAP_MS; reads count
  // against the page budget, progress posts only against their own.
  const pace = async (read = true) => {
    if (read && pages >= pageBudget) throw new GoodreadsLimit(`page budget (${pageBudget}) spent`);
    const wait = lastPage + PAGE_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastPage = Date.now();
    if (read) pages++;
  };
  let sessionsCache = null;
  const absorb = (jar, res) => {
    for (const sc of res.headers?.getSetCookie?.() || []) { const nv = sc.split(';')[0]; jar.set(nv.split('=')[0], nv); }
  };
  const xhr = () => ({
    cookie: [...legacy.jar.values()].join('; '), 'user-agent': UA, accept: 'application/json, text/javascript, */*; q=0.01',
    'x-requested-with': 'XMLHttpRequest', 'x-csrf-token': legacy.csrf, origin: GOODREADS, referer: `${GOODREADS}/`,
  });
  async function legacySession() {
    if (legacy) return legacy;
    const jar = new Map(bare.split(';').map(c => c.trim()).filter(Boolean).map(c => [c.split('=')[0], c]));
    let url = `${GOODREADS}/`;
    // Redirects walked by hand, keeping what Goodreads sets (a plain follow
    // looped on /review/edit in probe RUN 1).
    for (let hop = 0; hop < 5; hop++) {
      await pace();
      const res = await fetchImpl(url, { headers: { cookie: [...jar.values()].join('; '), 'user-agent': UA, accept: 'text/html' }, redirect: 'manual' });
      absorb(jar, res);
      const loc = res.headers?.get?.('location');
      const body = await res.text();
      if (loc && res.status >= 300 && res.status < 400) { url = new URL(loc, url).href; continue; }
      if (res.status === 202) throw new GoodreadsLimit('Goodreads challenged the home page (HTTP 202, the WAF)');
      if (res.status !== 200) throw new Error(`Goodreads home page: HTTP ${res.status}`);
      const csrf = body.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i)?.[1]
        || body.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i)?.[1];
      if (!csrf) throw new Error('Goodreads home page: no csrf-token (layout changed?)');
      legacy = { jar, csrf };
      return legacy;
    }
    throw new Error('Goodreads home page: too many redirects');
  }
  return {
    get pagesUsed() { return pages; },
    get callsLeft() { return callBudget - calls; },
    get callsUsed() { return calls; },
    get pagesLeft() { return pageBudget - pages; },
    get postsLeft() { return progressBudget - posts; },
    get postsUsed() { return posts; },
    // The viewer's currently-reading sessions, with positions (RUN 7). Read
    // once a run; `fresh` re-reads, for after a book was shelved
    // currently-reading (it joins the list then). Posts update the cache.
    async readingSessions({ fresh = false } = {}) {
      if (sessionsCache && !fresh) return sessionsCache;
      await legacySession();
      await pace();
      const res = await fetchImpl(`${GOODREADS}/home/load_reading_sessions`, { headers: xhr() });
      absorb(legacy.jar, res);
      const text = await res.text();
      if (res.status === 202) throw new GoodreadsLimit('Goodreads challenged the reading-sessions read (HTTP 202, the WAF)');
      if (res.status === 401 || res.status === 403) throw new GoodreadsAuth(`Goodreads refused the reading-sessions read (HTTP ${res.status})`);
      if (res.status !== 200) throw new Error(`Goodreads reading sessions: HTTP ${res.status}`);
      try { sessionsCache = JSON.parse(text).readingSessions || []; } catch { throw new Error('Goodreads reading sessions: not JSON (signed out?)'); }
      return sessionsCache;
    },
    // One progress update; a feed post, so never retried here.
    async postProgress(legacyId, percent) {
      if (posts >= progressBudget) throw new GoodreadsLimit(`progress budget (${progressBudget}) spent`);
      await legacySession();
      await pace(false);
      posts++;
      const body = new URLSearchParams({ 'user_status[book_id]': String(legacyId), 'user_status[body]': '', 'user_status[percent]': String(percent) });
      const res = await fetchImpl(`${GOODREADS}/user_status.json`, {
        method: 'POST', redirect: 'manual',
        headers: { ...xhr(), 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: body.toString(),
      });
      absorb(legacy.jar, res);
      const text = await res.text();
      if (res.status === 202 || res.headers?.get?.('x-amzn-waf-action')) throw new GoodreadsLimit(`Goodreads challenged a progress post (HTTP ${res.status}, the WAF)`);
      if (res.status === 401 || res.status === 403 || res.status === 422) throw new GoodreadsAuth(`Goodreads refused a progress post (HTTP ${res.status}; signed out, or a stale csrf token)`);
      if (res.status !== 200) throw new Error(`Goodreads progress post: HTTP ${res.status}`);
      let j;
      try { j = JSON.parse(text); } catch { throw new Error('Goodreads progress post: not JSON'); }
      if (Number(j.currentPosition) !== Number(percent) || j.positionType !== 'percent') throw new Error(`Goodreads progress post answered ${JSON.stringify(j).slice(0, 120)}`);
      const cached = findSession(sessionsCache, legacyId);
      if (cached) Object.assign(cached, { positionType: 'percent', currentPosition: j.currentPosition, finalPosition: j.finalPosition });
      return j;
    },
    // `path` is /book/show/<id> or /book/isbn/<isbn>; redirects are followed.
    async page(path) {
      await pace();
      const res = await fetchImpl(GOODREADS + path, { headers: { cookie: bare, 'user-agent': UA, accept: 'text/html' }, redirect: 'follow' });
      const body = await res.text();
      if (res.status === 202) throw new GoodreadsLimit(`Goodreads challenged a page read (HTTP 202, the WAF) at page ${pages}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Goodreads ${path}: HTTP ${res.status}`);
      const parsed = parseBookPage(body);
      if (!parsed) throw new Error(`Goodreads ${path}: no page data (layout changed?)`);
      if (!parsed.signedIn || !parsed.jwt) throw new GoodreadsAuth('Goodreads says the cookie is not signed in');
      return parsed;
    },
    async mutate(jwt, query, input) {
      if (calls >= callBudget) throw new GoodreadsLimit(`API budget (${callBudget}) spent`);
      calls++;
      const res = await fetchImpl(APPSYNC_ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: jwt, 'user-agent': UA, origin: GOODREADS, referer: `${GOODREADS}/` },
        body: JSON.stringify({ query, variables: { input } }),
      });
      const text = await res.text();
      if (res.headers?.get?.('x-amzn-waf-action') || /WAFForbiddenException/.test(text)) throw new GoodreadsLimit(`the API's WAF refused call ${calls} (HTTP ${res.status})`);
      let body;
      try { body = JSON.parse(text); } catch { throw new Error(`Goodreads API HTTP ${res.status}, not JSON: ${text.slice(0, 200)}`); }
      if (body.errors?.length) throw new Error(`Goodreads API: ${body.errors.map(e => e.message).join(' | ').slice(0, 300)}`);
      if (!res.ok || !body.data) throw new Error(`Goodreads API HTTP ${res.status}: ${text.slice(0, 200)}`);
      return body.data;
    },
  };
}

// Goodreads id candidates for each book, from Hardcover: the user_book's
// edition mappings first (the Goodreads import left most books on the
// imported edition), then up to four book-level mappings (other editions),
// then the edition's ISBN.
export const CANDIDATES_QUERY = `query($ids: [Int!]) {
  user_books(where: {id: {_in: $ids}}) {
    id
    edition { isbn_13 isbn_10 book_mappings(where: {platform: {name: {_eq: "goodreads"}}}) { external_id } }
    book { book_mappings(where: {platform: {name: {_eq: "goodreads"}}}, limit: 4) { external_id } }
  }
}`;

export function candidatePaths(userBook) {
  const ids = [
    ...(userBook?.edition?.book_mappings || []).map(m => m.external_id),
    ...(userBook?.book?.book_mappings || []).map(m => m.external_id),
  ].filter(id => /^\d+$/.test(String(id)));
  const paths = [...new Set(ids.map(String))].map(id => `/book/show/${id}`);
  const isbn = userBook?.edition?.isbn_13 || userBook?.edition?.isbn_10;
  if (isbn) paths.push(`/book/isbn/${isbn}`);
  return paths.slice(0, MAX_CANDIDATES);
}

// Finds the page of the edition the manager shelved: the first candidate
// with a shelf, else the first that loads. That fallback is only safe for a
// book new since the baseline; sync-goodreads.mjs refuses it for any other.
export async function findEdition(client, paths) {
  let first = null;
  for (const p of paths) {
    const page = await client.page(p);
    if (!page?.kcaId) continue;
    if (page.shelf) return page;
    first ||= page;
  }
  return first;
}

// The writes a planned change still needs, given the edition's page.
export function writesNeeded(change, page) {
  const w = [];
  if (change.shelf && page.shelf !== change.shelf) w.push({ kind: 'shelf', query: SHELVE_MUTATION, input: { id: page.kcaId, shelfName: change.shelf } });
  if (change.rating != null && page.rating !== change.rating) w.push({ kind: 'rating', query: RATE_MUTATION, input: { id: page.kcaId, rating: change.rating } });
  return w;
}
