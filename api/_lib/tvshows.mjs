// The Shows tab's data (mytv.html), built server-side from Trakt in one call:
// api/fam.js `resource=tvtrakt`, `action: 'shows'` (login-gated like the rest).
//
// Why one server call and not the page reading Trakt path by path: a full
// picture takes ~15 Trakt reads plus one progress read per show in progress,
// and each page→server hop is its own Vercel invocation. Here they run
// server-side, a few at a time, and the answer is a compact model the page
// only draws. It is cached in the store for CACHE_SECONDS (`refresh: true`
// skips the cache), so most page loads cost one store read and no Trakt.
//
// What is read (all paged: Trakt pages sync lists even unasked, 100 a page,
// probe-trakt.mjs RUN 2):
//   /sync/watched/shows?extended=full,images  every watched show: its
//       last_watched_at, status and aired_episodes (no seasons any more,
//       probe-trakt RUN 3)
//   /sync/history/episodes                    every play, kept as an index
//       (HISTORY_KEY, below): per-show episode counts and History
//   /users/hidden/dropped?type=show           Dropped (Television Time's Archive)
//   /sync/watchlist/shows?extended=full,images
//   /calendars/my/shows/<yesterday UTC>/16?extended=full,images    Airing
//       soon (the page keeps CT today and the 13 days after; `full` for
//       each show's country, the page's flag)
//   /shows/:id/progress/watched               next episode, for shows in progress
//   /shows/anticipated?extended=full,images   Anticipated: Trakt's public
//       chart (most lists first, ~70 shows), not the account's; extra, so a
//       failed read leaves the card empty, not the page. Shows ignored with
//       the card's − (ANTICIPATED_IGNORED_KEY) are left out here; the page
//       hides the ones already on another card (MyTV.chartRows)
//   /shows/popular?extended=full,images       Popular: the same, from
//       Trakt's popular chart; its top POPULAR_LIMIT only (753 shows, 8
//       pages, on 2026-12-13), one read. Bare shows, not { show } items.
//   /calendars/all/shows/premieres/<start>/30?extended=full,images   Newest: every
//       season premiere of the last 90 days, new shows and new seasons, from
//       Trakt's whole calendar, not the account's (60 to 150 a month,
//       probe-trakt RUN 6; /shows/new would be new shows only), as
//       NEWEST_WINDOWS reads (newestPaths); the page shows newest first
// buildShowsModel turns those answers into the cards; it is pure, so
// test-mytv.mjs runs it on fixtures.
//
// Rules the model follows:
//  - Specials (season 0) never count toward progress: Trakt's aired_episodes
//    and progress counts leave them out.
//  - In progress = fewer regular episodes watched than aired. Watched within
//    RECENT_DAYS → Watching; older → Stalled. Both get a progress read for
//    the next episode (Watching first, at most MAX_PROGRESS in all).
//  - All caught up: Finished when Trakt says the show ended or was canceled,
//    otherwise Caught up (waiting for new episodes).
//  - Dropped shows appear only on Dropped, never in Watching, Airing soon or
//    the counts of the others.
//  - History counts plays (rewatches too) in the CT year they happened.
//    Television Time's bulk adds (2,570 episodes on 2017-10-30, others in
//    2018 and 2020) are import days, not viewing: any CT day with more than
//    BULK_DAY episodes is left out of the per-year counts and reported as
//    a separate total.
//  - Posters: TMDB's, by the show's TMDB id, when TMDB_API_TOKEN is set
//    (addPosters, at the end of this file); otherwise, or where TMDB has none,
//    Trakt's images.poster[0] (served without a scheme) if any, else the page
//    draws a title tile.

import { traktGet, traktWrite, accessToken } from './trakt.mjs';

export const SHOWS_CACHE_KEY = 'tv:shows:cache';
// The last model built or patched, kept without an expiry: the public
// (logged-out) view reads only this or the cache and never calls Trakt, so a
// visitor can never start a sync (publicShows). Disconnect deletes it.
export const SHOWS_LAST_KEY = 'tv:shows:last';
// Days and years are Central Time (the manager's), as on the page (mytv.html
// TIME_ZONE): a 10pm CT episode counts on its own day, not the UTC next one.
export const TIME_ZONE = 'America/Chicago';
const ymdFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
export function ctDay(t) { return ymdFormat.format(new Date(t)); }
const ctYear = (t) => Number(ctDay(t).slice(0, 4));
export const CALENDAR_DAYS = 16;
export const CACHE_SECONDS = 10 * 60;
export const RECENT_DAYS = 365;
export const MAX_PROGRESS = 60;
export const BULK_DAY = 150;
export const POPULAR_LIMIT = 100;
// Newest's span: 30-day reads, side by side. Never one longer read: Trakt
// answers 200 but silently stops about 43 days in (asked for 180 days from
// 2026-07-05 it ended at 08-17), which would drop the newest shows.
export const NEWEST_WINDOW_DAYS = 30;
export const NEWEST_WINDOWS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
const PROGRESS_CONCURRENCY = 6;
// The windows end today (UTC), back to back, the latest first.
export function newestPaths(now) {
  return Array.from({ length: NEWEST_WINDOWS }, (_, i) => {
    const start = new Date(now - ((i + 1) * NEWEST_WINDOW_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
    return `/calendars/all/shows/premieres/${start}/${NEWEST_WINDOW_DAYS}?extended=full,images`;
  });
}
export const POSTERS_KEY = 'tv:posters';
export const MAX_POSTER_FETCH = 250;
const POSTER_CONCURRENCY = 8;
export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/w342';
// Network logos (the page's small icon beside a show's title): TMDB's, read
// from the same /tv/:id answer as the poster, kept per show in
// NETWORK_LOGOS_KEY ({ <tmdb id>: { n: name, l: '/logo.png' } | '' }; '' = no
// network with a logo). w92 is TMDB's smallest logo size that stays sharp at
// the page's ~1em height on a 2x screen.
export const NETWORK_LOGOS_KEY = 'tv:netlogos';
export const TMDB_LOGO_BASE = 'https://image.tmdb.org/t/p/w92';

const idOf = (item) => item && item.show && item.show.ids && item.show.ids.trakt;

function posterOf(show) {
  const p = show && show.images && Array.isArray(show.images.poster) ? show.images.poster[0] : null;
  if (!p || typeof p !== 'string') return null;
  return /^https?:\/\//.test(p) ? p : `https://${p}`;
}

function brief(show) {
  return {
    id: show.ids && show.ids.trakt,
    slug: (show.ids && show.ids.slug) || null,
    title: show.title || '(untitled)',
    year: show.year || null,
    poster: posterOf(show),
    tmdb: (show.ids && Number.isInteger(show.ids.tmdb) && show.ids.tmdb > 0) ? show.ids.tmdb : null,
    // Where the show airs first, and on what: Trakt's dates are that
    // country's broadcast (a UK show's are the UK's). The page flags every
    // show not from the US. Needs extended=full; null without it.
    country: typeof show.country === 'string' && /^[a-z]{2}$/i.test(show.country) ? show.country.toLowerCase() : null,
    network: typeof show.network === 'string' && show.network ? show.network : null,
  };
}

// ---- US holds ----------------------------------------------------------------
// Trakt knows only a show's home broadcast, so a UK season already airing
// there reads as aired, with a ✓ and a place in Airing soon, months before it
// reaches the US. A hold is the manager's own US date for it: { season, until }
// in HOLDS_KEY, keyed by show. Until `until` (a CT day) that season and every
// later one count as not aired: no ✓, no Airing soon, the show waits under
// Caught up (never Finished) with "US: <date>". From that day on the hold is
// ignored (and dropped on the next save), so the whole season counts as aired.
//
// A weekly hold, { season, until, weekly: true }, is a US run one episode a
// week: `until` is the US premiere (it may be past), and episode n of that
// season reaches the US on until + 7(n−1) days (usEpisodeDay). Until its day
// an episode counts as not aired, and so does every later season; Airing soon
// lists the season's US days instead of its home ones. It stops mattering
// once every known episode's US day has come (placeHeld then drops it from
// the row), and is kept WEEKLY_HOLD_WEEKS from the premiere in case the home
// broadcast adds episodes later. `premiere` (2..MAX_PREMIERE_EPISODES, only
// stored above 1) is how many episodes the US premiere drops at once: those
// all reach the US on `until`, and the weekly run follows from the next one.
// Other breaks (a double finale, a skipped week) are not modelled.
export const HOLDS_KEY = 'tv:holds';
export const MAX_HOLD_DAYS = 3 * 366;
export const WEEKLY_HOLD_WEEKS = 52;
export const MAX_PREMIERE_EPISODES = 10;
function addDays(ymd, n) { return new Date(Date.parse(`${ymd}T12:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10); }
export function usEpisodeDay(hold, number) {
  const k = premiereCount(hold.premiere);
  return number <= k ? hold.until : addDays(hold.until, 7 * (number - k));
}
function premiereCount(v) { return Number.isInteger(v) && v >= 1 && v <= MAX_PREMIERE_EPISODES ? v : 1; }
// A weekly hold's stored shape: weekly, and premiere only above 1.
function weeklyShape(h) { return { weekly: true, ...(premiereCount(h.premiere) > 1 ? { premiere: premiereCount(h.premiere) } : {}) }; }
export function activeHolds(holds, now) {
  const today = ctDay(now), out = {};
  for (const [id, h] of Object.entries(holds || {})) {
    if (!h || !Number.isInteger(h.season) || typeof h.until !== 'string') continue;
    if (h.weekly === true) { if (addDays(h.until, 7 * WEEKLY_HOLD_WEEKS) > today) out[id] = { season: h.season, until: h.until, ...weeklyShape(h) }; }
    else if (h.until > today) out[id] = { season: h.season, until: h.until };
  }
  return out;
}
// A progress read with the held episodes taken out: they count as not aired,
// and a next episode among them is no next episode. A weekly hold's answer
// also carries usNext, the first episode still waiting and its US day; with
// none waiting the read comes back unchanged.
export function holdProgress(p, hold, now = Date.now()) {
  if (!p || !hold) return p;
  // A progress read's seasons (the watched list has none; this one does).
  const seasons = (Array.isArray(p.seasons) ? p.seasons : []).filter((x) => x && Number.isInteger(x.number));
  const later = seasons.filter((x) => x.number > hold.season);
  const sum = (list, k) => list.reduce((n, x) => n + (Number(x[k]) || 0), 0);
  const total = (k) => Number(p[k]) || 0;
  if (!hold.weekly) {
    const held = seasons.filter((x) => x.number >= hold.season);
    const ne = p.next_episode && p.next_episode.season >= hold.season ? null : p.next_episode;
    return { ...p, aired: Math.max(0, total('aired') - sum(held, 'aired')), completed: Math.max(0, total('completed') - sum(held, 'completed')), next_episode: ne };
  }
  const today = ctDay(now);
  const s = seasons.find((x) => x.number === hold.season);
  if (!s) return p;
  // Its aired episodes; Trakt lists each with `completed`. Without the list,
  // episodes 1..aired, and the completed ones taken to be the earliest.
  const listed = Array.isArray(s.episodes) && s.episodes.length;
  const eps = listed ? s.episodes.filter((e) => e && Number.isInteger(e.number)) : Array.from({ length: Number(s.aired) || 0 }, (_, i) => ({ number: i + 1 }));
  const waiting = eps.filter((e) => usEpisodeDay(hold, e.number) > today).sort((a, b) => a.number - b.number);
  if (!waiting.length) return p;
  const waitingDone = listed ? waiting.filter((e) => e.completed).length : Math.max(0, (Number(s.completed) || 0) - (eps.length - waiting.length));
  const ne = p.next_episode;
  const nextHeld = ne && (ne.season > hold.season || (ne.season === hold.season && usEpisodeDay(hold, ne.number) > today));
  return {
    ...p,
    aired: Math.max(0, total('aired') - waiting.length - sum(later, 'aired')),
    completed: Math.max(0, total('completed') - waitingDone - sum(later, 'completed')),
    next_episode: nextHeld ? null : ne,
    usNext: { season: hold.season, number: waiting[0].number, day: usEpisodeDay(hold, waiting[0].number) },
  };
}
// Place a show under its hold (if any): the row carries the hold while it
// still holds something back (a weekly one's with `next`, the next US
// episode), and is placed from the held progress read.
export function placeHeld(row, p, hold, now) {
  const r = { ...row };
  delete r.hold;
  const h = hold ? { season: hold.season, until: hold.until, ...(hold.weekly ? weeklyShape(hold) : {}) } : null;
  const hp = holdProgress(p, h, now);
  if (h && (!h.weekly || !p)) r.hold = h;
  else if (h && hp.usNext) r.hold = { ...h, next: { number: hp.usNext.number, day: hp.usNext.day } };
  return placeShow(r, hp, now);
}

// ---- The history index ------------------------------------------------------
// Trakt's /sync/watched/shows no longer carries seasons, with or without
// `extended` (probe-trakt RUN 3), so per-show episode counts and History come
// from the play history, /sync/history/episodes (250 a page at most, ~47
// pages for this account). Reading that whole on every load is too slow, so
// it is summarised once into HISTORY_KEY and then kept up to date:
//   - each load reads only plays since `newestAt` (start_at, inclusive; plays
//     already counted at that minute are skipped by id), and
//   - checks Trakt's total play count; if the index disagrees (a play removed
//     on trakt.tv, or anything missed), it is rebuilt from every page.
// Undo removes its play from the index directly (unindexPlay), so it doesn't
// cost a rebuild.
//
// Shape: { v, total, newestAt, newestIds: [history ids at newestAt],
//   shows: { <trakt id>: { t: title, e: { 'season.number': plays } } },
//   perDay: { 'YYYY-MM-DD': plays }, recent: [RECENT_KEEP newest plays] }
export const HISTORY_KEY = 'tv:history';
export const HISTORY_PAGE = 250;
const HISTORY_CONCURRENCY = 8;
const RECENT_KEEP = 40;
// 2: perDay keyed by CT day (1 was UTC); an older index is rebuilt on load.
const INDEX_VERSION = 2;
// A play dated exactly time zero (1970-01-01T00:00:00Z) has no real date:
// it's the "unknown date" placeholder (seven Elsbeth plays, most likely from
// the Television Time import, which copies the export's dates as they are).
// In CT that moment is 1969-12-31, the only perDay key such plays land on and
// one no real play can have (Trakt didn't exist), so the model splits that day
// out rather than the index marking plays: no index change, no rebuild.
export const UNKNOWN_DAY = ctDay(0);

export function emptyIndex() {
  return { v: INDEX_VERSION, total: 0, newestAt: null, newestIds: [], shows: {}, perDay: {}, recent: [] };
}

// A Trakt history item as the index keeps it, or null if it isn't an episode play.
function playOf(h) {
  const show = h && h.show;
  const ep = h && h.episode;
  const id = show && show.ids && show.ids.trakt;
  if (!Number.isInteger(h && h.id) || !id || !ep || !Number.isInteger(ep.season) || !Number.isInteger(ep.number) || typeof h.watched_at !== 'string') return null;
  return { hid: h.id, show: id, title: show.title || '', season: ep.season, number: ep.number, at: h.watched_at };
}

// Adds plays (any order) to the index. Returns how many were new.
export function indexPlays(index, items) {
  let added = 0;
  const known = new Set(index.newestIds);
  for (const h of items) {
    const p = playOf(h);
    if (!p) continue;
    if (index.newestAt && (p.at < index.newestAt || (p.at === index.newestAt && known.has(p.hid)))) continue;
    const sh = index.shows[p.show] || (index.shows[p.show] = { t: p.title, e: {} });
    if (p.title) sh.t = p.title;
    const k = `${p.season}.${p.number}`;
    sh.e[k] = (sh.e[k] || 0) + 1;
    const day = ctDay(p.at);
    index.perDay[day] = (index.perDay[day] || 0) + 1;
    index.total++;
    index.recent.push({ hid: p.hid, show: p.show, title: p.title, season: p.season, number: p.number, at: p.at });
    added++;
  }
  index.recent.sort((a, b) => b.at.localeCompare(a.at) || b.hid - a.hid);
  index.recent = index.recent.slice(0, RECENT_KEEP);
  // The newest minute and the plays in it, for the next incremental read.
  let newest = index.newestAt;
  for (const r of index.recent) if (!newest || r.at > newest) newest = r.at;
  if (newest !== index.newestAt) { index.newestAt = newest; index.newestIds = []; }
  index.newestIds = [...new Set([...index.newestIds, ...index.recent.filter((r) => r.at === index.newestAt).map((r) => r.hid)])];
  return added;
}

// Takes one play out (Undo). False when the index never had it.
export function unindexPlay(index, hid) {
  const i = index.recent.findIndex((r) => r.hid === hid);
  if (i < 0) return false;
  const r = index.recent[i];
  index.recent.splice(i, 1);
  const sh = index.shows[r.show];
  const k = `${r.season}.${r.number}`;
  if (sh && sh.e[k]) { if (--sh.e[k] <= 0) delete sh.e[k]; }
  const day = ctDay(r.at);
  if (index.perDay[day]) { if (--index.perDay[day] <= 0) delete index.perDay[day]; }
  index.total = Math.max(0, index.total - 1);
  index.newestIds = index.newestIds.filter((x) => x !== hid);
  return true;
}

// The header's "X shows watched over Y seasons and counting" (mytv.html):
// every show with a regular (season > 0) play, and every distinct season of
// those shows with one, summed over all shows. From the whole history, so
// dropped shows count (they were watched) and bulk-add days do too (they
// record real viewing, just on the wrong day). Built with the model only: a
// ✓ that starts a new show or season shows up when the cache next rebuilds.
export function watchedTotals(index) {
  let shows = 0, seasons = 0;
  for (const sh of Object.values((index && index.shows) || {})) {
    const s = new Set(Object.keys(sh.e || {}).map((k) => Number(k.split('.')[0])).filter((n) => n > 0));
    if (s.size) { shows++; seasons += s.size; }
  }
  return { showsWatched: shows, seasonsWatched: seasons };
}

// Distinct regular (season > 0) episodes watched, per show.
function regularCount(index, id) {
  const sh = index && index.shows[id];
  if (!sh) return 0;
  return Object.keys(sh.e).filter((k) => !k.startsWith('0.')).length;
}

const historyPath = (page, extra = '') => `/sync/history/episodes?page=${page}&limit=${HISTORY_PAGE}${extra}`;

async function historyPage(ctx, page, extra) {
  const r = await traktGet({ ...ctx, path: historyPath(page, extra) });
  if (r.status !== 200 || !Array.isArray(r.body)) throw Object.assign(new Error(`Trakt answered HTTP ${r.status} for page ${page} of the history.`), { status: 502 });
  return { items: r.body, pages: Number(r.headers['x-pagination-page-count']) || 1, count: Number(r.headers['x-pagination-item-count']) };
}

// Every page, a few at a time.
async function readAllHistory(ctx) {
  const first = await historyPage(ctx, 1, '');
  const items = [...first.items];
  let next = 2;
  await Promise.all(Array.from({ length: HISTORY_CONCURRENCY }, async () => {
    while (next <= first.pages) {
      const page = next++;
      items.push(...(await historyPage(ctx, page, '')).items);
    }
  }));
  return { items, count: first.count };
}

// The index, brought up to date: incremental when it can be, rebuilt when not.
export async function syncHistoryIndex(ctx) {
  const saved = await ctx.kv.get(HISTORY_KEY);
  let index = saved && saved.v === INDEX_VERSION ? saved : null;
  let rebuilt = false;
  if (index && index.newestAt) {
    // New plays since the newest one counted (start_at is inclusive).
    const since = `&start_at=${encodeURIComponent(index.newestAt)}`;
    const first = await historyPage(ctx, 1, since);
    const items = [...first.items];
    for (let page = 2; page <= first.pages; page++) items.push(...(await historyPage(ctx, page, since)).items);
    indexPlays(index, items);
    // Trakt's total: anything else (a play removed elsewhere) means rebuild.
    const total = (await historyPage(ctx, 1, '')).count;
    if (!Number.isFinite(total) || total !== index.total) index = null;
  }
  if (!index) {
    const all = await readAllHistory(ctx);
    index = emptyIndex();
    indexPlays(index, all.items);
    rebuilt = true;
  }
  await ctx.kv.set(HISTORY_KEY, index).catch(() => {});
  return { index, rebuilt };
}

// Which card one (not dropped) show belongs on, and its row there. A progress
// read, when there is one, wins over the sync list's counts.
export const SHOW_LISTS = ['watching', 'stalled', 'caughtUp', 'finished'];
export function placeShow(row, p, now) {
  const aired = p && Number(p.aired) ? Number(p.aired) : row.aired;
  const done = p && p.completed != null ? Number(p.completed) : row.watched;
  const base = { ...row, aired, watched: done };
  delete base.next;
  // A held show is waiting for its US season: Caught up, even when its
  // home country has nothing aired yet or the show has ended there.
  if (row.hold && p && done >= aired) return { list: 'caughtUp', row: base };
  if (aired > 0 && done >= aired) {
    const ended = row.status === 'ended' || row.status === 'canceled';
    return { list: ended ? 'finished' : 'caughtUp', row: base };
  }
  // A show started from Want to watch (STARTED_KEY) with no play yet is in Watching.
  const recent = row.lastWatched ? now - Date.parse(row.lastWatched) <= RECENT_DAYS * DAY_MS : !!row.startedAt;
  const ne = p && p.next_episode;
  const next = ne ? { season: ne.season, number: ne.number, title: ne.title || null, firstAired: ne.first_aired || null } : (row.next || null);
  // Stalled keeps its next episode when it has one (the page lists it in
  // Watching, after the recent shows, with a ✓).
  if (!recent) return { list: 'stalled', row: next ? { ...base, next } : base };
  return { list: 'watching', row: { ...base, next } };
}

// Want to watch's order: shows yet to premiere first, soonest premiere first;
// then the rest (already aired, or no date yet) newest added first. "Yet to
// premiere" is Trakt's first_aired after now, so a show leaves the front on
// the first rebuild after its premiere. In place; returns the rows.
export function sortWatchlist(rows, now) {
  const soon = (r) => (r.firstAired && Date.parse(r.firstAired) > now ? r.firstAired : null);
  return rows.sort((a, b) => {
    const sa = soon(a), sb = soon(b);
    if (sa && sb) return sa.localeCompare(sb) || (b.listedAt || '').localeCompare(a.listedAt || '');
    if (sa || sb) return sa ? -1 : 1;
    return (b.listedAt || '').localeCompare(a.listedAt || '');
  });
}

export function buildShowsModel({ watched = [], dropped = [], watchlist = [], calendar = [], anticipated = [], popular = [], newest = [], ignoredAnticipated = {}, progress = {}, index = emptyIndex(), ratings = [], holds = {}, started = {}, now = Date.now() }) {
  const held = activeHolds(holds, now);
  const heldShows = []; // weekly holds, for their US days in Airing soon
  const droppedIds = new Set(dropped.map(idOf).filter(Boolean));
  const out = { watching: [], stalled: [], caughtUp: [], finished: [], dropped: [], watchlist: [], upcoming: [], anticipated: [], popular: [], newest: [], history: null, stats: null, builtAt: new Date(now).toISOString() };
  for (const item of watched) {
    const show = item.show || {};
    const id = show.ids && show.ids.trakt;
    if (!id) continue;
    const row = { ...brief(show), watched: regularCount(index, id), aired: Number(show.aired_episodes) || 0, status: show.status || null, lastWatched: item.last_watched_at || null };
    if (droppedIds.has(id)) { out.dropped.push(row); continue; }
    if (started[id]) row.startedAt = started[id].at;
    if (held[id] && held[id].weekly) heldShows.push({ show, p: progress[id], hold: held[id] });
    const placed = placeHeld(row, progress[id], held[id], now);
    out[placed.list].push(placed.row);
  }
  // Started shows with no play yet: Watching, next episode from their progress read.
  const inWatched = new Set(watched.map(idOf).filter(Boolean));
  for (const [key, st] of Object.entries(started)) {
    const id = Number(key);
    if (!st || inWatched.has(id) || droppedIds.has(id)) continue;
    const row = { ...st.row, id, watched: 0, lastWatched: null, startedAt: st.at };
    const placed = placeHeld(row, progress[id], held[id], now);
    out[placed.list].push(placed.row);
  }
  // Dropped shows never watched (Archive-only) still belong on Dropped.
  const inDropped = new Set(out.dropped.map((r) => r.id));
  for (const item of dropped) {
    const id = idOf(item);
    if (id && !inDropped.has(id)) { out.dropped.push({ ...brief(item.show), watched: 0, aired: 0, status: null, lastWatched: null }); inDropped.add(id); }
  }
  const byLast = (a, b) => (b.lastWatched || b.startedAt || '').localeCompare(a.lastWatched || a.startedAt || '');
  for (const k of ['watching', 'stalled', 'caughtUp', 'finished', 'dropped']) out[k].sort(byLast);

  for (const item of watchlist) {
    if (!item.show || !idOf(item)) continue;
    if (started[idOf(item)]) continue; // started: in Watching, even if Trakt still lists it
    out.watchlist.push({ ...brief(item.show), listedAt: item.listed_at || null, status: item.show.status || null, aired: Number(item.show.aired_episodes) || 0, firstAired: item.show.first_aired || null });
  }
  sortWatchlist(out.watchlist, now);

  for (const c of calendar) {
    const id = idOf(c);
    if (!id || droppedIds.has(id) || !c.episode) continue;
    // A held season airs abroad before its US date: not "soon" for you.
    const h = held[id];
    if (h && !h.weekly && c.episode.season >= h.season && ctDay(c.first_aired) < h.until) continue;
    if (h && h.weekly && (c.episode.season > h.season || (c.episode.season === h.season && ctDay(c.first_aired) < usEpisodeDay(h, c.episode.number)))) continue;
    // Watched early (Airing soon's ✓, before it aired): not "soon" any more.
    const seen = index.shows && index.shows[id];
    if (seen && seen.e && seen.e[`${c.episode.season}.${c.episode.number}`] > 0) continue;
    out.upcoming.push({ ...brief(c.show), firstAired: c.first_aired, season: c.episode.season, number: c.episode.number, episodeTitle: c.episode.title || null });
  }
  // A weekly hold's US days instead, from its progress read (its episodes
  // aired abroad): today through the calendar's window. No time of day,
  // so usDay marks them; firstAired is that CT day's midday for sorting. Each
  // carries its hold, so the row reads "US: weekly from …", not "Set US date".
  const lastDay = ctDay(now + (CALENDAR_DAYS - 1) * DAY_MS);
  for (const { show, p, hold } of heldShows) {
    const s = p && Array.isArray(p.seasons) ? p.seasons.find((x) => x && x.number === hold.season) : null;
    if (!s) continue;
    const nums = Array.isArray(s.episodes) && s.episodes.length ? s.episodes.map((e) => e && e.number).filter(Number.isInteger) : Array.from({ length: Number(s.aired) || 0 }, (_, i) => i + 1);
    const seen = index.shows && index.shows[show.ids.trakt];
    for (const n of nums) {
      const day = usEpisodeDay(hold, n);
      if (day < ctDay(now) || day > lastDay) continue;
      if (seen && seen.e && seen.e[`${hold.season}.${n}`] > 0) continue;
      out.upcoming.push({ ...brief(show), firstAired: `${day}T18:00:00.000Z`, usDay: day, season: hold.season, number: n, episodeTitle: null, hold });
    }
  }
  out.upcoming.sort((a, b) => (a.firstAired || '').localeCompare(b.firstAired || ''));

  // Anticipated and Popular: Trakt's charts in their own order. null when
  // the read failed, so the page can tell that from an empty chart. Shows
  // ignored with − (either card) and genres the manager never watches
  // (ANTICIPATED_SKIP_GENRES) are left out. Anticipated's items are
  // { list_count, show }; Popular's are bare shows. Newest's are calendar
  // entries ({ first_aired, episode, show }), put newest first here: only
  // what has premiered by now, each show once, at its latest season (the
  // windows overlap by a day, and a show can start two seasons in 90 days).
  // `premiere` is that season and its date; firstAired stays the show's own.
  let premiered = null;
  if (newest !== null) {
    const aired = (a) => Date.parse((a && (a.first_aired || (a.show && a.show.first_aired))) || '');
    const seen = new Set();
    premiered = newest.filter((a) => aired(a) <= now).sort((a, b) => aired(b) - aired(a))
      .filter((a) => { const id = idOf(a); return id && !seen.has(id) && seen.add(id); })
      .map((a) => ({ show: a.show, premiere: { season: (a.episode && a.episode.season) || null, at: a.first_aired || a.show.first_aired } }));
  }
  for (const [key, items] of [['anticipated', anticipated], ['popular', popular], ['newest', premiered]]) {
    if (items === null) { out[key] = null; continue; }
    for (const a of items) {
      const show = a && (a.show || (a.ids ? a : null));
      const id = show && show.ids && show.ids.trakt;
      if (!id || ignoredAnticipated[id]) continue;
      if ((Array.isArray(show.genres) ? show.genres : []).some((g) => ANTICIPATED_SKIP_GENRES.includes(g) || (key === 'newest' && NEWEST_SKIP_GENRES.includes(g)))) continue;
      if (key === 'newest' && !newestChannel(show)) continue;
      out[key].push({ ...brief(show), firstAired: show.first_aired || null, status: show.status || null, ...(key === 'anticipated' ? { listCount: Number(a.list_count) || 0 } : {}), ...(key === 'newest' ? { premiere: a.premiere } : {}) });
    }
  }

  // Your rating of each show (Trakt's 1–10), on every row that has one.
  const rated = new Map();
  for (const r of ratings) { const id = idOf(r); if (id && Number.isInteger(r.rating)) rated.set(id, r.rating); }
  if (rated.size) for (const k of [...SHOW_LISTS, 'dropped', 'watchlist']) for (const row of out[k]) if (rated.has(row.id)) row.rating = rated.get(row.id);

  // History: plays per year (CT day of the play), without the bulk-add days
  // or the undated plays (UNKNOWN_DAY), both still in totalEpisodes.
  const days = Object.entries(index.perDay).filter(([d]) => d !== UNKNOWN_DAY);
  const unknownEpisodes = index.perDay[UNKNOWN_DAY] || 0;
  const bulkDays = days.filter(([, n]) => n > BULK_DAY).map(([d, n]) => ({ day: d, episodes: n })).sort((a, b) => a.day.localeCompare(b.day));
  const bulk = new Set(bulkDays.map((b) => b.day));
  const perYear = {};
  for (const [d, n] of days) {
    if (bulk.has(d)) continue;
    const y = d.slice(0, 4);
    perYear[y] = (perYear[y] || 0) + n;
  }
  const recent = index.recent.filter((r) => !droppedIds.has(r.show)).slice(0, 12)
    .map((r) => ({ id: r.show, title: r.title, season: r.season, number: r.number, at: r.at, historyId: r.hid }));
  out.history = {
    perYear: Object.keys(perYear).sort().map((y) => ({ year: Number(y), episodes: perYear[y] })),
    bulkDays,
    bulkEpisodes: bulkDays.reduce((n, b) => n + b.episodes, 0),
    unknownEpisodes,
    totalEpisodes: index.total,
    ...watchedTotals(index),
    recent,
  };
  const thisYear = String(ctYear(now));
  out.stats = {
    watching: out.watching.length,
    episodesThisYear: perYear[thisYear] || 0,
    finished: out.finished.length,
    watchlist: out.watchlist.length,
  };
  return out;
}

// Every page of a paged Trakt list.
async function getAll(ctx, path) {
  const items = [];
  for (let page = 1; page <= 50; page++) {
    const r = await traktGet({ ...ctx, path: `${path}${path.includes('?') ? '&' : '?'}page=${page}&limit=100` });
    if (r.status !== 200 || !Array.isArray(r.body)) throw Object.assign(new Error(`Trakt answered HTTP ${r.status} for ${path.split('?')[0]}.`), { status: 502 });
    items.push(...r.body);
    const count = Number(r.headers['x-pagination-page-count']);
    if (r.headers['x-pagination-page-count'] != null ? page >= count : r.body.length < 100) return items;
  }
  return items;
}

// A store wrapper that reads the token once per request, not once per Trakt call.
function memoKv(kv) {
  const seen = new Map();
  return {
    get: async (k) => { if (!seen.has(k)) seen.set(k, await kv.get(k)); return seen.get(k); },
    set: async (k, v, ttl) => { seen.set(k, v); return kv.set(k, v, ttl); },
    del: async (k) => { seen.delete(k); return kv.del(k); },
  };
}

export async function loadShows({ kv, fetchFn, clientId, tmdbToken, refresh = false, now = Date.now() }) {
  if (!refresh) {
    const cached = await kv.get(SHOWS_CACHE_KEY);
    if (cached && cached.builtAt) return { ...cached, cached: true };
  }
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now };
  // Settle the token first, alone: the reads below run side by side, and an
  // expired token would have each of them spend the single-use refresh token
  // at once. memoKv keeps the fresh pair, so they all reuse it.
  await accessToken(ctx);
  // From the UTC day before, for 16 days: the page shows local days, and the
  // viewer's today and next 13 days fall inside that in any time zone.
  const calendarStart = new Date(now - DAY_MS).toISOString().slice(0, 10);
  let [{ index, rebuilt }, watched, dropped, watchlist, calendarAnswer, ratings, anticipated, popularAnswer, newest] = await Promise.all([
    syncHistoryIndex(ctx),
    getAll(ctx, '/sync/watched/shows?extended=full,images'),
    getAll(ctx, '/users/hidden/dropped?type=show'),
    getAll(ctx, '/sync/watchlist/shows?extended=full,images'),
    traktGet({ ...ctx, path: `/calendars/my/shows/${calendarStart}/${CALENDAR_DAYS}?extended=full,images` }),
    // Ratings are extra: a failed read leaves the stars off, not the page.
    getAll(ctx, '/sync/ratings/shows').catch(() => []),
    // So is Anticipated (null: the card says it couldn't load).
    getAll(ctx, '/shows/anticipated?extended=full,images').catch(() => null),
    // And Popular, its top POPULAR_LIMIT in one read (not every page).
    traktGet({ ...ctx, path: `/shows/popular?extended=full,images&page=1&limit=${POPULAR_LIMIT}` }).catch(() => null),
    // And Newest. One window lost loses the card (null), not a silent gap in it.
    Promise.all(newestPaths(now).map(async (path) => {
      const r = await traktGet({ ...ctx, path });
      if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`HTTP ${r.status}`);
      return r.body;
    })).then((windows) => windows.flat()).catch(() => null),
  ]);
  const popular = popularAnswer && popularAnswer.status === 200 && Array.isArray(popularAnswer.body) ? popularAnswer.body : null;
  const holds = (await kv.get(HOLDS_KEY).catch(() => null)) || {};
  const started = (await kv.get(STARTED_KEY).catch(() => null)) || {};
  const ignoredAnticipated = (await kv.get(ANTICIPATED_IGNORED_KEY).catch(() => null)) || {};
  // Our own recent drops and restores win over Trakt's hidden list, which
  // it serves stale for a while after a change (see HIDDEN_PENDING_KEY).
  dropped = applyPendingHidden(dropped, (await kv.get(HIDDEN_PENDING_KEY).catch(() => null)) || {}, now);
  const calendar = calendarAnswer.status === 200 && Array.isArray(calendarAnswer.body) ? calendarAnswer.body : [];

  // Progress only for shows that look in progress and recent (see the header).
  const first = buildShowsModel({ watched, dropped, watchlist: [], calendar: [], index, now });
  // A held show always gets one: placing it needs its seasons.
  const heldIds = Object.keys(activeHolds(holds, now)).map(Number);
  const watchedIds = new Set(watched.map(idOf).filter(Boolean));
  const startedIds = Object.keys(started).map(Number).filter((id) => !watchedIds.has(id));
  // Watching first, then Stalled (the page lists both in Watching, each with
  // a ✓ once its next episode is known), MAX_PROGRESS in all.
  const ids = [...new Set([...[...first.watching, ...first.stalled].slice(0, MAX_PROGRESS).map((r) => r.id), ...heldIds, ...startedIds])];
  const progress = {};
  let i = 0;
  await Promise.all(Array.from({ length: PROGRESS_CONCURRENCY }, async () => {
    while (i < ids.length) {
      const id = ids[i++];
      const r = await traktGet({ ...ctx, path: `/shows/${id}/progress/watched?hidden=false&specials=false` }).catch(() => null);
      if (r && r.status === 200 && r.body) progress[id] = r.body;
    }
  }));
  const model = buildShowsModel({ watched, dropped, watchlist, calendar, anticipated, popular, newest, ignoredAnticipated, progress, index, ratings, holds, started, now });
  model.progressRead = ids.length;
  model.historyRebuilt = rebuilt;
  model.posters = await addPosters(model, { kv, fetchFn, tmdbToken });
  await kv.set(SHOWS_CACHE_KEY, model, CACHE_SECONDS).catch(() => {});
  await kv.set(SHOWS_LAST_KEY, model).catch(() => {});
  return { ...model, cached: false };
}

// The logged-out Shows tab: the cache while it's fresh, else the last model
// built (its builtAt says how old), never a Trakt read. 503 until a logged-in
// load has built one.
export async function publicShows({ kv }) {
  const cached = await kv.get(SHOWS_CACHE_KEY).catch(() => null);
  if (cached && cached.builtAt) return { ...cached, cached: true };
  const last = await kv.get(SHOWS_LAST_KEY).catch(() => null);
  if (last && last.builtAt) return { ...last, cached: true };
  throw Object.assign(new Error('myTV has nothing to show yet. Check back soon.'), { status: 503 });
}

// ---- The watched button and its Undo --------------------------------------
// markWatched records one episode as watched now, then patches the cached
// model in place (the show's row and card, the totals, History) so the page
// moves on to the next episode without the full read loadShows does. With no
// cached model (expired) it rebuilds from Trakt after the write instead.
//
// NEVER retried: an unanswered history-add may still have been recorded, and
// a second one is a second play. A write that fails says so and leaves the
// checking to the person (the refresh button).
//
// Undo removes the one play by its Trakt history id, read back right after
// the write (/sync/history/shows/:id, newest first; accepted only if it is
// the episode just sent). No id, no Undo: removing by episode would erase
// every play of it, rewatches included.
//
// Trakt may serve a progress read from just before the write. If the read
// still shows the episode as next (or, after Undo, not as next), it is read
// once more; still behind, the counts are adjusted by one, the next episode
// is left unknown, and the answer says `behind: true` so the page can say so.
const BEHIND_RETRY_MS = 1500;

function findRow(model, id) {
  for (const list of [...SHOW_LISTS, 'dropped']) {
    const i = (model[list] || []).findIndex((r) => r.id === id);
    if (i >= 0) return { list, index: i, row: model[list][i] };
  }
  return null;
}

// A patched model keeps its first expiry: re-saving it for a full
// CACHE_SECONDS each time let a busy evening of ✓s keep one calendar (and
// everything else read with it) alive past midnight.
async function savePatched(kv, model, now) {
  const left = Math.ceil(CACHE_SECONDS - (now - Date.parse(model.builtAt)) / 1000);
  if (left >= 1) await kv.set(SHOWS_CACHE_KEY, model, left).catch(() => {});
  else await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  await kv.set(SHOWS_LAST_KEY, model).catch(() => {});
}

function restats(model, now) {
  const thisYear = ctYear(now);
  const y = (model.history.perYear || []).find((e) => e.year === thisYear);
  model.stats = { watching: model.watching.length, episodesThisYear: y ? y.episodes : 0, finished: model.finished.length, watchlist: model.watchlist.length };
}

function countThisYear(model, now, delta) {
  const year = ctYear(now);
  const per = model.history.perYear;
  let e = per.find((x) => x.year === year);
  if (!e) { e = { year, episodes: 0 }; per.push(e); per.sort((a, b) => a.year - b.year); }
  e.episodes = Math.max(0, e.episodes + delta);
  model.history.totalEpisodes = Math.max(0, model.history.totalEpisodes + delta);
}

// Re-place one show from a progress read (or the fallback) and keep its card sorted.
function replace(model, found, row, p, now) {
  model[found.list].splice(found.index, 1);
  const placed = placeHeld(row, p, row.hold, now);
  const list = model[placed.list];
  const key = (r) => r.lastWatched || r.startedAt || '';
  const at = list.findIndex((r) => key(r) < key(placed.row));
  list.splice(at < 0 ? list.length : at, 0, placed.row);
  return placed;
}

async function readProgress(ctx, id, ok) {
  const path = `/shows/${id}/progress/watched?hidden=false&specials=false`;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, ctx.retryMs ?? BEHIND_RETRY_MS));
    const r = await traktGet({ ...ctx, path }).catch(() => null);
    const p = r && r.status === 200 && r.body ? r.body : null;
    if (p && ok(p)) return { p, behind: false };
  }
  return { p: null, behind: true };
}

const sameEp = (ne, season, number) => !!ne && ne.season === season && ne.number === number;
const isEpisodeNumber = (v) => Number.isInteger(v) && v >= 0 && v < 10000;

export async function markWatched({ kv, fetchFn, clientId, tmdbToken, show, season, number, unlist = false, now = Date.now(), retryMs }) {
  if (!(Number.isInteger(show) && show > 0) || !isEpisodeNumber(season) || !isEpisodeNumber(number)) {
    throw Object.assign(new Error('Nothing was sent to Trakt — show, season and number must be whole numbers.'), { status: 400 });
  }
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now, retryMs };
  const watchedAt = new Date(Math.floor(now / 1000) * 1000).toISOString();
  let answer;
  try {
    answer = await traktWrite({ ...ctx, action: 'history-add', body: { shows: [{ ids: { trakt: show }, seasons: [{ number: season, episodes: [{ number, watched_at: watchedAt }] }] }] } });
  } catch (err) {
    if (err.status) throw err;
    // No answer: it may have been recorded. Never retried (see above).
    throw Object.assign(new Error(`Trakt didn't answer (${err.message}), so it may or may not have recorded it. Refresh to check before marking it again.`), { status: 504 });
  }
  const added = (answer.body && answer.body.added && answer.body.added.episodes) || 0;
  if (!added) throw Object.assign(new Error(`Trakt didn't add ${epName(season, number)} (it may not exist on Trakt).`), { status: 422 });
  // The write changed Trakt: whatever happens next, the old cache is wrong.
  const cached = await kv.get(SHOWS_CACHE_KEY);
  await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  // A show on the watchlist leaves it once started (the page sends `unlist`
  // for any ✓ on a listed show, search's ✓ S01E01 included). Best effort:
  // the play is recorded either way, and a failure only leaves it listed.
  let unlisted = false;
  if (unlist) {
    unlisted = await traktWrite({ ...ctx, action: 'watchlist-remove', body: { shows: [{ ids: { trakt: show } }] } }).then(() => true, () => false);
    if (unlisted && cached && cached.watchlist) cached.watchlist = cached.watchlist.filter((r) => r.id !== show);
  }

  // The play's history id, for Undo.
  let historyId = null;
  const h = await traktGet({ ...ctx, path: `/sync/history/shows/${show}?limit=1` }).catch(() => null);
  const top = h && h.status === 200 && Array.isArray(h.body) ? h.body[0] : null;
  if (top && top.episode && top.episode.season === season && top.episode.number === number && Number.isInteger(top.id)) historyId = top.id;

  // No cached model, or a show it doesn't hold yet (started from search):
  // rebuild, so the show lands on its card with its progress.
  if (!cached || !cached.builtAt || !findRow(cached, show)) {
    const model = await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now });
    return { model, historyId, behind: false, rebuilt: true, unlisted };
  }
  const model = cached;
  const found = findRow(model, show);
  const { p, behind } = await readProgress(ctx, show, (pr) => !sameEp(pr.next_episode, season, number));
  if (found && found.list !== 'dropped') {
    const before = found.row;
    const row = { ...before, lastWatched: watchedAt };
    const fallback = behind ? { aired: before.aired, completed: Math.min(before.aired, before.watched + 1), next_episode: null } : p;
    if (behind) row.next = null;
    replace(model, found, row, fallback, now);
  }
  const title = found ? found.row.title : '';
  // prevLastWatched lets Undo put the show's last watch (and its place in the card) back.
  const prevLastWatched = found ? found.row.lastWatched || null : null;
  // Watched before it aired (Airing soon's ✓): it leaves Airing soon, and
  // the entry keeps it so Undo can put it back.
  const ui = (model.upcoming || []).findIndex((r) => r.id === show && r.season === season && r.number === number);
  const upcoming = ui >= 0 ? model.upcoming.splice(ui, 1)[0] : undefined;
  model.history.recent = [{ id: show, title, season, number, at: watchedAt, historyId, prevLastWatched, ...(upcoming ? { upcoming } : {}) }, ...model.history.recent].slice(0, 12);
  countThisYear(model, now, 1);
  restats(model, now);
  await savePatched(kv, model, now);
  return { model: { ...model, cached: false }, historyId, behind, unlisted };
}

export async function unmarkWatched({ kv, fetchFn, clientId, tmdbToken, show, season, number, historyId, relist = false, now = Date.now(), retryMs }) {
  if (!(Number.isInteger(show) && show > 0) || !isEpisodeNumber(season) || !isEpisodeNumber(number) || !(Number.isInteger(historyId) && historyId > 0)) {
    throw Object.assign(new Error('Nothing was sent to Trakt — Undo needs the show, the episode and its history id.'), { status: 400 });
  }
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now, retryMs };
  const answer = await traktWrite({ ...ctx, action: 'history-remove', body: { ids: [historyId] } });
  const deleted = (answer.body && answer.body.deleted && answer.body.deleted.episodes) || 0;
  const cached = await kv.get(SHOWS_CACHE_KEY);
  await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  if (!deleted) throw Object.assign(new Error('Trakt had no such play to remove (already undone?). Refresh to see where things stand.'), { status: 409 });
  // If a load indexed the play meanwhile, take it out, or the index's total
  // would disagree with Trakt's and the next load would rebuild it whole.
  const idx = await kv.get(HISTORY_KEY).catch(() => null);
  if (idx && idx.v && unindexPlay(idx, historyId)) await kv.set(HISTORY_KEY, idx).catch(() => {});
  // Undoing the ✓ that took a show off the watchlist puts it back, and
  // rebuilds (it may have no plays left, and so belong on no other card).
  if (relist) {
    const relisted = await traktWrite({ ...ctx, action: 'watchlist-add', body: { shows: [{ ids: { trakt: show } }] } }).then(() => true, () => false);
    return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }), behind: false, rebuilt: true, relisted };
  }
  if (!cached || !cached.builtAt) {
    return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }), behind: false, rebuilt: true };
  }
  const model = cached;
  const found = findRow(model, show);
  const { p, behind } = await readProgress(ctx, show, (pr) => sameEp(pr.next_episode, season, number) || Number(pr.completed) < (found ? found.row.watched : Infinity));
  if (found && found.list !== 'dropped') {
    const before = found.row;
    // The last watch before this play, kept on its Recently watched entry;
    // without one (a later play, or the entry scrolled off) it stays as is.
    const entry = model.history.recent.find((r) => r.historyId === historyId);
    const lastWatched = entry && entry.prevLastWatched !== undefined && before.lastWatched === entry.at ? entry.prevLastWatched : before.lastWatched;
    const fallback = behind ? { aired: before.aired, completed: Math.max(0, before.watched - 1), next_episode: { season, number, title: null } } : p;
    replace(model, found, { ...before, lastWatched }, fallback, now);
  }
  // An episode watched early goes back in Airing soon.
  const undone = model.history.recent.find((r) => r.historyId === historyId);
  if (undone && undone.upcoming && !model.upcoming.some((r) => r.id === show && r.season === season && r.number === number)) {
    model.upcoming.push(undone.upcoming);
    model.upcoming.sort((a, b) => (a.firstAired || '').localeCompare(b.firstAired || ''));
  }
  model.history.recent = model.history.recent.filter((r) => r.historyId !== historyId);
  countThisYear(model, now, -1);
  restats(model, now);
  await savePatched(kv, model, now);
  return { model: { ...model, cached: false }, behind };
}

// ---- Ratings ---------------------------------------------------------------------
// A show's rating is Trakt's whole number 1–10, shown as 0.5–5 stars; 0 clears
// it (/sync/ratings/remove). Re-rating is the same add: Trakt keeps the
// latest. The cached model is patched (the rating on every row of the show),
// keeping its expiry; with no cache it is rebuilt.
export async function rateShow({ kv, fetchFn, clientId, tmdbToken, show, rating, now = Date.now() }) {
  if (!(Number.isInteger(show) && show > 0)) throw Object.assign(new Error('Nothing was sent to Trakt — show must be a Trakt id.'), { status: 400 });
  if (!(Number.isInteger(rating) && rating >= 0 && rating <= 10)) throw Object.assign(new Error('Nothing was sent to Trakt — rating must be 0 (clear) to 10.'), { status: 400 });
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now };
  const answer = rating
    ? await traktWrite({ ...ctx, action: 'rating-add', body: { shows: [{ ids: { trakt: show }, rating }] } })
    : await traktWrite({ ...ctx, action: 'rating-remove', body: { shows: [{ ids: { trakt: show } }] } });
  const b = answer.body || {};
  const nf = (b.not_found && b.not_found.shows) || [];
  if (rating && nf.length) throw Object.assign(new Error('Trakt didn\'t rate it (it may not know that show).'), { status: 422 });
  const cached = await kv.get(SHOWS_CACHE_KEY);
  if (!cached || !cached.builtAt) {
    await kv.del(SHOWS_CACHE_KEY).catch(() => {});
    return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }), rating };
  }
  for (const k of [...SHOW_LISTS, 'dropped', 'watchlist']) {
    for (const row of cached[k] || []) if (row.id === show) { if (rating) row.rating = rating; else delete row.rating; }
  }
  await savePatched(kv, cached, now);
  return { model: { ...cached, cached: false }, rating };
}

// ---- Setting a hold ------------------------------------------------------------
// { show, season, until, weekly, premiere } sets or replaces a show's hold (until: a
// CT day, YYYY-MM-DD, at most MAX_HOLD_DAYS ahead: after today for a season
// hold, within the last WEEKLY_HOLD_WEEKS for a weekly one's premiere);
// until: null clears it.
// Nothing goes to Trakt: the hold is ours (HOLDS_KEY), and the model is
// rebuilt, since placing the show needs its progress read.
export function validateHold({ show, season, until, weekly, premiere }, now) {
  if (!(Number.isInteger(show) && show > 0)) return 'show must be a Trakt id.';
  if (until === null) return null;
  if (!(Number.isInteger(season) && season >= 1 && season <= 200)) return 'season must be a whole number from 1.';
  if (typeof until !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(until)) return 'the US date must be YYYY-MM-DD.';
  const t = Date.parse(`${until}T12:00:00Z`);
  if (isNaN(t) || new Date(t).toISOString().slice(0, 10) !== until) return 'that US date doesn\'t exist.';
  const today = ctDay(now);
  if (weekly !== undefined && typeof weekly !== 'boolean') return 'weekly must be true or false.';
  if (premiere !== undefined && premiere !== null) {
    if (!weekly) return 'episodes at premiere needs a weekly run.';
    if (!(Number.isInteger(premiere) && premiere >= 1 && premiere <= MAX_PREMIERE_EPISODES)) return `episodes at premiere must be a whole number from 1 to ${MAX_PREMIERE_EPISODES}.`;
  }
  if (weekly) { if (addDays(until, 7 * WEEKLY_HOLD_WEEKS) <= today) return 'the US premiere must be within the last year.'; }
  else if (until <= today) return 'the US date must be after today (for a US run already started, tick weekly).';
  if (t - Date.parse(`${today}T12:00:00Z`) > MAX_HOLD_DAYS * DAY_MS) return 'the US date is too far ahead.';
  return null;
}
export async function setHold({ kv, fetchFn, clientId, tmdbToken, show, season, until, weekly, premiere, now = Date.now() }) {
  const bad = validateHold({ show, season, until, weekly, premiere }, now);
  if (bad) throw Object.assign(new Error(`Not saved — ${bad}`), { status: 400 });
  const holds = activeHolds((await kv.get(HOLDS_KEY)) || {}, now); // expired ones go
  if (until === null) delete holds[show]; else holds[show] = { season, until, ...(weekly ? weeklyShape({ premiere }) : {}) };
  await kv.set(HOLDS_KEY, holds);
  await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }), hold: holds[show] || null };
}

// ---- Ignoring a chart show ------------------------------------------------------
// The − on Discover's tiles: "not interested", so the show leaves every chart
// (CHARTS) for good (one list: the key's name predates the others). Trakt has no
// such thing for its public charts, so it is ours: { [id]: { at, title } } in
// ANTICIPATED_IGNORED_KEY, read by loadShows. Ignoring patches the cached
// model (keeping its expiry); un-ignoring (the page's Undo) rebuilds it, since
// the cache no longer holds the show's row. Entries are never pruned: the
// cached charts already leave ignored shows out, so pruning against them
// erased every earlier ignore on each new − (they came back on the next
// rebuild), and a show can leave Popular's top 100 and return. The map
// grows only by the manager's clicks.
export const ANTICIPATED_IGNORED_KEY = 'tv:anticipated:ignored';
const CHARTS = ['anticipated', 'popular', 'newest'];
// Whole genres hidden from every chart, by Trakt's genre slug (extended=full).
// 'anime' is Trakt's own tag, separate from 'animation': on the 2026-12-13
// chart it marked 22 of 69 shows (One Piece, Kagurabachi, …), while US
// cartoons (ted, Dad's House) carry 'animation' and a live-action Japanese
// show (Quiztopia) neither, so both stay.
export const ANTICIPATED_SKIP_GENRES = ['anime'];
// And from Newest alone: soaps, which start a "season" every year (EastEnders'
// 43rd). Other long-running shows stay, whatever their season (manager's call).
export const NEWEST_SKIP_GENRES = ['soap'];
// Nor the channels the manager skips, nor anything on a foreign channel. Trakt gives the show's country
// but only the channel's name, so: a US show (or one with no country) is on a
// US channel, and a foreign show counts only on a channel listed here, one
// that reaches US viewers (a German show on Prime Video stays, one on ARTE
// goes). A US service missing from this list loses only its foreign shows.
const NEWEST_SKIP_CHANNELS = ['hgtv', 'travel channel', 'adult swim', 'tlc', 'food network', 'a&e', 'nickelodeon', 'disney channel', 'cartoon network', 'animal planet', 'science', 'oxygen', 'telemundo', 'history', 'national geographic', 'discovery channel'];
const US_CHANNELS = ['netflix', 'prime video', 'amazon', 'apple tv', 'apple tv+', 'disney+', 'hulu', 'hbo', 'hbo max', 'max', 'peacock', 'paramount+', 'paramount+ with showtime', 'showtime', 'starz', 'mgm+', 'amc', 'amc+', 'acorn tv', 'britbox', 'shudder', 'sundance now', 'sundancetv', 'bbc america', 'pbs', 'abc', 'cbs', 'nbc', 'fox', 'the cw', 'fx', 'fxx', 'syfy', 'usa network', 'tnt', 'tbs', 'bravo', 'discovery+', 'hallmark channel', 'hallmark+', 'roku', 'the roku channel', 'tubi', 'youtube'];
export function newestChannel(show) {
  const channel = String(show.network || '').trim().toLowerCase();
  if (NEWEST_SKIP_CHANNELS.includes(channel)) return false;
  return !show.country || String(show.country).toLowerCase() === 'us' || US_CHANNELS.includes(channel);
}
export async function ignoreAnticipated({ kv, fetchFn, clientId, tmdbToken, show, ignore = true, now = Date.now() }) {
  if (!(Number.isInteger(show) && show > 0)) throw Object.assign(new Error('Not saved — show must be a Trakt id.'), { status: 400 });
  const cached = await kv.get(SHOWS_CACHE_KEY).catch(() => null);
  const rows = cached ? CHARTS.flatMap((k) => (Array.isArray(cached[k]) ? cached[k] : [])) : [];
  // Read strictly: a failed read must not save a list holding only this show.
  const ignored = (await kv.get(ANTICIPATED_IGNORED_KEY)) || {};
  const row = rows.find((r) => r.id === show);
  if (ignore) ignored[show] = { at: new Date(now).toISOString(), title: row ? row.title : null };
  else delete ignored[show];
  await kv.set(ANTICIPATED_IGNORED_KEY, ignored);
  if (ignore && cached && cached.builtAt) {
    for (const k of CHARTS) if (Array.isArray(cached[k])) cached[k] = cached[k].filter((r) => r.id !== show);
    await savePatched(kv, cached, now);
    return { model: { ...cached, cached: false }, ignored: true };
  }
  await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }), ignored: ignore };
}

// ---- Restore -------------------------------------------------------------------
// Restore un-hides a dropped show (/users/hidden/dropped/remove) and rebuilds
// the model: the show needs a progress read to land on the right card, and
// its calendar back. A show never watched (dropped from the watchlist, e.g. a
// Television Time archive) goes back on the watchlist, or it would belong on
// no card.
const validShow = (show) => {
  if (!(Number.isInteger(show) && show > 0)) throw Object.assign(new Error('Nothing was sent to Trakt — show must be a Trakt id.'), { status: 400 });
};

// ---- Trakt's hidden list lags our writes --------------------------------------------
// Right after /users/hidden/dropped/remove, /users/hidden/dropped still lists
// the show for a while (seen 2026-12-12: a Restore rebuilt the model and the
// show stayed on Did not finish; a probe minutes later had it gone). So every
// drop and restore is also kept here, { [id]: { dropped, at, show } }, and
// for HIDDEN_PENDING_MS it overrides what Trakt answers.
export const HIDDEN_PENDING_KEY = 'tv:hidden:pending';
export const HIDDEN_PENDING_MS = 60 * 60 * 1000;
export function applyPendingHidden(dropped, pending, now) {
  const live = Object.entries(pending || {}).filter(([, e]) => e && now - Date.parse(e.at) < HIDDEN_PENDING_MS);
  if (!live.length) return dropped;
  const restored = new Set(live.filter(([, e]) => !e.dropped).map(([id]) => Number(id)));
  const out = dropped.filter((item) => !restored.has(idOf(item)));
  const have = new Set(out.map(idOf));
  for (const [id, e] of live) if (e.dropped && !have.has(Number(id))) out.push({ show: e.show || { ids: { trakt: Number(id) } } });
  return out;
}
async function notePendingHidden(kv, show, dropped, row, now) {
  const all = (await kv.get(HIDDEN_PENDING_KEY).catch(() => null)) || {};
  const keep = Object.fromEntries(Object.entries(all).filter(([, e]) => e && now - Date.parse(e.at) < HIDDEN_PENDING_MS));
  keep[show] = { dropped, at: new Date(now).toISOString(), ...(dropped && row ? { show: { title: row.title, year: row.year || null, ids: { trakt: show, slug: row.slug || null, tmdb: row.tmdb || null } } } : {}) };
  await kv.set(HIDDEN_PENDING_KEY, keep).catch(() => {});
}

// ---- Start ------------------------------------------------------------------------
// Want to watch's Start: the show moves to Watching without a play. Trakt has
// no "watching" state (its Watching is "has plays"), so a started show is
// ours: STARTED_KEY holds { at, row } by show (row: what the card needs,
// since the show is no longer on any Trakt list it reads). It leaves the
// Trakt watchlist (best effort; the model hides it from Want to watch
// anyway) and waits in Watching with its first episode next (a progress
// read). Once it has plays, Trakt's history places it as usual; the entry
// only dates when it was started. The stop button clears it.
export const STARTED_KEY = 'tv:started';
export async function startShow({ kv, fetchFn, clientId, tmdbToken, show, now = Date.now() }) {
  validShow(show);
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now };
  const cached = await kv.get(SHOWS_CACHE_KEY);
  let listed = cached && cached.builtAt ? (cached.watchlist || []).find((r) => r.id === show) : null;
  if (!listed) {
    const r = await traktGet({ ...ctx, path: `/shows/${show}?extended=full,images` });
    if (r.status !== 200 || !r.body) throw Object.assign(new Error(`Trakt answered HTTP ${r.status} for that show.`), { status: r.status === 404 ? 404 : 502 });
    listed = { ...brief(r.body), status: r.body.status || null, aired: Number(r.body.aired_episodes) || 0 };
  }
  const row = { slug: listed.slug, title: listed.title, year: listed.year, poster: listed.poster, tmdb: listed.tmdb, country: listed.country || null, network: listed.network || null, status: listed.status || null, aired: listed.aired || 0 };
  const at = new Date(Math.floor(now / 1000) * 1000).toISOString();
  const started = (await kv.get(STARTED_KEY)) || {};
  started[show] = { at, row };
  await kv.set(STARTED_KEY, started);
  const unlisted = await traktWrite({ ...ctx, action: 'watchlist-remove', body: { shows: [{ ids: { trakt: show } }] } }).then(() => true, () => false);
  if (!cached || !cached.builtAt) return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }), unlisted };
  const r = await traktGet({ ...ctx, path: `/shows/${show}/progress/watched?hidden=false&specials=false` }).catch(() => null);
  const p = r && r.status === 200 && r.body ? r.body : null;
  const model = cached;
  model.watchlist = model.watchlist.filter((x) => x.id !== show);
  const found = findRow(model, show);
  if (!found) {
    const holds = activeHolds((await kv.get(HOLDS_KEY).catch(() => null)) || {}, now);
    const fresh = { ...row, id: show, watched: 0, lastWatched: null, startedAt: at };
    // Placed like any row, at the top of its card (newest start).
    const placed = placeHeld(fresh, p, holds[show], now);
    model[placed.list].unshift(placed.row);
  }
  restats(model, now);
  await savePatched(kv, model, now);
  return { model: { ...model, cached: false }, unlisted };
}

// Start's Undo: back on the watchlist and out of STARTED_KEY. Refused once the
// show has a play, which makes it Watching on Trakt's own account. The
// watchlist add goes first, so a failure leaves the show where it was.
export async function unstartShow(args) {
  const { kv, fetchFn, clientId, tmdbToken, show, now = Date.now() } = args;
  validShow(show);
  const started = (await kv.get(STARTED_KEY)) || {};
  if (!started[show]) throw Object.assign(new Error('That show wasn\'t started here.'), { status: 409 });
  const cached = await kv.get(SHOWS_CACHE_KEY);
  const found = cached && cached.builtAt ? findRow(cached, show) : null;
  if (found && (found.row.watched > 0 || found.row.lastWatched)) throw Object.assign(new Error('It has been watched since.'), { status: 409 });
  await addToWatchlist(args);
  delete started[show];
  await kv.set(STARTED_KEY, started);
  await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }) };
}

// Did not finish: the Watching card's stop button. Hides the show on Trakt
// (POST /users/hidden/dropped) and moves its row to the cached model's
// Dropped card, taking its episodes out of Airing soon and Recently watched,
// as a fresh build would. Restore (below) undoes it. A hold stays in
// tv:holds; it only matters again if the show is restored.
const countOf = (b, k) => (b && b[k] && b[k].shows) || 0;
export async function dropShow({ kv, fetchFn, clientId, tmdbToken, show, now = Date.now() }) {
  validShow(show);
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now };
  const answer = await traktWrite({ ...ctx, action: 'drop', body: { shows: [{ ids: { trakt: show } }] } });
  if (!countOf(answer.body, 'added') && !countOf(answer.body, 'existing')) throw Object.assign(new Error('Trakt didn\'t move it (it may not know that show).'), { status: 422 });
  const before = await kv.get(SHOWS_CACHE_KEY).catch(() => null);
  const known = before && before.builtAt ? findRow(before, show) : null;
  await notePendingHidden(kv, show, true, known && known.row, now);
  // A started show stops being started (or Restore would put it back in Watching
  // rather than Want to watch).
  const started = await kv.get(STARTED_KEY).catch(() => null);
  if (started && started[show]) { delete started[show]; await kv.set(STARTED_KEY, started).catch(() => {}); }
  const cached = await kv.get(SHOWS_CACHE_KEY);
  const found = cached && cached.builtAt ? findRow(cached, show) : null;
  if (!found) {
    await kv.del(SHOWS_CACHE_KEY).catch(() => {});
    return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }) };
  }
  const model = cached;
  if (found.list !== 'dropped') {
    model[found.list].splice(found.index, 1);
    const row = { ...found.row };
    delete row.next;
    const at = model.dropped.findIndex((r) => (r.lastWatched || '') < (row.lastWatched || ''));
    model.dropped.splice(at < 0 ? model.dropped.length : at, 0, row);
  }
  model.upcoming = model.upcoming.filter((r) => r.id !== show);
  model.history.recent = model.history.recent.filter((r) => r.id !== show);
  restats(model, now);
  await savePatched(kv, model, now);
  return { model: { ...model, cached: false } };
}

export async function restoreShow({ kv, fetchFn, clientId, tmdbToken, show, now = Date.now() }) {
  validShow(show);
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now };
  const cached = await kv.get(SHOWS_CACHE_KEY);
  const found = cached && cached.builtAt ? findRow(cached, show) : null;
  await traktWrite({ ...ctx, action: 'undrop', body: { shows: [{ ids: { trakt: show } }] } });
  await notePendingHidden(kv, show, false, null, now);
  await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  // Never watched: back on the watchlist. Unknown (no cache): ask Trakt.
  let watched = found ? found.row.watched > 0 || !!found.row.lastWatched : null;
  if (watched === null) {
    const r = await traktGet({ ...ctx, path: `/sync/history/shows/${show}?limit=1` }).catch(() => null);
    watched = !(r && r.status === 200 && Array.isArray(r.body) && r.body.length === 0);
  }
  let toWatchlist = false;
  if (!watched) toWatchlist = await traktWrite({ ...ctx, action: 'watchlist-add', body: { shows: [{ ids: { trakt: show } }] } }).then(() => true, () => false);
  return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }), toWatchlist };
}

// ---- One-off: take every started show off the watchlist ---------------------
// A ✓ on a listed show unlists it (markWatched); this clears the ones started
// before that rule. "Started" = the show has a play (watched > 0 or a last
// watch), on any card, Dropped included; a never-watched dropped show stays.
// Reads a fresh model, so it judges by Trakt as it is now. `dryRun` (the
// default at the endpoint) only lists them. One write (Trakt takes 500 shows
// a write; the free watchlist holds 500), then a rebuild.
export async function clearStartedFromWatchlist({ kv, fetchFn, clientId, tmdbToken, dryRun = true, now = Date.now() }) {
  const model = await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now });
  const started = model.watchlist.filter((w) => {
    const found = findRow(model, w.id);
    return !!found && (found.row.watched > 0 || !!found.row.lastWatched);
  }).map((w) => ({ id: w.id, title: w.title, list: findRow(model, w.id).list }));
  if (dryRun || !started.length) return { dryRun, watchlist: model.watchlist.length, started };
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now };
  const answer = await traktWrite({ ...ctx, action: 'watchlist-remove', body: { shows: started.map((s) => ({ ids: { trakt: s.id } })) } });
  const b = answer.body || {};
  const deleted = (b.deleted && b.deleted.shows) || 0;
  const notFound = ((b.not_found && b.not_found.shows) || []).map((s) => s && s.ids && s.ids.trakt).filter(Boolean);
  await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  const after = await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now });
  return { dryRun: false, watchlist: model.watchlist.length, started, deleted, notFound, watchlistAfter: after.watchlist.length };
}

// ---- One-off: restore dropped shows already watched to the end ------------------
// Television Time's Archive came over as Dropped (Did not finish), finished
// shows included. Every dropped show with every aired episode watched is
// un-hidden in one write, so it lands on Finished (ended or canceled) or
// Caught up (still running). Reads a fresh model; `dryRun` (the default at
// the endpoint) only lists them. The restores are noted in
// HIDDEN_PENDING_KEY, so the rebuild after doesn't read them back as dropped.
export async function restoreWatchedDropped({ kv, fetchFn, clientId, tmdbToken, dryRun = true, now = Date.now() }) {
  const model = await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now });
  const done = model.dropped.filter((r) => r.aired > 0 && r.watched >= r.aired)
    .map((r) => ({ id: r.id, title: r.title, watched: r.watched, aired: r.aired, status: r.status }));
  if (dryRun || !done.length) return { dryRun, dropped: model.dropped.length, done };
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now };
  const deleted = [], notFound = [];
  for (let i = 0; i < done.length; i += MAX_WRITE_SHOWS_HERE) {
    const piece = done.slice(i, i + MAX_WRITE_SHOWS_HERE);
    const answer = await traktWrite({ ...ctx, action: 'undrop', body: { shows: piece.map((s) => ({ ids: { trakt: s.id } })) } });
    const b = answer.body || {};
    deleted.push((b.deleted && b.deleted.shows) || 0);
    notFound.push(...((b.not_found && b.not_found.shows) || []).map((s) => s && s.ids && s.ids.trakt).filter(Boolean));
    for (const s of piece) await notePendingHidden(kv, s.id, false, null, now);
  }
  await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  const after = await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now });
  const where = (id) => { const f = findRow(after, id); return f ? f.list : null; };
  return { dryRun: false, dropped: model.dropped.length, done: done.map((d) => ({ ...d, now: where(d.id) })), deleted: deleted.reduce((a, b) => a + b, 0), notFound, droppedAfter: after.dropped.length };
}
const MAX_WRITE_SHOWS_HERE = 500; // Trakt's MAX_WRITE_SHOWS (trakt.mjs)

function epName(season, number) { return `S${String(season).padStart(2, '0')}E${String(number).padStart(2, '0')}`; }

// ---- Posters from TMDB ---------------------------------------------------------
// Trakt's show data carries each show's TMDB id; TMDB has the posters. A
// poster path hardly ever changes, so each is looked up once and kept for good
// in POSTERS_KEY ({ <tmdb id>: '/abc.jpg' | '' }; '' = TMDB has none, so it
// isn't asked again). A load fetches at most MAX_POSTER_FETCH missing ones,
// the cards people look at first; the rest fill in on later loads.
//
// TMDB_API_TOKEN (Vercel) is either the API Read Access Token (a long JWT,
// sent as a Bearer header) or the v3 API key (32 hex characters, sent as
// ?api_key=). Without it, or when TMDB fails, the Trakt poster (if any)
// stays and the page draws its title tile. Images load from TMDB's image CDN,
// which needs no key.
//
// The same answer carries the show's networks; the first with a logo is kept
// in NETWORK_LOGOS_KEY and set on the row as networkLogo/networkName. A show
// whose poster was cached before logos existed is asked again once (within
// the same MAX_POSTER_FETCH a load), so the logos fill in over a few loads.
const POSTER_ORDER = ['watching', 'upcoming', 'finished', 'watchlist', 'caughtUp', 'stalled', 'dropped', 'anticipated', 'popular', 'newest'];

function tmdbRequest(token, path) {
  const t = String(token || '').trim();
  if (/^[0-9a-f]{32}$/i.test(t)) return { url: `https://api.themoviedb.org/3${path}${path.includes('?') ? '&' : '?'}api_key=${t}`, headers: { accept: 'application/json' } };
  return { url: `https://api.themoviedb.org/3${path}`, headers: { accept: 'application/json', Authorization: `Bearer ${t}` } };
}

export async function addPosters(model, { kv, fetchFn, tmdbToken }, order = POSTER_ORDER) {
  const rows = order.flatMap((k) => model[k] || []);
  const stats = { source: tmdbToken ? 'tmdb' : 'trakt', known: 0, fetched: 0, missing: 0, failed: 0 };
  if (!tmdbToken) return stats;
  const saved = (await kv.get(POSTERS_KEY).catch(() => null)) || {};
  const logos = (await kv.get(NETWORK_LOGOS_KEY).catch(() => null)) || {};
  const want = [];
  for (const r of rows) if (r.tmdb && (!(r.tmdb in saved) || !(r.tmdb in logos)) && !want.includes(r.tmdb)) want.push(r.tmdb);
  const batch = want.slice(0, MAX_POSTER_FETCH);
  let i = 0;
  let changed = false;
  await Promise.all(Array.from({ length: POSTER_CONCURRENCY }, async () => {
    while (i < batch.length) {
      const id = batch[i++];
      try {
        const { url, headers } = tmdbRequest(tmdbToken, `/tv/${id}`);
        const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(5000) });
        if (res.status === 404) { saved[id] = ''; logos[id] = ''; changed = true; stats.fetched++; continue; }
        if (res.status !== 200) { stats.failed++; continue; }
        const body = JSON.parse(await res.text());
        saved[id] = typeof body.poster_path === 'string' && /^\/[\w.-]+$/.test(body.poster_path) ? body.poster_path : '';
        const net = (Array.isArray(body.networks) ? body.networks : []).find((n) => n && typeof n.logo_path === 'string' && /^\/[\w.-]+$/.test(n.logo_path));
        logos[id] = net ? { n: typeof net.name === 'string' ? net.name.slice(0, 60) : '', l: net.logo_path } : '';
        changed = true;
        stats.fetched++;
      } catch (e) {
        stats.failed++; // tried again on a later load
      }
    }
  }));
  if (changed) await Promise.all([kv.set(POSTERS_KEY, saved).catch(() => {}), kv.set(NETWORK_LOGOS_KEY, logos).catch(() => {})]);
  for (const r of rows) {
    if (r.tmdb && saved[r.tmdb]) { r.poster = TMDB_IMAGE_BASE + saved[r.tmdb]; stats.known++; }
    const logo = r.tmdb && logos[r.tmdb];
    if (logo && logo.l) { r.networkLogo = TMDB_LOGO_BASE + logo.l; r.networkName = logo.n || r.network || null; }
  }
  stats.missing = Math.max(0, want.length - batch.length) + stats.failed;
  return stats;
}

// ---- Search and add ------------------------------------------------------------
// The Shows tab's search box: Trakt's show search (/search/show), at most
// SEARCH_LIMIT results with posters (from the same TMDB cache). Adding is
// either `watchlist` (below) or marking S01E01 watched (markWatched, which
// rebuilds the model for a show it doesn't hold yet).
export const SEARCH_LIMIT = 10;

export function validSearchQuery(q) {
  const t = typeof q === 'string' ? q.replace(/\s+/g, ' ').trim() : '';
  return t.length >= 1 && t.length <= 100 ? t : null;
}

export async function searchShows({ kv, fetchFn, clientId, tmdbToken, query, now = Date.now() }) {
  const q = validSearchQuery(query);
  if (!q) throw Object.assign(new Error('Search for 1 to 100 characters.'), { status: 400 });
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now };
  // Dots encoded too: validReadPath refuses any '..' (a title can hold one).
  const encoded = encodeURIComponent(q).replace(/\./g, '%2E');
  const r = await traktGet({ ...ctx, path: `/search/show?query=${encoded}&extended=full&limit=${SEARCH_LIMIT}` });
  if (r.status !== 200 || !Array.isArray(r.body)) throw Object.assign(new Error(`Trakt answered HTTP ${r.status} to the search.`), { status: 502 });
  const results = r.body.filter((x) => x && x.show && idOf(x)).slice(0, SEARCH_LIMIT).map((x) => ({
    ...brief(x.show),
    status: x.show.status || null,
    aired: Number(x.show.aired_episodes) || 0,
    network: x.show.network || null,
    overview: typeof x.show.overview === 'string' ? x.show.overview.slice(0, 300) : '',
  }));
  await addPosters({ search: results }, { kv, fetchFn, tmdbToken }, ['search']);
  return { query: q, results };
}

// Adds one show to the watchlist and to the cached model's Watchlist card.
export async function addToWatchlist({ kv, fetchFn, clientId, tmdbToken, show, now = Date.now() }) {
  if (!(Number.isInteger(show) && show > 0)) throw Object.assign(new Error('Nothing was sent to Trakt — show must be a Trakt id.'), { status: 400 });
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now };
  const answer = await traktWrite({ ...ctx, action: 'watchlist-add', body: { shows: [{ ids: { trakt: show } }] } });
  const b = answer.body || {};
  const added = (b.added && b.added.shows) || 0;
  const existing = (b.existing && b.existing.shows) || 0;
  if (!added && !existing) throw Object.assign(new Error('Trakt didn\'t add it (it may not know that show).'), { status: 422 });
  const cached = await kv.get(SHOWS_CACHE_KEY);
  if (!cached || !cached.builtAt) {
    await kv.del(SHOWS_CACHE_KEY).catch(() => {});
    return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }), added: !!added };
  }
  if (!cached.watchlist.some((r) => r.id === show)) {
    const d = await traktGet({ ...ctx, path: `/shows/${show}?extended=full` }).catch(() => null);
    const s = d && d.status === 200 && d.body ? d.body : { ids: { trakt: show }, title: '(untitled)' };
    const row = { ...brief(s), listedAt: new Date(now).toISOString(), status: s.status || null, aired: Number(s.aired_episodes) || 0, firstAired: s.first_aired || null };
    await addPosters({ watchlist: [row] }, { kv, fetchFn, tmdbToken }, ['watchlist']);
    cached.watchlist.unshift(row);
    sortWatchlist(cached.watchlist, now);
    restats(cached, now);
  }
  await savePatched(kv, cached, now);
  return { model: { ...cached, cached: false }, added: !!added };
}

// Want to watch's −: off Trakt's watchlist and the cached card. Its Undo is
// addToWatchlist.
export async function removeFromWatchlist({ kv, fetchFn, clientId, tmdbToken, show, now = Date.now() }) {
  validShow(show);
  await traktWrite({ kv: memoKv(kv), fetchFn, clientId, now, action: 'watchlist-remove', body: { shows: [{ ids: { trakt: show } }] } });
  const cached = await kv.get(SHOWS_CACHE_KEY);
  if (!cached || !cached.builtAt) {
    await kv.del(SHOWS_CACHE_KEY).catch(() => {});
    return { model: await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now }) };
  }
  cached.watchlist = cached.watchlist.filter((r) => r.id !== show);
  restats(cached, now);
  await savePatched(kv, cached, now);
  return { model: { ...cached, cached: false } };
}
