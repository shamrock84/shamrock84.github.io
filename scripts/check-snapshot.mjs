#!/usr/bin/env node
// Runs the consistency checks in lib/snapshot-checks.mjs against a snapshot
// (default: the committed data/rosters.json) and reports what it finds.
//
//   node scripts/check-snapshot.mjs [path/to/rosters.json]
//
// Exit code: 1 if any finding is an `error` (the snapshot contradicts
// itself), 0 otherwise — warnings alone never fail. Under GitHub Actions it
// also emits ::error/::warning annotations and a step-summary table.
//
// Run by the sync workflow's `check-snapshot` job, which is a separate job
// AFTER the commit so a failing check colours the run red without ever
// blocking or losing the sync's data (the sync degrades, it never fails).
// Deliberately not a scripts/test-*.mjs: the committed snapshot is real data
// that changes every four hours, and a PR shouldn't fail because a provider
// served something odd overnight. The checks themselves are pinned on
// fixtures by test-snapshot-checks.mjs.

import { readFile, appendFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { checkSnapshot } from './lib/snapshot-checks.mjs';

const snapshotPath = process.argv[2] || fileURLToPath(new URL('../data/rosters.json', import.meta.url));
const configPath = fileURLToPath(new URL('../config/leagues.json', import.meta.url));

const snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'));
const config = JSON.parse(await readFile(configPath, 'utf8'));
const findings = checkSnapshot(snapshot, { config, now: Date.now() });

const errors = findings.filter((f) => f.severity === 'error');
const warns = findings.filter((f) => f.severity === 'warn');
const leagueCount = (snapshot.leagues || []).length;

for (const f of findings) {
  const where = f.league ? `[${f.league}] ` : '';
  console.log(`${f.severity.toUpperCase().padEnd(5)} ${f.check.padEnd(28)} ${where}${f.message}`);
}
console.log(`\n${leagueCount} leagues checked (snapshot generated ${snapshot.generatedAt}): ${errors.length} error(s), ${warns.length} warning(s).`);

if (process.env.GITHUB_ACTIONS) {
  // Annotation text can't carry raw newlines or a bare '%'.
  const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  for (const f of findings) {
    const level = f.severity === 'error' ? 'error' : 'warning';
    console.log(`::${level} title=${esc(f.check)}::${esc((f.league ? `[${f.league}] ` : '') + f.message)}`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    const cell = (s) => String(s ?? '').replace(/\|/g, '\\|');
    const lines = [
      '### Snapshot consistency',
      '',
      `${leagueCount} leagues, snapshot generated \`${snapshot.generatedAt}\`: **${errors.length} error(s), ${warns.length} warning(s)**.`,
      '',
    ];
    if (findings.length) {
      lines.push('| Severity | Check | League | Detail |', '| --- | --- | --- | --- |');
      for (const f of findings) lines.push(`| ${f.severity} | \`${f.check}\` | ${cell(f.league)} | ${cell(f.message)} |`);
    }
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
  }
}

process.exit(errors.length ? 1 : 0);
