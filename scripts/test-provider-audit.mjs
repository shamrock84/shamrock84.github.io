// Unit test for lib/provider-audit.mjs, the logic behind
// scripts/audit-providers.mjs (layer 2: standings vs the provider's own
// game-by-game results).
//
// The failure that matters is an audit that passes when the standings are
// wrong, or flags standings that are right. So this pins: which weeks count
// as settled (the Tuesday 08:00 UTC line); that a bye or an unplayed week
// counts for nothing; that ties, the two median-game rules and point
// rounding rebuild correctly; that a single wrong W, L or point total in a
// standings row is caught and named; and that MFL's franchise score is
// checked against its starters' sum.

import assert from 'node:assert/strict';
import {
  lastSettledWeek,
  pointsTolerance,
  rebuildStandings,
  compareStandings,
  standingsAgree,
  mflScoreVsStarters,
} from './lib/provider-audit.mjs';
import { mflWeekMatchups } from '../api/_lib/weeklyresults.mjs';
import { nflKickoffUtc } from './lib/fantasypros.mjs';

const H = 60 * 60 * 1000;
const D = 24 * H;

// --- settled weeks ---------------------------------------------------------------

{
  const kickoff = nflKickoffUtc(2026); // Thursday 10 Sep 2026
  assert.equal(new Date(kickoff).toISOString().slice(0, 10), '2026-09-10');
  const tue8 = kickoff + 5 * D + 8 * H;
  assert.equal(lastSettledWeek(kickoff - D, kickoff), 0, 'before kickoff');
  assert.equal(lastSettledWeek(kickoff + 4 * D + 23 * H, kickoff), 0, 'Monday night of week 1');
  assert.equal(lastSettledWeek(tue8 - 1, kickoff), 0, 'a minute before Tuesday 08:00');
  assert.equal(lastSettledWeek(tue8, kickoff), 1, 'Tuesday 08:00 settles week 1');
  assert.equal(lastSettledWeek(tue8 + 7 * D - 1, kickoff), 1);
  assert.equal(lastSettledWeek(tue8 + 7 * D, kickoff), 2);
  assert.equal(lastSettledWeek(Date.parse('2026-12-02T12:00:00Z'), kickoff), 12, 'the Wednesday after week 12');
  assert.equal(lastSettledWeek(kickoff + 400 * D, kickoff), 18, 'capped at 18');
}

// --- rebuilding ------------------------------------------------------------------

const g = (a, ap, b, bp) => ({ teams: [{ franchiseId: a, points: ap }, { franchiseId: b, points: bp }] });
const bye = (a, ap) => ({ teams: [{ franchiseId: a, points: ap }] });

const WEEKS = [
  { week: 1, matchups: [g('1', 100.1, '2', 90.2), g('3', 80, '4', 80)] }, // 3–4 tie
  { week: 2, matchups: [g('1', 95.55, '3', 85.45), g('2', 75, '4', 65)] },
  { week: 3, matchups: [g('1', 60, '4', 110), bye('2', 70), bye('3', 50)] }, // 2 and 3 on bye
  { week: 4, matchups: [g('1', 0, '2', 0), g('3', 0, '4', 0)] }, // unplayed: skipped
];

{
  const { table, weeks } = rebuildStandings(WEEKS);
  assert.equal(weeks, 3, 'the all-zero week is not counted');
  assert.deepEqual(table.get('1'), { wins: 2, losses: 1, ties: 0, pointsFor: 255.65, pointsAgainst: 285.65, weeks: 3 });
  assert.deepEqual(table.get('2'), { wins: 1, losses: 1, ties: 0, pointsFor: 235.2, pointsAgainst: 165.1, weeks: 3 },
    'a bye week adds points for but no game and no points against');
  assert.deepEqual(table.get('3'), { wins: 0, losses: 1, ties: 1, pointsFor: 215.45, pointsAgainst: 175.55, weeks: 3 });
  assert.deepEqual(table.get('4'), { wins: 1, losses: 1, ties: 1, pointsFor: 255, pointsAgainst: 215, weeks: 3 });
}

// Median game: four scores 100, 90, 20, 10. Average 55: 100 and 90 win, 20 and
// 10 lose — the same as top half here. Skew it: 100, 30, 20, 10 (avg 40):
// average says one winner, top half says two.
{
  const week = [{ week: 1, matchups: [g('1', 100, '2', 30), g('3', 20, '4', 10)] }];
  const avg = rebuildStandings(week, { median: 'average' }).table;
  const top = rebuildStandings(week, { median: 'top-half' }).table;
  assert.deepEqual([avg.get('1').wins, avg.get('2').wins, avg.get('2').losses], [2, 0, 2], 'average: 30 < 40 loses both');
  assert.deepEqual([top.get('1').wins, top.get('2').wins, top.get('2').losses], [2, 1, 1], 'top half: 30 is second of four, wins the median game');
  assert.deepEqual([top.get('3').wins, top.get('3').losses, top.get('4').losses], [1, 1, 2]);
  // Level scores across the dividing line tie for everyone on it.
  const level = rebuildStandings([{ week: 1, matchups: [g('1', 50, '2', 40), g('3', 40, '4', 10)] }], { median: 'top-half' }).table;
  assert.deepEqual([level.get('2').ties, level.get('3').ties, level.get('1').wins], [1, 1, 2]);
}

// --- comparing -------------------------------------------------------------------

const rebuilt = rebuildStandings(WEEKS);
const row = (id, name, w, l, t, pf, pa) => ({ franchiseId: id, teamName: name, wins: w, losses: l, ties: t, pointsFor: pf.toFixed(2), pointsAgainst: pa.toFixed(2) });
const CORRECT = [
  row('1', 'A', 2, 1, 0, 255.65, 285.65),
  row('2', 'B', 1, 1, 0, 235.2, 165.1),
  row('3', 'C', 0, 1, 1, 215.45, 175.55),
  row('4', 'D', 1, 1, 1, 255, 215),
];
const opts = { source: 'fresh standings', severity: 'error', check: 'audit.standings' };

assert.deepEqual(compareStandings('L', CORRECT, rebuilt, opts), [], 'correct standings pass');
assert.ok(standingsAgree(CORRECT, rebuilt));
assert.equal(pointsTolerance(3), 0.025);

{
  const off = structuredClone(CORRECT);
  off[0].pointsFor = (255.65 + 0.02).toFixed(2);
  assert.deepEqual(compareStandings('L', off, rebuilt, opts), [], 'two cents over three weeks is rounding');
  off[0].pointsFor = (255.65 + 0.03).toFixed(2);
  assert.equal(compareStandings('L', off, rebuilt, opts).length, 1, 'three cents is not');
}
{
  const off = structuredClone(CORRECT);
  off[2].ties = 0; off[2].losses = 2; // the tie read as a loss
  const f = compareStandings('L', off, rebuilt, opts);
  assert.equal(f.length, 1);
  assert.equal(f[0].severity, 'error');
  assert.match(f[0].message, /C \(3\).*losses 2 vs 1, ties 0 vs 1/);
  assert.equal(standingsAgree(off, rebuilt), false);
}
{
  // Standings that silently include the unplayed week-4 game as a 0–0 tie.
  const off = structuredClone(CORRECT).map((r) => ({ ...r, ties: r.ties + 1 }));
  assert.equal(compareStandings('L', off, rebuilt, opts).length, 4);
}
{
  // MFL "0004" vs "4": the row and the games don't line up at all.
  const off = structuredClone(CORRECT);
  off[3].franchiseId = '0004';
  const msgs = compareStandings('L', off, rebuilt, opts).map((f) => f.message);
  assert.equal(msgs.length, 2);
  assert.ok(msgs.some((m) => /D \(0004\) has a standings row but no games/.test(m)));
  assert.ok(msgs.some((m) => /franchise 4 played games but has no standings row/.test(m)));
}
{
  const f = compareStandings('L', [row('1', 'A', 1, 2, 0, 255.65, 285.65)], rebuilt,
    { source: 'snapshot', severity: 'warn', check: 'audit.snapshot-stale' });
  assert.equal(f.filter((x) => x.check === 'audit.snapshot-stale' && x.severity === 'warn').length, 4,
    'severity and check pass through; three teams missing plus one wrong record');
  assert.match(f[0].message, /^snapshot: /);
}

// --- MFL score vs starters ---------------------------------------------------------

{
  const data = {
    weeklyResults: {
      matchup: [{
        franchise: [
          { id: '0001', score: '30.50', player: [
            { id: 'a', status: 'starter', score: '20.25' },
            { id: 'b', status: 'starter', score: '10.25' },
            { id: 'c', status: 'nonstarter', score: '40' },
          ] },
          { id: '0002', score: '25.00', player: [ // a bonus MFL counts that starters don't show
            { id: 'd', status: 'starter', score: '20' },
          ] },
        ],
      }],
      franchise: { id: '0003', score: '12', player: { id: 'e', status: 'starter', score: '12' } }, // flat: no game
    },
  };
  const f = mflScoreVsStarters('L', 5, data);
  assert.equal(f.length, 1);
  assert.equal(f[0].check, 'mfl.score-vs-starters');
  assert.match(f[0].message, /Week 5, franchise 0002: MFL score 25.00, starters sum 20.00/);
  // And mflWeekMatchups (what the audit rebuilds from) uses the starters' sum.
  assert.deepEqual(mflWeekMatchups(data)[0].teams, [{ franchiseId: '0001', points: 30.5 }, { franchiseId: '0002', points: 20 }]);
}

console.log('test-provider-audit: all assertions passed');
