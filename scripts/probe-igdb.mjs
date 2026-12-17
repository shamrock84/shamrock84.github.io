// What IGDB answers to myGames' Add a game search, read through the site's
// own endpoint (api/fam.js `resource=gamesearch`, api/_lib/igdb.mjs), so it
// needs only SITE_PASSWORD: the Twitch credentials stay in Vercel. IGDB and
// Twitch are unreachable from the sandbox this repo is edited in.
// Run it with probe-igdb.yml once TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET
// are set in Vercel and api/ has deployed since.
//
// Read-only: one search per query (IGDB allows 4 a second; these go one at
// a time).
//
// What it is meant to settle: that the credentials work, that the query
// igdb.mjs builds is accepted (fields, `where version_parent = null`), how
// relevant the order is, and how many hits lack a cover, a date or platforms.
//
// RUN log (record what each run settled here, as probe-trakt.mjs does):
//   (none yet)

const API_BASE = process.env.MYFFL_API_BASE || 'https://shamrock84-github-io.vercel.app';
const DEFAULT_QUERIES = ['grand theft auto vi', 'zelda', 'astro bot', 'hades', "baldur's gate 3", 'the last of us'];

async function main() {
  const password = process.env.SITE_PASSWORD;
  if (!password) { console.error('SITE_PASSWORD is not set.'); process.exitCode = 1; return; }
  const login = await fetch(`${API_BASE}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const { token, error } = await login.json();
  if (!login.ok) { console.error(`Login failed (${login.status}): ${error}`); process.exitCode = 1; return; }

  const queries = (process.env.PROBE_QUERIES || '').split('|').map((q) => q.trim()).filter(Boolean);
  for (const query of queries.length ? queries : DEFAULT_QUERIES) {
    const started = Date.now();
    const r = await fetch(`${API_BASE}/api/fam`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ resource: 'gamesearch', query }) });
    const body = await r.json().catch(() => null);
    const ms = Date.now() - started;
    if (!r.ok) { console.log(`== "${query}": HTTP ${r.status} in ${ms}ms: ${body && body.error}`); if (r.status === 503) { process.exitCode = 1; return; } continue; }
    const rows = body.search.results;
    console.log(`\n== "${query}": HTTP ${r.status} in ${ms}ms, ${rows.length} results; no cover ${rows.filter((g) => !g.cover).length}, no date ${rows.filter((g) => !g.released).length}, no platforms ${rows.filter((g) => !g.platforms.length).length}`);
    for (const g of rows.slice(0, process.env.PROBE_FULL === 'true' ? rows.length : 8)) {
      console.log(`   - ${g.name} (${g.released || 'no date'}) [${g.platforms.join(', ') || 'no platforms'}]${g.cover ? '' : ' NO COVER'} #${g.igdbId}`);
    }
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
