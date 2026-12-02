// Layer 2 of the accuracy checks: the provider's own numbers as the oracle.
// Pure logic only (no fetch, no clock); scripts/audit-providers.mjs does
// the reading and scripts/test-provider-audit.mjs pins this offline.
//
// Why rebuilding standings from weekly matchups is a real check. Each
// provider serves a team's season record in one place and the individual
// games in another, and the sync reads only the record:
//   MFL      TYPE=leagueStandings (h2hw/h2hl/h2ht/pf/pa)  vs  TYPE=weeklyResults
//   ESPN     view=mTeam team.record.overall               vs  view=mScoreboard schedule
//   Sleeper  /rosters settings.wins/fpts                  vs  /matchups/{week}
// Rebuilding W-L-T/PF/PA from the games and comparing it to the record
// tests our parsing of both against something we didn't compute ourselves.
// It won't catch an error in the provider's own data, which is out of
// reach anyway.
//
// The weekly parsers are the ones api/_lib/weeklyresults.mjs already uses
// (mflWeekMatchups sums starters rather than trusting MFL's franchise total,
// which is exactly why mflScoreVsStarters below exists: it checks that
// choice against MFL's own `score` attribute).
//
// Severity follows lib/snapshot-checks.mjs: `error` when our fresh standings
// read disagrees with the rebuilt games (our code is wrong, or the provider
// contradicts itself); `warn` when only the committed snapshot disagrees
// (it is stale, up to 4h old) or for a diagnostic like a score mismatch.

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;

// A week counts once it can no longer change: the Tuesday 08:00 UTC after
// its games, the same line `weekResult` uses (see .claude/rules/sync.md)
// because finishedWeek alone opens during Monday night's game. Kickoff is
// the Thursday of week 1 (nflKickoffUtc), so that Tuesday is kickoff + 5
// days + 8 hours, plus a week for each week after the first.
const SETTLED_AFTER_KICKOFF_MS = 5 * DAY_MS + 8 * 60 * 60 * 1000;

export function lastSettledWeek(nowMs, kickoffMs) {
  const since = nowMs - kickoffMs - SETTLED_AFTER_KICKOFF_MS;
  if (since < 0) return 0;
  return Math.min(18, Math.floor(since / WEEK_MS) + 1);
}

// Points are rounded to two decimals by every provider's display, and a
// season's PF is a sum of up to 17 of them, so allow half a cent per week
// plus one cent for the standings row's own rounding.
export function pointsTolerance(weeks) {
  return 0.005 * weeks + 0.01;
}

const round2 = (n) => Math.round(n * 100) / 100;

// weeks: [{ week, matchups: [{ teams: [{ franchiseId, points }] }] }], with
// matchups in the weeklyresults.mjs shape. A one-team "matchup" is a bye and
// counts for nothing. A week where every team scored 0 hasn't been played
// (or the provider hasn't scored it) and is skipped rather than recorded
// as a league of 0-0 ties.
//
// median: 'average' | 'top-half' | null. A weeklyMedianGame league plays a
// second game a week off the same score. config/leagues.json defines it as
// beating the AVERAGE (which is what medianResult does); Sleeper's own
// setting is named "league median", which would be the top half. The audit
// rebuilds both and reports which one the provider's record agrees with,
// rather than assuming.
export function rebuildStandings(weeks, { median = null } = {}) {
  const table = new Map();
  const row = (id) => {
    if (!table.has(id)) table.set(id, { wins: 0, losses: 0, ties: 0, pointsFor: 0, pointsAgainst: 0, weeks: 0 });
    return table.get(id);
  };
  const decide = (r, mine, theirs) => {
    if (mine > theirs) r.wins++;
    else if (mine < theirs) r.losses++;
    else r.ties++;
  };
  let counted = 0;
  for (const { matchups } of weeks) {
    const all = matchups.flatMap((m) => m.teams);
    if (all.length === 0 || all.every((t) => t.points === 0)) continue;
    counted++;
    for (const t of all) {
      const r = row(t.franchiseId);
      r.pointsFor += t.points;
      r.weeks++;
    }
    for (const m of matchups) {
      if (m.teams.length !== 2) continue;
      const [a, b] = m.teams;
      row(a.franchiseId).pointsAgainst += b.points;
      row(b.franchiseId).pointsAgainst += a.points;
      decide(row(a.franchiseId), a.points, b.points);
      decide(row(b.franchiseId), b.points, a.points);
    }
    if (median === 'average') {
      const avg = all.reduce((s, t) => s + t.points, 0) / all.length;
      for (const t of all) decide(row(t.franchiseId), t.points, avg);
    } else if (median === 'top-half') {
      // Top half win, bottom half lose; a score level with the dividing line
      // on both sides of it is a tie for everyone on it.
      const sorted = all.map((t) => t.points).sort((x, y) => y - x);
      const half = Math.floor(sorted.length / 2);
      const above = sorted[half - 1];
      const below = sorted[half];
      for (const t of all) {
        const r = row(t.franchiseId);
        if (above === below && t.points === above) r.ties++;
        else if (t.points >= above) r.wins++;
        else r.losses++;
      }
    }
  }
  for (const r of table.values()) {
    r.pointsFor = round2(r.pointsFor);
    r.pointsAgainst = round2(r.pointsAgainst);
  }
  return { table, weeks: counted };
}

// Compares standings rows ({ franchiseId, teamName, wins, losses, ties,
// pointsFor, pointsAgainst }, as fetchStandings & co. return and the
// snapshot stores) against a rebuilt table. Returns findings with the given
// severity; `source` names which rows these are ("fresh standings",
// "snapshot") for the message.
export function compareStandings(leagueName, rows, rebuilt, { source, severity, check }) {
  const out = [];
  const push = (message) => out.push({ league: leagueName, check, severity, message: `${source}: ${message}` });
  const tol = pointsTolerance(rebuilt.weeks);
  const seen = new Set();
  for (const r of rows || []) {
    const id = String(r.franchiseId);
    seen.add(id);
    const g = rebuilt.table.get(id);
    const who = r.teamName && r.teamName !== id ? `${r.teamName} (${id})` : id;
    if (!g) { push(`${who} has a standings row but no games in ${rebuilt.weeks} settled week(s)`); continue; }
    const diffs = [];
    for (const k of ['wins', 'losses', 'ties']) {
      if (Number(r[k]) !== g[k]) diffs.push(`${k} ${r[k]} vs ${g[k]}`);
    }
    for (const k of ['pointsFor', 'pointsAgainst']) {
      if (Math.abs(Number(r[k]) - g[k]) > tol) diffs.push(`${k === 'pointsFor' ? 'PF' : 'PA'} ${Number(r[k]).toFixed(2)} vs ${g[k].toFixed(2)}`);
    }
    if (diffs.length) push(`${who} — standings vs games: ${diffs.join(', ')}`);
  }
  for (const id of rebuilt.table.keys()) {
    if (!seen.has(id)) push(`franchise ${id} played games but has no standings row`);
  }
  return out;
}

// True when every row matches the rebuilt table, used to pick which median
// rule a weeklyMedianGame league actually follows.
export function standingsAgree(rows, rebuilt) {
  return compareStandings('', rows, rebuilt, { source: '', severity: 'error', check: '' }).length === 0;
}

// MFL weeklyResults gives each franchise both a `score` attribute and its
// players with status starter/nonstarter. mflWeekMatchups trusts the
// starters' sum; this reports any week where MFL's own total disagrees, which
// would mean the sum misses something MFL counts (a bonus, a manual
// adjustment) or counts a player MFL doesn't.
const asList = (x) => (Array.isArray(x) ? x : x ? [x] : []);

export function mflScoreVsStarters(leagueName, week, data) {
  const out = [];
  const franchises = [
    ...asList(data?.weeklyResults?.matchup).flatMap((m) => asList(m.franchise)),
    ...asList(data?.weeklyResults?.franchise),
  ];
  for (const f of franchises) {
    if (f.score == null || f.score === '') continue;
    const starters = asList(f.player).filter((p) => p.status === 'starter');
    const sum = starters.reduce((s, p) => s + (Number(p.score) || 0), 0);
    if (Math.abs(sum - Number(f.score)) > 0.01) {
      out.push({
        league: leagueName,
        check: 'mfl.score-vs-starters',
        severity: 'warn',
        message: `Week ${week}, franchise ${f.id}: MFL score ${Number(f.score).toFixed(2)}, starters sum ${sum.toFixed(2)} (${starters.length} starters)`,
      });
    }
  }
  return out;
}
