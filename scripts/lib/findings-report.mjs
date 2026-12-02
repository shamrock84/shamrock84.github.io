// Prints a list of findings ({ league, check, severity: 'error'|'warn',
// message }) to the console and, under GitHub Actions, as ::error/::warning
// annotations plus a step-summary table. Shared by check-snapshot.mjs
// (layer 1) and audit-providers.mjs (layer 2) so both reports read alike.
// Returns the number of errors; the caller decides the exit code.

import { appendFile } from 'node:fs/promises';

// `extra` is optional markdown appended to the step summary under the
// headline (the audit's per-league coverage table).
export async function reportFindings(findings, { title, headline, extra = '' }) {
  const errors = findings.filter((f) => f.severity === 'error').length;
  const warns = findings.filter((f) => f.severity === 'warn').length;

  for (const f of findings) {
    const where = f.league ? `[${f.league}] ` : '';
    console.log(`${f.severity.toUpperCase().padEnd(5)} ${f.check.padEnd(28)} ${where}${f.message}`);
  }
  console.log(`\n${headline}: ${errors} error(s), ${warns} warning(s).`);

  if (process.env.GITHUB_ACTIONS) {
    // Annotation text can't carry raw newlines or a bare '%'.
    const esc = (s) => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    for (const f of findings) {
      const level = f.severity === 'error' ? 'error' : 'warning';
      console.log(`::${level} title=${esc(f.check)}::${esc((f.league ? `[${f.league}] ` : '') + f.message)}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const cell = (s) => String(s ?? '').replace(/\|/g, '\\|');
      const lines = [`### ${title}`, '', `${headline}: **${errors} error(s), ${warns} warning(s)**.`, ''];
      if (extra) lines.push(extra, '');
      if (findings.length) {
        lines.push('| Severity | Check | League | Detail |', '| --- | --- | --- | --- |');
        for (const f of findings) lines.push(`| ${f.severity} | \`${f.check}\` | ${cell(f.league)} | ${cell(f.message)} |`);
      }
      await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join('\n') + '\n');
    }
  }
  return errors;
}
