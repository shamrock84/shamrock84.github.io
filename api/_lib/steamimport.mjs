// myGames' Steam import: Valve's Web API (official; probe-steam.mjs RUN 1)
// read on a schedule, matched to IGDB by Steam app id, and placed on the
// lists in games:list (gamelist.mjs). api/fam.js runs it as
// `resource=gamesrefresh`: cron-job.org's POST (GAMETIME_CHECK_SECRET Bearer)
// or the Admin tab's button (login), one run at a time (STEAM_LOCK_KEY).
//
// The rules, settled with the manager (2026-12-18):
//   - Playing gets every matched game played in the last RECENT_DAYS days,
//     and never fewer than FALLBACK_COUNT: with fewer played in the window,
//     it is topped up with the most recently played, whenever that was (the
//     manager, 2026-12-18: one game in the window left Playing nearly empty).
//     A game played in the window moves there from Wishlist, even one the
//     manager placed; a top-up game moves only if the import placed it (an
//     old play doesn't overrule a hand-made Wishlist).
//   - Wishlist gets the Steam wishlist.
//   - The import adds, moves and removes ONLY its own entries (source
//     'steam', which a hand change clears; gamelist.mjs listEntry): its
//     Playing entries leave when they fall out of the rule above, its Want
//     to play entries when they leave the wishlist without being bought.
//     A game placed or touched by hand is never removed or demoted.
//   - Nothing the manager took off a list (×, games:dismissed) comes back
//     on its own; adding it by hand clears that. Games on Finished or Did not
//     finish are skipped the same way when choosing Playing.
//   - Owned but never played games (251 of 352 in RUN 1) are never listed.
//
// Matches are kept in games:steam:match (appid → { igdbId | null, at }), so
// a run only asks IGDB about app ids it hasn't seen; a miss is retried after
// NO_MATCH_RETRY_DAYS. Play time for the whole library is kept in
// games:steam:library (for the page and the Library card), and each run's
// outcome in games:steam:status (the Admin tab's line).
//
// An empty library is an error, never "you own nothing": RUN 1 showed that a
// private "Game details" setting answers 200 with no games, and believing it
// would empty Playing. A run that fails changes no list.
//
// PlayStation (psnimport.mjs) feeds the same rules: planImport takes every
// source's played games at once, so "played in the last 30 days" and "the
// last 3" are across Steam and PlayStation together, and its entries are
// marked source 'psn'. A source that couldn't be read (or is switched off)
// is FROZEN: its own entries stay as they are, never removed for want of
// data, while the other source still runs.

export const STEAM_MATCH_KEY = 'games:steam:match';
export const STEAM_LIBRARY_KEY = 'games:steam:library';
export const STEAM_STATUS_KEY = 'games:steam:status';
export const STEAM_LOCK_KEY = 'games:steam:lock';
export const GAMES_DISMISSED_KEY = 'games:dismissed';
export const RECENT_DAYS = 30;
export const FALLBACK_COUNT = 3;
export const NO_MATCH_RETRY_DAYS = 7;
// RUN 1: some games say 1970-01-02 for "never recorded". Steam launched in
// September 2003, so nothing earlier is a real date.
export const STEAM_EPOCH = Date.parse('2003-09-01T00:00:00Z') / 1000;

const STEAM_API = 'https://api.steampowered.com';
const DAY_MS = 86400000;

export const validSteamId = (v) => typeof v === 'string' && /^7656\d{13}$/.test(v);

async function steamGet(path, params, fetchImpl) {
  const qs = new URLSearchParams({ format: 'json', ...params });
  const r = await fetchImpl(`${STEAM_API}${path}?${qs}`, { signal: AbortSignal.timeout(10000) });
  const body = await r.json().catch(() => null);
  // Never the URL: the key rides in its query string.
  if (r.status === 401 || r.status === 403) throw Object.assign(new Error(`Steam refused the key (HTTP ${r.status}). Check STEAM_API_KEY in Vercel.`), { status: 503 });
  if (!r.ok || !body || typeof body.response !== 'object' || body.response === null) throw new Error(`Steam answered ${path.split('/')[2]} with HTTP ${r.status}${body ? '' : ' and no JSON'}.`);
  return body.response;
}

// { owned: [{ appid, name, minutes, lastPlayed }], wishlist: [{ appid, added }] }
export async function readSteam({ key, steamId }, fetchImpl = fetch) {
  const owned = await steamGet('/IPlayerService/GetOwnedGames/v1/', { key, steamid: steamId, include_appinfo: '1', include_played_free_games: '1' }, fetchImpl);
  const games = Array.isArray(owned.games) ? owned.games : [];
  if (!games.length) {
    throw Object.assign(new Error('Steam listed no games. That is what a private profile looks like: set Game details to Public in Steam (Edit Profile → Privacy Settings). No list was changed.'), { status: 502 });
  }
  const wish = await steamGet('/IWishlistService/GetWishlist/v1/', { key, steamid: steamId }, fetchImpl);
  const items = Array.isArray(wish.items) ? wish.items : [];
  return {
    owned: games.filter((g) => Number.isSafeInteger(g.appid) && g.appid > 0).map((g) => ({
      appid: g.appid,
      name: typeof g.name === 'string' ? g.name : null,
      minutes: Number.isFinite(g.playtime_forever) ? g.playtime_forever : 0,
      lastPlayed: Number.isFinite(g.rtime_last_played) && g.rtime_last_played >= STEAM_EPOCH ? g.rtime_last_played : null,
    })),
    wishlist: items.filter((w) => Number.isSafeInteger(w.appid) && w.appid > 0).map((w) => ({ appid: w.appid, added: Number.isFinite(w.date_added) ? w.date_added : null })),
  };
}

// App ids to ask IGDB about: never seen, or a miss older than the retry.
export function appIdsToMatch(appids, matchHash, now = Date.now()) {
  const retryBefore = now - NO_MATCH_RETRY_DAYS * DAY_MS;
  return [...new Set(appids)].filter((id) => {
    const m = matchHash[String(id)];
    if (!m || typeof m !== 'object') return true;
    return !Number.isSafeInteger(m.igdbId) && !(Date.parse(m.at) > retryBefore);
  });
}

// Steam's owned games as planImport's plays: matched, played, a real date.
export function steamPlays(owned, match) {
  return owned
    .filter((g) => g.lastPlayed && g.minutes > 0 && Number.isSafeInteger(match.get(g.appid)))
    .map((g) => ({ igdbId: match.get(g.appid), lastPlayed: g.lastPlayed, source: 'steam', ref: g.appid }));
}

// The games Playing should hold: played in the window, newest first, topped
// up to FALLBACK_COUNT with the latest played before it. One game played on
// two platforms counts once, by its latest play. Dismissed games are left
// out before counting, so the top-up still makes three. `fallback` is true
// when a top-up was needed; `recent` holds the ones played in the window.
export function playingIds(plays, dismissed, now = Date.now()) {
  const latest = new Map();
  for (const p of plays) {
    if (!Number.isSafeInteger(p.igdbId) || !p.lastPlayed || dismissed.has(p.igdbId)) continue;
    const prev = latest.get(p.igdbId);
    if (!prev || p.lastPlayed > prev.lastPlayed) latest.set(p.igdbId, p);
  }
  const played = [...latest.values()].sort((a, b) => b.lastPlayed - a.lastPlayed);
  const since = (now - RECENT_DAYS * DAY_MS) / 1000;
  const recent = played.filter((g) => g.lastPlayed >= since);
  // `played` is newest first, so the window's games are its head.
  const chosen = played.slice(0, Math.max(recent.length, FALLBACK_COUNT));
  return { ids: chosen.map((g) => g.igdbId), fallback: recent.length < FALLBACK_COUNT, recent: new Set(recent.map((g) => g.igdbId)), from: new Map(chosen.map((g) => [g.igdbId, g])) };
}

// Steam alone, as before PlayStation (the tests' long-standing shape).
export function steamPlayingIds(owned, match, dismissed, now = Date.now()) {
  const r = playingIds(steamPlays(owned, match), dismissed, now);
  return { ids: r.ids, fallback: r.fallback, appidOf: new Map([...r.from].map(([id, p]) => [id, p.ref])) };
}

// What a run changes, from what it read. Pure, so every rule above is tested
// (test-mygames.mjs) without Steam, Sony, IGDB or a store.
//   plays: [{ igdbId, lastPlayed (s), source, ref }] from every source read
//     (steamPlays, psnPlays); wishlist: [{ igdbId, ref }] (Steam's);
//   ownedIds: Set of igdbId Steam owns (a bought wishlist game stays wanted);
//   list: games:list as { [igdbId]: entry }; dismissed: Set of igdbId;
//   frozen: Set of sources not read this run (their entries are left alone).
// Returns { add: [{ igdbId, status, source, ref }], move: [igdbId], remove: [igdbId], fallback }.
export const IMPORT_SOURCES = ['steam', 'psn'];
export function planImport({ plays, wishlist = [], ownedIds = new Set(), list, dismissed, frozen = new Set(), now = Date.now() }) {
  const entry = (id) => list[String(id)] || null;
  const ours = (e) => !!e && IMPORT_SOURCES.includes(e.source);
  const live = (e) => ours(e) && !frozen.has(e.source);
  // Finished, Did not finish and Paused games are the manager's to move:
  // skipped like dismissed ones, so the fallback's three are three games
  // still in play, and a play on a paused game never pulls it back to Playing.
  const HAND_ONLY = ['beaten', 'dropped', 'paused'];
  const done = new Set(Object.values(list).filter((e) => e && HAND_ONLY.includes(e.status)).map((e) => e.igdbId));
  const playing = playingIds(plays, new Set([...dismissed, ...done]), now);
  const add = [];
  const move = [];
  const remove = [];
  const placed = new Set();

  for (const id of playing.ids) {
    placed.add(id);
    const e = entry(id);
    const p = playing.from.get(id);
    if (!e) add.push({ igdbId: id, status: 'playing', source: p.source, ref: p.ref });
    else if (e.status === 'want' && (playing.recent.has(id) || ours(e))) move.push(id);
  }
  const wishIds = new Map();
  for (const w of wishlist) if (Number.isSafeInteger(w.igdbId) && !wishIds.has(w.igdbId)) wishIds.set(w.igdbId, w.ref);
  for (const [id, ref] of wishIds) {
    if (placed.has(id) || dismissed.has(id) || entry(id)) continue;
    placed.add(id);
    add.push({ igdbId: id, status: 'want', source: 'steam', ref });
  }
  const keepPlaying = new Set(playing.ids);
  for (const e of Object.values(list)) {
    if (!live(e) || !Number.isSafeInteger(e.igdbId)) continue;
    if (e.status === 'playing' && !keepPlaying.has(e.igdbId)) remove.push(e.igdbId);
    // Bought (owned) but not yet played: it stays wanted.
    if (e.status === 'want' && e.source === 'steam' && !wishIds.has(e.igdbId) && !ownedIds.has(e.igdbId) && !keepPlaying.has(e.igdbId)) remove.push(e.igdbId);
  }
  return { add, move, remove, fallback: playing.fallback };
}

// Steam alone (the tests' long-standing shape: add carries steamAppId).
export function planSteamImport({ owned, wishlist, match, list, dismissed, now = Date.now() }) {
  const plan = planImport({
    plays: steamPlays(owned, match),
    wishlist: wishlist.map((w) => ({ igdbId: match.get(w.appid), ref: w.appid })),
    ownedIds: new Set(owned.map((g) => match.get(g.appid)).filter(Number.isSafeInteger)),
    list, dismissed, now,
  });
  return { ...plan, add: plan.add.map(({ igdbId, status, ref }) => ({ igdbId, status, steamAppId: ref })) };
}

// The whole library's play time by IGDB id, for the page (and History later).
export function libraryDoc(owned, match, now = Date.now()) {
  const games = {};
  const unmatched = [];
  for (const g of owned) {
    const id = match.get(g.appid);
    if (!Number.isSafeInteger(id)) { if (g.minutes > 0) unmatched.push({ appid: g.appid, name: g.name }); continue; }
    const prev = games[id];
    // Two app ids on one IGDB game (an edition and its remaster): add them up.
    games[id] = prev
      ? { appid: prev.appid, minutes: prev.minutes + g.minutes, lastPlayed: Math.max(prev.lastPlayed || 0, g.lastPlayed || 0) || null }
      : { appid: g.appid, minutes: g.minutes, lastPlayed: g.lastPlayed };
  }
  return { at: new Date(now).toISOString(), games, unmatched };
}

// The lists with Steam's play time on each game that has it (the page's
// "55h on Steam · played Feb 2"), from the library doc the last import wrote.
// Copies only: the stored entries never hold play time, which changes daily.
export function withSteamPlay(games, library) {
  const lib = library && library.games && typeof library.games === 'object' ? library.games : null;
  if (!lib) return games;
  return games.map((g) => {
    const s = lib[String(g.igdbId)];
    return s && Number.isFinite(s.minutes) ? { ...g, steam: { minutes: s.minutes, lastPlayed: Number.isFinite(s.lastPlayed) ? s.lastPlayed : null } } : g;
  });
}
