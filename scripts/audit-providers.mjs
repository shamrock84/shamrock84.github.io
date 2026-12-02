#!/usr/bin/env node
// Layer 2 of the accuracy checks: audits each head-to-head league's standings
// against the provider's own game-by-game results (the logic and the
// reasoning are in lib/provider-audit.mjs; layer 1, the snapshot's internal
// consistency, is check-snapshot.mjs).
//
// For every league that plays head-to-head (draft-only leagues don't):
//   1. read the regular season's length from the provider's settings, and
//      take every week up to it that has settled (lastSettledWeek);
//   2. read each of those weeks' matchups and rebuild W-L-T/PF/PA;
//   3. read standings fresh through the SAME function the sync uses and
//      compare (a mismatch is an `error`: our read or the provider is wrong);
//   4. if that agrees, compare the committed snapshot too (a mismatch there
//      alone is a `warn`: the snapshot is stale);
//   5. MFL only: check each week's franchise `score` against its starters'
//      sum (mflScoreVsStarters).
//
// Needs the providers, so it runs in audit-providers.yml (MFL and Sleeper
// are unreachable from a sandbox). Read-only. Cost per run: for each MFL
// league one TYPE=league, one TYPE=leagueStandings and one TYPE=weeklyResults
// per settled week (~15 requests a league late in the season), paced like
// the sync. ESPN is one request a week plus two; Sleeper is public and cheap.
//
// Env: MFL_USERNAME/MFL_PASSWORD, ESPN_S2/ESPN_SWID (as the sync);
// AUDIT_LEAGUES optionally limits the run to a comma-separated list of league
// names or ids; MFL_REQUEST_INTERVAL_MS overrides the pacing.
//
// Exit code 1 on any `error`, so the workflow run shows red.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  mflLogin,
  mflGet,
  espnGet,
  seasonOf,
  setMflRequestInterval,
  fetchMflLeagueData,
  mflFranchiseNames,
  fetchStandings,
  fetchEspnStandings,
  fetchSleeperStandings,
  fetchSleeperWeekMatchups,
} from './lib/providers.mjs';
import { mflWeekMatchups, espnWeekMatchups, sleeperWeekMatchups } from '../api/_lib/weeklyresults.mjs';
import { nflKickoffUtc } from './lib/fantasypros.mjs';
import {
  lastSettledWeek,
  rebuildStandings,
  compareStandings,
  standingsAgree,
  mflScoreVsStarters,
} from './lib/provider-audit.mjs';
import { reportFindings } from './lib/findings-report.mjs';

const ROOT = new URL('../', import.meta.url);
const config = JSON.parse(await readFile(fileURLToPath(new URL('config/leagues.json', ROOT)), 'utf8'));
const snapshot = JSON.parse(await readFile(fileURLToPath(new URL('data/rosters.json', ROOT)), 'utf8'));
const snapById = new Map((snapshot.leagues || []).map((l) => [String(l.id), l]));

const only = (process.env.AUDIT_LEAGUES || '').split(',').map((s) => s.trim()).filter(Boolean);
const leagues = config.leagues
  .filter((l) => l.type !== 'draftonly')
  .filter((l) => !only.length || only.includes(l.name) || only.includes(String(l.id)))
  // The season comes from the snapshot, where the sync resolved it per league
  // (resolveSeason); config carries no season of its own.
  .map((l) => ({ ...l, season: snapById.get(String(l.id))?.season }));

// Same pacing as the sync (MFL_REQUEST_INTERVAL_MS in fetch-rosters.mjs is
// 300ms); doubled by default because this run isn't in a hurry.
setMflRequestInterval(Number(process.env.MFL_REQUEST_INTERVAL_MS) || 600);

const needsMfl = leagues.some((l) => (l.provider || 'mfl') === 'mfl');
const cookie = needsMfl ? await mflLogin(process.env.MFL_USERNAME, process.env.MFL_PASSWORD) : null;
const now = Date.now();

// Per provider: { regularSeasonWeeks, fresh, readWeek(week) -> matchups }.
async function readMfl(league, findings) {
  const leagueData = await fetchMflLeagueData(league, cookie);
  const regularSeasonWeeks = Number(leagueData?.league?.lastRegularSeasonWeek) || null;
  const fresh = await fetchStandings(league, cookie, { nameById: mflFranchiseNames(leagueData), ownerById: new Map() });
  const readWeek = async (week) => {
    const data = await mflGet(`/export?TYPE=weeklyResults&L=${league.id}&W=${week}&JSON=1`, cookie, seasonOf(league));
    findings.push(...mflScoreVsStarters(league.name, week, data));
    return mflWeekMatchups(data);
  };
  return { regularSeasonWeeks, fresh, readWeek };
}

async function readEspn(league) {
  // settings.scheduleSettings.matchupPeriodCount is the regular season's
  // matchup count (community-documented, not probed; read defensively).
  const settings = await espnGet(league, 'view=mSettings');
  const regularSeasonWeeks = Number(settings?.settings?.scheduleSettings?.matchupPeriodCount) || null;
  const fresh = await fetchEspnStandings(league);
  // First run (2026-12-02): `view=mScoreboard&scoringPeriodId=N` alone gave
  // every past week as unscored, so the whole season's schedule is read
  // once from view=mMatchupScore, falling back per week to the exact request
  // the sync's weekResult makes (mScoreboard + mTeam) for any week that comes
  // back empty. Regular-season matchup periods are one scoring week each, so
  // period N is week N. Which source answered is logged, to settle it.
  const season = await espnGet(league, 'view=mMatchupScore').catch(() => null);
  const readWeek = async (week) => {
    const fromSeason = espnWeekMatchups(season, week);
    if (fromSeason.some((m) => m.teams.some((t) => t.points !== 0))) {
      console.log(`[${league.name}] week ${week}: mMatchupScore`);
      return fromSeason;
    }
    const data = await espnGet(league, `view=mScoreboard&view=mTeam&scoringPeriodId=${week}`);
    console.log(`[${league.name}] week ${week}: mScoreboard+mTeam (mMatchupScore had ${fromSeason.length} matchups, all unscored)`);
    return espnWeekMatchups(data, week);
  };
  return { regularSeasonWeeks, fresh, readWeek };
}

async function readSleeper(league) {
  // Public endpoint; playoff_week_start is the first playoff week, so the
  // regular season is the weeks before it.
  const res = await fetch(`https://api.sleeper.app/v1/league/${league.id}`);
  const lg = res.ok ? await res.json() : null;
  const start = Number(lg?.settings?.playoff_week_start);
  const regularSeasonWeeks = start > 1 ? start - 1 : null;
  if (!regularSeasonWeeks) console.log(`[${league.name}] league fetch ${res.status}, playoff_week_start=${JSON.stringify(lg?.settings?.playoff_week_start)}`);
  const fresh = await fetchSleeperStandings(league);
  const readWeek = async (week) => sleeperWeekMatchups(await fetchSleeperWeekMatchups(league, week));
  return { regularSeasonWeeks, fresh, readWeek };
}

const findings = [];
const coverage = [];

for (const league of leagues) {
  const provider = league.provider || 'mfl';
  const row = { league: league.name, provider, weeks: 0, teams: 0, result: '' };
  coverage.push(row);
  try {
    if (!league.season) throw new Error('no resolved season in the snapshot');
    const settled = lastSettledWeek(now, nflKickoffUtc(Number(league.season)));
    const { regularSeasonWeeks, fresh, readWeek } =
      provider === 'espn' ? await readEspn(league)
        : provider === 'sleeper' ? await readSleeper(league)
          : await readMfl(league, findings);
    if (!regularSeasonWeeks) {
      findings.push({ league: league.name, check: 'audit.season-length', severity: 'warn',
        message: `Couldn't read the regular season's length; auditing every settled week (${settled}), which includes playoffs if any have been played` });
    }
    const lastWeek = Math.min(settled, regularSeasonWeeks || settled);
    if (lastWeek < 1) { row.result = 'no settled weeks yet'; continue; }

    const weeks = [];
    for (let week = 1; week <= lastWeek; week++) weeks.push({ week, matchups: await readWeek(week) });

    // A settled week with no scored game means the read failed, not that the
    // week went unplayed. Rebuilding without it would report every team as
    // wrong, so the league is "couldn't tell" instead.
    const unread = weeks.filter((w) => !w.matchups.some((m) => m.teams.some((t) => t.points !== 0))).map((w) => w.week);
    if (unread.length) {
      row.result = 'unreadable';
      findings.push({ league: league.name, check: 'audit.unreadable', severity: 'warn',
        message: `No scored games read for settled week(s) ${unread.join(', ')}; standings not compared` });
      continue;
    }

    let rebuilt;
    if (league.weeklyMedianGame) {
      // config/leagues.json defines the second game as beating the average;
      // check which rule the provider's record actually follows.
      const byAverage = rebuildStandings(weeks, { median: 'average' });
      const byTopHalf = rebuildStandings(weeks, { median: 'top-half' });
      const avgOk = standingsAgree(fresh, byAverage);
      const topOk = standingsAgree(fresh, byTopHalf);
      rebuilt = topOk && !avgOk ? byTopHalf : byAverage;
      if (topOk && !avgOk) {
        findings.push({ league: league.name, check: 'audit.median-rule', severity: 'warn',
          message: 'The record matches a top-half median game, not the beat-the-average rule config/leagues.json documents and medianResult uses — this league\'s weekResult median may be wrong in close weeks' });
      }
    } else {
      rebuilt = rebuildStandings(weeks);
    }
    row.weeks = rebuilt.weeks;
    row.teams = rebuilt.table.size;

    const freshFindings = compareStandings(league.name, fresh, rebuilt, { source: 'fresh standings', severity: 'error', check: 'audit.standings' });
    findings.push(...freshFindings);
    if (freshFindings.length === 0) {
      const snap = snapById.get(String(league.id));
      findings.push(...compareStandings(league.name, snap?.standings, rebuilt, { source: 'snapshot', severity: 'warn', check: 'audit.snapshot-stale' }));
    }
    const mine = findings.filter((f) => f.league === league.name);
    row.result = mine.some((f) => f.severity === 'error') ? 'MISMATCH' : mine.length ? 'ok, with warnings' : 'ok';
  } catch (err) {
    // Couldn't tell is not "wrong": a warn, and the coverage table shows it.
    row.result = 'unreadable';
    findings.push({ league: league.name, check: 'audit.unreadable', severity: 'warn', message: String(err?.message || err).slice(0, 300) });
  }
}

const table = [
  '| League | Provider | Weeks rebuilt | Teams | Result |',
  '| --- | --- | --- | --- | --- |',
  ...coverage.map((r) => `| ${r.league} | ${r.provider} | ${r.weeks} | ${r.teams} | ${r.result} |`),
].join('\n');
console.log(table + '\n');

const errors = await reportFindings(findings, {
  title: 'Provider audit: standings vs game-by-game results',
  headline: `${coverage.length} leagues audited (snapshot generated ${snapshot.generatedAt})`,
  extra: table,
});
process.exit(errors ? 1 : 0);
