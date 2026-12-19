// myGames → IGDB (the Internet Game Database, owned by Twitch): the Add a game
// search. IGDB is the catalogue only (names, covers, release dates,
// platforms); the manager's own lists will be ours, in Upstash, as myTV's
// started shows are. Reached through api/fam.js `resource=gamesearch`, POST
// only and login-gated like myBooks' Hardcover search.
//
// Credentials: a Twitch developer application's TWITCH_CLIENT_ID and
// TWITCH_CLIENT_SECRET (Vercel env vars; dev.twitch.tv/console). IGDB takes an
// *app* access token from Twitch's client-credentials grant, sent as a Bearer
// token alongside the Client-ID header. Twitch issues it for about 60 days
// (expires_in), so it is kept in Upstash (`games:igdb:token`, expiring a day
// early) and in this module between invocations, never fetched per search: a
// cold start would otherwise ask Twitch for a new one every time. A 401 from
// IGDB (revoked, or the secret rotated) drops the kept token and retries once
// with a new one; that is safe because a search changes nothing.
//
// Rotating the secret (Twitch's "New Secret" retires the old one): paste it
// into Vercel AND the GitHub Actions secret of the same name (probe-steam.yml
// matches Steam games on IGDB with it), then ship a commit touching api/, or
// Vercel's ignoreCommand skips the deploy and keeps the old value.
//
// IGDB queries are Apicalypse text, not JSON. The search term is a quoted
// string in it, so it is escaped (apicalypseString) and the validator caps it;
// nothing else from the request reaches the query.
//
// Limits (IGDB's docs): 4 requests a second, 8 open at once. One search is one
// request, so the page can't come near that.
//
// The hosts (id.twitch.tv, api.igdb.com) are unreachable from the sandbox this
// repo is edited in: test-mygames.mjs fakes them, and probe-igdb.yml reads the
// real answers through this endpoint.

import { storeGet, storeSet } from './store.mjs';

export const IGDB_TOKEN_KEY = 'games:igdb:token';
export const SEARCH_RESULTS = 20;
// IGDB is asked for more than the page shows: add-ons are dropped and the rest
// re-ordered (rankHits) before the first SEARCH_RESULTS go back. Probe RUN 1:
// a plain 20 for "zelda" held neither Breath of the Wild nor Tears of the
// Kingdom in its first eight.
export const SEARCH_FETCH = 50;
const TWITCH_TOKEN_URL = 'https://id.twitch.tv/oauth2/token';
const IGDB_GAMES_URL = 'https://api.igdb.com/v4/games';
const COVER_BASE = 'https://images.igdb.com/igdb/image/upload/t_cover_big/';
const DAY = 86400;

// { query } → { value } or { error }. The same rules as myBooks' search
// (validateBookSearch): two to 120 characters, whitespace collapsed.
export function validateGameSearch(body) {
  const b = body && typeof body === 'object' ? body : {};
  const extra = Object.keys(b).filter((k) => !['resource', 'query'].includes(k));
  if (extra.length) return { error: `Unexpected field(s): ${extra.join(', ')}.` };
  const q = typeof b.query === 'string' ? b.query.trim().replace(/\s+/g, ' ') : '';
  if (q.length < 2) return { error: 'Type at least two characters to search.' };
  if (q.length > 120) return { error: 'That search is longer than 120 characters.' };
  return { value: { query: q } };
}

// A string literal for an Apicalypse query: backslashes and double quotes
// escaped, so a search for `Tom Clancy's "Rainbow Six"` can't end the string
// and add clauses of its own.
export function apicalypseString(s) {
  return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// The search's whole query. `version_parent = null` leaves out editions
// (Deluxe, GOTY), which IGDB keeps as versions of the main game. IGDB orders
// a search by relevance and refuses `sort` alongside it, so popularity is
// applied afterwards (rankHits). `game_type.type` is the kind of entry (main
// game, DLC, bundle…): `game_type` replaced the deprecated `category`
// (igdb-api-types, generated from IGDB's docs); it is filtered here, not in
// `where`, so an unfamiliar type name drops nothing (ADDON_TYPES).
export function searchQuery(query) {
  return [
    `search ${apicalypseString(query)};`,
    'fields name, slug, url, first_release_date, cover.image_id, platforms.abbreviation, platforms.name, total_rating_count, game_type.type;',
    'where version_parent = null;',
    `limit ${SEARCH_FETCH};`,
  ].join(' ');
}

// The second request: games whose name contains the words, most rated first.
// IGDB's search favours short names, and probe RUN 2's "zelda" held neither
// Breath of the Wild nor Tears of the Kingdom anywhere in its 50. `~` is
// case-insensitive and `*"…"*` matches anywhere in the name; unlike a search,
// a plain query may sort. Same escaping, same edition filter.
export const NAME_FETCH = 20;
export function nameQuery(query) {
  return [
    'fields name, slug, url, first_release_date, cover.image_id, platforms.abbreviation, platforms.name, total_rating_count, game_type.type;',
    `where name ~ *${apicalypseString(query)}* & version_parent = null;`,
    'sort total_rating_count desc;',
    `limit ${NAME_FETCH};`,
  ].join(' ');
}

// Kinds of entry that aren't a game to play on their own. Matched by WORD,
// so a combined name counts: probe RUN 2 showed IGDB's real names are
// "Main Game", "Remake", "Remaster", "Port", "Expanded Game", "Standalone
// Expansion" and "Pack / Addon" (a name an exact-match list missed, letting
// GTA VI's Vice City pack through). Any of these words makes an add-on (the
// old `category` enum: dlc_addon, expansion, bundle, mod, episode, season,
// fork, pack, update), except with "standalone": a standalone expansion is
// played on its own (Left Behind). No type at all, or none of these words,
// stays.
const ADDON_WORDS = new Set(['dlc', 'addon', 'expansion', 'bundle', 'mod', 'episode', 'season', 'fork', 'pack', 'update']);
const squash = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
export function isAddon(gameType) {
  const words = String(gameType || '').toLowerCase().replace(/add-on/g, 'addon').split(/[^a-z0-9]+/).filter(Boolean);
  if (words.includes('standalone')) return false;
  return words.some((w) => ADDON_WORDS.has(w));
}

// IGDB's platform abbreviations are often cryptic ("fds", "NGC", "XONE");
// these read as people say them. One not listed shows IGDB's abbreviation,
// else its full name.
const PLATFORM_NAMES = {
  PS5: 'PS5', PS4: 'PS4', PS3: 'PS3', PS2: 'PS2', PS1: 'PS1', PSX: 'PS1', PSP: 'PSP', Vita: 'Vita', PSV: 'Vita', PSVR: 'PS VR', PSVR2: 'PS VR2',
  'Series X|S': 'Xbox Series X|S', XONE: 'Xbox One', X360: 'Xbox 360', XBOX: 'Xbox',
  'Switch 2': 'Switch 2', Switch: 'Switch', WiiU: 'Wii U', Wii: 'Wii', NGC: 'GameCube', N64: 'N64', '64DD': '64DD', SNES: 'SNES', NES: 'NES',
  famicom: 'Famicom', fds: 'Famicom Disk System', SFAM: 'Super Famicom', Satellaview: 'Satellaview',
  GB: 'Game Boy', GBC: 'Game Boy Color', GBA: 'Game Boy Advance', NDS: 'DS', '3DS': '3DS', 'New 3DS': 'New 3DS',
  PC: 'PC', Mac: 'Mac', Linux: 'Linux', iOS: 'iOS', Android: 'Android', Stadia: 'Stadia',
  DC: 'Dreamcast', SAT: 'Saturn', 'Genesis/MegaDrive': 'Genesis', 'Sega32': '32X', SCD: 'Sega CD',
};
export function platformName(p) {
  if (!p) return null;
  return (p.abbreviation && PLATFORM_NAMES[p.abbreviation]) || p.abbreviation || p.name || null;
}

// Search order: a name the search matches exactly first, if anyone has rated
// it, then IGDB's total_rating_count, the most rated first; ties keep the
// order they came in (search hits, then name hits). Probe RUN 1: "zelda" led
// with the 1986 original and "hades" with an obscure 1995 PC game. RUN 2: an
// exact name with no ratings led too ("Zelda", a 1989 Game & Watch game), so
// an unrated one gets no lift; "the last of us" still leads with the game
// itself, which has ratings.
export function rankHits(hits, query) {
  const q = squash(query);
  return hits
    .map((h, i) => ({ h, i, count: Number(h.ratingCount) || 0 }))
    .map((x) => ({ ...x, exact: x.count > 0 && squash(x.h.name) === q ? 1 : 0 }))
    .sort((a, b) => b.exact - a.exact || b.count - a.count || a.i - b.i)
    .map((x) => x.h);
}

// One IGDB game → what the page shows. Dates are Unix seconds; the year is
// UTC's (a release at 00:00 UTC on 1 January is that year everywhere it matters).
export function gameHit(g) {
  if (!g || !Number.isInteger(g.id) || typeof g.name !== 'string') return null;
  const released = Number.isFinite(g.first_release_date) ? new Date(g.first_release_date * 1000).toISOString().slice(0, 10) : null;
  const platforms = (Array.isArray(g.platforms) ? g.platforms : []).map(platformName).filter(Boolean);
  return {
    igdbId: g.id,
    name: g.name,
    released,
    year: released ? Number(released.slice(0, 4)) : null,
    cover: g.cover && typeof g.cover.image_id === 'string' && /^[a-z0-9]+$/i.test(g.cover.image_id) ? `${COVER_BASE}${g.cover.image_id}.jpg` : null,
    platforms: [...new Set(platforms)],
    url: typeof g.url === 'string' && g.url.startsWith('https://www.igdb.com/') ? g.url : null,
    // For ranking and the probe; the page shows neither.
    gameType: g.game_type && typeof g.game_type.type === 'string' ? g.game_type.type : null,
    ratingCount: Number.isFinite(g.total_rating_count) ? g.total_rating_count : 0,
    // IGDB's 0–100 (critics and players together), whole; the Library's Top rated.
    rating: Number.isFinite(g.total_rating) ? Math.round(g.total_rating) : null,
  };
}

// Kept between invocations of a warm function; the store covers cold starts.
let memo = null;
export function forgetIgdbToken() { memo = null; }

async function appToken(cfg, fetchImpl, { fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && memo && memo.expiresAt > now) return memo.token;
  if (!fresh && cfg.store) {
    const kept = await cfg.store.get(IGDB_TOKEN_KEY).catch(() => null);
    if (kept && typeof kept.token === 'string' && kept.expiresAt > now) { memo = kept; return kept.token; }
  }
  const body = new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, grant_type: 'client_credentials' });
  const r = await fetchImpl(TWITCH_TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(), signal: AbortSignal.timeout(8000) });
  const raw = await r.json().catch(() => ({}));
  if (!r.ok || typeof raw.access_token !== 'string') {
    // Twitch's own message (e.g. "invalid client secret"), never the secret.
    const why = raw.message || raw.error || `HTTP ${r.status}`;
    throw Object.assign(new Error(`Twitch refused the IGDB credentials (${why}). Check TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET in Vercel.`), { status: 503 });
  }
  // A day early, so a token is never used in its last hours.
  const lifeSeconds = Math.max(60, (Number(raw.expires_in) || DAY) - DAY);
  memo = { token: raw.access_token, expiresAt: now + lifeSeconds * 1000 };
  if (cfg.store) await cfg.store.set(IGDB_TOKEN_KEY, memo, lifeSeconds).catch(() => {});
  return memo.token;
}

async function igdbPost(cfg, url, query, fetchImpl) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await appToken(cfg, fetchImpl, { fresh: attempt > 0 });
    const r = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Client-ID': cfg.clientId, Authorization: `Bearer ${token}`, Accept: 'application/json', 'Content-Type': 'text/plain' },
      body: query,
      signal: AbortSignal.timeout(10000),
    });
    if (r.status === 401 && attempt === 0) { memo = null; continue; }
    const out = await r.json().catch(() => null);
    if (r.status === 429) throw Object.assign(new Error('IGDB is busy (too many requests); try again in a moment.'), { status: 429 });
    if (!r.ok) {
      const why = Array.isArray(out) && out[0] && (out[0].title || out[0].cause) ? `${out[0].title || ''} ${out[0].cause || ''}`.trim() : `HTTP ${r.status}`;
      throw new Error(`IGDB answered ${why}`);
    }
    if (!Array.isArray(out)) throw new Error('IGDB answered something other than a list.');
    return out;
  }
  throw new Error('IGDB refused a fresh token too.');
}

// Any IGDB endpoint by name ('games', 'popularity_primitives', ...), for
// the Discover card and the probe. The endpoint is a fixed word, never input.
export async function igdbQuery(cfg, endpoint, query, fetchImpl = fetch) {
  if (!/^[a-z_]+$/.test(endpoint)) throw new Error(`Bad IGDB endpoint ${endpoint}`);
  return igdbPost(cfg, `https://api.igdb.com/v4/${endpoint}`, query, fetchImpl);
}

// cfg: { clientId, clientSecret, store?: { get(key), set(key, value, ttl) } }.
// Two requests, one after the other: IGDB's search, then the name match
// (nameQuery), which reuses the token the first settled, so a 401's renewal
// happens once. The name match is a bonus: if it fails, the search's own
// hits still go back, and `sources.name` is null so the probe shows it.
export async function searchGames(cfg, value, fetchImpl = fetch) {
  const raw = await igdbPost(cfg, IGDB_GAMES_URL, searchQuery(value.query), fetchImpl);
  let byName = null;
  try { byName = await igdbPost(cfg, IGDB_GAMES_URL, nameQuery(value.query), fetchImpl); } catch { byName = null; }
  const hits = [...raw, ...(byName || [])].map(gameHit).filter(Boolean).filter((h) => !isAddon(h.gameType));
  const unique = hits.filter((h, i) => hits.findIndex((x) => x.igdbId === h.igdbId) === i);
  return {
    query: value.query,
    results: rankHits(unique, value.query).slice(0, SEARCH_RESULTS),
    sources: { search: raw.length, name: byName ? byName.length : null },
  };
}

// The Steam import (steamimport.mjs): IGDB games by Steam app id, through
// IGDB's external_games (source 1 is Steam: probe-steam RUN 1, which matched
// 350 of 352). Map appid → IGDB id, hits only; asked in chunks of 500, the
// most a query returns.
export const STEAM_SOURCE = 1;
const IGDB_EXTERNAL_URL = 'https://api.igdb.com/v4/external_games';
const CHUNK = 500;
export async function steamMatches(cfg, appids, fetchImpl = fetch) {
  const ids = [...new Set(appids)].filter((id) => Number.isSafeInteger(id) && id > 0);
  const out = new Map();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const rows = await igdbPost(cfg, IGDB_EXTERNAL_URL, `fields game, uid; where external_game_source = ${STEAM_SOURCE} & uid = (${chunk.map((id) => `"${id}"`).join(',')}); limit ${CHUNK};`, fetchImpl);
    for (const r of rows) {
      const appid = Number(r && r.uid);
      if (Number.isSafeInteger(appid) && Number.isSafeInteger(r.game) && !out.has(appid)) out.set(appid, r.game);
    }
  }
  return out;
}

// Games by IGDB id, shaped as a search hit (gameHit), for the import's new
// list entries. Ids are numbers only, so nothing reaches the query unescaped.
export async function gamesByIds(cfg, igdbIds, fetchImpl = fetch) {
  const ids = [...new Set(igdbIds)].filter((id) => Number.isSafeInteger(id) && id > 0);
  const out = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const rows = await igdbPost(cfg, IGDB_GAMES_URL, `fields name, slug, url, first_release_date, cover.image_id, platforms.abbreviation, platforms.name, total_rating, total_rating_count, game_type.type; where id = (${chunk.join(',')}); limit ${CHUNK};`, fetchImpl);
    out.push(...rows.map(gameHit).filter(Boolean));
  }
  return out;
}

// ---- Discover (gamesdiscover.mjs) -----------------------------------------------
// What each list stands on, from probe-igdb's DISCOVER run (RUN 4):
// - Anticipated: unreleased games (a date after now) by `hypes`, IGDB's count
//   of follows before release. Games with no date at all are left out: that
//   list's top held real games (The Elder Scrolls VI) but also junk.
// - Popular: popularity type 1, "Visits" (what people look at on IGDB now:
//   GTA VI, Path of Exile 2, Clair Obscur). Type 3 "Playing" was the other
//   candidate but is evergreen (Roblox, GTA V, Minecraft). Visits also lifts
//   browser and phone games and obscurities (a chemistry quiz, "Sedap!"), so
//   a game needs the chosen platforms, and either 20 ratings or 25 hypes
//   (5 and 10 let through a school-shooting troll game and joke games).
// Both leave out IGDB's Erotic theme (42) in the query: 111 of the 500 most
// visited carried it, many with a few ratings (`themes != (42)` drops exactly
// those, RUN 4). Both drop add-ons (isAddon) and filter platforms by IGDB id
// in the query, so every row shown is on a platform the manager ticked.
export const DISCOVER_SHOW = 50;
export const POPULAR_TYPE = 1;
export const EROTIC_THEME = 42;
const POPULAR_DEPTH = 500;
const DISCOVER_FIELDS = 'fields name, slug, url, first_release_date, cover.image_id, platforms.abbreviation, platforms.name, total_rating_count, game_type.type, hypes';
const platformWhere = (ids) => `${ids.length ? ` & platforms = (${ids.join(',')})` : ''} & themes != (${EROTIC_THEME})`;
const cleanIds = (ids) => [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0);

export function anticipatedQuery(platformIds, nowSeconds) {
  return `${DISCOVER_FIELDS}; where first_release_date > ${Math.floor(nowSeconds)} & hypes > 0${platformWhere(cleanIds(platformIds))}; sort hypes desc; limit 100;`;
}
export async function anticipatedGames(cfg, platformIds, nowSeconds, fetchImpl = fetch) {
  const rows = await igdbQuery(cfg, 'games', anticipatedQuery(platformIds, nowSeconds), fetchImpl);
  return rows.map(gameHit).filter(Boolean).filter((h) => !isAddon(h.gameType)).slice(0, DISCOVER_SHOW);
}

// A Visits game worth showing: rated by a few, or followed before release.
export const popularEnough = (row) => (Number(row.total_rating_count) || 0) >= 20 || (Number(row.hypes) || 0) >= 25;
export async function popularGames(cfg, platformIds, fetchImpl = fetch) {
  const prims = await igdbQuery(cfg, 'popularity_primitives', `fields game_id, value; where popularity_type = ${POPULAR_TYPE}; sort value desc; limit ${POPULAR_DEPTH};`, fetchImpl);
  const order = cleanIds(prims.map((p) => p && p.game_id));
  if (!order.length) return [];
  const rows = await igdbQuery(cfg, 'games', `${DISCOVER_FIELDS}; where id = (${order.join(',')})${platformWhere(cleanIds(platformIds))}; limit ${POPULAR_DEPTH};`, fetchImpl);
  const byId = new Map(rows.filter(popularEnough).map((r) => [r.id, gameHit(r)]));
  return order.map((id) => byId.get(id)).filter((h) => h && !isAddon(h.gameType)).slice(0, DISCOVER_SHOW);
}

// The store as searchGames wants it, from resolveStore's { url, token }.
export function igdbStore(store) {
  return store ? { get: (k) => storeGet(store, k), set: (k, v, ttl) => storeSet(store, k, v, ttl) } : null;
}
