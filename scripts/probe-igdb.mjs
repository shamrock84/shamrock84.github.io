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
//   RUN 1 (2026-12-17, the first deploy): the credentials work and IGDB
//     accepted the query. 230-550ms a search; 927ms for the first, which also
//     fetched the Twitch token. But the results needed three fixes, made
//     after this run:
//     - Add-ons and oddities mixed in: GTA VI's "Vintage Vice City Pack",
//       Astro Bot's costume and add-on levels, Baldur's Gate III's "The Black
//       Hound", a Zelda ROM hack ("MottZilla Patch"). Now filtered by
//       game_type (igdb.mjs isAddon).
//     - Relevance alone ordered short searches badly: "zelda" led with the
//       1986 original and held neither Breath of the Wild nor Tears of the
//       Kingdom in its first eight; "hades" led with a 1995 PC game. Now an
//       exact name, then total_rating_count, from 50 fetched (rankHits).
//     - Cryptic platform abbreviations: fds, famicom, SFAM, NGC, XONE, 64DD.
//       Now named (platformName).
//     Gaps: up to 4 of 20 hits lacked a date, and a few a cover or platforms.
//   RUN 2 (2026-12-17, after PR #840): platform names read properly, and
//     "hades" and "the last of us" now order well; 164-384ms a search.
//     IGDB's real type names: "Main Game", "Pack / Addon", "Remake",
//     "Remaster", "Port", "Expanded Game", "Standalone Expansion". Three
//     more fixes, made after this run:
//     - "Pack / Addon" slipped past an exact-name list (GTA VI's Vintage
//       Vice City Pack, an Astro Bot costume). isAddon now matches words.
//     - The exact-name lift raised an unrated 1989 Game & Watch "Zelda" to
//       first. Now only a name with ratings is lifted.
//     - "zelda" held neither Breath of the Wild nor Tears of the Kingdom in
//       all 50 hits: IGDB's search favours short names. Now a second query,
//       name contains the term, most rated first (nameQuery), merged in; it
//       fails soft. Each line now prints the two sources' counts.
//   RUN 3 (2026-12-17, after PR #841): all three fixed. "zelda" leads with
//     Breath of the Wild, Tears of the Kingdom 5th, the unrated "Zelda" gone
//     from the top 20; no "Pack / Addon" left (GTA VI 1 result, Astro Bot 2);
//     "Left Behind" (Standalone Expansion) kept. The name query answered
//     every search (20, 7, 20, 0, 15; 0 for "baldur's gate 3", since IGDB
//     names it "III"). 250-464ms a search. Left as they are: Baldur's Gate
//     III's "The Black Hound" is DLC that IGDB types "Main Game", so no type
//     rule catches it; "hades" fills its last 18 with unrated namesakes.
//     Each row now also prints IGDB's game type and rating count, so the next
//     run shows the type names isAddon compares against.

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
    const src = body.search.sources || {};
    console.log(`\n== "${query}": HTTP ${r.status} in ${ms}ms, ${rows.length} results (search ${src.search ?? '?'}, name ${src.name ?? 'failed'}); no cover ${rows.filter((g) => !g.cover).length}, no date ${rows.filter((g) => !g.released).length}, no platforms ${rows.filter((g) => !g.platforms.length).length}`);
    for (const g of rows.slice(0, process.env.PROBE_FULL === 'true' ? rows.length : 8)) {
      console.log(`   - ${g.name} (${g.released || 'no date'}) [${g.platforms.join(', ') || 'no platforms'}]${g.cover ? '' : ' NO COVER'} type ${g.gameType ?? '(none)'}, ${g.ratingCount} ratings #${g.igdbId}`);
    }
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
