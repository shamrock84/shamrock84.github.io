// myGames' PlayStation import: what the PlayStation App's own endpoints say
// the manager played (there is no public Sony API), matched to IGDB and
// handed to steamimport.mjs's planImport, which places Steam's and
// PlayStation's games on the lists by one set of rules. api/fam.js runs both
// in `resource=gamesrefresh`.
//
// Everything here was read first with probe-psn.mjs (its RUN log is the
// authority; the URLs, client id and Basic header are psn-api's, copied there):
//   - Sign-in: PSN_NPSSO (a Vercel variable; the `npsso` cookie of a browser
//     signed in to playstation.com, as good as the password) → an access code
//     (authorize, read from the redirect's Location) → an access token. The
//     refresh token lasts only 10 days (RUN 1), so every run signs in from the
//     NPSSO instead of keeping one; when the NPSSO expires, the run says so and
//     the manager pastes a new one. No token or code is ever logged, stored or
//     put in an error.
//   - Played games: gamelist v2 with NO categories param (it reads the most:
//     358 vs 331), 200 a page, newest first. playDuration is ISO 8601. One game
//     can be several title ids (PS4 and PS5 versions): grouped by concept id.
//   - Matching (RUN 2): IGDB's external_game_source 36, "Playstation Store
//     US", keeps the CONCEPT ID as uid: 308 of 342 games. Title ids match
//     nothing. The rest by an exact cleaned name on a PlayStation platform,
//     taken only when exactly one game answers (15 more; never several). What
//     still misses is nearly all apps (Netflix, Prime Video…), which is how
//     apps stay off the lists.
//   - Heavy use can get an account banned (a Python wrapper's warning): a run
//     is four Sony requests (two sign-in, two pages), on the import's schedule.
//
// Matches are kept in games:psn:match (concept key → { igdbId | null, at,
// by }), so a run only asks IGDB about games it hasn't seen; a miss is retried
// after NO_MATCH_RETRY_DAYS. A name lookup is one IGDB request, so at most
// NAME_LOOKUPS_PER_RUN a run; the rest wait, unrecorded, for the next run.

import { igdbQuery, apicalypseString } from './igdb.mjs';
import { NO_MATCH_RETRY_DAYS } from './steamimport.mjs';

export const PSN_MATCH_KEY = 'games:psn:match';
export const PSN_LIBRARY_KEY = 'games:psn:library';
export const PSN_STORE_SOURCE = 36; // IGDB's "Playstation Store US" (probe-psn RUN 2)
export const NAME_LOOKUPS_PER_RUN = 15;
// PS4, PS5, PS3, Vita, PS2, PSP, PS VR, PS VR2: where an exact name may match.
export const PS_PLATFORM_IDS = [48, 167, 9, 46, 8, 38, 165, 390];

const AUTH_BASE = 'https://ca.account.sony.com/api/authz/v3/oauth';
const CLIENT_ID = '09515159-7237-4370-9b40-3806e67c0891';
const REDIRECT_URI = 'com.scee.psxandroid.scecompcall://redirect';
const SCOPE = 'psn:mobile.v2.core psn:clientapp';
// The PlayStation App's own client id:secret, base64 (psn-api's value).
const BASIC = 'Basic MDk1MTUxNTktNzIzNy00MzcwLTliNDAtMzgwNmU2N2MwODkxOnVjUGprYTV0bnRCMktxc1A=';
const GAMES_URL = 'https://m.np.playstation.com/api/gamelist/v2/users/me/titles';
const MAX_PAGES = 5; // 1,000 titles; a cap so a paging bug can't hammer Sony
const DAY_MS = 86400000;

const expired = () => Object.assign(new Error('PlayStation refused the sign-in: PSN_NPSSO has probably expired. Sign in at playstation.com, open ca.account.sony.com/api/v1/ssocookie, and put the new npsso value in Vercel\'s PSN_NPSSO (and GitHub\'s, for the probe).'), { status: 503 });

// ISO 8601 durations as Sony sends them (PT228H56M33S) → whole minutes.
export function durationMinutes(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso || '');
  if (!m || iso === 'P' || iso === 'PT') return null;
  const [, d, h, min, s] = m.map((x) => Number(x || 0));
  return Math.round(d * 1440 + h * 60 + min + s / 60);
}

async function accessToken(npsso, fetchImpl) {
  const q = new URLSearchParams({ access_type: 'offline', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPE });
  const auth = await fetchImpl(`${AUTH_BASE}/authorize?${q}`, { headers: { Cookie: `npsso=${npsso}` }, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  const location = auth.headers.get('location') || '';
  const code = new URLSearchParams(location.split('redirect/')[1] || '').get('code');
  if (!code) throw expired();
  const r = await fetchImpl(`${AUTH_BASE}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: BASIC },
    body: new URLSearchParams({ code, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code', token_format: 'jwt' }).toString(),
    signal: AbortSignal.timeout(10000),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || typeof body.access_token !== 'string') throw Object.assign(new Error(`PlayStation's sign-in answered HTTP ${r.status} without a token.`), { status: 502 });
  return body.access_token;
}

// The played games, one per concept:
//   [{ key, conceptId, name, minutes, lastPlayed (s) }], newest first.
// No titles at all is an error, never "played nothing" (it would empty Playing).
export async function readPsn(npsso, fetchImpl = fetch) {
  const at = await accessToken(npsso, fetchImpl);
  const titles = [];
  let offset = 0;
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await fetchImpl(`${GAMES_URL}?${new URLSearchParams({ limit: '200', offset: String(offset) })}`, { headers: { Authorization: `Bearer ${at}` }, signal: AbortSignal.timeout(10000) });
    const body = await r.json().catch(() => null);
    if (r.status === 401 || r.status === 403) throw expired();
    if (!r.ok || !body || !Array.isArray(body.titles)) throw new Error(`PlayStation answered the played-games list with HTTP ${r.status}.`);
    titles.push(...body.titles);
    if (!body.titles.length || body.nextOffset == null || body.nextOffset <= offset) break;
    offset = body.nextOffset;
  }
  const played = groupTitles(titles);
  if (!played.length) throw Object.assign(new Error('PlayStation listed no played games. No list was changed.'), { status: 502 });
  return played;
}

// Sony's titles, one game per concept (or per title id without one).
export function groupTitles(titles) {
  const out = new Map();
  for (const t of titles || []) {
    if (!t || typeof t !== 'object') continue;
    const name = typeof t.name === 'string' && t.name ? t.name : typeof t.localizedName === 'string' ? t.localizedName : null;
    const cid = t.concept && Number.isSafeInteger(t.concept.id) ? t.concept.id : null;
    const key = cid != null ? String(cid) : typeof t.titleId === 'string' && t.titleId ? `t:${t.titleId}` : null;
    if (!key || !name) continue;
    const minutes = durationMinutes(t.playDuration) || 0;
    const ms = Date.parse(t.lastPlayedDateTime);
    const lastPlayed = Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
    const prev = out.get(key);
    if (!prev) out.set(key, { key, conceptId: cid, name, minutes, lastPlayed });
    else {
      prev.minutes += minutes;
      if (lastPlayed && (!prev.lastPlayed || lastPlayed > prev.lastPlayed)) { prev.lastPlayed = lastPlayed; prev.name = name; }
    }
  }
  return [...out.values()].sort((a, b) => (b.lastPlayed || 0) - (a.lastPlayed || 0));
}

// Concept keys to ask IGDB about: never seen, or a miss older than the retry.
export function keysToMatch(played, matchHash, now = Date.now()) {
  const retryBefore = now - NO_MATCH_RETRY_DAYS * DAY_MS;
  return played.filter((g) => {
    const m = matchHash[g.key];
    if (!m || typeof m !== 'object') return true;
    return !Number.isSafeInteger(m.igdbId) && !(Date.parse(m.at) > retryBefore);
  });
}

// A PlayStation name as IGDB spells it: no ™®©, no trailing "PS4 & PS5",
// "PS5 Version" or "(PS4)" tag ("Grounded PS4® & PS5®" → "Grounded").
export function cleanName(name) {
  return String(name || '')
    .replace(/[™®©]/g, '')
    .replace(/\s*[-–—:]?\s*\(?(PS4|PS5|PlayStation\s*[45])(\s*(&|and|\/)\s*(PS4|PS5|PlayStation\s*[45]))?\s*(Edition|Version)?\)?\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// IGDB ids for the given games: by concept id (one request per 500), then by
// exact name for at most NAME_LOOKUPS_PER_RUN of the misses, most played
// first. Returns { found: Map key → { igdbId, by }, looked: Set of keys
// whose miss is settled (the ones to record as misses) }.
// IGDB allows four requests a second and answers 429 to back-to-back ones
// (probe-igdb, probe-psn), so name lookups are spaced by gapMs.
export async function psnMatches(cfg, games, fetchImpl = fetch, nameBudget = NAME_LOOKUPS_PER_RUN, gapMs = 300) {
  const found = new Map();
  const looked = new Set();
  const withConcept = games.filter((g) => g.conceptId != null);
  const asked = new Set(withConcept.map((g) => String(g.conceptId)));
  for (let i = 0; i < withConcept.length; i += 500) {
    const chunk = withConcept.slice(i, i + 500);
    const rows = await igdbQuery(cfg, 'external_games', `fields game, uid; where external_game_source = ${PSN_STORE_SOURCE} & uid = (${chunk.map((g) => `"${g.conceptId}"`).join(',')}); limit 500;`, fetchImpl);
    for (const r of Array.isArray(rows) ? rows : []) {
      // Only a concept asked about (by its key, which is the concept id).
      if (r && Number.isSafeInteger(r.game) && typeof r.uid === 'string' && asked.has(r.uid) && !found.has(r.uid)) found.set(r.uid, { igdbId: r.game, by: 'concept' });
    }
  }
  const misses = games.filter((g) => !found.has(g.key)).sort((a, b) => b.minutes - a.minutes);
  for (const g of misses.slice(0, Math.max(0, nameBudget))) {
    const name = cleanName(g.name);
    if (!name) { looked.add(g.key); continue; }
    if (gapMs) await new Promise((r) => setTimeout(r, gapMs));
    const rows = await igdbQuery(cfg, 'games', `fields id; where name ~ ${apicalypseString(name)} & platforms = (${PS_PLATFORM_IDS.join(',')}); limit 2;`, fetchImpl);
    if (Array.isArray(rows) && rows.length === 1 && Number.isSafeInteger(rows[0].id)) found.set(g.key, { igdbId: rows[0].id, by: 'name' });
    looked.add(g.key);
  }
  return { found, looked };
}

// The played games as planImport's plays (steamimport.mjs): matched, played.
export function psnPlays(played, match) {
  return played
    .filter((g) => g.lastPlayed && g.minutes > 0 && Number.isSafeInteger(match.get(g.key)))
    .map((g) => ({ igdbId: match.get(g.key), lastPlayed: g.lastPlayed, source: 'psn', ref: g.key }));
}

// The whole played list's play time by IGDB id, for the page (and History).
export function psnLibraryDoc(played, match, now = Date.now()) {
  const games = {};
  const unmatched = [];
  for (const g of played) {
    const id = match.get(g.key);
    if (!Number.isSafeInteger(id)) { if (g.minutes > 0) unmatched.push({ key: g.key, name: g.name }); continue; }
    const prev = games[id];
    games[id] = prev
      ? { key: prev.key, minutes: prev.minutes + g.minutes, lastPlayed: Math.max(prev.lastPlayed || 0, g.lastPlayed || 0) || null }
      : { key: g.key, minutes: g.minutes, lastPlayed: g.lastPlayed };
  }
  return { at: new Date(now).toISOString(), games, unmatched };
}

// The lists with PlayStation's play time on each game that has it, as `psn`
// (the page's "169h on PlayStation"). Copies only, as withSteamPlay.
export function withPsnPlay(games, library) {
  const lib = library && library.games && typeof library.games === 'object' ? library.games : null;
  if (!lib) return games;
  return games.map((g) => {
    const s = lib[String(g.igdbId)];
    return s && Number.isFinite(s.minutes) ? { ...g, psn: { minutes: s.minutes, lastPlayed: Number.isFinite(s.lastPlayed) ? s.lastPlayed : null } } : g;
  });
}
