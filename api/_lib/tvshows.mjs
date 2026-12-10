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
//  - Posters: Trakt now serves images (probe RUN 1 saw episode screenshots);
//    the show's images.poster[0] when present, else none (the page draws a
//    title tile). Trakt gives them without a scheme.

import { traktGet, accessToken } from './trakt.mjs';

export const SHOWS_CACHE_KEY = 'tv:shows:cache';
export const CACHE_SECONDS = 10 * 60;
export const RECENT_DAYS = 365;
export const MAX_PROGRESS = 60;
export const BULK_DAY = 150;
const DAY_MS = 24 * 60 * 60 * 1000;
const PROGRESS_CONCURRENCY = 6;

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
    const p = progress[id];
    const aired = p && Number(p.aired) ? Number(p.aired) : row.aired;
    const done = p && p.completed != null ? Number(p.completed) : row.watched;
    if (aired > 0 && done >= aired) {
      const ended = row.status === 'ended' || row.status === 'canceled';
      (ended ? out.finished : out.caughtUp).push({ ...row, aired, watched: done });
      continue;
    }
    const recent = row.lastWatched && now - Date.parse(row.lastWatched) <= RECENT_DAYS * DAY_MS;
    if (!recent) { out.stalled.push(row); continue; }
    const next = p && p.next_episode ? { season: p.next_episode.season, number: p.next_episode.number, title: p.next_episode.title || null, firstAired: p.next_episode.first_aired || null } : null;
    out.watching.push({ ...row, aired, watched: done, next });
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

export async function loadShows({ kv, fetchFn, clientId, refresh = false, now = Date.now() }) {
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
  await kv.set(SHOWS_CACHE_KEY, model, CACHE_SECONDS).catch(() => {});
  return { ...model, cached: false };
}
