// Start/sit advice in the problems digest — startSitRecommendation in
// myffl.html, raised by computeLeagueProblems as one gold 'start-sit' row per
// league: "Week N ECR: bench X, start Y".
//
// What is pinned, and why each matters (all of these fail silently):
//   - the two FantasyPros scales are never compared: RB/WR/TE compete on the
//     weekly overall rank (`weeklyEcr`), QB/K/DST only within their own
//     position (`weeklyPosEcr`) and keep their starter count, so a superflex
//     never gets "start a QB over a WR" off two unrelated numbers;
//   - the flex is decided against the real slots where the snapshot has them
//     (`startingSlots`, ESPN and Sleeper: a lineup is legal when its players
//     match one-to-one onto slots), else against MFL's requirement string plus
//     lineupSize; with neither, only like-for-like swaps, legal under any
//     slot layout. The slot parsers (espnStartingSlots, sleeperStartingSlots)
//     are pinned here too, on the real ESPN counts and Sleeper's real layout;
//   - a starter keeps his place unless beaten by MORE than his margin
//     (startSitMargin: 10% of his rank, floored at 3 places overall and 2
//     within a position; a tie keeps him), so coin-flip neighbours raise
//     nothing, and a gap counts for more near the top of a list than deep in it;
//   - unranked players are never moved or suggested; a starter on a bye, at the
//     injury floor or off the active roster is replaced and labelled why;
//   - kicked-off players are frozen on both sides;
//   - close options: bench players within the chosen replacement's own margin
//     are listed beside him ("start X (#60; or Y #62, Z #63)"), but only on his
//     scale, only if they also clear the player being benched, only if they
//     could take his place legally, at most START_SIT_MAX_OPTIONS, each once;
//   - free agents (`weeklyFreeAgents`, this week's list from the sync) compete
//     like bench players and can be the pick ("add and start", with a "roster
//     full, needs N drops" note when the limit is known), carrying their own
//     margin as a handicap for the roster move; a free-agent pick lists bench
//     players within his margin on those handicapped values as the no-drop
//     alternative ("or from your roster:"); unpicked, free agents are close
//     options marked FA (at most START_SIT_MAX_FA_OPTIONS); only for the
//     lineup's week, never someone on this roster or whose game has started;
//   - the dismissal key is the week and who to bench (dismissKey), never the
//     wording, which moves with every rank wobble and option;
//   - silent for best ball, draft-only, stale (league.error) rosters, a weekly
//     list for another week, an illegal lineup, and before game states load.
//
// Same vm approach as test-problems-digest.mjs: the page's real script runs
// with the browser globals stubbed.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { espnStartingSlots, sleeperStartingSlots } from './lib/providers.mjs';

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
		addEventListener() {}, getElementById: () => fakeElement(), createElement: () => fakeElement(),
		createTextNode: () => fakeElement(), querySelector: () => null, querySelectorAll: () => [],
		visibilityState: 'visible', body: fakeElement(),
	},
	window: { addEventListener() {} },
	fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
};
vm.createContext(context);
vm.runInContext(scriptSource, context);
const { computeLeagueProblems, startSitRecommendation } = context;

const DIGEST_ALERT_KINDS = JSON.parse(scriptSource.match(/DIGEST_ALERT_KINDS = (\[[^\]]*\])/)[1].replace(/'/g, '"'));
assert.ok(!DIGEST_ALERT_KINDS.includes('start-sit'), 'advice is a gold row, not a red one');

const YEAR = 2026;
const WEEK = '13';
let nextId = 1;
// p('WR', 40) is a healthy active-roster WR ranked #40 this week; QB/PK/Def
// ranks land in weeklyPosEcr as the sync puts them.
function p(position, rank, extra = {}) {
	const id = String(nextId++);
	const overall = ['RB', 'WR', 'TE'].includes(position);
	return {
		id, name: `${position} Player${id}`, position, team: 'BUF', status: 'ROSTER', bye: '7', injuryStatus: null,
		...(rank == null ? {} : overall ? { weeklyEcr: rank } : { weeklyPosEcr: rank }),
		...extra,
	};
}
// An MFL dynasty league, one RB/WR/TE flex: 1 QB, 2-3 RB, 2-3 WR, 1-2 TE, 1 PK, 1 Def, 9 starters.
function mfl(starters, bench, overrides = {}) {
	return {
		id: 'L', type: 'dynasty', provider: 'mfl', season: '2026', draftInProgress: false, tags: [],
		startingLineup: '1 QB, 2-3 RB, 2-3 WR, 1-2 TE, 1 PK, 1 Def', lineupSize: 9,
		lineupWeek: WEEK, weeklyEcrWeek: Number(WEEK),
		starters: starters.map((x) => x.id), players: [...starters, ...bench],
		...overrides,
	};
}
function baseStarters() {
	return [p('QB', 10), p('RB', 20), p('RB', 30), p('RB', 80), p('WR', 15), p('WR', 25), p('TE', 40), p('PK', 8), p('Def', 8)];
}
const advise = (league, games = {}) => startSitRecommendation(league, WEEK, games);

// ---- MFL: the flex is decided across RB/WR/TE ----------------------------
{
	const s = baseStarters();
	const te = p('TE', 60);
	const r = advise(mfl(s, [te]));
	assert.equal(r.kind, 'start-sit');
	assert.equal(r.player, null);
	assert.equal(r.label, `Week 13 ECR: bench ${s[3].name} (#80), start ${te.name} (#60)`, 'a TE can take the flex RB\'s place');
	assert.match(r.short, /^Wk 13: bench R\. Player\d+, start T\. Player\d+$/);
}
{
	const s = baseStarters();
	// The flex RB is #80: margin 8 (10% of 80).
	assert.equal(advise(mfl(s, [p('WR', 72)])), null, 'eight places better is a tie with the margin, and a tie keeps the starter');
	assert.ok(advise(mfl(s, [p('WR', 71)])), 'nine places is enough');
}
{
	// The margin scales with the starter's rank, and floors near the top.
	const flexAt = (rank) => [p('QB', 10), p('RB', 5), p('RB', 10), p('RB', rank), p('WR', 3), p('WR', 8), p('TE', 12), p('PK', 8), p('Def', 8)];
	assert.ok(advise(mfl(flexAt(20), [p('WR', 16)])), '#20 vs #16: four places clears the floor of 3');
	assert.equal(advise(mfl(flexAt(20), [p('WR', 17)])), null, '#20 vs #17: three places only ties the floor');
	assert.equal(advise(mfl(flexAt(120), [p('WR', 108)])), null, '#120 vs #108: twelve places ties 10% of 120');
	assert.ok(advise(mfl(flexAt(120), [p('WR', 107)])), '#120 vs #107 is enough');
	assert.equal(advise(mfl(flexAt(120), [p('WR', 116)])), null, 'the gap that counts at #20 is noise at #120');
	// Within a position: QB10's margin is the floor of 2, QB40's is 4.
	const qbAt = (rank) => [p('QB', rank), ...flexAt(30).slice(1)];
	assert.equal(advise(mfl(qbAt(10), [p('QB', 8)])), null, 'QB10 vs QB8 ties the floor');
	assert.ok(advise(mfl(qbAt(10), [p('QB', 7)])), 'QB10 vs QB7 is enough');
	assert.equal(advise(mfl(qbAt(40), [p('QB', 36)])), null, 'QB40 vs QB36 ties 10% of 40');
	assert.ok(advise(mfl(qbAt(40), [p('QB', 35)])), 'QB40 vs QB35 is enough');
}
{
	// No flex: 3 WR fixed. A WR on the bench can't displace an RB.
	const s = [p('QB', 10), p('RB', 20), p('RB', 90), p('WR', 15), p('WR', 25), p('WR', 35), p('TE', 40), p('PK', 5), p('Def', 5)];
	const l = mfl(s, [p('WR', 50)], { startingLineup: '1 QB, 2 RB, 3 WR, 1 TE, 1 PK, 1 Def' });
	assert.equal(advise(l), null, 'a position at its maximum takes no one from another');
}
{
	// The RB minimum holds: the only bench option over the margin is a WR,
	// but benching an RB would leave one, under the minimum of two.
	// WR allows up to 4 here, so only the RB minimum stands in the way.
	const s = [p('QB', 10), p('RB', 20), p('RB', 90), p('WR', 15), p('WR', 25), p('WR', 35), p('TE', 40), p('PK', 5), p('Def', 5)];
	const wide = { startingLineup: '1 QB, 2-3 RB, 2-4 WR, 1-2 TE, 1 PK, 1 Def' };
	assert.equal(advise(mfl(s, [p('WR', 50)], wide)), null, 'never under a position\'s minimum');
	assert.ok(advise(mfl(s, [p('RB', 50)], wide)), 'while an RB for the RB is fine');
}

// ---- Two scales are never compared ---------------------------------------
{
	// Superflex: 1-2 QB. A bench QB ranked QB2 is on a different scale from the
	// flex WR's overall #80, so the QB count stays as set...
	const s = [p('QB', 10), p('RB', 20), p('RB', 30), p('WR', 15), p('WR', 25), p('WR', 80), p('TE', 40), p('PK', 5), p('Def', 5)];
	const sf = { startingLineup: '1-2 QB, 2-3 RB, 2-3 WR, 1-2 TE, 1 PK, 1 Def', tags: ['Superflex'] };
	const qb2 = p('QB', 2);
	assert.equal(advise(mfl(s, [qb2], sf)).label, `Week 13 ECR: bench ${s[0].name} (QB10), start ${qb2.name} (QB2)`, 'no QB-for-WR call off two unrelated ranks: the WR at #80 stays');
	// ...while a QB-for-QB swap is still made, on the positional scale.
	const better = p('QB', 4);
	const r = advise(mfl(s, [better], sf));
	assert.equal(r.label, `Week 13 ECR: bench ${s[0].name} (QB10), start ${better.name} (QB4)`);
	assert.equal(advise(mfl(s, [p('QB', 8)], sf)), null, 'two positional places only ties the floor');
}
{
	const s = baseStarters();
	const k = p('PK', 1);
	assert.match(advise(mfl(s, [k])).label, /bench PK Player\d+ \(PK8\), start PK Player\d+ \(PK1\)$/, 'kickers swap within their own list');
	const d = p('Def', 1, { position: 'DEF' });
	assert.match(advise(mfl(s, [d])).label, /\(DEF8\).*\(DEF1\)$/, 'Def and DEF are the same slot');
}

// ---- ESPN and Sleeper: like-for-like only --------------------------------
for (const provider of ['espn', 'sleeper']) {
	const s = baseStarters();
	const extra = provider === 'sleeper' ? { startingLineup: undefined, lineupSize: undefined } : { lineupSize: undefined };
	assert.equal(advise(mfl(s, [p('WR', 40)], { provider, ...extra })), null, `${provider}: no cross-position flex call without the real slots`);
	const rb = p('RB', 40);
	assert.equal(advise(mfl(s, [rb], { provider, ...extra })).label, `Week 13 ECR: bench ${s[3].name} (#80), start ${rb.name} (#40)`, `${provider}: RB for RB is legal under any slot layout`);
}

// ---- Who can be moved ----------------------------------------------------
{
	const s = baseStarters();
	s[2].bye = WEEK;
	const rb = p('RB', 95);
	assert.match(advise(mfl(s, [rb])).label, /\(bye\), start RB Player\d+ \(#95\)$/, 'a starter on bye goes for any ranked replacement, labelled why');
	const s2 = baseStarters();
	s2[2].injuryStatus = 'O';
	assert.match(advise(mfl(s2, [p('RB', 95)])).label, /\(O\), start/, 'an Out starter is replaced');
	const s3 = baseStarters();
	s3[2].injuryStatus = 'Q';
	assert.equal(advise(mfl(s3, [p('RB', 95)])), null, 'a Questionable starter keeps his rank');
	const s4 = baseStarters();
	s4[2].status = 'TAXI_SQUAD';
	assert.match(advise(mfl(s4, [p('RB', 95)])).label, /\(taxi squad\), start/, 'a taxi player in the lineup is replaced');
}
{
	const s = baseStarters();
	assert.equal(advise(mfl(s, [p('RB', 40, { injuryStatus: 'D' })])), null, 'a Doubtful bench player is never suggested');
	assert.ok(advise(mfl(s, [p('RB', 40, { injuryStatus: 'Q' })])), 'a Questionable one can be');
	assert.equal(advise(mfl(s, [p('RB', 40, { status: 'TAXI_SQUAD' })])), null, 'nor anyone off the active roster');
	assert.equal(advise(mfl(s, [p('RB', 40, { bye: WEEK })])), null, 'nor anyone on a bye');
	assert.equal(advise(mfl(s, [p('RB', null)])), null, 'nor anyone the weekly list does not place');
}
{
	const s = baseStarters();
	delete s[3].weeklyEcr;
	assert.equal(advise(mfl(s, [p('RB', 40)])), null, 'an unranked healthy starter is kept: we can\'t tell he is worse');
}
{
	const s = baseStarters();
	s[3].team = 'KC';
	const games = { KC: { state: 'in' } };
	assert.equal(advise(mfl(s, [p('RB', 40)]), games), null, 'a starter whose game is under way is frozen');
	const s2 = baseStarters();
	assert.equal(advise(mfl(s2, [p('RB', 40, { team: 'KC' })]), { KC: { state: 'post' } }), null, 'so is a bench player whose game has started');
}

// ---- Two swaps read in matching order ------------------------------------
{
	const s = baseStarters();
	const rb = p('RB', 50);
	const k = p('PK', 1);
	const r = advise(mfl(s, [rb, k]));
	assert.equal(r.label, `Week 13 ECR: bench ${s[3].name} (#80) and ${s[7].name} (PK8), start ${rb.name} (#50) and ${k.name} (PK1)`);
}

// ---- Close options -------------------------------------------------------
{
	const s = baseStarters(); // flex RB at #80
	const te = p('TE', 60);
	const wr = p('WR', 62);
	const rb = p('RB', 63);
	const far = p('WR', 67);
	const r = advise(mfl(s, [far, rb, wr, te]));
	assert.equal(r.label, `Week 13 ECR: bench ${s[3].name} (#80), start ${te.name} (#60; or ${wr.name} #62, ${rb.name} #63)`, 'options within #60\'s margin of 6, best first; #67 is beyond it');
	assert.match(r.short, /^Wk 13: bench R\. Player\d+, start T\. Player\d+ \(or W\. Player\d+, R\. Player\d+\)$/);
}
{
	// An option must also clear the benched starter: #75 is close to #70, but
	// not 8 places better than #80.
	const s = baseStarters();
	const te = p('TE', 70);
	assert.equal(advise(mfl(s, [te, p('WR', 75)])).label, `Week 13 ECR: bench ${s[3].name} (#80), start ${te.name} (#70)`);
}
{
	// An option must be able to take the place legally: no flex, so a close WR
	// can't stand in for the RB coming in.
	const s = [p('QB', 10), p('RB', 20), p('RB', 80), p('WR', 15), p('WR', 25), p('WR', 35), p('TE', 40), p('PK', 8), p('Def', 8)];
	const rb = p('RB', 60);
	const l = mfl(s, [rb, p('WR', 61)], { startingLineup: '1 QB, 2 RB, 3 WR, 1 TE, 1 PK, 1 Def' });
	assert.equal(advise(l).label, `Week 13 ECR: bench ${s[2].name} (#80), start ${rb.name} (#60)`);
	// Like-for-like leagues (no slots, no MFL string) offer only the same position.
	const sleeper = mfl(s, [rb, p('WR', 61), p('RB', 62)], { provider: 'sleeper', startingLineup: undefined, lineupSize: undefined });
	assert.match(advise(sleeper).label, /\(#60; or RB Player\d+ #62\)$/);
}
{
	// At most START_SIT_MAX_OPTIONS (3), and never across scales.
	const s = baseStarters();
	const te = p('TE', 60);
	const r = advise(mfl(s, [te, p('WR', 61), p('WR', 62), p('RB', 63), p('TE', 64), p('QB', 11)]));
	assert.equal((r.label.match(/#6\d/g) || []).length, 4, 'the pick plus three options');
	assert.ok(!r.label.includes('QB'), 'a QB is never a close option for a flex player');
	// A positional swap lists positional options only.
	const qb = p('QB', 4);
	const q = advise(mfl(baseStarters(), [qb, p('QB', 5), p('WR', 1)]));
	assert.match(q.label, /and QB Player\d+ \(QB4; or QB Player\d+ QB5\)$/, "the QB pick lists only QB options, the WR pick none");
}
{
	// Two swaps: an option is listed once, under the first pick it fits.
	const s = baseStarters();
	s[2].bye = WEEK; // RB #30 on a bye, so two RBs go
	const a = p('RB', 50);
	const b = p('RB', 52);
	const c = p('RB', 53);
	const r = advise(mfl(s, [a, b, c]));
	assert.equal((r.label.match(new RegExp(c.name, 'g')) || []).length, 1, 'each option once');
}
{
	// The dismissal key is the week and who sits, so a rank wobble or a new
	// option does not raise a dismissed row afresh, but next week does.
	const s = baseStarters();
	const key = (l, wk = WEEK) => context.digestProblemKey(startSitRecommendation(l, wk, {}));
	const k1 = key(mfl(s, [p('TE', 60)]));
	const k2 = key(mfl(s.map((x, n) => (n === 3 ? { ...x, weeklyEcr: 85 } : x)), [p('TE', 58), p('WR', 61)]));
	assert.equal(k1, k2, 'same week, same player benched: same key');
	assert.equal(k1, `start-sit:w13:${s[3].id}`);
	assert.notEqual(key(mfl(s, [p('TE', 60)], { lineupWeek: '14', weeklyEcrWeek: 14 }), '14'), k1, 'a new week is a new decision');
}

// ---- Free agents ---------------------------------------------------------
// A free agent competes like a bench player and can be the pick ("add and
// start"), but carries his own margin as a handicap: adding him costs a roster
// move, so he must beat a bench player by his margin and a starter by both
// margins. Not picked, he can still be a close option, marked FA.
const fa = (name, position, rank, extra = {}) => ({ name, position, team: 'NYJ', rank, ...extra });
const withFa = (players, week = 13, extra = {}) => ({ weeklyFreeAgents: { week, players }, ...extra });
{
	// A free agent raises a row on his own when the lineup is otherwise right:
	// flex RB #80 (credited to 72) vs free WR #60 (handicapped to 66).
	const s = baseStarters();
	const r = advise(mfl(s, [], withFa([fa('Free Wr', 'WR', 60)])));
	assert.equal(r.label, `Week 13 ECR: bench ${s[3].name} (#80), add and start Free Wr (#60, FA)`);
	assert.match(r.short, /^Wk 13: bench R\. Player\d+, add and start F\. Wr \(FA\)$/);
	assert.equal(context.digestProblemKey(r), `start-sit:w13:${s[3].id}`, 'keyed on who sits, like any start-sit row');
	// #66 handicaps to 72.6: not enough against the starter's 72.
	assert.equal(advise(mfl(baseStarters(), [], withFa([fa('Free Wr', 'WR', 66)]))), null, 'a free agent must clear both margins');
	assert.ok(advise(mfl(baseStarters(), [], withFa([fa('Free Wr', 'WR', 65)]))), '#65 handicaps to 71.5 and does');
}
{
	// Against a bench player he needs his own margin: bench TE #64 beats free
	// WR #60 (66), so the TE is the pick and the free agent a close option.
	const s = baseStarters();
	const te = p('TE', 64);
	const r = advise(mfl(s, [te], withFa([fa('Free Wr', 'WR', 60)])));
	assert.equal(r.label, `Week 13 ECR: bench ${s[3].name} (#80), start ${te.name} (#64; FA: Free Wr #60)`);
	// Better than the bench once handicapped (#55 is 60.5 < 64): he is the
	// pick, and the bench TE, within his margin (5.5) on those same values,
	// is shown as the no-drop alternative.
	const te2 = p('TE', 64);
	const r2 = advise(mfl(baseStarters(), [te2], withFa([fa('Free Wr', 'WR', 55)])));
	assert.equal(r2.label.slice(r2.label.indexOf(', add')), `, add and start Free Wr (#55, FA; or from your roster: ${te2.name} #64)`);
	assert.match(r2.short, /add and start F\. Wr \(FA; or roster T\. Player\d+\)$/);
	// Far ahead of the bench (#40 is 44, margin 4): no bench alternative.
	const r3 = advise(mfl(baseStarters(), [p('TE', 64)], withFa([fa('Free Wr', 'WR', 40)])));
	assert.match(r3.label, /, add and start Free Wr \(#40, FA\)$/);
}
{
	// A starter on a bye with nobody on the bench: the wire fills the hole.
	const s = baseStarters();
	s[2].bye = WEEK;
	const r = advise(mfl(s, [], withFa([fa('Free Rb', 'RB', 95)])));
	assert.equal(r.label, `Week 13 ECR: bench ${s[2].name} (bye), add and start Free Rb (#95, FA)`);
}
{
	// A bench swap and an add together, and the roster note when it is full.
	const s = baseStarters();
	s[7].weeklyPosEcr = 12; // PK12
	const k = p('PK', 4);
	const both = mfl(s, [k], withFa([fa('Free Wr', 'WR', 50)], 13, { rosterLimit: 10 }));
	const r = advise(both);
	assert.match(r.label, new RegExp(`^Week 13 ECR: bench ${s[3].name} \\(#80\\) and ${s[7].name} \\(PK12\\), start ${k.name} \\(PK4\\), add and start Free Wr \\(#50, FA\\) — roster full, needs 1 drop$`));
	assert.match(r.short, / — roster full, needs 1 drop$/);
	assert.ok(!advise(mfl(baseStarters(), [p('PK', 4)], withFa([fa('Free Wr', 'WR', 50)], 13, { rosterLimit: 30 }))).label.includes('drop'), 'room on the roster: no note');
	assert.ok(!advise(mfl(baseStarters(), [], withFa([fa('Free Wr', 'WR', 50)]))).label.includes('drop'), 'no known limit: no note, never a guess');
}
{
	// Close options for a free-agent pick are other free agents.
	const r = advise(mfl(baseStarters(), [], withFa([fa('Free Wr', 'WR', 50), fa('Other Wr', 'WR', 53), fa('Far Wr', 'WR', 70)])));
	assert.match(r.label, /add and start Free Wr \(#50, FA; other FA: Other Wr #53\)$/);
	// At most two free-agent options beside a rostered pick.
	const many = advise(mfl(baseStarters(), [p('TE', 60)], withFa([fa('A One', 'WR', 61), fa('B Two', 'WR', 62), fa('C Three', 'WR', 63)])));
	assert.match(many.label, /\(#60; FA: A One #61, B Two #62\)$/);
}
{
	// Same scale and same slot rules as anyone: a free QB is never a flex
	// pick, and without a flex a free WR can't replace an RB.
	assert.equal(advise(mfl(baseStarters(), [], withFa([fa('Free Qb', 'QB', 1, { position: 'QB' })]))).label.includes('Free Qb'), true, 'a free QB1 can replace QB10, on the QB scale');
	const noFlex = [p('QB', 10), p('RB', 20), p('RB', 80), p('WR', 15), p('WR', 25), p('WR', 35), p('TE', 40), p('PK', 8), p('Def', 8)];
	assert.equal(advise(mfl(noFlex, [], withFa([fa('Free Wr', 'WR', 30)], 13, { startingLineup: '1 QB, 2 RB, 3 WR, 1 TE, 1 PK, 1 Def' }))), null);
}
{
	// Never a list for another week, someone already on this roster (the
	// list can be a day stale), or a free agent whose game has started.
	assert.equal(advise(mfl(baseStarters(), [], withFa([fa('Free Wr', 'WR', 30)], 12))), null, 'last week\'s list is ignored');
	const s = baseStarters();
	s[4].name = 'Now Mine';
	assert.equal(advise(mfl(s, [], withFa([fa('Now Mine', 'WR', 30)]))), null, 'never someone on this roster');
	assert.equal(advise(mfl(baseStarters(), [], withFa([fa('Kicked Off', 'WR', 30, { team: 'KC' })])), { KC: { state: 'in' } }), null, 'nor a free agent already playing');
}

// ---- When it stays silent ------------------------------------------------
{
	const s = baseStarters();
	const bench = [p('RB', 40)];
	assert.ok(advise(mfl(s, bench)));
	assert.equal(advise(mfl(s, bench, { tags: ['BestBall'] })), null, 'best ball picks its own lineup');
	assert.equal(advise(mfl(s, bench, { type: 'draftonly' })), null, 'draft-only has no lineup');
	assert.equal(advise(mfl(s, bench, { weeklyEcrWeek: 12 })), null, 'last week\'s list is not this week\'s advice');
	assert.equal(advise(mfl(s, bench, { weeklyEcrWeek: undefined })), null, 'no weekly list, no advice (never the ROS rank)');
	assert.equal(advise(mfl(s, bench, { error: 'MFL 429' })), null, 'not off a stale fallback roster');
}

// ---- Through computeLeagueProblems ---------------------------------------
{
	const s = baseStarters();
	const l = mfl(s, [p('RB', 40)]);
	const kinds = (ps) => [...ps].map((x) => x.kind);
	assert.deepEqual(kinds(computeLeagueProblems(l, YEAR, {}, true, true)), ['start-sit']);
	assert.deepEqual(kinds(computeLeagueProblems(l, YEAR, {}, false, true)), [], 'waits for the game states');
	assert.deepEqual(kinds(computeLeagueProblems(l, YEAR, {}, true, false)), [], 'held before the rollover cutoff like every lineup row');
	const short = mfl(s.slice(0, 8), [p('RB', 40)]);
	assert.ok(!kinds(computeLeagueProblems(short, YEAR, {}, true, true)).includes('start-sit'), 'no advice on an illegal lineup');
	const coverage = { roster: false, lineup: false, players: false };
	computeLeagueProblems(l, YEAR, {}, true, true, coverage);
	assert.equal(coverage.players, true);
	assert.equal(context.digestKindCovered('start-sit', { roster: true, lineup: true, players: false }), false, 'a dismissal is only pruned once game states were read');
}

// ---- The real slot list (ESPN and Sleeper) -------------------------------
// Real counts from probe-espn-lineup-slot-counts.mjs RUN 1, as in
// test-espn-lineup-requirement.mjs.
const counts = (o) => ({ lineupSlotCounts: Object.fromEntries(Array.from({ length: 25 }, (_, i) => [String(i), o[i] || 0])) });
const LHF = espnStartingSlots(counts({ 0: 1, 2: 2, 5: 2, 16: 1, 17: 1, 20: 7, 21: 1, 23: 1 }));
assert.deepEqual([...LHF], ['QB', 'RB', 'RB', 'WR+TE', 'WR+TE', 'Def', 'PK', 'RB+WR+TE'], 'one entry per slot, bench and IR left out, ordered by slot id');
const OTHER = espnStartingSlots(counts({ 0: 1, 2: 2, 4: 2, 6: 1, 16: 1, 17: 1, 20: 6, 23: 1 }));
assert.deepEqual([...OTHER], ['QB', 'RB', 'RB', 'WR', 'WR', 'TE', 'Def', 'PK', 'RB+WR+TE']);
assert.equal(espnStartingSlots(counts({ 0: 1, 8: 1 })), null, 'an unknown slot id (IDP) is null, never a partial list');
assert.equal(espnStartingSlots(undefined), null);
// probe-live-scoring-players.mjs RUN 1: the Sleeper league is 8 FLEX + 2 SUPER_FLEX.
const SFB = sleeperStartingSlots([...Array(8).fill('FLEX'), 'SUPER_FLEX', 'SUPER_FLEX', 'BN', 'BN', 'IR', 'TAXI']);
assert.deepEqual([...SFB], [...Array(8).fill('RB+WR+TE'), 'QB+RB+WR+TE', 'QB+RB+WR+TE'], 'bench, IR and taxi are not lineup slots');
assert.deepEqual([...sleeperStartingSlots(['QB', 'K', 'DEF', 'WRRB_FLEX', 'REC_FLEX'])], ['QB', 'K', 'DEF', 'WR+RB', 'WR+TE']);
assert.equal(sleeperStartingSlots(['QB', 'DL']), null, 'an IDP slot is null');
assert.equal(sleeperStartingSlots(undefined), null);

{
	// LHF: QB, 2 RB, 2 WR/TE, FLEX, D/ST, K, with an RB in the flex. A bench WR
	// now gets the flex call that the requirement string alone couldn't give.
	const s = [p('QB', 10), p('RB', 20), p('RB', 30), p('WR', 15), p('WR', 25), p('RB', 80), p('PK', 8), p('Def', 8)];
	const espn = { provider: 'espn', startingLineup: '1 QB, 2-3 RB, 0-3 WR, 0-3 TE, 1 PK, 1 Def', lineupSize: undefined, startingSlots: LHF };
	const wr = p('WR', 40);
	assert.equal(advise(mfl(s, [wr], espn)).label, `Week 13 ECR: bench ${s[5].name} (#80), start ${wr.name} (#40)`, 'ESPN flex decided on the real slots');
	assert.equal(advise(mfl(s, [p('WR', 40)], { ...espn, startingSlots: undefined })), null, 'without slots: like-for-like only, as before');
	// The RB minimum is real here: no third WR can push out a dedicated RB.
	const s2 = [p('QB', 10), p('RB', 20), p('RB', 90), p('WR', 15), p('WR', 25), p('WR', 35), p('PK', 8), p('Def', 8)];
	assert.equal(advise(mfl(s2, [p('WR', 50)], espn)), null, 'two RB slots take only RBs');
	assert.ok(advise(mfl(s2, [p('RB', 50)], espn)), 'an RB for the RB is fine');
}
{
	// No flex at all: a WR can never replace an RB, however good.
	const s = [p('QB', 10), p('RB', 20), p('RB', 80), p('WR', 2), p('WR', 3), p('TE', 40), p('PK', 8), p('Def', 8)];
	const slots = ['QB', 'RB', 'RB', 'WR', 'WR', 'TE', 'PK', 'Def'];
	assert.equal(advise(mfl(s, [p('WR', 1)], { provider: 'espn', startingSlots: slots })), null);
	// A lineup the slots can't hold (stale slots, or stale lineup) gets no advice.
	const twoTe = [p('QB', 10), p('RB', 20), p('RB', 80), p('WR', 15), p('TE', 25), p('TE', 40), p('PK', 8), p('Def', 8)];
	assert.equal(advise(mfl(twoTe, [p('RB', 30)], { provider: 'espn', startingSlots: slots })), null, 'a current lineup that does not match the slots is not judged');
}
{
	// Sleeper SFB: 8 FLEX + 2 SUPER_FLEX, players spelled K/DEF where they exist.
	const sleeper = { provider: 'sleeper', startingLineup: undefined, lineupSize: undefined, startingSlots: SFB };
	const s = [p('QB', 10), p('QB', 20), p('RB', 15), p('RB', 25), p('RB', 35), p('RB', 72), p('WR', 10), p('WR', 12), p('TE', 65), p('RB', 21)];
	const te = p('TE', 30);
	assert.equal(advise(mfl(s, [te], sleeper)).label, `Week 13 ECR: bench ${s[5].name} (#72), start ${te.name} (#30)`, 'any RB/WR/TE fills a FLEX');
	// One QB set and a WR in the second superflex: the QB count is kept, since
	// a bench QB2 against an overall #72 is two different scales.
	const oneQb = [p('QB', 10), p('WR', 72), p('RB', 15), p('RB', 25), p('RB', 35), p('RB', 40), p('WR', 10), p('WR', 12), p('TE', 65), p('RB', 21)];
	assert.equal(advise(mfl(oneQb, [p('QB', 2)], sleeper)).label.includes('QB10'), true, 'a QB-for-QB swap is still made');
	assert.equal(advise(mfl(oneQb, [p('QB', 2)], sleeper)).label.includes('#72'), false, 'the superflex WR is never swapped for a QB');
}
{
	const k = (rank) => p('K', rank);
	const s = [p('QB', 10), p('RB', 20), k(8), p('DEF', 8)];
	const better = k(1);
	assert.match(advise(mfl(s, [better], { provider: 'sleeper', startingSlots: sleeperStartingSlots(['QB', 'RB', 'K', 'DEF']) })).label, /\(PK8\), start .*\(PK1\)$/, 'K and DEF spelling matches on both sides');
}

console.log('start/sit advice: ok');
