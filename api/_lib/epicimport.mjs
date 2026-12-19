// myGames' Epic import: which games the manager owns on the Epic Games
// Store, matched to IGDB, for the Library card only. Epic has no public API
// for a player's library; these are the Epic launcher's own endpoints, as the
// open-source launcher Legendary calls them (probe-epic.mjs copies the hosts
// and the launcher's client id:secret from legendary/api/egs.py; its RUN log
// is the authority for everything below).
//
//   - Sign-in (RUN 1): the manager pastes a one-time authorization code into
//     the Admin tab's Imports card (resource=gamesrefresh, action
//     epic-connect). It is exchanged at once for tokens; only the REFRESH
//     token is kept, in games:epic:token, never returned, logged or put in an
//     error. It lasts 365 days and ROTATES: every run refreshes, and the new
//     one is saved before anything else (a lost save means pasting a new
//     code). The access token (36 hours) is never stored.
//   - Library (RUN 1): /library/api/public/items, ~100 records a page with a
//     cursor; every record is an APPLICATION with a catalogItemId and
//     namespace.
//   - Catalog (RUN 1–2): one bulk request per namespace gives the title and
//     categories. A game is in BOTH `games` and `applications`; DLC has a
//     mainGameItem. Titles never change, so each item is read once and kept
//     in games:epic:match; at most CATALOG_PER_RUN items a run.
//   - No play time (RUN 2): the manager plays Epic games through the Heroic
//     launcher, which keeps its time on the computer itself, and Epic's playtime
//     endpoint answers empty. So Epic games feed the Library only, never
//     Playing or Wishlist (planImport never sees them).
//   - Matching (RUN 2–3): IGDB's Epic Games Store source (26) keys its uid by
//     the STORE page's id, which the library and catalog never give, so
//     matching is BY NAME: exact names on PC (`name ~`, case-insensitive),
//     asked in the spellings epicNameVariants makes (edition words stripped
//     by cleanEpicName; " - " and ": " swapped, RUN 2's misses being mostly
//     "Deus Ex - Mankind Divided" vs "Deus Ex: Mankind Divided"), then
//     pickEpicMatch compares with punctuation dropped; among several, the one
//     IGDB lists on the Epic store, then the most rated. NOT IGDB's `search`:
//     inside a multiquery it answers [] for every query (the first real
//     import matched 0 of 118), and alone it ranks badly ("Control" isn't in
//     its top 5 for "Control"). Tools and builds (editors, soundtracks, PTR,
//     beta) are skipped. Ten lookups ride one IGDB multiquery request, at
//     most LOOKUPS_PER_RUN a run; a miss is retried after NO_MATCH_RETRY_DAYS,
//     and at once when it was asked by an older matcher (MATCH_VERSION).
//
// games:epic:match is a hash, catalogItemId → { title, kind, igdbId?, at? }:
// kind 'game' | 'dlc' | 'other' from the catalog; igdbId (or null, a miss) and
// at once IGDB was asked. games:epic:library is { at, games: { igdbId: { key,
// acquired } }, owned, unmatched }, which gameslibrary.mjs joins.

import { igdbQuery, apicalypseString } from './igdb.mjs';
import { NO_MATCH_RETRY_DAYS } from './steamimport.mjs';

export const EPIC_TOKEN_KEY = 'games:epic:token';
export const EPIC_MATCH_KEY = 'games:epic:match';
export const EPIC_LIBRARY_KEY = 'games:epic:library';
export const EPIC_STORE_SOURCE = 26; // IGDB's "Epic Games Store" (probe-epic RUN 1)
export const CATALOG_PER_RUN = 150;
export const LOOKUPS_PER_RUN = 120; // 12 multiquery requests
// Bumped when matching changes, so misses from the older matcher are asked
// again at once (version 1, IGDB's search, matched nothing).
export const MATCH_VERSION = 2;
const PC_PLATFORM = 6;
const MAX_PAGES = 20; // 2,000 records; a cap so a paging bug can't hammer Epic
const DAY_MS = 86400000;

const OAUTH = 'https://account-public-service-prod03.ol.epicgames.com/account/api/oauth/token';
const LIBRARY = 'https://library-service.live.use1a.on.epicgames.com/library/api/public/items';
const CATALOG = 'https://catalog-public-service-prod06.ol.epicgames.com/catalog/api/shared/namespace';
// The Epic launcher's own client id:secret (Legendary's).
const BASIC = `Basic ${Buffer.from('34a02cf8f4414e29b15921876da36f9a:daafbccc737745039dffe53d94fc76cf').toString('base64')}`;
const UA = 'UELauncher/11.0.1-14907503+++Portal+Release-Live Windows/10.0.19041.1.256.64bit';

const signedOut = () => Object.assign(new Error('Epic signed this site out. On the Imports card, paste a fresh code (see its note) to sign in again.'), { status: 503, signedOut: true });

// A code as Epic's redirect page shows it: 32 hex characters.
export function validEpicCode(code) {
  return typeof code === 'string' && /^[0-9a-f]{32}$/i.test(code.trim());
}

async function token(params, fetchImpl) {
  const r = await fetchImpl(OAUTH, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: BASIC, 'User-Agent': UA },
    body: new URLSearchParams({ ...params, token_type: 'eg1' }).toString(),
    signal: AbortSignal.timeout(10000),
  });
  const raw = await r.json().catch(() => ({}));
  if (!r.ok || !raw.access_token || !raw.refresh_token) return { error: typeof raw.errorCode === 'string' ? raw.errorCode : `HTTP ${r.status}`, status: r.status };
  const exp = Date.parse(raw.refresh_expires_at);
  return { accessToken: raw.access_token, saved: { refreshToken: raw.refresh_token, accountId: typeof raw.account_id === 'string' ? raw.account_id : null, refreshExpiresAt: Number.isFinite(exp) ? new Date(exp).toISOString() : null } };
}

// The pasted code → what is kept (never the access token).
export async function exchangeEpicCode(code, fetchImpl = fetch) {
  const out = await token({ grant_type: 'authorization_code', code: code.trim() }, fetchImpl);
  if (out.error) {
    const used = /authorization_code_not_found|invalid_grant/i.test(out.error);
    throw Object.assign(new Error(used ? 'Epic didn\'t accept that code: it was already used or has expired (they last a few minutes). Get a fresh one and paste it straight away.' : `Epic refused the sign-in (${out.error}).`), { status: 400 });
  }
  return { ...out.saved, at: new Date().toISOString() };
}

// A refresh: the new access token, and the rotated refresh token to save first.
export async function refreshEpic(saved, fetchImpl = fetch) {
  const out = await token({ grant_type: 'refresh_token', refresh_token: saved.refreshToken }, fetchImpl);
  if (out.error) {
    if (out.status === 400 || out.status === 401 || /invalid_grant|token/i.test(out.error)) throw signedOut();
    throw new Error(`Epic's sign-in answered ${out.error}`);
  }
  return { accessToken: out.accessToken, saved: { ...out.saved, accountId: out.saved.accountId || saved.accountId, at: new Date().toISOString() } };
}

const epicGet = async (url, accessToken, fetchImpl) => {
  const r = await fetchImpl(url, { headers: { Authorization: `bearer ${accessToken}`, 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
  if (r.status === 401) throw signedOut();
  if (!r.ok) throw new Error(`Epic answered HTTP ${r.status}`);
  return r.json();
};

// Every library record (catalogItemId, namespace, acquired). An empty library
// is an error, as Steam's is: it means the read went wrong, not that the
// manager owns nothing.
export async function readEpicLibrary(accessToken, fetchImpl = fetch) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const q = new URLSearchParams({ includeMetadata: 'true' });
    if (cursor) q.set('cursor', cursor);
    const body = await epicGet(`${LIBRARY}?${q}`, accessToken, fetchImpl);
    const records = body && Array.isArray(body.records) ? body.records : [];
    for (const x of records) {
      if (!x || typeof x.catalogItemId !== 'string' || typeof x.namespace !== 'string' || !x.catalogItemId || x.namespace === 'ue') continue;
      out.push({ key: x.catalogItemId, namespace: x.namespace, acquired: typeof x.acquisitionDate === 'string' ? x.acquisitionDate : null });
    }
    cursor = body && body.responseMetadata && body.responseMetadata.nextCursor;
    if (!cursor || !records.length) break;
  }
  if (!out.length) throw new Error('Epic returned an empty library.');
  return out;
}

// What a catalog item is: a base game, DLC, or something else (an app, a tool).
export function epicKind(item) {
  if (!item || typeof item !== 'object') return 'other';
  const paths = (Array.isArray(item.categories) ? item.categories : []).map((c) => c && c.path);
  if (item.mainGameItem || paths.some((p) => /^(addons|digitalextras)/.test(p || ''))) return 'dlc';
  if (!paths.includes('games') || isToolTitle(item.title)) return 'other';
  return 'game';
}

// Editors, soundtracks, test builds and servers (RUN 2's misses), never games.
export function isToolTitle(title) {
  const t = String(title || '');
  return /\b(editor|archiver|soundtrack|OST|public test(ing)?|PTR|beta|dedicated server|benchmark|SDK|playtest)\b/i.test(t) || /beta$/i.test(t);
}

// The items whose catalog entry isn't known yet, by namespace, at most max.
export function catalogToFetch(records, matchHash, max = CATALOG_PER_RUN) {
  const byNs = new Map();
  let n = 0;
  for (const r of records) {
    const m = matchHash[r.key];
    if (m && typeof m === 'object' && typeof m.kind === 'string') continue;
    if (n >= max) break;
    if (!byNs.has(r.namespace)) byNs.set(r.namespace, []);
    if (!byNs.get(r.namespace).includes(r.key)) { byNs.get(r.namespace).push(r.key); n++; }
  }
  return byNs;
}

// One bulk request per namespace, a few at a time. Returns key → { title, kind }.
export async function readEpicCatalog(accessToken, byNs, fetchImpl = fetch, { concurrency = 6, deadline = Infinity } = {}) {
  const found = new Map();
  const jobs = [...byNs.entries()];
  const worker = async () => {
    while (jobs.length && Date.now() < deadline) {
      const [ns, ids] = jobs.shift();
      const q = new URLSearchParams({ country: 'US', locale: 'en-US', includeMainGameDetails: 'false', includeDLCDetails: 'false' });
      for (const id of ids.slice(0, 50)) q.append('id', id);
      // One namespace failing skips it (asked again next run); signed out stops all.
      let body;
      try { body = await epicGet(`${CATALOG}/${encodeURIComponent(ns)}/bulk/items?${q}`, accessToken, fetchImpl); } catch (err) { if (err.signedOut) throw err; continue; }
      for (const id of ids) {
        const item = body && body[id];
        if (item && typeof item.title === 'string') found.set(id, { title: item.title.slice(0, 200), kind: epicKind(item) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  return found;
}

// An Epic title as IGDB would spell it: no ™®©, no trailing edition words
// ("Dragon Age: Inquisition – Game of the Year Edition" → "Dragon Age:
// Inquisition", "Predator: Hunting Grounds Standard Edition").
export function cleanEpicName(title) {
  return String(title || '')
    .replace(/[™®©]/g, '')
    .replace(/\s*[-–—:]?\s*(game of the year|goty|standard|deluxe|digital deluxe|complete|definitive|ultimate|gold|premium|special|anniversary|ecto|enhanced|director'?s cut)\s+edition\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// The exact names to ask IGDB for: as Epic spells it (marks dropped),
// cleaned, and each with " - " and ": " swapped. At most four.
export function epicNameVariants(title) {
  const plain = String(title || '').replace(/[™®©]/g, '').replace(/\s+/g, ' ').trim();
  const out = [];
  for (const n of [plain, cleanEpicName(title)]) {
    if (!n) continue;
    out.push(n, n.replace(/\s+[-–—]\s+/g, ': '), n.replace(/:\s+/g, ' - '));
  }
  return [...new Set(out)].slice(0, 4);
}

// For comparing names: letters and digits only, accents and case dropped,
// "&" as "and" ("Deus Ex - Mankind Divided" = "Deus Ex: Mankind Divided").
export function normName(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/&/g, 'and').replace(/[^a-z0-9]/g, '');
}

// The IGDB game for an Epic title, from its search candidates: names equal
// once normalized (as cleaned, or as Epic spells it); among several, the one
// on the Epic store, then the most rated. null when none is equal.
export function pickEpicMatch(title, candidates) {
  const want = new Set([normName(cleanEpicName(title)), normName(title)].filter(Boolean));
  const same = (Array.isArray(candidates) ? candidates : []).filter((c) => c && Number.isSafeInteger(c.id) && want.has(normName(c.name)));
  if (!same.length) return null;
  const onEpic = (c) => (Array.isArray(c.external_games) ? c.external_games : []).some((e) => e && (e.external_game_source === EPIC_STORE_SOURCE || e.category === EPIC_STORE_SOURCE));
  same.sort((a, b) => (onEpic(b) - onEpic(a)) || ((b.total_rating_count || 0) - (a.total_rating_count || 0)) || (a.id - b.id));
  return same[0].id;
}

// The games to ask IGDB about: known as games, unmatched, and never asked or
// a miss older than the retry.
export function epicKeysToMatch(records, matchHash, now = Date.now()) {
  const retryBefore = now - NO_MATCH_RETRY_DAYS * DAY_MS;
  const seen = new Set();
  return records.filter((r) => {
    if (seen.has(r.key)) return false;
    seen.add(r.key);
    const m = matchHash[r.key];
    if (!m || m.kind !== 'game' || Number.isSafeInteger(m.igdbId)) return false;
    return m.v !== MATCH_VERSION || !(Date.parse(m.at) > retryBefore);
  });
}

// One IGDB multiquery per ten titles. games: [{ key, title }]. Returns
// { found: Map key → igdbId, looked: Set of keys asked (found or not) }.
export async function epicMatches(cfg, games, fetchImpl = fetch, { max = LOOKUPS_PER_RUN, gapMs = 300, deadline = Infinity } = {}) {
  const found = new Map();
  const looked = new Set();
  const todo = games.slice(0, Math.max(0, max));
  for (let i = 0; i < todo.length && Date.now() < deadline; i += 10) {
    const chunk = todo.slice(i, i + 10);
    const queries = chunk.map((g, j) => {
      const names = epicNameVariants(g.title).map((n) => `name ~ ${apicalypseString(n)}`).join(' | ');
      return `query games "g${j}" { fields id, name, total_rating_count, external_games.external_game_source; where (${names}) & platforms = (${PC_PLATFORM}); limit 10; };`;
    });
    if (i && gapMs) await new Promise((r) => setTimeout(r, gapMs));
    const out = await igdbQuery(cfg, 'multiquery', queries.join('\n'), fetchImpl);
    const byName = new Map((Array.isArray(out) ? out : []).map((x) => [x && x.name, x && x.result]));
    chunk.forEach((g, j) => {
      const id = pickEpicMatch(g.title, byName.get(`g${j}`));
      if (id) found.set(g.key, id);
      looked.add(g.key);
    });
  }
  return { found, looked };
}

// What the Library joins: each matched game once (its earliest acquisition).
export function epicLibraryDoc(records, match, now = Date.now()) {
  const games = {};
  let owned = 0;
  let unmatched = 0;
  const seen = new Set();
  for (const r of records) {
    if (seen.has(r.key)) continue;
    seen.add(r.key);
    const m = match[r.key];
    if (!m || m.kind !== 'game') continue;
    owned++;
    if (!Number.isSafeInteger(m.igdbId)) { unmatched++; continue; }
    const prev = games[m.igdbId];
    if (!prev || (r.acquired && (!prev.acquired || r.acquired < prev.acquired))) games[m.igdbId] = { key: r.key, acquired: r.acquired };
  }
  return { at: new Date(now).toISOString(), games, owned, unmatched };
}

// Epic ownership on list answers (api/fam.js withPlay), as withSteamPlay and
// withPsnPlay join theirs: { acquired }, never stored on an entry.
export function withEpicOwned(games, library) {
  const lib = library && library.games && typeof library.games === 'object' ? library.games : null;
  if (!lib) return games;
  return games.map((g) => {
    const e = lib[String(g.igdbId)];
    return e && typeof e === 'object' ? { ...g, epic: { acquired: typeof e.acquired === 'string' ? e.acquired : null } } : g;
  });
}
