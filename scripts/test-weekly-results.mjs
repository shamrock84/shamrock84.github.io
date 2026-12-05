// Unit test for the weekly results push (api/_lib/weeklyresults.mjs and the
// guards in api/weekly-results.js). The failure that matters is a summary that
// reads complete and isn't, so this pins: the finished week comes off the
// calendar and only on Tuesday/Wednesday; a bye or an unscored week is "no
// game", never a loss or a tie; an unreadable league is listed, never silently
// dropped or counted; and long reports split under Pushover's 1024-char cap.
//
// Why CI runs it:
// The weekly results push is a summary the manager reads as complete, so
// its failure that matters is a quiet omission. Pins that the finished
// week comes off the calendar and only on Tuesday/Wednesday, that a bye
// or unscored week is "no game" rather than a loss, that an unreadable
// league is listed but never counted, and that long reports split under
// Pushover's message cap.

import assert from 'node:assert/strict';
import {
  finishedWeek,
  mflWeekMatchups,
  espnWeekMatchups,
  sleeperWeekMatchups,
  myResult,
  medianResult,
  medianGameResult,
  summarize,
  buildMessages,
  PUSHOVER_BODY_LIMIT,
  storableResultWeek,
  weekResultEntry,
  needsWeekResult,
  carriedWeekResult,
} from '../api/_lib/weeklyresults.mjs';
import { nflKickoffUtc } from '../scripts/lib/fantasypros.mjs';
import handler from '../api/weekly-results.js';

// 2026 kickoff: Thursday Sept 10 (Labor Day is Sept 7).
const kickoff = nflKickoffUtc(2026);
assert.equal(new Date(kickoff).toISOString(), '2026-09-10T00:00:00.000Z');
assert.equal(finishedWeek(new Date('2026-09-15T14:00:00Z'), kickoff), 1, 'Tuesday after week 1');
assert.equal(finishedWeek(new Date('2026-09-16T14:00:00Z'), kickoff), 1, 'Wednesday still week 1');
assert.equal(finishedWeek(new Date('2026-10-06T14:00:00Z'), kickoff), 4, 'Tuesday after week 4');
assert.equal(finishedWeek(new Date('2026-09-20T14:00:00Z'), kickoff), null, 'Sunday: week in progress');
assert.equal(finishedWeek(new Date('2026-09-17T14:00:00Z'), kickoff), null, 'Thursday: new week');
assert.equal(finishedWeek(new Date('2026-09-01T14:00:00Z'), kickoff), null, 'before kickoff');

// MFL: starters summed; flat franchise entry = no game.
const mfl = mflWeekMatchups({
  weeklyResults: {
    matchup: [{ franchise: [
      { id: '0001', player: [{ status: 'starter', score: '100.5' }, { status: 'starter', score: '20' }, { status: 'nonstarter', score: '99' }] },
      { id: '0002', player: [{ status: 'starter', score: '90' }] },
    ] }],
    franchise: [{ id: '0003', player: [{ status: 'starter', score: '150' }] }],
  },
});
assert.deepEqual(myResult(mfl, '0001'), { result: 'W', points: 120.5, oppPoints: 90 });
assert.deepEqual(myResult(mfl, '0002'), { result: 'L', points: 90, oppPoints: 120.5 });
assert.equal(myResult(mfl, '0003'), null, 'flat entry has no opponent: no game');
assert.equal(myResult(mfl, '0009'), null);

// Single-object shapes (MFL's lone-element quirk).
const lone = mflWeekMatchups({ weeklyResults: { matchup: { franchise: [{ id: 'a', player: { status: 'starter', score: '5' } }, { id: 'b', player: { status: 'starter', score: '5' } }] } } });
assert.equal(myResult(lone, 'a').result, 'T');

// ESPN: filtered to the week; a bye has one side.
const espn = espnWeekMatchups({ schedule: [
  { matchupPeriodId: 4, home: { teamId: 1, totalPoints: 80 }, away: { teamId: 2, totalPoints: 95.2 } },
  { matchupPeriodId: 4, home: { teamId: 3, totalPoints: 60 } },
  { matchupPeriodId: 5, home: { teamId: 1, totalPoints: 0 }, away: { teamId: 2, totalPoints: 0 } },
] }, 4);
assert.equal(myResult(espn, 1).result, 'L');
assert.equal(myResult(espn, 3), null, 'bye');

// Sleeper: grouped by matchup_id.
const sl = sleeperWeekMatchups([
  { roster_id: 1, matchup_id: 1, points: 110 },
  { roster_id: 2, matchup_id: 1, points: 100 },
  { roster_id: 3, matchup_id: null, points: 70 },
]);
assert.equal(myResult(sl, 1).result, 'W');
assert.equal(myResult(sl, 3), null);

// An unscored 0-0 pairing is "not scored yet", never a tie.
assert.equal(myResult(sleeperWeekMatchups([{ roster_id: 1, matchup_id: 1, points: 0 }, { roster_id: 2, matchup_id: 1, points: 0 }]), 1), null);

// Summary: unreadable and no-game leagues stay out of the overall record.
const entries = [
  { name: 'MNMx', result: { result: 'W', points: 132.44 }, record: { wins: 3, losses: 1, ties: 0 } },
  { name: 'Dynasty B', result: { result: 'L', points: 98.05 }, record: { wins: 1, losses: 3, ties: 1 } },
  { name: 'Bye League', result: null, record: { wins: 2, losses: 2, ties: 0 } },
  { name: 'Broken', error: '429' },
  { name: 'Tied', result: { result: 'T', points: 100 }, record: { wins: 0, losses: 0, ties: 1 } },
];
const { overall, lines } = summarize(entries);
assert.deepEqual(overall, { wins: 1, losses: 1, ties: 1 });
assert.equal(lines[0], 'W MNMx · 132.44 · 3-1');
assert.equal(lines[1], 'L Dynasty B · 98.05 · 1-3-1');
assert.equal(lines[2], '– Bye League: no game · 2-2');
assert.match(lines[3], /^⚠ Broken: couldn't read \(429\)$/);
assert.equal(buildMessages(4, entries)[0].title, 'Week 4: 1-1-1 overall (1 unread)', 'an unreadable league is flagged in the headline');
assert.equal(buildMessages(4, entries.filter((e) => !e.error))[0].title, 'Week 4: 1-1-1 overall');

// Splitting: every body under the cap, every line preserved once, in order.
const many = Array.from({ length: 40 }, (_, i) => ({ name: `League number ${i}`, result: { result: 'W', points: 100 + i }, record: { wins: i, losses: 0, ties: 0 } }));
const msgs = buildMessages(7, many);
assert.ok(msgs.length > 1);
assert.ok(msgs.every((m) => m.body.length <= PUSHOVER_BODY_LIMIT));
assert.equal(msgs.map((m) => m.body).join('\n').split('\n').length, 40);
assert.equal(msgs[1].title, `Week 7: 40-0 overall (2/${msgs.length})`);

// Weekly-median league: second decision is top half vs bottom half of ALL
// teams' scores (medianGameResult), not beating the average.
const med = sleeperWeekMatchups([
  { roster_id: 1, matchup_id: 1, points: 200 },
  { roster_id: 2, matchup_id: 1, points: 180 },
  { roster_id: 3, matchup_id: 2, points: 100 },
  { roster_id: 4, matchup_id: 2, points: 120 },
]);
assert.equal(medianResult(med, 1).result, 'W');
assert.equal(medianResult(med, 2).result, 'W');
assert.equal(medianResult(med, 3).result, 'L');
assert.equal(medianResult(med, 4).result, 'L');
assert.deepEqual(medianResult(med, 2), { result: 'W', points: 180 });
// A lopsided week, where the two rules disagree: 400, 120, 110, 100 averages
// 182.5, so beat-the-average gives 120 an L, but it is second of four and
// wins the median game. This is the case the provider audit caught.
const lopsided = sleeperWeekMatchups([
  { roster_id: 1, matchup_id: 1, points: 400 },
  { roster_id: 2, matchup_id: 1, points: 120 },
  { roster_id: 3, matchup_id: 2, points: 110 },
  { roster_id: 4, matchup_id: 2, points: 100 },
]);
assert.deepEqual([1, 2, 3, 4].map((id) => medianResult(lopsided, id).result), ['W', 'W', 'L', 'L'], 'top half wins, however far ahead the leader is');
// The dividing line: two middle scores level tie with each other.
assert.deepEqual([1, 2, 3, 4].map((id) => medianResult(sleeperWeekMatchups([
  { roster_id: 1, matchup_id: 1, points: 150 }, { roster_id: 2, matchup_id: 1, points: 120 },
  { roster_id: 3, matchup_id: 2, points: 120 }, { roster_id: 4, matchup_id: 2, points: 90 },
]), id).result), ['W', 'T', 'T', 'L']);
assert.equal(medianGameResult(130, [130, 120, 120, 90]), 'W', 'above a level line still wins');
// Odd count: the middle team is not in the top half.
assert.deepEqual([30, 20, 10].map((p) => medianGameResult(p, [30, 20, 10])), ['W', 'L', 'L']);
assert.equal(medianGameResult(10, [10]), null, 'one score has no median game');
assert.equal(medianResult(med, 9), null, 'not in the week');
assert.equal(medianResult(sleeperWeekMatchups([{ roster_id: 1, matchup_id: 1, points: 0 }, { roster_id: 2, matchup_id: 1, points: 0 }]), 1), null, 'unscored week');
assert.equal(medianResult(sleeperWeekMatchups([{ roster_id: 1, matchup_id: 1, points: 100 }, { roster_id: 2, matchup_id: 1, points: 100 }]), 1).result, 'T', 'level with the dividing line');
{
  // Both decisions count in the overall record and show as W+L; a bye still gets the median game.
  const { overall, lines } = summarize([
    { name: 'SFB', result: { result: 'W', points: 228.82 }, median: { result: 'L', points: 228.82 }, record: { wins: 3, losses: 3, ties: 0 } },
    { name: 'Bye', result: null, median: { result: 'W', points: 150 }, record: { wins: 1, losses: 0, ties: 0 } },
  ]);
  assert.deepEqual(overall, { wins: 2, losses: 1, ties: 0 });
  assert.equal(lines[0], 'W+L SFB · 228.82 · 3-3');
  assert.equal(lines[1], 'W Bye · 150.00 · 1-0');
}

// Handler guards.
function call(query, headers = {}) {
  return new Promise((resolve) => {
    const res = { status(c) { this.code = c; return this; }, json(b) { resolve({ code: this.code, body: b }); } };
    handler({ query, headers }, res);
  });
}
delete process.env.GAMETIME_CHECK_SECRET;
assert.equal((await call({})).code, 500);
process.env.GAMETIME_CHECK_SECRET = 's';
process.env.PUSHOVER_APP_TOKEN = 't';
process.env.PUSHOVER_USER_KEY = 'u';
assert.equal((await call({}, { authorization: 'Bearer wrong' })).code, 401);
assert.equal((await call({ key: 's' })).code, 401, 'the secret in ?key= is refused');
assert.equal((await call({ week: '99' }, { authorization: 'Bearer s' })).body.sent, false);

// ---- Stored results (the sync's `weekResult`, read by the Weekly Summary).
{
	const k = nflKickoffUtc(2026); // Thu 2026-09-10 00:00 UTC
	// Week 11 ends Monday night Nov 23; the window opens Tue 08:00 UTC, past
	// any Monday game, and closes Thu 08:00 UTC.
	assert.equal(storableResultWeek(new Date('2026-11-24T02:00:00Z'), k), null, 'Monday 8 PM Central: MNF still on, finishedWeek alone would say 11');
	assert.equal(finishedWeek(new Date('2026-11-24T02:00:00Z'), k), 11, '(the push\'s own window does open then)');
	assert.equal(storableResultWeek(new Date('2026-11-24T07:59:00Z'), k), null);
	assert.equal(storableResultWeek(new Date('2026-11-24T08:00:00Z'), k), 11, 'Tuesday 08:00 UTC: open');
	assert.equal(storableResultWeek(new Date('2026-11-25T04:17:00Z'), k), 11, 'Tuesday night Central sync');
	assert.equal(storableResultWeek(new Date('2026-11-26T07:59:00Z'), k), 11, 'still open into Wednesday night');
	assert.equal(storableResultWeek(new Date('2026-11-26T08:00:00Z'), k), null, 'Thursday 08:00 UTC: closed');

	assert.equal(weekResultEntry(2026, 11, null), null, 'no result (bye, unscored): nothing stored');
	assert.deepEqual(weekResultEntry(2026, 11, { result: 'W', points: 120.5, oppPoints: 99 }), { season: '2026', week: 11, result: 'W', points: 120.5, oppPoints: 99 });
	assert.deepEqual(weekResultEntry('2026', 11, { result: 'L', points: 1, oppPoints: 2 }, { result: 'W', points: 1 }).median, { result: 'W' });

	// Points rounded to the hundredth, on the way in and when carried.
	const summed = mflWeekMatchups({ weeklyResults: { matchup: { franchise: [
		{ id: '1', player: [{ status: 'starter', score: '60.7' }, { status: 'starter', score: '37.1' }] },
		{ id: '2', player: [{ status: 'starter', score: '50.1' }, { status: 'starter', score: '40.2' }] },
	] } } });
	const r = myResult(summed, '1');
	assert.notEqual(r.points, 97.8, '(the float tail this guards against)');
	assert.equal(weekResultEntry(2026, 11, r).points, 97.8);
	assert.equal(weekResultEntry(2026, 11, r).oppPoints, 90.3);
	assert.deepEqual(carriedWeekResult({ season: '2026', week: 11, result: 'L', points: 90, oppPoints: 97.80000000000001 }), { season: '2026', week: 11, result: 'L', points: 90, oppPoints: 97.8 });
	assert.equal(carriedWeekResult(null), null);

	assert.equal(needsWeekResult(null, 2026, 11), true);
	assert.equal(needsWeekResult({ season: '2026', week: 10 }, 2026, 11), true, 'last week stored: ask');
	assert.equal(needsWeekResult({ season: '2026', week: 11 }, 2026, 11), false, 'this week stored: never asked again');
	assert.equal(needsWeekResult({ season: '2025', week: 11 }, 2026, 11), true, 'last season\'s week 11: ask');
}

console.log('weekly results: ok');
