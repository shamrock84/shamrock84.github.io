// myGames' Library card: every game in the imported libraries (Steam's owned
// games and PlayStation's played ones, as steamimport.mjs and psnimport.mjs
// keep them in games:steam:library and games:psn:library, and Epic's owned
// games from epicimport.mjs's games:epic:library, which carry no play time,
// only when each was acquired), with IGDB's details
// so the page can sort by release date and rating.
//
// Those libraries hold only IGDB ids and play time, so the details (name,
// cover, release date, platforms, IGDB's rating) are kept in their own hash,
// games:library:details, one field per IGDB id. The IMPORT fills it, after its
// list writes and best effort (a failure there never fails the run): ids it
// lacks, and entries older than DETAILS_MAX_AGE_DAYS (ratings move), at most
// DETAILS_PER_RUN a run. The public GET (api/fam.js resource=gameslibrary)
// only reads the store, never IGDB, so nobody can make the site call IGDB by
// loading a page. A game whose details aren't in yet is counted as `missing`.

export const LIBRARY_DETAILS_KEY = 'games:library:details';
export const DETAILS_MAX_AGE_DAYS = 30;
export const DETAILS_PER_RUN = 1000; // two IGDB requests (500 a request)
const DAY_MS = 86400000;

const libIds = (lib) => (lib && lib.games && typeof lib.games === 'object' ? Object.keys(lib.games).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : []);

// The ids whose details to (re)fetch: missing first, then the stalest.
// epicLib is last so callers from before Epic still read.
export function detailIdsToFetch(steamLib, psnLib, details, now = Date.now(), max = DETAILS_PER_RUN, epicLib = null) {
  const ids = [...new Set([...libIds(steamLib), ...libIds(psnLib), ...libIds(epicLib)])];
  const staleBefore = now - DETAILS_MAX_AGE_DAYS * DAY_MS;
  const missing = ids.filter((id) => !details[String(id)]);
  const stale = ids
    .filter((id) => details[String(id)] && !(Date.parse(details[String(id)].at) > staleBefore))
    .sort((a, b) => String(details[String(a)].at || '').localeCompare(String(details[String(b)].at || '')));
  return [...missing, ...stale].slice(0, max);
}

// What is kept for one game (igdb.mjs gameHit's shape, minus its search-only fields).
export function detailEntry(hit, now = new Date()) {
  const { igdbId, name, released, year, cover, url, platforms, rating, ratingCount } = hit;
  return { igdbId, name, released, year, cover, url, platforms, rating: rating ?? null, ratingCount: ratingCount || 0, at: now.toISOString() };
}

const play = (lib, id) => {
  const s = lib && lib.games && lib.games[String(id)];
  return s && Number.isFinite(s.minutes) ? { minutes: s.minutes, lastPlayed: Number.isFinite(s.lastPlayed) ? s.lastPlayed : null } : null;
};

// The card's rows: one per game in either library that has details, with each
// platform's play time, the manager's own rating and which list it is on.
export function buildLibrary({ steamLib, psnLib, epicLib, details, ratings, list }) {
  const ids = [...new Set([...libIds(steamLib), ...libIds(psnLib), ...libIds(epicLib)])];
  const games = [];
  let missing = 0;
  for (const id of ids) {
    const d = details && details[String(id)];
    if (!d || typeof d.name !== 'string') { missing++; continue; }
    const { at, ...g } = d;
    const steam = play(steamLib, id);
    const psn = play(psnLib, id);
    if (steam) g.steam = steam;
    if (psn) g.psn = psn;
    const ep = epicLib && epicLib.games && epicLib.games[String(id)];
    if (ep && typeof ep === 'object') g.epic = { acquired: typeof ep.acquired === 'string' ? ep.acquired : null };
    const r = ratings && ratings[String(id)] && ratings[String(id)].rating;
    if (Number.isInteger(r) && r >= 1 && r <= 10) g.myRating = r;
    const e = list && list[String(id)];
    if (e && typeof e.status === 'string') g.status = e.status;
    games.push(g);
  }
  // The newest import's time, for the page's "updated" line.
  const updatedAt = [steamLib, psnLib, epicLib].map((l) => (l && typeof l.at === 'string' ? l.at : '')).sort().pop() || null;
  return { games, missing, updatedAt };
}
