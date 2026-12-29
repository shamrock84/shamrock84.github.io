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
import { mflLogin, mflGet, espnGet, YEAR, setMflRequestInterval } from './lib/providers.mjs';

const { leagues } = JSON.parse(await readFile(new URL('../config/leagues.json', import.meta.url), 'utf8'));
const years = (process.env.PROBE_YEARS || `${YEAR},${Number(YEAR) - 1}`).split(',').map((y) => y.trim());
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
for (const l of leagues.filter((x) => (!x.provider || x.provider === 'mfl') && x.type !== 'draftonly')) {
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

for (const l of leagues.filter((x) => x.provider === 'espn')) {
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
