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
