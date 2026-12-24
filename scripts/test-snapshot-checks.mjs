// Unit test for lib/snapshot-checks.mjs, the snapshot consistency checks
// that scripts/check-snapshot.mjs runs after every sync.
//
// The failure that matters is a check that never fires (a silent pass reads
// as "the data is right") or one that fires on accurate data (noise, which
// gets the report ignored). So this starts from a clean, realistic league
// that must produce no findings, then breaks exactly one fact per case and
// asserts that exactly the matching check fires. Shapes mirror what
// fetch-rosters.mjs writes today (string points, MFL zero-padded ids,
// draft-only leagues with all-zero records).
//
// Deliberately fixtures only, never the committed data/rosters.json: that
// file is real and changes every four hours, so asserting on it would fail
// unrelated PRs.

import assert from 'node:assert/strict';
import {
  checkSnapshot,
  checkLeague,
  checkFreshness,
  checkAgainstConfig,
  STALE_SNAPSHOT_MS,
} from './lib/snapshot-checks.mjs';

const clone = (v) => structuredClone(v);

function team(id, name, wins, losses, pf, pa, isMe = false) {
  return { franchiseId: id, teamName: name, ownerName: name, wins, losses, ties: 0, pointsFor: pf, pointsAgainst: pa, isMe };
}

// Four teams, three weeks, every game accounted for:
//   wk1 A 100–90 B, C 80–70 D   wk2 A 95–85 C, B 75–65 D   wk3 A 110–60 D, B 105–100 C
const CLEAN = {
  id: '11111', name: 'Test League', type: 'salarycap', provider: 'mfl', franchiseId: '0001',
  standings: [
    team('0001', 'A', 3, 0, '305.00', '235.00', true),
    team('0002', 'B', 2, 1, '270.00', '265.00'),
    team('0003', 'C', 1, 2, '265.00', '250.00'),
    team('0004', 'D', 0, 3, '195.00', '285.00'),
  ],
  scoring: {
    week: '3',
    teams: [
      { franchiseId: '0001', teamName: 'A', score: '110.00', minutesRemaining: 0, isMe: true, winProb: 100 },
      { franchiseId: '0004', teamName: 'D', score: '60.00', minutesRemaining: 0, isMe: false, winProb: 0 },
      { franchiseId: '0002', teamName: 'B', score: '105.00', minutesRemaining: 0, isMe: false, winProb: 100 },
      { franchiseId: '0003', teamName: 'C', score: '100.00', minutesRemaining: 0, isMe: false, winProb: 0 },
    ],
    matchups: [{ teamIds: ['0001', '0004'] }, { teamIds: ['0002', '0003'] }],
  },
  weekResult: { season: '2026', week: 3, result: 'W', points: 110, oppPoints: 60 },
  players: [
    { id: '100', name: 'QB One', position: 'QB', status: 'ROSTER', salary: 10 },
    { id: '200', name: 'RB One', position: 'RB', status: 'ROSTER', salary: 5.5 },
    { id: '300', name: 'WR Hurt', position: 'WR', status: 'INJURED_RESERVE', salary: 2 },
    { id: '400', name: 'TE Taxi', position: 'TE', status: 'TAXI_SQUAD', salary: 1 },
  ],
  starters: ['100', '200'],
  results: [{ year: '2025', rank: 2, total: 12, guessed: false }],
};

// A finished draft-only league: everyone 0-0, PA all zero, no scoring block.
const DRAFTONLY = {
  id: '22222', name: 'Draft League', type: 'draftonly', provider: 'mfl', franchiseId: '0002',
  standings: [
    team('0001', 'A', 0, 0, '1981.92', '0.00'),
    team('0002', 'B', 0, 0, '1907.16', '0.00', true),
  ],
  scoring: null,
  weekResult: null,
  players: [{ id: '100', name: 'QB One', position: 'QB', status: 'ROSTER' }],
};

const checksOf = (findings) => findings.map((f) => f.check).sort();

function expectOnly(mutate, expected, label) {
  const league = clone(CLEAN);
  mutate(league);
  const got = checksOf(checkLeague(league));
  assert.deepEqual(got, [...expected].sort(), `${label}: expected ${expected.join(', ')}, got ${got.join(', ') || 'nothing'}`);
}

// --- clean data stays silent ---------------------------------------------------

assert.deepEqual(checkLeague(clone(CLEAN)), [], 'a consistent league produces no findings');
assert.deepEqual(checkLeague(clone(DRAFTONLY)), [], 'a draft-only league (all zeros, PA 0) is skipped, not flagged');

// Sleeper median league: games doubled, still balanced.
{
  const league = clone(CLEAN);
  league.standings = league.standings.map((r) => ({ ...r, wins: r.wins * 2, losses: r.losses * 2 }));
  assert.deepEqual(checkLeague(league), [], 'a median league with doubled records is still balanced');
}

// A freshly advanced week: zero scores, no minutes left — not a "finished" game.
{
  const league = clone(CLEAN);
  league.scoring.week = '4';
  league.scoring.teams = league.scoring.teams.map((t) => ({ ...t, score: '0.00', winProb: 50 }));
  assert.deepEqual(checkLeague(league), [], 'a new week at 0–0 is not judged as finished');
}

// Float noise from two-decimal rounding is tolerated.
expectOnly((l) => { l.standings[0].pointsFor = '305.01'; }, [], 'one-cent rounding drift');

// --- standings -----------------------------------------------------------------

expectOnly((l) => { l.standings[1].wins = 3; l.standings[1].losses = 0; }, ['standings.wins-losses'], 'unbalanced record');
// With equal games played and wins = losses, the tie total is forced even
// (4 teams × 3 games = 2W + T), so a one-sided tie always shows up as uneven
// games played too.
expectOnly((l) => { l.standings[0].ties = 1; l.standings[0].wins = 2; l.standings[3].losses = 2; },
  ['standings.ties', 'standings.games-played'], 'one-sided tie');
expectOnly((l) => { l.standings[3].wins = 1; l.standings[0].losses = 1; },
  ['standings.games-played'], 'uneven games played');
expectOnly((l) => { l.standings[2].pointsFor = '365.00'; }, ['standings.points-balance'], 'PF ≠ PA');
expectOnly((l) => { l.standings[0].isMe = false; }, ['standings.me'], 'no isMe row');
expectOnly((l) => { l.standings[1].isMe = true; }, ['standings.me'], 'two isMe rows');
expectOnly((l) => { l.franchiseId = '0002'; l.scoring.teams[0].isMe = false; l.scoring.teams[2].isMe = true; },
  ['standings.me', 'weekResult.vs-scoring', 'weekResult.vs-scoring'], 'isMe on the wrong franchise');
expectOnly((l) => { l.standings[3].franchiseId = '0003'; },
  ['standings.duplicate-team', 'scoring.teams-match-standings'], 'duplicate franchise');
expectOnly((l) => { l.standings[0].pointsAgainst = null; },
  ['standings.not-numeric', 'standings.points-balance'], 'missing number');

// --- scoring -------------------------------------------------------------------

// The classic MFL id mismatch: "0004" in one block, "4" in the other.
expectOnly((l) => { l.scoring.teams[1].franchiseId = '4'; l.scoring.matchups[0].teamIds[1] = '4'; },
  ['scoring.teams-match-standings'], 'unpadded id in scoring');
expectOnly((l) => { l.scoring.matchups.pop(); }, ['scoring.matchups', 'scoring.matchups'], 'team with no matchup');
expectOnly((l) => { l.scoring.matchups[1].teamIds[1] = '0009'; },
  ['scoring.matchups', 'scoring.matchups'], 'matchup names an unknown team');
expectOnly((l) => { l.scoring.teams[0].winProb = 140; }, ['scoring.win-prob', 'scoring.finished-win-prob'], 'winProb out of range');
expectOnly((l) => { l.scoring.teams[2].winProb = 0; l.scoring.teams[3].winProb = 100; },
  ['scoring.finished-win-prob'], 'finished game with the loser at 100%');
expectOnly((l) => { l.scoring.teams[0].isMe = false; }, ['scoring.me'], 'no isMe in scoring');

// --- the fantasy playoffs -------------------------------------------------------
// My team has no game: gone from scoring, and PF has a week that PA lacks.
{
  const idle = clone(CLEAN);
  idle.weekResult = null;
  idle.scoring.teams = idle.scoring.teams.filter((t) => !['0001', '0004'].includes(t.franchiseId));
  idle.scoring.matchups = [{ teamIds: ['0002', '0003'] }];
  for (const r of idle.standings) r.pointsFor = String(Number(r.pointsFor) + 100);
  const run = (week, mutate = () => {}) => {
    const l = clone(idle);
    l.scoring.week = week;
    mutate(l);
    return Object.fromEntries(checkLeague(l).map((f) => [f.check, f.severity]));
  };
  const all = (severity) => ({ 'standings.points-balance': severity, 'scoring.teams-match-standings': severity, 'scoring.me': severity });
  assert.deepEqual(run('14'), all('error'), 'before week 15 an idle team is an error');
  for (const week of ['15', '16', '17']) assert.deepEqual(run(week), all('warn'), `week ${week}: idle teams only warn`);
  // Anything but that shape is still an error in the playoffs.
  assert.equal(run('16', (l) => { l.standings[0].pointsAgainst = '9000.00'; })['standings.points-balance'], 'error', 'PA above PF');
  assert.equal(run('16', (l) => { l.scoring.teams[0].franchiseId = '2'; l.scoring.matchups[0].teamIds[0] = '2'; })['scoring.teams-match-standings'], 'error', 'unpadded id');
  assert.equal(run('16', (l) => { l.franchiseId = '0002'; })['scoring.me'], 'error', 'my team plays but is unmarked');
}

// --- weekResult ----------------------------------------------------------------

expectOnly((l) => { l.weekResult.result = 'L'; }, ['weekResult.result'], 'W/L disagrees with the score');
expectOnly((l) => { l.weekResult.week = 4; }, ['weekResult.week'], 'weekResult ahead of scoring');
// Stat correction after the weekResult was stored: a warn, from the second path.
{
  const league = clone(CLEAN);
  league.scoring.teams[0].score = '112.40';
  const f = checkLeague(league);
  assert.deepEqual(f.map((x) => [x.check, x.severity]), [['weekResult.vs-scoring', 'warn']], 'cross-path mismatch is one warn');
}
// Different weeks: nothing to compare.
expectOnly((l) => { l.weekResult.week = 2; l.weekResult.points = 95; l.weekResult.oppPoints = 85; }, [], 'older weekResult');
// Mid-game: not compared either.
expectOnly((l) => { l.scoring.teams[1].minutesRemaining = 12; l.scoring.teams[0].score = '1.00'; }, [], 'week still in progress');

// --- roster --------------------------------------------------------------------

expectOnly((l) => { l.players.push(clone(l.players[0])); }, ['roster.duplicate-player'], 'player twice');
expectOnly((l) => { l.starters.push('999'); }, ['roster.starter-missing'], 'starter not on roster');
expectOnly((l) => { l.starters.push('300'); }, ['roster.starter-status'], 'IR player starting');
expectOnly((l) => { l.players[1].salary = null; }, ['roster.salary'], 'salary missing in a cap league');
expectOnly((l) => { l.type = 'dynasty'; l.players[1].salary = undefined; }, [], 'no salary needed outside cap leagues');
expectOnly((l) => { l.players[0].status = 'BENCH'; }, ['roster.status', 'roster.starter-status'], 'unknown status');

// --- results / sync health -----------------------------------------------------

expectOnly((l) => { l.results[0].rank = 13; }, ['results.rank'], 'rank beyond league size');
expectOnly((l) => { l.results[0].rank = 0; }, ['results.rank'], 'rank zero');
expectOnly((l) => { l.standingsError = 'MFL 429'; }, ['sync.standingsError'], 'a degraded block is a warn');
assert.equal(checkLeague({ ...clone(CLEAN), error: 'boom' })[0].severity, 'warn');

const now = Date.parse('2026-12-02T12:00:00Z');
assert.deepEqual(checkFreshness({ generatedAt: '2026-12-02T08:00:00Z' }, now), [], '4h old is fresh');
assert.equal(checkFreshness({ generatedAt: new Date(now - STALE_SNAPSHOT_MS - 1).toISOString() }, now)[0].check, 'sync.stale');
assert.equal(checkFreshness({ generatedAt: 'nope' }, now)[0].severity, 'error');

// --- config drift --------------------------------------------------------------

{
  const snap = { leagues: [clone(CLEAN), clone(DRAFTONLY)] };
  const conf = { leagues: [{ id: '11111', franchiseId: '0001' }, { id: '22222', franchiseId: '0002' }] };
  assert.deepEqual(checkAgainstConfig(snap, conf), [], 'matching config is silent');
  assert.deepEqual(checksOf(checkAgainstConfig(snap, { leagues: [conf.leagues[1], conf.leagues[0]] })), ['config.order']);
  assert.deepEqual(checksOf(checkAgainstConfig(snap, { leagues: [...conf.leagues, { id: '33333', name: 'New' }] })), ['config.missing']);
  assert.deepEqual(checksOf(checkAgainstConfig(snap, { leagues: [conf.leagues[0]] })), ['config.extra']);
  assert.deepEqual(checksOf(checkAgainstConfig(snap, { leagues: [{ id: '11111', franchiseId: '0005' }, conf.leagues[1]] })), ['config.franchise']);

  // Whole-snapshot entry point wires everything together.
  const all = checkSnapshot({ ...snap, generatedAt: '2026-12-02T10:00:00Z' }, { config: conf, now });
  assert.deepEqual(all, []);
  const broken = clone(snap);
  broken.leagues[0].weekResult.result = 'T';
  const f = checkSnapshot(broken);
  assert.equal(f.length, 1);
  assert.equal(f[0].league, 'Test League');
  assert.equal(f[0].severity, 'error');
}

console.log('test-snapshot-checks: all assertions passed');
