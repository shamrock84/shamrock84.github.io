// Asks Libby's Timeline export what a future myBooks page could read from
// it. Libby (OverDrive) has no patron-data API; what it does offer is the
// Timeline export's "Data (json)" share link,
//   https://share.libbyapp.com/data/<uuid>/libbytimeline-all-loans.json.
// share.libbyapp.com is unreachable from the sandbox this repo is edited
// from (the egress proxy rejects it), which is why this is a probe and not
// code. No credentials, read-only GETs. Skipped when its input is unset.
//
// Goodreads is not probed any more. Its public API stopped issuing keys in
// December 2020, and Goodreads retired the shelf RSS feeds
// (review/list_rss/<id>) in October 2026. Its notice: "RSS feeds have been
// discontinued ... we retired this low-usage feature" and points to My
// Books → Import & Export. RUN 2 here saw exactly that: HTTP 404 "Page not
// found" for every shelf, and the manager found no RSS link on the shelf
// page. Goodreads data for myBooks means the manual CSV export; don't
// write an RSS fetcher.
//
// Input (env): LIBBY_TIMELINE_URL, the share link. It's a capability URL
// (anyone who has it can read the loan history), so the workflow passes it
// as a secret, and the uuid is never printed.
//
// The questions it answers:
//   1. Does the share link answer without a session, and what's its shape:
//      top-level keys, entry count, the field names of an entry?
//   2. How current is it? The newest entry's timestamp plus the caching
//      headers (Last-Modified / ETag / Cache-Control). Compare the newest
//      entry with your last borrow: if the link lags behind, it's a frozen
//      snapshot and needs a re-export to refresh, not a live feed.
//   3. Do .csv / .html siblings exist at the same path?
//
// Output goes to the Actions log. If the repository is public, so is the
// log. The probe prints counts, field names and two sample entries, so
// those two titles are visible to anyone who opens the run.
//
// RUN 1 (2026-11-24): HTTP 200 with no session, application/json, 841
// bytes. ETag present, no Last-Modified, `Cache-Control: max-age=0,
// private, must-revalidate`: served fresh per request, not a static file
// on a CDN. That suggests, but doesn't prove, that the link tracks new
// activity.
//   - Shape: { version: 1, timeline: [entry] }, 1 entry. Entry fields:
//     cover {contentType, url} (od-cdn.com image), title {text, url,
//     titleId}, author, publisher, isbn, timestamp (epoch ms), activity
//     ("Borrowed"), details (" 21 days ", padded: trim it), library {text,
//     url, key}.
//   - Newest entry 2026-11-22T21:52:18Z.
//   - .csv (text/csv) and .html (text/html) siblings both answer 200.
// RUN 2 (2026-11-24): identical (same ETag, 1 entry); no new Libby activity
// in between, so it says nothing about freshness yet.
//   Still open: does the same link show a borrow or return made after the
//   export without re-exporting? Re-run after one and compare entry counts.

const UA = 'Mozilla/5.0 (compatible; personal-site-probe/1.0)';
const libbyUrl = (process.env.LIBBY_TIMELINE_URL || '').trim();

async function get(url) {
  try {
    const res = await fetch(url, { headers: { 'user-agent': UA }, redirect: 'follow' });
    const body = await res.text();
    return { res, body };
  } catch (err) {
    return { error: err.cause?.message || err.message };
  }
}

function headerSummary(res) {
  const keys = ['content-type', 'last-modified', 'etag', 'cache-control', 'age', 'expires'];
  return keys.map(k => `${k}: ${res.headers.get(k) ?? '-'}`).join(' | ');
}

const truncate = (s, n = 100) => {
  const str = typeof s === 'string' ? s : JSON.stringify(s);
  return str && str.length > n ? `${str.slice(0, n)}…` : str;
};

// ---------- Libby ----------

// Finds the biggest array of objects anywhere in the document: that's the
// timeline, whatever the top-level key turns out to be called.
function largestObjectArray(node, path = '$', best = { path: null, arr: [] }) {
  if (Array.isArray(node)) {
    if (node.length > best.arr.length && node.every(x => x && typeof x === 'object' && !Array.isArray(x))) {
      best = { path, arr: node };
    }
    node.forEach((x, i) => { if (i < 3) best = largestObjectArray(x, `${path}[${i}]`, best); });
  } else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) best = largestObjectArray(v, `${path}.${k}`, best);
  }
  return best;
}

// A value that could be a time: epoch ms, epoch s, or an ISO-like string.
function asDate(v) {
  if (typeof v === 'number') {
    if (v > 1e12 && v < 4e12) return new Date(v);
    if (v > 1e9 && v < 4e9) return new Date(v * 1000);
    return null;
  }
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v)) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

function describeFields(entries) {
  const stats = {};
  for (const e of entries) {
    for (const [k, v] of Object.entries(e)) {
      const s = (stats[k] ||= { count: 0, types: new Set() });
      s.count++;
      s.types.add(Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);
    }
  }
  return Object.entries(stats)
    .map(([k, s]) => `  ${k}: ${[...s.types].join('|')} (on ${s.count}/${entries.length})`)
    .join('\n');
}

async function probeLibby() {
  console.log('\n######## Libby timeline export ########');
  if (!libbyUrl) {
    console.log('LIBBY_TIMELINE_URL not set; skipped.');
    return;
  }
  let parsed;
  try {
    parsed = new URL(libbyUrl);
  } catch {
    console.log('LIBBY_TIMELINE_URL is not a URL; skipped.');
    return;
  }
  // Don't echo the uuid: it's the secret part of the link.
  console.log(`host ${parsed.host}, file ${parsed.pathname.split('/').pop()}`);

  const r = await get(libbyUrl);
  if (r.error) { console.log(`fetch failed: ${r.error}`); return; }
  console.log(`HTTP ${r.res.status}, ${r.body.length} bytes`);
  console.log(headerSummary(r.res));

  let data;
  try {
    data = JSON.parse(r.body);
  } catch {
    console.log(`not JSON. Body starts: ${truncate(r.body.replace(/\s+/g, ' '), 600)}`);
    return;
  }
  console.log(`top-level: ${Array.isArray(data) ? `array of ${data.length}` : `keys ${Object.keys(data).join(', ')}`}`);
  if (!Array.isArray(data)) {
    for (const [k, v] of Object.entries(data)) {
      if (!Array.isArray(v) && typeof v !== 'object') console.log(`  ${k}: ${truncate(v)}`);
    }
  }

  const { path, arr } = largestObjectArray(data);
  if (!arr.length) { console.log('no array of entries found.'); return; }
  console.log(`\nentries: ${arr.length} at ${path}`);
  console.log(`entry fields:\n${describeFields(arr)}`);

  // Which fields look like times, and the span of each.
  const timeKeys = [...new Set(arr.flatMap(e => Object.keys(e).filter(k => asDate(e[k]))))];
  for (const k of timeKeys) {
    const ds = arr.map(e => asDate(e[k])).filter(Boolean).sort((a, b) => a - b);
    console.log(`time field ${k}: ${ds[0].toISOString()} -> ${ds.at(-1).toISOString()} (${ds.length} entries)`);
  }
  if (timeKeys.length) console.log('Compare the newest date with your most recent Libby borrow: older means the link is a snapshot.');

  // Values of fields that look like a category (activity type etc.).
  for (const k of Object.keys(arr[0])) {
    const vals = arr.map(e => e[k]).filter(v => typeof v === 'string');
    const distinct = new Set(vals);
    if (vals.length === arr.length && distinct.size > 1 && distinct.size <= 8) {
      const counts = [...distinct].map(v => `${v}=${vals.filter(x => x === v).length}`).join(', ');
      console.log(`category-like field ${k}: ${counts}`);
    }
  }

  for (const e of arr.slice(0, 2)) {
    console.log('sample entry:');
    for (const [k, v] of Object.entries(e)) console.log(`  ${k}: ${truncate(v)}`);
  }

  // 6: siblings at the same path.
  for (const ext of ['csv', 'html']) {
    const sib = libbyUrl.replace(/\.json(\?.*)?$/, `.${ext}$1`);
    if (sib === libbyUrl) break;
    const s = await get(sib);
    console.log(`.${ext} sibling: ${s.error ? `fetch failed: ${s.error}` : `HTTP ${s.res.status}, ${s.res.headers.get('content-type')}, ${s.body.length} bytes`}`);
  }
}

await probeLibby();
