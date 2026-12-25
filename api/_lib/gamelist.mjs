// myGames' own lists (mygames.html): which games the manager is Playing,
// Wants to play, has Finished, or gave up on (Did not finish). IGDB (igdb.mjs) is only the catalogue; the lists
// are ours, in one Upstash hash, `games:list`, one field per game keyed by
// its IGDB id. A field per game, not one document, so every write is a single
// HSET or HDEL and two writes can never undo each other (no read-modify-write
// of a whole list).
//
// api/fam.js serves it as `resource=gameslist`: GET is public (the Games tab
// shows the lists logged out, as myTV shows its shelves), every POST is
// login-gated:
//   { action: 'set', game, status }  adds a game, or moves it to `status`
//     (+ `since` for Finished and Did not finish only: when it was finished or
//     given up, as an ISO time; the Library's ✓ and × send the last time it
//     was played)
//   { action: 'remove', igdbId }     takes it off the lists
//
// A remove also notes the game in games:dismissed (steamimport.mjs), so the
// Steam import never puts it back; a `set` clears that.
//
// The game's details come from the page's search result (igdb.mjs gameHit),
// so they are validated here field by field and stored as a copy: a list
// never asks IGDB again to draw itself. `added` is when the game first went
// on a list and is kept through moves; `since` is when it took its current
// status (Want to play's Start sets it, so Playing orders by when started).

export const GAMES_LIST_KEY = 'games:list';
// want: Wishlist (the page's name; once "Want to play"); playing: Playing; beaten: Finished (the page's name; once Beaten, and the card once Review);
// dropped: Did not finish; paused: Paused (on a break, meaning to go back).
// Only want and playing are ever set by the Steam import; beaten, dropped and
// paused are always the manager's own (a hand change, so the import's marks
// are shed and it never moves them again).
export const LIST_STATUSES = ['want', 'playing', 'beaten', 'dropped', 'paused'];
const MAX_NAME = 200;
const MAX_PLATFORMS = 30;
const MAX_PLATFORM = 60;
const COVER_RE = /^https:\/\/images\.igdb\.com\/igdb\/image\/upload\/t_[a-z0-9_]+\/[a-z0-9]+\.jpg$/i;

const isIgdbId = (v) => Number.isSafeInteger(v) && v > 0;

// The stored copy of a search hit, or an error. Only the fields the page
// draws; igdb.mjs's gameType and ratingCount are search-only.
export function validateGame(g) {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return { error: 'game must be an object.' };
  if (!isIgdbId(g.igdbId)) return { error: 'game.igdbId must be a positive whole number.' };
  const name = typeof g.name === 'string' ? g.name.trim() : '';
  if (!name || name.length > MAX_NAME) return { error: `game.name must be 1–${MAX_NAME} characters.` };
  let released = null;
  if (g.released != null) {
    if (typeof g.released !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(g.released) || Number.isNaN(Date.parse(g.released))) return { error: 'game.released must be YYYY-MM-DD or null.' };
    released = g.released;
  }
  let cover = null;
  if (g.cover != null) {
    if (typeof g.cover !== 'string' || !COVER_RE.test(g.cover)) return { error: 'game.cover must be an IGDB image link or null.' };
    cover = g.cover;
  }
  let url = null;
  if (g.url != null) {
    if (typeof g.url !== 'string' || g.url.length > 300 || !/^https:\/\/www\.igdb\.com\/[a-z0-9/_-]+$/i.test(g.url)) return { error: 'game.url must be an igdb.com link or null.' };
    url = g.url;
  }
  const platforms = g.platforms == null ? [] : g.platforms;
  if (!Array.isArray(platforms) || platforms.length > MAX_PLATFORMS || !platforms.every((p) => typeof p === 'string' && p.trim() && p.length <= MAX_PLATFORM)) {
    return { error: `game.platforms must be up to ${MAX_PLATFORMS} names.` };
  }
  return { value: { igdbId: g.igdbId, name, released, year: released ? Number(released.slice(0, 4)) : null, cover, url, platforms: [...new Set(platforms.map((p) => p.trim()))] } };
}

export function validateListWrite(body) {
  const b = body || {};
  if (b.action === 'set') {
    if (!LIST_STATUSES.includes(b.status)) return { error: `status must be one of ${LIST_STATUSES.map((s) => `"${s}"`).join(', ')}.` };
    const { value: game, error } = validateGame(b.game);
    if (error) return { error };
    if (b.since == null) return { value: { action: 'set', status: b.status, game } };
    // A past finish or drop (the Library's ✓ and ×: the last time it was
    // played). Only for Finished and Did not finish, whose `since` is the date
    // shown (and, for Finished, counted in "Finished this year"); never in the
    // future, never before 1990.
    const t = typeof b.since === 'string' ? Date.parse(b.since) : NaN;
    if (b.status !== 'beaten' && b.status !== 'dropped') return { error: 'since can only be sent with status "beaten" or "dropped".' };
    if (!Number.isFinite(t) || t > Date.now() + 60000 || t < Date.UTC(1990, 0, 1)) return { error: 'since must be a past ISO time.' };
    return { value: { action: 'set', status: b.status, game, since: new Date(t).toISOString() } };
  }
  if (b.action === 'remove') {
    if (!isIgdbId(b.igdbId)) return { error: 'igdbId must be a positive whole number.' };
    return { value: { action: 'remove', igdbId: b.igdbId } };
  }
  if (b.action === 'rate') {
    if (!isIgdbId(b.igdbId)) return { error: 'igdbId must be a positive whole number.' };
    if (!Number.isInteger(b.rating) || b.rating < 0 || b.rating > 10) return { error: 'rating must be a whole number from 0 (clear) to 10.' };
    return { value: { action: 'rate', igdbId: b.igdbId, rating: b.rating } };
  }
  if (b.action === 'undo') {
    if (!isIgdbId(b.igdbId)) return { error: 'igdbId must be a positive whole number.' };
    return { value: { action: 'undo', igdbId: b.igdbId } };
  }
  return { error: 'action must be "set", "remove", "rate" or "undo".' };
}

// ---- Undo --------------------------------------------------------------------
// Every set and remove first notes what the game had (`games:undo`, one field
// per game: the last change only): its entry (or none), its dismissed mark,
// and what the write left. `{ action: 'undo', igdbId }` puts both back as they
// were, `since`, `added` and the imports' marks included, which a second `set`
// could not. Refused when the game no longer is as that write left it (an
// import moved it, or another device did).
export const GAMES_UNDO_KEY = 'games:undo';
export function sameEntry(current, after) {
  if (!current || !after) return !current && !after;
  return current.status === after.status && current.since === after.since;
}

// ---- Ratings ----------------------------------------------------------------------
// The manager's own, as myTV's: a whole 1–10 (half stars out of five), 0
// clears. IGDB keeps no user's rating through its API, so they are ours: one
// hash `games:ratings`, a field per IGDB id ({ rating, at }), one HSET or
// HDEL a change. Kept apart from `games:list` so a move, the Steam import's
// rewrite of an entry, or a × and a later re-add never loses one; joined onto
// every list answer (withRatings), never stored on an entry. Only a game on
// a list can be rated (fam.js checks), since only those are shown.
export const GAMES_RATINGS_KEY = 'games:ratings';
export function withRatings(games, ratings) {
  const r = ratings && typeof ratings === 'object' ? ratings : {};
  return games.map((g) => {
    const v = r[String(g.igdbId)] && r[String(g.igdbId)].rating;
    return Number.isInteger(v) && v >= 1 && v <= 10 ? { ...g, rating: v } : g;
  });
}

// The entry a `set` stores, given what is stored now (or nothing). Moving to
// the status it already has changes nothing, so a double tap keeps `since`.
// A hand change makes the game the manager's: `source`, `steamAppId` and
// `psnKey` (the imports' marks) are not carried over, so the import never moves
// or removes it again.
// A `since` sent with the write (a past finish) wins over both.
export function listEntry(existing, { status, game, since: sent }, now = new Date()) {
  const at = now.toISOString();
  const keep = existing && typeof existing === 'object' ? existing : null;
  const since = sent || (keep && keep.status === status && keep.since ? keep.since : at);
  return { ...game, status, added: (keep && keep.added) || at, since };
}

// An entry an import adds (steamimport.mjs's planImport): marked as its own,
// with where it came from (a Steam app id, or a PlayStation concept key).
export function importEntry(game, status, ref, now = new Date(), source = 'steam') {
  const at = now.toISOString();
  return source === 'psn'
    ? { ...game, status, added: at, since: at, source: 'psn', psnKey: ref }
    : { ...game, status, added: at, since: at, source: 'steam', steamAppId: ref };
}

// The hash as the page wants it: readable entries only, newest `since` first.
export function listGames(hash) {
  return Object.values(hash || {})
    .filter((g) => g && isIgdbId(g.igdbId) && LIST_STATUSES.includes(g.status) && typeof g.name === 'string')
    .sort((a, b) => String(b.since || '').localeCompare(String(a.since || '')) || a.name.localeCompare(b.name));
}
