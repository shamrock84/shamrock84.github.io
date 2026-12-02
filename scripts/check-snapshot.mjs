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

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { checkSnapshot } from './lib/snapshot-checks.mjs';
import { reportFindings } from './lib/findings-report.mjs';

const snapshotPath = process.argv[2] || fileURLToPath(new URL('../data/rosters.json', import.meta.url));
const configPath = fileURLToPath(new URL('../config/leagues.json', import.meta.url));

const snapshot = JSON.parse(await readFile(snapshotPath, 'utf8'));
const config = JSON.parse(await readFile(configPath, 'utf8'));
const findings = checkSnapshot(snapshot, { config, now: Date.now() });

const errors = await reportFindings(findings, {
  title: 'Snapshot consistency',
  headline: `${(snapshot.leagues || []).length} leagues checked (snapshot generated ${snapshot.generatedAt})`,
});
process.exit(errors ? 1 : 0);
