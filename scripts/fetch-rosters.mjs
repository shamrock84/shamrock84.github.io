#!/usr/bin/env node
// Pulls rosters/standings/scoring for every league in config/leagues.json —
// from MFL (login + session cookie), ESPN (espn_s2/SWID cookies), and/or
// Sleeper (fully public API, no auth) — and writes it all into one
// consolidated data/rosters.json for myffl.html to render.
//
// Requires MFL_USERNAME and MFL_PASSWORD env vars (set as GitHub Actions secrets).
// ESPN leagues additionally require ESPN_S2 and ESPN_SWID env vars; leagues
// without a provider are assumed to be 'mfl'. Sleeper leagues need nothing
// extra — no login, cookies, or API key.
//
// Fetch logic lives in scripts/lib/providers.mjs, shared with the live-scoring
// Vercel function in api/live-scoring.js — this file is just orchestration.

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  leagueUrl,
  mflLogin,
  loadPlayerMap,
  fetchNflByeWeeks,
  fetchMflInjuries,
  fetchLeagueRoster,
  fetchStandings,
  fetchScoring,
  fetchMflLineup,
  fetchSleeperLineup,
  fetchEspnLineup,
  fetchEspnLeagueRoster,
  fetchEspnStandings,
  fetchEspnScoring,
  loadSleeperPlayerMap,
  positionFromPosRank,
  SLEEPER_OFFENSIVE_POSITIONS,
  fetchSleeperLeagueRoster,
  fetchSleeperStandings,
  fetchSleeperScoring,
  mflLeagueExists,
  espnLeagueExists,
  detectScoringFormat,
  fetchMflRosteredNames,
  fetchEspnRosteredNames,
  fetchMflDraftStatus,
  fetchMflLeagueHistory,
  fetchMflSeasonBracketData,
  fetchEspnSeasonTeams,
  fetchMflSeasonMeta,
  fetchMflWeekScores,
  fetchMflLeagueData,
  mflFranchiseNames,
  mflFranchiseDivisions,
  fetchMflOwnerNames,
  setMflRequestInterval,
  setMflRetryOn429,
  fetchNflGameClocks,
  isPastWeeklyRolloverCutoff,
  WEEKLY_ROLLOVER_CUTOFF,
  currentNflWeek,
  mflGet,
  espnGet,
  seasonOf,
  fetchSleeperWeekMatchups,
} from './lib/providers.mjs';
import {
  attachRankings,
  attachWeeklyRankings,
  attachSleepers,
  fantasyProsApiKey,
  nflSeasonPhase,
  normalizePlayerName,
  fetchProjections,
  buildEcrIndex,
  computeLeaguePower,
  rankingSpecForLeague,
  rankingPoolKey,
  DEFAULT_POWER_SLOTS,
  createRankingsProvider,
  automaticRankingType,
  lookupPlayer,
  nflKickoffUtc,
} from './lib/fantasypros.mjs';
import {
  mflWeekMatchups,
  espnWeekMatchups,
  sleeperWeekMatchups,
  myResult,
  medianResult,
  storableResultWeek,
  weekResultEntry,
  needsWeekResult,
  carriedWeekResult,
} from '../api/_lib/weeklyresults.mjs';
import { fetchLeaguePlayoffs, playoffsAreFresh, lastFinishedWeek } from './lib/playoffs.mjs';
import { resolveMflLeagueInfo, parseLeagueMeta, serializeLeagueMeta } from './lib/league-meta.mjs';
import { fetchAllDepthCharts, DEPTH_CHART_POSITIONS } from './lib/espn-depth-chart.mjs';
import { fetchNflStandings } from './lib/espn-standings.mjs';
import { fetchNflPowerRankings } from './lib/espn-fpi.mjs';
import { fetchNflSchedules, fetchNflPreseason } from './lib/espn-schedules.mjs';
import {
  computeMflSeasonPlacements,
  computeMflSeasonPlacementsByPoints,
  espnSeasonPlacement,
  computeSeasonScoringRecords,
  mflDivisionWinner,
  espnDivisionWinner,
} from './lib/history.mjs';

const USERNAME = process.env.MFL_USERNAME;
const PASSWORD = process.env.MFL_PASSWORD;
const OUTPUT_PATH = fileURLToPath(new URL('../data/rosters.json', import.meta.url));
// The Depth Charts card's data, kept out of rosters.json because only the NFL
// tab reads it: ~180KB raw / ~33KB gzipped, a quarter of what every visitor
// downloaded on every load. myffl.html fetches it when the NFL tab opens
// (loadDepthCharts). See serializeDepthCharts.
const DEPTH_CHARTS_PATH = fileURLToPath(new URL('../data/depth-charts.json', import.meta.url));
// Not part of the snapshot the page downloads — see lib/league-meta.mjs.
const LEAGUE_META_PATH = fileURLToPath(new URL('../data/mfl-league-meta.json', import.meta.url));
const CONFIG_PATH = fileURLToPath(new URL('../config/leagues.json', import.meta.url));
// Teams whose preseason games ride the snapshot (nflPreseason). Each one costs a
// few hundred bytes of the page's download; today only vikings.html reads it.
const PRESEASON_TEAMS = ['MIN'];

// Serializes the whole snapshot for data/rosters.json: top-level keys one per
// line, and inside `leagues`, ONE LINE PER LEAGUE.
//
// This is the same trade `serialize` in api/save-leagues.js already makes for
// config/leagues.json, for the same reason — a committed diff you can actually
// read — but the weight here is what motivated it. This file is fetched WHOLE
// by every visitor on every page load, and `JSON.stringify(output, null, 2)`
// spent 1.32MB to say what 625KB says: over half the file was indentation on
// 48,699 lines. Measured on a real snapshot: 1.32MB -> 625KB raw, and 119KB ->
// 91KB gzipped, which is the number that actually reaches a reader.
//
// Fully minifying would save another 42 bytes gzipped and is deliberately NOT
// what this does. One line per league keeps `git diff` meaningful at league
// granularity on a file a bot rewrites six times a day — you can still see
// WHICH leagues moved, which a single 625KB line cannot show. The 42 bytes are
// not worth that.
//
// Reformatting is safe because nothing reads this file as text: every reader in
// this repo (the backfills, the probes, myffl.html) goes through JSON.parse,
// and git's delta compression is byte-based rather than line-based — a packed
// test over eight consecutive real snapshots came out slightly SMALLER this way
// than pretty-printed, so this costs the repo's history nothing either.
//
// Used by all three writers of this file — this script and both backfills,
// which import it rather than keeping their own copy, so the format cannot
// drift between a sync commit and a backfill commit.
//
// commishContact is dropped here, in the one place every writer passes through:
// this file is public and the contacts now live in the private store
// (CONTACTS_KEY in api/save-leagues.js). A league carried over from an older
// snapshot, or a config not yet saved since the move, would still bring one.
export function serializeSnapshot(output) {
  const parts = [];
  for (const [key, value] of Object.entries(output)) {
    if (key === 'leagues' && Array.isArray(value)) {
      parts.push(`${JSON.stringify(key)}: [\n${value.map(({ commishContact, ...league }) => JSON.stringify(league)).join(',\n')}\n]`);
    } else {
      parts.push(`${JSON.stringify(key)}: ${JSON.stringify(value)}`);
    }
  }
  return `{\n${parts.join(',\n')}\n}\n`;
}

// Serializes data/depth-charts.json: the depthCharts object itself (what
// fetchAllDepthCharts returns: generatedAt, teams, teamCount, failureCount),
// with `teams` ONE LINE PER TEAM for the same readable-diff reason as
// serializeSnapshot. The page assigns the parsed file to pageData.depthCharts
// as is, so the shape must stay exactly what the snapshot used to carry.
export function serializeDepthCharts(depthCharts) {
  const parts = [];
  for (const [key, value] of Object.entries(depthCharts)) {
    if (key === 'teams' && value && typeof value === 'object') {
      const teams = Object.entries(value).map(([abbr, team]) => `${JSON.stringify(abbr)}: ${JSON.stringify(team)}`);
      parts.push(`${JSON.stringify(key)}: {\n${teams.join(',\n')}\n}`);
    } else {
      parts.push(`${JSON.stringify(key)}: ${JSON.stringify(value)}`);
    }
  }
  return `{\n${parts.join(',\n')}\n}\n`;
}

// Drops the per-starter `players[]` array off a scoring result before it is
// written to data/rosters.json. Everything else on the result stays.
//
// That array exists to feed attachWinProbabilities, which runs inside
// fetch*Scoring and reduces it to the one scalar worth keeping — `winProb`
// — so by the time the result gets here it is spent intermediate state.
// It has never been read by myffl.html from the snapshot, and it cannot
// usefully be: the Scoring tab's detail drawer renders live numbers, and
// the first api/live-scoring.js poll replaces this whole object seconds
// after page load. The snapshot's copy would only ever be a set of scores
// up to four hours stale.
//
// This is a page-load budget call, not tidiness. data/rosters.json is
// fetched WHOLE by every visitor on every page load (see CLAUDE.md's own
// note that this is the budget any new field spends), and the bare
// { id, secondsRemaining } version of this array was already 45KB of a
// 1.6MB file across 977 starters. Adding name/position/team/points for the
// drawer roughly triples that — ~85KB of new weight on every page load, all
// of it discarded unread on the first poll. Stripping it instead makes the
// drawer cost the snapshot nothing and hands back the 45KB already being
// spent.
//
// A null/absent scoring result passes straight through — the callers here
// fall back to the previous snapshot entry on failure, and that entry has
// already been through this same strip.
function stripScoringPlayers(scoring) {
  if (!scoring || !Array.isArray(scoring.teams)) return scoring;
  return {
    ...scoring,
    // bench (see mflNonstarterBench / espnTeamLiveStarters /
    // sleeperTeamLiveStarters in providers.mjs) feeds the Scoring tab's
    // nested "Show bench" drawer and is exactly as LIVE-ONLY as players —
    // stripped here for the same page-load-budget reason, never written to
    // data/rosters.json. All three providers now build it for free off the
    // same read players comes from, MFL included, so this strip matters
    // for all three equally.
    teams: scoring.teams.map(({ players, bench, ...rest }) => rest),
  };
}

// Minimum gap between two MFL request starts, applied across this whole run —
// see setMflRequestInterval in providers.mjs for why the sync needs a send-rate
// floor at all and why nothing else that imports that module gets one.
//
// This is a cron job with nothing waiting on it, so wall-clock is the cheapest
// currency available here: spending ~30s spreading the run out buys back the
// scoring and lineup fetches that were being refused at the tail of each pass.
// The number is a starting point chosen to be comfortably slower than an
// unpaced run rather than tuned to a measured limit — MFL publishes no rate
// limit and its 429 carries nothing we currently capture, so tightening or
// loosening it should follow a probe, not a guess.
//
// Exported because backfill-history.mjs and backfill-scoring.mjs are separate
// entry points with their own main(), and they burst harder than this script
// does — a season's brackets or its eighteen weekly-results reads go out
// back-to-back for one league. They run alone with an uncontended rate-limit
// window and still hit 429s often enough to need mflRateLimited, so they opt in
// to the same floor rather than each picking a number.
export const MFL_REQUEST_INTERVAL_MS = 300;
const PLAYOFFS_REQUEST_INTERVAL_MS = 1000;

// League/franchise IDs live in config/leagues.json, not here — edit that file
// each offseason instead of this script. See its _readme field for the schema.
//
// quickLinks is a top-level sibling of leagues — extra header-toolbar links
// with no live provider to sync from, so this just carries the array through
// verbatim into data/rosters.json (see the output object below) the same way
// every other config field the sync round-trips does. Defaults to [] rather
// than requiring the key, so a hand-edited config predating this field still
// loads.
async function loadLeagueConfig() {
  const raw = await readFile(CONFIG_PATH, 'utf8');
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed.leagues) || parsed.leagues.length === 0) {
    throw new Error(`${CONFIG_PATH} has no leagues configured`);
  }
  return { leagues: parsed.leagues, quickLinks: Array.isArray(parsed.quickLinks) ? parsed.quickLinks : [] };
}

async function loadPreviousOutput() {
  try {
    const raw = await readFile(OUTPUT_PATH, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Carries MFL's injury detail (body part, expected return) onto the rosters
// that can't reach it by MFL player id — every ESPN and Sleeper league.
//
// MFL's TYPE=injuries is a plain NFL fact rather than a league one: it takes no
// league parameter and covers the whole league-eligible player pool, which is
// why one global report can serve rosters held on other sites at all. The join
// has to be by name, and this is the only place both halves exist — the id-to-
// name map is MFL's, `normalizePlayerName` is fantasypros.mjs's, and
// providers.mjs deliberately imports neither (api/ imports providers.mjs, and
// vercel.json's ignoreCommand doesn't list fantasypros.mjs, so a dependency
// added there would silently skip Vercel deploys that need to ship).
//
// Two properties are load-bearing:
//
// It only ever *fills in* a detail, never replaces one. An MFL-rostered player
// already carries the exact by-id answer from fetchLeagueRoster, and a name is
// the weaker key — two players who share one collide here the same way they
// would in a FantasyPros slug (josh-allen the quarterback, josh-allen-lb the
// linebacker), so where an id has already spoken, the name is not consulted.
//
// It attaches nothing to a player the page doesn't already consider injured.
// The detail is an annotation on a designation, not a designation of its own:
// MFL carrying a stale row about somebody ESPN says is healthy must not put him
// on the Injury Exposure card, which reads `injuryStatus`/the IR slot alone.
export function attachInjuryDetail(leagues, injuries, playerMap) {
  if (!injuries?.size || !playerMap?.size) return 0;
  const byName = new Map();
  for (const [id, entry] of injuries) {
    if (!entry?.detail) continue;
    const key = normalizePlayerName(playerMap.get(id)?.name);
    if (key && !byName.has(key)) byName.set(key, entry.detail);
  }

  let filled = 0;
  for (const league of leagues) {
    for (const player of league.players || []) {
      if (player.injuryDetail || !player.injuryStatus) continue;
      const detail = byName.get(normalizePlayerName(player.name));
      if (!detail) continue;
      player.injuryDetail = detail;
      filled++;
    }
  }
  return filled;
}

// Fallback join for attachRankings' per-player `ecr`: FantasyPros' combined
// ALL-position list is shallower than the union of its own per-position
// lists — probe-fantasypros-ecr-depth.yml found 518 total vs. 734 querying
// QB/RB/WR/TE separately — so a deep bench player can be well within
// FantasyPros' own per-position rankings and still miss the ALL join
// entirely, leaving no `ecr` and so no FantasyPros link on the roster card.
// Confirmed live: Drew Allar (a QB ranked 54th at his position) and rookie
// WRs like Jayden Higgins are both rostered, both ranked and linkable on
// FantasyPros, and both invisible to the ALL join alone.
//
// `positionEcrIndex` is a Map of position ('QB'/'RB'/'WR'/'TE') to the
// buildRankingIndex() result from querying that position directly — the
// same per-position responses fetch-rosters.mjs already fetches for the
// Depth Charts tab's ECR column, reused here rather than fetched again.
//
// This only ever fills a player the primary join left untouched
// (`!player.ecr`); anyone the ALL list already matched keeps that result
// exactly as attachRankings set it. The number filled in here is that
// position's own rank (e.g. "54th QB"), not an overall ECR — the two
// aren't the same scale, but a same-scale overall number doesn't exist for
// a player the overall list doesn't carry at all, and a position rank plus
// a real link beats neither. It also always comes from whichever
// type/scoring positionEcrIndex was built under (fetch-rosters.mjs uses
// depthChartEcrType/PPR) regardless of the league's own rankingType or
// scoring — the closest available list, not an exact match.
export function applyPositionEcrFallback(leagues, positionEcrIndex) {
  let matched = 0;
  for (const league of leagues || []) {
    for (const player of league.players || []) {
      if (player.ecr) continue;
      const index = positionEcrIndex.get(player.position);
      if (!index) continue;
      const hit = lookupPlayer(index, player);
      if (!hit) continue;
      player.ecr = { rank: hit.ecr, posRank: hit.posRank, tier: hit.tier, delta: hit.delta, url: hit.url };
      matched++;
    }
  }
  return matched;
}

// How stale a league's free agent list may get before the next sync re-reads
// the whole league's rosters. Twenty hours rather than twenty-four, and that
// is the whole point of the number: the sync runs every four hours, so an
// exactly-24h rule would be missed by seconds by the run that lands a day
// later and satisfied by the one after it, walking the daily read four hours
// further into the day every day until it wrapped. Anything comfortably under
// 24 pins it to one read per calendar day at a stable hour.
const AVAILABILITY_MAX_AGE_MS = 20 * 60 * 60 * 1000;

// Whether a league's recorded free agent list is still current enough to keep
// instead of re-reading every franchise's roster.
//
// Three ways to be due, and the second two matter as much as the first: a
// league that has never been read has nothing to keep, and a league whose last
// read *failed* carries `available: null` and so is retried on the very next
// sync rather than waiting out a day — the same reasoning as the season
// resolver re-probing a league that errored. That is what keeps a 429 during
// the daily pass from stranding one league's list for a full day, and it
// self-heals without anything having to notice.
export function availabilityIsFresh(previous, now, force = false) {
  if (force) return false;
  if (!Array.isArray(previous?.available)) return false;
  const readAt = Date.parse(previous.availableAt ?? '');
  if (!Number.isFinite(readAt)) return false;
  return now.getTime() - readAt < AVAILABILITY_MAX_AGE_MS;
}

// Whether a league's draft is already known to have finished, in which case
// this sync needn't ask again.
//
// The invariant that makes this safe: a finished draft never unfinishes. Once
// MFL has reported every pick made for a league in a season, that answer holds
// for the rest of the season, so the check can run on *every* sync while
// costing a request only for leagues that haven't finished yet — in the
// steady state, none of them.
//
// Which is what closes the gap the once-a-day version had. The draft check
// used to sit behind the availability freshness rule, so a league that started
// drafting just after its daily read kept serving a stale pre-draft wire for
// up to twenty hours. Checking first would have meant sixteen requests every
// sync instead of sixteen a day; checking first *and* skipping settled leagues
// means roughly zero, and the answer is never more than four hours old.
//
// Keyed to the season for the same reason `scoringDetected` is: a league that
// has rolled over has a new draft to run, and last season's answer says
// nothing about it. Anything other than a definite `false` — never checked, a
// failed check, or a draft in progress — is asked again.
export function draftIsSettled(previous, season, force = false) {
  if (force) return false;
  if (previous?.draftInProgress !== false) return false;
  return String(previous.season ?? '') === String(season ?? '');
}

// A `draftonly` league whose draft is over has a roster that is finished being
// assembled, so the sync stops re-reading it and carries the last one forward.
//
// This is the single largest saving available in the run. The eight draft-only
// leagues here are more than half the MFL leagues and were costing three
// requests each every four hours — the franchise roster plus this season's and
// last season's player scores — for a list that does not change again. Measured
// across fourteen consecutive snapshots, every draft-only roster was byte-
// identical for as long as its draft was finished. Standings and live scoring
// are deliberately NOT frozen: those move every week of the season and are what
// these leagues are actually read for. Only the roster block goes.
//
// The `TYPE=league` read stays too, because standings and scoring need the
// franchise-name/owner-name maps off it (see mflFranchiseInfoById); skipping
// it here would just push two fetches into those passes instead.
//
// The one league that appeared to contradict this is worth recording, because
// the next person to check will find it too. Worlds Collide gained three
// players over two days (16 -> 19) and looked like a league taking free agents
// after its draft. It wasn't: `draftInProgress` was `true` for every one of
// those snapshots and only flipped to `false` once the roster settled at 19.
// Those were draft picks landing in a slow draft, and this gate would not have
// frozen the league for a moment of it. Read `draftInProgress` alongside the
// roster before concluding a draft-only roster moves post-draft.
//
// Every condition below is a reason the frozen answer would be wrong:
// a draft still running (or never confirmed finished) means the roster is still
// filling; `draftIsSettled` keys to the season, so a rollover unfreezes the
// league by itself; an errored previous entry is stale fallback rather than a
// good read; and an empty roster is nothing worth keeping. REFRESH_DRAFTONLY_ROSTERS
// forces a real read too, which makes the workflow's own dedicated input the
// manual way to pull a frozen league forward — deliberately its own flag rather
// than sharing refresh_availability's: a draft-only roster genuinely does not
// move once the draft ends (see the module comment above), so a plain "give me
// today's free agents" request has no reason to spend three requests per
// draft-only league re-reading rosters that will come back byte-identical. That
// distinction is not hypothetical — a forced availability refresh across every
// league at once is exactly the kind of run that can push MFL into 429s, and
// paying for a `force`d re-read here doesn't buy the freshness that
// refresh_availability is actually for.
export function draftonlyRosterIsSettled(league, previous, force = false) {
  if (force) return false;
  if (league?.type !== 'draftonly') return false;
  if (!draftIsSettled(previous, league.season, force)) return false;
  if (previous.error) return false;
  return Array.isArray(previous.players) && previous.players.length > 0;
}

// The manual override, wired to the workflow's refresh_availability input, for
// when you want today's free agents now rather than at the next daily read.
// Absent on a scheduled run, which is how the daily rule stays the default.
const forceAvailability = /^(true|1)$/i.test(process.env.REFRESH_AVAILABILITY || '');

// A separate manual override for the draft-only roster freeze above, wired to
// its own workflow input rather than piggybacking on forceAvailability. The
// two used to share one flag; splitting them means "give me fresh free agents"
// no longer implies "also spend three MFL requests per draft-only league
// re-reading rosters that provably don't change" (see draftonlyRosterIsSettled).
// Still available for the rare case a draft-only roster genuinely needs a
// manual pull forward (an admin edit, a wrongly-settled freeze).
const forceDraftonlyRefresh = /^(true|1)$/i.test(process.env.REFRESH_DRAFTONLY_ROSTERS || '');

// How far back to look when a league has no known-good season to fall back on.
// Two seasons covers a league whose new site isn't up yet, and one that missed a
// year entirely; further back than that is a stale config, not a rollover.
const SEASON_LOOKBACK = 2;

// Which season each league is actually read from, resolved per league rather
// than taken from the calendar.
//
// The problem this solves: leagues don't roll over together. An MFL commissioner
// might create the new season in February or in April, entirely at their own
// pace, and a redraft league on ESPN or Sleeper later still. A single global
// year is therefore wrong for somebody for months, and the failure is quiet —
// every card falls back to its previous entry and shows a stale roster.
//
// So: aim at the current NFL season, and only move a league there once that
// season actually exists for it.
//
//   - Settled on the target      -> use it, no probe. The common case, and it
//                                   costs nothing all season long.
//   - Pinned in config           -> use the pin, no probe. Manual override.
//   - Target exists              -> move there.
//   - Target definitively absent -> fall back: to the last known-good season if
//                                   there is one, otherwise walk backwards
//                                   until a season answers.
//   - Couldn't tell              -> change nothing and try again next sync.
//
// "Settled" means the league is recorded against a season AND fetched cleanly
// on it. A league carrying an error is exactly the one worth re-asking, because
// sitting on a season that was never really there looks precisely like that —
// which is also what stops a bad answer from becoming permanent, since the
// recorded season alone would otherwise short-circuit the probe forever.
//
// Movement is one-way past a known-good season: the walk-back only runs when
// there is nothing good to fall back to, so a rolled-over league can never be
// dragged into a finished season.
export async function resolveSeason(league, previous, target, probes) {
  // An explicit season in config/leagues.json pins the league and opts it out
  // of probing entirely, the same way rankingType opts out of the seasonal
  // ranking flip.
  if (league.season) return { season: String(league.season), pinned: true };

  const last = previous?.season ? String(previous.season) : null;
  const settled = Boolean(last) && !previous?.error;
  if (settled && last === String(target)) return { season: last, rolledOver: false };

  // Strictly one-way. If a league is already ahead of the target it stays
  // there, without asking. Last season still exists at the provider and would
  // answer a probe perfectly happily, so relying on the probe to refuse would
  // mean a league that had already rolled over could be pulled back into a
  // finished season — and that failure is silent, since stale rosters render
  // exactly like fresh ones.
  if (last && Number(last) > Number(target)) return { season: last, ahead: true };

  // Sleeper can't be probed — a new season is a new league id there and the
  // old id answers forever — so it simply follows whatever id is configured.
  if (league.provider === 'sleeper') return { season: String(target), rolledOver: false };

  const probe = league.provider === 'espn' ? probes.espn : probes.mfl;

  const exists = await probe(league, String(target));
  if (exists === true) {
    return { season: String(target), rolledOver: Boolean(last) && last !== String(target) };
  }
  // null, not false: the provider didn't answer, so nothing is known and
  // nothing should move. Falling back here would act on a hiccup.
  if (exists === null) return { season: last || String(target), probeFailed: true };

  // Definitively absent. A known-good season is the best answer available.
  if (settled) return { season: last, waiting: true };

  // Nothing known-good to sit on — a league on its first sync, or one whose
  // recorded season never actually worked. Walk backwards until one answers,
  // which is how a league whose new site isn't up yet lands on the season it
  // was really last played in rather than an empty one.
  for (let season = Number(target) - 1; season >= Number(target) - SEASON_LOOKBACK; season--) {
    const back = await probe(league, String(season));
    if (back === true) return { season: String(season), fellBack: true };
    // Stop on an unknown rather than reading it as another absence.
    if (back === null) return { season: last || String(target), probeFailed: true };
  }
  return { season: String(target), unresolved: true };
}

// ---- History tab: one-time backfill of past-season final placement --------
// See scripts/lib/history.mjs for the derivation itself. This is explicitly
// a backfill, not a per-sync fetch: once a season is over its placement
// never changes, so a year recorded in `results` is never re-fetched, and a
// league whose full history is already captured costs nothing on every sync
// after that. Deliberately budget-limited and run last, after every
// season-critical fetch above — this is bonus historical data, and must
// never compete with rosters/standings/scoring for MFL's rate limit. A
// large league's full history (MNMx Dynasty goes back to 2006) is expected
// to take several syncs to fully backfill; that is the intended shape, not
// a bug to fix by raising the budget.
const HISTORY_MFL_REQUEST_BUDGET = 24;
const HISTORY_ESPN_REQUEST_BUDGET = 8;
// A cap on how much of the RUN's budget any single MFL league can spend,
// enforced alongside HISTORY_MFL_REQUEST_BUDGET rather than instead of it.
// Without this, a league with a long tail of still-guessed years (the
// common shape now that a guess stays eligible for retry — see
// yearsNeedingHistoryBackfill) sits first in iteration order and can
// legitimately spend the entire run's budget on itself before any other
// league gets a single request, run after run. Confirmed live: a real run
// spent its whole 24-request budget re-backfilling one league's remaining
// guessed years and never reached the other fourteen. This doesn't fix that
// league's own backfill speed — it still needs the same number of runs to
// fully clear — it only stops it from starving every league behind it.
const HISTORY_MFL_PER_LEAGUE_BUDGET = 8;
// A draftonly-type league's placement isn't a bracket walk at all (see
// computeMflSeasonPlacementsByPoints in scripts/lib/history.mjs) — it costs
// one TYPE=league request plus one TYPE=weeklyResults request PER WEEK
// through week 17, up to 18 requests for a single year, which
// HISTORY_MFL_PER_LEAGUE_BUDGET (8) can never cover even once. Without a
// bigger allowance a draftonly league would spend its whole per-league
// budget fetching a handful of weeks, hit the wall, and (by the same
// all-or-nothing discipline fetchMflSeasonBracketData's caller already
// applies) discard that partial year and retry from week 1 next run —
// forever, never completing a single season. Sized to comfortably cover one
// season (18) with a little room to spare, not to cover a league's whole
// back catalog in one run — same "several runs to fully backfill" shape
// every other league here already has.
const HISTORY_MFL_DRAFTONLY_PER_LEAGUE_BUDGET = 20;
// MFL answers "how far back does this go" from its own history.league[]
// field (see fetchMflLeagueHistory) — always exact, never a guess. ESPN has
// no equivalent, so this is a cap on how far back it's ever walked, not a
// real boundary: a league founded earlier than this simply won't get years
// before it until the cap is widened.
const ESPN_HISTORY_LOOKBACK_YEARS = 15;

// Pure and budget-agnostic: which of a league's known past seasons still
// need a placement fetched. The current/active season is always excluded —
// its bracket hasn't been decided yet, and fetching it would either fail or
// (worse) compute a "final" placement from a still-in-progress bracket.
// Sorted most-recent-first, so a budget that can't cover a league's entire
// history in one run fills in from the present backward — the years a
// manager is most likely to ask about — rather than from whichever end an
// unordered scan happened to start.
//
// Only a *confirmed* (`guessed: false`) result counts as "already have it."
// A `guessed: true` entry can be the honest gap-filling fallback described in
// computeMflSeasonPlacements, but it can equally be the residue of a bracket
// fetch that got 429'd mid-year — MFL is already near its rate limit by the
// time this backfill pass runs, right after the main sync's own roster/
// standings/scoring/lineup requests, so a real 429 here isn't rare. Treating
// every guessed year as permanently resolved would bake a rate-limit blip in
// forever, since "a season once recorded is never re-fetched" is the whole
// point of this backfill. Leaving guessed years eligible for retry costs
// nothing once a league's real answer has been found (a confirmed result
// still blocks retry), and lets a bad guess correct itself the next time
// MFL has budget to spare.
//
// `startYear` (from config/leagues.json's own per-league field, blank by
// default) is a manager-declared floor — "I didn't join this league until
// this season" — for a league whose real MFL/ESPN history predates the
// user's own membership. A year that predates it is never worth fetching:
// the franchise id this backfill fetches under belonged to somebody else
// back then, so the placement it would compute is a real answer about the
// wrong manager, not a gap to fill. Optional and undefined by default so
// every existing call site (and every league without one set) keeps
// backfilling its full known history exactly as before.
//
// One deliberate exception to "confirmed is permanent": `divisionWinnerFranchiseId`
// was added to this same entry shape well after most leagues' history was
// already confirmed (see the "Division Winner" payout in CLAUDE.md), so a
// confirmed year missing it isn't a gap the normal retry rule was ever
// meant to catch — without this, most of a league's real history would
// simply never get the field, since a confirmed rank is otherwise never
// re-fetched. `leagueType` gates it: a `draftonly` league never fetches a
// regular-season order at all (computeMflSeasonPlacementsByPoints), so
// treating a missing field as a gap there would retry every single year
// forever rather than just the ones genuinely missing something. Once a
// year IS re-fetched through this path, `divisionWinnerFranchiseId` is
// always set (it rides the same regularSeasonOrder that had to be
// non-empty for `rank` to have been computed at all — see
// fetchMflSeasonBracketData), so this never becomes a permanent retry loop
// of its own.
//
// `overrideYears` (the league's own historyLeagueIds — see
// applyHistoryLeagueIdOverrides above) jump the most-recent-first queue
// entirely, ahead of every naturally-discovered year regardless of how
// recent that year is. Confirmed live and necessary for Survivor (23545):
// three OTHER guessed years (2019/2021/2022, unrelated to any override —
// re-fetching them repeatedly reproduced byte-identical results, meaning
// they're a genuine bracket-data gap, not a rate-limit blip) sit closer to
// the present than the override-covered 2010-2015, so a plain most-recent-
// first sort spent this pass's entire budget re-confirming those three
// (and 2015) every single run and never got a request to spare for 2014
// and earlier — not slow, just permanently starved, since none of those
// three years is ever going to resolve into `guessed: false` and stop
// occupying the front of the queue. A manually-provided id is a deliberate,
// high-confidence directive — the same reason `LEAGUE_ID` already lets
// explicit intent skip the normal per-league queue — so it earns first
// crack at the budget rather than losing to years nobody chose to prioritize.
//
// `retry` ({ now: Date }) is the sync's throttle on the retry rule above, and is
// absent for the on-demand backfill, which wants every guess re-read. A guessed
// year stamped `triedAt` less than GUESSED_RETRY_DAYS ago is left alone: most
// guesses are a genuine bracket gap that re-fetches byte-identical, and
// re-reading them every four hours spent the whole MFL budget (and ~35s of the
// sync) on answers that never changed — seven consecutive syncs, no `results`
// difference. The retry still happens, weekly, so a guess that was only a 429
// blip heals. A guess with no `triedAt` (written before the stamp existed) is
// eligible, and gets stamped when it is next re-read.
export const GUESSED_RETRY_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

function daysSince(stamp, now) {
  const then = Date.parse(stamp);
  return Number.isFinite(then) ? Math.floor((now.getTime() - then) / DAY_MS) : Infinity;
}

export function yearsNeedingHistoryBackfill(historyYears, existingResults, currentSeason, startYear, leagueType, overrideYears, retry) {
  const canBackfillDivisionWinner = leagueType !== 'draftonly';
  const haveYears = new Set(
    (existingResults || [])
      .filter((r) => r.guessed === false)
      .filter((r) => !canBackfillDivisionWinner || r.divisionWinnerFranchiseId != null)
      .map((r) => String(r.year))
  );
  if (retry?.now) {
    // Only an entry that is still a guess is throttled. A confirmed year that
    // is missing its division winner (excluded from haveYears above) has no
    // `triedAt` to be throttled by and is re-read as before.
    for (const r of existingResults || []) {
      if (r.guessed !== false && r.triedAt && daysSince(r.triedAt, retry.now) < GUESSED_RETRY_DAYS) {
        haveYears.add(String(r.year));
      }
    }
  }
  const overrideYearSet = new Set(Object.keys(overrideYears || {}));
  return (historyYears || [])
    .filter((h) => Number(h.year) < Number(currentSeason))
    .filter((h) => startYear == null || startYear === '' || Number(h.year) >= Number(startYear))
    .filter((h) => !haveYears.has(String(h.year)))
    .sort((a, b) => {
      const aOverride = overrideYearSet.has(String(a.year));
      const bOverride = overrideYearSet.has(String(b.year));
      if (aOverride !== bOverride) return aOverride ? -1 : 1;
      return Number(b.year) - Number(a.year);
    });
}

// A manual, hand-edited escape hatch for when MFL's own history.league[]
// chain (fetchMflLeagueHistory) is broken or missing for a season — see
// config/leagues.json's _readme for historyLeagueIds. Confirmed real and
// necessary for Survivor (23545, per probe-league-history.yml): its own
// chain lists "2015: id=23545", but querying THAT id for 2015 returns zero
// leagueStandings rows and an auth error on every playoffBracket call — a
// completely different, genuinely real MFL league (id 39564) is what
// actually returns 2015's real season (12 teams, real Fantasy Bowl/3rd
// Place/5th Place/Toilet Bowl brackets). id 39564's OWN history.league[] is
// empty, so there's no automatic way to walk further back from it either —
// MFL simply doesn't expose the connecting thread between the two ids. This
// lets a manager supply the correct id for a specific year by hand once
// they've tracked it down (an old bookmarked league URL, MFL's own site),
// the same escape-hatch role startYear/season already play for other MFL
// quirks this codebase can't resolve on its own. An override WINS outright,
// even over a year the automatic chain already lists — a wrong id is worse
// than no id at all, which is exactly the 2015 case above (the automatic
// chain's own self-referencing entry was the wrong one).
export function applyHistoryLeagueIdOverrides(historyYears, overrides) {
  if (!overrides) return historyYears;
  const byYear = new Map((historyYears || []).map((h) => [String(h.year), h]));
  for (const [year, id] of Object.entries(overrides)) {
    byYear.set(String(year), { year: String(year), id: String(id) });
  }
  return [...byYear.values()];
}

// What the history lookup's answer depends on. The lookup (TYPE=league, read
// for its history.league[] chain) was a request per MFL league per sync, made
// before knowing whether anything was missing, so finished leagues paid it
// forever. A league that was checked with nothing eligible records
// `historyCheck: { on, key }`, and is not looked up again until the key
// changes (a season rollover, an edited startYear, type or override) or
// GUESSED_RETRY_DAYS pass. The week is also when a throttled guess comes due.
export function historyCheckKey(league) {
  const overrides = Object.entries(league.historyLeagueIds || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([year, id]) => `${year}:${id}`)
    .join(',');
  return [league.season, league.startYear ?? '', league.type, overrides].join('|');
}

export function historyLookupIsDue(league, now) {
  const check = league.historyCheck;
  if (!check || check.key !== historyCheckKey(league)) return true;
  return daysSince(check.on, now) >= GUESSED_RETRY_DAYS;
}

// Exported so backfill-history.mjs — the on-demand, standalone companion to
// this pass (see that file's header) — can invoke exactly this logic with
// its own uncontested cookie and budget, instead of duplicating it.
//
// `throttle` is the sync's setting and the on-demand run's absence of it:
// with it, a recently tried guess is left alone and a league checked this week
// skips its lookup; without it, every guessed year is re-read, which is what
// dispatching backfill-history.yml by hand is for.
//
// The sync's setting also means a 429 is not retried: mflGet would sleep up to
// 9s per request and this pass abandons the run on the first 429 it surfaces
// anyway (mflRateLimited), so on a rate-limited sync the sleeping was most of
// the backfill's time for nothing. The on-demand run keeps the retries — it
// has the rate-limit window to itself and is trying to finish a league.
export async function backfillLeagueHistory(leagues, previousById, cookie, options = {}) {
  if (!options.throttle) return runLeagueHistoryBackfill(leagues, previousById, cookie, options);
  setMflRetryOn429(false);
  try {
    return await runLeagueHistoryBackfill(leagues, previousById, cookie, options);
  } finally {
    setMflRetryOn429(true);
  }
}

async function runLeagueHistoryBackfill(leagues, previousById, cookie, { throttle = false, now = new Date(), skipLeagueIds = null } = {}) {
  const retry = throttle ? { now } : undefined;
  const today = now.toISOString().slice(0, 10);
  let mflBudget = HISTORY_MFL_REQUEST_BUDGET;
  let espnBudget = HISTORY_ESPN_REQUEST_BUDGET;
  let yearsAdded = 0;
  let leaguesTouched = 0;
  // The per-league cap exists to stop one league from starving every OTHER
  // league's turn (see HISTORY_MFL_PER_LEAGUE_BUDGET above) — it has nothing
  // to protect when `leagues` names exactly one league, which is exactly
  // what backfill-history.mjs's LEAGUE_ID targeting produces. Confirmed live:
  // a genuinely unresolvable bracket gap (two-plus leftover teams with no
  // consolation game to place them — see computeMflSeasonPlacements) never
  // confirms and so is retried every run, permanently occupying the front of
  // that one league's queue; capped at 8, a LEAGUE_ID-targeted run could
  // never get past it to reach an older year sitting right behind it. With
  // only one league in play, handing it the whole run's budget is free.
  const perLeagueMflBudget = leagues.length === 1 ? HISTORY_MFL_REQUEST_BUDGET : HISTORY_MFL_PER_LEAGUE_BUDGET;
  // A confirmed 429 means MFL is rate-limited for the rest of this run, not
  // just for the request that hit it — every other MFL call in this pass is
  // equally likely to fail. Once one lands, stop spending the remaining MFL
  // budget on requests that would just add to the same pile (this is what let
  // one real run's log spend 27 requests against a budget of 24). The
  // providers.mjs re-throw is what makes this observable at all; without it
  // a 429 here looked identical to "this bracket doesn't exist."
  let mflRateLimited = false;

  for (const league of leagues) {
    const prev = previousById.get(league.id);
    league.results = prev?.results ? prev.results.map((r) => ({ ...r })) : [];
    if (prev?.historyBoundaryYear) league.historyBoundaryYear = prev.historyBoundaryYear;
    if (prev?.historyCheck) league.historyCheck = prev.historyCheck;

    // Carried above, so a skipped league keeps everything it had. The sync passes
    // the leagues it found unreachable this run: asking their host again would
    // only spend another connect timeout on bonus data.
    if (skipLeagueIds?.has(league.id)) continue;

    if (league.provider === 'sleeper') continue; // out of scope for now
    if (!league.franchiseId) continue; // nothing to match a placement against, ever

    if (league.provider === 'espn') {
      if (espnBudget <= 0) continue;
      // No history list to ask for, unlike MFL — walk backward from the
      // known boundary (a confirmed absence from a previous run) or the
      // lookback cap on a first attempt, stopping the moment budget runs
      // out or a definitive absence narrows the boundary further. Anchored
      // to this league's OWN resolved season, not the sync's global target
      // — a trailing league's currently-active season is still in progress
      // and must never be treated as a completed year to backfill. Also
      // never walks earlier than the league's own `startYear`, if the
      // manager has set one — see yearsNeedingHistoryBackfill's own comment
      // for why a year before that is never worth fetching at all.
      const haveYears = new Set(league.results.map((r) => Number(r.year)));
      const floor = Math.max(
        league.historyBoundaryYear
          ? Number(league.historyBoundaryYear)
          : Number(league.season) - ESPN_HISTORY_LOOKBACK_YEARS,
        league.startYear ? Number(league.startYear) : -Infinity
      );
      for (let year = Number(league.season) - 1; year >= floor && espnBudget > 0; year--) {
        if (haveYears.has(year)) continue;
        try {
          espnBudget--;
          const exists = await espnLeagueExists({ id: league.id, provider: 'espn' }, String(year));
          if (exists === false) {
            // A definitive absence — remember it so future syncs never
            // re-probe a year this league is now known not to reach.
            league.historyBoundaryYear = String(year + 1);
            break;
          }
          if (exists === null) break; // couldn't tell — stop, retry next sync
          espnBudget--;
          const teams = await fetchEspnSeasonTeams(league, String(year));
          const mine = teams.find((t) => String(t.id) === String(league.franchiseId));
          const placement = mine ? espnSeasonPlacement(mine, teams.length) : null;
          if (placement) {
            const entry = { year: String(year), ...placement };
            const divisionWinnerFranchiseId = espnDivisionWinner(teams);
            if (divisionWinnerFranchiseId) entry.divisionWinnerFranchiseId = divisionWinnerFranchiseId;
            league.results.push(entry);
            yearsAdded++;
            leaguesTouched++;
          }
        } catch (err) {
          console.error(`History backfill failed for ${league.name} (${year}): ${err.message}`);
          break;
        }
      }
      continue;
    }

    // MFL
    if (mflBudget <= 0 || mflRateLimited) continue;
    if (throttle && !historyLookupIsDue(league, now)) continue;
    // Draftonly leagues cost far more per year than a bracket walk does
    // (see HISTORY_MFL_DRAFTONLY_PER_LEAGUE_BUDGET) — Math.max rather than a
    // straight override so the existing single-league full-budget case
    // (perLeagueMflBudget already 24 there) is never shrunk back down to 20.
    let leagueMflBudget = league.type === 'draftonly'
      ? Math.max(perLeagueMflBudget, HISTORY_MFL_DRAFTONLY_PER_LEAGUE_BUDGET)
      : perLeagueMflBudget;
    let historyYears;
    try {
      historyYears = await fetchMflLeagueHistory(league, cookie, league.season);
      mflBudget--;
      leagueMflBudget--;
    } catch (err) {
      if (err.status === 429) mflRateLimited = true;
      console.error(`Failed to fetch league history for ${league.name}: ${err.message}`);
      continue;
    }
    historyYears = applyHistoryLeagueIdOverrides(historyYears, league.historyLeagueIds);
    const missing = yearsNeedingHistoryBackfill(historyYears, league.results, league.season, league.startYear, league.type, league.historyLeagueIds, retry);
    for (const { year, id } of missing) {
      if (mflBudget <= 0 || mflRateLimited || leagueMflBudget <= 0) break;
      try {
        let mine;
        // Only the bracket path (below) ever fetches a regular-season order
        // to read a "division winner" off — draftonly leagues rank by total
        // points and never fetch leagueStandings at all, so this stays null
        // for them, same as any other award that doesn't apply.
        let divisionWinnerFranchiseId = null;
        if (league.type === 'draftonly') {
          // No bracket to walk at all — see computeMflSeasonPlacementsByPoints
          // in scripts/lib/history.mjs. `nameById`'s keys are that season's
          // own franchise ids, the same role fetchMflSeasonBracketData's
          // leagueStandings read fills for the bracket path, at no extra
          // request since fetchMflSeasonMeta already fetches TYPE=league for
          // endWeek/nameById.
          const { endWeek, nameById } = await fetchMflSeasonMeta(id, cookie, year);
          mflBudget -= 1;
          leagueMflBudget -= 1;
          const leagueFranchiseIds = [...nameById.keys()];
          if (leagueFranchiseIds.length === 0) continue; // try again next sync

          // Through week 17, same cutoff and reasoning as the season-total
          // high-score award (SEASON_HIGH_SCORE_WEEKS below) — capped by the
          // season's own endWeek for the rare season that never reached it.
          const weeksToFetch = Number.isFinite(endWeek) && endWeek > 0
            ? Math.min(SEASON_HIGH_SCORE_WEEKS, endWeek)
            : SEASON_HIGH_SCORE_WEEKS;

          // Every week has to succeed for this year to be recorded — a
          // placement computed from a partial set of weeks would misrank
          // whoever it happened to miss, which is worse than retrying the
          // whole year next run. Same all-or-nothing discipline
          // backfillLeagueScoringRecords already applies to this identical
          // per-week fetch.
          const weeklyScoresByWeek = new Map();
          let weeksOk = true;
          for (let week = 1; week <= weeksToFetch; week++) {
            if (mflBudget <= 0 || leagueMflBudget <= 0) { weeksOk = false; break; }
            try {
              const totals = await fetchMflWeekScores(id, cookie, year, week);
              mflBudget--;
              leagueMflBudget--;
              weeklyScoresByWeek.set(week, totals);
            } catch (err) {
              if (err.status === 429) mflRateLimited = true;
              weeksOk = false;
              break;
            }
          }
          if (!weeksOk || weeklyScoresByWeek.size !== weeksToFetch) continue; // retry the whole year next run

          const placements = computeMflSeasonPlacementsByPoints(leagueFranchiseIds, weeklyScoresByWeek, weeksToFetch);
          mine = placements.find((p) => p.franchiseId === league.franchiseId);
        } else {
          const { leagueFranchiseIds, regularSeasonOrder, brackets, bracketDataById } =
            await fetchMflSeasonBracketData(id, cookie, year);
          // Two calls up front (standings, the bracket listing) plus one per
          // bracket actually fetched — an honest count of what this year just
          // spent, so a deep-bracket league can't quietly blow the budget in
          // one iteration.
          const spent = 2 + bracketDataById.size;
          mflBudget -= spent;
          leagueMflBudget -= spent;
          if (leagueFranchiseIds.length === 0) continue; // try again next sync
          const placements = computeMflSeasonPlacements({
            leagueFranchiseIds,
            brackets,
            bracketDataById,
            regularSeasonOrder,
          });
          mine = placements.find((p) => p.franchiseId === league.franchiseId);
          divisionWinnerFranchiseId = mflDivisionWinner(regularSeasonOrder);
        }
        if (mine && mine.rank != null) {
          // A retried year may already carry a guessed entry from a prior
          // run (see yearsNeedingHistoryBackfill) — replace it rather than
          // pushing a duplicate, whether this attempt confirms it or not.
          // That entry may also already carry a `scoring` field from the
          // separate weekly-high-score backfill (backfillLeagueScoringRecords
          // below) — a placement re-fetch has nothing to say about that, so
          // it has to be carried forward explicitly or a guessed year that
          // gets reconfirmed the same run its scoring was backfilled would
          // silently lose that scoring data again.
          const existing = league.results.find((r) => String(r.year) === String(year));
          league.results = league.results.filter((r) => String(r.year) !== String(year));
          const entry = { year, rank: mine.rank, total: mine.total, guessed: mine.guessed };
          // Only a guess needs the stamp; a confirmed year is never re-read.
          if (mine.guessed) entry.triedAt = today;
          if (divisionWinnerFranchiseId) entry.divisionWinnerFranchiseId = divisionWinnerFranchiseId;
          if (existing?.scoring) entry.scoring = existing.scoring;
          league.results.push(entry);
          yearsAdded++;
          leaguesTouched++;
        }
      } catch (err) {
        if (err.status === 429) mflRateLimited = true;
        console.error(`History backfill failed for ${league.name} (${year}): ${err.message}`);
      }
    }

    // Re-ask what is eligible now rather than reusing `missing`: this run's
    // own reads have confirmed some years and stamped others. Anything still
    // eligible (a year the budget didn't reach, a failed read, a bracket that
    // could not be placed at all) leaves the league due for a lookup next
    // sync, exactly as before.
    const stillMissing = yearsNeedingHistoryBackfill(historyYears, league.results, league.season, league.startYear, league.type, league.historyLeagueIds, retry);
    if (stillMissing.length === 0) league.historyCheck = { on: today, key: historyCheckKey(league) };
    else delete league.historyCheck;
  }

  for (const league of leagues) {
    if (Array.isArray(league.results)) {
      league.results.sort((a, b) => Number(a.year) - Number(b.year));
    }
  }

  console.log(
    `History backfill: added ${yearsAdded} season(s) across ${leaguesTouched} league update(s) `
    + `(MFL budget ${HISTORY_MFL_REQUEST_BUDGET - mflBudget}/${HISTORY_MFL_REQUEST_BUDGET}, `
    + `ESPN budget ${HISTORY_ESPN_REQUEST_BUDGET - espnBudget}/${HISTORY_ESPN_REQUEST_BUDGET})`
    + (mflRateLimited ? ' — stopped early on a 429, remaining leagues retry next sync' : '')
  );
}

// ---- History tab: one-time backfill of weekly/season high-score payouts ---
// A second, separate backfill pass from backfillLeagueHistory above, kept on
// its own budget rather than sharing HISTORY_MFL_REQUEST_BUDGET: a season's
// placement costs roughly 2 + (a few brackets) MFL requests, but its
// weekly/season point totals need one request PER week fetched — there is no
// bulk endpoint — which is up to WEEKLY_HIGH_SCORE_WEEKS (18) requests for a
// typical season, enough on its own to blow past HISTORY_MFL_PER_LEAGUE_BUDGET
// and starve the placement backfill of its own leagues if the two shared a
// pool.
//
// The fetch window is a fixed weeks 1-18, not the league's own regular
// season (`lastRegularSeasonWeek`, e.g. 14 for a 10-team league running a
// 4-week playoff bracket) — confirmed live via probe-weekly-scores.yml that
// these payouts are meant to cover the whole fantasy season a league
// actually plays, brackets included, not just the H2H standings portion of
// it: a last-place team eliminated week 1 of the playoffs can still have
// banked a weekly-high win, and several real leagues here run their bracket
// through week 17 or later. The weekly-high and season-total halves are two
// DIFFERENT KINDS of award, not two versions of the same one (confirmed
// directly with the user after an earlier version of this got it wrong):
// weekly-high is awarded fresh every week — week 1's top scorer wins it,
// then week 2's top scorer wins it again independently, all the way through
// week 18, so a single season can pay it out up to 18 times — while
// season-total is a single once-a-season award that only ever sums weeks
// 1-`SEASON_HIGH_SCORE_WEEKS` (17), so week 18 has its own weekly winner but
// never contributes to the season sum. This also rules out leagueStandings'
// `pf` as a shortcut for the season-total number
// (it was seriously considered — `pf` is already fetched for free during
// placement backfill): probe-weekly-scores.yml showed `pf` running well
// above even just the weeks-1-14 regular-season sum for every franchise in
// a real league (e.g. one franchise: 1960.10 summed vs. 2424.00 on `pf`),
// meaning it folds in playoff weeks with no fixed cutoff this feature could
// rely on — so the season-total number is always summed from weeks fetched
// here, never read off `pf`.
//
// Deliberately NOT wired into the regular 4-hourly sync's main() the way
// backfillLeagueHistory is — that sync already brushes MFL's rate limit
// fetching rosters/standings/scoring/lineups for every league before its own
// (cheap) History backfill even starts, and adding a pass this much more
// expensive on top would risk the exact 429 cascade documented on
// backfillLeagueHistory above. backfill-scoring.mjs (dispatched via
// backfill-scoring.yml, workflow_dispatch only) is the only way this runs,
// with a cookie and MFL rate-limit window of its own — same shape as
// backfill-history.yml for the identical reason.
//
// Gated on a season already having a results[] entry from the OTHER
// backfill pass (guessed or confirmed — a guess still means the season
// genuinely happened and ended, which is all this needs): that's what
// guarantees this never runs against a season still in progress, which
// would compute a "final" weekly high / season total that keeps changing
// week to week.
// Both fixed, not derived from any one league's own regular-season/playoff
// split — see this pass's own header comment for why they're different
// numbers. A season shorter than 18 weeks (rare; some older seasons) is
// capped by that season's own `endWeek` instead, never padded out with
// weeks that were never played.
const WEEKLY_HIGH_SCORE_WEEKS = 18; // how far the fetch itself reaches
const SEASON_HIGH_SCORE_WEEKS = 17; // how far the season-total SUM reaches
const SCORING_MFL_REQUEST_BUDGET = 40;
// A season alone can cost close to this on its own (up to
// WEEKLY_HIGH_SCORE_WEEKS requests), so — unlike HISTORY_MFL_PER_LEAGUE_BUDGET,
// which mainly protects against one league's long tail of cheap bracket
// years — this mostly just caps one league's back catalog from filling the
// whole run before any other league gets a turn.
const SCORING_MFL_PER_LEAGUE_BUDGET = 20;

// Pure and budget-agnostic: which of a league's already-resolved seasons
// (any results[] entry at all) still need weekly/season point totals
// computed. No "guessed and eligible for retry" concept here, unlike
// yearsNeedingHistoryBackfill above — every number computeSeasonScoringRecords
// produces is a hard sum/max over data actually fetched, never a fallback
// estimate, so once a year's `scoring` is recorded it's simply done.
// Sorted most-recent-first, same reasoning as yearsNeedingHistoryBackfill: a
// manager is more likely to ask about last year's high score than one from
// a decade ago. `startYear` (see yearsNeedingHistoryBackfill's own comment)
// is filtered here too, defensively — the placement backfill never adds a
// year older than it in the first place, but a league that already had
// older years recorded before a manager set `startYear` would otherwise
// still have this pass spend a season's worth of budget (up to 18 requests)
// computing a weekly/season high nobody can see once it's filtered out on
// the page. Optional and undefined by default, same as there.
export function yearsNeedingScoringBackfill(existingResults, startYear) {
  return (existingResults || [])
    .filter((r) => !r.scoring)
    .filter((r) => startYear == null || startYear === '' || Number(r.year) >= Number(startYear))
    .map((r) => String(r.year))
    .sort((a, b) => Number(b) - Number(a));
}

// Exported so backfill-scoring.mjs — the standalone, on-demand companion to
// this pass (mirroring backfill-history.mjs) — can invoke exactly this logic
// with its own uncontested cookie and budget.
export async function backfillLeagueScoringRecords(leagues, previousById, cookie) {
  let mflBudget = SCORING_MFL_REQUEST_BUDGET;
  let yearsAdded = 0;
  let leaguesTouched = 0;
  let mflRateLimited = false;

  for (const league of leagues) {
    const prev = previousById.get(league.id);
    // results[] is owned by backfillLeagueHistory — this pass only ever adds
    // a `scoring` field onto an entry that pass already created, never
    // pushes a new year of its own.
    league.results = prev?.results ? prev.results.map((r) => ({ ...r })) : [];

    if (league.provider === 'espn' || league.provider === 'sleeper') continue; // out of scope for now — see providers.mjs
    if (!league.franchiseId) continue;
    if (mflBudget <= 0 || mflRateLimited) continue;

    // Needs each candidate year's OWN league id (an old league may have
    // changed id — see fetchMflLeagueHistory), which costs one MFL request
    // per league regardless of how many years end up touched this run.
    let historyYears;
    try {
      historyYears = await fetchMflLeagueHistory(league, cookie, league.season);
      mflBudget--;
    } catch (err) {
      if (err.status === 429) mflRateLimited = true;
      console.error(`Scoring backfill: failed to fetch league history for ${league.name}: ${err.message}`);
      continue;
    }
    const idByYear = new Map(historyYears.map((h) => [String(h.year), h.id]));

    let leagueBudget = SCORING_MFL_PER_LEAGUE_BUDGET;
    const missing = yearsNeedingScoringBackfill(league.results, league.startYear);
    for (const year of missing) {
      if (mflBudget <= 0 || mflRateLimited || leagueBudget <= 0) break;
      const yearLeagueId = idByYear.get(String(year));
      if (!yearLeagueId) continue; // a year results[] knows about but history.league[] doesn't — nothing to fetch against

      try {
        const { endWeek, nameById } = await fetchMflSeasonMeta(yearLeagueId, cookie, year);
        mflBudget--; leagueBudget--;
        // Fixed weeks 1-18, capped by the season's own endWeek for the rare
        // season that never reached 18 — see this pass's header comment for
        // why this is endWeek-capped rather than lastRegularSeasonWeek-scoped.
        // The season-total SUM stops at SEASON_HIGH_SCORE_WEEKS (17) below,
        // via computeSeasonScoringRecords's own cutoff argument — week 18 is
        // still fetched here because it can win the weekly-high payout.
        const weeksToFetch = Number.isFinite(endWeek) && endWeek > 0
          ? Math.min(WEEKLY_HIGH_SCORE_WEEKS, endWeek)
          : WEEKLY_HIGH_SCORE_WEEKS;

        // Every week has to succeed for this year to be recorded at all — a
        // season half-summed from surviving weeks would silently understate
        // the season total AND could miss the real weekly high, which is
        // worse than just trying again next run. Same all-or-nothing
        // discipline fetchMflSeasonBracketData's caller applies to a mid-year
        // 429 during placement backfill.
        const weeklyScoresByWeek = new Map();
        let weeksOk = true;
        for (let week = 1; week <= weeksToFetch; week++) {
          if (mflBudget <= 0 || leagueBudget <= 0) { weeksOk = false; break; }
          try {
            const totals = await fetchMflWeekScores(yearLeagueId, cookie, year, week);
            mflBudget--; leagueBudget--;
            weeklyScoresByWeek.set(week, totals);
          } catch (err) {
            if (err.status === 429) mflRateLimited = true;
            weeksOk = false;
            break;
          }
        }
        if (!weeksOk || weeklyScoresByWeek.size !== weeksToFetch) continue; // retry the whole year next run

        const { weeklyHighs, seasonHigh } = computeSeasonScoringRecords(weeklyScoresByWeek, nameById, SEASON_HIGH_SCORE_WEEKS);
        if (weeklyHighs.length || seasonHigh) {
          league.results = league.results.map((r) =>
            String(r.year) === String(year) ? { ...r, scoring: { weeklyHighs, seasonHigh } } : r
          );
          yearsAdded++;
          leaguesTouched++;
        }
      } catch (err) {
        if (err.status === 429) mflRateLimited = true;
        console.error(`Scoring backfill failed for ${league.name} (${year}): ${err.message}`);
      }
    }
  }

  console.log(
    `Scoring backfill: added ${yearsAdded} season(s) across ${leaguesTouched} league update(s) `
    + `(MFL budget ${SCORING_MFL_REQUEST_BUDGET - mflBudget}/${SCORING_MFL_REQUEST_BUDGET})`
    + (mflRateLimited ? ' — stopped early on a 429, remaining leagues retry next run' : '')
  );
}

// Starts a fetch now and returns a promise that never rejects, resolving to
// { value } or { error }. For work that doesn't touch MFL, so it can run
// underneath the MFL passes (which are paced to a request every 300ms and so
// spend most of their time waiting) and be collected where its result is used.
// Never rejecting is the point: a fetch that fails while nobody is awaiting it
// would otherwise be an unhandled rejection that kills the run, where the
// sync's rule is that these degrade to the previous snapshot.
function startEarly(fn) {
  return Promise.resolve().then(fn).then((value) => ({ value }), (error) => ({ error }));
}

async function main() {
  if (!USERNAME || !PASSWORD) {
    throw new Error('MFL_USERNAME and MFL_PASSWORD environment variables are required.');
  }

  setMflRequestInterval(MFL_REQUEST_INTERVAL_MS);

  const { leagues: LEAGUES, quickLinks: QUICK_LINKS } = await loadLeagueConfig();
  const previous = await loadPreviousOutput();
  const previousById = new Map((previous?.leagues ?? []).map((l) => [l.id, l]));

  const cookie = await mflLogin(USERNAME, PASSWORD);
  const playerMap = await loadPlayerMap(cookie);

  // Resolve every league's season up front, so the roster, standings, scoring
  // and lineup passes below all read the same one. Providers pick it up off the
  // league object (see seasonOf in providers.mjs), which is why none of the
  // calls further down mention a year.
  // One clock reading for the whole run, so season resolution and the ranking
  // set below can't land on different sides of a boundary mid-sync.
  const now = new Date();
  const phase = nflSeasonPhase(now);
  const targetSeason = phase.season;

  // Everything below that never touches MFL starts now and is collected where
  // its result is used: the ESPN public NFL feeds (depth charts alone are 64
  // sequential requests) and the FantasyPros projections. They were ~20s of a
  // ~90s run, spent after the MFL passes had finished, and none of them
  // competes with MFL's rate limit or with each other's hosts. Each keeps its
  // own never-fail handling at the collection point, so a failure here costs
  // the same as it did inline: that feed carries forward from the last sync.
  const nflSeason = process.env.MFL_YEAR || String(targetSeason);
  const fpApiKey = fantasyProsApiKey();
  const depthChartsRead = startEarly(() => fetchAllDepthCharts({ season: nflSeason }));
  const nflStandingsRead = startEarly(() => fetchNflStandings({ season: nflSeason }));
  const nflSchedulesRead = startEarly(() => fetchNflSchedules({ season: nflSeason }));
  // Preseason games for the teams whose page lists them (vikings.html).
  const nflPreseasonRead = startEarly(() => fetchNflPreseason({ season: nflSeason, teams: PRESEASON_TEAMS }));
  const nflPowerRankingsRead = startEarly(() => fetchNflPowerRankings({ season: nflSeason }));
  const projectionsRead = fpApiKey
    ? startEarly(() => fetchProjections({ apiKey: fpApiKey, season: nflSeason, ros: phase.inSeason, inSeason: phase.inSeason }))
    : null;

  const probes = {
    mfl: (l, season) => mflLeagueExists(l, cookie, season),
    espn: (l, season) => espnLeagueExists(l, season),
  };
  for (const league of LEAGUES) {
    try {
      const resolved = await resolveSeason(league, previousById.get(league.id), targetSeason, probes);
      league.season = resolved.season;
      if (resolved.pinned) {
        console.log(`${league.name}: season ${resolved.season} (pinned in config)`);
      } else if (resolved.rolledOver) {
        console.log(`${league.name}: rolled over to ${resolved.season}`);
      } else if (resolved.waiting) {
        console.log(`${league.name}: staying on ${resolved.season} — ${targetSeason} isn't available yet`);
      } else if (resolved.fellBack) {
        console.log(`${league.name}: ${targetSeason} isn't set up yet — falling back to ${resolved.season}`);
      } else if (resolved.probeFailed) {
        console.log(`${league.name}: couldn't check whether ${targetSeason} exists — leaving it on ${resolved.season}`);
      } else if (resolved.unresolved) {
        console.log(`${league.name}: no season found from ${targetSeason} back to ${targetSeason - SEASON_LOOKBACK} — using ${resolved.season}`);
      }
    } catch (err) {
      // Never fatal. A probe that throws leaves the league exactly where the
      // last sync left it, which is the same outcome as a negative probe.
      const last = previousById.get(league.id)?.season;
      league.season = last ? String(last) : String(targetSeason);
      console.error(`Failed to resolve season for ${league.name}: ${err.message}`);
    }
  }

  // Sleeper needs no auth at all, but its player database is a ~5MB fetch —
  // only pull it if a Sleeper league is actually configured.
  let sleeperPlayerMap = null;
  if (LEAGUES.some((l) => l.provider === 'sleeper')) {
    sleeperPlayerMap = await loadSleeperPlayerMap();
  }

  let byeWeeks = new Map();
  try {
    byeWeeks = await fetchNflByeWeeks(cookie);
  } catch (err) {
    console.error(`Failed to fetch NFL bye weeks: ${err.message}`);
  }

  let injuries = new Map();
  try {
    injuries = await fetchMflInjuries(cookie);
  } catch (err) {
    console.error(`Failed to fetch NFL injury report: ${err.message}`);
  }

  // Which FantasyPros list the ECR column is drawn from, read from each league's
  // own scoring settings rather than assumed. Detected once per league per
  // season, not every sync: scoring rules don't change mid-year, and this is one
  // more request per league on a run that already brushes MFL's rate limit.
  // A league that errored last time is re-checked, same reasoning as the season.
  for (const league of LEAGUES) {
    const prev = previousById.get(league.id);
    if (prev?.scoringDetected && String(prev.season) === String(league.season) && !prev.error) {
      league.detectedScoring = prev.scoringDetected;
      continue;
    }
    try {
      const { format, points } = await detectScoringFormat(league, cookie);
      league.detectedScoring = format;
      console.log(format
        ? `${league.name}: scoring ${format} (${points} per reception)`
        : `${league.name}: ${points} per reception doesn't map onto PPR/HALF/STD — leaving scoring alone`);
    } catch (err) {
      // Never fatal, and never worse than before: without a detected format the
      // ranking spec falls back exactly as it always did.
      league.detectedScoring = prev?.scoringDetected || null;
      console.error(`Failed to detect scoring for ${league.name}: ${err.message}`);
    }
  }

  // One TYPE=league read per MFL league per run, shared by the roster,
  // standings and scoring passes below.
  //
  // All three need the same franchise-id -> name map off that one response, and
  // all three used to fetch it for themselves: three identical requests per
  // league per sync, of which two were pure waste. Across the MFL leagues here
  // that was ~30 requests a run — better than a fifth of the whole budget —
  // spent re-reading a response that cannot change mid-sync, and spent right in
  // the passes where the 429s were landing.
  //
  // Keyed by league id and deliberately a local rather than a field on the
  // result object: everything on that object is serialized into
  // data/rosters.json and fetched whole by every visitor on every page load, and
  // this is scaffolding for the run, not data the page has any use for.
  //
  // A league missing from this map is the normal not-MFL case, and also the
  // case where the roster pass failed before caching one. Both fall through to
  // the pre-existing behaviour: fetchStandings and fetchScoring each fetch their
  // own when handed nothing, so a league whose rosters failed can still get
  // standings, exactly as before — except when the failure was a transport one
  // (see `unreachable` below), where the next request cannot work either.
  //
  // Carries { nameById, ownerById, divisionById } per league rather than a
  // bare name map. nameById and divisionById ride along for free off the
  // exact same TYPE=league response already fetched below; ownerById costs one extra request per MFL league
  // (fetchMflOwnerNames re-reads TYPE=league against the league's own
  // regional host, since MFL's generic api.myfantasyleague.com host doesn't
  // reliably recognize a privileged session for owner_name — see that
  // function's own comment, and mflFranchiseOwnerNames' for the full story
  // of how this project used to believe that was gated by commissioner
  // access instead).
  const mflFranchiseInfoById = new Map();
  // The raw response too, for the playoffs pass (week limits, divisions, the
  // standings sort). Same rule: a local, never a field on the result.
  const mflLeagueDataById = new Map();

  // MFL leagues whose host could not be reached this run, by league id, with the
  // error text. A rejected fetch (no HTTP answer at all: err.transport, set by
  // mflGet) is almost always the league's MFL server being down, not one bad
  // request, and every further request to it costs a ten-second connect timeout.
  // Seen 2026-10-30: three leagues' hosts unreachable for ~85s turned a 36s sync
  // into 100s, nine timeouts for what one had already established. Once a league
  // is in here its later passes and its history backfill skip MFL and fall back
  // to the previous snapshot exactly as a failed read would, just without paying
  // for it again. HTTP errors (429, 5xx, 404) are NOT recorded: those are
  // answers, and the next request may well succeed.
  const unreachable = new Map();
  const markUnreachable = (league, err) => {
    if (!err?.transport || unreachable.has(league.id)) return;
    unreachable.set(league.id, err.message);
    console.error(`${league.name}: ${err.message} — skipping its remaining MFL reads this run`);
  };

  // The slow-moving half of that same TYPE=league data, kept between syncs in
  // its own file so it never rides rosters.json to every visitor. Read once
  // here, updated in place by the roster pass below, written at the end.
  const leagueMeta = parseLeagueMeta(await readFile(LEAGUE_META_PATH, 'utf8').catch(() => ''));
  let metaRequestsSaved = 0;

  let frozenDraftonly = 0;

  const leagues = [];
  for (const league of LEAGUES) {
    if (!league.franchiseId) {
      console.log(`Skipping ${league.name}: no franchiseId configured yet`);
      leagues.push({
        id: league.id,
        name: league.name,
        type: league.type,
        provider: league.provider || null,
        tags: league.tags || [],
        rulesUrl: league.rulesUrl || null,
        rosterLimit: league.rosterLimit || null,
        // Only present when true, so the other leagues carry nothing extra.
        ...(league.weeklyMedianGame ? { weeklyMedianGame: true } : {}),
        irEligibility: league.irEligibility || null,
        irSalaryPercent: league.irSalaryPercent ?? null,
        dues: league.dues ?? null,
        payout1: league.payout1 ?? null,
        payout2: league.payout2 ?? null,
        payout3: league.payout3 ?? null,
        payoutWeeklyHigh: league.payoutWeeklyHigh ?? null,
        payoutSeasonHigh: league.payoutSeasonHigh ?? null,
        startYear: league.startYear ?? null,
        nickname: league.nickname || null,
        displayName: league.displayName || null,
        style: league.style || null,
        visibility: league.visibility || null,
        leagueName: league.name,
        franchiseId: null,
        teamName: league.name,
        season: league.season,
        scoringDetected: league.detectedScoring || null,
        url: leagueUrl(league),
        players: [],
        updatedAt: null,
        error: 'Franchise ID not configured yet',
      });
      continue;
    }
    try {
      // Decided first, because it also decides whether this league needs its
      // TYPE=league read at all (see resolveMflLeagueInfo).
      const prevEntry = previousById.get(league.id);
      const frozen = draftonlyRosterIsSettled(league, prevEntry, forceDraftonlyRefresh);
      if (frozen) frozenDraftonly += 1;
      // The one TYPE=league read for this league, taken here because the roster
      // pass is the first thing that needs it and needs the most of it (roster
      // limits, starting-lineup slots and the salary cap all come off the same
      // response, not just the names the other two passes want).
      //
      // Two exceptions, both from the league-meta cache (lib/league-meta.mjs):
      // the owner-name read against the league's own regional host happens at
      // most daily, and a frozen draft-only league with a fresh entry skips
      // both reads, since it has no roster to build and only needs its names.
      let mflLeagueData = null;
      if (!league.provider || league.provider === 'mfl') {
        const resolved = await resolveMflLeagueInfo({
          league,
          entry: leagueMeta[league.id],
          frozen,
          now,
          force: forceAvailability,
          fetchLeagueData: () => fetchMflLeagueData(league, cookie),
          fetchOwners: (leagueData) => fetchMflOwnerNames(league, cookie, leagueData),
          franchiseNames: mflFranchiseNames,
          franchiseDivisions: mflFranchiseDivisions,
        });
        mflLeagueData = resolved.leagueData;
        if (mflLeagueData) mflLeagueDataById.set(league.id, mflLeagueData);
        mflFranchiseInfoById.set(league.id, resolved.info);
        if (resolved.record) leagueMeta[league.id] = resolved.record;
        metaRequestsSaved += resolved.requestsSaved;
      }
      // A finished draft-only league keeps the roster it already has, at the
      // cost of no requests at all. Built as `result` and then run through the
      // very same config-field assignment below rather than pushed directly,
      // so an Admin-tab edit (dues, payouts, nickname, rulesUrl) still reaches
      // a frozen league — those come off the config, not off the provider, and
      // silently pinning them to whatever they were when the draft ended would
      // be a much worse bug than a stale roster.
      const result = frozen
        // updatedAt deliberately carries forward untouched: it is the age of
        // this roster, and stamping it with now() would claim a read that
        // didn't happen.
        ? { ...prevEntry }
        : league.provider === 'espn'
        ? await fetchEspnLeagueRoster(league, byeWeeks)
        : league.provider === 'sleeper'
        ? await fetchSleeperLeagueRoster(league, sleeperPlayerMap, byeWeeks)
        : await fetchLeagueRoster(league, cookie, playerMap, byeWeeks, injuries, mflLeagueData);
      // Identity off the config rather than off whatever the entry already
      // carried. A no-op on the fetched path — every provider sets these three
      // to exactly this — and load-bearing on the frozen one, where the entry
      // came from the last snapshot and would otherwise keep a name the Admin
      // tab has since changed. A `type` edit un-freezes the league by itself
      // (the gate reads the config), so this can never pin a stale type.
      result.name = league.name;
      result.type = league.type;
      result.url = leagueUrl(league);
      result.tags = league.tags || [];
      result.provider = league.provider || null;
      result.rulesUrl = league.rulesUrl || null;
      result.rosterLimit = league.rosterLimit || null;
      if (league.weeklyMedianGame) result.weeklyMedianGame = true;
      result.irEligibility = league.irEligibility || null;
      result.irSalaryPercent = league.irSalaryPercent ?? null;
      // ?? rather than || — a real, deliberate $0 dues or payout must survive,
      // not collapse into null the way an empty string legitimately would for
      // the string fields above. See leagueFinancesSummary's own missing-vs-
      // zero rule in myffl.html, which this is feeding.
      result.dues = league.dues ?? null;
      result.payout1 = league.payout1 ?? null;
      result.payout2 = league.payout2 ?? null;
      result.payout3 = league.payout3 ?? null;
      result.payoutWeeklyHigh = league.payoutWeeklyHigh ?? null;
      result.payoutSeasonHigh = league.payoutSeasonHigh ?? null;
      result.startYear = league.startYear ?? null;
      result.nickname = league.nickname || null;
      result.displayName = league.displayName || null;
      result.style = league.style || null;
      result.visibility = league.visibility || null;
      // Recorded per league because it's what the next sync reads to decide
      // whether this league has already rolled over — see resolveSeason.
      result.season = league.season;
      result.scoringDetected = league.detectedScoring || null;
      leagues.push(result);
      console.log(frozen
        ? `Kept ${league.name}: ${result.players.length} players (draft finished, roster frozen since ${result.updatedAt})`
        : `Fetched ${league.name}: ${result.players.length} players`);
    } catch (err) {
      console.error(`Failed to fetch ${league.name}: ${err.message}`);
      markUnreachable(league, err);
      const prev = previousById.get(league.id);
      leagues.push({
        id: league.id,
        name: league.name,
        type: league.type,
        provider: league.provider || null,
        tags: league.tags || [],
        rulesUrl: league.rulesUrl || null,
        rosterLimit: league.rosterLimit || null,
        // Only present when true, so the other leagues carry nothing extra.
        ...(league.weeklyMedianGame ? { weeklyMedianGame: true } : {}),
        irEligibility: league.irEligibility || null,
        irSalaryPercent: league.irSalaryPercent ?? null,
        dues: league.dues ?? null,
        payout1: league.payout1 ?? null,
        payout2: league.payout2 ?? null,
        payout3: league.payout3 ?? null,
        payoutWeeklyHigh: league.payoutWeeklyHigh ?? null,
        payoutSeasonHigh: league.payoutSeasonHigh ?? null,
        startYear: league.startYear ?? null,
        nickname: league.nickname || null,
        displayName: league.displayName || null,
        style: league.style || null,
        visibility: league.visibility || null,
        leagueName: prev?.leagueName || league.name,
        franchiseId: league.franchiseId,
        teamName: prev?.teamName || league.name,
        season: league.season,
        scoringDetected: league.detectedScoring || null,
        url: prev?.url || leagueUrl(league),
        players: prev?.players || [],
        updatedAt: prev?.updatedAt || null,
        error: err.message,
      });
    }
  }

  // In memory, no requests: the report was fetched once above and the MFL
  // player map was already loaded for the roster pass.
  const detailed = attachInjuryDetail(leagues, injuries, playerMap);
  if (detailed) console.log(`Matched injury detail by name for ${detailed} non-MFL roster entries`);
  if (frozenDraftonly) {
    console.log(`Froze ${frozenDraftonly} finished draft-only roster(s), saving ${frozenDraftonly * 3} MFL requests`);
  }
  console.log(`League meta: ${metaRequestsSaved} TYPE=league request(s) answered from the cache`);

  for (const league of LEAGUES) {
    const target = leagues.find((l) => l.id === league.id);
    if (!target || !league.franchiseId) continue;
    try {
      if (unreachable.has(league.id)) throw new Error(unreachable.get(league.id));
      target.standings = league.provider === 'espn'
        ? await fetchEspnStandings(league)
        : league.provider === 'sleeper'
        ? await fetchSleeperStandings(league)
        : await fetchStandings(league, cookie, mflFranchiseInfoById.get(league.id));
      target.standingsError = null;
      console.log(`Fetched standings for ${league.name}: ${target.standings.length} teams`);
    } catch (err) {
      console.error(`Failed to fetch standings for ${league.name}: ${err.message}`);
      markUnreachable(league, err);
      const prev = previousById.get(league.id);
      target.standings = prev?.standings || [];
      target.standingsError = err.message;
    }
  }

  // Shared by every ESPN/Sleeper league's minutesRemaining/winProb below —
  // one fetch of the public NFL scoreboard covers the whole week regardless
  // of how many leagues ask, so it's pulled once here rather than once per
  // league. Failure here must not cost any league its actual score: an
  // empty map just means minutesRemaining/winProb come back as 0/undefined
  // for this run, same as the "sync degrades, never fails" rule everywhere
  // else in this file.
  let nflClocks = new Map();
  // Pure wall-clock math (isPastWeeklyRolloverCutoff), not fetched — see that
  // function's own comment for the Wednesday-7-PM-Central-Time rule.
  const pastRolloverCutoff = isPastWeeklyRolloverCutoff();
  if (LEAGUES.some((l) => l.franchiseId && (l.provider === 'espn' || l.provider === 'sleeper'))) {
    try {
      nflClocks = await fetchNflGameClocks();
    } catch (err) {
      console.error(`Failed to fetch NFL game clocks: ${err.message}`);
    }
  }

  let draftonlyScoringSkipped = 0;
  for (const league of LEAGUES) {
    const target = leagues.find((l) => l.id === league.id);
    if (!target || !league.franchiseId) continue;
    // A draft-only league runs one draft and no head-to-head schedule, so MFL
    // answers "No live scoring available yet" for every one, every sync — eight
    // wasted requests a run, ~3s. Nothing reads the result: the Scoring tab
    // excludes the type client-side and hasLiveScoring does server-side, and
    // every other reader of `scoring` skips draftonly. Skipped by TYPE and never
    // by the roster freeze (test-draftonly-freeze.mjs pins both), and standings,
    // which do move all season, are still fetched for every league. `scoring`
    // was already always null for these, so the one visible change is that
    // `scoringError` is null rather than that same message.
    if (league.type === 'draftonly') {
      target.scoring = null;
      target.scoringError = null;
      draftonlyScoringSkipped++;
      continue;
    }
    try {
      if (unreachable.has(league.id)) throw new Error(unreachable.get(league.id));
      const scoring = league.provider === 'espn'
        ? await fetchEspnScoring(league, nflClocks, undefined, pastRolloverCutoff)
        : league.provider === 'sleeper'
        ? await fetchSleeperScoring(league, nflClocks, sleeperPlayerMap, undefined, undefined, pastRolloverCutoff)
        : await fetchScoring(league, cookie, mflFranchiseInfoById.get(league.id));
      target.scoring = stripScoringPlayers(scoring);
      target.scoringError = null;
      console.log(`Fetched scoring for ${league.name}: ${target.scoring.teams.length} teams`);
    } catch (err) {
      console.error(`Failed to fetch scoring for ${league.name}: ${err.message}`);
      markUnreachable(league, err);
      const prev = previousById.get(league.id);
      target.scoring = prev?.scoring || null;
      target.scoringError = err.message;
    }
  }
  if (draftonlyScoringSkipped) {
    console.log(`Scoring: skipped ${draftonlyScoringSkipped} draft-only league(s), which have no live scoring`);
  }

  // The finished week's result per league (`weekResult`), for the page's
  // Weekly Summary card. Asked BY NUMBER, with the push's own parsers
  // (api/_lib/weeklyresults.mjs, where the reasoning lives), because each
  // provider's "current week" moves on at its own hour and MFL's takes the
  // old week's scores with it. Only inside storableResultWeek's window
  // (Tuesday 08:00 UTC to Thursday 08:00 UTC), and only once per league per
  // week: one extra request per league, once a week. Every other sync, and
  // any league that fails or has nothing to report yet, carries the
  // previous entry, so a stored result outlives the provider's rollover.
  const resultSeason = nflSeasonPhase(new Date()).season;
  const resultWeek = storableResultWeek(new Date(), nflKickoffUtc(resultSeason));
  let weekResultsStored = 0;
  for (const league of LEAGUES) {
    const target = leagues.find((l) => l.id === league.id);
    if (!target) continue;
    const previous = previousById.get(league.id)?.weekResult ?? null;
    target.weekResult = league.type === 'draftonly' ? null : carriedWeekResult(previous);
    if (league.type === 'draftonly' || !league.franchiseId || resultWeek == null) continue;
    if (!needsWeekResult(previous, resultSeason, resultWeek) || unreachable.has(league.id)) continue;
    try {
      let matchups;
      if (league.provider === 'espn') {
        matchups = espnWeekMatchups(await espnGet(league, `view=mScoreboard&view=mTeam&scoringPeriodId=${resultWeek}`), resultWeek);
      } else if (league.provider === 'sleeper') {
        matchups = sleeperWeekMatchups(await fetchSleeperWeekMatchups(league, resultWeek));
      } else {
        matchups = mflWeekMatchups(await mflGet(`/export?TYPE=weeklyResults&L=${league.id}&W=${resultWeek}&JSON=1`, cookie, seasonOf(league)));
      }
      const median = league.weeklyMedianGame ? medianResult(matchups, league.franchiseId) : null;
      const entry = weekResultEntry(resultSeason, resultWeek, myResult(matchups, league.franchiseId), median);
      if (entry) {
        target.weekResult = entry;
        weekResultsStored++;
      }
    } catch (err) {
      console.error(`Failed to read week ${resultWeek} result for ${league.name}: ${err.message}`);
    }
  }
  if (resultWeek != null) console.log(`Week ${resultWeek} results: stored ${weekResultsStored} new`);

  // fetchMflLineup needs the actual current NFL week (see its own comment) —
  // resolved once here, off Sleeper's public unauthenticated /state/nfl, the
  // same provider-agnostic source api/live-scoring.js already trusts for
  // this. Only fetched when an MFL lineupPilot league actually needs it;
  // Sleeper/ESPN resolve their own week from their own APIs.
  let nflWeek = null;
  if (LEAGUES.some((l) => l.lineupPilot && (!l.provider || l.provider === 'mfl'))) {
    try {
      nflWeek = await currentNflWeek();
    } catch (err) {
      console.error(`Failed to fetch current NFL week: ${err.message}`);
    }
  }

  // Pilot: current-week starters/bench, only for leagues flagged
  // lineupPilot in config/leagues.json. See fetchMflLineup's comment for why
  // this can't affect any other league's data. Sleeper and ESPN leagues get
  // the same read-only starters fetch (fetchSleeperLineup / fetchEspnLineup)
  // — myffl.html renders it without a Submit control for those, since
  // neither provider is on submit-lineup.js's write allowlist.
  for (const league of LEAGUES) {
    if (!league.lineupPilot || (league.provider && league.provider !== 'mfl' && league.provider !== 'sleeper' && league.provider !== 'espn')) continue;
    const target = leagues.find((l) => l.id === league.id);
    if (!target || !league.franchiseId) continue;
    try {
      if (unreachable.has(league.id)) throw new Error(unreachable.get(league.id));
      const { week, starterIds } = league.provider === 'sleeper'
        ? await fetchSleeperLineup(league)
        : league.provider === 'espn'
        ? await fetchEspnLineup(league)
        : await fetchMflLineup(league, cookie, nflWeek);
      target.lineupWeek = week;
      target.starters = starterIds;
      target.lineupError = null;
      console.log(`Fetched lineup for ${league.name}: ${starterIds.length} starters`);
    } catch (err) {
      console.error(`Failed to fetch lineup for ${league.name}: ${err.message}`);
      markUnreachable(league, err);
      target.starters = null;
      target.lineupError = err.message;
    }
  }

  // Who is rostered by anyone in each league — the input to each league's
  // `available` list, and so to the Top Available card.
  //
  // Deliberately the last thing fetched, and deliberately per-league
  // best-effort. The league-wide MFL export is a much heavier response than
  // the FRANCHISE-scoped one, and the first sync that folded it into the
  // roster pass spent enough of the rate limit that three scoring fetches and
  // a lineup fetch behind it came back 429. Nothing was lost — they fell back
  // to the previous sync — but the ordering was backwards: this is the least
  // important thing here, so it goes after everything that matters more and
  // it is the thing that gives way under a rate limit.
  //
  // Sleeper is skipped because fetchSleeperLeagueRoster already collected it
  // from rosters it had in hand, at no extra request — which is also why
  // Sleeper isn't subject to the once-a-day rule below. Free is free.
  //
  // Two separate cadences here, and the order between them is the point.
  //
  // The *wire* is re-read once a day. Even last, that read is expensive —
  // sixteen heavy MFL exports, four of which came back 429 on the run that
  // proved it — and a free agent pool doesn't move meaningfully in four hours,
  // so five runs in six skip it and cost what the sync cost before any of this
  // existed.
  //
  // The *draft check* runs every sync, ahead of that rule. It used to sit
  // behind it, which left a real hole: a league that started drafting just
  // after its daily read went on serving a stale pre-draft wire for up to
  // twenty hours, and the only reason it ever got noticed was a manual
  // refresh. Moving it in front closes that to four hours — and costs nothing
  // in the steady state, because a finished draft never unfinishes, so
  // draftIsSettled skips every league already seen complete this season. In
  // August that's one request a sync for the league actually drafting; by
  // October it's none at all.
  let refreshed = 0;
  let carried = 0;
  let drafting = 0;
  let settled = 0;
  for (const league of LEAGUES) {
    const target = leagues.find((l) => l.id === league.id);
    if (!target || !league.franchiseId || target.error || unreachable.has(league.id)) continue;
    // Sleeper arrives with both its rostered names and its draft status
    // already attached, at no extra request.
    if (league.provider === 'sleeper' || target.rosteredNames) continue;

    const prev = previousById.get(league.id);

    // Mid-draft, every unpicked player reads as a free agent — true at the
    // instant it was read and useless, since they aren't claimable off a
    // wire, they're about to be drafted by somebody. Before a draft it's the
    // same picture with nothing picked yet: a draft board, not a wire. So any
    // unfinished draft takes the league out until it's done.
    //
    // ESPN is exempt: its own draft state is unverified from here, and its
    // leagues have no rosters to read anyway.
    if (league.provider !== 'espn') {
      if (draftIsSettled(prev, target.season, forceAvailability)) {
        // Sticky, so the answer survives into the next sync's `prev` and this
        // league stays free to check forever after.
        target.draftInProgress = false;
        settled++;
      } else {
        try {
          const status = await fetchMflDraftStatus(league, cookie);
          // Only a definite "not finished" hides a league. A league with no
          // draft data at all keeps its wire rather than vanishing on a guess,
          // and stays unsettled so the next sync asks again.
          if (status && !status.complete) {
            target.draftInProgress = true;
            drafting++;
            console.log(`${league.name}: draft in progress (${status.made} of ${status.made + status.unmade} picks made) — skipping free agents`);
            continue;
          }
          if (status) target.draftInProgress = false;
        } catch (err) {
          console.error(`Failed to read draft status for ${league.name}: ${err.message}`);
          // Degrade the way everything else here does: keep what the last sync
          // concluded rather than dropping to "don't know". A 429 on this
          // request would otherwise strip a drafting league of its flag, and
          // the card would go on excluding it — its `available` is null — while
          // no longer being able to say a draft is why. Which is precisely what
          // happened on the first run of this ordering.
          //
          // Safe in all three directions: a carried-forward `false` was already
          // true and stays true (a finished draft never unfinishes), `true`
          // keeps the league both flagged and unsettled so the next sync asks
          // again, and an absent value stays absent and is asked again too.
          target.draftInProgress = prev?.draftInProgress;
          if (target.draftInProgress === true) {
            drafting++;
            console.log(`${league.name}: draft status unavailable, still assumed drafting — skipping free agents`);
            continue;
          }
        }
      }
    }

    // Only now the daily rule for the wire itself. A league whose draft just
    // finished lands here with `available: null` — cleared while it was
    // drafting — so it is never "fresh" and gets re-read on this very sync
    // rather than waiting for the next daily one.
    if (availabilityIsFresh(prev, now, forceAvailability)) {
      target.available = prev.available;
      target.availableAt = prev.availableAt;
      carried++;
      continue;
    }

    try {
      const read = league.provider === 'espn'
        ? await fetchEspnRosteredNames(league)
        : await fetchMflRosteredNames(league, cookie, playerMap);
      // One response, two consumers: the flat names feed availability, the
      // per-franchise grouping feeds the power score. Splitting them here
      // rather than returning two shapes keeps the call sites honest about
      // it being a single read.
      target.rosteredNames = read?.names ?? null;
      target.rosterFranchises = read?.franchises ?? null;
      refreshed++;
    } catch (err) {
      console.error(`Failed to fetch league-wide rosters for ${league.name}: ${err.message}`);
      target.rosteredNames = null;
      target.rosterFranchises = null;
    }
  }
  console.log(`Free agents: re-read ${refreshed} league(s), kept ${carried} from the last daily read, skipped ${drafting} mid-draft`);
  console.log(`Draft status: asked about ${LEAGUES.length - settled} league(s), ${settled} already settled this season`);

  // The Playoffs tab: projected picture in season, real brackets once they are
  // seeded. After the wire because it is the largest MFL read here when it is
  // due (every bracket of every league, ~35 requests) and the least urgent;
  // playoffsAreFresh keeps it to about once a day. A failed read keeps the last
  // one, and a 429 ends the pass for this run rather than digging in. Paced
  // slower than the rest of the sync: at the usual interval these requests, on
  // top of everything above, ran into the limit halfway through the leagues.
  setMflRequestInterval(PLAYOFFS_REQUEST_INTERVAL_MS);
  let playoffsRead = 0;
  let playoffsLimited = false;
  for (const league of LEAGUES) {
    const target = leagues.find((l) => l.id === league.id);
    if (!target || !league.franchiseId || league.type === 'draftonly') continue;
    const prev = previousById.get(league.id)?.playoffs ?? null;
    target.playoffs = String(prev?.season) === String(league.season) ? prev : null;
    const isMfl = !league.provider || league.provider === 'mfl';
    const through = lastFinishedWeek(now, nflKickoffUtc(Number(league.season)));
    if (unreachable.has(league.id) || playoffsAreFresh(target.playoffs, league.season, through, now)) continue;
    if (isMfl && (playoffsLimited || !mflLeagueDataById.has(league.id))) continue;
    try {
      target.playoffs = await fetchLeaguePlayoffs(league, {
        through,
        now,
        prev: target.playoffs,
        leagueData: mflLeagueDataById.get(league.id),
        reads: {
          mfl: (type, params, year = seasonOf(league)) => mflGet(`/export?TYPE=${type}&L=${league.historyLeagueIds?.[year] || league.id}${params}&JSON=1`, cookie, year),
          espn: () => espnGet(league, 'view=mTeam&view=mSettings&view=mMatchupScore'),
        },
      });
      playoffsRead++;
    } catch (err) {
      console.error(`Failed to read playoffs for ${league.name}: ${err.message}`);
      markUnreachable(league, err);
      if (isMfl && err.status === 429) playoffsLimited = true;
    }
  }
  setMflRequestInterval(MFL_REQUEST_INTERVAL_MS);
  console.log(`Playoffs: re-read ${playoffsRead} league(s)`);

  // FantasyPros consensus rankings, layered over whatever rosters we managed
  // to fetch above. Skipped entirely without an API key so the sync behaves
  // exactly as it did before this existed, and never allowed to fail the run
  // — every league keeps its roster whether or not rankings came through.
  let rankingPools = {};
  // Which ranking type the Depth Charts tab's extra per-position pools were
  // fetched under (see below) — null when there's no key to fetch them
  // with at all, which the page reads as "no ECR column available".
  let depthChartEcrType = null;
  if (!fpApiKey) {
    console.log('Skipping FantasyPros rankings: FANTASYPROS_API_KEY not set');
  } else {
    // The NFL season year, not the calendar year: between New Year and the
    // Super Bowl those differ, and that is exactly the stretch where the
    // automatic ranking set is ROS — asking FantasyPros for next season's
    // rest-of-season list comes back empty. An explicit MFL_YEAR still wins,
    // as it does everywhere. Note this is the league-independent target: a
    // league still trailing on last season gets current rankings, which is
    // right, since the rankings describe the players, not the league.
    const season = process.env.MFL_YEAR || String(targetSeason);
    console.log(`FantasyPros — ${season} season, ${phase.inSeason ? 'in season' : 'offseason'}`);
    try {
      const result = await attachRankings(leagues, LEAGUES, { apiKey: fpApiKey, season, now });
      for (const line of result.summary) console.log(`FantasyPros — ${line}`);
      rankingPools = result.pools;
      for (const [key, pool] of Object.entries(rankingPools)) {
        console.log(`FantasyPros — pool ${key}: ${pool.players.length} players`);
      }
    } catch (err) {
      console.error(`Failed to attach FantasyPros rankings: ${err.message}`);
    }

    // This week's ECR, beside (never replacing) the ROS `ecr` above: the
    // Game-Time Watchlist ranks replacement suggestions on it.
    try {
      for (const line of await attachWeeklyRankings(leagues, LEAGUES, { apiKey: fpApiKey, season, now })) {
        console.log(`FantasyPros — ${line}`);
      }
    } catch (err) {
      console.error(`Failed to attach FantasyPros weekly rankings: ${err.message}`);
    }

    // Four more ranking pools, one per position, for the Depth Charts tab's
    // ECR column — deliberately NOT reused from the ALL-position pools
    // above. probe-fantasypros-ecr-depth.yml found position=ALL is a
    // shallower COMBINED list, not the union of each position's own list
    // (518 total vs. 734 querying QB/RB/WR/TE separately), so the ALL pools
    // above under-cover any single position relative to querying it
    // directly. A depth chart's deepest position group tops out around 14
    // players; a direct per-position query runs 93-255 deep, comfortably
    // covering every real depth-chart slot with room to spare.
    //
    // No league-specific type/scoring choice here — this isn't tied to any
    // one league. `redraft` is a synthetic league object purely to make
    // automaticRankingType pick ROS in season and DRAFT (never DYNASTY)
    // out of season, which is the broadly useful default for a whole-league
    // browsing feature; league.rankingType overrides don't apply since
    // there's no real league here to have one. Written onto depthCharts
    // itself (ecrRankingType) so the page can build the pool key without a
    // third copy of this same seasonal rule.
    depthChartEcrType = automaticRankingType({ type: 'redraft' }, now);
    // Also collected here: the same per-position responses' full index (not
    // just the truncated pool list), reused below as a fallback for any
    // rostered player attachRankings' ALL-list join above left with no ecr
    // at all — see that fallback's own comment for why this under-coverage
    // means a real, rostered, FantasyPros-linkable player (confirmed live:
    // Drew Allar, a QB ranked 54th at his position, and rookie WRs like
    // Jayden Higgins) can otherwise go unlinked despite FantasyPros ranking
    // him and publishing his page.
    const positionEcrIndex = new Map();
    try {
      const provider = createRankingsProvider(fpApiKey, season);
      for (const posKey of DEPTH_CHART_POSITIONS) {
        const position = posKey.toUpperCase();
        const key = rankingPoolKey({ type: depthChartEcrType, scoring: 'PPR', position });
        const set = await provider.getRankings(depthChartEcrType, 'PPR', position);
        positionEcrIndex.set(position, set?.index || null);
        if (rankingPools[key]) continue; // already covered (e.g. a superflex OP pool won't collide, but don't overwrite either way)
        if (set?.list?.length > 0) {
          rankingPools[key] = {
            type: depthChartEcrType,
            scoring: 'PPR',
            position,
            lastUpdated: set.lastUpdated ?? null,
            players: set.list,
          };
          console.log(`FantasyPros — pool ${key}: ${set.list.length} players (Depth Charts ECR)`);
        }
      }
    } catch (err) {
      console.error(`Failed to fetch per-position ranking pools for Depth Charts: ${err.message}`);
    }

    // A Sleeper player listed only under a defensive position (a two-way
    // player) takes the skill position FantasyPros ranks him at, so no
    // defensive position reaches the snapshot (sleeperFantasyPosition).
    // Runs before the per-position fallback below, which keys on position.
    for (const league of leagues) {
      if (league.provider !== 'sleeper') continue;
      for (const player of league.players || []) {
        if (SLEEPER_OFFENSIVE_POSITIONS.includes(player.position) || !player.ecr) continue;
        const fixed = positionFromPosRank(player.ecr.posRank);
        if (fixed) player.position = fixed;
      }
    }

    // See applyPositionEcrFallback's own comment for why this exists.
    const positionFallbackMatched = applyPositionEcrFallback(leagues, positionEcrIndex);
    if (positionFallbackMatched > 0) {
      console.log(`FantasyPros — per-position fallback matched ${positionFallbackMatched} player(s) the ALL-list join missed`);
    }

    // Sleepers: a second, independent FantasyPros list layered on the same
    // way — non-fatal, one fetch for the whole sync (see attachSleepers).
    try {
      const sleeperResult = await attachSleepers(leagues, { apiKey: fpApiKey, season });
      console.log(`FantasyPros — sleepers: ${sleeperResult.matched} roster spots matched against ${sleeperResult.total} listed`);
    } catch (err) {
      console.error(`Failed to attach FantasyPros sleepers: ${err.message}`);
    }

    // Power ranks: every franchise in a league graded by its best legal
    // starting lineup under FantasyPros' season projections — homegrown,
    // because probe-fantasypros-power-rank.yml established the partner API
    // has nothing team-shaped to ask for. Computed only for leagues whose
    // league-wide rosters were read *this run*, so it rides the same
    // once-a-day cadence (and the same mid-draft skip) as availability:
    // Sleeper refreshes every sync because its rosters arrive free, MFL and
    // ESPN once a day. Everyone else carries forward in the cleanup loop
    // below, exactly like `available`. Four projection GETs a sync, shared
    // across all eighteen leagues, and never allowed to fail the run.
    try {
      // In season, ros:true asks FantasyPros for its own rest-of-season
      // total per player instead of the frozen preseason (week=0) one —
      // confirmed live 2026-09-16, see the history comment on
      // fetchProjections in fantasypros.mjs. Off season, week=0 (the
      // default when `ros` is omitted) is exactly what's wanted: the
      // preseason/draft-prep list, matching automaticRankingType's own
      // offseason behavior. The sync is the side that decides which phase
      // applies, the page only describes it, same division as the ranking
      // calendar.
      //
      // Projections are the preferred basis and are not always there:
      // FantasyPros publishes them per season, so from the Super Bowl until
      // the next season's list goes up there is nothing to ask for and every
      // position comes back empty. That is an ordinary state of the year
      // rather than a failure, so it falls back to the ranking pools this
      // sync already fetched (see buildEcrIndex) instead of leaving the card
      // to carry January's ranks through to July.
      let projections = null;
      // Only meaningful when projections stays null: which of the two things
      // that both look like "no players came back" actually happened. The
      // season not being up yet is an ordinary offseason state that lasts
      // months; FantasyPros rate-limiting this run's projections calls is a
      // transient failure that should clear on its own next sync. The page
      // needs to say different things about each rather than one banner
      // wording standing in for both.
      let projectionsUnavailable = null;
      // Started at the top of main() — see projectionsRead there.
      const projectionsResult = await projectionsRead;
      if (projectionsResult.error) {
        const err = projectionsResult.error;
        projectionsUnavailable = err.projectionsNotPublished ? 'not_published' : 'fetch_failed';
        console.log(`FantasyPros — projections unavailable (${err.message}); power ranks fall back to consensus rankings`);
      } else {
        projections = projectionsResult.value;
      }

      // One ECR index per distinct ranking pool rather than per league, the
      // same sharing rankingPoolKey already buys the pools themselves — a
      // dozen leagues typically draw on two or three lists.
      const ecrIndexByPool = new Map();
      const ecrIndexFor = (league) => {
        if (!league.rankings) return null;
        const key = rankingPoolKey(league.rankings);
        if (!ecrIndexByPool.has(key)) {
          ecrIndexByPool.set(key, buildEcrIndex(rankingPools[key], { season, inSeason: phase.inSeason }));
        }
        return ecrIndexByPool.get(key);
      };

      // computeLeaguePower computes `starters` and `bench` for every
      // franchise in the league — ranking ours needs the same greedy fill
      // run for everyone else regardless — but only ours is ever shown on
      // the page (Power Rankings prints one row per league we hold a team
      // in, never a full-league breakdown). Shipping every franchise's
      // roster detail would be N times the bytes for information nobody
      // reads; this strips both back to just the matching franchise right
      // before the sync writes its output.
      function keepMyStarters(teams, myFranchiseId) {
        return teams.map((t) => {
          if (String(t.franchiseId) !== String(myFranchiseId)) {
            const { starters, bench, ...rest } = t;
            return rest;
          }
          return t;
        });
      }

      const configById = new Map(LEAGUES.map((l) => [l.id, l]));
      let powered = 0;
      let skipped = 0;
      const byBasis = { projections: 0, ecr: 0 };
      for (const league of leagues) {
        if (league.draftInProgress) continue; // cleared below, like available
        if (!Array.isArray(league.rosterFranchises) || league.rosterFranchises.length === 0) continue;
        const config = configById.get(league.id);
        if (!config) continue;
        // ESPN's real slot counts are unprobed; the platform-default shape
        // is uniform across the league's franchises, which is the property
        // the ordinal needs. MFL/Sleeper leagues that yielded no parseable
        // slots are skipped rather than guessed at.
        const slots = league.lineupSlots
          || (config.provider === 'espn' ? DEFAULT_POWER_SLOTS : null);
        if (!slots) continue;
        // Both bases, every run, because they answer different questions and
        // the card shows them side by side. Projections value a roster by the
        // points it should score; rankings value it by where consensus places
        // its players, which in a dynasty league is a bet on the next several
        // years rather than this one. A team can lead one and trail the other,
        // and that gap is the contender-versus-rebuilder signal the pair
        // exists to show.
        //
        // Computing both costs nothing extra at the provider: the projections
        // were fetched once for the whole sync, the pools were already fetched
        // for Top Available, and what remains is arithmetic over a few dozen
        // names. Either may come back null on its own — see the guard in
        // computeLeaguePower — and the page renders that side as TBD rather
        // than dropping the league.
        const common = {
          franchises: league.rosterFranchises,
          slots,
          // The same resolution the ECR column uses: explicit config wins,
          // then the detected format, PPR as the last resort.
          scoring: rankingSpecForLeague(config, now).scoring,
          joinById: (config.provider || 'mfl') === 'mfl',
          computedAt: now.toISOString(),
        };
        const projPower = projections ? computeLeaguePower({ ...common, values: projections }) : null;
        const ecrValues = ecrIndexFor(league);
        const ecrPower = ecrValues ? computeLeaguePower({ ...common, values: ecrValues }) : null;

        // Only when *neither* basis produced anything is there nothing to
        // say. Skipping leaves the previous sync's ranks in place via the
        // carry-forward below, and says so out loud.
        if (!projPower && !ecrPower) {
          console.error(`${league.name}: power ranks skipped — no franchise seated a player on either basis (join or slot shape broken?)`);
          skipped++;
          continue;
        }
        league.power = {
          computedAt: now.toISOString(),
          scoring: common.scoring,
          // Per basis rather than merged: each carries its own provenance, and
          // each ranks the same franchises independently.
          projections: projPower ? { source: projPower.source, teams: keepMyStarters(projPower.teams, league.franchiseId) } : null,
          ecr: ecrPower ? { source: ecrPower.source, teams: keepMyStarters(ecrPower.teams, league.franchiseId) } : null,
          // Why the projections basis is missing, when it is — carried onto
          // every league this run touches the projections fetch for, since
          // that fetch is one shared call for the whole sync. Null once
          // projPower exists; there is nothing to explain on a row that has
          // its data.
          projectionsUnavailable: projPower ? null : projectionsUnavailable,
        };
        powered++;
        if (projPower) byBasis.projections++;
        if (ecrPower) byBasis.ecr++;
      }
      console.log(
        `FantasyPros — power ranks computed for ${powered} league(s) `
        + `(${byBasis.projections} with projections, ${byBasis.ecr} with consensus rankings)`
        + `${skipped > 0 ? `, skipped ${skipped} with no usable join` : ''}`
      );
    } catch (err) {
      console.error(`Failed to compute power ranks: ${err.message}`);
    }
  }

  // NFL team depth charts (starter/backup ordering), from ESPN's public site
  // API — a completely separate, no-key host from everything above, so this
  // runs regardless of whether FANTASYPROS_API_KEY is set. NFL-wide rather
  // than per-league: fetched once for the whole sync. See
  // scripts/lib/espn-depth-chart.mjs for how the undocumented shape is
  // parsed, and probe-espn-depth-chart*.mjs for what confirmed it.
  //
  // Never allowed to fail the run, same as every other enrichment here —
  // and never allowed to compete with MFL's rate limit either, since it
  // doesn't touch MFL at all.
  //
  // These four NFL feeds were started at the top of main() and run underneath
  // the MFL passes; this only collects them, in the original order, so the log
  // and the carry-forward below read the same as when they were fetched here.
  let depthCharts = null;
  const depthChartsResult = await depthChartsRead;
  if (depthChartsResult.error) {
    console.error(`Failed to fetch depth charts: ${depthChartsResult.error.message}`);
  } else {
    depthCharts = depthChartsResult.value;
    console.log(
      `Depth charts — ${Object.keys(depthCharts.teams).length}/${depthCharts.teamCount} team(s)`
      + `${depthCharts.failureCount > 0 ? `, ${depthCharts.failureCount} failed` : ''}`
    );
  }

  // NFL standings for the NFL tab's Standings card — same public ESPN host
  // and same never-fail posture as the depth charts above, one request.
  // See scripts/lib/espn-standings.mjs.
  let nflStandings = null;
  const nflStandingsResult = await nflStandingsRead;
  if (nflStandingsResult.error) {
    console.error(`Failed to fetch NFL standings: ${nflStandingsResult.error.message}`);
  } else {
    nflStandings = nflStandingsResult.value;
    console.log(`NFL standings — ${Object.keys(nflStandings.teams).length} team(s)`);
  }

  // Season schedule for the NFL tab's Schedules card — same public ESPN
  // host and never-fail posture, 18 sequential scoreboard requests (one per
  // week). See scripts/lib/espn-schedules.mjs.
  let nflSchedules = null;
  const nflSchedulesResult = await nflSchedulesRead;
  if (nflSchedulesResult.error) {
    console.error(`Failed to fetch NFL schedules: ${nflSchedulesResult.error.message}`);
  } else {
    nflSchedules = nflSchedulesResult.value;
    console.log(`NFL schedules — ${Object.keys(nflSchedules.teams).length} team(s)`);
  }

  let nflPreseason = null;
  const nflPreseasonResult = await nflPreseasonRead;
  if (nflPreseasonResult.error) {
    console.error(`Failed to fetch NFL preseason: ${nflPreseasonResult.error.message}`);
  } else {
    nflPreseason = nflPreseasonResult.value;
    console.log(`NFL preseason — ${Object.values(nflPreseason.teams).reduce((n, g) => n + g.length, 0)} game(s)`);
  }

  // NFL power rankings (ESPN's FPI) for the NFL tab's Power Index card —
  // same public ESPN host family and same never-fail posture, one request.
  // See scripts/lib/espn-fpi.mjs.
  let nflPowerRankings = null;
  const nflPowerRankingsResult = await nflPowerRankingsRead;
  if (nflPowerRankingsResult.error) {
    console.error(`Failed to fetch NFL power rankings: ${nflPowerRankingsResult.error.message}`);
  } else {
    nflPowerRankings = nflPowerRankingsResult.value;
    console.log(`NFL power rankings — ${Object.keys(nflPowerRankings.teams).length} team(s)`);
  }

  // Degrade the same way everything else here does: a league that couldn't be
  // read keeps the availability it last had, and a run with no rankings at all
  // keeps the previous pools rather than emptying the two cards that need
  // them. Both are stale, but stale beats blank for a list of free agents that
  // barely moves between syncs.
  //
  // `availableAt` is stamped only on a list actually rebuilt this run, since
  // it is what the once-a-day rule reads next time — carrying a list forward
  // must never look like a fresh read of it, or the daily read would never
  // come due again.
  //
  // One consequence of carrying the names forward rather than the rosters they
  // were derived from: they were filtered against yesterday's ranking pool,
  // and today's differs a little. A carried-forward name that has since fallen
  // out of the pool simply doesn't render (computeTopAvailable looks each one
  // back up), and a player who newly entered it won't appear as available
  // until the next daily read. Both are a one-day lag on a slow-moving list,
  // and the alternative — persisting every league's full rostered-name list so
  // it could be re-filtered — is the ~150KB this design exists to avoid.
  for (const league of leagues) {
    const readThisRun = Array.isArray(league.rosteredNames);
    delete league.rosteredNames;
    // Working fields for the power score, spent in the same run: the
    // per-franchise rosters and slot shapes never reach data/rosters.json —
    // only the computed `power` object does, a few hundred bytes per league
    // against the ~150KB the raw rosters would cost.
    delete league.rosterFranchises;
    delete league.lineupSlots;
    const prev = previousById.get(league.id);
    if (league.draftInProgress) {
      // Explicitly cleared, not merely left unset: the carry-forward below
      // would otherwise restore the wire this league had *before* its draft
      // started, which is the most misleading version of all — a list of
      // players who are being taken as you read it.
      //
      // Nulling it also puts the league back on the every-sync retry path
      // (availabilityIsFresh needs an array), so a finished draft is picked
      // up within four hours rather than at the next daily read.
      league.available = null;
      league.availableAt = null;
      league.weeklyFreeAgents = null;
      // A half-drafted league's power rank is a ranking of who drafted
      // earliest, so it goes the way the wire does.
      league.power = null;
    } else if (readThisRun && league.available != null) {
      league.availableAt = now.toISOString();
    } else if (league.available == null) {
      league.available = prev?.available ?? null;
      league.availableAt = prev?.availableAt ?? null;
    }
    // This week's free agents (attachWeeklyRankings) ride the same daily
    // roster read and are carried forward the same way. They carry their own
    // week, so a carried list for last week is ignored by the page.
    if (!league.draftInProgress && league.weeklyFreeAgents === undefined) {
      league.weeklyFreeAgents = prev?.weeklyFreeAgents ?? null;
    }
    // Carried forward on the runs that skip the daily roster read, exactly
    // like `available` — a power object computed this run was assigned above
    // and stays.
    if (!league.draftInProgress && league.power == null) {
      league.power = prev?.power ?? null;
    }
  }
  if (Object.keys(rankingPools).length === 0 && previous?.rankingPools) {
    rankingPools = previous.rankingPools;
  }
  // A team-level failure inside fetchAllDepthCharts already degrades on its
  // own (that team just carries no entry); this is only for the whole pass
  // throwing (e.g. the team-list fetch itself failing), which would
  // otherwise write depthCharts: null and blank the tab for one bad sync.
  // The previous copy lives in data/depth-charts.json; a snapshot from before
  // the split still carries it inline, which is the fallback.
  if (!depthCharts) {
    const previousDepthCharts = await readFile(DEPTH_CHARTS_PATH, 'utf8').then(JSON.parse).catch(() => null);
    depthCharts = previousDepthCharts?.teams ? previousDepthCharts : (previous?.depthCharts ?? null);
  }
  if (!nflStandings && previous?.nflStandings) {
    nflStandings = previous.nflStandings;
  }
  if (!nflSchedules && previous?.nflSchedules) {
    nflSchedules = previous.nflSchedules;
  }
  if (!nflPreseason && previous?.nflPreseason) {
    nflPreseason = previous.nflPreseason;
  }
  if (!nflPowerRankings && previous?.nflPowerRankings) {
    nflPowerRankings = previous.nflPowerRankings;
  }
  // Carried alongside depthCharts specifically when THIS run had no key to
  // fetch fresh per-position pools with — matches whichever pools actually
  // ended up in rankingPools (either fresh above, or carried forward too).
  if (!depthChartEcrType && previous?.depthChartEcrType) {
    depthChartEcrType = previous.depthChartEcrType;
  }

  // Last, deliberately — this is bonus historical data for the History tab,
  // never allowed to compete with the season-critical fetches above for
  // MFL's rate limit. See backfillLeagueHistory's own comment for the
  // budget/backfill shape.
  try {
    await backfillLeagueHistory(leagues, previousById, cookie, { throttle: true, now, skipLeagueIds: new Set(unreachable.keys()) });
  } catch (err) {
    console.error(`History backfill failed: ${err.message}`);
  }

  const output = {
    generatedAt: new Date().toISOString(),
    // The season being aimed at. Individual leagues can legitimately trail it
    // during the rollover window, so each carries its own `season` too.
    year: String(targetSeason),
    // The ranking lists themselves, deep enough for the Top Players and Top
    // Available cards. Shared across leagues rather than repeated on each,
    // since a dozen leagues typically draw on the same two or three lists —
    // see rankingPoolKey, which is how a league finds its own.
    rankingPools,
    // The Depth Charts card's ECR list type. The depth charts themselves are
    // in data/depth-charts.json (DEPTH_CHARTS_PATH); this stays here because
    // it names a list in rankingPools. Null exactly when there is no ECR
    // column to offer (no FANTASYPROS_API_KEY this run and no carried-forward
    // type either).
    depthChartEcrType,
    // NFL-wide too — the NFL tab's Standings card. ~3KB.
    nflStandings,
    // And the Power Index card beside it. ~5KB.
    nflPowerRankings,
    // And the Schedules card: ~30KB raw, ~5KB gzipped.
    nflSchedules,
    // Minnesota's preseason games only, for vikings.html (a few hundred bytes).
    nflPreseason,
    leagues,
    // Extra header-toolbar links, carried through from config/leagues.json
    // verbatim — see loadLeagueConfig above and renderQuickLinks in
    // myffl.html, which appends these after every league link.
    quickLinks: QUICK_LINKS,
    // The weekly rollover cutoff (Wednesday 7 PM Central today), copied
    // from providers.mjs so the page holds its lineup alerts and Game-Time
    // Watchlist to the same moment the sync and live scoring use, without
    // a second copy of the setting — see WEEKLY_ROLLOVER_CUTOFF.
    weeklyRolloverCutoff: WEEKLY_ROLLOVER_CUTOFF,
  };

  await writeFile(OUTPUT_PATH, serializeSnapshot(output));
  // Never written as null: with no fresh read and nothing to carry forward,
  // the file on disk (if any) is left as it is.
  if (depthCharts) await writeFile(DEPTH_CHARTS_PATH, serializeDepthCharts(depthCharts));
  await writeFile(LEAGUE_META_PATH, serializeLeagueMeta(leagueMeta, LEAGUES.map((l) => l.id)));
  console.log(`Wrote ${OUTPUT_PATH}`);
}

// Only sync when run directly. Without this guard, importing the module to test
// resolveSeason would kick off a full fetch against MFL — and fail immediately
// on the missing credentials, which is what CI would see.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
