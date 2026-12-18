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

// DISCOVER mode (PROBE_DISCOVER=true; TWITCH_CLIENT_ID/TWITCH_CLIENT_SECRET
// secrets in GitHub, the same Twitch app as Vercel's): asks IGDB directly
// what the Discover card could stand on, since IGDB's docs site is
// unreachable from the sandbox too. Prints the popularity types, the top
// games of each, the platform ids for the Platforms card's names, and
// unreleased games by hypes. About 20 requests, one at a time.

import { igdbQuery, platformName, anticipatedGames, popularGames } from '../api/_lib/igdb.mjs';
import { chosenPlatformIds, readSettings } from '../api/_lib/gamesettings.mjs';

const API_BASE = process.env.MYFFL_API_BASE || 'https://shamrock84-github-io.vercel.app';
const DEFAULT_QUERIES = ['grand theft auto vi', 'zelda', 'astro bot', 'hades', "baldur's gate 3", 'the last of us'];

async function discover() {
  const cfg = { clientId: (process.env.TWITCH_CLIENT_ID || '').trim(), clientSecret: (process.env.TWITCH_CLIENT_SECRET || '').trim() };
  if (!cfg.clientId || !cfg.clientSecret) { console.error('TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET are not set.'); process.exitCode = 1; return; }
  const q = async (endpoint, query) => {
    const t = Date.now();
    try { const rows = await igdbQuery(cfg, endpoint, query); console.log(`   (${endpoint}: ${rows.length} rows, ${Date.now() - t}ms)`); return rows; }
    catch (e) { console.log(`   (${endpoint} FAILED: ${e.message}) query: ${query}`); return null; }
  };
  const nowS = Math.floor(Date.now() / 1000);
  const GAME_FIELDS = 'fields name, first_release_date, hypes, total_rating_count, platforms.abbreviation, platforms.name, game_type.type, cover.image_id';
  const describe = (g) => `${g.name} (${g.first_release_date ? new Date(g.first_release_date * 1000).toISOString().slice(0, 10) : 'no date'}) [${(g.platforms || []).map(platformName).join(', ')}] type ${g.game_type ? g.game_type.type : '-'}, hypes ${g.hypes ?? '-'}, ratings ${g.total_rating_count ?? 0}${g.cover ? '' : ' NO COVER'} #${g.id}`;

  console.log('== popularity_types');
  const types = await q('popularity_types', 'fields id, name, popularity_source, external_popularity_source, updated_at; limit 100; sort id asc;');
  for (const t of types || []) console.log(`   - ${t.id}: ${t.name} (source ${t.popularity_source ?? t.external_popularity_source ?? '-'})`);

  console.log('\n== platforms for the Platforms card');
  const plats = await q('platforms', 'fields id, abbreviation, name; where abbreviation = ("PS5","PS4","PS3","PS2","PSX","PSP","PSV","PSVR","PSVR2","PC","Switch","Switch 2","Series X|S","XONE","X360","XBOX","SteamVR"); limit 50;');
  for (const p of plats || []) console.log(`   - ${p.id}: ${p.abbreviation} / ${p.name} -> ${platformName(p)}`);

  for (const t of (types || []).slice(0, 12)) {
    console.log(`\n== top of popularity type ${t.id} (${t.name})`);
    const prims = await q('popularity_primitives', `fields game_id, value, calculated_at, popularity_type; where popularity_type = ${t.id}; sort value desc; limit 15;`);
    if (!prims || !prims.length) continue;
    console.log(`   calculated_at ${prims[0].calculated_at ? new Date(prims[0].calculated_at * 1000).toISOString() : '-'}`);
    const games = await q('games', `${GAME_FIELDS}; where id = (${prims.map((p) => p.game_id).join(',')}); limit 15;`);
    const byId = new Map((games || []).map((g) => [g.id, g]));
    for (const p of prims) { const g = byId.get(p.game_id); console.log(`   - ${p.value}: ${g ? describe(g) : `#${p.game_id} (no game)`}`); }
  }

  console.log('\n== unreleased by hypes (first_release_date > now)');
  const hyped = await q('games', `${GAME_FIELDS}; where first_release_date > ${nowS} & hypes > 0; sort hypes desc; limit 25;`);
  for (const g of hyped || []) console.log(`   - ${describe(g)}`);

  console.log('\n== unreleased by hypes, no date at all (TBA)');
  const tba = await q('games', `${GAME_FIELDS}; where first_release_date = null & hypes > 0; sort hypes desc; limit 10;`);
  for (const g of tba || []) console.log(`   - ${describe(g)}`);

  console.log('\n== how deep a popularity list goes: type 1, 500 deep, then games on PS5/PS4/PC/Switch');
  const deep = await q('popularity_primitives', 'fields game_id, value; where popularity_type = 1; sort value desc; limit 500;');
  if (deep && deep.length) console.log(`   values ${deep[0].value} .. ${deep[deep.length - 1].value}`);

  console.log('\n== themes (for leaving adult games out)');
  const themes = await q('themes', 'fields id, name; limit 100; sort id asc;');
  console.log(`   ${(themes || []).map((t) => `${t.id} ${t.name}`).join(' | ')}`);
  if (deep && deep.length) {
    const ids500 = deep.map((p) => p.game_id).join(',');
    for (const where of ['themes = (42)', 'themes != (42)', 'themes = !(42)', 'themes = null']) {
      const rows = await q('games', `fields name, themes, total_rating_count, hypes; where id = (${ids500}) & ${where}; limit 500;`);
      console.log(`   ${where}: ${rows ? rows.length : 'FAILED'}${rows && where === 'themes = (42)' ? ` -> ${rows.slice(0, 25).map((r) => `${r.name} (${r.total_rating_count ?? 0}r/${r.hypes ?? 0}h)`).join('; ')}` : ''}`);
    }
  }

  // The card's own lists (igdb.mjs), for the live Platforms settings (public GET).
  const sr = await fetch(`${API_BASE}/api/fam?resource=gamessettings`).then((r) => r.json()).catch(() => null);
  const ids = chosenPlatformIds(readSettings(sr && sr.settings));
  console.log(`\n== the card's lists, platforms ${ids.join(',')}`);
  for (const [label, run] of [['Anticipated', () => anticipatedGames(cfg, ids, nowS)], ['Popular', () => popularGames(cfg, ids)]]) {
    const t = Date.now();
    try {
      const rows = await run();
      console.log(`\n== ${label}: ${rows.length} games, ${Date.now() - t}ms; no cover ${rows.filter((g) => !g.cover).length}`);
      for (const g of rows) console.log(`   - ${g.name} (${g.released || 'no date'}) [${g.platforms.join(', ')}] type ${g.gameType ?? '-'}, ratings ${g.ratingCount} #${g.igdbId}`);
    } catch (e) { console.log(`\n== ${label} FAILED: ${e.message}`); }
  }
}

async function main() {
  if (process.env.PROBE_DISCOVER === 'true') return discover();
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
