// What Trakt answers for the manager's account, read through myTV's own link
// (api/fam.js `resource=tvtrakt`, action `get`), so it runs anywhere Vercel is
// reachable and needs only SITE_PASSWORD: the Trakt tokens stay in the store.
// api.trakt.tv itself is unreachable from the sandbox this repo is edited in.
// Run it after Connect Trakt on myTV's Admin tab (probe-trakt.yml).
//
// Read-only: GETs only (the server allows nothing else on this path).
// Prints each answer's status, pagination/limit headers and a trimmed body.
//
// RUN log (record what each run settled here, as probe-hardcover.mjs does):
//   RUN 1 (2026-12-10, a new, empty free account): every path answered 200.
//     - The device flow with PKCE (no client secret) links the account.
//     - Access tokens last 7 days (expires_at was the link time + 7 days),
//       matching the docs, not the 24 hours a Trakt PR mentioned.
//     - /users/settings carries the free account's limits: watchlist 500,
//       5 lists of 1,000, collection 1,000, favorites 100. Watch history has
//       no listed limit. Timezone defaults to Europe/London.
//     - /shows/:id/progress/watched gives aired/completed per show, season and
//       episode, plus next_episode with title, overview, first_aired, runtime.
//     - Episodes carry images (media.trakt.tv/... screenshot .webp), so Trakt
//       now serves pictures itself; show posters are still to check.
//     - No x-ratelimit header came back on GETs.
//   RUN 2 (2026-12-10, after the Television Time import): history 11,667
//     episodes, 448 watched shows, watchlist 403 (one show not found on
//     Trakt), dropped 275: the import landed whole.
//     - Sync lists are PAGED even when no page is asked for: /sync/watched/shows
//       answered page 1 of 5 at 100 shows a page. Any full read must page
//       (MyTV.hasMorePages); the first import read one page, harmless on an
//       empty account but a re-run would have re-sent shows 101+ as rewatches.
//     - watched_at is stored to the minute (23:17:51 came back 23:17:00).
//     - /calendars/my/shows answered 32 airings for the next 14 days.
//   RUN 3 (2026-12-10, the Shows tab showing no History): /sync/watched/shows
//     no longer carries `seasons` at all: not by default, not with
//     extended=full, seasons or full,seasons, and not under /users/:id/watched.
//     Each item is only plays, last_watched_at, reset_at and the show. So
//     per-episode counts and History now come from /sync/history/episodes,
//     which answers at most 250 a page (11,668 plays = 47 pages, both
//     limit=1000 and limit=10000 gave 47). tvshows.mjs keeps an index of it
//     (tv:history), and the import plans against it too: planned against the
//     watched list, a re-run would have re-sent every episode.
//   RUN 4 (2026-12-10, after the history index shipped): the first load
//     built the index from all 47 pages in ~3 seconds (the whole probe step
//     took 3s). History: 11,668 plays; bulk-add days 2017-10-30 (2,570),
//     2018-06-25 (688), 2019-11-06 (228), 2020-08-28 (461). Cards: Watching 19,
//     Stalled 22, Caught up 102, Finished 30 (before: 63 / 58 / 41 / 11, from
//     episode counts of 0).
//   RUN 5 (2026-12-31, for Discover's Newest): /calendars/all/shows/new/<start>/<days>
//     lists every series premiere, already curated: 10 for December, 23 for
//     November, 49 for October, 37 for September (much of it anime). No
//     country or language filter is needed. Items are { first_aired, episode,
//     show }, only roughly in date order. A long span is cut short with a 200
//     and no paging headers: 180 days from 07-05 ended 08-17, 90 days from
//     10-03 ended 11-14; 33 days came back whole. Ask for 30 at a time.
//   RUN 6 (2026-12-31, Newest with new seasons too): /calendars/all/shows/premieres
//     is the same shape for every season's first episode, new shows included:
//     152 for 30 days from 10-03, 99 from 11-02, 64 from 12-02. 30 days still
//     comes back whole (the two 15-day halves of October add up to it).
//     show.first_aired is the show's own start; the season's is the item's.
//   Inputs since RUN 3: `paths` (space-separated, replaces the default list)
//   and `shows` (summarises the Shows tab's model).

const API_BASE = process.env.MYFFL_API_BASE || 'https://shamrock84-github-io.vercel.app';

function trim(value, depth = 0) {
  if (Array.isArray(value)) {
    const head = value.slice(0, 2).map((v) => trim(v, depth + 1));
    return value.length > 2 ? [...head, `… ${value.length - 2} more (${value.length} total)`] : head;
  }
  if (value && typeof value === 'object') {
    if (depth > 4) return '{…}';
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trim(v, depth + 1)]));
  }
  return value;
}

async function main() {
  const password = process.env.SITE_PASSWORD;
  if (!password) { console.error('SITE_PASSWORD is not set.'); process.exitCode = 1; return; }
  const login = await fetch(`${API_BASE}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const { token, error } = await login.json();
  if (!login.ok) { console.error(`Login failed (${login.status}): ${error}`); process.exitCode = 1; return; }
  const call = async (body) => {
    const r = await fetch(`${API_BASE}/api/fam`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ resource: 'tvtrakt', ...body }) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  const status = await call({ action: 'status' });
  console.log('== status', status.status, JSON.stringify(status.body));
  if (!status.body || !status.body.connected) { console.error('Trakt is not connected: use Connect Trakt on myTV\'s Admin tab first.'); process.exitCode = 1; return; }

  const today = new Date().toISOString().slice(0, 10);
  const paths = [
    '/users/settings',
    '/sync/last_activities',
    '/sync/watched/shows?extended=noseasons',
    '/sync/history/shows?limit=3',
    '/sync/watchlist/shows?limit=3',
    '/users/hidden/dropped?type=show&limit=3',
    '/sync/ratings/shows',
    `/calendars/my/shows/${today}/14`,
    '/shows/breaking-bad/progress/watched',
    '/shows/breaking-bad/seasons?extended=episodes',
  ];
  // PROBE_PATHS (the workflow's `paths` input) replaces the list above.
  // Space-separated: a path's own query may hold commas (extended=full,images).
  const asked = (process.env.PROBE_PATHS || '').split(/\s+/).filter(Boolean);
  if (asked.length) paths.splice(0, paths.length, ...asked);
  // PROBE_SHOWS: what the Shows tab is served, in counts (from the cache if warm).
  if (process.env.PROBE_SHOWS === 'true') {
    // PROBE_REFRESH=true rebuilds from Trakt instead of the cache.
    const r = await call({ action: 'shows', refresh: process.env.PROBE_REFRESH === 'true' });
    const m = r.body || {};
    const h = m.history || {};
    const counts = Object.fromEntries(['watching', 'stalled', 'caughtUp', 'finished', 'dropped', 'watchlist', 'upcoming'].map((k) => [k, Array.isArray(m[k]) ? m[k].length : m[k]]));
    console.log(`\n== shows -> server ${r.status}`, JSON.stringify({ error: m.error, builtAt: m.builtAt, cached: m.cached, progressRead: m.progressRead, posters: m.posters, counts, stats: m.stats }));
    console.log('== shows.history', JSON.stringify({ perYear: h.perYear, bulkDays: h.bulkDays, bulkEpisodes: h.bulkEpisodes, totalEpisodes: h.totalEpisodes, recent: (h.recent || []).slice(0, 3) }));
    // Every non-US show on a card that can still change (the page's flag),
    // with what the US-date question needs: status, progress, next episode.
    const abroad = (x) => x && x.country && x.country !== 'us';
    for (const k of ['watching', 'stalled', 'caughtUp']) {
      for (const x of (m[k] || []).filter(abroad)) console.log(`== flagged ${k}`, JSON.stringify({ title: x.title, year: x.year, country: x.country, network: x.network, status: x.status, watched: x.watched, aired: x.aired, next: x.next, lastWatched: x.lastWatched, hold: x.hold, slug: x.slug, tmdb: x.tmdb }));
    }
    for (const x of (m.upcoming || []).filter(abroad)) console.log('== flagged upcoming', JSON.stringify({ title: x.title, country: x.country, network: x.network, ep: `S${x.season}E${x.number}`, firstAired: x.firstAired }));
    console.log('== shows.watching[0..2]', JSON.stringify((m.watching || []).slice(0, 3).map((x) => ({ title: x.title, watched: x.watched, aired: x.aired, lastWatched: x.lastWatched, next: x.next }))));
  }
  for (const path of paths) {
    const r = await call({ action: 'get', path });
    const b = r.body || {};
    console.log(`\n== GET ${path} -> server ${r.status}, trakt ${b.status ?? '-'} ${JSON.stringify(b.headers || {})}`);
    // PROBE_FULL=true prints the whole answer (to find one show in a long list).
    if (process.env.PROBE_FULL === 'true') console.log(JSON.stringify(b.body ?? b));
    else console.log(JSON.stringify(trim(b.body ?? b), null, 1).slice(0, 3000));
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
