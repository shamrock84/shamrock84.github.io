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
// a search by relevance and refuses `sort` alongside it.
export function searchQuery(query) {
  return [
    `search ${apicalypseString(query)};`,
    'fields name, slug, url, first_release_date, cover.image_id, platforms.abbreviation, platforms.name, total_rating_count;',
    'where version_parent = null;',
    `limit ${SEARCH_RESULTS};`,
  ].join(' ');
}

// One IGDB game → what the page shows. Dates are Unix seconds; the year is
// UTC's (a release at 00:00 UTC on 1 January is that year everywhere it matters).
export function gameHit(g) {
  if (!g || !Number.isInteger(g.id) || typeof g.name !== 'string') return null;
  const released = Number.isFinite(g.first_release_date) ? new Date(g.first_release_date * 1000).toISOString().slice(0, 10) : null;
  const platforms = (Array.isArray(g.platforms) ? g.platforms : [])
    .map((p) => (p && (p.abbreviation || p.name)) || null)
    .filter(Boolean);
  return {
    igdbId: g.id,
    name: g.name,
    released,
    year: released ? Number(released.slice(0, 4)) : null,
    cover: g.cover && typeof g.cover.image_id === 'string' && /^[a-z0-9]+$/i.test(g.cover.image_id) ? `${COVER_BASE}${g.cover.image_id}.jpg` : null,
    platforms: [...new Set(platforms)],
    url: typeof g.url === 'string' && g.url.startsWith('https://www.igdb.com/') ? g.url : null,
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

// cfg: { clientId, clientSecret, store?: { get(key), set(key, value, ttl) } }.
export async function searchGames(cfg, value, fetchImpl = fetch) {
  const raw = await igdbPost(cfg, IGDB_GAMES_URL, searchQuery(value.query), fetchImpl);
  const hits = raw.map(gameHit).filter(Boolean);
  const unique = hits.filter((h, i) => hits.findIndex((x) => x.igdbId === h.igdbId) === i);
  return { query: value.query, results: unique };
}

// The store as searchGames wants it, from resolveStore's { url, token }.
export function igdbStore(store) {
  return store ? { get: (k) => storeGet(store, k), set: (k, v, ttl) => storeSet(store, k, v, ttl) } : null;
}
