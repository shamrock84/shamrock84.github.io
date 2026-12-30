// The Playoffs tab's data: each head-to-head league's playoff picture while the
// regular season runs, and its real brackets once the playoffs start. Pure (no
// fetch, no clock); fetchLeaguePlayoffs at the bottom takes its reads as
// arguments. Driven by scripts/test-playoffs.mjs.
//
// Everything about the providers' shapes below was read off the real APIs with
// scripts/probe-playoffs.mjs (2026-12-29, week 17, and the 2022-2025 seasons):
//
//   MFL  TYPE=playoffBrackets lists the brackets, TYPE=playoffBracket is one
//        bracket's games. A side carries `seed` where a team enters and
//        `winner_of_game` / `loser_of_game` (plus `bracket`, when the feeder
//        game is in another bracket) where it advances; `points` is "" until
//        the week is scored. MFL has no playoff odds, and no field says how
//        a league seeds, so both are worked out here.
//   ESPN hands over everything: settings.scheduleSettings (playoffTeamCount,
//        matchupPeriodCount), each team's playoffSeed, its own simulation
//        (currentSimulationResults.playoffPct, playoffClinchType), and playoff
//        games as ordinary schedule rows with a playoffTierType.
//
// A trap worth knowing: MFL's leagueStandings `pf` INCLUDES playoff weeks
// (h2hw/h2hl don't), so points that decide a seed must be summed from
// TYPE=schedule through lastRegularSeasonWeek, never read off the standings.

import { bracketFamily, pickMainBracket } from './history.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const asList = (x) => (Array.isArray(x) ? x : x ? [x] : []);
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const numOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

// The last NFL week whose games are all over (0 before week 1 ends). By the
// calendar, like finishedWeek in api/_lib/weeklyresults.mjs and for its reason:
// providers turn the week over at different hours. Same 08:00 UTC Tuesday as
// that file's storableResultWeek, but an answer on every day of the week.
export function lastFinishedWeek(now, kickoffMs) {
  const sinceFirst = now.getTime() - (kickoffMs + 5 * DAY_MS + 8 * HOUR_MS);
  if (sinceFirst < 0) return 0;
  return Math.min(18, Math.floor(sinceFirst / (7 * DAY_MS)) + 1);
}

// ---- Seeding a regular season ----------------------------------------------
//
// MFL never says how a league seeds its bracket. The rule below was fitted to
// what each league actually did, 2022-2026 (probe-playoffs.mjs with
// probe=playoff-seeding, which replays it and prints every miss):
//
//   1. Division winners take the top seeds, ahead of any better record.
//   2. The rest go by record.
//   3. A two-team tie is head-to-head (when the league's own standingsSort
//      names H2H), then points. A tie of three or more skips head-to-head; once
//      it has placed one team, the rest start over.
//   4. Deciding a division, or the order of its winners, the division record
//      comes before points, when standingsSort names DIVPCT. Wild cards never
//      use it.
//   5. Two leagues give the LAST spot to the most points among everyone left,
//      whatever their record (config `playoffPointsSpot`; nothing in the API
//      shows it).
//
// teams: [{ id, wins (a tie is half), pf, div, divWins, h2h: {oppId: net} }].
// Returns { order: every id best to worst, seeds: the first `spots` of them,
// divWinners: Set }.
export function seedTeams(teams, { spots, sort = '', pointsSpot = false }) {
  const useH2h = /\bH2H\b/.test(sort);
  const useDiv = /\bDIVPCT\b/.test(sort);

  const ranked = (pool, title) => {
    const left = [...pool];
    const out = [];
    while (left.length) {
      const top = Math.max(...left.map((t) => t.wins));
      let tied = left.filter((t) => t.wins === top);
      if (tied.length === 2 && useH2h) {
        const net = tied[0].h2h[tied[1].id] || 0;
        if (net !== 0) tied = [net > 0 ? tied[0] : tied[1]];
      }
      if (tied.length > 1 && title && useDiv) {
        const best = Math.max(...tied.map((t) => t.divWins));
        tied = tied.filter((t) => t.divWins === best);
      }
      const pick = tied.reduce((a, b) => (b.pf > a.pf ? b : a));
      out.push(pick);
      left.splice(left.indexOf(pick), 1);
    }
    return out;
  };

  const divs = new Set(teams.map((t) => t.div).filter((d) => d != null && d !== ''));
  const winners = divs.size > 1
    ? ranked([...divs].map((d) => ranked(teams.filter((t) => t.div === d), true)[0]), true)
    : [];
  const rest = ranked(teams.filter((t) => !winners.includes(t)), false);
  const order = [...winners, ...rest];
  if (pointsSpot && spots > winners.length && spots < order.length) {
    const from = order.slice(spots - 1).reduce((a, b) => (b.pf > a.pf ? b : a));
    order.splice(order.indexOf(from), 1);
    order.splice(spots - 1, 0, from);
  }
  return { order: order.map((t) => t.id), seeds: order.slice(0, spots).map((t) => t.id), divWinners: new Set(winners.map((t) => t.id)) };
}

// games: [{ week, a, b, as, bs }] (scores null while unplayed). Folds the
// played ones into seedTeams' team shape.
export function tallyGames(ids, divById, games) {
  const teams = new Map(ids.map((id) => [id, { id, wins: 0, losses: 0, ties: 0, pf: 0, div: divById.get(id) ?? null, divWins: 0, h2h: {}, scores: [] }]));
  for (const g of games) if (g.as != null && g.bs != null) addGame(teams.get(g.a), teams.get(g.b), g.as, g.bs, true);
  return [...teams.values()].map((t) => ({ ...t, pf: round2(t.pf) }));
}

// `wins` counts a tie as half, so it sorts as a winning percentage would for
// teams that have played the same number of games.
function addGame(a, b, as, bs, keepScores) {
  if (!a || !b) return;
  const r = as > bs ? 1 : as < bs ? 0 : 0.5;
  a.wins += r; b.wins += 1 - r;
  if (r === 0.5) { a.ties = (a.ties || 0) + 1; b.ties = (b.ties || 0) + 1; }
  else if (r === 1) b.losses += 1;
  else a.losses += 1;
  a.pf += as; b.pf += bs;
  a.h2h[b.id] = (a.h2h[b.id] || 0) + (r - 0.5);
  b.h2h[a.id] = (b.h2h[a.id] || 0) + (0.5 - r);
  if (a.div != null && a.div === b.div) { a.divWins += r; b.divWins += 1 - r; }
  if (keepScores) { a.scores.push(as); b.scores.push(bs); }
}

// ---- Playoff odds (MFL) ------------------------------------------------------
//
// Plays out the rest of the schedule SIM_RUNS times and counts who makes it.
// Each team scores around its own average, pulled toward the league's by
// PRIOR_GAMES games (three good weeks aren't a season), with the league's own
// week-to-week spread. It knows nothing about rosters, injuries or byes; the
// card says so. ESPN leagues use ESPN's own simulation instead.
const SIM_RUNS = 2000;
const PRIOR_GAMES = 4;

// Seeded, so two syncs over the same games write the same numbers and the
// snapshot's diff shows only what actually moved.
function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Map(id -> percent 0-100), or null before anyone has played.
export function playoffOdds(teams, games, seedOptions, runs = SIM_RUNS) {
  const all = teams.flatMap((t) => t.scores);
  if (all.length === 0) return null;
  const remaining = games.filter((g) => g.as == null || g.bs == null);
  if (remaining.length === 0) {
    const { seeds } = seedTeams(teams, seedOptions);
    return new Map(teams.map((t) => [t.id, seeds.includes(t.id) ? 100 : 0]));
  }
  const leagueMean = all.reduce((a, b) => a + b, 0) / all.length;
  const mean = new Map();
  let squares = 0;
  for (const t of teams) {
    const sum = t.scores.reduce((a, b) => a + b, 0);
    const own = t.scores.length ? sum / t.scores.length : leagueMean;
    mean.set(t.id, (sum + PRIOR_GAMES * leagueMean) / (t.scores.length + PRIOR_GAMES));
    for (const s of t.scores) squares += (s - own) ** 2;
  }
  // Until teams have a few games each, their own spread is unknown; a fifth of
  // the average score is about what these leagues run.
  const freedom = all.length - teams.length;
  const spread = freedom >= teams.length ? Math.sqrt(squares / freedom) : leagueMean / 5;

  const random = seededRandom(all.length * 7919 + remaining.length);
  const normal = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
  const made = new Map(teams.map((t) => [t.id, 0]));
  for (let i = 0; i < runs; i++) {
    const sim = new Map(teams.map((t) => [t.id, { ...t, h2h: { ...t.h2h } }]));
    for (const g of remaining) {
      addGame(sim.get(g.a), sim.get(g.b), mean.get(g.a) + spread * normal(), mean.get(g.b) + spread * normal(), false);
    }
    for (const id of seedTeams([...sim.values()], seedOptions).seeds) made.set(id, made.get(id) + 1);
  }
  return new Map([...made].map(([id, n]) => [id, round1((n / runs) * 100)]));
}

// ---- The shape the page draws ------------------------------------------------
//
// league.playoffs in data/rosters.json (renderPlayoffsCard in myffl.html):
//   { season, at, through,          when it was read, and the last finished week then
//     phase: 'projected'|'bracket',
//     spots, startWeek,
//     pointsSpot?,                  the last spot goes to points
//     formatFrom?,                  the year the bracket format was borrowed from
//     oddsFrom: 'espn'|'sim'|null,
//     teams: [{ id, seed, odds, clinch: 'in'|'out'|null, div }],   projected only
//     brackets: [{ id, name, rounds: [{ week, games }] }],         main one first
//     doneAt? }                     when every game was first seen decided
//   game: { n, a, b, won: 'a'|'b'|null }
//   side: { id, seed, pts, from: { win|lose: game n, bracket? } }  absent keys = unknown
// Team names are not repeated here; the page has them in league.standings.

const side = (fields) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v != null));

// A single-elimination bracket for n seeds: [1 v 8, 4 v 5, 2 v 7, 3 v 6], the
// top seeds sitting out round one when n isn't a power of two. Matches every
// MFL and ESPN format probed for 4, 5 and 8 teams; six-team MFL leagues differ
// on which semifinal the 3-6 winner joins, which is why MFL's own bracket is
// used whenever there is one.
export function standardRounds(n, startWeek) {
  let order = [1];
  while (order.length < n) order = order.flatMap((s) => [s, order.length * 2 + 1 - s]);
  let slots = order.map((s) => (s <= n ? { seed: s } : null));
  const rounds = [];
  let game = 0;
  while (slots.length > 1) {
    const games = [];
    const next = [];
    for (let i = 0; i < slots.length; i += 2) {
      const [a, b] = [slots[i], slots[i + 1]];
      if (!a || !b) { next.push(a || b); continue; }
      game += 1;
      games.push({ n: String(game), a, b, won: null });
      next.push({ from: { win: String(game) } });
    }
    rounds.push({ week: startWeek + rounds.length, games });
    slots = next;
  }
  return rounds;
}

// Puts projected teams into a bracket's seeded slots and drops anything real.
function projectRounds(rounds, seeds) {
  const put = (s) => (s.seed != null ? side({ id: seeds[s.seed - 1], seed: s.seed }) : side({ from: s.from }));
  return rounds.map((r) => ({ week: r.week, games: r.games.map((g) => ({ n: g.n, a: put(g.a), b: put(g.b), won: null })) }));
}

const allGames = (brackets) => brackets.flatMap((b) => b.rounds.flatMap((r) => r.games.map((g) => ({ bracket: b, week: r.week, game: g }))));

// ---- MFL ---------------------------------------------------------------------

export function parseMflBracketList(data) {
  return asList(data?.playoffBrackets?.playoffBracket).map((b) => ({
    id: String(b.id), name: b.name, bracketWinnerTitle: b.bracketWinnerTitle, teamsInvolved: b.teamsInvolved, startWeek: Number(b.startWeek),
  }));
}

// The championship bracket off the listing, picked the way the history
// backfill picks it.
export function mainMflBracket(list) {
  return pickMainBracket(list.filter((b) => bracketFamily(b.name, b.bracketWinnerTitle) === 'top'));
}

export function parseMflBracket(body) {
  const parse = (s) => side({
    id: s?.franchise_id || null,
    seed: numOrNull(s?.seed),
    pts: numOrNull(s?.points),
    from: s?.winner_of_game ? side({ win: String(s.winner_of_game), bracket: s.bracket && String(s.bracket) })
      : s?.loser_of_game ? side({ lose: String(s.loser_of_game), bracket: s.bracket && String(s.bracket) })
      : null,
  });
  return asList(body?.playoffRound)
    .map((r) => ({ week: Number(r.week), games: asList(r.playoffGame).map((g) => ({ n: String(g.game_id), a: parse(g.home), b: parse(g.away), won: null })) }))
    .sort((x, y) => x.week - y.week);
}

// Marks each finished game's winner: whoever the next game says advanced, else
// the higher score. A week still being played has no winners however lopsided,
// and a dead heat nobody has advanced from stays open.
export function markMflWinners(brackets, through) {
  const advanced = new Map();
  for (const { bracket, game } of allGames(brackets)) {
    for (const s of [game.a, game.b]) {
      const n = s.from?.win ?? s.from?.lose;
      if (n && s.id) advanced.set(`${s.from.bracket || bracket.id}:${n}:${s.from.win ? 'win' : 'lose'}`, s.id);
    }
  }
  for (const { bracket, week, game } of allGames(brackets)) {
    const { a, b } = game;
    if (week > through || !a.id || !b.id) continue;
    const winner = advanced.get(`${bracket.id}:${game.n}:win`);
    const loser = advanced.get(`${bracket.id}:${game.n}:lose`);
    if (winner === a.id || loser === b.id) game.won = 'a';
    else if (winner === b.id || loser === a.id) game.won = 'b';
    else if (a.pts != null && b.pts != null && a.pts !== b.pts) game.won = a.pts > b.pts ? 'a' : 'b';
  }
  return brackets;
}

// TYPE=schedule's regular season. A score counts only once its week is over:
// mid-week ones are partial.
export function parseMflSchedule(data, lastWeek, through) {
  const games = [];
  for (const w of asList(data?.schedule?.weeklySchedule)) {
    const week = Number(w.week);
    if (!(week <= lastWeek)) continue;
    for (const m of asList(w.matchup)) {
      const [x, y] = asList(m.franchise);
      if (!x?.id || !y?.id) continue;
      const score = (f) => (week <= through ? numOrNull(f.score) : null);
      games.push({ week, a: x.id, b: y.id, as: score(x), bs: score(y) });
    }
  }
  return games;
}

// league: the config entry. leagueData: its TYPE=league response. `get(type,
// params, year)` is one MFL export read.
async function mflPlayoffs(league, { leagueData, through, get }) {
  const info = leagueData?.league || {};
  const lastWeek = Number(info.lastRegularSeasonWeek);
  if (!lastWeek) return null;
  const listFor = async (year) => parseMflBracketList(await get('playoffBrackets', '', year));
  const roundsFor = async (b, year) => parseMflBracket((await get('playoffBracket', `&BRACKET_ID=${b.id}`, year))?.playoffBracket);

  const list = await listFor();
  const main = mainMflBracket(list);
  const mainRounds = main ? await roundsFor(main) : [];
  const seeded = mainRounds.flatMap((r) => r.games).flatMap((g) => [g.a, g.b]).filter((s) => s.seed != null);
  if (through >= lastWeek && seeded.length > 0 && seeded.every((s) => s.id)) {
    const brackets = [{ id: main.id, name: main.name, rounds: mainRounds }];
    for (const b of list) if (b.id !== main.id) brackets.push({ id: b.id, name: b.name, rounds: await roundsFor(b) });
    return { phase: 'bracket', spots: seeded.length, startWeek: mainRounds[0].week, brackets: markMflWinners(brackets, through) };
  }

  // The format, from this season's bracket if the commissioner has set it up,
  // else last season's. Never from its team ids, which mean nothing yet.
  let rounds = mainRounds;
  let format = main;
  let formatFrom;
  if (seeded.length === 0) {
    const lastYear = String(Number(league.season) - 1);
    format = mainMflBracket(await listFor(lastYear));
    rounds = format ? await roundsFor(format, lastYear) : [];
    formatFrom = lastYear;
  }
  const spots = rounds.flatMap((r) => r.games).flatMap((g) => [g.a, g.b]).filter((s) => s.seed != null).length;
  if (spots === 0) return null;

  const franchises = asList(info.franchises?.franchise);
  const divById = new Map(franchises.map((f) => [f.id, f.division === '' ? null : f.division]));
  const games = parseMflSchedule(await get('schedule', ''), lastWeek, through);
  const teams = tallyGames(franchises.map((f) => f.id), divById, games);
  const options = { spots, sort: info.standingsSort || '', pointsSpot: !!league.playoffPointsSpot };
  const odds = playoffOdds(teams, games, options);
  const { order, seeds, divWinners } = seedTeams(teams, options);
  const settled = games.length > 0 && games.every((g) => g.as != null && g.bs != null);
  return {
    phase: 'projected',
    spots,
    startWeek: rounds[0].week,
    ...(options.pointsSpot ? { pointsSpot: true } : {}),
    ...(formatFrom ? { formatFrom } : {}),
    oddsFrom: odds ? 'sim' : null,
    teams: odds ? order.map((id, i) => side({
      id, seed: i + 1, odds: odds.get(id), clinch: settled ? (i < spots ? 'in' : 'out') : null, div: divWinners.has(id) || null,
    })) : [],
    brackets: [{ id: format.id, name: format.name, rounds: projectRounds(rounds, odds ? seeds : []) }],
  };
}

// ---- ESPN --------------------------------------------------------------------

const ESPN_SIDE_LADDERS = [
  ['WINNERS_CONSOLATION_LADDER', 'Winners’ Consolation'],
  ['LOSERS_CONSOLATION_LADDER', 'Consolation Ladder'],
];

// data: view=mTeam&view=mSettings&view=mMatchupScore.
export function espnPlayoffs(data, through) {
  const sched = data?.settings?.scheduleSettings || {};
  const spots = Number(sched.playoffTeamCount);
  const lastPeriod = Number(sched.matchupPeriodCount);
  const teams = data?.teams || [];
  if (!(spots > 1) || !lastPeriod || teams.length === 0) return null;
  // A matchup period can span several NFL weeks; it is over when its last is.
  const weekOf = (period) => Math.max(...(sched.matchupPeriods?.[period]?.length ? sched.matchupPeriods[period] : [period]));
  const seedOf = new Map(teams.map((t) => [String(t.id), t.playoffSeed || null]));
  const idBySeed = [...seedOf].sort((a, b) => (a[1] ?? 99) - (b[1] ?? 99)).map(([id]) => id);
  const skeleton = standardRounds(spots, lastPeriod + 1).map((r) => ({ ...r, week: weekOf(r.week), period: r.week }));

  const tierRounds = (tier) => {
    const byPeriod = new Map();
    for (const m of data.schedule || []) {
      // A side without a team is a bye, or a pairing not made yet.
      if (m.playoffTierType !== tier || m.home?.teamId == null || m.away?.teamId == null) continue;
      if (!byPeriod.has(m.matchupPeriodId)) byPeriod.set(m.matchupPeriodId, []);
      byPeriod.get(m.matchupPeriodId).push(m);
    }
    return [...byPeriod].sort((a, b) => a[0] - b[0]).map(([period, matchups]) => ({
      period,
      week: weekOf(period),
      games: matchups.sort((a, b) => a.id - b.id).map((m) => {
        const over = weekOf(period) <= through;
        const put = (s) => side({ id: String(s.teamId), seed: seedOf.get(String(s.teamId)), pts: over ? round2(Number(s.totalPoints) || 0) : null });
        return { n: String(m.id), a: put(m.home), b: put(m.away), won: over && m.winner === 'HOME' ? 'a' : over && m.winner === 'AWAY' ? 'b' : null };
      }),
    }));
  };

  const real = tierRounds('WINNERS_BRACKET');
  if (through >= weekOf(lastPeriod) && real.length > 0) {
    // Rounds ESPN hasn't paired yet come from the skeleton. Its game numbers
    // are its own, so the real games are matched to it: round one by top seed
    // (their listed order isn't fixed), later rounds by position.
    const rounds = [];
    const realNumber = new Map();
    for (const [i, sk] of skeleton.entries()) {
      const found = real.find((r) => r.period === sk.period);
      if (found && found.games.length >= sk.games.length) {
        const top = (g) => Math.min(g.a.seed ?? 99, g.b.seed ?? 99);
        sk.games.forEach((g, j) => {
          const match = i === 0 ? found.games.find((x) => top(x) === top(g)) : found.games[j];
          if (match) realNumber.set(g.n, match.n);
        });
        rounds.push(found);
      } else {
        const put = (s) => (s.seed != null
          ? side({ id: idBySeed[s.seed - 1], seed: s.seed })
          : { from: { win: realNumber.get(s.from.win) || s.from.win } });
        rounds.push({ week: sk.week, games: sk.games.map((g) => ({ n: g.n, a: put(g.a), b: put(g.b), won: null })) });
      }
    }
    const strip = (list) => list.map(({ week, games }) => ({ week, games }));
    const brackets = [{ id: 'main', name: 'Championship', rounds: strip(rounds) }];
    for (const [tier, name] of ESPN_SIDE_LADDERS) {
      const ladder = tierRounds(tier);
      if (ladder.length) brackets.push({ id: tier.toLowerCase(), name, rounds: strip(ladder) });
    }
    return { phase: 'bracket', spots, startWeek: skeleton[0].week, brackets };
  }

  const played = teams.some((t) => (t.record?.overall?.wins || 0) + (t.record?.overall?.losses || 0) + (t.record?.overall?.ties || 0) > 0);
  const divs = new Map();
  for (const id of idBySeed) {
    const div = teams.find((t) => String(t.id) === id).divisionId;
    if (!divs.has(div)) divs.set(div, id);
  }
  const leaders = new Set(divs.size > 1 ? divs.values() : []);
  const rows = !played ? [] : idBySeed.map((id, i) => {
    const sim = teams.find((t) => String(t.id) === id).currentSimulationResults;
    const pct = numOrNull(sim?.playoffPct);
    const clinch = sim?.playoffClinchType;
    return side({
      id, seed: i + 1, odds: pct == null ? null : round1(pct * 100), div: leaders.has(id) || null,
      clinch: clinch === 'ELIMINATED' ? 'out' : ['PLAYOFFS', 'DIVISION', 'TOP_SEED'].includes(clinch) ? 'in' : null,
    });
  });
  return {
    phase: 'projected',
    spots,
    startWeek: skeleton[0].week,
    oddsFrom: rows.some((t) => t.odds != null) ? 'espn' : null,
    teams: rows,
    brackets: [{ id: 'main', name: 'Championship', rounds: projectRounds(skeleton, played ? idBySeed : []) }],
  };
}

// ---- When to read, and the read itself ----------------------------------------

export const PLAYOFFS_MAX_AGE_MS = 20 * HOUR_MS;
const SETTLED_AFTER_MS = 4 * DAY_MS;

const isDecided = (p) => p.phase === 'bracket' && allGames(p.brackets).every(({ game }) => game.won);

// Whether the previous answer still stands, so an MFL league costs no request.
// Nothing here moves between one finished week and the next, so a read is good
// for a day (availabilityIsFresh's 20 hours, for its reason) unless a week has
// ended since, or a game that should be decided isn't: MFL can post a week's
// scores hours after the calendar says it is over. Once every game has been
// decided for four days, past the stat corrections, it is never read again.
export function playoffsAreFresh(prev, season, through, now) {
  if (!prev?.at || String(prev.season) !== String(season)) return false;
  if (prev.doneAt && now.getTime() - Date.parse(prev.doneAt) > SETTLED_AFTER_MS) return true;
  const age = now.getTime() - Date.parse(prev.at);
  if (!(age >= 0 && age < PLAYOFFS_MAX_AGE_MS) || prev.through !== through) return false;
  if (prev.phase === 'projected') return true;
  return allGames(prev.brackets).every(({ week, game }) => week > through || game.won);
}

// reads: { mfl(type, params, year), espn() }. Returns the stored shape, or null
// for a league with nothing to show: draft-only (no head-to-head), Sleeper
// (never probed; no Sleeper league is configured), or no bracket on record.
export async function fetchLeaguePlayoffs(league, { through, now, prev, leagueData, reads }) {
  if (league.type === 'draftonly' || league.provider === 'sleeper') return null;
  const built = league.provider === 'espn'
    ? espnPlayoffs(await reads.espn(), through)
    : await mflPlayoffs(league, { leagueData, through, get: reads.mfl });
  if (!built) return null;
  const out = { season: String(league.season), at: now.toISOString(), through, ...built };
  if (isDecided(out)) out.doneAt = (String(prev?.season) === out.season && prev?.doneAt) || out.at;
  return out;
}
