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
//   /sync/watched/shows?extended=full,images  every show, with per-episode
//       last_watched_at, the show's status and aired_episodes
//   /users/hidden/dropped?type=show           Dropped (Television Time's Archive)
//   /sync/watchlist/shows?extended=full,images
//   /calendars/my/shows/<today>/14            Airing soon
//   /shows/:id/progress/watched               next episode, for shows in progress
// buildShowsModel turns those answers into the cards; it is pure, so
// test-mytv.mjs runs it on fixtures.
//
// Rules the model follows:
//  - Specials (season 0) never count toward progress: Trakt's aired_episodes
//    and progress counts leave them out.
//  - In progress = fewer regular episodes watched than aired. Watched within
//    RECENT_DAYS → Watching (progress read for the next episode, at most
//    MAX_PROGRESS of them); older → Stalled (no progress read).
//  - All caught up: Finished when Trakt says the show ended or was canceled,
//    otherwise Caught up (waiting for new episodes).
//  - Dropped shows appear only on Dropped, never in Watching, Airing soon or
//    the counts of the others.
//  - History counts each watched episode in the year of its last watch.
//    Television Time's bulk adds (2,570 episodes on 2017-10-30, others in
//    2018 and 2020) are import days, not viewing: any UTC day with more than
//    BULK_DAY episodes is left out of the per-year counts and reported as
//    a separate total.
//  - Posters: TMDB's, by the show's TMDB id, when TMDB_API_TOKEN is set
//    (addPosters, at the end of this file); otherwise, or where TMDB has none,
//    Trakt's images.poster[0] (served without a scheme) if any, else the page
//    draws a title tile.

import { traktGet, traktWrite, accessToken } from './trakt.mjs';

export const SHOWS_CACHE_KEY = 'tv:shows:cache';
export const CACHE_SECONDS = 10 * 60;
export const RECENT_DAYS = 365;
export const MAX_PROGRESS = 60;
export const BULK_DAY = 150;
const DAY_MS = 24 * 60 * 60 * 1000;
const PROGRESS_CONCURRENCY = 6;
export const POSTERS_KEY = 'tv:posters';
export const MAX_POSTER_FETCH = 250;
const POSTER_CONCURRENCY = 8;
export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/w342';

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
  };
}

// Watched-episode counts for one show: regular seasons only, plus every
// episode's last watch time (all seasons) for History.
function watchedEpisodes(item) {
  let regular = 0;
  const times = [];
  for (const se of item.seasons || []) {
    for (const ep of se.episodes || []) {
      if (se.number > 0) regular++;
      if (ep.last_watched_at) times.push({ at: ep.last_watched_at, season: se.number, number: ep.number });
    }
  }
  return { regular, times };
}

// Which card one (not dropped) show belongs on, and its row there. A progress
// read, when there is one, wins over the sync list's counts.
export const SHOW_LISTS = ['watching', 'stalled', 'caughtUp', 'finished'];
export function placeShow(row, p, now) {
  const aired = p && Number(p.aired) ? Number(p.aired) : row.aired;
  const done = p && p.completed != null ? Number(p.completed) : row.watched;
  const base = { ...row, aired, watched: done };
  delete base.next;
  if (aired > 0 && done >= aired) {
    const ended = row.status === 'ended' || row.status === 'canceled';
    return { list: ended ? 'finished' : 'caughtUp', row: base };
  }
  const recent = row.lastWatched && now - Date.parse(row.lastWatched) <= RECENT_DAYS * DAY_MS;
  if (!recent) return { list: 'stalled', row: base };
  const ne = p && p.next_episode;
  const next = ne ? { season: ne.season, number: ne.number, title: ne.title || null, firstAired: ne.first_aired || null } : (row.next || null);
  return { list: 'watching', row: { ...base, next } };
}

export function buildShowsModel({ watched = [], dropped = [], watchlist = [], calendar = [], progress = {}, now = Date.now() }) {
  const droppedIds = new Set(dropped.map(idOf).filter(Boolean));
  const out = { watching: [], stalled: [], caughtUp: [], finished: [], dropped: [], watchlist: [], upcoming: [], history: null, stats: null, builtAt: new Date(now).toISOString() };
  const allTimes = [];
  for (const item of watched) {
    const show = item.show || {};
    const id = show.ids && show.ids.trakt;
    if (!id) continue;
    const { regular, times } = watchedEpisodes(item);
    for (const t of times) allTimes.push({ ...t, id, title: show.title || '' });
    const row = { ...brief(show), watched: regular, aired: Number(show.aired_episodes) || 0, status: show.status || null, lastWatched: item.last_watched_at || null };
    if (droppedIds.has(id)) { out.dropped.push(row); continue; }
    const placed = placeShow(row, progress[id], now);
    out[placed.list].push(placed.row);
  }
  // Dropped shows never watched (Archive-only) still belong on Dropped.
  const inDropped = new Set(out.dropped.map((r) => r.id));
  for (const item of dropped) {
    const id = idOf(item);
    if (id && !inDropped.has(id)) { out.dropped.push({ ...brief(item.show), watched: 0, aired: 0, status: null, lastWatched: null }); inDropped.add(id); }
  }
  const byLast = (a, b) => (b.lastWatched || '').localeCompare(a.lastWatched || '');
  for (const k of ['watching', 'stalled', 'caughtUp', 'finished', 'dropped']) out[k].sort(byLast);

  for (const item of watchlist) {
    if (!item.show || !idOf(item)) continue;
    out.watchlist.push({ ...brief(item.show), listedAt: item.listed_at || null, status: item.show.status || null });
  }
  out.watchlist.sort((a, b) => (b.listedAt || '').localeCompare(a.listedAt || ''));

  for (const c of calendar) {
    const id = idOf(c);
    if (!id || droppedIds.has(id) || !c.episode) continue;
    out.upcoming.push({ ...brief(c.show), firstAired: c.first_aired, season: c.episode.season, number: c.episode.number, episodeTitle: c.episode.title || null });
  }
  out.upcoming.sort((a, b) => (a.firstAired || '').localeCompare(b.firstAired || ''));

  // History: per year of last watch, without the bulk-add days.
  const perDay = new Map();
  for (const t of allTimes) { const d = t.at.slice(0, 10); perDay.set(d, (perDay.get(d) || 0) + 1); }
  const bulkDays = [...perDay].filter(([, n]) => n > BULK_DAY).map(([d, n]) => ({ day: d, episodes: n })).sort((a, b) => a.day.localeCompare(b.day));
  const bulk = new Set(bulkDays.map((b) => b.day));
  const perYear = {};
  for (const t of allTimes) {
    if (bulk.has(t.at.slice(0, 10))) continue;
    const y = t.at.slice(0, 4);
    perYear[y] = (perYear[y] || 0) + 1;
  }
  const recent = allTimes.filter((t) => !droppedIds.has(t.id)).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 12)
    .map((t) => ({ id: t.id, title: t.title, season: t.season, number: t.number, at: t.at }));
  out.history = {
    perYear: Object.keys(perYear).sort().map((y) => ({ year: Number(y), episodes: perYear[y] })),
    bulkDays,
    bulkEpisodes: bulkDays.reduce((n, b) => n + b.episodes, 0),
    totalEpisodes: allTimes.length,
    recent,
  };
  const thisYear = String(new Date(now).getUTCFullYear());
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
  const today = new Date(now).toISOString().slice(0, 10);
  const [watched, dropped, watchlist, calendarAnswer] = await Promise.all([
    getAll(ctx, '/sync/watched/shows?extended=full,images'),
    getAll(ctx, '/users/hidden/dropped?type=show'),
    getAll(ctx, '/sync/watchlist/shows?extended=full,images'),
    traktGet({ ...ctx, path: `/calendars/my/shows/${today}/14?extended=images` }),
  ]);
  const calendar = calendarAnswer.status === 200 && Array.isArray(calendarAnswer.body) ? calendarAnswer.body : [];

  // Progress only for shows that look in progress and recent (see the header).
  const first = buildShowsModel({ watched, dropped, watchlist: [], calendar: [], now });
  const ids = first.watching.slice(0, MAX_PROGRESS).map((r) => r.id);
  const progress = {};
  let i = 0;
  await Promise.all(Array.from({ length: PROGRESS_CONCURRENCY }, async () => {
    while (i < ids.length) {
      const id = ids[i++];
      const r = await traktGet({ ...ctx, path: `/shows/${id}/progress/watched?hidden=false&specials=false` }).catch(() => null);
      if (r && r.status === 200 && r.body) progress[id] = r.body;
    }
  }));
  const model = buildShowsModel({ watched, dropped, watchlist, calendar, progress, now });
  model.progressRead = ids.length;
  model.posters = await addPosters(model, { kv, fetchFn, tmdbToken });
  await kv.set(SHOWS_CACHE_KEY, model, CACHE_SECONDS).catch(() => {});
  return { ...model, cached: false };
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

function restats(model, now) {
  const thisYear = new Date(now).getUTCFullYear();
  const y = (model.history.perYear || []).find((e) => e.year === thisYear);
  model.stats = { watching: model.watching.length, episodesThisYear: y ? y.episodes : 0, finished: model.finished.length, watchlist: model.watchlist.length };
}

function countThisYear(model, now, delta) {
  const year = new Date(now).getUTCFullYear();
  const per = model.history.perYear;
  let e = per.find((x) => x.year === year);
  if (!e) { e = { year, episodes: 0 }; per.push(e); per.sort((a, b) => a.year - b.year); }
  e.episodes = Math.max(0, e.episodes + delta);
  model.history.totalEpisodes = Math.max(0, model.history.totalEpisodes + delta);
}

// Re-place one show from a progress read (or the fallback) and keep its card sorted.
function replace(model, found, row, p, now) {
  model[found.list].splice(found.index, 1);
  const placed = placeShow(row, p, now);
  const list = model[placed.list];
  const at = list.findIndex((r) => (r.lastWatched || '') < (placed.row.lastWatched || ''));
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

export async function markWatched({ kv, fetchFn, clientId, tmdbToken, show, season, number, now = Date.now(), retryMs }) {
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

  // The play's history id, for Undo.
  let historyId = null;
  const h = await traktGet({ ...ctx, path: `/sync/history/shows/${show}?limit=1` }).catch(() => null);
  const top = h && h.status === 200 && Array.isArray(h.body) ? h.body[0] : null;
  if (top && top.episode && top.episode.season === season && top.episode.number === number && Number.isInteger(top.id)) historyId = top.id;

  if (!cached || !cached.builtAt) {
    const model = await loadShows({ kv, fetchFn, clientId, tmdbToken, refresh: true, now });
    return { model, historyId, behind: false, rebuilt: true };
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
  model.history.recent = [{ id: show, title, season, number, at: watchedAt, historyId, prevLastWatched }, ...model.history.recent].slice(0, 12);
  countThisYear(model, now, 1);
  restats(model, now);
  await kv.set(SHOWS_CACHE_KEY, model, CACHE_SECONDS).catch(() => {});
  return { model: { ...model, cached: false }, historyId, behind };
}

export async function unmarkWatched({ kv, fetchFn, clientId, tmdbToken, show, season, number, historyId, now = Date.now(), retryMs }) {
  if (!(Number.isInteger(show) && show > 0) || !isEpisodeNumber(season) || !isEpisodeNumber(number) || !(Number.isInteger(historyId) && historyId > 0)) {
    throw Object.assign(new Error('Nothing was sent to Trakt — Undo needs the show, the episode and its history id.'), { status: 400 });
  }
  const ctx = { kv: memoKv(kv), fetchFn, clientId, now, retryMs };
  const answer = await traktWrite({ ...ctx, action: 'history-remove', body: { ids: [historyId] } });
  const deleted = (answer.body && answer.body.deleted && answer.body.deleted.episodes) || 0;
  const cached = await kv.get(SHOWS_CACHE_KEY);
  await kv.del(SHOWS_CACHE_KEY).catch(() => {});
  if (!deleted) throw Object.assign(new Error('Trakt had no such play to remove (already undone?). Refresh to see where things stand.'), { status: 409 });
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
  model.history.recent = model.history.recent.filter((r) => r.historyId !== historyId);
  countThisYear(model, now, -1);
  restats(model, now);
  await kv.set(SHOWS_CACHE_KEY, model, CACHE_SECONDS).catch(() => {});
  return { model: { ...model, cached: false }, behind };
}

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
const POSTER_ORDER = ['watching', 'upcoming', 'finished', 'watchlist', 'caughtUp', 'stalled', 'dropped'];

function tmdbRequest(token, path) {
  const t = String(token || '').trim();
  if (/^[0-9a-f]{32}$/i.test(t)) return { url: `https://api.themoviedb.org/3${path}${path.includes('?') ? '&' : '?'}api_key=${t}`, headers: { accept: 'application/json' } };
  return { url: `https://api.themoviedb.org/3${path}`, headers: { accept: 'application/json', Authorization: `Bearer ${t}` } };
}

export async function addPosters(model, { kv, fetchFn, tmdbToken }) {
  const rows = POSTER_ORDER.flatMap((k) => model[k] || []);
  const stats = { source: tmdbToken ? 'tmdb' : 'trakt', known: 0, fetched: 0, missing: 0, failed: 0 };
  if (!tmdbToken) return stats;
  const saved = (await kv.get(POSTERS_KEY).catch(() => null)) || {};
  const want = [];
  for (const r of rows) if (r.tmdb && !(r.tmdb in saved) && !want.includes(r.tmdb)) want.push(r.tmdb);
  const batch = want.slice(0, MAX_POSTER_FETCH);
  let i = 0;
  let changed = false;
  await Promise.all(Array.from({ length: POSTER_CONCURRENCY }, async () => {
    while (i < batch.length) {
      const id = batch[i++];
      try {
        const { url, headers } = tmdbRequest(tmdbToken, `/tv/${id}`);
        const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(5000) });
        if (res.status === 404) { saved[id] = ''; changed = true; stats.fetched++; continue; }
        if (res.status !== 200) { stats.failed++; continue; }
        const body = JSON.parse(await res.text());
        saved[id] = typeof body.poster_path === 'string' && /^\/[\w.-]+$/.test(body.poster_path) ? body.poster_path : '';
        changed = true;
        stats.fetched++;
      } catch (e) {
        stats.failed++; // tried again on a later load
      }
    }
  }));
  if (changed) await kv.set(POSTERS_KEY, saved).catch(() => {});
  for (const r of rows) {
    if (r.tmdb && saved[r.tmdb]) { r.poster = TMDB_IMAGE_BASE + saved[r.tmdb]; stats.known++; }
  }
  stats.missing = Math.max(0, want.length - batch.length) + stats.failed;
  return stats;
}
