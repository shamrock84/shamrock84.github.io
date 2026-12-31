// Writes data/vikings-games.json (touchdowns, player lines and big plays per
// Vikings game) from nflverse's public files. The shape and the reasoning are
// in scripts/lib/vikings-games.mjs.
//
// Default run: the current season only, and only when needsRefresh says there is
// something new; the whole season is rebuilt, so late stat corrections come
// along with the next game. An earlier season is read only when the file has
// none of it (~25MB each). `--all` rereads everything.
//
// Fails loudly: a season that can't be read, or whose scores disagree with the
// schedule, keeps its previous data and turns the run red.
//
// Run: node scripts/fetch-vikings-games.mjs [--all]

import fs from 'node:fs';
import { createGunzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { csvReader, PLAY_COLUMNS, STAT_COLUMNS, TEAM, buildSeasonGames, mismatches, needsRefresh } from './lib/vikings-games.mjs';
import { seasonsToBackfill } from './lib/vikings-history.mjs';

const OUT = 'data/vikings-games.json';
const BASE = 'https://github.com/nflverse/nflverse-data/releases/download';
const all = process.argv.includes('--all');

async function readCsv(url, columns, keep) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} at ${url}`);
  const rows = [];
  const reader = csvReader(columns, (r) => { if (keep(r)) rows.push(r); });
  const body = Readable.fromWeb(res.body);
  const text = url.endsWith('.gz') ? body.pipe(createGunzip()) : body;
  body.on('error', (e) => { if (text !== body) text.destroy(e); });
  text.setEncoding('utf8');
  for await (const chunk of text) reader.write(chunk);
  reader.end();
  return rows;
}

async function fetchSeason(season) {
  const names = new Map();
  const stats = await readCsv(`${BASE}/stats_player/stats_player_week_${season}.csv`, STAT_COLUMNS, (r) => {
    names.set(r.player_id, r.player_display_name);
    return r.team === TEAM;
  });
  const plays = await readCsv(`${BASE}/pbp/play_by_play_${season}.csv.gz`, PLAY_COLUMNS, (r) => r.home_team === TEAM || r.away_team === TEAM);
  return buildSeasonGames(season, plays, stats, names);
}

const snapshot = JSON.parse(fs.readFileSync('data/rosters.json', 'utf8'));
const history = JSON.parse(fs.readFileSync('data/vikings-history.json', 'utf8')).seasons;
const current = snapshot.nflSchedules && snapshot.nflSchedules.season;
if (!current) throw new Error('data/rosters.json carries no nflSchedules.season');
const currentSchedule = snapshot.nflSchedules.teams[TEAM];

const before = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
const seasons = before ? { ...JSON.parse(before).seasons } : {};
const wanted = seasonsToBackfill(current).filter((y) => all || !seasons[y]);
if (all || needsRefresh(seasons[current], currentSchedule)) wanted.push(Number(current));

const problems = [];
for (const year of wanted) {
  try {
    const games = await fetchSeason(year);
    const past = history[year] || {};
    const bad = String(year) === String(current) ? mismatches(games, currentSchedule) : mismatches(games, past.schedule, past.postseason);
    if (bad.length) throw new Error(`scores disagree with the schedule: ${bad.join('; ')}`);
    if (Object.keys(games).length < Object.keys(seasons[year] || {}).length) throw new Error('fewer games than already on file');
    if (Object.keys(games).length) seasons[year] = games;
    console.log(`${year}: ${Object.keys(games).length} games`);
  } catch (e) {
    problems.push(`${year}: ${e.message}`);
  }
}

// One season per line, like the other committed data files. No timestamp, so a
// run that finds nothing new leaves the file byte-identical and commits nothing.
const lines = Object.keys(seasons).sort().map((y) => `${JSON.stringify(y)}:${JSON.stringify(seasons[y])}`);
const after = `{"source":"nflverse","seasons":{\n${lines.join(',\n')}\n}}\n`;
if (after === before) console.log('No changes.');
else { fs.writeFileSync(OUT, after); console.log(`Wrote ${OUT}`); }
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
