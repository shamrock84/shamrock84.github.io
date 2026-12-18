// What Steam answers for the manager's account: the first step toward myGames
// (mygames.html) importing Steam play history. Unlike PlayStation (probe-psn.mjs)
// this is Valve's official, documented Web API (api.steampowered.com), signed
// with a Web API key from steamcommunity.com/dev/apikey. Valve's hosts are
// unreachable from the sandbox this repo is edited in, so it runs in GitHub
// Actions (probe-steam.yml).
//
// Secrets: STEAM_API_KEY and STEAM_ID (the 17-digit SteamID64). Neither is
// ever printed: both are masked, and no request URL is logged (the key rides
// in the query string, as Valve's API wants it). Optional TWITCH_CLIENT_ID and
// TWITCH_CLIENT_SECRET (the same Twitch app as Vercel's) turn on step 5; without
// them it is skipped and says so.
//
// Read-only: about eight Steam requests and, with Twitch, three to IGDB.
//
// The log is PUBLIC (this is a public repository): it lists game titles and
// play time, never the key or the Steam ID.
//
// What it is meant to settle:
//   1. Is the profile's game list readable (communityvisibilitystate, and an
//      empty GetOwnedGames, which is what private "Game details" looks like)?
//   2. GetOwnedGames: how many games, play time in what unit, which have
//      rtime_last_played and playtime_2weeks, and played free games.
//   3. GetRecentlyPlayedGames: does it agree with playtime_2weeks?
//   4. The wishlist (IWishlistService/GetWishlist): readable, and its shape.
//      Plus one achievements read for the most played game (a "beaten" hint?).
//   5. How many owned games IGDB matches by Steam app id (external_games,
//      source Steam), so an import can match by id, never by name.
//
// RUN log (record what each run settled here, as probe-psn.mjs does):
//   RUN 1 (2026-12-17/18, the manager's account; IGDB step from the 18th,
//     once the Twitch secrets were in GitHub): every call answered 200, no
//     rate-limit headers.
//     - Profile public (communityvisibilitystate 3). 352 games owned, 101
//       played, 507.9h in all; playtime_forever is minutes, split per OS and
//       Steam Deck too. Most played: Hogwarts Legacy 55h, Octopath Traveler
//       II 42h, Dave the Diver 31h.
//     - rtime_last_played on 106 games; a few say 1970-01-02, Steam's "never
//       recorded": ignore any date before Steam kept them. 251 owned games
//       never played (bundles, giveaways): never list those automatically.
//     - Nothing played in two weeks, so GetRecentlyPlayedGames and
//       playtime_2weeks were empty: "playing now" has to come from
//       rtime_last_played, not the two-week figures.
//     - Wishlist: 66 items, but only appid, priority (all 0) and date_added;
//       no names. Names come from IGDB by app id.
//     - Achievements read fine (Hogwarts Legacy 23 of 45).
//     - IGDB: Steam is external_game_source 1; 350 of 352 owned games match
//       by app id (100 of 101 played; the miss is a free prologue). Spot
//       checks agree. So an import matches by id, never by name.

const STEAM = 'https://api.steampowered.com';
const IGDB = 'https://api.igdb.com/v4';
const mask = (v) => { if (v && process.env.GITHUB_ACTIONS) console.log(`::add-mask::${v}`); };
const full = process.env.PROBE_FULL === 'true';
const hours = (min) => `${(min / 60).toFixed(1)}h`;
const day = (sec) => (sec ? new Date(sec * 1000).toISOString().slice(0, 10) : 'never');

async function steam(path, params, label) {
  const key = process.env.STEAM_API_KEY;
  const qs = new URLSearchParams({ key, format: 'json', ...params });
  const started = Date.now();
  const r = await fetch(`${STEAM}${path}?${qs}`, { signal: AbortSignal.timeout(20000) });
  const ms = Date.now() - started;
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* not JSON */ }
  const limits = [...r.headers].filter(([k]) => /rate|retry|limit/i.test(k)).map(([k, v]) => `${k}=${v}`).join(' ');
  console.log(`\n== ${label}: HTTP ${r.status} in ${ms}ms${limits ? ` (${limits})` : ''}`);
  if (!r.ok || !body) console.log(`   body: ${text.slice(0, 300).replaceAll(key, '***')}`);
  return { status: r.status, body };
}

async function main() {
  const key = (process.env.STEAM_API_KEY || '').trim();
  const steamid = (process.env.STEAM_ID || '').trim();
  mask(key); mask(steamid);
  if (!key || !steamid) { console.log('STEAM_API_KEY and STEAM_ID secrets are both needed.'); process.exitCode = 1; return; }
  if (!/^7656\d{13}$/.test(steamid)) console.log('Note: STEAM_ID is not a 17-digit SteamID64 starting 7656; the calls below will likely fail.');
  process.env.STEAM_API_KEY = key;

  // 1. The profile: is it public?
  const summary = await steam('/ISteamUser/GetPlayerSummaries/v2/', { steamids: steamid }, 'GetPlayerSummaries');
  const player = summary.body && summary.body.response && (summary.body.response.players || [])[0];
  if (summary.status === 403) { console.log('   403: the key is refused (wrong key, or revoked).'); process.exitCode = 1; return; }
  if (!player) console.log('   No player came back: the Steam ID is wrong.');
  else console.log(`   communityvisibilitystate ${player.communityvisibilitystate} (3 = public), profilestate ${player.profilestate}, account created ${day(player.timecreated)}`);

  // 2. The library.
  const owned = await steam('/IPlayerService/GetOwnedGames/v1/', { steamid, include_appinfo: 1, include_played_free_games: 1 }, 'GetOwnedGames');
  const resp = (owned.body && owned.body.response) || {};
  const games = Array.isArray(resp.games) ? resp.games : [];
  console.log(`   game_count ${resp.game_count ?? '(absent)'}; ${games.length} games listed`);
  if (!games.length) console.log('   EMPTY: with a good key this means the profile\'s "Game details" privacy is not Public.');
  if (games.length) {
    const played = games.filter((g) => g.playtime_forever > 0);
    const total = played.reduce((n, g) => n + g.playtime_forever, 0);
    const withLast = games.filter((g) => g.rtime_last_played > 0);
    const recent = games.filter((g) => g.playtime_2weeks > 0);
    const firstLast = withLast.map((g) => g.rtime_last_played).sort((a, b) => a - b)[0];
    console.log(`   played ${played.length}, never played ${games.length - played.length}; total ${hours(total)} (playtime_forever is minutes)`);
    console.log(`   rtime_last_played on ${withLast.length}; earliest ${day(firstLast)}; playtime_2weeks on ${recent.length}`);
    console.log(`   fields on the first game: ${Object.keys(games[0]).join(', ')}`);
    console.log('   Most played:');
    for (const g of [...games].sort((a, b) => b.playtime_forever - a.playtime_forever).slice(0, full ? 40 : 15)) {
      console.log(`   - ${g.name} (#${g.appid}) ${hours(g.playtime_forever)}, last ${day(g.rtime_last_played)}${g.playtime_2weeks ? `, ${hours(g.playtime_2weeks)} in 2 weeks` : ''}`);
    }
    console.log('   Most recently played:');
    for (const g of [...withLast].sort((a, b) => b.rtime_last_played - a.rtime_last_played).slice(0, 10)) {
      console.log(`   - ${g.name} (#${g.appid}) last ${day(g.rtime_last_played)}, ${hours(g.playtime_forever)}`);
    }
    if (full) console.log(`   First game whole: ${JSON.stringify(games[0])}`);
  }

  // 3. Recently played (the last two weeks), to compare with playtime_2weeks.
  const rec = await steam('/IPlayerService/GetRecentlyPlayedGames/v1/', { steamid }, 'GetRecentlyPlayedGames');
  const recGames = (rec.body && rec.body.response && rec.body.response.games) || [];
  console.log(`   total_count ${rec.body && rec.body.response ? rec.body.response.total_count : '(absent)'}: ${recGames.map((g) => `${g.name} ${hours(g.playtime_2weeks)}`).join('; ') || 'none'}`);

  // 4. Wishlist, then achievements for the most played game.
  const wish = await steam('/IWishlistService/GetWishlist/v1/', { steamid }, 'GetWishlist');
  const items = (wish.body && wish.body.response && wish.body.response.items) || [];
  console.log(`   ${items.length} wishlist items${items[0] ? `; fields ${Object.keys(items[0]).join(', ')}` : ''}`);
  const names = new Map(games.map((g) => [g.appid, g.name]));
  for (const it of items.slice(0, full ? 50 : 10)) console.log(`   - #${it.appid}${names.has(it.appid) ? ` ${names.get(it.appid)}` : ''} added ${day(it.date_added)} priority ${it.priority}`);
  const top = [...games].sort((a, b) => b.playtime_forever - a.playtime_forever)[0];
  if (top) {
    const ach = await steam('/ISteamUserStats/GetPlayerAchievements/v1/', { steamid, appid: top.appid }, `GetPlayerAchievements (${top.name})`);
    const list = (ach.body && ach.body.playerstats && ach.body.playerstats.achievements) || [];
    console.log(`   ${list.filter((a) => a.achieved).length} of ${list.length} achieved${ach.body && ach.body.playerstats && ach.body.playerstats.error ? `; error: ${ach.body.playerstats.error}` : ''}`);
  }

  // 5. IGDB matching by Steam app id.
  const cid = (process.env.TWITCH_CLIENT_ID || '').trim();
  const secret = (process.env.TWITCH_CLIENT_SECRET || '').trim();
  if (!games.length) return;
  if (!cid || !secret) { console.log('\n== IGDB matching: SKIPPED (no TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET secrets in GitHub).'); return; }
  mask(secret);
  const tok = await fetch(`https://id.twitch.tv/oauth2/token?${new URLSearchParams({ client_id: cid, client_secret: secret, grant_type: 'client_credentials' })}`, { method: 'POST' });
  const tokBody = await tok.json().catch(() => ({}));
  if (!tok.ok || !tokBody.access_token) { console.log(`\n== IGDB matching: Twitch token refused (HTTP ${tok.status}).`); return; }
  mask(tokBody.access_token);
  const igdb = async (endpoint, body) => {
    const r = await fetch(`${IGDB}/${endpoint}`, { method: 'POST', headers: { 'Client-ID': cid, Authorization: `Bearer ${tokBody.access_token}`, 'Content-Type': 'text/plain' }, body });
    const json = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`IGDB ${endpoint} HTTP ${r.status}: ${JSON.stringify(json).slice(0, 200)}`);
    return json;
  };
  try {
    const sources = await igdb('external_game_sources', 'fields id, name; limit 100;');
    const steamSource = sources.find((s) => /^steam$/i.test(s.name));
    console.log(`\n== IGDB external_game_sources: ${sources.length}; Steam is id ${steamSource ? steamSource.id : '(not found)'}`);
    const sourceId = steamSource ? steamSource.id : 1;
    const matched = new Map();
    const ids = games.map((g) => String(g.appid));
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const rows = await igdb('external_games', `fields game, uid, name; where external_game_source = ${sourceId} & uid = (${chunk.map((u) => `"${u}"`).join(',')}); limit 500;`);
      for (const r of rows) if (r.game && !matched.has(r.uid)) matched.set(r.uid, r.game);
    }
    const playedIds = games.filter((g) => g.playtime_forever > 0);
    const playedMatched = playedIds.filter((g) => matched.has(String(g.appid)));
    console.log(`== IGDB matching by Steam app id: ${matched.size} of ${games.length} owned (${Math.round((100 * matched.size) / games.length)}%); ${playedMatched.length} of ${playedIds.length} played`);
    const misses = playedIds.filter((g) => !matched.has(String(g.appid))).sort((a, b) => b.playtime_forever - a.playtime_forever);
    if (misses.length) console.log(`   Played but unmatched, most played first: ${misses.slice(0, full ? 50 : 15).map((g) => `${g.name} (#${g.appid}, ${hours(g.playtime_forever)})`).join('; ')}`);
    const sample = playedMatched.slice(0, 5);
    if (sample.length) {
      const back = await igdb('games', `fields name; where id = (${sample.map((g) => matched.get(String(g.appid))).join(',')}); limit 10;`);
      const byId = new Map(back.map((g) => [g.id, g.name]));
      console.log(`   Spot check, Steam name → IGDB name: ${sample.map((g) => `${g.name} → ${byId.get(matched.get(String(g.appid))) || '?'}`).join('; ')}`);
    }
  } catch (err) {
    console.log(`\n== IGDB matching failed: ${err.message}`);
  }
}

main().catch((err) => { console.log(`Probe failed: ${String(err.message || err).replaceAll(process.env.STEAM_API_KEY || '\u0000', '***')}`); process.exitCode = 1; });
