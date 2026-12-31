// Tests for scripts/lib/vikings-games.mjs, plus a check of the committed
// data/vikings-games.json against the schedule and against itself.
//
// Run: node scripts/test-vikings-games.mjs
//
// Why CI runs it: the file joins two feeds on the week number, so a shift would
// credit one game's touchdowns to another without any error.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { csvReader, gameKey, buildGame, buildSeasonGames, describePlay, mismatches, needsRefresh } from './lib/vikings-games.mjs';

let failures = 0;
function check(name, fn) {
  try { fn(); console.log(`  ok   ${name}`); } catch (e) { failures++; console.log(`  FAIL ${name} — ${e.message}`); }
}

check('csv: quotes, doubled quotes, commas, any chunk boundary, missing columns', () => {
  const text = 'a,b,c\n1,"x, ""y""",3\r\n4,,"line\nbreak"\n';
  for (const size of [1, 2, 5, 100]) {
    const rows = [];
    const r = csvReader(['c', 'b'], (x) => rows.push(x));
    for (let i = 0; i < text.length; i += size) r.write(text.slice(i, i + size));
    r.end();
    assert.deepEqual(rows, [{ c: '3', b: 'x, "y"' }, { c: 'line\nbreak', b: '' }]);
  }
  assert.throws(() => csvReader(['zzz'], () => {}).write('a,b\n'), /zzz/);
});

check('playoff weeks follow the season length', () => {
  assert.equal(gameKey(2026, 'REG', '9'), '9');
  assert.equal(gameKey(2017, 'POST', '19'), 'po2');
  assert.equal(gameKey(2022, 'POST', '19'), 'po1');
});

const names = new Map([['q', 'Kirk Cousins'], ['w', 'Justin Jefferson'], ['k', 'Greg Joseph'], ['s', 'Harrison Smith']]);
const play = (o) => ({ home_team: 'MIN', away_team: 'WAS', season_type: 'REG', week: '3', game_date: '2022-09-25', posteam: 'MIN', qtr: '4', time: '10:00', play_type: 'pass',
  yards_gained: '0', touchdown: '0', total_home_score: '0', total_away_score: '0', home_score: '17', away_score: '14', wp: '0.5', wpa: '0', ...o });
const plays = [
  play({ posteam: 'WAS', touchdown: '1', td_team: 'WAS', td_player_name: 'X.Y', play_type: 'run', rush_touchdown: '1', yards_gained: '3', total_away_score: '6' }),
  play({ posteam: 'WAS', total_away_score: '14' }),
  play({ posteam: 'WAS', interception: '1', interception_player_id: 's', touchdown: '1', td_team: 'MIN', td_player_id: 's', return_yards: '30', total_home_score: '7', total_away_score: '14', wpa: '-0.3' }),
  play({ touchdown: '1', td_team: 'MIN', td_player_id: 'w', pass_touchdown: '1', passer_player_id: 'q', receiver_player_id: 'w', yards_gained: '1', total_home_score: '14', total_away_score: '14' }),
  // We punt, their returner drops it, we recover: a takeaway although we are posteam.
  play({ play_type: 'punt', fumble_lost: '1', fumbled_1_team: 'WAS', fumble_recovery_1_team: 'MIN', total_home_score: '14', total_away_score: '14' }),
  // They punt, we drop it: not one.
  play({ posteam: 'WAS', play_type: 'punt', fumble_lost: '1', fumbled_1_team: 'MIN', fumble_recovery_1_team: 'WAS', total_home_score: '14', total_away_score: '14' }),
  play({ play_type: 'field_goal', kicker_player_id: 'k', kick_distance: '45', field_goal_result: 'made', time: '00:07', total_home_score: '17', total_away_score: '14' }),
];
const stat = { player_id: 'q', player_display_name: 'Kirk Cousins', season_type: 'REG', week: '3', team: 'MIN', completions: '1', attempts: '2', passing_yards: '1', passing_tds: '1', passing_interceptions: '0' };

check('a game: touchdowns, takeaways, comeback, late winner, swings', () => {
  const g = buildGame(plays, [stat, { player_display_name: 'Nobody' }], names);
  assert.equal(g.opp, 'WSH', 'ESPN\u2019s abbreviation');
  assert.deepEqual([g.r, g.pf, g.pa, g.home], ['W', 17, 14, true]);
  assert.deepEqual(g.td.map((t) => [t.us, t.k, t.y, t.n, t.by]), [[false, 'rush', 3, 'X.Y', undefined], [true, 'int', 30, 'Harrison Smith', undefined], [true, 'pass', 1, 'Justin Jefferson', 'Kirk Cousins']]);
  assert.equal(g.to, 2);
  assert.equal(g.back, 14);
  assert.deepEqual(g.win, { q: 4, t: '00:07', x: 'Greg Joseph 45-yard field goal good' });
  assert.deepEqual([g.big[0].w0, g.big[0].w1], [50, 80]);
  assert.deepEqual(g.pl, [{ n: 'Kirk Cousins', pa: [1, 2, 1, 1, 0] }]);
});
check('play text reads as English', () => {
  assert.equal(describePlay(plays[3], names), 'Kirk Cousins to Justin Jefferson, 1-yard touchdown');
  assert.equal(describePlay({ ...plays[3], touchdown: '0', td_team: '' }, names), 'Kirk Cousins to Justin Jefferson, 1 yard');
});
check('a game in progress, or with no player stats yet, is left out', () => {
  assert.deepEqual(Object.keys(buildSeasonGames(2022, plays, [stat], names)), ['3']);
  assert.deepEqual(buildSeasonGames(2022, plays.slice(0, -1), [stat], names), {});
  assert.deepEqual(buildSeasonGames(2022, plays, [], names), {});
});
check('refresh: only for a finished game not on file, or in the playoffs', () => {
  const nov = new Date('2026-11-10T12:00:00Z');
  assert.equal(needsRefresh({ 1: {} }, [{ wk: 1, r: 'W' }, { wk: 2 }, { wk: 3, bye: true }], nov), false);
  assert.equal(needsRefresh({ 1: {} }, [{ wk: 1, r: 'W' }, { wk: 2, r: 'L' }], nov), true);
  assert.equal(needsRefresh({}, [], new Date('2027-01-20T12:00:00Z')), true);
});
check('mismatches names a score that differs', () => {
  assert.equal(mismatches({ 3: { pf: 17, pa: 14, home: true } }, [{ wk: 3, home: true, pf: 17, pa: 14 }, { wk: 4, bye: true }]).length, 0);
  assert.equal(mismatches({ 3: { pf: 17, pa: 14, home: true } }, [{ wk: 3, home: true, pf: 17, pa: 13 }]).length, 1);
});

const file = JSON.parse(fs.readFileSync('data/vikings-games.json', 'utf8')).seasons;
const history = JSON.parse(fs.readFileSync('data/vikings-history.json', 'utf8')).seasons;
check('committed file: earlier seasons are complete and agree with the schedule', () => {
  for (const [year, s] of Object.entries(history)) {
    const games = file[year] || {};
    // Not `missing = fail` for a season the yearly backfill just added: the
    // games file fills it on its own next run.
    if (!file[year]) continue;
    assert.deepEqual(mismatches(games, s.schedule, s.postseason), [], year);
    for (const g of s.schedule) if (g.r) assert.ok(games[g.wk], `${year} week ${g.wk} missing`);
    for (const g of s.postseason || []) assert.ok(games[`po${g.wk}`], `${year} playoff ${g.wk} missing`);
  }
});
check('committed file: touchdowns match the player lines', () => {
  for (const [year, games] of Object.entries(file)) for (const [key, g] of Object.entries(games)) {
    const scored = g.td.filter((t) => t.us && (t.k === 'pass' || t.k === 'rush')).length;
    const credited = g.pl.reduce((n, p) => n + (p.ru ? p.ru[2] : 0) + (p.re ? p.re[2] : 0), 0);
    assert.equal(scored, credited, `${year}-${key}`);
  }
});

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
