// One-off: take every show you've started off the Trakt watchlist.
//
// Since PR #777 a ✓ on a show that's on the watchlist takes it off; this
// clears the ones started before that. It goes through myTV's own link
// (api/fam.js resource=tvtrakt, action watchlist-clear-started; see
// clearStartedFromWatchlist in api/_lib/tvshows.mjs), since api.trakt.tv is
// unreachable from the sandbox this repo is edited in. "Started" means the
// show has at least one play, on any card (Dropped included).
//
// Dry run unless APPLY=true: it lists the shows and changes nothing. Run it
// dry first and read the list. Needs SITE_PASSWORD (the Admin login).
//
// Runs (keep a line per real run):
//   2026-12-11: dry run found 386 of 400 started (the Television Time
//     "Watchlist" was every followed show, not shows to start); applied at
//     the manager's request: Trakt removed 386, not found 0, watchlist now 14.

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
    body: JSON.stringify({ resource: 'tvtrakt', action: 'watchlist-clear-started', dryRun: !apply }),
  });
  const body = await r.json().catch(() => null);
  if (!r.ok || !body) { console.error(`The server answered ${r.status}: ${body && body.error}`); process.exitCode = 1; return; }
  console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${body.started.length} of ${body.watchlist} watchlist shows have been started.`);
  for (const s of body.started) console.log(`  ${s.title} (Trakt ${s.id}, on ${s.list})`);
  if (apply) console.log(`Trakt removed ${body.deleted}; not found: ${JSON.stringify(body.notFound)}. Watchlist now ${body.watchlistAfter}.`);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
