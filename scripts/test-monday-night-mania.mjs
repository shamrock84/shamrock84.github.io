// Unit test for the Scoring tab's Monday Night Mania card in myffl.html
// (computeMondayNightMania / renderMondayNightManiaCard).
//
// Pinned here:
//   * the card exists only on a Monday inside the NFL season, and only
//     when logged in; any other day it is absent, not empty.
//   * a trailing matchup with a player still to play is listed with the
//     smallest score that strictly beats the gap (a tie is not a win).
//   * a lead is listed only while the opponent has someone left.
//   * draft-only leagues and byes (no game in the map) drop; a matchup
//     with one side finished but not 0/100 stays in play and names the
//     other side's players needing NEGATIVE points to flip it.
//   * best-ball leagues (tag BestBall) count bench players as remaining
//     on both sides; other leagues do not.
//   * a lead the opponent cannot touch is "already won" and an
//     unclosable deficit "already lost", listed by nickname at the bottom
//     of the card (also when nothing is left in play).
//   * a player carrying Out (or any settled designation, or a league IR
//     slot) in ANY of my leagues is not playing and is not listed, for me
//     and for an opponent who has him; Doubtful/Questionable stay, badged.
//   * the same card runs as Sunday Night Simmer from 6:30 PM Central Sunday.
//   * each matchup collapses (player rows only; summary, min left and win %
//     stay): auto when win % is above 80 or below 20, and a hand toggle wins.
//   * "remaining" means the game is pre or in progress.
//   * once Monday ends (local midnight) the card becomes Weekly Summary
//     (W-L) until the rollover cutoff: Won / Lost / Tied leagues, each from
//     its scoring when that week is over (every team at 0 minutes left) or
//     from the sync's stored `weekResult` for the same week, the newest week
//     either names winning; a league already on next week (full minutes,
//     zeros) is never a 0-0 tie but falls back to its stored result, or is
//     named under "Not available yet". A weekly-median league's second game
//     is counted and marked. It renders before any live poll when every
//     league is accounted for, and waits for the poll otherwise.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { resolveBackup } from '../api/_lib/gametime.mjs';
import { medianGameResult as moduleMedianGameResult } from '../api/_lib/weeklyresults.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = fs.readFileSync(path.join(root, 'myffl.html'), 'utf8');
const scriptSource = html.match(/<script>([\s\S]*)<\/script>/)[1];

function domNode(tag = 'div') {
	const n = {
		tag, children: [], attrs: {}, cls: '', _text: '', dataset: {}, style: {}, listeners: {},
		hidden: false,
		classList: {
			add(c) { const t = n.cls.trim().split(/\s+/).filter(Boolean); if (!t.includes(c)) n.cls = [...t, c].join(' '); },
			remove(c) { n.cls = n.cls.trim().split(/\s+/).filter((x) => x && x !== c).join(' '); },
			toggle(c, force) {
				const has = n.cls.trim().split(/\s+/).includes(c);
				const want = force === undefined ? !has : force;
				if (want) this.add(c); else this.remove(c);
			},
			contains: (c) => n.cls.trim().split(/\s+/).includes(c),
		},
		addEventListener(type, fn) { (n.listeners[type] = n.listeners[type] || []).push(fn); },
		removeEventListener() {},
		setAttribute(k, v) { n.attrs[k] = v; },
		getAttribute(k) { return n.attrs[k]; },
		focus() {}, remove() {},
		appendChild(c) { n.children.push(c); return c; },
		insertBefore(c) { n.children.push(c); return c; },
		querySelector: () => null, querySelectorAll: () => [], closest: () => null,
		get className() { return n.cls; },
		set className(v) { n.cls = v; },
		get innerHTML() { return ''; },
		set innerHTML(v) { if (v === '') n.children.length = 0; },
		get textContent() { return n._text; },
		set textContent(v) { n._text = v; },
		getBoundingClientRect: () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
		offsetWidth: 0,
		offsetHeight: 0,
	};
	return n;
}

function makeContext(seed = {}) {
	const store = new Map(Object.entries(seed));
	const ctx = {
		console,
		localStorage: {
			getItem: (k) => (store.has(k) ? store.get(k) : null),
			setItem(k, v) { store.set(k, String(v)); },
			removeItem(k) { store.delete(k); },
		},
		setTimeout, clearTimeout, setInterval, clearInterval,
		document: {
			addEventListener() {},
			getElementById: () => domNode(),
			createElement: (t) => domNode(t),
			createTextNode: (t) => { const n = domNode('#text'); n.textContent = t; return n; },
			querySelector: () => null,
			querySelectorAll: () => [],
			visibilityState: 'visible',
			body: domNode(),
		},
		window: { addEventListener() {}, matchMedia: () => ({ matches: false }), innerWidth: 1024 },
		fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
	};
	vm.createContext(ctx);
	vm.runInContext(scriptSource, ctx);
	ctx.__store = store;
	// Past the weekly rollover cutoff unless a test says otherwise, so the
	// suite doesn't fail when it happens to run Tuesday or Wednesday daytime.
	// computeGameTimeWatchlist's defaulted `pastCutoff` and the card's own
	// call both resolve this global binding at call time.
	ctx.pastWeeklyRolloverCutoff = () => true;
	return ctx;
}


const LOGGED_IN = { mflAuthToken: 'test-token' };
const MONDAY = new Date(2026, 9, 12, 12, 0, 0); // local Mon 12 Oct 2026
const TUESDAY = new Date(2026, 9, 13, 12, 0, 0);
const JULY_MONDAY = new Date(2026, 6, 13, 12, 0, 0);
const plain = (x) => JSON.parse(JSON.stringify(x));

function setState(ctx, games, attempted = true) {
	ctx.__g = games;
	ctx.__a = attempted;
	vm.runInContext('liveGames = __g; liveScoringAttempted = __a;', ctx);
}
function findAll(n, pred, out = []) {
	if (!n || !n.children) return out;
	for (const c of n.children) { if (pred(c)) out.push(c); findAll(c, pred, out); }
	return out;
}
function fullText(node) {
	if (!node) return '';
	if (!node.children || node.children.length === 0) return node._text || '';
	return (node._text || '') + node.children.map(fullText).join('');
}

const st = (state) => ({ state, opponent: 'X', isHome: true, kickoff: '2026-10-13T00:15:00Z', detail: null });
const pl = (id, name, team, points) => ({ id, name, team, position: 'WR', points });
function lg(id, mineScore, oppScore, minePlayers, oppPlayers, extra = {}) {
	return {
		id, type: 'dynasty', season: '2026', nickname: `L${id}`, displayName: `League ${id}`,
		scoring: {
			week: 6,
			matchups: [{ teamIds: ['1', '2'] }],
			teams: [
				{ franchiseId: '1', teamName: 'Me', isMe: true, score: mineScore, players: minePlayers, winProb: 30 },
				{ franchiseId: '2', teamName: 'Them', score: oppScore, players: oppPlayers, winProb: 70 },
			],
		},
		...extra,
	};
}
const games = { MIA: st('pre'), NYJ: st('in'), KC: st('post') };

{
	// A live player's own provider designation drops him even when no roster
	// of mine carries it (an opponent's IR player), unless he already scored.
	const ctx = makeContext();
	const out = { ...pl('c', 'Opp Guy', 'NYJ', 0), injuryStatus: 'IR' };
	const l = lg('1', '98.40', '90.00', [pl('a', 'Tyreek Hill', 'MIA', null)], [out]);
	assert.equal(ctx.computeMondayNightMania([l], games).live[0].oppLeft.length, 0);
	out.points = 3;
	assert.equal(ctx.computeMondayNightMania([l], games).live[0].oppLeft.length, 1);
}

{
	const ctx = makeContext();
	// Trailing 98.40 to 110.00: need 11.61, one player left.
	const l = lg('1', '98.40', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null), pl('b', 'Done Guy', 'KC', 20)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	const e = ctx.computeMondayNightMania([l], games).live;
	assert.equal(e.length, 1);
	assert.equal(e[0].needed, 11.61);
	assert.equal(e[0].myLeft.length, 1);
	assert.equal(e[0].oppLeft.length, 1);
	assert.equal(e[0].oppNeeded, null);
}

{
	const ctx = makeContext();
	// A tie needs one hundredth; a float-noise gap still rounds correctly.
	const tied = lg('1', '100.00', '100.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	assert.equal(ctx.computeMondayNightMania([tied], games).live[0].needed, 0.01);
	const noisy = lg('1', '99.9', '100.0', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	assert.equal(ctx.computeMondayNightMania([noisy], games).live[0].needed, 0.11);
}

{
	const ctx = makeContext();
	// Leading: listed only while the opponent has a player left.
	const leadOppLeft = lg('1', '120.00', '110.00', [pl('b', 'Done Guy', 'KC', 20)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	const e = ctx.computeMondayNightMania([leadOppLeft], games).live;
	assert.equal(e.length, 1);
	assert.equal(e[0].oppNeeded, 10.01);
	assert.equal(e[0].needed, null);
	const leadClinched = lg('2', '120.00', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], [pl('c', 'Opp Guy', 'KC', 5)]);
	// Opponent done but I still have a player: stays in play (not 100%),
	// the risk being only my own player scoring negative.
	assert.equal(ctx.computeMondayNightMania([leadClinched], games).live[0].myRisk, 10.01);
}

{
	const ctx = makeContext();
	// Draft-only drops; trailing with nobody left but the opponent still to
	// play stays in play (winProb 30, not 0), through the opponent going
	// negative. Bye players are not remaining.
	const lost = lg('1', '90.00', '110.00', [pl('b', 'Done Guy', 'KC', 20), pl('d', 'Bye Guy', 'BYE', 0)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	const draft = lg('2', '90.00', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], [], { type: 'draftonly' });
	const r = ctx.computeMondayNightMania([lost, draft], games);
	assert.equal(r.live.length, 1);
	assert.equal(r.live[0].oppMustLose, 20.01);
	assert.equal(r.live[0].myLeft.length, 0);
}

{
	const ctx = makeContext();
	// Likeliest first.
	const a = lg('1', '98.40', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	const b = lg('2', '105.00', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	b.scoring.teams[0].winProb = 60;
	assert.deepEqual(plain(ctx.computeMondayNightMania([a, b], games).live.map((x) => x.league.id)), ['2', '1']);
}

{
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const l = lg('1', '98.40', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null), pl('e', 'Jaylen Waddle', 'NYJ', 3)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	const card = ctx.renderMondayNightManiaCard([l], MONDAY);
	assert.ok(card, 'renders on a Monday in season');
	const text = fullText(card);
	assert.match(text, /Monday Night Mayhem/);
	assert.match(text, /Down 11\.60/);
	assert.match(text, /Down 11\.60 — T\. Hill \(MNF\) and J\. Waddle \(MNF\) must combine for 11\.61 more than opponent's O\. Guy \(MNF\) to win/);
	assert.doesNotMatch(text, /alone|stay above/);
	assert.match(text, /3\.00 so far/);
	assert.match(text, /Them/);
	assert.match(text, /O\. Guy[\s\S]*5\.00 so far/);
	assert.match(text, /League 1/);
	// "combined" only with several players on the side that must score.
	const one = lg('2', '98.40', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	assert.match(fullText(ctx.renderMondayNightManiaCard([one], MONDAY)), /Down 11\.60 — T\. Hill \(MNF\) must score 11\.61 more than opponent's O\. Guy \(MNF\) to win/);
	assert.equal(ctx.renderMondayNightManiaCard([l], TUESDAY), null);
	assert.equal(ctx.renderMondayNightManiaCard([l], JULY_MONDAY), null);
}

{
	// Logged out: absent. Not yet polled: loading, never "nothing left".
	const out = makeContext();
	setState(out, games);
	assert.equal(out.renderMondayNightManiaCard([], MONDAY), null);
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games, false);
	assert.match(fullText(ctx.renderMondayNightManiaCard([], MONDAY)), /Loading live scores/);
	setState(ctx, games, true);
	const empty = ctx.renderMondayNightManiaCard([], MONDAY);
	assert.match(fullText(empty), /No matchups left to decide/);
	assert.ok(empty.cls.includes('card-collapsed'));
}

{
	const ctx = makeContext();
	// Best ball: a bench player yet to play keeps a trailing team alive and
	// is flagged; a normal league ignores the same bench player.
	const mk = (extra) => lg('1', '90.00', '110.00', [pl('b', 'Done Guy', 'KC', 20)], [pl('c', 'Opp Guy', 'KC', 5)], extra);
	const bb = mk({ tags: ['BestBall'] });
	bb.scoring.teams[0].bench = [pl('z', 'Bench Guy', 'MIA', null)];
	bb.scoring.teams[1].bench = [pl('y', 'Opp Bench', 'NYJ', null)];
	const r = ctx.computeMondayNightMania([bb], games);
	assert.equal(r.live.length, 1);
	assert.equal(r.live[0].myLeft[0].bench, true);
	assert.equal(r.live[0].oppLeft[0].bench, true);
	const plainLeague = mk({});
	plainLeague.scoring.teams[0].bench = bb.scoring.teams[0].bench;
	plainLeague.scoring.teams[0].winProb = 0;
	const r2 = ctx.computeMondayNightMania([plainLeague], games);
	assert.equal(r2.live.length, 0);
	assert.equal(r2.lost.length, 1);
}

{
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const won = lg('1', '120.00', '110.00', [], [pl('c', 'Opp Guy', 'KC', 5)]);
	const lost = lg('2', '90.00', '110.00', [pl('b', 'Done Guy', 'KC', 20)], []);
	const tiedDone = lg('3', '100.00', '100.00', [pl('b', 'Done Guy', 'KC', 20)], []);
	won.scoring.teams[0].winProb = 100;
	lost.scoring.teams[0].winProb = 0;
	const r = ctx.computeMondayNightMania([won, lost, tiedDone], games);
	assert.deepEqual(plain(r.won.map((l) => l.id)), ['1']);
	assert.deepEqual(plain(r.lost.map((l) => l.id)), ['2']);
	assert.equal(r.live.length, 0);
	const text = fullText(ctx.renderMondayNightManiaCard([won, lost, tiedDone], MONDAY));
	assert.match(text, /Already won: L1/);
	assert.match(text, /Already lost: L2/);
	assert.doesNotMatch(text, /L3/);
	// A call made on the 99/1 threshold alone carries an asterisk; a true
	// 100/0 (or one decided by scores with no win probability) does not.
	const nearWon = lg('5', '120.00', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], [pl('c', 'Opp Guy', 'KC', 5)]);
	const nearLost = lg('6', '90.00', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], [pl('c', 'Opp Guy', 'KC', 5)]);
	nearWon.scoring.teams[0].winProb = 99;
	nearLost.scoring.teams[0].winProb = 1;
	const starText = fullText(ctx.renderMondayNightManiaCard([won, nearWon, lost, nearLost], MONDAY));
	assert.match(starText, /Already won: L1, L5\*/);
	assert.match(starText, /Already lost: L2, L6\*/);
	// With live matchups too, the summary sits above them, won before lost.
	const live = lg('4', '98.40', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	const card = ctx.renderMondayNightManiaCard([live, won, lost], MONDAY);
	assert.match(fullText(card), /Already won: L1[\s\S]*Already lost: L2[\s\S]*T\. Hill \(MNF\) must score 11\.61 to win/);
}

{
	// With no winProb the scores and unplayed players decide.
	const ctx = makeContext();
	const wonNoWp = lg('w', '120.00', '110.00', [], [pl('c', 'Opp Guy', 'KC', 5)]);
	const lostNoWp = lg('l', '90.00', '110.00', [pl('b', 'Done Guy', 'KC', 20)], []);
	wonNoWp.scoring.teams[0].winProb = null;
	lostNoWp.scoring.teams[0].winProb = null;
	const r = ctx.computeMondayNightMania([wonNoWp, lostNoWp], games);
	assert.deepEqual(plain(r.won.map((l) => l.id)), ['w']);
	assert.deepEqual(plain(r.lost.map((l) => l.id)), ['l']);
}

{
	const ctx = makeContext();
	// The decided call follows winProb: 100 won, 0 lost, even if players
	// look unplayed; anything between stays in play.
	const set = (id, wp, mineLeft = []) => {
		const l = lg(id, '100.00', '90.00', mineLeft, [pl('c', 'Opp Guy', 'NYJ', 5)]);
		l.scoring.teams[0].winProb = wp;
		return l;
	};
	const r = ctx.computeMondayNightMania([set('w', 100), set('l', 0, [pl('a', 'Tyreek Hill', 'MIA', null)]), set('m', 63)], games);
	assert.deepEqual(plain(r.won.map((l) => l.id)), ['w']);
	assert.deepEqual(plain(r.lost.map((l) => l.id)), ['l']);
	assert.deepEqual(plain(r.live.map((e) => e.league.id)), ['m']);
}

{
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	// 1% counts as lost and 99% as won (the estimate's clamp while game
	// time remains), however the remaining players could in theory swing it.
	const down = lg('1', '90.00', '100.00', [pl('b', 'Done Guy', 'KC', 20)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	down.scoring.teams[0].winProb = 1;
	const r = ctx.computeMondayNightMania([down], games);
	assert.deepEqual(plain(r.lost.map((l) => l.id)), ['1']);
	assert.equal(r.live.length, 0);
	const up = lg('2', '100.00', '90.00', [pl('a', 'Tyreek Hill', 'MIA', null)], [pl('c', 'Opp Guy', 'KC', 5)]);
	up.scoring.teams[0].winProb = 99;
	const r2 = ctx.computeMondayNightMania([up], games);
	assert.deepEqual(plain(r2.won.map((l) => l.id)), ['2']);
	assert.equal(r2.live.length, 0);
	// The threshold is 95/5: 95 is won, 5 is lost, 94 and 6 stay in play.
	for (const [wp, bucket] of [[95, 'won'], [5, 'lost'], [94, 'live'], [6, 'live']]) {
		const m = lg('9', '100.00', '90.00', [pl('a', 'Tyreek Hill', 'MIA', null)], [pl('c', 'Opp Guy', 'KC', 5)]);
		m.scoring.teams[0].winProb = wp;
		const rr = ctx.computeMondayNightMania([m], games);
		assert.equal(rr[bucket].length, 1, `winProb ${wp} should be ${bucket}`);
	}
	// A tie with nobody left on either side is neither in play nor decided.
	const dead = lg('3', '100.00', '100.00', [pl('b', 'Done Guy', 'KC', 20)], [pl('c', 'Opp Guy', 'KC', 5)]);
	dead.scoring.teams[0].winProb = 50;
	const r3 = ctx.computeMondayNightMania([dead], games);
	assert.equal(r3.live.length + r3.won.length + r3.lost.length, 0);
}

{
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	// A starter who is Out (or IR) is not playing, so he is not "remaining":
	// with him gone I have nobody left and the card says the opponent must
	// go negative. Doubtful and Questionable stay, badged. Opponent players
	// cannot be checked (their roster is not ours) and stay listed.
	const rp = (name, status, extra = {}) => ({ id: name, name, team: 'MIA', position: 'WR', status: 'ROSTER', injuryStatus: status, ...extra });
	const out = lg('1', '90.00', '100.00', [pl('a', 'DJ Moore', 'MIA', null), pl('k', 'Done Guy', 'KC', 20)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	out.players = [rp('DJ Moore', 'O')];
	const r = ctx.computeMondayNightMania([out], games);
	assert.equal(r.live.length, 1);
	assert.equal(r.live[0].myLeft.length, 0);
	assert.equal(r.live[0].oppMustLose, 10.01);
	const ir = lg('2', '90.00', '100.00', [pl('a', 'DJ Moore', 'MIA', null)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	ir.players = [rp('DJ Moore', null, { status: 'INJURED_RESERVE' })];
	assert.equal(ctx.computeMondayNightMania([ir], games).live[0].myLeft.length, 0);
	const q = lg('3', '90.00', '100.00', [pl('a', 'DJ Moore', 'MIA', null)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	q.players = [rp('DJ Moore', 'Q')];
	const e = ctx.computeMondayNightMania([q], games).live[0];
	assert.equal(e.myLeft.length, 1);
	assert.equal(e.myLeft[0].injury, 'Q');
	assert.match(fullText(ctx.renderMondayNightManiaCard([q], MONDAY)), /D\. Moore.*\(Q\)|DJ Moore.*\(Q\)|\(Q\)/);
	// One league's Out designation counts for the same man everywhere (his
	// other leagues' feeds may say nothing), and for an opponent who has him.
	const elsewhere = lg('5', '90.00', '100.00', [pl('a', 'D.J. Moore', 'MIA', null)], [pl('c', 'Opp Guy', 'NYJ', 5), pl('m', 'DJ Moore', 'MIA', null)]);
	elsewhere.players = [];
	const other = lg('6', '1.00', '1.00', [], []);
	other.players = [rp('DJ Moore', 'O')];
	const rr = ctx.computeMondayNightMania([elsewhere, other], games).live.find((x) => x.league.id === '5');
	assert.equal(rr.myLeft.length, 0);
	assert.deepEqual(plain(rr.oppLeft.map((x) => x.name)), ['Opp Guy']);
	// ...unless he already has points: then he is playing, whatever another
	// league's stale feed says (MFL's SUSP on Josh Jacobs mid-SNF).
	const scored = lg('7', '100.00', '90.00', [pl('a', 'Done Guy', 'KC', 20)], [pl('j', 'Josh Jacobs', 'NYJ', 11.3)]);
	scored.players = [];
	const susp = lg('8', '1.00', '1.00', [], []);
	susp.players = [rp('Josh Jacobs', 'SUSP')];
	const sj = ctx.computeMondayNightMania([scored, susp], games).live.find((x) => x.league.id === '7');
	assert.deepEqual(plain(sj.oppLeft.map((x) => x.name)), ['Josh Jacobs'], 'points on the board beat another league\'s SUSP');
	assert.equal(sj.oppLeft[0].injury, undefined, 'and no stale badge either');
	const d = lg('4', '90.00', '100.00', [pl('a', 'DJ Moore', 'MIA', null)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	d.players = [rp('DJ Moore', 'D')];
	assert.equal(ctx.computeMondayNightMania([d], games).live[0].myLeft.length, 1);
}

{
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	// Best ball: no "bench" wording. A player outside the lineup helps only
	// by outscoring the starter he replaces, by the difference, so the
	// number is the side's own target (here: down 10.00, so 10.01) — never
	// a starter's score. The other side gets the plain line.
	const bbLeague = lg('1', '90.00', '100.00', [pl('s1', 'Starter One', 'KC', 8)], [pl('c', 'Opp Guy', 'NYJ', 5)], { tags: ['BestBall'] });
	bbLeague.scoring.teams[0].bench = [pl('b1', 'Bench One', 'MIA', 3)];
	bbLeague.scoring.teams[1].bench = [pl('ob', 'Opp Bench', 'NYJ', 1)];
	const text = fullText(ctx.renderMondayNightManiaCard([bbLeague], MONDAY));
	assert.doesNotMatch(text, /Bench —|counts only|Already ahead/);
	assert.match(text, /B\. One[\s\S]*Outscore starter by 10\.01/);
	assert.match(text, /O\. Bench[\s\S]*Outscore a starter(?! by)/);
	// Leading: the opponent's bench player needs margin + 0.01; mine is plain.
	const lead = lg('3', '100.00', '90.00', [pl('s1', 'Starter One', 'KC', 8)], [pl('c', 'Opp Guy', 'NYJ', 5)], { tags: ['BestBall'] });
	lead.scoring.teams[0].bench = [pl('b1', 'Bench One', 'MIA', 3)];
	lead.scoring.teams[1].bench = [pl('ob', 'Opp Bench', 'NYJ', 1)];
	const t3 = fullText(ctx.renderMondayNightManiaCard([lead], MONDAY));
	assert.match(t3, /B\. One[\s\S]*Outscore a starter(?! by)/);
	assert.match(t3, /O\. Bench[\s\S]*Outscore starter by 10\.01/);
	// With the sync's bar the bench figure is the gap ON TOP of the starter
	// he'd replace (Iron Bank, SNF Dec 13 2026: up 13.46, B. Tuten's bar
	// 9.70 -> 23.17), alone in the summary and on his row; my own bench
	// player just says where his points start counting.
	const barred = lg('9', '138.46', '125.00', [pl('s1', 'Starter One', 'KC', 8)], [], { tags: ['BestBall'] });
	barred.scoring.teams[0].bench = [{ ...pl('b1', 'Bench One', 'MIA', null), bestBallBar: 4.5 }];
	barred.scoring.teams[1].bench = [{ ...pl('bt', 'Bhayshul Tuten', 'NYJ', null), bestBallBar: 9.7 }];
	const t4 = fullText(ctx.renderMondayNightManiaCard([barred], MONDAY));
	assert.match(t4, /Up 13\.46 — opponent's B\. Tuten \(MNF\) must score 23\.17 more than B\. One \(MNF\) to lose \(bench players count only past the starter they'd replace\)/);
	assert.match(t4, /B\. Tuten[\s\S]*Needs 23\.17: 13\.47 past the 9\.70 starter he'd replace/);
	assert.match(t4, /B\. One[\s\S]*Counts only past 4\.50/);
	// Several left with a starter among them: the floor is the plain target
	// (the starter alone), "at least", with one generic note, never a
	// per-player list of bars.
	barred.scoring.teams[1].players = [pl('j', 'Josh Jacobs', 'NYJ', 11.3)];
	const t5 = fullText(ctx.renderMondayNightManiaCard([barred], MONDAY));
	assert.match(t5, /must combine for at least 13\.47 more than B\. One \(MNF\) to lose \(bench players count only past the starter they'd replace\)/);
	assert.doesNotMatch(t5, /counts only past/);
	// The SuperCap case (Dec 14 2026): several opposing bench players, my
	// side done. They need at least the gap past the cheapest starter
	// (13.47 + 6.10, or 6.10 less what a player already has), between them.
	const superCap = lg('9', '138.46', '125.00', [], [], { tags: ['BestBall'] });
	superCap.scoring.teams[1].bench = [
		{ ...pl('bt', 'Bhayshul Tuten', 'NYJ', null), bestBallBar: 6.1 },
		{ ...pl('bth', 'Brian Thomas', 'NYJ', null), bestBallBar: 7.5 },
	];
	const t6 = fullText(ctx.renderMondayNightManiaCard([superCap], MONDAY));
	assert.match(t6, /must combine for at least 19\.57 to lose — that's one of them alone; spread across several it takes more(?! \()/);
	assert.doesNotMatch(t6, /counts only past/);
	superCap.scoring.teams[1].bench[1] = { ...pl('bth', 'Brian Thomas', 'NYJ', 3), bestBallBar: 7.5 };
	assert.match(fullText(ctx.renderMondayNightManiaCard([superCap], MONDAY)), /at least 17\.97 to lose/);
	// The screenshot's case: my side done, Tuten alone.
	barred.scoring.teams[0].bench = [];
	barred.scoring.teams[1].players = [];
	assert.match(fullText(ctx.renderMondayNightManiaCard([barred], MONDAY)), /Up 13\.46 — opponent's B\. Tuten \(MNF\) must score 23\.17 to lose(?! \()/);
	// Team sections: mine first, then the opponent, a side with nobody
	// left says so, and the header is the league name.
	const empty = lg('2', '120.00', '110.00', [], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	const t2 = fullText(ctx.renderMondayNightManiaCard([empty], MONDAY));
	assert.match(t2, /League 2[\s\S]*Me[\s\S]*Nobody left to play[\s\S]*Them[\s\S]*O\. Guy/);
}

{
	// "Up X" carries its own green class, like "Down X" carries the red one.
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const up = lg('1', '120.00', '110.00', [pl('b', 'Done Guy', 'KC', 20)], [pl('c', 'Opp Guy', 'NYJ', 5)]);
	const down = lg('2', '90.00', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	const card = ctx.renderMondayNightManiaCard([up, down], MONDAY);
	const cls = (c) => findAll(card, (n) => n.cls.split(/\s+/).includes(c)).map(fullText);
	assert.deepEqual(plain(cls('monday-leading')), ['Up 10.00']);
	assert.deepEqual(plain(cls('monday-trailing')), ['Down 20.00']);
}

{
	// The summary names the players, as a sentence ("for you to lose" when
	// I lead): nobody left on my side, then my side still has players who
	// can add, which the target is "more than".
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const iron = lg('1', '93.28', '0.00', [], [pl('c', 'Tyreek Bigsby', 'NYJ', 0)]);
	assert.match(fullText(ctx.renderMondayNightManiaCard([iron], MONDAY)), /Up 93\.28 — opponent's T\. Bigsby \(MNF\) must score 93\.29 to lose/);
	const gameOn = lg('2', '100.00', '79.41', [pl('a', 'Saquon Barkley', 'MIA', 0), pl('b', 'Jake Ferguson', 'NYJ', 0)], [pl('c', 'CeeDee Lamb', 'NYJ', 0)]);
	assert.match(fullText(ctx.renderMondayNightManiaCard([gameOn], MONDAY)), /Up 20\.59 — opponent's C\. Lamb \(MNF\) must score 20\.60 more than S\. Barkley \(MNF\) and J\. Ferguson \(MNF\) to lose/);
	// Behind, it is what it takes for me to WIN (never "you are done;").
	const lincoln = lg('3', '72.82', '100.00', [pl('a', 'CeeDee Lamb', 'NYJ', 0)], []);
	assert.match(fullText(ctx.renderMondayNightManiaCard([lincoln], MONDAY)), /Down 27\.18 — C\. Lamb \(MNF\) must score 27\.19 to win/);
	const wise = lg('4', '89.09', '100.00', [], [pl('c', 'Marvin Brown', 'NYJ', 0)]);
	const wiseText = fullText(ctx.renderMondayNightManiaCard([wise], MONDAY));
	assert.match(wiseText, /Down 10\.91 — opponent's M\. Brown \(MNF\) must score −10\.92 or lower to win/);
	assert.doesNotMatch(wiseText, /you are done/);
	// Long lists are capped.
	assert.equal(ctx.mondayNameList([1, 2, 3, 4, 5].map((i) => ({ name: `A Player${i}` }))), 'A. Player1, A. Player2, A. Player3 and 2 more');
}

{
	// Sunday Night Simmer is the same card, so everything above must hold
	// there too: sentences naming players, decided leagues above the
	// matchups (won green, lost red), and every matchup starting collapsed.
	const SUN = new Date(Date.UTC(2026, 9, 11, 23, 30)); // Sun 6:30 PM CT
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const iron = lg('1', '93.28', '0.00', [], [pl('c', 'Tyreek Bigsby', 'NYJ', 0)]);
	const gameOn = lg('2', '100.00', '79.41', [pl('a', 'Saquon Barkley', 'MIA', 0), pl('b', 'Jake Ferguson', 'NYJ', 0)], [pl('c', 'CeeDee Lamb', 'NYJ', 0)]);
	const lincoln = lg('3', '72.82', '100.00', [pl('a', 'CeeDee Lamb', 'NYJ', 0)], []);
	const wise = lg('4', '89.09', '100.00', [], [pl('c', 'Marvin Brown', 'NYJ', 0)]);
	const won = lg('5', '120.00', '110.00', [], [pl('c', 'Opp Guy', 'KC', 5)]);
	won.scoring.teams[0].winProb = 100;
	const lost = lg('6', '90.00', '110.00', [pl('b', 'Done Guy', 'KC', 20)], []);
	lost.scoring.teams[0].winProb = 0;
	const card = ctx.renderMondayNightManiaCard([iron, gameOn, lincoln, wise, won, lost], SUN);
	assert.equal(card.id ?? card.attrs.id, 'sunday-night');
	const text = fullText(card);
	assert.match(text, /Sunday Night Simmer/);
	assert.match(text, /opponent's T\. Bigsby \(MNF\) must score 93\.29 to lose/);
	assert.match(text, /opponent's C\. Lamb \(MNF\) must score 20\.60 more than S\. Barkley \(MNF\) and J\. Ferguson \(MNF\) to lose/);
	assert.match(text, /C\. Lamb \(MNF\) must score 27\.19 to win/);
	assert.match(text, /opponent's M\. Brown \(MNF\) must score −10\.92 or lower to win/);
	assert.doesNotMatch(text, /you are done/);
	assert.ok(text.indexOf('Already won') < text.indexOf('Up 93.28'), 'decided leagues sit above the matchups');
	const cls = (c) => findAll(card, (n) => n.cls.split(/\s+/).includes(c)).map(fullText);
	assert.ok(cls('monday-leading').includes('Already won: '));
	assert.ok(cls('monday-trailing').includes('Already lost: '));
	const bodies = findAll(card, (n) => n.cls.split(/\s+/).includes('monday-matchup-body'));
	assert.equal(bodies.length, 4);
	assert.ok(bodies.every((b) => b.hidden === true), 'every matchup starts collapsed');
}

{
	// Sunday Night Simmer: same card from 6:30 PM Central Sunday, absent before.
	// Instants are UTC so the test doesn't depend on the runner's zone
	// (CDT = UTC-5 in October).
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const l = lg('1', '90.00', '100.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	const before = new Date(Date.UTC(2026, 9, 11, 23, 29)); // Sun 6:29 PM CT
	const at = new Date(Date.UTC(2026, 9, 11, 23, 30)); // Sun 6:30 PM CT
	const lateNight = new Date(Date.UTC(2026, 9, 12, 4, 30)); // Sun 11:30 PM CT
	assert.equal(ctx.renderMondayNightManiaCard([l], before), null);
	const card = ctx.renderMondayNightManiaCard([l], at);
	assert.equal(card.id ?? card.attrs.id, 'sunday-night');
	assert.match(fullText(card), /Sunday Night Simmer/);
	assert.match(fullText(card), /Down 10\.00 — T\. Hill \(MNF\) must score 10\.01 to win/);
	assert.match(fullText(ctx.renderMondayNightManiaCard([l], lateNight)), /Sunday Night Simmer/);
	assert.match(fullText(ctx.renderMondayNightManiaCard([l], MONDAY)), /Monday Night Mayhem/);
	const july = new Date(Date.UTC(2026, 6, 12, 23, 30));
	assert.equal(ctx.renderMondayNightManiaCard([l], july), null);
}

{
	// Per-matchup collapse: every matchup starts collapsed whatever its win
	// probability (or none); a click opens it and is remembered; the summary
	// with minutes left and win % stays either way.
	const mk = (id, prob) => {
		const l = lg(id, '90.00', '100.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
		l.scoring.teams[0].winProb = prob;
		l.scoring.teams[0].minutesRemaining = 42;
		return l;
	};
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const leagues = [mk('1', 81), mk('2', 80), mk('3', 20), mk('4', 19), mk('5', null)];
	const card = ctx.renderMondayNightManiaCard(leagues, MONDAY);
	const boxes = findAll(card, (n) => n.cls.split(/\s+/).includes('monday-matchup'));
	const bodyOf = (b) => b.children.find((c) => c.cls.split(/\s+/).includes('monday-matchup-body'));
	// Rendered likeliest first: 81, 80, 20, 19, none.
	assert.deepEqual(plain(boxes.map((b) => bodyOf(b).hidden)), [true, true, true, true, true]);
	// Collapsed still shows the summary: the gap, minutes left, win %.
	assert.match(fullText(boxes[0]), /Down 10\.00[\s\S]*42 min left · Win 81%/);
	// Clicking a collapsed head opens it and the choice survives a rebuild.
	const head = boxes[0].children[0];
	head.listeners.click[0]();
	assert.equal(bodyOf(boxes[0]).hidden, false);
	const again = findAll(ctx.renderMondayNightManiaCard(leagues, MONDAY), (n) => n.cls.split(/\s+/).includes('monday-matchup'));
	assert.deepEqual(plain(again.map((b) => bodyOf(b).hidden)), [false, true, true, true, true]);
	// And an open matchup can be collapsed by hand.
	again[0].children[0].listeners.click[0]();
	assert.equal(bodyOf(again[0]).hidden, true);
}

{
	// Each team is a plain collapsible group like Now Playing's Starters /
	// Bench: "Name (N)" label, players inside, "Nobody left" when empty, and
	// a click collapses it (remembered across a rebuild).
	const l = lg('1', '98.40', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const groups = () => findAll(ctx.renderMondayNightManiaCard([l], MONDAY), (n) => n.cls.split(/\s+/).includes('roster-group'));
	let g = groups();
	assert.equal(g.length, 2);
	assert.match(fullText(g[0]), /^▾?Me \(1\)/);
	assert.match(fullText(g[1]), /Them \(0\)[\s\S]*Nobody left to play/);
	assert.ok(!g[0].classList.contains('roster-group-collapsed'));
	const label = g[0].children[0];
	label.listeners.click[0]();
	assert.ok(g[0].classList.contains('roster-group-collapsed'));
	g = groups();
	assert.ok(g[0].classList.contains('roster-group-collapsed'));
	assert.ok(!g[1].classList.contains('roster-group-collapsed'));
}

{
	// A page left open across 6:30 PM Sunday must swap the card in without
	// waiting for the 30-minute idle poll: syncNightCard repaints when the
	// clock calls for a different card than the one last rendered.
	const ctx = makeContext(LOGGED_IN);
	const at = new Date(Date.UTC(2026, 9, 25, 23, 46)); // Sun 6:46 PM CT
	assert.equal(ctx.nightCardVariant(new Date(Date.UTC(2026, 9, 25, 23, 29))), null);
	assert.equal(ctx.nightCardVariant(at), 'sunday');
	assert.equal(ctx.nightCardVariant(MONDAY), 'monday');
	let repaints = 0;
	ctx.rerenderScoringCards = () => { repaints += 1; vm.runInContext('renderedNightCardVariant = "sunday"', ctx); };
	ctx.nightCardVariant = () => 'sunday';
	vm.runInContext('pageData = { leagues: [] }; renderedNightCardVariant = null;', ctx);
	vm.runInContext('syncNightCard()', ctx);
	assert.equal(repaints, 1);
	vm.runInContext('syncNightCard()', ctx);
	assert.equal(repaints, 1, 'no repaint once the right card is up');
}

{
	// Night-game tags are judged in Central: Monday is MNF, Sunday from 6 PM
	// is SNF, and the Sunday late window or a Thursday game gets none.
	const ctx = makeContext();
	const label = (kickoff) => ctx.nightGameLabel({ kickoff });
	assert.equal(label('2026-11-09T01:20:00Z'), 'SNF'); // Sun Nov 8, 7:20 PM CT
	assert.equal(label('2026-11-08T21:25:00Z'), ''); // Sun 3:25 PM CT late window
	assert.equal(label('2026-11-10T01:15:00Z'), 'MNF'); // Mon Nov 9, 7:15 PM CT
	assert.equal(label('2026-11-06T01:15:00Z'), ''); // Thu Nov 5
	assert.equal(label(null), '');
	assert.equal(ctx.mondayNameList([{ name: 'Rashid White', team: 'AAA', position: 'WR' }], 3, { AAA: { kickoff: '2026-11-09T01:20:00Z' } }).endsWith('(SNF)'), true);
}

{
	// SNF players are always named before MNF ones, whatever the roster order.
	const ctx = makeContext();
	const g = { AAA: { kickoff: '2026-11-10T01:15:00Z' }, BBB: { kickoff: '2026-11-09T01:20:00Z' } };
	const list = ctx.mondayNameList([{ name: 'Dan Swift', team: 'AAA', position: 'RB' }, { name: 'Rashid White', team: 'BBB', position: 'WR' }], 3, g);
	assert.equal(list, 'R. White (SNF) and D. Swift (MNF)');
}

{
	// The heading carries the predicted weekly record across all matchups:
	// above 50 is a win, below a loss, no win probability falls back to score.
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const w = lg('1', '98.40', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	w.scoring.teams[0].winProb = 70;
	const l = lg('2', '98.40', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	l.scoring.teams[0].winProb = 20;
	const f = lg('3', '120.00', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	delete f.scoring.teams[0].winProb;
	assert.equal(ctx.predictedWeekRecord([w, l, f]), '2-1');
	assert.match(fullText(ctx.renderMondayNightManiaCard([w, l, f], MONDAY)), /Monday Night Mayhem \(predict 2-1\)/);
	// A weekly-median league (SFB) adds a second decision: is my score, as it
	// stands, in the top half of every team's (medianGameResult).
	const m = lg('4', '120.00', '110.00', [pl('a', 'Tyreek Hill', 'MIA', null)], []);
	m.scoring.teams[0].winProb = 70;
	m.weeklyMedianGame = true;
	m.scoring.teams.push({ franchiseId: '9', teamName: 'Third', score: '200.00', isMe: false });
	m.scoring.teams.push({ franchiseId: '10', teamName: 'Fourth', score: '100.00', isMe: false });
	// 200, 120, 110, 100: mine is second of four, top half: W + W.
	assert.equal(ctx.predictedWeekRecord([m]), '2-0');
	// Lopsided: 400 drags the average (182.5) above mine, but I'm still
	// second of four. Beat-the-average would have said W + L.
	m.scoring.teams[2].score = '400.00';
	assert.equal(ctx.predictedWeekRecord([m]), '2-0');
	m.scoring.teams[3].score = '130.00'; // 400, 130, 120, 110: third of four: W + L.
	assert.equal(ctx.predictedWeekRecord([m]), '1-1');
}

{
	// Weekly Summary: Tuesday before the cutoff, logged in, in season.
	const ctx = makeContext(LOGGED_IN);
	setState(ctx, games);
	const fin = (x, wk = 6) => { x.scoring.week = wk; for (const team of x.scoring.teams) team.minutesRemaining = 0; return x; };
	const w = fin(lg('1', '120.00', '110.00', [], []));
	const l = fin(lg('2', '98.40', '110.00', [], []));
	const t = fin(lg('3', '100.00', '100.00', [], []));
	const m = fin(lg('5', '120.00', '110.00', [], [], { weeklyMedianGame: true }));
	m.scoring.teams.push({ franchiseId: '9', teamName: 'Third', score: '200.00', isMe: false, minutesRemaining: 0 });
	const draft = fin(lg('6', '120.00', '110.00', [], [], { type: 'draftonly' }));
	const r = ctx.computeWeeklySummary([w, l, t, m, draft]);
	assert.equal(r.record, '2-2-1');
	assert.equal(r.week, 6);
	assert.deepEqual(plain(r.won.map((e) => [e.league.id, e.median])), [['1', false], ['5', false]]);
	assert.deepEqual(plain(r.lost.map((e) => [e.league.id, e.median])), [['2', false], ['5', true]]);
	assert.deepEqual(plain(r.tied.map((e) => e.league.id)), ['3']);
	assert.deepEqual(plain(r.missing), []);

	// A league already on next week (MFL, Tuesday afternoon): full minutes and
	// zeros are not a 0-0 tie. With a stored result for the week it counts;
	// with only an older stored result it is named as missing.
	const rolled = lg('7', '0.00', '0.00', [], []);
	rolled.scoring.week = 7;
	for (const team of rolled.scoring.teams) team.minutesRemaining = 540;
	rolled.weekResult = { season: '2026', week: 6, result: 'W', points: 130, oppPoints: 90 };
	let s2 = ctx.computeWeeklySummary([w, rolled]);
	assert.equal(s2.record, '2-0', 'stored week-6 result counts for the rolled-over league');
	rolled.weekResult = { season: '2026', week: 5, result: 'L', points: 80, oppPoints: 90 };
	s2 = ctx.computeWeeklySummary([w, rolled]);
	assert.equal(s2.record, '1-0', 'last week\'s stored result is not this week\'s');
	assert.deepEqual(plain(s2.missing.map((x) => x.id)), ['7']);
	// Stored results alone (every provider moved on): the newest stored week.
	const a = lg('8', '0', '0', [], []);
	a.weekResult = { season: '2026', week: 6, result: 'L', points: 1, oppPoints: 2, median: { result: 'W' } };
	rolled.weekResult = { season: '2026', week: 6, result: 'T', points: 3, oppPoints: 3 };
	s2 = ctx.computeWeeklySummary([a, rolled]);
	assert.equal(s2.record, '1-1-1');
	assert.deepEqual(plain(s2.won.map((e) => [e.league.id, e.median])), [['8', true]]);
	// A live final for a NEWER week than the stored ones wins (Tuesday
	// before the sync's window opens: stored results are still last week's).
	const s3 = ctx.computeWeeklySummary([fin(lg('9', '50', '40', [], []), 7), rolled]);
	assert.equal(s3.week, 7);
	assert.deepEqual(plain(s3.missing.map((x) => x.id)), ['7']);
	// Another season's stored result is ignored.
	vm.runInContext("pageData = { year: 2027 };", ctx);
	assert.deepEqual(plain(ctx.computeWeeklySummary([rolled]).missing.map((x) => x.id)), ['7']);
	vm.runInContext("pageData = null;", ctx);

	// The window: Tuesday through the cutoff, never Monday or past it.
	ctx.pastWeeklyRolloverCutoff = () => false;
	assert.equal(ctx.weeklySummaryCardIsActive(TUESDAY), true);
	assert.equal(ctx.weeklySummaryCardIsActive(MONDAY), false);
	assert.equal(ctx.weeklySummaryCardIsActive(new Date(2026, 6, 14, 12, 0, 0)), false, 'offseason');
	ctx.pastWeeklyRolloverCutoff = () => true;
	assert.equal(ctx.weeklySummaryCardIsActive(TUESDAY), false);
	assert.equal(ctx.renderMondayNightManiaCard([w], TUESDAY), null);

	ctx.pastWeeklyRolloverCutoff = () => false;
	const card = ctx.renderMondayNightManiaCard([w, l, t], TUESDAY);
	assert.equal(card.attrs.id, 'weekly-summary');
	const text = fullText(card);
	assert.match(text, /^Weekly Summary \(1-1-1\)/);
	assert.match(text, /Won: L1/);
	assert.match(text, /Lost: L2/);
	assert.match(text, /Tied: L3/);
	assert.doesNotMatch(text, /Mayhem|predict|Not available/);
	assert.match(fullText(ctx.renderMondayNightManiaCard([m], TUESDAY)), /Lost: L5 \(median\)/);
	rolled.weekResult = { season: '2026', week: 5, result: 'L', points: 80, oppPoints: 90 };
	assert.match(fullText(ctx.renderMondayNightManiaCard([w, rolled], TUESDAY)), /Weekly Summary \(1-0\).*Not available yet: L7/s);

	// Before any live poll: draws when every league is accounted for, waits otherwise.
	setState(ctx, games, false);
	assert.match(fullText(ctx.renderMondayNightManiaCard([w, l, t], TUESDAY)), /^Weekly Summary \(1-1-1\)/);
	assert.match(fullText(ctx.renderMondayNightManiaCard([w, rolled], TUESDAY)), /Loading live scores/);
	rolled.weekResult = { season: '2026', week: 6, result: 'W', points: 130, oppPoints: 90 };
	assert.match(fullText(ctx.renderMondayNightManiaCard([w, rolled], TUESDAY)), /^Weekly Summary \(2-0\)/, 'stored result: no wait');
	setState(ctx, games);

	// Logged out: nothing.
	const out = makeContext();
	out.pastWeeklyRolloverCutoff = () => false;
	setState(out, games);
	assert.equal(out.renderMondayNightManiaCard([w], TUESDAY), null);
}

{
	// The page's medianGameResult is a copy of api/_lib/weeklyresults.mjs's
	// (the sync's stored weekResult and the weekly push use that one); a
	// drift would make the card and the stored result disagree about the
	// same week. Compared on seeded random weeks, with scores coarse enough
	// that ties at the dividing line come up often.
	const ctx = makeContext();
	let seed = 12345;
	const rand = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
	for (let i = 0; i < 3000; i++) {
		const n = 1 + Math.floor(rand() * 13);
		const scores = Array.from({ length: n }, () => Math.round(rand() * 20) * 5);
		const mine = scores[Math.floor(rand() * n)];
		assert.equal(ctx.medianGameResult(mine, scores), moduleMedianGameResult(mine, scores), `median game drifted for ${mine} in [${scores}]`);
	}
}

console.log('test-monday-night-mania: ok');
