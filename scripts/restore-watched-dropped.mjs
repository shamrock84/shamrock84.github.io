// One-off: restore every Did not finish (dropped) show you've watched to the end.
//
// Television Time's Archive came over as Dropped, finished shows included,
// and restoring them one by one on myTV is slow. This un-drops every dropped
// show whose aired episodes are all watched, in one Trakt write, so each
// lands on Finished (ended or canceled) or Caught up (still running). It goes
// through myTV's own link (api/fam.js resource=tvtrakt, action
// dropped-restore-watched; restoreWatchedDropped in api/_lib/tvshows.mjs),
// since api.trakt.tv is unreachable from the sandbox this repo is edited in.
//
// Dry run unless APPLY=true: it lists the shows and changes nothing. Run it
// dry first and read the list. Needs SITE_PASSWORD (the Admin login).
//
// Runs (keep a line per real run):
//   2026-12-12 dry run (run 49035031055): 125 of 181 Did not finish shows fully watched, all ended or canceled.
//   2026-12-12 apply (run 49035072482): Trakt un-dropped 125, none not found; Did not finish now 56.

const API_BASE = process.env.MYFFL_API_BASE || 'https://shamrock84-github-io.vercel.app';

async function main() {
  const password = process.env.SITE_PASSWORD;
  if (!password) { console.error('SITE_PASSWORD is not set.'); process.exitCode = 1; return; }
  const apply = process.env.APPLY === 'true';
  const login = await fetch(`${API_BASE}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const { token, error } = await login.json();
  if (!login.ok) { console.error(`Login failed (${login.status}): ${error}`); process.exitCode = 1; return; }
  const r = await fetch(`${API_BASE}/api/fam`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ resource: 'tvtrakt', action: 'dropped-restore-watched', dryRun: !apply }),
  });
  const body = await r.json().catch(() => null);
  if (!r.ok || !body) { console.error(`The server answered ${r.status}: ${body && body.error}`); process.exitCode = 1; return; }
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${body.done.length} of ${body.dropped} dropped shows have every aired episode watched.`);
  for (const s of body.done) console.log(`  ${s.title} (Trakt ${s.id}): ${s.watched} of ${s.aired}, ${s.status || 'status unknown'}${s.now ? ` -> now on ${s.now}` : ''}`);
  if (apply) console.log(`Trakt un-dropped ${body.deleted}; not found: ${JSON.stringify(body.notFound)}. Did not finish now ${body.droppedAfter}.`);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
