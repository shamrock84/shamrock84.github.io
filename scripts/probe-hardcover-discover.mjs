// What Hardcover can serve for myBooks' Discover card (mybooks.html,
// api/_lib/booksdiscover.mjs): an Anticipated list (unreleased, most wanted)
// and a Popular one (trending now), as myGames and myTV have. Read-only.
// Run by probe-hardcover.yml with probe=discover.
//
// Input (env): HARDCOVER_TOKEN, never printed.
//
// The questions:
//   1. Which root fields look like a chart (trending, popular…), and their args?
//   2. What does books_trending return, over which windows, how fast?
//   3. Does books(where release_date > today, order_by users_count) run on the
//      Free tier within our 8s timeout, and is the list any good (placeholder
//      dates, duplicates, box sets)?
//
// RUN 1 (2026-12-31): books_trending is the only chart; it returns ids and
//   an error string. from/to are IGNORED: 7, 30 and 90 days gave the same 50
//   ids. Unreleased by users_count answers in under 300ms and is good (A
//   Court of Forgotten Melody, 723 shelved, down to ~30 at #60); past two
//   years it is placeholders (Stormlight #10 in 2035, Saga 13 in 2100), and a
//   few are just "Untitled". Coverless on about 1 in 6.
// RUN 2 (2026-12-31): TrendingDuration is all, month, one_year, three_month,
//   week, and each gives another list (week and month share 84 of 100).
//   limit 100 works. All of them lean on old favourites (Dungeon Crawler
//   Carl, Harry Potter); from/to's answer was the month list.

const ENDPOINT = 'https://api.hardcover.app/v1/graphql';
const token = (process.env.HARDCOVER_TOKEN || '').trim().replace(/^Bearer\s+/i, '');
if (!token) { console.log('HARDCOVER_TOKEN not set; skipped.'); process.exit(0); }

let last = 0;
async function gql(label, query, variables = {}) {
  const wait = last + 1500 - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  last = Date.now();
  const t0 = Date.now();
  try {
    const res = await fetch(ENDPOINT, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'user-agent': 'personal-site-probe/1.0' }, body: JSON.stringify({ query, variables }) });
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch { body = { nonJson: text.slice(0, 300) }; }
    console.log(`\n=== ${label}: HTTP ${res.status}, ${Date.now() - t0}ms${body.data ? '' : ` NO DATA ${JSON.stringify(body).slice(0, 500)}`}`);
    return body.data || null;
  } catch (err) { console.log(`\n=== ${label}: transport ${err.cause?.message || err.message}`); return null; }
}
const typeName = (t) => (t ? t.name || `${t.kind}(${typeName(t.ofType)})` : '?');
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

const root = await gql('root fields', '{ __schema { queryType { fields { name args { name type { name kind ofType { name kind } } } type { name kind ofType { name kind } } } } } }');
for (const f of root?.__schema?.queryType?.fields || []) {
  if (/trend|popul|recommend|anticip|upcoming|release|chart|discover|suggest/i.test(f.name)) console.log(`${f.name}(${f.args.map((a) => `${a.name}: ${typeName(a.type)}`).join(', ')}) → ${typeName(f.type)}`);
}
for (const n of ['TrendingBookType', 'books']) {
  const t = await gql(`type ${n}`, 'query($n: String!) { __type(name: $n) { fields { name type { name kind ofType { name } } } } }', { n });
  console.log((t?.__type?.fields || []).map((f) => `${f.name}:${typeName(f.type)}`).join(', ') || '(none)');
}

const FIELDS = 'id title slug release_date release_year users_count ratings_count activities_count compilation canonical_id book_category_id image { url } contributions { contribution author { name } }';
const show = (rows) => rows.forEach((b, i) => console.log(`${String(i + 1).padStart(2)}. ${b.title} | ${(b.contributions || []).slice(0, 2).map((c) => `${c.author?.name}${c.contribution ? ` (${c.contribution})` : ''}`).join(', ')} | ${b.release_date} | users ${b.users_count} ratings ${b.ratings_count} act ${b.activities_count} | comp ${b.compilation} canon ${b.canonical_id} cat ${b.book_category_id} | cover ${b.image?.url ? 'y' : 'n'}`));

// RUN 1 asked with from/to (7, 30, 90 days): the same 50 ids each time.
const en = await gql('enum TrendingDuration', '{ __type(name: "TrendingDuration") { kind enumValues { name } } }');
const durations = (en?.__type?.enumValues || []).map((v) => v.name);
console.log(`${en?.__type?.kind}: ${durations.join(', ')}`);
const lists = {};
for (const d of durations.slice(0, 6)) {
  const t = await gql(`books_trending duration ${d}, limit 100`, `query($d: TrendingDuration) { books_trending(duration: $d, limit: 100, offset: 0) { ids error } }`, { d });
  const ids = lists[d] = t?.books_trending?.ids || [];
  console.log(`${ids.length} ids, error ${t?.books_trending?.error}`);
  if (ids.length) {
    const b = await gql('  their books', `query($ids: [Int!]) { books(where: {id: {_in: $ids}}) { ${FIELDS} } }`, { ids });
    const by = new Map((b?.books || []).map((x) => [x.id, x]));
    console.log(`${by.size} of ${ids.length} found`);
    show(ids.map((id) => by.get(id)).filter(Boolean).slice(0, 25));
  }
}
for (const a of Object.keys(lists)) console.log(`${a}: shares ${Object.keys(lists).map((b) => `${lists[a].filter((x) => lists[b].includes(x)).length} with ${b}`).join(', ')}`);

// The card's own code, end to end.
const { buildBooksDiscover } = await import('../api/_lib/booksdiscover.mjs');
await new Promise((r) => setTimeout(r, 1500));
const t1 = Date.now();
const doc = await buildBooksDiscover(token);
console.log(`\n=== buildBooksDiscover: ${Date.now() - t1}ms, errors ${JSON.stringify(doc.errors)}, ${JSON.stringify(doc).length} bytes`);
for (const k of ['anticipated', 'popular']) console.log(`${k}: ${doc[k]?.length} books, ${doc[k]?.filter((b) => b.cover).length} with covers; ${JSON.stringify(doc[k]?.slice(0, 3))}`);

for (const [label, to] of [['within two years', day(730)]]) {
  const where = `release_date: {_gt: $d${to ? ', _lte: $e' : ''}}`;
  const a = await gql(`anticipated by users_count, ${label}`, `query($d: date!${to ? ', $e: date!' : ''}) { books(where: {${where}}, order_by: {users_count: desc}, limit: 100) { ${FIELDS} } }`, { d: day(0), ...(to ? { e: to } : {}) });
  show(a?.books || []);
}
