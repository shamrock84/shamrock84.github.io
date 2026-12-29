// The Playoffs tab: scripts/lib/playoffs.mjs (seeding, odds, brackets, when to
// re-read) and the card myffl.html draws from it. No network.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  lastFinishedWeek, seedTeams, tallyGames, playoffOdds, standardRounds, markMflWinners,
  parseMflSchedule, espnPlayoffs, playoffsAreFresh, fetchLeaguePlayoffs,
} from './lib/playoffs.mjs';

// ---- weeks
const kickoff = Date.parse('2026-09-11T00:20:00Z');
assert.equal(lastFinishedWeek(new Date('2026-09-01T00:00:00Z'), kickoff), 0);
assert.equal(lastFinishedWeek(new Date('2026-09-14T12:00:00Z'), kickoff), 0, 'Monday of week 1');
assert.equal(lastFinishedWeek(new Date('2026-09-16T12:00:00Z'), kickoff), 1);
assert.equal(lastFinishedWeek(new Date('2027-03-01T00:00:00Z'), kickoff), 18);

// ---- seeding
const team = (id, wins, pf, more = {}) => ({ id, wins, pf, div: null, divWins: 0, h2h: {}, ...more });
{
  const sort = 'PCT,H2H,PTS';
  // A division winner outranks a better record.
  const divs = [team('a', 10, 100, { div: '1' }), team('b', 9, 100, { div: '1' }), team('c', 5, 90, { div: '2' }), team('d', 4, 200, { div: '2' })];
  assert.deepEqual(seedTeams(divs, { spots: 3, sort }).order, ['a', 'c', 'b', 'd']);

  // Two tied: head-to-head beats points, but only where the league sorts by it.
  const two = [team('a', 5, 100, { h2h: { b: 0.5 } }), team('b', 5, 200, { h2h: { a: -0.5 } })];
  assert.deepEqual(seedTeams(two, { spots: 1, sort }).order, ['a', 'b']);
  assert.deepEqual(seedTeams(two, { spots: 1, sort: 'PCT,PTS' }).order, ['b', 'a']);

  // Three tied: points place one, then the remaining pair goes by head-to-head.
  const three = [team('a', 5, 300, { h2h: { b: -0.5 } }), team('b', 5, 100, { h2h: { a: 0.5, c: 0.5 } }), team('c', 5, 200, { h2h: { b: -0.5 } })];
  assert.deepEqual(seedTeams(three, { spots: 2, sort }).order, ['a', 'b', 'c']);

  // Division record decides a title before points, when the sort names it.
  const title = [team('a', 5, 300, { div: '1', divWins: 1 }), team('b', 5, 100, { div: '1', divWins: 3 }), team('c', 9, 1, { div: '2' })];
  assert.deepEqual(seedTeams(title, { spots: 2, sort: 'PCT,DIVPCT,PTS' }).seeds, ['c', 'b']);
  assert.deepEqual(seedTeams(title, { spots: 2, sort: 'PCT,PTS' }).seeds, ['c', 'a']);

  // The last spot on points, whatever the record.
  const pts = [team('a', 9, 100), team('b', 8, 100), team('c', 7, 100), team('d', 1, 500)];
  assert.deepEqual(seedTeams(pts, { spots: 3, pointsSpot: true }).order, ['a', 'b', 'd', 'c']);
  assert.deepEqual(seedTeams(pts, { spots: 3 }).order, ['a', 'b', 'c', 'd']);
}

// ---- odds
{
  const ids = ['1', '2', '3', '4'];
  const divs = new Map();
  const played = [
    { week: 1, a: '1', b: '2', as: 150, bs: 80 }, { week: 1, a: '3', b: '4', as: 120, bs: 85 },
    { week: 2, a: '1', b: '3', as: 155, bs: 118 }, { week: 2, a: '2', b: '4', as: 90, bs: 88 },
  ];
  const left = [{ week: 3, a: '1', b: '4', as: null, bs: null }, { week: 3, a: '2', b: '3', as: null, bs: null }];
  const options = { spots: 2, sort: '' };
  const teams = tallyGames(ids, divs, played);
  assert.equal(playoffOdds(tallyGames(ids, divs, []), left, options), null, 'nothing played, no odds');
  const odds = playoffOdds(teams, [...played, ...left], options);
  assert.deepEqual([...odds], [...playoffOdds(teams, [...played, ...left], options)], 'same games, same numbers');
  assert.ok(Math.abs([...odds.values()].reduce((a, b) => a + b, 0) - 200) < 0.5, 'two spots are 200%');
  assert.ok(odds.get('1') > odds.get('4'));
  assert.deepEqual(teams.map((t) => t.wins), [2, 1, 1, 0], 'a simulation leaves the real tally alone');
  const over = playoffOdds(teams, played, options);
  assert.deepEqual([...over.values()].sort(), [0, 0, 100, 100]);
}

// ---- bracket formats
const pairs = (n) => standardRounds(n, 15).map((r) => r.games.map((g) => [g.a, g.b].map((s) => s.seed ?? `w${s.from.win}`).join('v')));
assert.deepEqual(pairs(4), [['1v4', '2v3'], ['w1vw2']]);
assert.deepEqual(pairs(5), [['4v5'], ['1vw1', '2v3'], ['w2vw3']]);
assert.deepEqual(pairs(6), [['4v5', '3v6'].sort().reverse(), ['1vw1', '2vw2'], ['w3vw4']].map((r) => r), 'six teams');
assert.deepEqual(pairs(8)[0], ['1v8', '4v5', '2v7', '3v6']);
assert.equal(standardRounds(6, 15)[2].week, 17);

// ---- winners
{
  const game = (n, a, b) => ({ n, a, b, won: null });
  const brackets = () => [{ id: '1', name: 'Main', rounds: [
    { week: 15, games: [game('1', { id: 'a', pts: 90 }, { id: 'b', pts: 90 }), game('2', { id: 'c', pts: 70 }, { id: 'd', pts: 80 })] },
    { week: 16, games: [game('3', { from: { win: '1' }, id: 'b', pts: 50 }, { from: { win: '2' }, id: 'd', pts: 10 })] },
  ] }];
  const won = (through) => markMflWinners(brackets(), through)[0].rounds.flatMap((r) => r.games.map((g) => g.won));
  assert.deepEqual(won(15), ['b', 'b', null], 'a dead heat goes to whoever advanced; a live week has no winner');
  assert.deepEqual(won(16), ['b', 'b', 'a']);
  const tie = [{ id: '1', name: 'M', rounds: [{ week: 17, games: [game('1', { id: 'a', pts: 5 }, { id: 'b', pts: 5 })] }] }];
  assert.equal(markMflWinners(tie, 17)[0].rounds[0].games[0].won, null);
}

// ---- a mid-week score is partial
{
  const m = (week) => ({ week: String(week), matchup: { franchise: [{ id: 'a', score: '10' }, { id: 'b', score: '20' }] } });
  const games = parseMflSchedule({ schedule: { weeklySchedule: [m(1), m(2), m(3)] } }, 2, 1);
  assert.deepEqual(games.map((g) => g.as), [10, null], 'playoff weeks dropped, unfinished week unscored');
}

// ---- MFL end to end
const mflWorld = ({ thisYear, ids = false, finalScore = false }) => {
  const calls = [];
  const s = (seed, id, points = '') => ({ seed: String(seed), ...(ids ? { franchise_id: id } : {}), points });
  const body = { playoffBracket: { playoffRound: [
    { week: '3', playoffGame: [
      { game_id: '1', home: s(1, '0001', '99'), away: s(4, '0004', '50') },
      { game_id: '2', home: s(2, '0002', '60'), away: s(3, '0003', '70') }] },
    { week: '4', playoffGame: {
      game_id: '3',
      home: { winner_of_game: '1', points: finalScore ? '80' : '', ...(ids ? { franchise_id: '0001' } : {}) },
      away: { winner_of_game: '2', points: finalScore ? '81' : '', ...(ids ? { franchise_id: '0003' } : {}) } } },
  ] } };
  const listing = { playoffBrackets: { playoffBracket: { id: '1', name: 'Championship', bracketWinnerTitle: 'League Champion', teamsInvolved: '4', startWeek: '3' } } };
  const f = (id, score) => ({ id, score });
  const schedule = { schedule: { weeklySchedule: [
    { week: '1', matchup: [{ franchise: [f('0001', '100'), f('0002', '90')] }, { franchise: [f('0003', '95'), f('0004', '80')] }] },
    { week: '2', matchup: [{ franchise: [f('0001', '101'), f('0003', '91')] }, { franchise: [f('0002', '96'), f('0004', '81')] }] },
  ] } };
  return {
    calls,
    leagueData: { league: { lastRegularSeasonWeek: '2', standingsSort: 'PCT,PTS', franchises: { franchise: ['0001', '0002', '0003', '0004'].map((id) => ({ id })) } } },
    reads: { mfl: async (type, params, year) => {
      calls.push(`${type} ${year || ''}`.trim());
      if (type === 'schedule') return schedule;
      if (type === 'playoffBrackets') return thisYear || year ? listing : { playoffBrackets: {} };
      return body;
    } },
  };
};
const league = { id: '1', name: 'L', season: '2026', provider: 'mfl', type: 'dynasty' };
const now = new Date('2026-12-01T00:00:00Z');
let projected;
{
  const w = mflWorld({ thisYear: false });
  projected = await fetchLeaguePlayoffs(league, { through: 1, now, leagueData: w.leagueData, reads: w.reads });
  assert.equal(projected.phase, 'projected');
  assert.equal(projected.formatFrom, '2025', 'borrowed from last season');
  assert.equal(projected.spots, 4);
  assert.equal(projected.oddsFrom, 'sim');
  assert.deepEqual(projected.brackets[0].rounds[0].games[0].a, { id: projected.teams[0].id, seed: 1 }, 'projected sides carry no points');

  const fixed = mflWorld({ thisYear: true });
  const own = await fetchLeaguePlayoffs(league, { through: 0, now, leagueData: fixed.leagueData, reads: fixed.reads });
  assert.equal('formatFrom' in own, false);
  assert.deepEqual(own.teams, [], 'no picture before week 1');
}
let bracket;
{
  const w = mflWorld({ thisYear: true, ids: true });
  const early = await fetchLeaguePlayoffs(league, { through: 1, now, leagueData: w.leagueData, reads: w.reads });
  assert.equal(early.phase, 'projected', 'ids on a bracket mean nothing until the regular season is over');
  bracket = await fetchLeaguePlayoffs(league, { through: 3, now, leagueData: w.leagueData, reads: w.reads });
  assert.equal(bracket.phase, 'bracket');
  assert.deepEqual(bracket.brackets[0].rounds.map((r) => r.games.map((g) => g.won)), [['a', 'b'], [null]]);
  assert.equal('doneAt' in bracket, false);
  const d = mflWorld({ thisYear: true, ids: true, finalScore: true });
  const done = await fetchLeaguePlayoffs(league, { through: 4, now, leagueData: d.leagueData, reads: d.reads });
  assert.equal(done.doneAt, now.toISOString());
  assert.equal(await fetchLeaguePlayoffs({ ...league, type: 'draftonly' }, {}), null);
  assert.equal(await fetchLeaguePlayoffs({ ...league, provider: 'sleeper' }, {}), null);

  // ---- freshness
  const at = (hours) => new Date(now.getTime() + hours * 3600e3);
  assert.equal(playoffsAreFresh(projected, '2026', 1, at(4)), true);
  assert.equal(playoffsAreFresh(projected, '2026', 1, at(21)), false, 'a day old');
  assert.equal(playoffsAreFresh(projected, '2026', 2, at(4)), false, 'a week has ended');
  assert.equal(playoffsAreFresh(projected, '2027', 1, at(4)), false, 'last season');
  assert.equal(playoffsAreFresh(null, '2026', 1, now), false);
  assert.equal(playoffsAreFresh({ ...bracket, through: 4 }, '2026', 4, at(4)), false, 'a week is over but its game is undecided');
  assert.equal(playoffsAreFresh(done, '2026', 5, at(24)), false, 'stat corrections');
  assert.equal(playoffsAreFresh(done, '2026', 6, at(24 * 30)), true, 'settled for good');
}

// ---- ESPN
{
  const data = (schedule) => ({
    settings: { scheduleSettings: { playoffTeamCount: 4, matchupPeriodCount: 14, matchupPeriods: { 15: [15], 16: [16, 17] } } },
    teams: [3, 1, 2, 4, 5].map((seed, i) => ({ id: i + 1, playoffSeed: seed, divisionId: 0, record: { overall: { wins: 5, losses: 5 } },
      currentSimulationResults: { playoffPct: seed <= 4 ? 0.876 : 0, playoffClinchType: seed === 1 ? 'TOP_SEED' : seed === 5 ? 'ELIMINATED' : 'UNKNOWN' } })),
    schedule,
  });
  const p = espnPlayoffs(data([]), 10);
  assert.equal(p.phase, 'projected');
  assert.deepEqual(p.teams.map((t) => [t.id, t.seed, t.clinch ?? null]), [['2', 1, 'in'], ['3', 2, null], ['1', 3, null], ['4', 4, null], ['5', 5, 'out']]);
  assert.equal(p.teams[1].odds, 87.6);
  assert.equal(p.brackets[0].rounds[1].week, 17, 'a two-week final ends in its last week');

  const game = (id, home, away, h, a, winner) => ({ id, matchupPeriodId: 15, playoffTierType: 'WINNERS_BRACKET', home: { teamId: home, totalPoints: h }, away: { teamId: away, totalPoints: a }, winner });
  const b = espnPlayoffs(data([game(71, 3, 1, 90, 100, 'AWAY'), game(72, 2, 4, 120, 80, 'HOME')]), 15);
  assert.equal(b.phase, 'bracket');
  assert.deepEqual(b.brackets[0].rounds[0].games.map((g) => g.won), ['b', 'a']);
  assert.deepEqual(b.brackets[0].rounds[1].games[0], { n: '3', a: { from: { win: '72' } }, b: { from: { win: '71' } }, won: null }, 'the final waits on the real games');
}

// ---- the page
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = fs.readFileSync(path.join(root, 'myffl.html'), 'utf8').match(/<script>([\s\S]*)<\/script>/)[1];
const node = (tag = 'div') => {
  const n = {
    tag, children: [], attrs: {}, className: '', textContent: '', dataset: {}, style: {}, title: '',
    classList: { add(c) { n.className += ` ${c}`; }, remove() {}, toggle() {}, contains: (c) => n.className.split(/\s+/).includes(c) },
    addEventListener() {}, removeEventListener() {}, setAttribute(k, v) { n.attrs[k] = v; }, getAttribute: (k) => n.attrs[k],
    appendChild(c) { n.children.push(c); return c; }, append(...c) { n.children.push(...c); }, insertBefore(c) { n.children.unshift(c); return c; }, prepend(c) { n.children.unshift(c); },
    querySelector: () => null, querySelectorAll: () => [], closest: () => null, focus() {}, remove() {},
  };
  return n;
};
const ctx = {
  console, URL, URLSearchParams, setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  document: { addEventListener() {}, getElementById: () => node(), querySelector: () => null, querySelectorAll: () => [], createElement: node, createTextNode: (t) => ({ textContent: t, children: [], className: '' }), body: node(), documentElement: node() },
  window: { addEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {} }), location: { hash: '', search: '' } },
  location: { hash: '', search: '' }, history: { replaceState() {} }, navigator: {}, fetch: () => new Promise(() => {}), matchMedia: () => ({ matches: false, addEventListener() {} }),
};
ctx.window.document = ctx.document;
vm.createContext(ctx);
try { vm.runInContext(source, ctx); } catch { /* start-up needs a real page; the functions below are hoisted */ }
const run = (code, value) => { ctx.__v = value; return vm.runInContext(code, ctx); };
const flat = (n) => [n, ...n.children.flatMap(flat)];
const texts = (n, cls) => flat(n).filter((x) => (x.className || '').split(/\s+/).includes(cls)).map((x) => x.textContent);

const standings = [['0001', 'Aces', true], ['0002', 'Bears', false], ['0003', 'Cubs', false], ['0004', 'Dogs', false]]
  .map(([franchiseId, teamName, isMe]) => ({ franchiseId, teamName, isMe, wins: 1, losses: 1, ties: 0 }));
const onPage = (playoffs, more = {}) => ({ id: '1', name: 'L', season: '2026', type: 'dynasty', standings, playoffs, ...more });
{
  const scoring = { week: 3, teams: standings.map((s) => ({ franchiseId: s.franchiseId, score: 42 })) };
  const p = run('renderPlayoffBracket(__v, playoffBracketsShown(__v.playoffs)[0])', onPage(projected, { scoring }));
  assert.deepEqual(texts(p, 'playoff-pts'), [], 'a projected game never shows a live score');
  assert.deepEqual(texts(p, 'playoff-name').slice(-2), ['1/4 winner', '2/3 winner']);
  assert.deepEqual(texts(p, 'playoff-round-label'), ['Semifinals · Week\u00a03', 'Fantasy Bowl · Week\u00a04']);

  const b = run('renderPlayoffBracket(__v, playoffBracketsShown(__v.playoffs)[0])', onPage(bracket, { scoring: { ...scoring, week: 4 } }));
  assert.deepEqual(texts(b, 'playoff-pts'), ['99.00', '50.00', '60.00', '70.00', '42.00', '42.00']);
  assert.equal(texts(b, 'playoff-live').length, 2);
  assert.equal(texts(b, 'playoff-won').length, 2);

  const status = (l) => run('playoffStatusText(__v)', l);
  assert.equal(status(onPage(bracket)), 'My team plays Cubs in the Fantasy Bowl, Week 4');
  const as = (id) => onPage(bracket, { standings: standings.map((s) => ({ ...s, isMe: s.franchiseId === id })) });
  assert.equal(status(as('0004')), 'My team lost in the Fantasy Bowl semifinals');
  assert.equal(status(onPage(bracket, { standings: standings.map((s) => ({ ...s, isMe: false })) })), null);
  assert.match(status(onPage(projected)), /^My team is the 1 seed today, /);

  // The summary card's few words.
  const short = (l) => { const x = run('playoffShortStatus(__v)', l); return x && `${x.state}: ${x.text}`; };
  assert.equal(short(onPage(bracket)), 'in: Fantasy Bowl vs Cubs');
  assert.equal(short(as('0004')), 'out: Lost in Fantasy Bowl semifinals');
  assert.equal(short(as('0009')), null, 'no team of mine in the league');
  assert.match(short(onPage(projected)), /^in: 1 seed, /);
  const won = structuredClone(bracket);
  won.brackets[0].rounds[1].games[0].won = 'a';
  assert.equal(short(onPage(won)), 'won: Won Fantasy Bowl');
  assert.equal(short(onPage(won, { standings: as('0003').standings })), 'out: Lost Fantasy Bowl');
  const missed = structuredClone(bracket);
  missed.brackets[0].rounds[0].games[0].b.id = '0008';
  assert.equal(short(onPage(missed, { standings: as('0004').standings })), 'out: Missed the playoffs');
  assert.equal(short(onPage({ ...projected, teams: [{ id: '0001', seed: 6, odds: 41 }] })), 'out: 2 back, 41%');
  const card = run('renderPlayoffSummaryCard(__v)', [onPage(bracket), as('0004'), onPage(null)]);
  assert.equal(texts(card, 'team')[0], 'Playing for Fantasy Bowl (1)');
  assert.equal(texts(card, 'playoff-summary-row').length, 2);
  assert.equal(run('renderPlayoffSummaryCard(__v)', [onPage({ ...projected, teams: [] })]), null, 'nothing before week 1');

  // The 3rd Place Game and the Toilet Bowl, by whoever plays in them.
  const g = (n, a, b, won = null) => ({ n, a, b, won });
  const third = (game) => { const b = structuredClone(bracket); b.brackets.push({ id: '2', name: 'Some Consolation', rounds: [{ week: 4, games: [game] }] }); return b; };
  const thirdGame = (won) => g('1', { id: '0002', from: { lose: '2', bracket: '1' } }, { id: '0004', from: { lose: '1', bracket: '1' } }, won);
  const dogs = as('0004').standings;
  assert.equal(short(onPage(third(thirdGame()), { standings: dogs })), 'in: 3rd Place Game vs Bears');
  assert.equal(status(onPage(third(thirdGame()), { standings: dogs })), 'My team plays Bears in the 3rd Place Game, Week 4');
  assert.equal(short(onPage(third(thirdGame('b')), { standings: dogs })), 'won: Won 3rd Place Game');
  assert.equal(status(onPage(third(thirdGame('a')), { standings: dogs })), 'My team lost the 3rd Place Game');
  const early = structuredClone(bracket);
  early.brackets[0].rounds.unshift({ week: 2, games: [g('0', { id: '0005' }, { id: '0006' }, 'a')] });
  assert.equal(status(onPage(early, { standings: [{ franchiseId: '0006', teamName: 'Me', isMe: true }] })), 'My team lost in round 1 of the Fantasy Bowl');
  const names = (p) => run('playoffBracketsShown(__v)', p).map((b) => b.name);
  // ESPN gives no feeder games and lists it beside other pairings.
  const espn = structuredClone(bracket);
  espn.brackets.push({ id: 'winners_consolation_ladder', name: 'Winners\u2019 Consolation', rounds: [{ week: 4, games: [g('8', { id: '0002' }, { id: '0004' }), g('9', { id: '0005' }, { id: '0006' })] }] });
  espn.brackets.push({ id: 'losers_consolation_ladder', name: 'Consolation Ladder', rounds: [
    { week: 3, games: [g('10', { id: '0007' }, { id: '0008' }, 'a'), g('11', { id: '0009' }, { id: '0010' }, 'a')] },
    { week: 4, games: [g('12', { id: '0007' }, { id: '0009' }), g('13', { id: '0008' }, { id: '0010' })] }] });
  assert.deepEqual([...names(espn)], ['Fantasy Bowl', '3rd Place Game', 'Toilet Bowl', 'Winners\u2019 Consolation']);
  const inEspn = (id) => short(onPage(espn, { standings: [...standings.map((s) => ({ ...s, isMe: false })), { franchiseId: id, teamName: 'Me', isMe: true }] }));
  assert.equal(inEspn('0007'), 'toilet: Toilet Bowl in Week 4');
  assert.equal(inEspn('0008'), 'out: Lost in Toilet Bowl', 'off the winning line of a ladder');
  const toilet = structuredClone(bracket);
  toilet.brackets.push(
    { id: '4', name: 'Toilet Bowl Consolation', rounds: [{ week: 4, games: [g('1', { id: '0005', from: { lose: '1', bracket: '3' } }, { from: { lose: '2', bracket: '3' } })] }] },
    { id: '3', name: 'Toilet Bowl', rounds: [{ week: 3, games: [g('1', { id: '0005' }, { id: '0006' }, 'b'), g('2', { id: '0007' }, { id: '0008' }, 'a')] }, { week: 4, games: [g('3', { id: '0006' }, { id: '0007' })] }] });
  assert.deepEqual([...names(toilet)], ['Fantasy Bowl', 'Toilet Bowl', 'Toilet Bowl 3rd Place Game']);

  // Best finish first.
  const finish = (l) => run('playoffFinish(__v)', l);
  assert.equal(finish(onPage(bracket)), 1.5, 'in the Fantasy Bowl');
  assert.equal(finish(onPage(won)), 1);
  assert.equal(finish(onPage(won, { standings: as('0003').standings })), 2);
  assert.equal(finish(as('0004')), 3.5, 'lost a semifinal');
  assert.equal(finish(onPage(third(thirdGame('b')), { standings: dogs })), 3);
  assert.equal(finish(onPage(third(thirdGame('a')), { standings: dogs })), 4);
  const meIs = (p, id) => finish(onPage(p, { standings: [{ franchiseId: id, teamName: 'Me', isMe: true }] }));
  assert.equal(meIs(toilet, '0006'), 5.5, 'the Toilet Bowl starts below the playoff field');
  assert.equal(meIs(toilet, '0005'), 7.5);
  assert.equal(meIs(espn, '0007'), 5.5, 'top of an ESPN ladder');
  assert.equal(meIs(espn, '0008'), 7.5);
  const seeded = (seed, odds, more) => finish(onPage({ ...projected, teams: [{ id: '0001', seed, odds, ...more }] }));
  assert.ok(seeded(1, 99) < seeded(3, 98) && seeded(3, 98) < seeded(5, 60) && seeded(5, 60) < seeded(5, 20));
  assert.equal(seeded(6, 0, { clinch: 'out' }), 6);
  const order = run('renderPlayoffSummaryCard(__v)', [as('0004'), onPage(won, { standings: as('0003').standings }), onPage(bracket)]);
  assert.deepEqual(flat(order).filter((n) => /^playoff-summary-(in|won|toilet|out)$/.test(n.className)).map((n) => n.textContent),
    ['Fantasy Bowl vs Cubs', 'Lost Fantasy Bowl', 'Lost in Fantasy Bowl semifinals']);

  // The drawn tree: every game centred on what feeds it, no lines crossing.
  const treeOf = (rounds) => {
    const t = run('playoffTree(__v)', { id: '1', name: 'M', rounds });
    return t && { rows: t.rows, at: Object.fromEntries(t.nodes.map((n) => [n.game.n, `${n.col}:${n.first}-${n.last}`])) };
  };
  assert.deepEqual(treeOf(standardRounds(4, 16)), { rows: 2, at: { 1: '0:0-0', 2: '0:1-1', 3: '1:0-1' } });
  assert.deepEqual(treeOf(standardRounds(5, 15)), { rows: 2, at: { 1: '0:0-0', 2: '1:0-0', 3: '1:1-1', 4: '2:0-1' } }, 'a bye game has its own row');
  assert.equal(treeOf(standardRounds(8, 15)).rows, 4);
  // MFL lists round one in seed order, not beside the game each feeds.
  const w = (n) => ({ from: { win: n } });
  assert.deepEqual(treeOf([
    { week: 15, games: [g('1', { seed: 3 }, { seed: 6 }), g('2', { seed: 4 }, { seed: 5 })] },
    { week: 16, games: [g('3', { seed: 1 }, w('2')), g('4', { seed: 2 }, w('1'))] },
    { week: 17, games: [g('5', w('4'), w('3'))] }]).at, { 2: '0:0-0', 3: '1:0-0', 1: '0:1-1', 4: '1:1-1', 5: '2:0-1' }, 'the 1 seed\u2019s half is on top');
  // ESPN names no feeders: the winner's earlier game.
  assert.deepEqual(treeOf([
    { week: 16, games: [g('71', { id: 'a' }, { id: 'b' }, 'a'), g('72', { id: 'c' }, { id: 'd' }, 'b')] },
    { week: 17, games: [g('80', { id: 'd' }, { id: 'a' })] }]).at, { 72: '0:0-0', 71: '0:1-1', 80: '1:0-1' });
  // The final lists its sides to match: 1 seed's half first.
  const upside = structuredClone(bracket);
  const last = upside.brackets[0].rounds[1].games[0];
  [last.a, last.b] = [last.b, last.a];
  assert.deepEqual(texts(run('renderPlayoffBracket(__v, playoffBracketsShown(__v.playoffs)[0])', onPage(upside)), 'playoff-name').slice(-2), ['Aces', 'Cubs']);
  assert.equal(treeOf(espn.brackets[2].rounds), null, 'a ladder is not a tree');
  const drawn = run('renderPlayoffBracket(__v, playoffBracketsShown(__v.playoffs)[0])', onPage(bracket));
  assert.equal(flat(drawn).filter((n) => n.className.startsWith('playoff-line')).length, 3);

  const odds = (t) => run('playoffOddsText(__v)', t);
  assert.equal(odds({ odds: 100 }), '>99%', 'a simulated 100% is not a clinch');
  assert.equal(odds({ odds: 0 }), '<1%');
  assert.equal(odds({ odds: 100, clinch: 'in' }), 'In');
  assert.equal(odds({}), '\u2014');
}

console.log('test-playoffs: ok');
