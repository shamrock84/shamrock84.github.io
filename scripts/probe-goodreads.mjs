// Asks Goodreads what a Hardcover → Goodreads write-back could use, signed
// in as the manager. The manager reads in Hardcover (myBooks), but friends
// follow along on Goodreads, so the idea is to replay each Hardcover change
// (shelf, rating, finish date) onto Goodreads. Goodreads has no API for
// this: it stopped issuing keys in 2020 and retired its shelf RSS in 2026
// (probe-books.mjs). What its own web app does instead, read from the
// public JS bundles of a book page (2026-12-15, logged out, from the sandbox):
//   - Book pages are Next.js. __NEXT_DATA__ carries props.pageProps.jwtToken
//     (null logged out) and authContextParams.signedIn. The Book object in
//     apolloState has legacyId (the /book/show/<n> number), id
//     ("kca://book/amzn1.gr.book.v1…"), viewerShelving (null logged out) and
//     reviewEditUrl (/review/edit/<legacyId>, the legacy form with dates).
//   - Shelving and rating go to AWS AppSync, the "Production" endpoint
//     below, with the page's jwtToken as the `authorization` header:
//       mutation ShelveBook($input: ShelveBookInput!)   input {id, shelfName}
//       mutation UnshelveBook($input: UnshelveBookInput!)
//       mutation RateBook($input: RateBookInput!)       input {id, rating}
//       mutation UnrateBook($input: UnrateBookInput!)
//     id is the kca://book id; shelfName is to-read, currently-reading or read.
//   - /book/isbn/<isbn> redirects to the book page. /search answered 202 with
//     an empty body (an AWS WAF challenge), so the join can't rely on search.
//
// This probe is READ-ONLY: GETs, GraphQL queries and introspection, never a
// mutation and never a form POST.
//
// Inputs (env):
//   GOODREADS_COOKIE  the whole Cookie header of a signed-in goodreads.com
//                     request, copied from the browser's developer tools.
//                     It is a login: anyone holding it can act as the
//                     account. Only cookie NAMES are ever printed.
//   HARDCOVER_TOKEN   optional; used to ask Hardcover for each book's
//                     Goodreads id (book_mappings) and ISBNs, the join.
//
// Output goes to the Actions log, which is public (the repository is
// public). It prints counts, field names, cookie names, and up to five
// sample books with their Hardcover and Goodreads shelf and rating. The
// library is already public on melbostads.com/mybooks.html.
//
// The questions it answers:
//   1. Does the cookie sign in? Which cookie names matter, does Goodreads
//      send any back (a renewing session), and when does the page's JWT expire?
//   2. Does that JWT authenticate AppSync directly, and which fields can a
//      sync read (shelf, rating, work, reading dates)?
//   3. How do Hardcover books find the Goodreads EDITION the manager shelved?
//   4. For a sample of books, what shelf and rating does Goodreads hold under
//      each candidate id, next to Hardcover's?
//   5. What does the legacy /review/edit form post (read dates live there,
//      not in the GraphQL inputs we know), and can a script reach it?
//   6. Can a script read the legacy shelf list?
//
// RUN 1 (2026-12-15):
//   - The cookie signs in (17 cookie names; the Amazon ones are at-main,
//     sess-at-main, session-token, x-main, ubid-main, session-id). Goodreads
//     sent back only jwt_token and _session_id2, so nothing shows whether
//     or when the long-lived Amazon cookies expire.
//   - The page's JWT lives FIVE MINUTES (iat → exp), so a sync fetches a
//     book page for a fresh one before writing (freshJwt).
//   - That JWT works against AppSync from Actions: getBookByLegacyId(228665)
//     returned viewerShelving { shelf { name: "read" } review { rating: 5 } }.
//     Introspection is cut down (no fields/inputFields on __Type, no
//     mutationType), so input shapes stay as read from the bundles.
//   - Hardcover keeps book_mappings for every edition on every platform
//     (12,206 Goodreads ones over 189 books); 188 books have one. The first
//     book-level mapping is an arbitrary edition: The Eye of the World
//     mapped to #12978748 ("no shelf") while the manager's shelving is on
//     #228665. Goodreads shelves per edition, so writing to the wrong one
//     would put a duplicate on the manager's shelves. Hardcover paused showed
//     up as Goodreads currently-reading (Goodreads has no paused shelf).
//   - /review/edit/228665 looped ("redirect count exceeded") and
//     /review/list/<id> answered 202 with 2KB, the AWS WAF challenge: the
//     legacy HTML side may be closed to a script.
//
// RUN 2 (same day, edition join, unpaced AppSync):
//   - Every user_book has an edition; its Goodreads mappings: exactly one
//     101, several 82, none 6 (1 has an ISBN, 4 only a book-level mapping,
//     1 nothing). "Several" is real: The Hitchhiker's Guide's edition maps
//     to #46202170 (no shelf) and #43523593 (read, 4★), same work. So the
//     shelved edition has to be FOUND by asking Goodreads about each
//     candidate, then remembered.
//   - Shelving has createdAt/updatedAt (epoch ms). ReadingSession needs
//     readingSessions(limit:) and has none of 19 guessed date names (RUN 3).
//   - /review/edit/<id> answers 200 after one same-URL 302 that sets a
//     cookie. Its reading dates are a client-rendered ReadingSessionManager
//     with no form fields, authenticity_token or csrf meta in the HTML
//     (RUN 3), so dates are written by a call this probe hasn't seen.
// RUN 3 (AppSync paced 4s apart, Origin/Referer set):
//   - The SEVENTH AppSync call was refused, exactly as unpaced in RUN 2:
//     HTTP 202, x-amzn-waf-action=challenge, errorType WAFForbiddenException.
//     The AWS WAF in front of AppSync lets about six calls through without
//     the token its JavaScript challenge issues, whatever the pacing. Each
//     run (a fresh runner IP) got six again.
//   - Book pages on www.goodreads.com were not challenged (a few per run);
//     /review/list still was (202).
//
// RUNs 4–6 (2026-12-16, PROBE_PART=progress: GETs only, no API calls):
//   - Progress is NOT on the new GraphQL side (no progress-shaped operation
//     in 58 scripts; reads include getBookForShelvedOther, which may find
//     the shelved edition of a work, untried). It is the legacy home page's
//     CurrentlyReading component (Reflux store, jQuery `$j.post`):
//       onUpdateProgress: POST /user_status.json, form-encoded
//         user_status[book_id] = the legacy book id
//         user_status[body]    = the optional update text
//         user_status[<positionType>] = currentPosition, positionType being
//           the "%"/"#" toggle (presumably `percent` / `page`; unconfirmed)
//       loadReadingSessions: GET /home/load_reading_sessions → {readingSessions,
//         allReadingSessionsCount}, each with currentPosition/finalPosition
//         and userStatusUrl (/user_status/show/<id>).
//   - The signed-in home page answered 200 (not challenged) with a
//     csrf-token meta and authenticity_token; jQuery on Rails pages normally
//     sends the meta as X-CSRF-Token, so a script would too. /user_status/list
//     was challenged (202), so whether POST /user_status.json is challenged
//     is unknown until a write is tried.
//
// RUN 7 (2026-12-16, PROBE_PART=progress-write, the manager's go-ahead): ONE
// progress update, East of Eden (#4406) at 6%.
//   - POST /user_status.json, form-encoded user_status[book_id]=4406,
//     user_status[body]='', user_status[percent]=6, with the home page's
//     csrf-token meta as X-CSRF-Token, X-Requested-With and the cookies the
//     home page set: HTTP 200 JSON {updatedAt, finalPosition: 100,
//     currentPosition: 6, positionType: "percent"}. No WAF challenge.
//     So `percent` is the field name; `page` is presumably the other.
//   - /home/load_reading_sessions (XHR headers): 200 JSON, 4 sessions, each
//     {sessionId, positionType, currentPosition, finalPosition,
//     userStatusUrl, book, …}. #4406 read "0 of 601, page" before and
//     "6 of 100, percent, /user_status/show/1380703411" after: the update
//     landed and is a status a friend's feed can show.
//
// Cookie lifetime (read by the manager in the browser, 2026-12-15): the
// at-main cookie in the copied GOODREADS_COOKIE expires in December 2027.
// Goodreads never re-sets it (RUN 1), so expect a new cookie by then, or
// sooner if the session is ended (signing out in that browser, a password
// change, "sign out everywhere", an Amazon security check).

// Requests: about a dozen to Goodreads, paced 1.5s apart, and two or three
// to Hardcover.

const GR = 'https://www.goodreads.com';
const APPSYNC = 'https://kxbwmqov6jgg3daaamb744ycu4.appsync-api.us-east-1.amazonaws.com/graphql';
const HARDCOVER = 'https://api.hardcover.app/v1/graphql';
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const SAMPLE_BOOKS = 5;

// A "Cookie: " prefix, quotes or a trailing newline from a copy-paste are
// tolerated.
const cookie = (process.env.GOODREADS_COOKIE || '').trim().replace(/^cookie:\s*/i, '').replace(/^["']|["']$/g, '');
const hcToken = (process.env.HARDCOVER_TOKEN || '').trim().replace(/^Bearer\s+/i, '');

// PROBE_PART=progress runs only section 7 (after the sign-in check), and
// makes no AppSync call, so the WAF's six stay unspent.
const PART = (process.env.PROBE_PART || 'all').trim();
// PROBE_PART=progress-write is the one part that WRITES: a single progress
// update (section 8), posted to the manager's Goodreads feed like one made
// by hand. Its book and percent come from these, and it is never retried.
const WRITE_BOOK = (process.env.PROGRESS_BOOK || '').trim();
const WRITE_PERCENT = (process.env.PROGRESS_PERCENT || '').trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastGr = 0;
async function grGet(path) {
  const wait = lastGr + 1500 - Date.now();
  if (wait > 0) await sleep(wait);
  lastGr = Date.now();
  try {
    const res = await fetch(path.startsWith('http') ? path : GR + path, {
      headers: { cookie, 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
    });
    return { res, body: await res.text() };
  } catch (err) {
    return { error: err.cause?.message || err.message };
  }
}

const describe = r => r.error ? `transport: ${r.error}`
  : `HTTP ${r.res.status} ${r.res.url.replace(GR, '')} (${r.body.length} bytes)${r.res.status === 202 && !r.body ? ' — empty 202: AWS WAF challenge' : ''}`;

function nextData(html) {
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

function jwtSummary(t) {
  const parts = String(t).split('.');
  if (parts.length !== 3) return `not a JWT (${String(t).length} chars)`;
  try {
    const p = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const when = s => typeof s === 'number' ? new Date(s * 1000).toISOString() : '-';
    const life = p.exp && p.iat ? ` (lifetime ${Math.round((p.exp - p.iat) / 60)} min)` : '';
    return `JWT, issued ${when(p.iat)}, expires ${when(p.exp)}${life}; claims: ${Object.keys(p).join(', ')}`;
  } catch {
    return 'JWT with unreadable payload';
  }
}

// The Book object of a page's apolloState, and the objects it points at.
function pageBook(nd) {
  const ap = nd?.props?.pageProps?.apolloState || {};
  const book = Object.entries(ap).find(([k, v]) => k.startsWith('Book:') && v?.viewerShelving !== undefined && v?.legacyId)?.[1]
    || Object.entries(ap).find(([k]) => k.startsWith('Book:'))?.[1];
  const deref = v => (v && typeof v === 'object' && v.__ref ? ap[v.__ref] : v);
  return { ap, book, deref };
}

// RUN 2: back-to-back calls were refused after about seven with HTTP 202
// and "403 Forbidden", which looks like the AWS WAF in front of AppSync
// (the bundles name a WAF challenge script). Calls are now paced, carry the
// page's Origin/Referer like the browser's do, and the first refusal's
// status, WAF headers and body are printed, with the call count reached.
const APPSYNC_GAP_MS = 4000;
let appsyncCalls = 0, appsyncOk = 0, lastAppsync = 0, refusalShown = false;
async function appsync(jwt, query, variables = {}) {
  const wait = lastAppsync + APPSYNC_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastAppsync = Date.now();
  appsyncCalls++;
  try {
    const res = await fetch(APPSYNC, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: jwt, 'user-agent': UA, origin: GR, referer: `${GR}/` },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
    if (res.status === 200) appsyncOk++;
    else if (!refusalShown) {
      refusalShown = true;
      const hdrs = [...res.headers.entries()].filter(([k]) => /waf|amzn|x-cache|retry|rate/i.test(k)).map(([k, v]) => `${k}=${v.slice(0, 60)}`);
      console.log(`   [first AppSync refusal at call ${appsyncCalls}, after ${appsyncOk} OK, ${APPSYNC_GAP_MS / 1000}s apart: HTTP ${res.status}; ${hdrs.join(', ') || 'no WAF headers'}; body ${JSON.stringify(text.slice(0, 200))}]`);
    }
    try { return { status: res.status, ...JSON.parse(text) }; } catch { return { status: res.status, nonJson: text.slice(0, 300) }; }
  } catch (err) {
    return { transport: err.cause?.message || err.message };
  }
}
const gqlErr = r => r.transport ? `transport: ${r.transport}` : r.nonJson ? `HTTP ${r.status}, not JSON: ${r.nonJson}`
  : r.errors ? `HTTP ${r.status}: ${r.errors.map(e => e.message).join(' | ').slice(0, 400)}` : !r.data ? `HTTP ${r.status}, no data` : null;

async function hardcover(query, variables = {}) {
  await sleep(1100); // Hardcover allows 60/min with a burst of 10 (probe-hardcover.mjs).
  try {
    const res = await fetch(HARDCOVER, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${hcToken}`, 'user-agent': 'personal-site-probe/1.0' },
      body: JSON.stringify({ query, variables }),
    });
    return { status: res.status, ...(await res.json()) };
  } catch (err) {
    return { transport: err.cause?.message || err.message };
  }
}

// The page's JWT lives five minutes (RUN 1); a fresh book page issues a new
// one, so anything that talks to AppSync asks for it through here.
let jwtState = { token: null, at: 0 };
async function freshJwt() {
  if (jwtState.token && Date.now() - jwtState.at < 4 * 60 * 1000) return jwtState.token;
  const r = await grGet('/book/show/228665');
  const token = r.error ? null : nextData(r.body)?.props?.pageProps?.jwtToken;
  jwtState = { token, at: Date.now() };
  return token;
}

// ---------- 3. The join, from Hardcover ----------
// Hardcover keeps a book_mapping for EVERY Goodreads edition of a book
// (RUN 1: 12,206 Goodreads mappings over 189 books), and Goodreads shelves
// per edition: RUN 1's samples used the first book-level mapping and found
// "no shelf" on books the manager had shelved under another edition. The
// Goodreads import should have left each user_book on the imported
// edition, so the edition's own Goodreads mapping is tried first.
// Returns [{ title, status, rating, editionGr, bookGr, isbns }] or null.
async function hardcoverJoin() {
  console.log('\n=== 3. Hardcover → Goodreads join');
  if (!hcToken) { console.log('HARDCOVER_TOKEN not set; skipped, and 4 with it.'); return null; }
  const me = await hardcover('{ me { id } }');
  const uid = (Array.isArray(me.data?.me) ? me.data.me[0] : me.data?.me)?.id;
  if (!uid) { console.log(`me: ${gqlErr(me) || 'no id'}`); return null; }
  const r = await hardcover(`query($u: Int!) { user_books(where: {user_id: {_eq: $u}, privacy_setting_id: {_eq: 1}}, limit: 1000, order_by: {id: asc}) {
    status_id rating
    edition { id isbn_13 isbn_10 book_mappings(where: {platform: {name: {_eq: "goodreads"}}}) { external_id } }
    book { title book_mappings(where: {platform: {name: {_eq: "goodreads"}}}, limit: 1) { external_id } }
  } }`, { u: uid });
  if (gqlErr(r)) { console.log(`library query: ${gqlErr(r)}`); return null; }
  const status = { 1: 'to-read', 2: 'currently-reading', 3: 'read', 4: 'paused', 5: 'dnf' };
  const rows = r.data.user_books.map(ub => ({
    title: ub.book?.title,
    status: status[ub.status_id] || ub.status_id,
    rating: ub.rating,
    hasEdition: !!ub.edition?.id,
    editionGr: (ub.edition?.book_mappings || []).map(m => m.external_id),
    bookGr: ub.book?.book_mappings?.[0]?.external_id || null,
    isbns: [ub.edition?.isbn_13, ub.edition?.isbn_10].filter(Boolean),
  }));
  const n = f => rows.filter(f).length;
  console.log(`library: ${rows.length} public books; with an edition set: ${n(b => b.hasEdition)}`);
  console.log(`  edition has exactly one Goodreads mapping: ${n(b => b.editionGr.length === 1)}; several: ${n(b => b.editionGr.length > 1)}; none: ${n(b => !b.editionGr.length)}`);
  console.log(`  of those with none: ISBN on the edition ${n(b => !b.editionGr.length && b.isbns.length)}, book-level mapping only ${n(b => !b.editionGr.length && !b.isbns.length && b.bookGr)}, nothing ${n(b => !b.editionGr.length && !b.isbns.length && !b.bookGr)}`);
  return rows;
}

async function main() {
  console.log('######## Goodreads (signed in) ########');
  if (!cookie) { console.log('GOODREADS_COOKIE not set; nothing to probe.'); return; }

  // ---------- 1. Session ----------
  console.log('\n=== 1. Session');
  const names = cookie.split(';').map(c => c.split('=')[0].trim()).filter(Boolean);
  console.log(`cookie names (${names.length}): ${names.join(', ')}`);
  const page = await grGet('/book/show/228665');
  console.log(`book page: ${describe(page)}`);
  if (page.error) return;
  const setCookies = page.res.headers.getSetCookie?.() || [];
  console.log(`Set-Cookie back: ${setCookies.map(c => {
    const [nv, ...attrs] = c.split(';');
    const exp = attrs.find(a => /expires=|max-age=/i.test(a))?.trim() || 'session';
    return `${nv.split('=')[0]} (${exp})`;
  }).join(', ') || '(none)'}`);
  const nd = nextData(page.body);
  const pp = nd?.props?.pageProps || {};
  console.log(`signedIn: ${pp.authContextParams?.signedIn}; customerId present: ${!!pp.authContextParams?.customerId}; legacyCustomerId present: ${!!pp.authContextParams?.legacyCustomerId}; dataSource: ${pp.dataSource}`);
  const jwt = pp.jwtToken;
  console.log(`jwtToken: ${jwt ? jwtSummary(jwt) : 'none (not signed in)'}`);
  if (!pp.authContextParams?.signedIn || !jwt) {
    console.log('Not signed in: the cookie is missing, expired or incomplete. Copy the whole Cookie header again from a signed-in page.');
    return;
  }
  const userId = pp.authContextParams.legacyCustomerId;
  jwtState = { token: jwt, at: Date.now() };
  if (PART === 'progress') { await progressProbe(); return; }
  if (PART === 'progress-write') { await progressWrite(); return; }

  const { book, deref } = pageBook(nd);
  const shelving = deref(book?.viewerShelving);
  console.log(`page Book keys: ${Object.keys(book || {}).join(', ')}`);
  console.log(`viewerShelving on The Eye of the World: ${shelving ? JSON.stringify(shelving).slice(0, 600) : String(book?.viewerShelving)}`);

  // ---------- 2. AppSync with the JWT ----------
  console.log('\n=== 2. AppSync');
  // RUN 1: introspection is cut down (no kind/fields/inputFields on __Type,
  // no mutationType on __Schema), so field names are learned by asking for
  // them: AppSync's validation error names each undefined field.
  const tries = [
    ['shelving + review', 'viewerShelving { id shelf { name } review { id rating preciseRating updatedAt } }'],
    ['work', 'work { id legacyId }'],
    // RUN 2: readingSessions needs a `limit` argument, and ReadingSession
    // has no startedAt/finishedAt. One query asks for many candidate names;
    // every name NOT listed as undefined in the error exists.
    ['readingSessions fields', 'viewerShelving { readingSessions(limit: 5) { id __typename start end startDate endDate startedOn finishedOn dateStarted dateFinished readAt startedAt_ finishedAt_ startTime endTime started finished createdAt updatedAt progress currentPosition } }'],
  ];
  for (const [label, sel] of tries) {
    const ask = q => appsync(jwtState.token, `query($id: Int!) { getBookByLegacyId(legacyId: $id) { ${q} } }`, { id: 228665 });
    await freshJwt();
    let r = await ask(sel);
    // Only FieldUndefined errors: drop those names and ask again, so the
    // second answer shows the fields that exist, with their values.
    const undef = (r.errors || []).map(e => e.message.match(/Field '(\w+)' in type '\w+' is undefined/)?.[1]);
    if (undef.length && undef.every(Boolean)) {
      console.log(`${label}: undefined ${undef.join(', ')}`);
      const kept = sel.replace(new RegExp(`\\b(${undef.join('|')})\\b(?!\\()`, 'g'), '');
      r = await ask(kept);
    }
    console.log(`${label}: ${gqlErr(r) || JSON.stringify(r.data.getBookByLegacyId).slice(0, 500)}`);
  }

  // ---------- 3. Join ----------
  const rows = await hardcoverJoin();

  // ---------- 4. Samples ----------
  // Through AppSync, not book pages: one query per candidate id, and the
  // work id says whether two editions are the same book.
  console.log('\n=== 4. Samples (Hardcover vs Goodreads, by candidate id)');
  const bookQ = 'query($id: Int!) { getBookByLegacyId(legacyId: $id) { legacyId title work { id } viewerShelving { shelf { name } review { rating } } } }';
  const look = async id => {
    const q = await appsync(await freshJwt(), bookQ, { id: Number(id) });
    const g = q.data?.getBookByLegacyId;
    return gqlErr(q) || (!g ? 'not found' : `#${g.legacyId} work ${String(g.work?.id).slice(-8)}: shelf ${g.viewerShelving?.shelf?.name ?? '(none)'}, rating ${g.viewerShelving?.review?.rating || '-'}`);
  };
  const picks = [];
  if (rows) {
    // The Eye of the World first (RUN 1's known edition, #228665), then one per status.
    const eye = rows.find(b => /^The Eye of the World$/.test(b.title));
    if (eye) picks.push(eye);
    for (const s of ['read', 'currently-reading', 'to-read', 'paused', 'dnf']) {
      for (const b of rows.filter(x => x.status === s && !picks.includes(x)).slice(0, 2)) picks.push(b);
    }
  }
  let agree = 0;
  for (const b of picks.slice(0, 11)) {
    console.log(`"${b.title}": Hardcover ${b.status}${b.rating ? `, ${b.rating}★` : ''}`);
    for (const id of b.editionGr.slice(0, 2)) {
      const out = await look(id);
      if (/shelf (?!\(none\))/.test(out)) agree++;
      console.log(`   edition mapping ${out}`);
    }
    if (b.bookGr && !b.editionGr.includes(b.bookGr)) console.log(`   book mapping    ${await look(b.bookGr)}`);
    if (!b.editionGr.length && b.isbns[0]) {
      const r = await grGet(`/book/isbn/${b.isbns[0]}`);
      const id = r.error ? null : r.res.url.match(/book\/show\/(\d+)/)?.[1];
      console.log(`   ISBN → ${id ? await look(id) : describe(r)}`);
    }
  }
  console.log(`edition mappings that found a shelf: ${agree}; AppSync calls so far ${appsyncCalls}, OK ${appsyncOk}`);

  // ---------- 5. The legacy edit form ----------
  // RUN 1: "redirect count exceeded" following redirects with a fixed cookie.
  // Walk them by hand, keeping cookies Goodreads sets, and print each hop.
  console.log('\n=== 5. /review/edit form (read dates)');
  const jar = new Map(cookie.split(';').map(c => c.trim()).filter(Boolean).map(c => [c.split('=')[0], c]));
  let url = `${GR}/review/edit/228665`;
  for (let hop = 0; hop < 8; hop++) {
    await sleep(1500);
    let res;
    try {
      res = await fetch(url, { headers: { cookie: [...jar.values()].join('; '), 'user-agent': UA, accept: 'text/html' }, redirect: 'manual' });
    } catch (err) { console.log(`transport: ${err.cause?.message || err.message}`); break; }
    for (const sc of res.headers.getSetCookie?.() || []) { const nv = sc.split(';')[0]; jar.set(nv.split('=')[0], nv); }
    const loc = res.headers.get('location');
    const body = await res.text();
    console.log(`hop ${hop}: HTTP ${res.status} ${new URL(url).pathname}${loc ? ` → ${new URL(loc, url).host}${new URL(loc, url).pathname}` : ''} (${body.length} bytes)`);
    if (!loc) {
      // RUN 2 found the page (200, 142KB) but only two forms with two
      // fields: its attributes are likely single-quoted, or its forms
      // nested. So list every <form> tag and every named field on the page.
      const attr = (tag, n) => tag.match(new RegExp(`\\b${n}\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1] || '';
      const formTags = [...body.matchAll(/<form\b[^>]*>/gi)].map(m => m[0]);
      for (const t of formTags) console.log(`form ${attr(t, 'method') || 'get'} ${attr(t, 'action').replace(GR, '').split('?')[0] || '(no action)'} id=${attr(t, 'id') || '-'}`);
      const fields = [...body.matchAll(/<(input|select|textarea)\b[^>]*>/gi)].map(m => `${attr(m[0], 'name')}${m[1] === 'select' ? '(select)' : attr(m[0], 'type') === 'hidden' ? '(hidden)' : ''}`).filter(f => f && !f.startsWith('('));
      console.log(`named fields: ${[...new Set(fields)].join(', ')}`);
      const dateish = [...new Set([...body.matchAll(/(read_at|started_at|date_read|readingSession|reading_session)[\w\]\[]*/gi)].map(m => m[0]))];
      console.log(`date-ish names anywhere: ${dateish.slice(0, 20).join(', ') || '(none)'}`);
      console.log(`authenticity_token: ${/authenticity_token/.test(body)}; csrf meta: ${/<meta[^>]+csrf-token/i.test(body)}; WAF challenge: ${res.status === 202 && body.length < 5000}`);
      break;
    }
    url = new URL(loc, url).href;
  }

  // ---------- 6. Shelf counts ----------
  // RUN 1: 202 with a 2KB body, the WAF challenge; legacy list pages are
  // closed to a script. Kept to see whether that holds.
  console.log('\n=== 6. Goodreads shelf counts');
  if (!userId) { console.log('no legacyCustomerId; skipped.'); return; }
  const list = await grGet(`/review/list/${userId}?shelf=read`);
  console.log(describe(list));
}

// ---------- 7. Progress updates ----------
// Hardcover progress (East of Eden at 6%, 2026-12-16) isn't replayed: no
// call for it had been seen. The book-page bundles (RUN 1) hold only
// shelve/rate. Goodreads shows "Update progress" on the signed-in home page
// and for a currently-reading book, so this reads those pages (and the
// review-edit page) signed in, lists their forms, and scans every script
// they load for progress-shaped calls: GraphQL documents, REST paths and
// function names. GETs only; scripts are fetched without the cookie.
const PROGRESS_BOOK = '4406'; // East of Eden, currently-reading, gr in the state file
const PROGRESS_PAGES = ['/', `/book/show/${PROGRESS_BOOK}`, `/review/edit/${PROGRESS_BOOK}`, '/user_status/list'];
const MAX_SCRIPTS = 80;

// Like section 5: redirects walked by hand, keeping cookies Goodreads sets
// (a plain follow looped on /review/edit in RUN 1).
const newJar = () => new Map(cookie.split(';').map(c => c.trim()).filter(Boolean).map(c => [c.split('=')[0], c]));
// `jar` is updated in place, so a caller can keep the session the page set
// (section 8: Rails ties the csrf token to that session).
async function getWithJar(path, jar = newJar()) {
  let url = GR + path;
  for (let hop = 0; hop < 6; hop++) {
    const wait = lastGr + 1500 - Date.now();
    if (wait > 0) await sleep(wait);
    lastGr = Date.now();
    let res;
    try {
      res = await fetch(url, { headers: { cookie: [...jar.values()].join('; '), 'user-agent': UA, accept: 'text/html' }, redirect: 'manual' });
    } catch (err) { return { error: err.cause?.message || err.message }; }
    for (const sc of res.headers.getSetCookie?.() || []) { const nv = sc.split(';')[0]; jar.set(nv.split('=')[0], nv); }
    const loc = res.headers.get('location');
    const body = await res.text();
    if (!loc) return { status: res.status, url, body, hops: hop };
    url = new URL(loc, url).href;
  }
  return { error: 'too many redirects' };
}

const PROGRESS_WORDS = /progress|user_status|userstatus|reading_?session|currently.?reading|percent|page_?number/i;
function scanText(text, found) {
  for (const m of text.matchAll(/(mutation|query)\s+(\w+)\s*\(([^)]{0,200})\)/g)) {
    if (PROGRESS_WORDS.test(m[2]) || PROGRESS_WORDS.test(m[3])) {
      const at = m.index;
      found.docs.set(m[2], text.slice(at, at + 600).replace(/\s+/g, ' '));
    } else found.otherOps.add(m[2]);
  }
  for (const m of text.matchAll(/["'`](\/[\w\/.-]*(?:user_status|progress|reading_session|readingsession)[\w\/.-]*)["'`]/gi)) found.paths.add(m[1]);
  for (const m of text.matchAll(/\b((?:update|set|create|post|save|submit|add)\w*(?:Progress|UserStatus|ReadingSession|Status)\w*)\b/g)) found.names.add(m[1]);
  for (const m of text.matchAll(/user_status\[(\w+)\]/g)) found.fields.add(`user_status[${m[1]}]`);
  // RUN 4: the home page's CurrentlyReading component has updateReadingProgress
  // and the scripts name /user_status.json. Show the code around each, once,
  // so the request's method, fields and token handling can be read.
  // RUN 5: the handler is the reading-sessions store's onUpdateProgress;
  // also every URL the legacy scripts post or put to ($j is jQuery).
  for (const m of text.matchAll(/\$j\.(post|ajax|put|get)\(\s*["']([^"']+)["']/g)) found.calls.add(`${m[1]} ${m[2]}`);
  for (const m of text.matchAll(/onUpdateProgress\s*:\s*function/g)) {
    if (!found.context.has('onUpdateProgress')) found.context.set('onUpdateProgress', text.slice(m.index, m.index + 1800).replace(/\s+/g, ' '));
  }
  for (const key of ['/user_status.json', 'updateReadingProgress', 'updateProgress', '/home/load_reading_sessions']) {
    if (found.context.has(key)) continue;
    let at = text.indexOf(key);
    // Skip CSS class names (updateReadingProgress__headerInput) for the
    // function: the first occurrence not followed by "__".
    while (at >= 0 && text.startsWith('__', at + key.length)) at = text.indexOf(key, at + 1);
    if (at >= 0 && !/^\s*<|<html/i.test(text.slice(0, 200))) found.context.set(key, text.slice(Math.max(0, at - 500), at + 900).replace(/\s+/g, ' '));
  }
}

async function progressProbe() {
  console.log('\n=== 7. Progress updates');
  const attr = (tag, n) => tag.match(new RegExp(`\\b${n}\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1] || '';
  const scripts = new Map(); // src → first page that loaded it
  const found = { docs: new Map(), otherOps: new Set(), paths: new Set(), names: new Set(), fields: new Set(), context: new Map(), calls: new Set() };
  for (const path of PROGRESS_PAGES) {
    const r = await getWithJar(path);
    if (r.error) { console.log(`${path}: ${r.error}`); continue; }
    console.log(`\n${path}: HTTP ${r.status} after ${r.hops} redirect(s), ${r.body.length} bytes${r.status === 202 && r.body.length < 5000 ? ' — WAF challenge' : ''}`);
    if (r.status !== 200) continue;
    const forms = [...r.body.matchAll(/<form\b[^>]*>/gi)].map(m => m[0]);
    for (const t of forms) {
      const action = attr(t, 'action').replace(GR, '').split('?')[0];
      if (action === '/search') continue;
      console.log(`  form ${attr(t, 'method') || 'get'} ${action || '(no action)'} id=${attr(t, 'id') || '-'} class=${attr(t, 'class').slice(0, 40) || '-'}`);
    }
    const fields = [...r.body.matchAll(/<(input|select|textarea)\b[^>]*>/gi)].map(m => attr(m[0], 'name')).filter(n => n && PROGRESS_WORDS.test(n));
    console.log(`  progress-named fields: ${[...new Set(fields)].join(', ') || '(none)'}`);
    console.log(`  "Update progress" text: ${/update progress/i.test(r.body)}; csrf-token meta: ${/<meta[^>]+csrf-token/i.test(r.body)}; authenticity_token: ${/authenticity_token/.test(r.body)}`);
    const components = [...new Set([...r.body.matchAll(/data-react-class=["']([^"']+)["']/g)].map(m => m[1]))];
    if (components.length) console.log(`  react components: ${components.join(', ').slice(0, 600)}`);
    const snippets = [...new Set([...r.body.matchAll(/.{0,60}(?:user_status|updateProgress|UpdateProgress|readingProgress|ReadingProgress).{0,60}/g)].map(m => m[0].replace(/\s+/g, ' ')))];
    for (const sn of snippets.slice(0, 8)) console.log(`  … ${sn}`);
    scanText(r.body, found);
    for (const m of r.body.matchAll(/<script\b[^>]*\bsrc=["']([^"']+)["']/gi)) {
      const src = new URL(m[1].replace(/&amp;/g, '&'), GR + path).href;
      if (/doubleclick|amazon-adsystem|googletag|google-analytics|googlesyndication|quantserve|scorecardresearch|awswaf|cloudfront\.net\/.*(ads|analytics)/i.test(src)) continue;
      if (!scripts.has(src)) scripts.set(src, path);
    }
  }
  const list = [...scripts.keys()].slice(0, MAX_SCRIPTS);
  console.log(`\nscripts: ${scripts.size} distinct (${list.length} scanned); hosts: ${[...new Set([...scripts.keys()].map(u => new URL(u).host))].join(', ')}`);
  let bytes = 0, failed = 0;
  for (const src of list) {
    try {
      const res = await fetch(src, { headers: { 'user-agent': UA } });
      const text = await res.text();
      if (!res.ok) { failed++; continue; }
      bytes += text.length;
      const before = found.docs.size + found.paths.size + found.names.size;
      scanText(text, found);
      if (found.docs.size + found.paths.size + found.names.size > before) console.log(`  hits in ${new URL(src).pathname.split('/').pop()} (from ${scripts.get(src)})`);
    } catch { failed++; }
  }
  console.log(`scanned ${Math.round(bytes / 1024)}KB of script; ${failed} failed`);
  console.log(`\nprogress-shaped GraphQL documents (${found.docs.size}):`);
  for (const [name, doc] of found.docs) console.log(`  ${name}: ${doc}`);
  console.log(`other GraphQL operations: ${[...found.otherOps].join(', ') || '(none)'}`);
  console.log(`progress-shaped paths: ${[...found.paths].join(', ') || '(none)'}`);
  console.log(`progress-shaped function names: ${[...found.names].slice(0, 40).join(', ') || '(none)'}`);
  console.log(`user_status form fields: ${[...found.fields].join(', ') || '(none)'}`);
  console.log(`legacy jQuery calls: ${[...found.calls].join(', ') || '(none)'}`);
  for (const [key, ctx] of found.context) console.log(`\ncode around ${key}:\n  ${ctx}`);
  // The CurrentlyReading props on the home page: what a sync could read.
  const home = await getWithJar('/');
  const props = home.body?.match(/data-react-class=["']ReactComponents\.CurrentlyReading["'][^>]*data-react-props=["']([^"']+)["']/)?.[1];
  if (props) {
    try {
      const json = JSON.parse(props.replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
      const shape = v => Array.isArray(v) ? [v.length ? shape(v[0]) : '[]'] : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typeof x === 'object' ? shape(x) : typeof x])) : typeof v;
      console.log(`\nCurrentlyReading props shape: ${JSON.stringify(shape(json)).slice(0, 1500)}`);
    } catch (e) { console.log(`CurrentlyReading props unreadable: ${e.message}`); }
  } else console.log('\nCurrentlyReading props not found on the home page.');
}

// ---------- 8. One progress update (WRITES) ----------
// The call section 7 found: the home page's CurrentlyReading store posts
// POST /user_status.json, form-encoded, user_status[book_id],
// user_status[body] and user_status[<positionType>]. This sends it once,
// as jQuery on a Rails page would: the csrf-token meta as X-CSRF-Token,
// X-Requested-With, the session cookies. Before and after, it reads
// /home/load_reading_sessions for the book's position. Never retried: a
// second post would be a second feed update.
function xhrHeaders(jar, csrf) {
  return {
    cookie: [...jar.values()].join('; '), 'user-agent': UA, accept: 'application/json, text/javascript, */*; q=0.01',
    'x-requested-with': 'XMLHttpRequest', origin: GR, referer: `${GR}/`, ...(csrf ? { 'x-csrf-token': csrf } : {}),
  };
}
function absorb(jar, res) {
  for (const sc of res.headers.getSetCookie?.() || []) { const nv = sc.split(';')[0]; jar.set(nv.split('=')[0], nv); }
}
const wafHeaders = res => [...res.headers.entries()].filter(([k]) => /waf|amzn|retry/i.test(k)).map(([k, v]) => `${k}=${v.slice(0, 60)}`).join(', ') || 'none';

async function readSession(jar, csrf, bookId) {
  await sleep(1500);
  const res = await fetch(`${GR}/home/load_reading_sessions`, { headers: xhrHeaders(jar, csrf) });
  absorb(jar, res);
  const text = await res.text();
  if (res.status !== 200) return `HTTP ${res.status} (WAF headers: ${wafHeaders(res)}; ${text.length} bytes)`;
  let j;
  try { j = JSON.parse(text); } catch { return `HTTP 200, not JSON (${text.slice(0, 120)})`; }
  const sessions = j.readingSessions || [];
  const keys = sessions[0] ? Object.keys(sessions[0]).join(', ') : '-';
  const mine = sessions.find(x => String(x.book?.bookId ?? x.bookId ?? '') === bookId);
  const pos = mine ? `currentPosition ${mine.currentPosition} of ${mine.finalPosition}, positionType ${mine.positionType ?? '-'}, userStatusUrl ${mine.userStatusUrl ?? '-'}` : 'book not among them';
  return `${sessions.length} of ${j.allReadingSessionsCount} sessions (keys: ${keys}); #${bookId}: ${pos}`;
}

async function progressWrite() {
  console.log('\n=== 8. One progress update (writes)');
  if (!/^\d+$/.test(WRITE_BOOK) || !/^\d+$/.test(WRITE_PERCENT) || Number(WRITE_PERCENT) > 100) {
    console.log(`PROGRESS_BOOK (${JSON.stringify(WRITE_BOOK)}) and PROGRESS_PERCENT (${JSON.stringify(WRITE_PERCENT)}) must be a book number and 0–100; nothing sent.`);
    return;
  }
  const jar = newJar();
  const home = await getWithJar('/', jar);
  if (home.error || home.status !== 200) { console.log(`home page: ${home.error || `HTTP ${home.status}`}; nothing sent.`); return; }
  const csrf = home.body.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)["']/i)?.[1]
    || home.body.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']csrf-token["']/i)?.[1];
  console.log(`home page: HTTP 200; csrf-token meta ${csrf ? `found (${csrf.length} chars)` : 'MISSING'}`);
  if (!csrf) { console.log('nothing sent.'); return; }

  console.log(`before: ${await readSession(jar, csrf, WRITE_BOOK)}`);

  await sleep(1500);
  const form = new URLSearchParams({ 'user_status[book_id]': WRITE_BOOK, 'user_status[body]': '', 'user_status[percent]': WRITE_PERCENT });
  let res;
  try {
    res = await fetch(`${GR}/user_status.json`, {
      method: 'POST',
      headers: { ...xhrHeaders(jar, csrf), 'content-type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body: form.toString(),
      redirect: 'manual',
    });
  } catch (err) {
    console.log(`POST /user_status.json: transport error (${err.cause?.message || err.message}). Not retried: it may or may not have posted.`);
    return;
  }
  absorb(jar, res);
  const text = await res.text();
  console.log(`POST /user_status.json (book ${WRITE_BOOK}, percent ${WRITE_PERCENT}): HTTP ${res.status}; content-type ${res.headers.get('content-type')}; WAF headers: ${wafHeaders(res)}${res.headers.get('location') ? `; location ${new URL(res.headers.get('location'), GR).pathname}` : ''}`);
  try {
    const j = JSON.parse(text);
    const pick = ['id', 'sessionId', 'currentPosition', 'finalPosition', 'positionType', 'percent', 'page', 'userStatusUrl', 'createdAt', 'errors', 'error'];
    console.log(`  response keys: ${Object.keys(j).join(', ')}`);
    console.log(`  response: ${JSON.stringify(Object.fromEntries(pick.filter(k => k in j).map(k => [k, j[k]])))}`);
  } catch {
    console.log(`  response (not JSON, ${text.length} bytes): ${JSON.stringify(text.slice(0, 200))}`);
  }
  console.log(`after: ${await readSession(jar, csrf, WRITE_BOOK)}`);
}

await main();
