// Consistency checks over data/rosters.json: things that must hold if the
// snapshot portrays the leagues accurately, provable from the snapshot alone.
//
// What these can and can't prove. The snapshot is built by the same
// providers.mjs code every other path uses, so re-fetching and diffing would
// only prove the code is deterministic. These checks instead look for
// internal contradictions: two numbers that come from different provider
// fields (or different code paths) and can't both be right. A league whose
// wins don't equal its losses has a misread standings row somewhere, whatever
// the provider says. What they can't catch is a value that's wrong but
// self-consistent — that needs the provider's own computed totals as an
// oracle (layer 2, a workflow audit; not built yet).
//
// Deliberately NOT here: whether a league is in a legal state (roster over
// its limit, a lineup short a position). Those are true facts about the
// league, already surfaced by the page's problems digest
// (computeLeagueProblems / lineupValidityProblems); flagging them here would
// make this report fire on accurate data.
//
// The snapshot only carries MY roster per league (players/starters), not
// every team's, and season-to-date player points, not weekly — so checks
// like "every team's score equals its starters" or "no player on two teams"
// aren't possible from it.
//
// Severity:
//   error — the snapshot contradicts itself; one of the two values is wrong.
//   warn  — likely benign (stale data, a stat correction between two reads)
//           but worth a look if it persists across syncs.
//
// THE FANTASY PLAYOFFS, week 15 on. Three checks assume every team plays every
// week, which stops being true for the MFL leagues when the playoffs start. In
// 2026 they failed every sync from the rollover to week 15 (December 17) with
// nothing wrong, so from PLAYOFFS_START_WEEK their playoff shape is a warn:
//   scoring.teams-match-standings  teams with no game aren't in the scoring
//                                  block. The count missing equals teams minus
//                                  2 x matchups.
//   scoring.me                     "0 scoring teams are marked isMe": my team
//                                  is one of those.
//   standings.points-balance       from the first standings update after week
//                                  15, points for exceed points against by about
//                                  one week of league-wide scoring: MFL seems to
//                                  add playoff points to PF but not to PA.
// Only that shape is excused. A scoring team missing from standings, my team
// present but unmarked, or PA above PF is still an error in any week.
//
// Every check is a pure function of the snapshot (plus config and `now` for
// the two that need them), pinned by scripts/test-snapshot-checks.mjs.
// scripts/check-snapshot.mjs runs them against the committed file, and the
// sync workflow's `check-snapshot` job runs that after every sync.

// Points are shipped rounded to two decimals, so a sum over N teams can drift
// by up to N half-cents from its mirror.
const CENT = 0.01;

// The first week a league's playoffs can leave teams without a game (see the
// header). No upper bound: the points imbalance stays once the season is over.
export const PLAYOFFS_START_WEEK = 15;
const inPlayoffs = (league) => num(league.scoring?.week) >= PLAYOFFS_START_WEEK;

const num = (v) => {
  if (v === null || v === undefined || v === '') return NaN;
  return typeof v === 'number' ? v : Number(v);
};
const sameId = (a, b) => a != null && b != null && String(a) === String(b);
const fmt = (n) => (Number.isFinite(n) ? n.toFixed(2) : String(n));

// Statuses fetch-rosters.mjs writes for a rostered player, across providers.
export const KNOWN_PLAYER_STATUSES = new Set(['ROSTER', 'INJURED_RESERVE', 'TAXI_SQUAD']);

// A sync runs every 4 hours (cron-job.org → api/trigger-sync.js). Twelve
// hours is three missed runs, not one slow one.
export const STALE_SNAPSHOT_MS = 12 * 60 * 60 * 1000;

function finding(league, check, severity, message) {
  return { league: league?.name ?? null, check, severity, message };
}

// --- standings ---------------------------------------------------------------

export function checkStandings(league) {
  const rows = league.standings;
  if (!Array.isArray(rows) || rows.length === 0) return [];
  const out = [];
  const push = (check, severity, message) => out.push(finding(league, check, severity, message));

  const seen = new Set();
  for (const r of rows) {
    const id = String(r.franchiseId);
    if (seen.has(id)) push('standings.duplicate-team', 'error', `Franchise ${id} appears twice in standings`);
    seen.add(id);
    for (const k of ['wins', 'losses', 'ties', 'pointsFor', 'pointsAgainst']) {
      if (!Number.isFinite(num(r[k]))) push('standings.not-numeric', 'error', `${r.teamName ?? id}: ${k} is ${JSON.stringify(r[k])}`);
    }
  }

  const me = rows.filter((r) => r.isMe);
  if (me.length !== 1) {
    push('standings.me', 'error', `${me.length} standings rows are marked isMe (expected 1)`);
  } else if (league.franchiseId != null && !sameId(me[0].franchiseId, league.franchiseId)) {
    push('standings.me', 'error', `isMe row is franchise ${me[0].franchiseId}, but the league's franchiseId is ${league.franchiseId}`);
  }

  // Head-to-head is zero-sum: every win is someone's loss, every tie is two
  // teams' tie, every point scored is someone's point against. A Sleeper
  // median league doubles the games but stays balanced (half the league
  // beats the median, half doesn't). Draft-only leagues play no one: all
  // zeros and PA 0, which these skip rather than "pass".
  const sum = (k) => rows.reduce((s, r) => s + (Number.isFinite(num(r[k])) ? num(r[k]) : 0), 0);
  const wins = sum('wins');
  const losses = sum('losses');
  const ties = sum('ties');
  if (wins + losses + ties > 0) {
    if (wins !== losses) push('standings.wins-losses', 'error', `League-wide wins (${wins}) ≠ losses (${losses})`);
    if (ties % 2 !== 0) push('standings.ties', 'error', `League-wide ties (${ties}) is odd — every tie has two sides`);

    const played = new Set(rows.map((r) => num(r.wins) + num(r.losses) + num(r.ties)));
    if (played.size > 1) {
      push('standings.games-played', 'warn', `Teams have played different numbers of games: ${[...played].sort((a, b) => a - b).join(', ')}`);
    }
  }
  const pf = sum('pointsFor');
  const pa = sum('pointsAgainst');
  if (pa > 0 && Math.abs(pf - pa) > CENT * rows.length) {
    push('standings.points-balance', inPlayoffs(league) && pf > pa ? 'warn' : 'error', `League-wide points for (${fmt(pf)}) ≠ points against (${fmt(pa)})`);
  }
  return out;
}

// --- live scoring block ------------------------------------------------------

export function checkScoring(league) {
  const sc = league.scoring;
  if (!sc || !Array.isArray(sc.teams) || sc.teams.length === 0) return [];
  const out = [];
  const push = (check, severity, message) => out.push(finding(league, check, severity, message));

  const teamIds = new Set(sc.teams.map((t) => String(t.franchiseId)));
  if (teamIds.size !== sc.teams.length) push('scoring.duplicate-team', 'error', 'A franchise appears twice in scoring.teams');

  // The two blocks come from different provider reads (standings vs live
  // scoring), so a team in one and not the other means one read mapped ids
  // differently — MFL's zero-padded "0004" vs "4" is the classic way.
  if (Array.isArray(league.standings) && league.standings.length) {
    const standingIds = new Set(league.standings.map((r) => String(r.franchiseId)));
    const onlyScoring = [...teamIds].filter((id) => !standingIds.has(id));
    const onlyStandings = [...standingIds].filter((id) => !teamIds.has(id));
    if (onlyScoring.length || onlyStandings.length) {
      push('scoring.teams-match-standings', inPlayoffs(league) && !onlyScoring.length ? 'warn' : 'error',
        `Franchise ids differ between scoring and standings (only in scoring: ${onlyScoring.join(', ') || '—'}; only in standings: ${onlyStandings.join(', ') || '—'})`);
    }
  }

  const me = sc.teams.filter((t) => t.isMe);
  const idle = me.length === 0 && league.franchiseId != null && !teamIds.has(String(league.franchiseId));
  if (me.length !== 1) push('scoring.me', inPlayoffs(league) && idle ? 'warn' : 'error', `${me.length} scoring teams are marked isMe (expected 1)`);
  else if (league.franchiseId != null && !sameId(me[0].franchiseId, league.franchiseId)) {
    push('scoring.me', 'error', `isMe scoring team is ${me[0].franchiseId}, but the league's franchiseId is ${league.franchiseId}`);
  }

  for (const t of sc.teams) {
    if (t.winProb != null && !(num(t.winProb) >= 0 && num(t.winProb) <= 100)) {
      push('scoring.win-prob', 'error', `${t.teamName}: winProb ${t.winProb} is outside 0–100`);
    }
    if (!Number.isFinite(num(t.score))) push('scoring.not-numeric', 'error', `${t.teamName}: score is ${JSON.stringify(t.score)}`);
  }

  if (Array.isArray(sc.matchups)) {
    const count = new Map();
    const byId = new Map(sc.teams.map((t) => [String(t.franchiseId), t]));
    for (const m of sc.matchups) {
      for (const id of m.teamIds || []) {
        const key = String(id);
        count.set(key, (count.get(key) || 0) + 1);
        if (!byId.has(key)) push('scoring.matchups', 'error', `Matchup names franchise ${key}, which isn't in scoring.teams`);
      }
      // A finished game (both sides out of minutes, both scored) has a
      // decided winner, and the win probability must say so. Points of 0
      // with no minutes left is the pre-kickoff shape on a freshly advanced
      // week, so those are skipped.
      const [a, b] = (m.teamIds || []).map((id) => byId.get(String(id)));
      if (a && b && num(a.minutesRemaining) === 0 && num(b.minutesRemaining) === 0
          && num(a.score) > 0 && num(b.score) > 0 && num(a.score) !== num(b.score)
          && a.winProb != null && b.winProb != null) {
        const [hi, lo] = num(a.score) > num(b.score) ? [a, b] : [b, a];
        if (num(hi.winProb) !== 100 || num(lo.winProb) !== 0) {
          push('scoring.finished-win-prob', 'warn',
            `Finished matchup ${hi.teamName} ${hi.score} – ${lo.teamName} ${lo.score} shows win probability ${hi.winProb}/${lo.winProb}`);
        }
      }
    }
    for (const id of teamIds) {
      const c = count.get(id) || 0;
      if (c !== 1) push('scoring.matchups', 'error', `Franchise ${id} is in ${c} matchups (expected 1)`);
    }
  }
  return out;
}

// --- last finished week's result ---------------------------------------------

export function checkWeekResult(league) {
  const wr = league.weekResult;
  if (!wr) return [];
  const out = [];
  const push = (check, severity, message) => out.push(finding(league, check, severity, message));

  const pts = num(wr.points);
  const opp = num(wr.oppPoints);
  if (Number.isFinite(pts) && Number.isFinite(opp)) {
    const expected = pts > opp ? 'W' : pts < opp ? 'L' : 'T';
    if (wr.result && wr.result !== expected) {
      push('weekResult.result', 'error', `Week ${wr.week} shows ${wr.result} but the score was ${fmt(pts)}–${fmt(opp)}`);
    }
  }

  const sc = league.scoring;
  const scWeek = num(sc?.week);
  const wrWeek = num(wr.week);
  if (Number.isFinite(scWeek) && Number.isFinite(wrWeek) && wrWeek > scWeek) {
    push('weekResult.week', 'error', `weekResult is for week ${wrWeek}, ahead of the scoring block's week ${scWeek}`);
  }

  // Two code paths, one fact: weekResult comes from the finished-week read
  // (api/_lib/weeklyresults.mjs), the scoring block from live scoring. When
  // both describe the same, fully played week they must agree. A warn, not
  // an error: the weekResult is stored once and never re-asked, so a stat
  // correction landing after it legitimately moves only the scoring side.
  if (sc && Array.isArray(sc.teams) && scWeek === wrWeek && sc.teams.every((t) => num(t.minutesRemaining) === 0)) {
    const me = sc.teams.find((t) => t.isMe);
    const match = (sc.matchups || []).find((m) => (m.teamIds || []).some((id) => sameId(id, me?.franchiseId)));
    const oppId = match?.teamIds?.find((id) => !sameId(id, me?.franchiseId));
    const them = sc.teams.find((t) => sameId(t.franchiseId, oppId));
    if (me && Number.isFinite(pts) && Math.abs(num(me.score) - pts) > CENT) {
      push('weekResult.vs-scoring', 'warn', `Week ${wrWeek}: weekResult has my score ${fmt(pts)}, live scoring has ${me.score}`);
    }
    if (them && Number.isFinite(opp) && Math.abs(num(them.score) - opp) > CENT) {
      push('weekResult.vs-scoring', 'warn', `Week ${wrWeek}: weekResult has opponent ${fmt(opp)}, live scoring has ${them.teamName} ${them.score}`);
    }
  }
  return out;
}

// --- my roster ---------------------------------------------------------------

export function checkRoster(league) {
  const players = league.players;
  if (!Array.isArray(players)) return [];
  const out = [];
  const push = (check, severity, message) => out.push(finding(league, check, severity, message));

  const byId = new Map();
  for (const p of players) {
    const id = String(p.id);
    if (byId.has(id)) push('roster.duplicate-player', 'error', `${p.name} (${id}) is on the roster twice`);
    byId.set(id, p);
    if (!KNOWN_PLAYER_STATUSES.has(p.status)) push('roster.status', 'warn', `${p.name}: unknown status ${JSON.stringify(p.status)}`);
    if (league.type === 'salarycap' && !Number.isFinite(num(p.salary))) {
      push('roster.salary', 'error', `${p.name}: salary is ${JSON.stringify(p.salary)} in a salary-cap league`);
    }
  }

  // The page's lineup checks (lineupValidityProblems) silently give up when
  // a starter isn't on the roster, so a mismatch here would otherwise hide.
  for (const id of league.starters || []) {
    const p = byId.get(String(id));
    if (!p) push('roster.starter-missing', 'error', `Starter ${id} isn't on the roster`);
    else if (p.status !== 'ROSTER') push('roster.starter-status', 'warn', `Starter ${p.name} has status ${p.status}`);
  }
  return out;
}

// --- past seasons ------------------------------------------------------------

export function checkResults(league) {
  const out = [];
  for (const r of league.results || []) {
    const rank = num(r.rank);
    const total = num(r.total);
    if (r.rank == null) continue;
    if (!(Number.isInteger(rank) && rank >= 1 && (!Number.isFinite(total) || rank <= total))) {
      out.push(finding(league, 'results.rank', 'error', `${r.year}: finished ${r.rank} of ${r.total}`));
    }
  }
  return out;
}

// --- sync health -------------------------------------------------------------

// An error field means the page is showing the previous sync's copy of that
// block (the sync degrades, never fails). Expected now and then; a warn so a
// league stuck on old data for days is visible.
const ERROR_FIELDS = ['error', 'standingsError', 'scoringError', 'lineupError', 'rankingsError'];

export function checkLeagueErrors(league) {
  return ERROR_FIELDS
    .filter((k) => league[k])
    .map((k) => finding(league, `sync.${k}`, 'warn', `${k}: ${String(league[k]).slice(0, 200)}`));
}

export function checkFreshness(snapshot, now) {
  const at = Date.parse(snapshot.generatedAt);
  if (!Number.isFinite(at)) return [finding(null, 'sync.generated-at', 'error', `generatedAt is ${JSON.stringify(snapshot.generatedAt)}`)];
  const age = now - at;
  if (age > STALE_SNAPSHOT_MS) {
    return [finding(null, 'sync.stale', 'warn', `Snapshot is ${(age / 3600000).toFixed(1)}h old (sync runs every 4h)`)];
  }
  return [];
}

// The snapshot must mirror config/leagues.json: the same leagues, same order
// (array order is display order everywhere), same franchise. A drift means a
// config edit hasn't synced yet — or the sync dropped a league.
export function checkAgainstConfig(snapshot, config) {
  const out = [];
  const snap = snapshot.leagues || [];
  const conf = config.leagues || [];
  const snapById = new Map(snap.map((l) => [String(l.id), l]));
  const confIds = new Set(conf.map((l) => String(l.id)));
  for (const c of conf) {
    const s = snapById.get(String(c.id));
    if (!s) { out.push(finding(c, 'config.missing', 'warn', `In config but not in the snapshot (not synced yet?)`)); continue; }
    if (c.franchiseId != null && !sameId(s.franchiseId, c.franchiseId)) {
      out.push(finding(c, 'config.franchise', 'warn', `Snapshot franchise ${s.franchiseId}, config says ${c.franchiseId}`));
    }
  }
  for (const s of snap) {
    if (!confIds.has(String(s.id))) out.push(finding(s, 'config.extra', 'warn', `In the snapshot but not in config`));
  }
  const order = (list) => list.map((l) => String(l.id)).filter((id) => confIds.has(id) && snapById.has(id));
  if (order(conf).join() !== order(snap).join()) {
    out.push(finding(null, 'config.order', 'warn', 'League order differs between config and the snapshot'));
  }
  return out;
}

// --- everything --------------------------------------------------------------

export function checkLeague(league) {
  return [
    ...checkLeagueErrors(league),
    ...checkStandings(league),
    ...checkScoring(league),
    ...checkWeekResult(league),
    ...checkRoster(league),
    ...checkResults(league),
  ];
}

export function checkSnapshot(snapshot, { config = null, now = null } = {}) {
  return [
    ...(now != null ? checkFreshness(snapshot, now) : []),
    ...(config ? checkAgainstConfig(snapshot, config) : []),
    ...(snapshot.leagues || []).flatMap(checkLeague),
  ];
}
