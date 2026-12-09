// Size check for .claude/rules/*.md, run by syntax-check.yml.
//
// What it measures: the most rules text reading one file loads, not the sum
// of every rules file. Claude Code loads a rules file when a file matching
// its `paths:` frontmatter is read, so files that never co-load don't share a
// budget: small-apps.md never loads beside page.md, and summing them made
// every new small page eat the myFFL rules' room.
//
// The measure: for each tracked file, the rules files reading it loads; the
// heaviest of those sets is checked. A session that reads several files can
// load the union of their sets, so this undercounts a session that crosses
// into another subsystem's files, by the size of the files only those bring.
// Pairing files that share a rules file was tried and doesn't work: sync.md
// covers every workflow, so the small apps' workflows chain every rules file
// into one set and the measure falls back to the sum it replaced. This is a
// backstop against entries growing into explanations, not exact accounting.
// `git ls-files` lists the whole index even in the sparse checkout, so a new
// rules file or glob is measured with no edit here.
//
// Prints each rules file's size and the heaviest co-loading set, and exits 1
// over LIMIT. Compress an existing entry rather than raise LIMIT (CLAUDE.md).

import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { matchesGlob } from 'node:path';

const LIMIT = 45000;
const DIR = '.claude/rules';

function rulePaths(text) {
  const m = text.match(/^---\npaths:\n((?:\s+-\s.*\n)+)---/);
  if (!m) return null;
  return m[1].trim().split('\n').map((l) => l.replace(/^\s*-\s*/, '').replace(/^["']|["']$/g, ''));
}

const rules = readdirSync(DIR).filter((f) => f.endsWith('.md')).sort().map((f) => {
  const buf = readFileSync(`${DIR}/${f}`);
  return { name: f, bytes: buf.length, globs: rulePaths(buf.toString('utf8')) };
});

let fail = false;
for (const r of rules) {
  console.log(`${r.name}: ${r.bytes} bytes`);
  if (!r.globs) { console.log(`  ${r.name} has no paths: frontmatter, so it loads in every session`); fail = true; }
}

const tracked = execFileSync('git', ['ls-files', '-z'], { maxBuffer: 1 << 28 }).toString('utf8').split('\0').filter(Boolean);
const sets = new Map();
for (const file of tracked) {
  const hit = rules.filter((r) => r.globs?.some((g) => matchesGlob(file, g))).map((r) => r.name);
  if (hit.length) sets.set(hit.join(','), hit);
}

const size = Object.fromEntries(rules.map((r) => [r.name, r.bytes]));
let worst = { bytes: 0, names: [] };
for (const names of sets.values()) {
  const bytes = names.reduce((s, n) => s + size[n], 0);
  if (bytes > worst.bytes) worst = { bytes, names };
}

const total = rules.reduce((s, r) => s + r.bytes, 0);
console.log(`All rules files: ${total} bytes (not limited)`);
console.log(`Heaviest co-loading set: ${worst.bytes} bytes (limit ${LIMIT}): ${worst.names.sort().join(', ')}`);
if (worst.bytes > LIMIT) {
  console.log(`Over ${LIMIT}. Move reasoning into the code comment it describes and keep each entry to the rule, a pointer, and how it fails.`);
  fail = true;
}
process.exit(fail ? 1 : 0);
