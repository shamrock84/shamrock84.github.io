// What do MFL and ESPN say about a season's playoffs BEFORE and DURING them?
// The history backfill (lib/history.mjs) only ever read finished brackets; the
// Playoffs tab needs the unfinished shapes and the rules each league seeds by.
//
// Read-only. Run it from probe-league-history.yml with probe=playoffs. Prints
// no owner names. Per configured MFL league and per year: the TYPE=league
// fields that mention playoffs or weeks, the standings order with every field a
// seeding rule could use, the bracket listing, and every bracket body. Then one
// TYPE=schedule and TYPE=rules-free look at which weeks are still unplayed.
// Per ESPN league: scheduleSettings, each team's seed and simulation fields,
// and the playoff-tier matchups.
import { readFile } from 'node:fs/promises';
import { seedTeams, tallyGames } from './lib/playoffs.mjs';
import { mflLogin, mflGet, espnGet, YEAR, setMflRequestInterval } from './lib/providers.mjs';

// --snapshot: print what the sync just wrote instead of asking anybody
// (probe=sync-dry-run).
if (process.argv.includes('--snapshot')) {
  const snap = JSON.parse(await readFile(new URL('../data/rosters.json', import.meta.url), 'utf8'));
  for (const l of snap.leagues) if (l.type !== 'draftonly') console.log(`PLAYOFFS ${l.id} ${l.name}: ${JSON.stringify(l.playoffs)}`);
  process.exit(0);
}

const only = process.env.PROBE_ONLY || 'all';
const config = JSON.parse(await readFile(new URL('../config/leagues.json', import.meta.url), 'utf8'));
const leagues = config.leagues.filter((l) => only === 'all' || l.id === only);
const years = (process.env.PROBE_YEARS || `${YEAR},${Number(YEAR) - 1}`).split(',').map((y) => y.trim());
// PROBE_SEEDING=1 prints only what fitting a league's seeding rule needs, one
// compact JSON line per league-year: standings order, divisions, main-bracket
// seeds and the whole schedule with scores.
const seedingOnly = process.env.PROBE_SEEDING === '1';
const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const attempt = async (label, fn) => {
  try { await fn(); } catch (err) { console.log(`  ${label} threw — ${err.message}`); }
};

function matching(obj, re, path = '', out = []) {
  for (const [k, v] of Object.entries(obj || {})) {
    if (k === 'franchises' || k === 'history') continue;
    const here = path ? `${path}.${k}` : k;
    if (re.test(k)) out.push(`${here}=${JSON.stringify(v)?.slice(0, 300)}`);
    if (v && typeof v === 'object') matching(v, re, here, out);
  }
  return out;
}

setMflRequestInterval(1000);
const cookie = await mflLogin(process.env.MFL_USERNAME, process.env.MFL_PASSWORD);
async function seedingLine(l, year) {
  const id = l.historyLeagueIds?.[year] || l.id;
  const get = (type, extra = '') => mflGet(`/export?TYPE=${type}&L=${id}${extra}&JSON=1`, cookie, year);
  const lg = (await get('league')).league;
  const order = list((await get('leagueStandings')).leagueStandings?.franchise).map((r) => r.id);
  const brackets = list((await get('playoffBrackets')).playoffBrackets?.playoffBracket);
  const main = brackets.filter((b) => !/toilet/i.test(b.name + b.bracketWinnerTitle)).sort((a, b) => b.teamsInvolved - a.teamsInvolved)[0];
  const seeds = {};
  if (main) {
    const body = (await get('playoffBracket', `&BRACKET_ID=${main.id}`)).playoffBracket;
    for (const r of list(body?.playoffRound)) for (const g of list(r.playoffGame)) for (const s of [g.home, g.away]) if (s?.seed) seeds[s.seed] = s.franchise_id;
  }
  const weeks = list((await get('schedule')).schedule?.weeklySchedule).map((w) => ({
    w: Number(w.week),
    g: list(w.matchup).map((m) => list(m.franchise).flatMap((f) => [f.id, f.score == null || f.score === '' ? null : Number(f.score), f.result])),
  }));
  // Replay the league's own season through seedTeams: "ok" means the rule in
  // lib/playoffs.mjs reproduces the bracket this league really ran.
  const real = Object.keys(seeds).sort((a, b) => a - b).map((k) => seeds[k]);
  const last = Number(lg.lastRegularSeasonWeek);
  const games = weeks.filter((w) => w.w <= last).flatMap((w) => w.g.filter((g) => g.length === 6).map(([a, as, , b, bs]) => ({ week: w.w, a, b, as, bs })));
  const teams = tallyGames(order, new Map(list(lg.franchises?.franchise).map((f) => [f.id, f.division])), games);
  const ours = seedTeams(teams, { spots: real.length, sort: lg.standingsSort, pointsSpot: !!l.playoffPointsSpot }).seeds;
  console.log(`REPLAY ${l.name} ${year}: ${!real.length ? 'no seeds yet' : ours.join() === real.join() ? 'ok' : `MISS ours ${ours} real ${real}`}`);
  console.log(`SEED ${JSON.stringify({ league: l.name, year, last: Number(lg.lastRegularSeasonWeek), sort: lg.standingsSort, div: Object.fromEntries(list(lg.franchises?.franchise).map((f) => [f.id, f.division ?? null])), order, seeds, weeks })}`);
}

for (const l of leagues.filter((x) => (!x.provider || x.provider === 'mfl') && x.type !== 'draftonly')) {
  if (seedingOnly) {
    for (const year of years) await attempt(`${l.name} ${year}`, () => seedingLine(l, year));
    continue;
  }
  for (const year of years) {
    console.log(`\n=== MFL ${l.name} (${l.id}) ${year} ===`);
    await attempt('league', async () => {
      const d = await mflGet(`/export?TYPE=league&L=${l.id}&JSON=1`, cookie, year);
      console.log(`  ${matching(d.league, /playoff|bracket|week|seed|tiebreak|sort|h2h|division/i).join('\n  ')}`);
      console.log(`  divisions: ${list(d.league.franchises?.franchise).map((f) => `${f.id}:${f.division ?? '-'}`).join(' ')}`);
    });
    await attempt('standings', async () => {
      const d = await mflGet(`/export?TYPE=leagueStandings&L=${l.id}&JSON=1`, cookie, year);
      const rows = list(d.leagueStandings?.franchise);
      console.log(`  standings keys: ${Object.keys(rows[0] || {}).join()}`);
      for (const r of rows) console.log(`  ${JSON.stringify(r)}`);
    });
    await attempt('brackets', async () => {
      const d = await mflGet(`/export?TYPE=playoffBrackets&L=${l.id}&JSON=1`, cookie, year);
      console.log(`  listing: ${JSON.stringify(d)}`);
      for (const b of list(d.playoffBrackets?.playoffBracket)) {
        await attempt(`bracket ${b.id}`, async () => {
          const body = await mflGet(`/export?TYPE=playoffBracket&L=${l.id}&BRACKET_ID=${b.id}&JSON=1`, cookie, year);
          console.log(`  bracket ${b.id} "${b.name}": ${JSON.stringify(body.playoffBracket ?? body)}`);
        });
      }
    });
    if (year === years[0]) await attempt('schedule', async () => {
      const d = await mflGet(`/export?TYPE=schedule&L=${l.id}&JSON=1`, cookie, year);
      const weeks = list(d.schedule?.weeklySchedule);
      console.log(`  schedule weeks: ${weeks.map((w) => `${w.week}(${list(w.matchup).length})`).join(' ')}`);
      for (const w of [weeks[0], ...weeks.slice(13)]) console.log(`  week ${w?.week}: ${JSON.stringify(w?.matchup)}`);
    });
  }
}

for (const l of seedingOnly ? [] : leagues.filter((x) => x.provider === 'espn')) {
  for (const season of years) {
    console.log(`\n=== ESPN ${l.id} ${season} ===`);
    await attempt('espn', async () => {
      const d = await espnGet({ ...l, season }, 'view=mTeam&view=mSettings&view=mMatchupScore&view=mStandings');
      console.log(`  status: ${JSON.stringify(d.status)?.slice(0, 700)}`);
      const { matchupPeriods, ...sched } = d.settings?.scheduleSettings || {};
      console.log(`  scheduleSettings: ${JSON.stringify(sched)}`);
      console.log(`  matchupPeriods: ${JSON.stringify(matchupPeriods)}`);
      for (const t of d.teams || []) {
        console.log(`  team ${t.id}: seed=${t.playoffSeed} rankCalc=${t.rankCalculatedFinal} proj=${t.currentProjectedRank} div=${t.divisionId} ${JSON.stringify(t.record?.overall)} sim=${JSON.stringify(t.currentSimulationResults)}`);
      }
      const side = (s) => (s ? `${s.teamId}=${s.totalPoints}` : 'bye');
      for (const m of d.schedule || []) {
        if (m.playoffTierType !== 'NONE' || m.matchupPeriodId === 1) console.log(`  mp${m.matchupPeriodId} #${m.id} ${m.playoffTierType} home ${side(m.home)} away ${side(m.away)} winner=${m.winner}`);
      }
    });
  }
}
