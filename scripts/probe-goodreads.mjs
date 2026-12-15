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
//   2. Does that JWT authenticate AppSync directly, and what do
//      ShelveBookInput, RateBookInput, Shelving, Review and ReadingSession
//      look like (introspection, if allowed)? Do the inputs take dates?
//   3. How do Hardcover books find their Goodreads book: how many carry a
//      Goodreads book_mapping, how many only an ISBN, how many neither?
//   4. For a few books, what shelf and rating does Goodreads hold, next to
//      Hardcover's? (viewerShelving on the signed-in page.)
//   5. What does the legacy /review/edit form post: its action and field
//      names (read dates live there, not in the GraphQL inputs we know)?
//   6. How many books does Goodreads hold per shelf? (Reconciling later.)
//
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

async function appsync(jwt, query, variables = {}) {
  try {
    const res = await fetch(APPSYNC, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: jwt, 'user-agent': UA },
      body: JSON.stringify({ query, variables }),
    });
    const text = await res.text();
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

// ---------- 3. The join, from Hardcover ----------
// Returns [{ title, status, rating, goodreadsId, isbns }] or null.
async function hardcoverJoin() {
  console.log('\n=== 3. Hardcover → Goodreads join');
  if (!hcToken) { console.log('HARDCOVER_TOKEN not set; skipped (samples fall back to ISBN-less titles, so 4 is skipped too).'); return null; }
  for (const type of ['book_mappings', 'platforms', 'editions']) {
    const r = await hardcover('query($n: String!) { __type(name: $n) { fields { name } } }', { n: type });
    console.log(`${type}: ${gqlErr(r) || (r.data.__type ? r.data.__type.fields.map(f => f.name).join(', ') : 'no such type')}`);
  }
  const me = await hardcover('{ me { id } }');
  const uid = (Array.isArray(me.data?.me) ? me.data.me[0] : me.data?.me)?.id;
  if (!uid) { console.log(`me: ${gqlErr(me) || 'no id'}`); return null; }
  // book_mappings and edition ISBNs are unconfirmed field names (the
  // introspection above shows the real ones), so each attempt drops the
  // part most likely to be wrong rather than losing the whole join.
  const shapes = [
    ['mappings + ISBNs', 'edition { isbn_13 isbn_10 } book { title book_mappings { external_id platform { name } } editions(limit: 3, where: {isbn_13: {_is_null: false}}) { isbn_13 } }'],
    ['mappings only', 'book { title book_mappings { external_id platform { name } } }'],
    ['ISBNs only', 'edition { isbn_13 isbn_10 } book { title }'],
  ];
  let r = null;
  for (const [label, fields] of shapes) {
    r = await hardcover(`query($u: Int!) { user_books(where: {user_id: {_eq: $u}, privacy_setting_id: {_eq: 1}}, limit: 1000, order_by: {id: asc}) { status_id rating ${fields} } }`, { u: uid });
    console.log(`library query (${label}): ${gqlErr(r) || 'ok'}`);
    if (!gqlErr(r)) break;
  }
  if (gqlErr(r)) return null;
  const status = { 1: 'to-read', 2: 'currently-reading', 3: 'read', 4: 'paused', 5: 'dnf' };
  const rows = r.data.user_books.map(ub => {
    const maps = ub.book?.book_mappings || [];
    const gr = maps.find(m => /goodreads/i.test(m.platform?.name || ''));
    const isbns = [ub.edition?.isbn_13, ub.edition?.isbn_10, ...(ub.book?.editions || []).map(e => e.isbn_13)].filter(Boolean);
    return { title: ub.book?.title, status: status[ub.status_id] || ub.status_id, rating: ub.rating, goodreadsId: gr?.external_id || null, isbns: [...new Set(isbns)] };
  });
  const platforms = {};
  for (const ub of r.data.user_books) for (const m of ub.book?.book_mappings || []) platforms[m.platform?.name] = (platforms[m.platform?.name] || 0) + 1;
  console.log(`library: ${rows.length} public books. Mapping platforms seen (count of mappings): ${JSON.stringify(platforms)}`);
  console.log(`  with a Goodreads mapping: ${rows.filter(b => b.goodreadsId).length}`);
  console.log(`  without one but with an ISBN: ${rows.filter(b => !b.goodreadsId && b.isbns.length).length}`);
  console.log(`  neither: ${rows.filter(b => !b.goodreadsId && !b.isbns.length).length}`);
  const ids = rows.filter(b => b.goodreadsId).map(b => b.goodreadsId);
  console.log(`  Goodreads id shape: ${ids.slice(0, 3).map(i => /^\d+$/.test(i) ? 'numeric' : `other (${i.length} chars)`).join(', ') || '-'}; duplicates: ${ids.length - new Set(ids).size}`);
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

  const { book, deref } = pageBook(nd);
  const shelving = deref(book?.viewerShelving);
  console.log(`page Book keys: ${Object.keys(book || {}).join(', ')}`);
  console.log(`viewerShelving on The Eye of the World: ${shelving ? JSON.stringify(shelving).slice(0, 600) : String(book?.viewerShelving)}`);

  // ---------- 2. AppSync with the JWT ----------
  console.log('\n=== 2. AppSync');
  const typeQ = 'query($n: String!) { __type(name: $n) { kind fields { name type { name kind ofType { name kind } } } inputFields { name type { name kind ofType { name kind } } } enumValues { name } } }';
  for (const t of ['ShelveBookInput', 'RateBookInput', 'UnshelveBookInput', 'Shelving', 'Review', 'ReadingSession', 'Shelf']) {
    const r = await appsync(jwt, typeQ, { n: t });
    const ty = r.data?.__type;
    const fmt = f => `${f.name}:${f.type.name || f.type.ofType?.name || f.type.kind}${f.type.kind === 'NON_NULL' ? '!' : ''}`;
    console.log(`${t}: ${gqlErr(r) || (!ty ? 'no such type' : (ty.inputFields || ty.fields || []).map(fmt).join(', ') + (ty.enumValues ? ` enum ${ty.enumValues.map(e => e.name).join('|')}` : ''))}`);
  }
  const mt = await appsync(jwt, '{ __schema { mutationType { fields { name } } } }');
  const mutations = mt.data?.__schema?.mutationType?.fields?.map(f => f.name) || [];
  console.log(`mutations: ${gqlErr(mt) || mutations.filter(n => /shel|rate|read|progress|review|status|session/i.test(n)).join(', ')} (${mutations.length} in all)`);
  // Whether reads work outside the page: getBookByLegacyId is a guess at the
  // server-side query's name; an error names the real problem.
  const bq = await appsync(jwt, 'query($id: Int!) { getBookByLegacyId(legacyId: $id) { id legacyId title viewerShelving { shelf { name } review { rating } } } }', { id: 228665 });
  console.log(`getBookByLegacyId(228665): ${gqlErr(bq) || JSON.stringify(bq.data).slice(0, 400)}`);

  // ---------- 3. Join ----------
  const rows = await hardcoverJoin();

  // ---------- 4. Samples ----------
  console.log('\n=== 4. Samples (Hardcover vs Goodreads)');
  const picks = [];
  if (rows) {
    for (const s of ['read', 'currently-reading', 'to-read', 'paused', 'dnf']) {
      const b = rows.find(x => x.status === s && (x.goodreadsId || x.isbns.length) && !picks.includes(x));
      if (b) picks.push(b);
    }
  }
  for (const b of picks.slice(0, SAMPLE_BOOKS)) {
    const path = b.goodreadsId ? `/book/show/${b.goodreadsId}` : `/book/isbn/${b.isbns[0]}`;
    const r = await grGet(path);
    const nb = r.error ? null : pageBook(nextData(r.body));
    const s = nb?.deref(nb.book?.viewerShelving);
    const shelf = s ? nb.deref(s.shelf) : null;
    const review = s ? nb.deref(s.review) : null;
    console.log(`"${b.title}" via ${b.goodreadsId ? 'mapping' : 'ISBN'}: ${describe(r)}`);
    console.log(`   Hardcover ${b.status}${b.rating ? `, ${b.rating}★` : ''} | Goodreads ${nb?.book ? `#${nb.book.legacyId} "${nb.book.title}", shelf ${shelf?.name ?? '(none)'}, rating ${review?.rating ?? '-'}` : 'no book on page'}`);
    if (s && picks.indexOf(b) === 0) console.log(`   shelving keys: ${Object.keys(s).join(', ')}; review keys: ${Object.keys(review || {}).join(', ')}`);
  }
  if (!picks.length) console.log('no samples (no join available).');

  // ---------- 5. The legacy edit form ----------
  console.log('\n=== 5. /review/edit form (read dates)');
  const edit = await grGet(book?.reviewEditUrl || '/review/edit/228665');
  console.log(describe(edit));
  if (!edit.error) {
    const forms = [...edit.body.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)];
    for (const [, attrs, inner] of forms) {
      const action = attrs.match(/action="([^"]*)"/)?.[1] || '';
      if (!/review|shelf|read|user_status/i.test(action)) continue;
      const fields = [...inner.matchAll(/<(?:input|select|textarea)\b[^>]*name="([^"]+)"/gi)].map(m => m[1]);
      console.log(`form ${attrs.match(/method="([^"]*)"/)?.[1] || 'get'} ${action.replace(GR, '')}: ${[...new Set(fields)].join(', ')}`);
    }
    console.log(`csrf meta tag present: ${/<meta[^>]+name="csrf-token"/i.test(edit.body)}; forms on page: ${forms.length}`);
  }

  // ---------- 6. Shelf counts ----------
  console.log('\n=== 6. Goodreads shelf counts');
  if (!userId) { console.log('no legacyCustomerId; skipped.'); return; }
  const list = await grGet(`/review/list/${userId}?shelf=read`);
  console.log(describe(list));
  if (!list.error) {
    const counts = [...list.body.matchAll(/shelf=([a-z0-9-]+)[^>]*>[^<]*?\((\d+)\)/gi)].map(m => `${m[1]} ${m[2]}`);
    console.log(`shelves: ${[...new Set(counts)].join(', ') || '(none parsed)'}`);
  }
}

await main();
