// Unit test for the cross-league problems digest — computeLeagueProblems /
// computeProblemsDigest / parseLineupMinimums / rosterLimitProblems in
// myffl.html, the strip above the grid that collects everything needing
// attention across all leagues — and parseRosterLimits in
// scripts/lib/providers.mjs, the sync-side half of the same feature.
//
// Every decision pinned here is a *noise* decision, and noise failures are the
// quiet kind: a digest that flags too much doesn't error, it just trains the
// reader to stop looking at it, which is the same as not having one. The
// choices that keep it quiet:
//
//   - scoringError / standingsError / lineupError never appear — "No live
//     scoring available yet" is the normal preseason state on nearly every
//     league and MFL 429s heal on the next sync. Only the roster-level
//     `error` does, because that one means the whole card is stale fallback
//     rendering as fresh;
//   - Questionable starters are not flagged (the floor is Doubtful), and an
//     unrecognised designation ranks below the floor rather than above it;
//   - RET is flagged via INJURY_SETTLED, and COVID via DIGEST_ALSO_FLAGGED —
//     both sit at extreme ends of INJURY_SEVERITY (see its comment) where the
//     plain severity-floor check alone no longer reaches them;
//   - absence of lineup data reads as "not asked", never as an empty lineup;
//   - a mid-draft league, a league still on last season, and a league with
//     no rostered players at all get no lineup checks — a true answer about
//     a nonsense lineup is still noise, and an empty roster is how a
//     pre-draft ESPN league shows up, since ESPN never sets draftInProgress;
//   - each starter yields at most one row, worst problem first: the slot
//     beats the injury beats the bye;
//   - the required-starters check uses the *minimum* implied by the
//     requirement string, so it can miss a short lineup but never flag a
//     legal one, and best-ball "0-N" strings can never fire it;
//   - roster-limit checks (rosterSize/taxiSquad/injuredReserve/per-position,
//     off MFL's TYPE=league — see parseRosterLimits) run independently of
//     the lineup-pilot gate, since a salary-cap or draft-only league with no
//     lineup editor still has a roster that can go over its limits; they
//     share the lineup checks' mid-draft and trailing-season gates but not
//     its lineup-data gate, and a roster over more than one limit at once
//     gets one row per limit rather than a single collapsed line;
//   - a starter whose own NFL game has already started (live or final) gets
//     no row at all, whatever the sync says about his slot or injury status —
//     the lineup is locked either way, so flagging it describes nothing
//     anyone can still act on (see playerGameStarted);
//   - every per-starter check waits until gameStatesAttempted is true before
//     answering at all, rather than guessing "nobody's started" the instant
//     the page loads and correcting itself a render later — that guess-then-
//     correct was itself a noise source, flashing an already-moot row on
//     every single page load. League-level checks (sync error, roster
//     limits, empty/short lineup) are unaffected — they have no per-starter
//     game clock to wait on;
//   - every lineup row, per-starter and empty/short alike, is held from
//     Tuesday until the weekly rollover cutoff (Wednesday 7 PM Central), when
//     the synced lineup is already next week's but the manager doesn't yet
//     treat that week as open. The cutoff setting lives only in
//     providers.mjs (WEEKLY_ROLLOVER_CUTOFF) and reaches the page through
//     the snapshot; the page's copy of the comparison logic is pinned
//     hour-by-hour against isPastWeeklyRolloverCutoff for more than one
//     setting, and a snapshot without the field holds nothing.
//
// As in test-injury-exposure.mjs there is no DOM here: the page's script
// block is evaluated in a vm with the browser globals stubbed, so this runs
// the real source rather than a copy of it.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { parseRosterLimits, isPastWeeklyRolloverCutoff, startingLineupSize, WEEKLY_ROLLOVER_CUTOFF } from './lib/providers.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = fs.readFileSync(path.join(root, 'myffl.html'), 'utf8');
const scriptSource = html.match(/<script>([\s\S]*)<\/script>/)[1];

function fakeElement() {
	return {
		value: '', textContent: '', disabled: false, dataset: {}, style: {},
		classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
		addEventListener() {}, removeEventListener() {},
		appendChild: (child) => child, removeChild: (child) => child,
		insertBefore: (child) => child, remove() {}, focus() {}, setAttribute() {},
		querySelector: () => null, querySelectorAll: () => [], closest: () => null,
	};
}

const context = {
	console,
	localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
	setTimeout, clearTimeout, setInterval, clearInterval,
	document: {
		addEventListener() {},
		getElementById: () => fakeElement(),
		createElement: () => fakeElement(),
		createTextNode: () => fakeElement(),
		querySelector: () => null,
		querySelectorAll: () => [],
		visibilityState: 'visible',
		body: fakeElement(),
	},
	window: { addEventListener() {} },
	fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
};
vm.createContext(context);
vm.runInContext(scriptSource, context);
// Every test below exercises the steady state — a moment after page load,
// once refreshDigestGameStates has settled — except the dedicated section
// pinning the pre-settle behavior itself, which passes `attempted: false`
// explicitly rather than touching this module flag. gameStatesAttempted is a
// `let` binding, so (like leagueConfig in test-admin-dirty.mjs) it has to be
// set by running a snippet inside the vm rather than through the context
// object.
vm.runInContext('gameStatesAttempted = true;', context);

const { computeLeagueProblems, computeProblemsDigest, parseLineupMinimums, rosterLimitProblems } = context;

// The real cutoff check, kept for the agreement test below, then swapped on
// the vm's global for one that always says "past the cutoff" — otherwise
// every lineup assertion in this file would fail whenever the suite happens
// to run between Tuesday and Wednesday 7 PM Central. computeLeagueProblems
// reads it through its defaulted `pastCutoff` parameter, which resolves the
// global binding at call time, so the swap reaches it. The held case is
// tested by passing `pastCutoff: false` explicitly.
const pastWeeklyRolloverCutoff = context.pastWeeklyRolloverCutoff;
context.pastWeeklyRolloverCutoff = () => true;

// DIGEST_ALERT_KINDS is a top-level `const` in the page's script block, which
// doesn't land on the vm context's global the way a function declaration
// does — so it's read out of the source itself instead, the same workaround
// test-power-rank.mjs uses for POWER_PROJECTION_STALE_DAYS.
const DIGEST_ALERT_KINDS = JSON.parse(
	scriptSource.match(/DIGEST_ALERT_KINDS = (\[[^\]]*\])/)[1].replace(/'/g, '"')
);

// A league with lineup data, current season, draft settled — the state where
// every lineup check is live. Overrides carve out the special cases.
function league(overrides = {}) {
	return {
		id: 'L1',
		name: 'Test League',
		season: '2026',
		draftInProgress: false,
		lineupWeek: '1',
		startingLineup: '1 QB, 2 RB, 3 WR, 1 TE, 1 PK, 1 Def',
		starters: [],
		players: [],
		...overrides,
	};
}

// Ids 1-9 fill the default requirement ('1 QB, 2 RB, 3 WR, 1 TE, 1 PK, 1
// Def') exactly, so a lineup of players 1-9 is legal by position as well as
// by count; any other id is a plain RB.
const DEFAULT_LINEUP_POSITIONS = ['QB', 'RB', 'RB', 'WR', 'WR', 'WR', 'TE', 'PK', 'Def'];
function player(id, { injury = null, slot = 'ROSTER', bye = '8', part = null, position = DEFAULT_LINEUP_POSITIONS[Number(id) - 1] || 'RB' } = {}) {
	return {
		id,
		name: `Player ${id}`,
		position,
		team: 'BUF',
		status: slot,
		bye,
		injuryStatus: injury,
		injuryDetail: part ? { part } : null,
	};
}

const YEAR = 2026;
// Results cross the vm boundary as foreign-realm arrays, whose prototype
// strict deep-equality rejects — copy into host arrays before comparing.
const kinds = (problems) => [...problems].map((p) => p.kind);

// ---- What counts as an injury problem ------------------------------------

{
	// Q is below the floor; D, O, IR are at or above it; XX is a designation
	// the vocabulary has never seen and must land under the floor, not over.
	const l = league({
		starters: ['1', '2', '3', '4', '5'],
		startingLineup: null,
		players: [
			player('1', { injury: 'Q' }),
			player('2', { injury: 'D' }),
			player('3', { injury: 'O', part: 'Knee' }),
			player('4', { injury: 'IR' }),
			player('5', { injury: 'XX' }),
		],
	});
	const problems = computeLeagueProblems(l, YEAR);
	assert.deepEqual(kinds(problems), ['injury', 'injury', 'injury'], 'D/O/IR flagged; Q and unknown are not');
	assert.deepEqual([...problems].map((p) => p.player.id), ['2', '3', '4']);
	assert.match(problems[1].label, /listed O — Knee/, 'body part rides along when the report carries one');
	assert.match(problems[0].label, /week 1/, 'label names the week the lineup is for');
}

{
	// RET sits at the very bottom of INJURY_SEVERITY (least likely of anything
	// to return) and is also in INJURY_SETTLED — either one would flag it here,
	// but the settled list is what actually does the work, since Loss
	// Exposure's own ordering never has to run for the digest to still catch
	// a retired starter.
	const l = league({ starters: ['1'], startingLineup: null, players: [player('1', { injury: 'RET' })] });
	assert.deepEqual(kinds(computeLeagueProblems(l, YEAR)), ['injury'], 'RET flagged via the settled list');
}

{
	// COVID sits at the bottom of INJURY_SEVERITY's live half now — deprioritized
	// on Injury Exposure because it's rare, but a starter who's actually out
	// for COVID is still exactly what this digest exists to catch. It isn't
	// settled and its severity rank alone no longer clears the floor, so
	// DIGEST_ALSO_FLAGGED is what catches it instead — this pins that it still
	// does.
	const l = league({ starters: ['1'], startingLineup: null, players: [player('1', { injury: 'COVID' })] });
	assert.deepEqual(kinds(computeLeagueProblems(l, YEAR)), ['injury'], 'COVID flagged via DIGEST_ALSO_FLAGGED');
}

// ---- The slot beats the injury beats the bye ------------------------------

{
	// A healthy taxi-squad player in the lineup is the slot's problem; an
	// IR-slot player who is also on the injury report is ONE problem, not
	// two; an Out player on bye is the injury row alone.
	const l = league({
		lineupWeek: '8',
		starters: ['1', '2', '3'],
		startingLineup: null,
		players: [
			player('1', { slot: 'TAXI_SQUAD' }),
			player('2', { slot: 'INJURED_RESERVE', injury: 'IR' }),
			player('3', { injury: 'O', bye: '8' }),
		],
	});
	const problems = computeLeagueProblems(l, YEAR);
	assert.deepEqual(kinds(problems), ['ineligible', 'ineligible', 'injury'], 'one row per starter, worst problem first');
	assert.match(problems[0].label, /Taxi Squad/, 'slot named with its display label, not its key');
	assert.match(problems[1].label, /Injured Reserve/);
}

{
	// A healthy starter whose bye matches the lineup week is flagged; the
	// comparison is numeric on both sides (the snapshot carries strings).
	const l = league({
		lineupWeek: 8,
		starters: ['1', '2'],
		startingLineup: null,
		players: [player('1', { bye: '8' }), player('2', { bye: '9' })],
	});
	const problems = computeLeagueProblems(l, YEAR);
	assert.deepEqual(kinds(problems), ['bye']);
	assert.equal(problems[0].player.id, '1');
}

// ---- A starter whose own game has already started gets no row at all -----
//
// The Kyler-Murray case: an injury picked up mid-game (or just after) still
// carries the same designation for the rest of that week, but by then the
// lineup is locked and there's nothing left an edit could fix — so the row
// is dropped entirely rather than rendered as if it still mattered. `games`
// is computeLeagueProblems' third, normally-defaulted parameter — passed
// explicitly here since the page's own liveGames global isn't reachable
// from outside the vm (see the DIGEST_ALERT_KINDS comment above).

{
	const roster = [player('1', { injury: 'O' })];
	const l = league({ starters: ['1'], startingLineup: null, players: roster });
	assert.deepEqual(kinds(computeLeagueProblems(l, YEAR, {})), ['injury'], 'no game data at all: still flagged');
	assert.deepEqual(
		kinds(computeLeagueProblems(l, YEAR, { BUF: { state: 'pre' } })),
		['injury'],
		"game hasn't kicked off yet: still flagged"
	);
	assert.equal(computeLeagueProblems(l, YEAR, { BUF: { state: 'in' } }).length, 0, 'game live: nothing left to fix');
	assert.equal(computeLeagueProblems(l, YEAR, { BUF: { state: 'post' } }).length, 0, 'game already final: nothing left to fix');
}

{
	// The gate applies to an ineligible-slot row the same way — once the
	// game is underway the slot can't be fixed by editing the lineup either.
	const roster = [player('1', { slot: 'TAXI_SQUAD' })];
	const l = league({ starters: ['1'], startingLineup: null, players: roster });
	assert.equal(computeLeagueProblems(l, YEAR, { BUF: { state: 'in' } }).length, 0, 'ineligible-slot row is suppressed too');
}

// ---- Before refreshDigestGameStates has settled, per-starter checks wait --
//
// The bug this section pins: on every page load, computeLeagueProblems used
// to run with `games` still {} because the one-shot NFL-scoreboard fetch
// hasn't answered yet — indistinguishable from "confirmed nobody's game has
// started" — so an injury/ineligible/bye row would flash on screen and then
// vanish a moment later once the real answer came in and the page
// re-rendered. `attempted` (computeLeagueProblems' fourth, normally-
// defaulted parameter, gameStatesAttempted in production) is what tells the
// difference between "haven't asked" and "asked and nothing's live" — passed
// explicitly false here, the same way `games` is passed explicitly above,
// since gameStatesAttempted itself isn't reachable from outside the vm.

{
	const roster = [player('1', { injury: 'O' })];
	const l = league({ starters: ['1'], startingLineup: null, players: roster });
	// Even with a `games` map that would otherwise clear this player (state
	// 'pre', or simply no entry for his team), attempted:false must still
	// suppress the row rather than guessing either way.
	assert.equal(computeLeagueProblems(l, YEAR, {}, false).length, 0, 'not attempted yet: no per-starter row, not even a correct one');
	assert.equal(computeLeagueProblems(l, YEAR, { BUF: { state: 'pre' } }, false).length, 0, 'still nothing before the fetch has settled');
	assert.deepEqual(kinds(computeLeagueProblems(l, YEAR, {}, true)), ['injury'], 'once attempted, the same league answers normally again');
}

{
	// The ineligible-slot and bye checks wait the same way.
	const ineligible = league({ starters: ['1'], startingLineup: null, players: [player('1', { slot: 'TAXI_SQUAD' })] });
	assert.equal(computeLeagueProblems(ineligible, YEAR, {}, false).length, 0, 'ineligible-slot row also waits');

	const onBye = league({ lineupWeek: 8, starters: ['1'], startingLineup: null, players: [player('1', { bye: '8' })] });
	assert.equal(computeLeagueProblems(onBye, YEAR, {}, false).length, 0, 'bye row also waits, even though it never depended on game state');
}

{
	// League-level checks are NOT gated on `attempted` — they have nothing to
	// do with any individual player's game clock, so they must keep showing
	// immediately rather than waiting on a fetch that's irrelevant to them.
	const roster = [player('1', { injury: 'O' })];
	const broken = league({ starters: ['1'], startingLineup: null, players: roster, error: 'ESPN request failed (401)' });
	assert.deepEqual(kinds(computeLeagueProblems(broken, YEAR, {}, false)), ['sync'], 'a sync error still shows immediately');

	const empty = league({ starters: [], players: [player('1')] });
	assert.deepEqual(kinds(computeLeagueProblems(empty, YEAR, {}, false)), ['empty'], 'an empty lineup still shows immediately');

	const roster9 = Array.from({ length: 9 }, (_, i) => player(String(i + 1)));
	const short = league({ starters: ['1', '2', '3', '4', '5', '6', '7'], players: roster9 });
	// Players 1-7 leave the PK and Def slots empty, which is two more facts.
	assert.deepEqual(kinds(computeLeagueProblems(short, YEAR, {}, false)), ['short', 'invalid-lineup', 'invalid-lineup'], 'a short lineup still shows immediately');
}

// ---- Absence of lineup data is "not asked", never "empty lineup" ----------

{
	// No starters array at all (the fifteen leagues that aren't lineup
	// pilots) and a lineup fetch that failed (starters: null) both yield no
	// lineup problems, however hurt the roster is. lineupError itself is
	// deliberately NOT a digest row — transient, retried in 4 hours, and
	// shown on its own card.
	const roster = [player('1', { injury: 'IR' })];
	assert.equal(computeLeagueProblems(league({ starters: undefined, lineupWeek: null, players: roster }), YEAR).length, 0);
	assert.equal(
		computeLeagueProblems(league({ starters: null, lineupWeek: null, lineupError: 'MFL request failed (429)', players: roster }), YEAR).length,
		0,
		'a failed lineup fetch is not a digest row'
	);
}

{
	// An actually-empty lineup where the fetch succeeded IS a row — red, not
	// gold — and the short check doesn't stack on top of it. A rostered
	// player who simply wasn't started is what makes this "empty", not
	// "nothing to start" (see the empty-roster case below).
	const roster = [player('1', { injury: null })];
	const problems = computeLeagueProblems(league({ starters: [], players: roster }), YEAR);
	assert.deepEqual(kinds(problems), ['empty']);
	assert.match(problems[0].label, /No starters set for week 1/);
}

{
	// A league with no rostered players at all gets no lineup checks either
	// — the pre-draft case, most visible on ESPN, whose draftInProgress is
	// never set at all (only MFL and Sleeper populate it), so a startup
	// league sitting on an empty roster would otherwise be flagged "No
	// starters set" for a lineup there's nothing yet to fill.
	const empty = league({ starters: [], players: [] });
	assert.equal(computeLeagueProblems(empty, YEAR).length, 0, 'no rostered players: nothing to start, so no lineup problems');
}

// ---- Mid-draft and last-season leagues get no lineup checks ---------------

{
	const roster = [player('1', { injury: 'O' })];
	const drafting = league({ draftInProgress: true, starters: ['1'], players: roster, error: 'boom' });
	assert.deepEqual(kinds(computeLeagueProblems(drafting, YEAR)), ['sync'], 'mid-draft: lineup checks suppressed, sync error still reported');

	const trailing = league({ season: '2025', starters: ['1'], players: roster });
	assert.equal(computeLeagueProblems(trailing, YEAR).length, 0, 'last season\'s lineup is not this week\'s problem');

	// A snapshot from before leagues carried `season` has no answer here —
	// NaN comparisons are false, so the checks stay on rather than silently
	// switching off for every league at once.
	const preSeason = league({ season: undefined, starters: ['1'], startingLineup: null, players: roster });
	assert.deepEqual(kinds(computeLeagueProblems(preSeason, YEAR)), ['injury'], 'missing season data keeps the checks');
}

// ---- Which sync errors surface --------------------------------------------

{
	const noisy = league({
		starters: undefined,
		lineupWeek: null,
		scoringError: 'No live scoring available yet',
		standingsError: 'MFL request failed (429)',
		rankingsError: 'no key',
	});
	assert.equal(computeLeagueProblems(noisy, YEAR).length, 0, 'scoring/standings/rankings errors never reach the digest');

	const broken = league({ starters: undefined, lineupWeek: null, error: 'ESPN request failed (401)' });
	const problems = computeLeagueProblems(broken, YEAR);
	assert.deepEqual(kinds(problems), ['sync'], 'the roster-level error does — stale data renders exactly like fresh');
	assert.match(problems[0].label, /ESPN request failed/);
}

// ---- The required-starters floor ------------------------------------------

{
	assert.equal(parseLineupMinimums('1 QB, 2 RB, 3 WR, 1 TE, 1 PK, 1 Def'), 9);
	assert.equal(parseLineupMinimums('1 QB, 2-3 RB, 2-3 WR, 1-2 TE, 1 PK, 1 Def'), 8, 'flex slots count their lower bound');
	assert.equal(parseLineupMinimums('0-2 QB, 0-8 RB, 0-8 WR, 0-8 TE'), 0, 'best-ball strings sum to zero and can never fire');
	assert.equal(parseLineupMinimums(null), null);
	assert.equal(parseLineupMinimums('TBD'), null, 'unparseable means no check, not a zero-slot lineup');
}

{
	const roster = Array.from({ length: 9 }, (_, i) => player(String(i + 1)));
	const short = league({ starters: ['1', '2', '3', '4', '5', '6', '7'], players: roster });
	const problems = computeLeagueProblems(short, YEAR);
	assert.deepEqual(kinds(problems), ['short', 'invalid-lineup', 'invalid-lineup'], 'the two empty slots (PK, Def) are separate rows');
	assert.match(problems[0].label, /Only 7 of at least 9/);

	const legal = league({ starters: roster.map((p) => p.id), players: roster });
	assert.equal(computeLeagueProblems(legal, YEAR).length, 0, 'a full lineup is silent');

	const noRequirement = league({ starters: ['1'], startingLineup: null, players: roster });
	assert.equal(computeLeagueProblems(noRequirement, YEAR).length, 0, 'no requirement string, no short check');
}

// ---- Starter ids that don't resolve ---------------------------------------

{
	// A same-sync race between MFL's lineup and roster exports: the id is
	// skipped silently rather than crashing or fabricating a row about a
	// player nobody can name.
	const l = league({ starters: ['999'], startingLineup: null, players: [player('1')] });
	assert.equal(computeLeagueProblems(l, YEAR).length, 0);
}

// ---- parseRosterLimits (sync-side: scripts/lib/providers.mjs) -------------
//
// Shaped from what probe-roster-validity.yml actually returned for OSD in
// August 2026: rosterSize/taxiSquad/injuredReserve as bare numeric strings,
// rosterLimits.position as an array of { name, limit } with "min-max"
// strings identical in shape to starters.position.limit.
function mflLeague(overrides = {}) {
	return {
		league: {
			rosterSize: '28',
			taxiSquad: '4',
			injuredReserve: '0',
			rosterLimits: {
				position: [
					{ name: 'QB', limit: '0-23' },
					{ name: 'RB', limit: '0-23' },
					{ name: 'WR', limit: '0-23' },
					{ name: 'TE', limit: '0-23' },
					{ name: 'PK', limit: '0-23' },
					{ name: 'Def', limit: '0-23' },
				],
			},
			...overrides,
		},
	};
}

{
	const parsed = parseRosterLimits(mflLeague());
	assert.deepEqual(parsed, {
		size: 28,
		taxi: 4,
		ir: 0,
		position: [
			{ position: 'QB', max: 23 }, { position: 'RB', max: 23 }, { position: 'WR', max: 23 },
			{ position: 'TE', max: 23 }, { position: 'PK', max: 23 }, { position: 'Def', max: 23 },
		],
	}, 'matches the real OSD shape the probe returned, numbers coerced from strings');
}

{
	// A redraft league that simply doesn't offer an IR slot — a real MFL
	// shape, not a hypothetical — still has a real rosterSize worth checking.
	// Missing pieces are nulled individually rather than failing the object.
	const parsed = parseRosterLimits(mflLeague({ injuredReserve: undefined, rosterLimits: undefined }));
	assert.deepEqual(parsed, { size: 28, taxi: 4, ir: null, position: [] });
}

{
	// MFL flattens a single-item array to a bare object elsewhere in this
	// codebase (starters.position does the same) — must be handled the same
	// way here rather than only ever seeing arrays in practice.
	const parsed = parseRosterLimits(mflLeague({ rosterLimits: { position: { name: 'QB', limit: '0-4' } } }));
	assert.deepEqual(parsed.position, [{ position: 'QB', max: 4 }]);
}

{
	// The regression this exists to catch. Confirmed on the real API by
	// probe-roster-validity.yml against a second live league (Wise Guys, a
	// salary-cap/auction league) after the first fix shipped a bug: MFL
	// returns "0-0" for every position on an auction-format league, meaning
	// "no per-position cap is configured" — the same off-switch
	// startingSlotCounts already recognises for the starting-lineup node,
	// one function up in this file. Treating "0-0" as a real limit of zero
	// turned a legal three-quarterback roster into "3 over the 0 limit" on
	// the live site before this was caught.
	const parsed = parseRosterLimits(mflLeague({
		rosterSize: '23', taxiSquad: '50', injuredReserve: '50',
		rosterLimits: { position: [
			{ name: 'QB', limit: '0-0' }, { name: 'RB', limit: '0-0' },
			{ name: 'WR', limit: '0-0' }, { name: 'TE', limit: '0-0' },
		] },
	}));
	assert.deepEqual(parsed.position, [], '"0-0" positions are dropped entirely, not kept as a real zero limit');
	assert.equal(parsed.size, 23, 'the aggregate limits are untouched by this — only per-position entries can be "0-0"');
}

{
	// Nothing usable anywhere: null rather than an object of nulls, so the
	// caller's truthiness check (`league.rosterLimits && ...`) is the whole
	// gate and never needs to inspect the shape.
	assert.equal(parseRosterLimits({ league: {} }), null);
	assert.equal(parseRosterLimits({ league: { rosterLimits: { position: [{ name: 'QB', limit: 'garbage' }] } } }), null);
	assert.equal(parseRosterLimits(null), null);
}

// ---- rosterLimitProblems (page-side counting: myffl.html) -----------------

const rosterLimits = (overrides = {}) => ({ size: 28, taxi: 4, ir: 0, position: [], ...overrides });

{
	// The exact numbers probe-roster-validity.yml found for OSD: 29 ROSTER
	// players against a 28 limit, taxi and IR both exactly at their caps
	// (not over). One row, not three, since only one limit is actually
	// exceeded.
	const roster = Array.from({ length: 29 }, (_, i) => player(String(i + 1), { slot: 'ROSTER' }))
		.concat(Array.from({ length: 4 }, (_, i) => player(`t${i + 1}`, { slot: 'TAXI_SQUAD' })));
	const l = league({ rosterLimits: rosterLimits(), players: roster });
	const problems = rosterLimitProblems(l);
	assert.equal(problems.length, 1);
	assert.equal(problems[0].kind, 'roster-limit');
	assert.equal(problems[0].player, null);
	assert.match(problems[0].label, /Roster carries 29 players — 1 over the 28 limit/);
	assert.equal(problems[0].short, 'Roster 29 of 28 — 1 over', 'phones get the short form; label stays the full text');
}

{
	// Exactly at every limit is not over it — "at capacity" and "in
	// violation" are different states, and only the second is a problem.
	const roster = Array.from({ length: 28 }, (_, i) => player(String(i + 1), { slot: 'ROSTER' }))
		.concat(Array.from({ length: 4 }, (_, i) => player(`t${i + 1}`, { slot: 'TAXI_SQUAD' })));
	assert.equal(rosterLimitProblems(league({ rosterLimits: rosterLimits(), players: roster })).length, 0);
}

{
	// Over on taxi squad and IR simultaneously, roster size fine: two rows,
	// not a single summary line, because each is independently actionable
	// (drop a taxi stash vs. an IR designation is a different decision).
	const roster = [
		...Array.from({ length: 5 }, (_, i) => player(`t${i + 1}`, { slot: 'TAXI_SQUAD' })),
		...Array.from({ length: 2 }, (_, i) => player(`ir${i + 1}`, { slot: 'INJURED_RESERVE' })),
	];
	const problems = rosterLimitProblems(league({ rosterLimits: rosterLimits(), players: roster }));
	assert.equal(problems.length, 2);
	assert.match(problems[0].label, /Taxi squad carries 5 players — 1 over the 4 limit/);
	assert.match(problems[1].label, /Injured Reserve carries 2 players — 2 over the 0 limit/);
}

{
	// A per-position cap, exceeded — the case OSD's own rosterLimits did NOT
	// hit (every position there was 0-23 against far smaller real counts),
	// but the mechanism has to work when a league's cap is actually tight.
	const roster = Array.from({ length: 6 }, (_, i) => player(`q${i + 1}`, { slot: 'ROSTER' }));
	for (const p of roster) p.position = 'QB';
	const problems = rosterLimitProblems(league({ rosterLimits: rosterLimits({ size: 99, position: [{ position: 'QB', max: 4 }] }), players: roster }));
	assert.equal(problems.length, 1);
	assert.match(problems[0].label, /Roster carries 6 QB — 2 over the 4 limit/);
}

{
	// A limit that didn't parse (null) never fires — absence of data is not
	// evidence of a violation.
	const roster = Array.from({ length: 50 }, (_, i) => player(String(i + 1), { slot: 'ROSTER' }));
	assert.equal(rosterLimitProblems(league({ rosterLimits: rosterLimits({ size: null }), players: roster })).length, 0);
}

// ---- Roster-limit checks inside computeLeagueProblems ----------------------

{
	// The regression this whole placement guards against: a salary-cap or
	// draft-only league with NO lineup pilot (no starters array, no
	// lineupWeek) still gets its roster-limit check. Putting this check
	// after the lineup-data early return would silently turn it off for
	// every league but the three that happen to have a lineup editor.
	const roster = Array.from({ length: 29 }, (_, i) => player(String(i + 1), { slot: 'ROSTER' }));
	const noPilot = league({ starters: undefined, lineupWeek: null, startingLineup: null, rosterLimits: rosterLimits(), players: roster });
	const problems = computeLeagueProblems(noPilot, YEAR);
	assert.deepEqual(kinds(problems), ['roster-limit']);
}

{
	// Shares the lineup checks' two noise gates, not their lineup-data gate.
	const roster = Array.from({ length: 29 }, (_, i) => player(String(i + 1), { slot: 'ROSTER' }));
	const drafting = league({ draftInProgress: true, starters: undefined, lineupWeek: null, rosterLimits: rosterLimits(), players: roster, error: 'boom' });
	assert.deepEqual(kinds(computeLeagueProblems(drafting, YEAR)), ['sync'], 'mid-draft: roster-limit check suppressed too, sync error still reported');

	const trailing = league({ season: '2025', starters: undefined, lineupWeek: null, rosterLimits: rosterLimits(), players: roster });
	assert.equal(computeLeagueProblems(trailing, YEAR).length, 0, 'last season\'s roster count is not this week\'s problem either');
}

{
	// No rosterLimits at all — every Sleeper and ESPN league, always — is
	// simply not checked, not a crash from missing data.
	const roster = Array.from({ length: 99 }, (_, i) => player(String(i + 1), { slot: 'ROSTER' }));
	const l = league({ starters: undefined, lineupWeek: null, rosterLimits: undefined, players: roster });
	assert.equal(computeLeagueProblems(l, YEAR).length, 0);
}

{
	// A lineup-pilot league gets both kinds of row together: the roster-limit
	// check runs first (it's pushed before the lineup-data early return), an
	// injured starter still gets its own row afterward.
	const roster = Array.from({ length: 29 }, (_, i) => player(String(i + 1), { slot: 'ROSTER' }));
	roster[0] = player('1', { slot: 'ROSTER', injury: 'O' });
	const l = league({ starters: ['1'], startingLineup: null, rosterLimits: rosterLimits(), players: roster });
	assert.deepEqual(kinds(computeLeagueProblems(l, YEAR)), ['roster-limit', 'injury']);
}

{
	// A roster-limit violation renders as a red dot, not gold: it isn't a
	// judgment call the way a Questionable starter is — MFL's own deadline
	// forces the drop eventually regardless of what the manager decides.
	assert.ok(DIGEST_ALERT_KINDS.includes('roster-limit'));
}

// ---- The digest itself -----------------------------------------------------

{
	const clean = league({ id: 'A', starters: [], players: [] });
	clean.starters = Array.from({ length: 9 }, (_, i) => String(i + 1));
	clean.players = clean.starters.map((id) => player(id));
	const hurt = league({ id: 'B', starters: ['1'], startingLineup: null, players: [player('1', { injury: 'O' })] });
	const quiet = league({ id: 'C', starters: undefined, lineupWeek: null });

	const entries = computeProblemsDigest([clean, hurt, quiet], YEAR);
	assert.equal(entries.length, 1, 'only leagues with problems appear');
	assert.equal(entries[0].league.id, 'B');
	assert.equal(entries[0].problems.length, 1);

	assert.equal(computeProblemsDigest([clean, quiet], YEAR).length, 0, 'an all-clear digest is empty, which is what hides the strip');
	assert.equal(computeProblemsDigest(undefined, YEAR).length, 0, 'no leagues at all is also just quiet');
}

// ---- The weekly rollover cutoff -------------------------------------------

{
	// Before the cutoff, the synced lineup is already next week's: every
	// lineup row is held, whether it's per-starter or league-level.
	const hurt = league({ starters: ['1'], startingLineup: null, players: [player('1', { injury: 'D', part: 'Ankle' })] });
	assert.deepEqual(kinds(computeLeagueProblems(hurt, YEAR, {}, true, true)), ['injury'], 'past the cutoff: flagged');
	assert.equal(computeLeagueProblems(hurt, YEAR, {}, true, false).length, 0, 'before the cutoff: held');

	const empty = league({ starters: [], players: [player('1')] });
	assert.deepEqual(kinds(computeLeagueProblems(empty, YEAR, {}, true, true)), ['empty']);
	assert.equal(computeLeagueProblems(empty, YEAR, {}, true, false).length, 0, 'an empty lineup is held too');

	// Rows that don't belong to a week aren't held.
	const broken = league({ error: 'HTTP 429', starters: ['1'], startingLineup: null, players: [player('1', { injury: 'O' })] });
	assert.deepEqual(kinds(computeLeagueProblems(broken, YEAR, {}, true, false)), ['sync'], 'a sync error still shows before the cutoff');
}

{
	// The page's copy of the comparison must agree with the sync's at every
	// hour of a week, in both daylight and standard time, for the real
	// setting and for a moved one — the page has no imports, so this is what
	// keeps the two from drifting. :30 past each hour, plus :59 and :00
	// either side of each hour boundary.
	const weeks = ['2026-09-29T00:00:00Z', '2027-01-05T00:00:00Z'];
	const cutoffs = [WEEKLY_ROLLOVER_CUTOFF, { weekday: 'Tue', hourCT: 0 }, { weekday: 'Thu', hourCT: 21 }];
	let checked = 0;
	for (const cutoff of cutoffs) {
		for (const start of weeks) {
			for (let h = 0; h < 7 * 24; h++) {
				for (const offsetMin of [-1, 0, 30]) {
					const at = new Date(Date.parse(start) + h * 3600e3 + offsetMin * 60e3);
					assert.equal(
						pastWeeklyRolloverCutoff(at, { ...cutoff }),
						isPastWeeklyRolloverCutoff(at, cutoff),
						`myffl.html and providers.mjs disagree at ${at.toISOString()} for ${JSON.stringify(cutoff)}`,
					);
					checked++;
				}
			}
		}
	}
	assert.ok(checked > 3000);

	// The setting itself: Wednesday 7 PM Central.
	assert.equal(pastWeeklyRolloverCutoff(new Date('2026-09-23T23:59:00Z'), WEEKLY_ROLLOVER_CUTOFF), false, 'Wednesday 6:59 PM CDT: held');
	assert.equal(pastWeeklyRolloverCutoff(new Date('2026-09-24T00:00:00Z'), WEEKLY_ROLLOVER_CUTOFF), true, 'Wednesday 7:00 PM CDT: open');

	// No setting in the snapshot (one written before the field existed, or
	// none loaded yet) holds nothing, rather than hiding alerts.
	const tuesday = new Date('2026-09-22T18:00:00Z');
	assert.equal(pastWeeklyRolloverCutoff(tuesday, undefined), true, 'no cutoff in the snapshot: nothing held');
	assert.equal(pastWeeklyRolloverCutoff(tuesday, { weekday: 'Wednesday', hourCT: 19 }), true, 'an unreadable cutoff: nothing held');
	assert.equal(pastWeeklyRolloverCutoff(tuesday, { weekday: 'Wed', hourCT: '19' }), true, 'a non-integer hour: nothing held');

	// The page's default reads the snapshot's field.
	vm.runInContext("pageData = { weeklyRolloverCutoff: { weekday: 'Wed', hourCT: 19 } };", context);
	assert.equal(pastWeeklyRolloverCutoff(tuesday), false, 'defaults to pageData.weeklyRolloverCutoff');
	vm.runInContext('pageData = null;', context);
	assert.equal(pastWeeklyRolloverCutoff(tuesday), true, 'no snapshot yet: nothing held');

	// And the sync is what puts it there: the page has no other source.
	const syncSource = fs.readFileSync(path.join(root, 'scripts', 'fetch-rosters.mjs'), 'utf8');
	assert.match(syncSource, /weeklyRolloverCutoff: WEEKLY_ROLLOVER_CUTOFF,/, 'fetch-rosters.mjs no longer writes weeklyRolloverCutoff into the snapshot');
}

// ---- Lineup validity: positions and total size ----------------------------

{
	// The fixture's default requirement is '1 QB, 2 RB, 3 WR, 1 TE, 1 PK, 1
	// Def'; players 1-9 fill it exactly. 10+ are plain RBs.
	const roster = Array.from({ length: 12 }, (_, i) => player(String(i + 1)));
	const lineup = (ids, overrides = {}) => league({ starters: ids.map(String), players: roster, ...overrides });
	const rows = (l) => [...computeLeagueProblems(l, YEAR)].filter((p) => p.kind === 'invalid-lineup').map((p) => p.label);

	assert.deepEqual(rows(lineup([1, 2, 3, 4, 5, 6, 7, 8, 9])), [], 'a lineup that fills every slot is silent');

	// Swap the TE for a third RB: TE short, RB over.
	const wrong = rows(lineup([1, 2, 3, 4, 5, 6, 10, 8, 9]));
	assert.equal(wrong.length, 2);
	assert.ok(wrong.some((r) => /0 TE — needs 1/.test(r)), 'TE shortage named');
	assert.ok(wrong.some((r) => /3 RB — allows at most 2/.test(r)), 'RB overage named');
	assert.ok(wrong.every((r) => /week 1|Week 1/.test(r)), 'the week rides in the label');

	// Too many starters in total, when the league says how many it starts.
	const over = [...computeLeagueProblems(lineup([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], { lineupSize: 9 }), YEAR)];
	assert.ok(over.some((p) => /10 starters set for week 1 — the league starts 9/.test(p.label)));

	// lineupSize makes a one-short lineup visible even though the sum of
	// minimums (here 9 for a flex-free string) can't.
	const flexString = '1 QB, 2-3 RB, 2-3 WR, 1-2 TE, 1 PK, 1 Def'; // min-sum 8, count 9
	const eight = lineup([1, 2, 3, 4, 5, 6, 7, 8], { startingLineup: flexString });
	assert.deepEqual(kinds(computeLeagueProblems(eight, YEAR)).filter((k) => k === 'short'), [], 'without lineupSize the min-sum floor misses it');
	const eightKnown = lineup([1, 2, 3, 4, 5, 6, 7, 8], { startingLineup: flexString, lineupSize: 9 });
	assert.ok([...computeLeagueProblems(eightKnown, YEAR)].some((p) => p.kind === 'short' && /Only 8 of 9 starters/.test(p.label)), 'with lineupSize it is one short');

	// A flex league: 3 RB is inside 2-3, so it is not a position error.
	const flexLegal = lineup([1, 2, 10, 4, 5, 6, 7, 8, 9], { startingLineup: flexString, lineupSize: 9 });
	assert.deepEqual(rows(flexLegal), [], 'inside the flex-widened range is legal');

	// A position the league has no slot for.
	const kicker = lineup([1, 2, 3, 4, 5, 6, 7, 8, 9], { startingLineup: '1 QB, 2 RB, 3 WR, 1 TE, 1 Def' });
	assert.ok(rows(kicker).some((r) => /starts 1 PK — this league has no PK slot/.test(r)));

	// An unresolvable starter id: no position claims, but the count still runs.
	const ghost = league({ starters: ['1', '2', '3', '4', '5', '6', '7', '8', '99'], players: roster });
	assert.deepEqual(rows(ghost), [], 'an unresolved starter id never reads as a position shortage');

	// No requirement string (ESPN/Sleeper): nothing to judge against.
	assert.deepEqual(rows(lineup([1, 2, 3], { startingLineup: null })), []);

	// ESPN ships a position-level string that is looser than its real slot
	// rules (espnStartingLineupRequirement), so it filters the watchlist
	// picker but must never raise an invalid-lineup row.
	assert.deepEqual(rows(lineup([1, 2, 3, 4, 5, 6, 10, 8, 9], { provider: 'espn' })), [], 'an ESPN league never gets lineup-validity rows');
	assert.equal(rows(lineup([1, 2, 3, 4, 5, 6, 10, 8, 9], { provider: 'mfl' })).length, 2, 'the same lineup on MFL still does');

	// With the real slot list (startingSlots), ESPN and Sleeper get the count
	// checks against the number of slots. An empty slot is dropped from
	// `starters` by both, so one short is exactly one empty slot.
	const slots9 = ['QB', 'RB', 'RB', 'WR', 'WR', 'TE', 'RB+WR+TE', 'Def', 'PK'];
	for (const provider of ['espn', 'sleeper']) {
		const withSlots = (ids) => lineup(ids, { provider, startingSlots: slots9, startingLineup: provider === 'sleeper' ? null : '1 QB, 2-3 RB, 2-3 WR, 1-2 TE, 1 PK, 1 Def' });
		const shortRows = [...computeLeagueProblems(withSlots([1, 2, 3, 4, 5, 6, 7, 8]), YEAR)].filter((p) => p.kind === 'short');
		assert.equal(shortRows.length, 1, `${provider}: an empty slot is a short row`);
		assert.match(shortRows[0].label, /^Only 8 of 9 starters set for week 1$/);
		assert.ok(DIGEST_ALERT_KINDS.includes('short'), 'and a red one');
		assert.ok([...computeLeagueProblems(withSlots([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), YEAR)].some((p) => /10 starters set for week 1 — the league starts 9/.test(p.label)), `${provider}: more starters than slots`);
		assert.deepEqual(kinds(computeLeagueProblems(withSlots([1, 2, 3, 4, 5, 6, 7, 8, 9]), YEAR)), [], `${provider}: a full lineup is silent`);
		// Slot fit is never judged: the snapshot has one position per player
		// and both platforms let some players fill a second position's slot.
		// Four RBs and no TE would fail a fit check, and is still silent.
		assert.deepEqual(kinds(computeLeagueProblems(withSlots([1, 2, 3, 4, 5, 10, 11, 8, 9]), YEAR)), [], `${provider}: no slot-fit row, ever`);
	}

	// Best-ball strings have no lineup to set and floor at zero.
	assert.deepEqual(rows(lineup([1, 2, 3], { startingLineup: '0-2 QB, 0-8 RB, 0-8 WR, 0-8 TE' })).filter((r) => /needs/.test(r)), []);

	// An empty lineup is the 'empty' row alone, not a pile of shortages.
	assert.deepEqual(kinds(computeLeagueProblems(league({ starters: [], players: roster }), YEAR)), ['empty']);

	// Held until the weekly rollover cutoff like every other lineup row.
	assert.deepEqual(computeLeagueProblems(lineup([1, 2, 3]), YEAR, {}, true, false).length, 0);

	// Kicker and defense spellings differ across providers.
	assert.equal(context.lineupPositionKey('K'), 'PK');
	assert.equal(context.lineupPositionKey('DST'), 'DEF');
	assert.equal(context.lineupPositionKey('Def'), 'DEF');
	assert.ok(DIGEST_ALERT_KINDS.includes('invalid-lineup'), 'an invalid lineup is a red row');
}

{
	// The sync ships the lineup's total size (starters.count) beside the
	// requirement string; null when MFL doesn't say, never a guess.
	assert.equal(startingLineupSize({ league: { starters: { count: '9' } } }), 9);
	assert.equal(startingLineupSize({ league: { starters: {} } }), null);
	assert.equal(startingLineupSize({ league: { starters: { count: '' } } }), null);
	assert.equal(startingLineupSize({ league: { starters: { count: '0' } } }), null);
	assert.equal(startingLineupSize(null), null);
	const providerSource = fs.readFileSync(path.join(root, 'scripts', 'lib', 'providers.mjs'), 'utf8');
	assert.match(providerSource, /startingLineup,\n\s+lineupSize,/, 'fetchLeagueRoster no longer returns lineupSize');
}

{
	// Dismissals (digestRowsWithDismissals): keyed league -> "kind:playerId",
	// applied only logged in, and deleted only when a family that was actually
	// checked no longer raises the row -- "not being looked at" must never read
	// as "cleared", or a dismissal would evaporate every Monday.
	const store = new Map();
	context.localStorage = { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
	const setDismissals = (obj) => store.set('myfflDigestDismissals', JSON.stringify(obj));
	const injured = () => league({ starters: ['1'], players: [player('1', { injury: 'O' }), player('2')] });
	const digest = (lg) => {
		const r = context.digestRowsWithDismissals([lg], YEAR);
		return { rows: [...r.rows].filter((x) => x.key.startsWith('injury:')), stale: JSON.parse(JSON.stringify(r.stale)) };
	};

	assert.equal(context.digestProblemKey({ kind: 'injury', player: { id: '1' }, label: 'x' }), 'injury:1');
	assert.equal(context.digestProblemKey({ kind: 'short', player: null, label: 'Only 3 of 9' }), 'short:Only 3 of 9');

	vm.runInContext("authToken = 'tok';", context);
	setDismissals({ L1: { 'injury:1': '1' } });
	let out = digest(injured());
	assert.deepEqual(out.rows.map((r) => [r.key, r.dismissed]), [['injury:1', true]]);
	assert.equal(out.stale.length, 0);

	// Specific to the player: another player's injury is not dismissed.
	const two = league({ starters: ['1', '2'], players: [player('1', { injury: 'O' }), player('2', { injury: 'O' })] });
	assert.deepEqual(digest(two).rows.map((r) => [r.key, r.dismissed]), [['injury:1', true], ['injury:2', false]]);

	// Cleared problem: the player is healthy now, so the dismissal is stale...
	const healthy = league({ starters: ['1'], players: [player('1'), player('2')] });
	assert.deepEqual(digest(healthy).stale, [{ leagueId: 'L1', key: 'injury:1' }]);
	// ...but not while lineup rows are held before the rollover cutoff,
	context.pastWeeklyRolloverCutoff = () => false;
	assert.equal(digest(healthy).stale.length, 0);
	context.pastWeeklyRolloverCutoff = () => true;
	// ...nor before the game states have been asked,
	vm.runInContext('gameStatesAttempted = false;', context);
	assert.equal(digest(healthy).stale.length, 0);
	vm.runInContext('gameStatesAttempted = true;', context);
	// ...nor for a roster-level row on a league that is mid-draft.
	setDismissals({ L1: { 'roster-limit:Roster carries 30 players': '1' } });
	assert.equal(digest(league({ draftInProgress: true })).stale.length, 0);
	assert.equal(digest(league()).stale.length, 1);

	// Logged out: nothing dismissed, nothing pruned.
	setDismissals({ L1: { 'injury:1': '1' } });
	vm.runInContext('authToken = null;', context);
	out = digest(healthy);
	assert.equal(out.stale.length, 0);
	out = digest(injured());
	assert.equal(out.rows[0].dismissed, false);

	// The digest is login-only, and the per-league counts are its badges, so
	// logged out there are none (a badge would point at a strip that isn't there).
	store.delete('myfflDigestDismissals');
	context.__injured = injured();
	vm.runInContext(`pageData = { year: ${YEAR}, leagues: [__injured] };`, context);
	vm.runInContext('invalidateProblemCounts();', context);
	assert.deepEqual(JSON.parse(JSON.stringify(context.leagueProblemCounts())), {});
	vm.runInContext("authToken = 'tok'; invalidateProblemCounts();", context);
	assert.ok(context.leagueProblemCounts().L1 >= 1, 'logged in, the injured starter counts');
	vm.runInContext('authToken = null; pageData = null; invalidateProblemCounts();', context);
}

console.log('test-problems-digest: all assertions passed');
