// Vercel serverless function: live scoring only, polled by the Scoring tab
// every ~30s while it's open. Deliberately separate from the GitHub Actions
// sync (scripts/fetch-rosters.mjs) which handles rosters/standings on a much
// slower 4-hour cadence and commits to the repo — this never writes anywhere,
// it just answers requests with fresh scores.
//
// Requires the same MFL_USERNAME/MFL_PASSWORD/ESPN_S2/ESPN_SWID as the GitHub
// Actions secrets, set separately as Vercel project environment variables
// (secrets aren't shared across platforms).

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  mflLogin,
  fetchMflFranchiseNames,
  fetchScoring,
  loadPlayerMap,
  fetchMflInjuries,
  fetchEspnScoring,
  fetchSleeperScoring,
  fetchSleeperWeekStats,
  fetchNflGames,
  gameClocksFromGames,
  isPastWeeklyRolloverCutoff,
  loadSleeperPlayerMap,
  setMflRequestInterval,
  currentNflWeek,
  fetchEspnBoxscore,
  addBoxscoreToStatIndex,
  nflBoxscorePlayerLines,
  fetchMflSkillPositionRates,
} from '../scripts/lib/providers.mjs';
import { applyCors } from './_lib/cors.mjs';
// scripts/lib/fantasypros.mjs is a new import boundary for api/ — see
// vercel.json's ignoreCommand, which now watches this file too. Without
// that, a commit touching only fantasypros.mjs would silently skip the
// Vercel deploy this function needs (see CLAUDE.md's own note about
// attachInjuryDetail avoiding this exact trap for the sync's fetch-rosters.mjs).
import { fetchProjections, fantasyProsApiKey, normalizePlayerName, nflSeasonPhase } from '../scripts/lib/fantasypros.mjs';

const CONFIG_PATH = fileURLToPath(new URL('../config/leagues.json', import.meta.url));

// Explicit rather than relying on Vercel's default execution ceiling — see
// LIVE_SCORING_MFL_INTERVAL_MS's own comment below. A fully-cold poll's
// worst case (~30 MFL requests across every league, paced 300ms apart, plus
// a possible 429 retry chain on top) can approach 10+ seconds; 30s leaves
// real margin instead of hoping the platform default happened to cover it,
// which is the assumption that ran out of room the last two times this
// pacing interval needed raising.
export const config = { maxDuration: 30 };

// Module-level cache — persists across warm invocations of this function
// instance (not guaranteed across cold starts, which is fine: worst case we
// just re-login / re-fetch names once). Keeps steady-state polling down to
// one cheap request per league instead of re-authenticating and re-fetching
// static franchise names on every single poll.
const cache = {
  mflCookie: null,
  mflCookieAt: 0,
  mflNames: new Map(), // leagueId -> { nameById: Map<franchiseId, name>, ownerById: Map<franchiseId, ownerName|null> }
  mflNamesAt: new Map(), // leagueId -> timestamp
  sleeperPlayerMap: null,
  sleeperPlayerMapAt: 0,
  mflPlayerMap: null, // loadPlayerMap's id -> { name, position, team }
  mflPlayerMapAt: 0,
  mflInjuries: null, // fetchMflInjuries' id -> { status, detail }
  mflInjuriesAt: 0,
  nflWeek: null,
  nflWeekAt: 0,
  projections: null, // fetchProjections' index: { byMflId, byName, meta }
  projectionsAt: 0,
  projectionsWeek: null, // the week the cached index above was fetched for
  espnBoxscores: new Map(), // eventId -> { boxscore, final } — see getEspnBoxscore
  mflRates: new Map(), // leagueId -> Map<position, Map<eventCode, rate>>
  mflRatesAt: new Map(), // leagueId -> timestamp
};

const COOKIE_TTL_MS = 20 * 60 * 1000; // 20 min
const NAMES_TTL_MS = 60 * 60 * 1000; // 1 hour
// Sleeper's own player-team assignments (used for minutesRemaining) barely
// move within a week, unlike the NFL game clocks below — same TTL reasoning
// as the MFL franchise names above, just for a different provider's mostly-
// static lookup. The clocks themselves are NOT cached at all: they're the
// one thing that's genuinely different every poll while a game is live, and
// fetching the public NFL scoreboard fresh each time is one cheap,
// unauthenticated request shared across every ESPN/Sleeper league in that
// poll — not one per league.
const SLEEPER_PLAYER_MAP_TTL_MS = 60 * 60 * 1000; // 1 hour
// MFL's own global player list, for the Scoring tab's detail drawer — it
// needs a name/position beside each starter, and MFL's liveScoring response
// identifies players by id alone.
//
// Same TTL and same reasoning as the Sleeper map above: names, positions and
// NFL teams barely move within a week, so this is cached hard. What makes it
// worth caching harder than anything else in this file is its shape — it is
// ONE GLOBAL request (TYPE=players, every player in the league universe, a
// multi-megabyte response), not one per league, so a warm instance pays it
// once and every MFL league in every later poll reads it for free. It is
// also the only MFL request in this file that is NOT league-scoped, which is
// why it sits outside the Promise.allSettled fan-out below rather than
// inside it.
const MFL_PLAYER_MAP_TTL_MS = 60 * 60 * 1000; // 1 hour
// The current NFL week changes at most once a week — 30 minutes is
// generous rather than measured, same caveat as every other interval in
// this file. currentNflWeek() itself is a public, unauthenticated Sleeper
// read (no league scoping), so this is one small shared cost per poll, not
// per league.
const NFL_WEEK_TTL_MS = 30 * 60 * 1000;
// Projections don't move within a week (see fantasypros.mjs's own note that
// the endpoint carries no last_updated at all), so an hour-plus TTL is
// safe — this keeps the whole feature to a handful of FantasyPros calls a
// day, not one per 30s poll. Invalidated early (see getProjections) the
// moment the cached week no longer matches the current one, so a Tuesday
// rollover can't serve last week's numbers for up to an hour.
const PROJECTIONS_TTL_MS = 60 * 60 * 1000;
// A league's own scoring rules (TYPE=rules, behind the MFL half of the
// stat-breakdown popover — see mfl/README.md and
// fetchMflSkillPositionRates' own comment) essentially never change
// in-season, so this is cached at least as hard as MFL franchise names —
// reusing NAMES_TTL_MS rather than inventing a second identical constant.

async function getSleeperPlayerMap() {
  const age = Date.now() - cache.sleeperPlayerMapAt;
  if (cache.sleeperPlayerMap && age < SLEEPER_PLAYER_MAP_TTL_MS) {
    return cache.sleeperPlayerMap;
  }
  cache.sleeperPlayerMap = await loadSleeperPlayerMap();
  cache.sleeperPlayerMapAt = Date.now();
  return cache.sleeperPlayerMap;
}

// Returns null (never throws) on failure — a missing player map costs the
// drawer its names and positions (it falls back to showing the raw MFL id),
// but must never cost the whole poll its actual scores. Same degrade-not-fail
// posture as getProjections below.
async function getMflPlayerMap(cookie) {
  const age = Date.now() - cache.mflPlayerMapAt;
  if (cache.mflPlayerMap && age < MFL_PLAYER_MAP_TTL_MS) {
    return cache.mflPlayerMap;
  }
  try {
    cache.mflPlayerMap = await loadPlayerMap(cookie);
    cache.mflPlayerMapAt = Date.now();
  } catch {
    // Leave whatever was cached (possibly null) in place and don't stamp the
    // timestamp, so the next poll retries rather than waiting out a full TTL
    // on a failure.
  }
  return cache.mflPlayerMap;
}

// Short TTL, unlike the player map: a late scratch or an Out designation on
// game day is exactly what moves the win probability. One global request,
// shared by every MFL league. Null on failure (the estimate just keeps
// projecting everyone, as before), and a stale copy beats none.
const MFL_INJURIES_TTL_MS = 5 * 60 * 1000;
async function getMflInjuries(cookie) {
  const age = Date.now() - cache.mflInjuriesAt;
  if (cache.mflInjuries && age < MFL_INJURIES_TTL_MS) return cache.mflInjuries;
  try {
    cache.mflInjuries = await fetchMflInjuries(cookie);
    cache.mflInjuriesAt = Date.now();
  } catch {
    // keep any stale copy; don't stamp, so the next poll retries.
  }
  return cache.mflInjuries;
}

async function getCurrentNflWeek() {
  const age = Date.now() - cache.nflWeekAt;
  if (cache.nflWeek && age < NFL_WEEK_TTL_MS) {
    return cache.nflWeek;
  }
  cache.nflWeek = await currentNflWeek();
  cache.nflWeekAt = Date.now();
  return cache.nflWeek;
}

// Returns null (never throws) on any failure — a projections outage must
// degrade the win-probability estimate back to its flat per-minute rate,
// not take down the whole poll. See the handler's own try/catch around this
// call for the no-API-key case, which never gets this far.
async function getProjections(apiKey, week) {
  const age = Date.now() - cache.projectionsAt;
  if (cache.projections && cache.projectionsWeek === week && age < PROJECTIONS_TTL_MS) {
    return cache.projections;
  }
  const { season, inSeason } = nflSeasonPhase();
  cache.projections = await fetchProjections({ apiKey, season, week, inSeason });
  cache.projectionsAt = Date.now();
  cache.projectionsWeek = week;
  return cache.projections;
}

// Builds the per-player projection lookup fetchScoring/fetchEspnScoring/
// fetchSleeperScoring's projectPlayer parameter expects, or undefined when
// no projections index reached this poll — omitting it entirely (rather
// than a function that always returns null) is what tells
// estimateWinProbability to fall back to its original flat per-minute rate
// for every player, unconditionally, the same as before this feature
// existed. `provider` picks the join: MFL players carry `id` (the same
// space fetchProjections' byMflId already joins against); ESPN/Sleeper
// carry `name` only, joined the same normalized way fantasypros.mjs's own
// computeLeaguePower does. `scoring` mirrors rankingSpecForLeague's own
// fallback order minus the sync's detected-format step, which this fast
// path has no access to (config/leagues.json is all it loads) — an
// explicit league.scoring wins, otherwise PPR.
function makeProjectPlayer(values, provider, scoring) {
  if (!values) return undefined;
  const effectiveScoring = scoring || 'PPR';
  return (player) => {
    const entry = provider === 'mfl'
      ? values.byMflId.get(String(player.id))
      : values.byName.get(normalizePlayerName(player.name));
    if (!entry) return null;
    return entry.points[effectiveScoring] ?? entry.points.PPR ?? null;
  };
}

// This path fans out across every league at once (the Promise.allSettled
// below), so a poll leaves as one burst of ~15 simultaneous MFL requests every
// 30 seconds for as long as the Scoring tab is open — and a poll that lands
// mid-sync stacks straight on top of whatever the sync is spending. That is the
// reason for a floor here at all.
//
// Deliberately much smaller than the sync's 300ms, and that difference is the
// point rather than an inconsistency: pacing is opt-in per entry point
// precisely so each can pick an interval matched to its own latency budget. The
// sync is an unattended cron where 30s of extra wall-clock costs nothing; this
// answers a user-facing tab and pays the interval once per league in added
// latency.
//
// 75ms shipped first and turned out to be too low: real production 429s
// landed within the first hour of this cache existing, every one of them on a
// COLD instance (see getMflNames/getMflCookie above — cache is per warm
// instance and does not survive a cold start). A cold poll pays the interval
// twice over, once for the TYPE=league names read and once for liveScoring,
// for every MFL league that isn't cached yet — roughly 2x the request count
// of the steady-state case this constant was originally sized against, and
// mflGet's own retry (up to 3 attempts, 1.5/3/4.5s backoff) still weren't
// enough to outlast it. 150ms doubled that gap, but a cold instance still
// visibly struggled in practice (every MFL league showing "Loading live
// scores…" on a manual refresh, well past what a healthy poll should take) —
// so this doubles again to 300ms, matching the sync's own MFL_REQUEST_INTERVAL_MS.
//
// That match is deliberate this time, not the inconsistency the earlier
// comment here warned against: this file's actual constraint was never "must
// be smaller than the sync's number" on principle, it was "must leave a cold
// burst inside this function's execution ceiling" — and 300ms's worst case
// (~30 MFL requests across every league on a fully cold instance ≈ 9s of
// pacing floor alone, before request latency or a 429 retry chain) no longer
// clears that bar on faith. `maxDuration` below is what actually buys the
// margin now, rather than staying small and hoping the platform default was
// generous enough — which is exactly the gamble that left no room the last
// two times this number needed raising. Still a starting point, not a
// measured limit — the same caveat every number in this pacing scheme
// carries — but now anchored to two rounds of observed failure, not a guess.
//
// Module scope, so it is set once per warm instance alongside the caches above.
const LIVE_SCORING_MFL_INTERVAL_MS = 300;
setMflRequestInterval(LIVE_SCORING_MFL_INTERVAL_MS);

// Vercel kills this function at maxDuration (30s) and answers the page with a
// bare 504, which costs every league its scores, ESPN and Sleeper included.
// MFL makes that easy to reach: a host that doesn't answer costs a 10s connect
// timeout per request, and an MFL league makes up to three requests in a row
// (names, rates, liveScoring). Three hung requests used the whole budget on
// 2026-11-30 (Monday night, production: two polls out of three 504'd).
// So the handler answers by this deadline with whatever has finished, and a
// league still waiting on MFL gets an error like any other failed league; the
// page keeps that league's earlier scores under a "latest update failed" note.
// The 6s left over covers a cold start and the response itself. Requests still
// in flight are abandoned, not cancelled; their caches fill if they land on a
// warm instance.
let liveScoringDeadlineMs = 24000;
export function setLiveScoringDeadlineMs(ms) {
  liveScoringDeadlineMs = ms;
}

function beforeDeadline(promise, deadlineAt) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`no answer from MFL within ${Math.round(liveScoringDeadlineMs / 1000)}s`)),
      Math.max(0, deadlineAt - Date.now())
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function getMflCookie(username, password) {
  const age = Date.now() - cache.mflCookieAt;
  if (cache.mflCookie && age < COOKIE_TTL_MS) {
    return cache.mflCookie;
  }
  cache.mflCookie = await mflLogin(username, password);
  cache.mflCookieAt = Date.now();
  return cache.mflCookie;
}

// Returns { nameById, ownerById } — see fetchMflFranchiseNames's own comment.
// nameById is free (the same TYPE=league response this call already needs);
// ownerById costs one extra request per league (fetchMflOwnerNames re-reads
// TYPE=league against the league's own regional host — MFL's generic host
// doesn't reliably recognize a privileged session for owner_name). That
// extra cost is paid once per league per NAMES_TTL_MS, same as the names
// themselves, not once per ~30s poll.
async function getMflNames(league, cookie) {
  const at = cache.mflNamesAt.get(league.id) || 0;
  const cached = cache.mflNames.get(league.id);
  if (cached && Date.now() - at < NAMES_TTL_MS) {
    return cached;
  }
  const franchiseInfo = await fetchMflFranchiseNames(league, cookie);
  cache.mflNames.set(league.id, franchiseInfo);
  cache.mflNamesAt.set(league.id, Date.now());
  return franchiseInfo;
}

// See mfl/README.md and fetchMflSkillPositionRates' own comment in
// providers.mjs for why this exists at all: MFL's API has no source for
// a stat breakdown, so this project builds one from ESPN's public
// boxscore crossed against the league's own scoring rules instead.
async function getMflRatesByPosition(league, cookie) {
  const at = cache.mflRatesAt.get(league.id) || 0;
  const cached = cache.mflRates.get(league.id);
  if (cached && Date.now() - at < NAMES_TTL_MS) {
    return cached;
  }
  const rates = await fetchMflSkillPositionRates(league, cookie);
  cache.mflRates.set(league.id, rates);
  cache.mflRatesAt.set(league.id, Date.now());
  return rates;
}

// Once a game has gone final its boxscore never changes again, so a copy
// captured while `final` is true is reused for the rest of this warm
// instance's life rather than re-fetched every ~30s poll — the same
// reasoning MFL_PLAYER_MAP_TTL_MS/NAMES_TTL_MS apply to their own mostly-
// static data, just with no time limit at all since a final score is not
// "mostly" static, it's permanently so. A game that's still `'in'`
// progress (or not cached yet) is always fetched fresh: that's the one
// thing genuinely different every poll, same as nflClocks' own comment.
// The poll where a game FIRST reads 'post' still does one real fetch —
// `isFinalNow` only controls whether THIS result is trusted for next
// time, never whether this call itself is skipped.
async function getEspnBoxscore(eventId, isFinalNow) {
  const cached = cache.espnBoxscores.get(eventId);
  if (cached?.final) return cached.boxscore;
  const boxscore = await fetchEspnBoxscore(eventId);
  cache.espnBoxscores.set(eventId, { boxscore, final: isFinalNow });
  return boxscore;
}

async function loadLeagueConfig() {
  const raw = await readFile(CONFIG_PATH, 'utf8');
  return JSON.parse(raw).leagues || [];
}

// draftonly leagues run a single draft and never produce a real head-to-head
// matchup — MFL's TYPE=liveScoring genuinely has nothing for them, confirmed
// against production: every draftonly MFL league returned "No live scoring
// available yet" on every poll, never real data, while burning a names +
// liveScoring request pair each in the same cold-start burst that trips
// MFL's rate limit for every OTHER league too (see
// LIVE_SCORING_MFL_INTERVAL_MS's own comment). Excluding them here is both
// "this was never going to work" and "this was actively costing the leagues
// that do." The Scoring tab's own Draft Only sub-tab pill disappears on its
// own once no Scoring card carries that data-league-type — same mechanism
// Top Available already uses to skip Draft Only, nothing extra needed there.
function hasLiveScoring(league) {
  return !!league.franchiseId && league.type !== 'draftonly';
}

export default async function handler(req, res) {
  if (applyCors(req, res, { methods: 'GET, OPTIONS' })) return;
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  // The page's Problems Digest needs to know whether a flagged starter's own
  // NFL game has already kicked off, and needs that on every page load —
  // not just while the Scoring tab is open, since that tab's own polling
  // below is deliberately gated behind the tab to protect MFL's rate limit
  // (see LIVE_SCORING_MFL_INTERVAL_MS). This branch never touches MFL — no
  // login, no per-league fetch — so it can run unconditionally on every
  // page load without costing the pacing scheme anything: same "one cheap,
  // unauthenticated request" reasoning as nflGames itself carries below.
  if (req.query.gamesOnly) {
    let nflGames = new Map();
    try {
      nflGames = await fetchNflGames();
    } catch {
      // degrade silently — an empty map just leaves the digest's gate as it was.
    }

    // The NFL tab's own per-game stat drawer (nflBoxscorePlayerLines, and
    // renderNflGameRow's own drawer in myffl.html) — gated to games a
    // drawer is actually open for: fetching every game's full boxscore on
    // every poll whether or not anyone had a drawer open would be pure
    // waste. Shares the exact
    // same getEspnBoxscore cache the MFL stat-breakdown path below uses
    // (keyed by event id, cached hard once a game reads 'post'), so a game
    // already fetched there this warm instance costs nothing here either,
    // and vice versa.
    const boxscoreGameIds = String(req.query.boxscoreGames || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const boxscores = {};
    if (boxscoreGameIds.length) {
      const stateById = new Map();
      for (const g of nflGames.values()) {
        if (g.id) stateById.set(g.id, g.state);
      }
      await Promise.all(
        boxscoreGameIds.map(async (id) => {
          // A game that hasn't kicked off (or one this poll's scoreboard
          // read doesn't recognize at all) has no boxscore to fetch yet —
          // asking ESPN anyway would only ever come back empty. The drawer
          // renders its own "hasn't started" message for this case without
          // needing an entry here at all.
          const state = stateById.get(id);
          if (state !== 'in' && state !== 'post') return;
          try {
            const boxscore = await getEspnBoxscore(id, state === 'post');
            boxscores[id] = nflBoxscorePlayerLines(boxscore);
          } catch {
            // degrade silently — that one game's drawer says so instead of
            // costing anything else on this poll.
          }
        })
      );
    }

    res.status(200).json({
      generatedAt: new Date().toISOString(),
      games: Object.fromEntries(nflGames),
      boxscores,
    });
    return;
  }

  const deadlineAt = Date.now() + liveScoringDeadlineMs;
  const username = process.env.MFL_USERNAME;
  const password = process.env.MFL_PASSWORD;
  if (!username || !password) {
    res.status(500).json({ error: 'MFL_USERNAME and MFL_PASSWORD are not configured on this deployment.' });
    return;
  }

  let leagues;
  try {
    leagues = await loadLeagueConfig();
  } catch (err) {
    res.status(500).json({ error: `Failed to load league config: ${err.message}` });
    return;
  }

  const anyMflLeague = leagues.some((l) => hasLiveScoring(l) && (!l.provider || l.provider === 'mfl'));
  const anySleeperLeague = leagues.some((l) => hasLiveScoring(l) && l.provider === 'sleeper');
  const apiKey = fantasyProsApiKey();

  // Cookie login, the public NFL scoreboard and the public Sleeper week
  // lookup hit three different, unrelated services and none needs another's
  // result — but used to run one after another anyway, stacking their
  // latency as a fixed prefix in front of the MFL-paced per-league fan-out
  // below. That ordering is why a cold poll measured well past what its own
  // pacing math alone predicted. Running them concurrently costs nothing
  // (each already degrades independently) and caps this prefix at whichever
  // of the three is slowest instead of their sum.
  let mflCookie = null;
  let mflLoginError = null;
  let nflGames = new Map();
  let nflClocks = new Map();
  // Pure wall-clock math (isPastWeeklyRolloverCutoff), not fetched — see that
  // function's own comment for the Wednesday-7-PM-Central-Time rule. Safe to
  // compute up front rather than inside the Promise.all below.
  const pastRolloverCutoff = isPastWeeklyRolloverCutoff();
  let currentWeek = null;
  await Promise.all([
    (async () => {
      try {
        mflCookie = await beforeDeadline(getMflCookie(username, password), deadlineAt);
      } catch (err) {
        mflLoginError = err.message;
      }
    })(),
    (async () => {
      // fetchNflGames is the richer read of the same single scoreboard request
      // fetchNflGameClocks used to make — the clocks are projected out of it
      // (gameClocksFromGames) rather than fetched again, so the drawer's
      // opponent/kickoff line costs nothing beyond what this poll already paid.
      // A failure here must not cost any ESPN/Sleeper league its actual
      // score, so this degrades to an empty map (every minutesRemaining/
      // winProb comes back 0/undefined for this poll) rather than rejecting.
      try {
        nflGames = await fetchNflGames();
        nflClocks = gameClocksFromGames(nflGames);
      } catch {
        // degrade silently — see comment above.
      }
    })(),
    (async () => {
      // Feeds both projections and Sleeper's weekly stats below — resolved
      // once here rather than once per consumer, same as before this was
      // pulled out of their branches. A miss just skips both.
      try {
        currentWeek = await getCurrentNflWeek();
      } catch {
        // degrade silently — see comment above.
      }
    })(),
  ]);

  // Everything below depends only on mflCookie/nflGames/currentWeek, never on
  // each other, so these run concurrently too rather than one after another.
  let mflPlayerMap = null;
  let mflBoxscoreStatIndex = null;
  let mflInjuries = null;
  let projections = null;
  let sleeperWeeklyStats = null;
  await Promise.all([
    // The MFL player map, once per poll and shared across every MFL league —
    // never inside the fan-out below (it is a global, non-league-scoped
    // request; see MFL_PLAYER_MAP_TTL_MS). Skipped entirely when the login
    // failed or no MFL league is in play, so an all-ESPN/Sleeper config
    // never pays for it. Null on failure — see getMflPlayerMap.
    (async () => {
      if (mflCookie && anyMflLeague) {
        // Null past the deadline, the same as getMflPlayerMap's own failure.
        mflPlayerMap = await beforeDeadline(getMflPlayerMap(mflCookie), deadlineAt).catch(() => null);
      }
    })(),
    // The MFL half of the stat-breakdown popover (see mfl/README.md): one
    // ESPN public boxscore fetch per NFL game actually in play this week —
    // GLOBAL, not per-league, same reasoning as nflGames above, since MFL
    // rosters players from any team and there's no per-league way to narrow
    // this down. `nflGames` already carries each entry's event `id`; a game
    // still `'pre'` has no boxscore yet, so those are skipped rather than
    // spending a request that can only ever come back empty. Failures are
    // per-game (see getEspnBoxscore's own try/catch below) so one bad game
    // costs only its own players' breakdowns, never the whole poll.
    (async () => {
      if (mflCookie && anyMflLeague) mflInjuries = await beforeDeadline(getMflInjuries(mflCookie), deadlineAt).catch(() => null);
    })(),
    (async () => {
      if (!mflCookie || !anyMflLeague) return;
      const eventIds = new Map(); // eventId -> isFinal, deduped across every team entry
      for (const game of nflGames.values()) {
        if (!game.id || game.state === 'pre') continue;
        eventIds.set(game.id, game.state === 'post');
      }
      if (!eventIds.size) return;
      mflBoxscoreStatIndex = new Map();
      await Promise.all(
        [...eventIds].map(async ([eventId, isFinal]) => {
          try {
            const boxscore = await getEspnBoxscore(eventId, isFinal);
            addBoxscoreToStatIndex(boxscore, mflBoxscoreStatIndex);
          } catch {
            // degrade silently — see comment above.
          }
        })
      );
    })(),
    // Projections are an enrichment on top of the win-probability estimate,
    // never a dependency of it: no key configured, the week can't be
    // resolved, or the endpoint is down this poll all land here the same
    // way, leaving `projections` null. Every fetch*Scoring call below already
    // treats a missing projectPlayer as "use the flat per-minute rate", the
    // exact behavior this feature had before FantasyPros entered the picture
    // — so a failure here costs accuracy, never availability.
    (async () => {
      if (!apiKey || !currentWeek) return;
      try {
        projections = await getProjections(apiKey, currentWeek);
      } catch {
        // degrade silently — see comment above.
      }
    })(),
    // Sleeper's public per-player weekly stats — the raw-category source
    // behind the drawer's stat-breakdown popover (see SLEEPER_STAT_LABELS'
    // own comment in providers.mjs). League-independent, so fetched once per
    // poll and shared across every Sleeper league below, same pattern as
    // nflGames above; skipped entirely when no Sleeper league is configured.
    // A failure here costs the popover its Sleeper rows for this poll, never
    // the scores themselves — same degrade-not-fail posture as projections.
    (async () => {
      if (!anySleeperLeague || !currentWeek) return;
      try {
        const { season } = nflSeasonPhase();
        sleeperWeeklyStats = await fetchSleeperWeekStats(season, currentWeek);
      } catch {
        // degrade silently — see comment above.
      }
    })(),
  ]);

  const results = await Promise.allSettled(
    leagues
      .filter(hasLiveScoring)
      .map((league) => beforeDeadline((async () => {
        if (league.provider === 'espn') {
          const projectPlayer = makeProjectPlayer(projections, 'espn', league.scoring);
          const scoring = await fetchEspnScoring(league, nflClocks, projectPlayer, pastRolloverCutoff);
          return { id: league.id, name: league.name, scoring, scoringError: null };
        }
        if (league.provider === 'sleeper') {
          const players = await getSleeperPlayerMap();
          const projectPlayer = makeProjectPlayer(projections, 'sleeper', league.scoring);
          const scoring = await fetchSleeperScoring(league, nflClocks, players, projectPlayer, sleeperWeeklyStats, pastRolloverCutoff);
          return { id: league.id, name: league.name, scoring, scoringError: null };
        }
        if (mflLoginError) {
          throw new Error(mflLoginError);
        }
        const franchiseInfo = await getMflNames(league, mflCookie);
        const projectPlayer = makeProjectPlayer(projections, 'mfl', league.scoring);
        // A rates fetch failure costs this league's stat breakdown only
        // (fetchScoring's mflRatesByPosition is optional — see its own
        // comment), never the score itself.
        let mflRatesByPosition;
        try {
          mflRatesByPosition = await getMflRatesByPosition(league, mflCookie);
        } catch {
          // degrade silently — see comment above.
        }
        // Bench now comes for free off the same TYPE=liveScoring&DETAILS=1
        // call fetchScoring already makes for starters — no extra request,
        // no gating, same posture as ESPN's mRoster/Sleeper's matchups.
        // See mflPlayerEntry's own comment in providers.mjs for the two
        // approaches that were tried and reverted before landing here.
        const scoring = await fetchScoring(
          league, mflCookie, franchiseInfo, projectPlayer, mflPlayerMap, mflBoxscoreStatIndex, mflRatesByPosition, nflClocks, mflInjuries
        );
        return { id: league.id, name: league.name, scoring, scoringError: null };
      })(), deadlineAt))
  );

  const leaguesOut = leagues
    .filter(hasLiveScoring)
    .map((league, i) => {
      const r = results[i];
      if (r.status === 'fulfilled') return r.value;
      return { id: league.id, name: league.name, scoring: null, scoringError: r.reason?.message || 'Unknown error' };
    });

  // A league's failure otherwise exists only in this response, which the page
  // folds into its cards, so Vercel's runtime logs (one hour on Hobby) held no
  // trace of an MFL connect timeout when one needed explaining. One line per
  // poll, and only when something failed.
  const failed = leaguesOut.filter((l) => l.scoringError);
  if (failed.length) {
    console.warn(`live-scoring: ${failed.length}/${leaguesOut.length} leagues failed: ${failed.map((l) => `${l.name} (${l.id}): ${l.scoringError}`).join('; ')}`);
  }

  res.status(200).json({
    generatedAt: new Date().toISOString(),
    // The NFL schedule, once per response rather than stamped onto each of
    // the ~1600 starters a poll covers. The Scoring tab's detail drawer joins
    // it by the `team` already on every player, and the map is keyed under
    // every provider's spelling of each team (see NFL_TEAM_ALIASES) so that
    // join is a plain lookup with nothing to normalize. ~40 keys total.
    games: Object.fromEntries(nflGames),
    leagues: leaguesOut,
  });
}
