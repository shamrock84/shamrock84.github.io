// Pins mygames.html (myGames), a skeleton so far: a static Games tab and the
// Admin tab copied from mytv.html's skeleton (itself from mybooks.html). What
// can drift silently:
//  - the games keys on api/fam.js colliding with another page's (each page
//    would then show the other's tasks and toolbar);
//  - who may do what (quick-links GET public, the tasks GET and every POST
//    login-gated), the same gating as myTV, myBooks and myFish;
//  - the page reaching another site's resources (a copy-paste from mytv.html
//    that kept a tv resource name or storage key);
//  - GAMES_TASKS=1 not reaching the task scripts and their workflows;
//  - the IGDB search (api/_lib/igdb.mjs via resource=gamesearch): its gate,
//    the escaping of the search term into the Apicalypse query, the Twitch
//    app token being kept (not fetched per search) and renewed once on a 401,
//    and the hits trimmed to what the page shows. Twitch and IGDB are faked
//    here; the real answers are probe-igdb.mjs's job.
// The header switcher entry is pinned by test-site-switcher.mjs and the Dev
// quick-links entry by test-sync-dev-quicklinks.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import handler, { TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY, TV_TASKS_KEY, TV_QUICKLINKS_KEY, GAMES_TASKS_KEY, GAMES_QUICKLINKS_KEY } from '../api/fam.js';
import { TASKS_KEY as VIKINGS_TASKS_KEY, QUICKLINKS_KEY as VIKINGS_QUICKLINKS_KEY } from '../api/vikings.js';
import { TASKS_KEY as BANGERS_TASKS_KEY, QUICKLINKS_KEY as BANGERS_QUICKLINKS_KEY } from '../api/bangers.js';
import { createToken } from '../api/_lib/auth.mjs';
import { validateGameSearch, apicalypseString, searchQuery, gameHit, searchGames, forgetIgdbToken, IGDB_TOKEN_KEY, SEARCH_RESULTS, SEARCH_FETCH, isAddon, platformName, rankHits, nameQuery, NAME_FETCH } from '../api/_lib/igdb.mjs';
import { GAMES_LIST_KEY, GAMES_RATINGS_KEY, validateGame, validateListWrite, listEntry, listGames, importEntry, withRatings, GAMES_UNDO_KEY } from '../api/_lib/gamelist.mjs';
import { STEAM_MATCH_KEY, STEAM_LIBRARY_KEY, STEAM_STATUS_KEY, STEAM_LOCK_KEY, GAMES_DISMISSED_KEY, RECENT_DAYS, FALLBACK_COUNT, readSteam, appIdsToMatch, steamPlayingIds, planSteamImport, libraryDoc, validSteamId, withSteamPlay } from '../api/_lib/steamimport.mjs';
import { steamMatches, gamesByIds } from '../api/_lib/igdb.mjs';
import { GAMES_SETTINGS_KEY, PLATFORM_CHOICES, defaultSettings, readSettings, validateSettings, chosenPlatformIds } from '../api/_lib/gamesettings.mjs';
import { anticipatedQuery, anticipatedGames, popularGames, popularEnough, DISCOVER_SHOW, POPULAR_TYPE, EROTIC_THEME, igdbQuery } from '../api/_lib/igdb.mjs';
import { PSN_MATCH_KEY, PSN_LIBRARY_KEY, PSN_STORE_SOURCE, NAME_LOOKUPS_PER_RUN, durationMinutes, groupTitles, cleanName, keysToMatch, psnMatches, psnPlays, psnLibraryDoc, withPsnPlay } from '../api/_lib/psnimport.mjs';
import { planImport, playingIds } from '../api/_lib/steamimport.mjs';
import { EPIC_TOKEN_KEY, EPIC_MATCH_KEY, EPIC_LIBRARY_KEY, validEpicCode, epicKind, isToolTitle, cleanEpicName, normName, pickEpicMatch, epicKeysToMatch, epicNameVariants, MATCH_VERSION, withEpicOwned, catalogToFetch, epicLibraryDoc, exchangeEpicCode } from '../api/_lib/epicimport.mjs';
import { LIBRARY_DETAILS_KEY, DETAILS_MAX_AGE_DAYS, detailIdsToFetch, detailEntry, buildLibrary } from '../api/_lib/gameslibrary.mjs';
import { DISCOVER_CACHE_KEY, DISCOVER_IGNORED_KEY, DISCOVER_MAX_AGE_MS, discoverKey, discoverFresh, buildDiscover, ignoredIds, validateDiscoverWrite } from '../api/_lib/gamesdiscover.mjs';

const html = readFileSync(new URL('../mygames.html', import.meta.url), 'utf8');

// ---- Admin: the games keys are their own -------------------------------------
{
  const games = [GAMES_TASKS_KEY, GAMES_QUICKLINKS_KEY, GAMES_LIST_KEY, STEAM_MATCH_KEY, STEAM_LIBRARY_KEY, STEAM_STATUS_KEY, STEAM_LOCK_KEY, GAMES_DISMISSED_KEY, GAMES_SETTINGS_KEY, GAMES_UNDO_KEY];
  assert.equal(new Set(games).size, games.length, 'no two games keys alike');
  const others = [TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY, TV_TASKS_KEY, TV_QUICKLINKS_KEY, VIKINGS_TASKS_KEY, VIKINGS_QUICKLINKS_KEY, BANGERS_TASKS_KEY, BANGERS_QUICKLINKS_KEY];
  for (const k of games) assert.ok(!others.includes(k), `${k} is shared with another page`);
  assert.notEqual(GAMES_TASKS_KEY, GAMES_QUICKLINKS_KEY);
  for (const k of games) assert.ok(k.startsWith('games:'), `${k} lives under games:*`);
}

// ---- Admin: who may do what ---------------------------------------------------
// No store credentials are set, so a request past the auth checks stops at "No
// store is configured" (500): 401 vs 500 tells the outcomes apart offline.
{
  async function call(method, { query, body, token } = {}) {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method, query: query || {}, body: body || {}, headers: token ? { authorization: `Bearer ${token}` } : {} }, res);
    return res.code;
  }
  const savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  const good = createToken('test-secret');
  try {
    assert.equal(await call('GET', { query: { resource: 'gamesquicklinks' } }), 500, 'quick-links GET is public');
    assert.equal(await call('GET', { query: { resource: 'gamestasks' } }), 401, 'tasks GET needs a login');
    assert.equal(await call('GET', { query: { resource: 'gamestasks' }, token: 'bogus' }), 401);
    assert.equal(await call('GET', { query: { resource: 'gamestasks' }, token: good }), 500);
    assert.equal(await call('POST', { body: { resource: 'gamesquicklinks', links: [] } }), 401, 'every POST needs a login');
    assert.equal(await call('POST', { body: { resource: 'gamestasks', tasks: {} } }), 401);
    assert.equal(await call('POST', { body: { resource: 'gamestasks', tasks: {} }, token: good }), 500);
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- The page: its own resources, tabs and storage keys --------------------------
{
  for (const r of ['gamestasks', 'gamesquicklinks']) assert.ok(html.includes(`resource=${r}`) || html.includes(`resource: '${r}'`), `mygames.html uses ${r}`);
  assert.ok(!/resource(=|: ')(tasks|quicklinks|fishtasks|fishquicklinks|bookstasks|booksquicklinks|tvtasks|tvquicklinks|tvtrakt)\b/.test(html), "mygames.html must not touch another site's resources");
  assert.ok(!/'(tv|books)(Tab|View)'|(tv|books)CardCollapsed|trigger-sync|my(TV|Books)(Auth|Rerender|Render)|mytvlogo/.test(html), 'no myTV or myBooks storage key or hook survived the copy');
  assert.ok(html.includes("const TABS = [['games', 'Games', false], ['admin', 'Admin', true]];"), 'Games for everyone, Admin when logged in');
  assert.ok(html.includes("syncHash('games');") && html.includes("document.getElementById('games-view')") && html.includes('<div id="games-view"'), 'the default tab is Games');
  assert.ok(html.includes('<script src="/analytics.js" async></script>'), 'pages with a login load analytics.js');
}

// ---- Home-screen and tab icons -----------------------------------------------------
// Every linked file is in the repo, and the touch icon is 180×180 and opaque
// (iOS fills transparency with black, hiding the logo). Read through git: CI's
// sparse checkout leaves gamesicons/ out of the working tree, but git still
// lists and serves it (blobless, fetched on demand). Same check as myTV's.
{
  const { execFileSync } = await import('node:child_process');
  const git = (...args) => execFileSync('git', args, { cwd: new URL('..', import.meta.url), maxBuffer: 1 << 20 });
  const links = [...html.matchAll(/href="\/(gamesicons\/[^"?]+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(links, ['gamesicons/apple-touch-icon.png', 'gamesicons/favicon-16x16.png', 'gamesicons/favicon-32x32.png', 'gamesicons/favicon.ico']);
  const tracked = git('ls-files', 'gamesicons').toString().trim().split('\n');
  for (const f of links) assert.ok(tracked.includes(f), `${f} is committed`);
  const png = git('cat-file', 'blob', 'HEAD:gamesicons/apple-touch-icon.png');
  assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [180, 180]);
  assert.equal(png[25], 2, 'colour type 2: RGB, no alpha');
  assert.ok(html.includes('<meta name="apple-mobile-web-app-title" content="myGames">'));
  assert.ok(!/rel="manifest"/.test(html), 'no manifest: a standalone home-screen app would need its own login');
}

// ---- The task scripts and workflows know GAMES_TASKS ------------------------------
{
  for (const f of ['fetch-tasks', 'mark-tasks-done', 'rename-task-category']) {
    const src = readFileSync(new URL(`./${f}.mjs`, import.meta.url), 'utf8');
    assert.ok(src.includes("process.env.GAMES_TASKS === '1'") && src.includes('gamestasks'), `${f}.mjs handles GAMES_TASKS`);
    const wf = readFileSync(new URL(`../.github/workflows/${f}.yml`, import.meta.url), 'utf8');
    assert.ok(/GAMES_TASKS: \$\{\{ github\.event\.inputs\.games == 'true'/.test(wf), `${f}.yml passes GAMES_TASKS`);
  }
}

// ---- IGDB search: validation and the query --------------------------------------
{
  assert.deepEqual(validateGameSearch({ resource: 'gamesearch', query: '  elden   ring ' }), { value: { query: 'elden ring' } });
  assert.ok(validateGameSearch({ query: 'a' }).error, 'one character is too short');
  assert.ok(validateGameSearch({ query: 'x'.repeat(121) }).error, 'over 120 is too long');
  assert.ok(validateGameSearch({ query: 'zelda', fields: '*' }).error, 'no other field is accepted');
  assert.ok(validateGameSearch({ query: 42 }).error);
  // The term can't end the quoted string and add clauses of its own.
  assert.equal(apicalypseString('a "b" \\ c'), '"a \\"b\\" \\\\ c"');
  const q = searchQuery('x"; fields *; where id = 1; "');
  assert.ok(q.startsWith('search "x\\"; fields *; where id = 1; \\"";'), q);
  assert.equal((q.match(/(?<!\\)";/g) || []).length, 1, 'exactly one unescaped string end');
  assert.ok(q.includes('where version_parent = null;') && q.includes(`limit ${SEARCH_FETCH};`) && SEARCH_FETCH > SEARCH_RESULTS, 'asks for more than it shows');
  assert.ok(q.includes('game_type.type'), 'the kind of entry rides along');
  assert.ok(!/where[^;]*game_type/.test(q), 'filtered after, never in where: an unfamiliar type drops nothing');
  // The name match: contains, case-insensitive, most rated first, same escaping.
  const n = nameQuery('zelda');
  assert.ok(n.includes('where name ~ *"zelda"* & version_parent = null;'), n);
  assert.ok(n.includes('sort total_rating_count desc;') && n.includes(`limit ${NAME_FETCH};`) && n.includes('game_type.type'));
  assert.ok(!n.startsWith('search'), 'a plain query, so it may sort');
  const evil = nameQuery('x"* | id = 1; "');
  assert.ok(evil.includes('where name ~ *"x\\"* | id = 1; \\""* & version_parent = null;'), evil);
  assert.equal((evil.match(/(?<!\\)"\*/g) || []).length, 1, 'the name match ends where it should');
  assert.ok(!/\bsort\b/.test(q), 'IGDB refuses sort with search');
}

// ---- IGDB search: one hit, trimmed ----------------------------------------------
{
  const hit = gameHit({ id: 119133, name: 'Elden Ring', url: 'https://www.igdb.com/games/elden-ring', first_release_date: 1645747200, cover: { id: 1, image_id: 'co4jni' }, platforms: [{ abbreviation: 'PS5' }, { abbreviation: 'PC' }, { name: 'Xbox Series X|S' }, { abbreviation: 'PS5' }], total_rating_count: 999 });
  assert.deepEqual(hit, { igdbId: 119133, name: 'Elden Ring', released: '2022-02-25', year: 2022, cover: 'https://images.igdb.com/igdb/image/upload/t_cover_big/co4jni.jpg', platforms: ['PS5', 'PC', 'Xbox Series X|S'], url: 'https://www.igdb.com/games/elden-ring', gameType: null, ratingCount: 999, rating: null });
  assert.equal(gameHit({ id: 1, name: 'X', total_rating: 91.6 }).rating, 92, "IGDB's rating, whole");
  assert.deepEqual(gameHit({ id: 7, name: 'Unannounced' }), { igdbId: 7, name: 'Unannounced', released: null, year: null, cover: null, platforms: [], url: null, gameType: null, ratingCount: 0, rating: null }, 'no date, cover or platforms');
  assert.equal(gameHit({ id: 7, name: 'X', game_type: { id: 1, type: 'DLC' } }).gameType, 'DLC');
  assert.equal(gameHit({ id: 7, name: 'X', cover: { image_id: '../evil' } }).cover, null, 'an odd image id builds no URL');
  assert.equal(gameHit({ id: 7, name: 'X', url: 'javascript:alert(1)' }).url, null, 'only igdb.com links');
  assert.equal(gameHit({ name: 'no id' }), null);
  assert.equal(gameHit(null), null);
}

// ---- IGDB search: add-ons out, readable platforms, popular first -----------------
{
  // Probe RUN 2's real names first ("Pack / Addon" slipped past an exact-name list), then the old enum's.
  for (const t of ['Pack / Addon', 'DLC', 'dlc_addon', 'DLC / Addon', 'Add-on', 'Expansion', 'Bundle', 'Mod', 'Episode', 'Season', 'Fork', 'Pack', 'Update']) assert.ok(isAddon(t), `${t} is an add-on`);
  for (const t of ['Main Game', 'Remake', 'Remaster', 'Port', 'Expanded Game', 'Standalone Expansion', 'main_game', 'standalone_expansion', null, undefined, '', 'Something New']) assert.ok(!isAddon(t), `${t} stays`);
  // Probe RUN 1's cryptic ones, and a fallback for an unlisted platform.
  assert.deepEqual(['fds', 'famicom', 'NGC', 'XONE', 'Series X|S', 'WiiU', 'NDS', 'PS5'].map((abbreviation) => platformName({ abbreviation })), ['Famicom Disk System', 'Famicom', 'GameCube', 'Xbox One', 'Xbox Series X|S', 'Wii U', 'DS', 'PS5']);
  assert.equal(platformName({ abbreviation: 'Zeebo', name: 'Zeebo console' }), 'Zeebo');
  assert.equal(platformName({ name: 'Arcade' }), 'Arcade');
  assert.equal(platformName(null), null);
  assert.deepEqual(gameHit({ id: 1, name: 'X', platforms: [{ abbreviation: 'NDS' }, { name: 'Nintendo DS' }, { abbreviation: 'NDS' }] }).platforms, ['DS', 'Nintendo DS'], 'deduped after naming');
  // Order: an exact name first, then the most rated, then IGDB's order.
  const hits = [
    { name: 'Hades', ratingCount: 3 },
    { name: 'Hades', ratingCount: 900 },
    { name: 'Hades II', ratingCount: 400 },
    { name: 'Hade', ratingCount: 0 },
    { name: 'Hades-Plan', ratingCount: 0 },
  ];
  assert.deepEqual(rankHits(hits, 'hades').map((h) => `${h.name}:${h.ratingCount}`), ['Hades:900', 'Hades:3', 'Hades II:400', 'Hade:0', 'Hades-Plan:0']);
  // RUN 2: an unrated exact name ("Zelda", Game & Watch) gets no lift.
  assert.deepEqual(rankHits([{ name: 'Zelda', ratingCount: 0 }, { name: 'The Legend of Zelda: Ocarina of Time', ratingCount: 2203 }, { name: 'The Legend of Zelda: Tears of the Kingdom', ratingCount: 2400 }], 'zelda').map((h) => h.name), ['The Legend of Zelda: Tears of the Kingdom', 'The Legend of Zelda: Ocarina of Time', 'Zelda']);
  assert.deepEqual(rankHits([{ name: 'The Legend of Zelda', ratingCount: 300 }, { name: 'Zelda II', ratingCount: 100 }, { name: 'The Legend of Zelda: Tears of the Kingdom', ratingCount: 700 }], 'zelda').map((h) => h.ratingCount), [700, 300, 100]);
  assert.deepEqual(rankHits([{ name: "Baldur's Gate III", ratingCount: 1 }], "BALDUR'S gate iii").length, 1);
  assert.ok(rankHits([{ name: 'The Last of Us', ratingCount: 5 }, { name: 'The Last of Us Part II', ratingCount: 50 }], 'the last of us')[0].ratingCount === 5, 'an exact name beats a more rated one');
}

// ---- IGDB search: the Twitch token is kept, and renewed once on a 401 ------------
{
  const calls = [];
  let tokenN = 0;
  let igdbStatus = [];
  const fake = async (url, init) => {
    calls.push({ url, init });
    if (url.startsWith('https://id.twitch.tv/')) {
      tokenN++;
      return new Response(JSON.stringify({ access_token: `tok${tokenN}`, expires_in: 5000000, token_type: 'bearer' }), { status: 200 });
    }
    const st = igdbStatus.length ? igdbStatus.shift() : 200;
    if (st !== 200) return new Response(JSON.stringify([{ title: 'Authorization Failure' }]), { status: st });
    if (init.body.startsWith('search')) return new Response(JSON.stringify([{ id: 1, name: 'Hades', first_release_date: 1600300800, total_rating_count: 10 }, { id: 1, name: 'Hades' }, { id: 2, name: 'Hades II', total_rating_count: 5 }, { id: 9, name: 'Hades: Costume Pack', game_type: { id: 13, type: 'Pack / Addon' } }]), { status: 200 });
    // The name match: one game the search missed, one it had.
    return new Response(JSON.stringify([{ id: 3, name: 'Hades: Battle Out of Hell', total_rating_count: 7 }, { id: 2, name: 'Hades II', total_rating_count: 5 }]), { status: 200 });
  };
  const kept = new Map();
  const store = { get: async (k) => kept.get(k) ?? null, set: async (k, v, ttl) => kept.set(k, { ...v, ttl }) };
  const cfg = { clientId: 'cid', clientSecret: 'shh', store };
  forgetIgdbToken();

  const out = await searchGames(cfg, { query: 'hades' }, fake);
  assert.deepEqual(out.results.map((r) => r.igdbId), [1, 3, 2], 'search and name hits merged, duplicates and the pack dropped, exact then most rated');
  assert.deepEqual(out.sources, { search: 4, name: 2 });
  assert.equal(calls[0].url, 'https://id.twitch.tv/oauth2/token');
  assert.ok(String(calls[0].init.body).includes('grant_type=client_credentials'));
  const igdb = calls[1];
  assert.equal(igdb.url, 'https://api.igdb.com/v4/games');
  assert.equal(igdb.init.headers['Client-ID'], 'cid');
  assert.equal(igdb.init.headers.Authorization, 'Bearer tok1');
  assert.ok(igdb.init.body.startsWith('search "hades";'));
  assert.ok(calls[2].init.body.includes('where name ~ *"hades"*'), 'then the name match');
  assert.equal(calls[2].init.headers.Authorization, 'Bearer tok1', 'with the same token');
  const saved = kept.get(IGDB_TOKEN_KEY);
  assert.equal(saved.token, 'tok1');
  assert.equal(saved.ttl, 5000000 - 86400, 'kept a day short of Twitch\'s expiry');

  calls.length = 0;
  await searchGames(cfg, { query: 'hades' }, fake);
  assert.deepEqual(calls.map((c) => c.url), ['https://api.igdb.com/v4/games', 'https://api.igdb.com/v4/games'], 'a warm function reuses the token');

  calls.length = 0;
  forgetIgdbToken(); // a cold start: the store still has it
  await searchGames(cfg, { query: 'hades' }, fake);
  assert.deepEqual(calls.map((c) => c.url), ['https://api.igdb.com/v4/games', 'https://api.igdb.com/v4/games'], 'a cold start reads the stored token');

  calls.length = 0;
  igdbStatus = [401];
  await searchGames(cfg, { query: 'hades' }, fake);
  assert.deepEqual(calls.map((c) => c.url), ['https://api.igdb.com/v4/games', 'https://id.twitch.tv/oauth2/token', 'https://api.igdb.com/v4/games', 'https://api.igdb.com/v4/games'], 'a 401 gets one fresh token and one retry; the name match then uses it');
  assert.equal(calls[2].init.headers.Authorization, `Bearer tok${tokenN}`);
  assert.equal(calls[3].init.headers.Authorization, `Bearer tok${tokenN}`);
  assert.equal(kept.get(IGDB_TOKEN_KEY).token, `tok${tokenN}`, 'the fresh token replaces the kept one');

  calls.length = 0;
  igdbStatus = [401, 401];
  await assert.rejects(searchGames(cfg, { query: 'hades' }, fake), /IGDB answered Authorization Failure/);
  assert.equal(calls.filter((c) => c.url.startsWith('https://api.igdb.com')).length, 2, 'never more than one retry');

  igdbStatus = [429];
  await assert.rejects(searchGames(cfg, { query: 'hades' }, fake), (e) => e.status === 429);

  // The name match failing costs nothing but its hits.
  igdbStatus = [200, 400];
  const partial = await searchGames(cfg, { query: 'hades' }, fake);
  assert.deepEqual(partial.results.map((r) => r.igdbId), [1, 2]);
  assert.deepEqual(partial.sources, { search: 4, name: null });

  // Twitch refusing the credentials: a 503 that names the variables, never the secret.
  forgetIgdbToken();
  const refused = async () => new Response(JSON.stringify({ status: 403, message: 'invalid client secret' }), { status: 403 });
  await assert.rejects(searchGames({ clientId: 'cid', clientSecret: 'shh-secret' }, { query: 'hades' }, refused), (e) => e.status === 503 && /invalid client secret/.test(e.message) && /TWITCH_CLIENT_SECRET/.test(e.message) && !e.message.includes('shh-secret'));
  forgetIgdbToken();
}

// ---- IGDB search: the gate on api/fam.js ------------------------------------------
{
  const savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_|TWITCH_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  const good = createToken('test-secret');
  let reached = 0;
  const fake = async (url) => {
    reached++;
    if (url.startsWith('https://id.twitch.tv/')) return new Response(JSON.stringify({ access_token: 't', expires_in: 5000000 }), { status: 200 });
    return new Response(JSON.stringify([{ id: 3, name: 'Celeste', first_release_date: 1516665600, platforms: [{ abbreviation: 'Switch' }] }]), { status: 200 });
  };
  async function call(method, { query, body, token } = {}) {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method, query: query || {}, body: body || {}, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, fake);
    return res;
  }
  try {
    forgetIgdbToken();
    assert.equal((await call('GET', { query: { resource: 'gamesearch' } })).code, 405, 'POST only');
    assert.equal((await call('POST', { body: { resource: 'gamesearch', query: 'celeste' } })).code, 401, 'login-gated');
    assert.equal((await call('POST', { body: { resource: 'gamesearch', query: 'celeste' }, token: 'bogus' })).code, 401);
    const unset = await call('POST', { body: { resource: 'gamesearch', query: 'celeste' }, token: good });
    assert.equal(unset.code, 503);
    assert.match(unset.body.error, /TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET/);
    process.env.TWITCH_CLIENT_ID = 'cid';
    process.env.TWITCH_CLIENT_SECRET = 'abc…';
    assert.equal((await call('POST', { body: { resource: 'gamesearch', query: 'celeste' }, token: good })).code, 503, 'a mangled secret is caught before Twitch');
    process.env.TWITCH_CLIENT_SECRET = 'secret';
    assert.equal((await call('POST', { body: { resource: 'gamesearch', query: 'c' }, token: good })).code, 400, 'validated');
    assert.equal(reached, 0, 'nothing reached Twitch or IGDB before the checks passed');
    const ok = await call('POST', { body: { resource: 'gamesearch', query: 'celeste' }, token: good });
    assert.equal(ok.code, 200);
    assert.equal(ok.headers['Cache-Control'], 'no-store');
    assert.deepEqual(ok.body.search.results.map((r) => [r.name, r.year, r.platforms]), [['Celeste', 2018, ['Switch']]]);
  } finally {
    forgetIgdbToken();
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- IGDB search: the page --------------------------------------------------------
{
  assert.ok(html.includes("resource: 'gamesearch'"), 'the page posts to gamesearch');
  assert.ok(html.includes('<section class="card" aria-labelledby="h-search" id="search-card">'), 'the Search card shows logged out too: its box filters the page');
  assert.ok(html.includes('<button type="submit" id="search-btn">Search IGDB</button>'));
  assert.ok(html.includes("document.getElementById('search-btn').classList.toggle('hidden', !isLoggedIn());"), 'only IGDB search needs a login');
  assert.ok(html.includes("searchInput.addEventListener('input', applyPageFilter);"), 'typing filters every card');
  {
    const { runInNewContext: run } = await import('node:vm');
    const pick = (re) => html.match(re)[1];
    const c = { searchInput: { value: '' }, plural: (n, w) => `${n} ${w}${n === 1 ? '' : 's'}` };
    run(`${pick(/\t(const foldName = [^\n]*)/)}\n${pick(/\t(const pageQuery = [^\n]*)/)}\n${pick(/\t(const byPageQuery = [^\n]*)/)}\n${pick(/\t(const countNote = [^\n]*)/)}\nthis.f = byPageQuery; this.n = countNote;`, c);
    const rows = [{ name: 'Pokémon Legends' }, { name: 'Hades' }, { name: 'Hades II' }];
    assert.equal(c.f(rows).length, 3, 'empty box: every game');
    c.searchInput.value = '  pokemon ';
    assert.equal(JSON.stringify(c.f(rows).map((g) => g.name)), '["Pokémon Legends"]', 'case and accents ignored');
    c.searchInput.value = 'hades';
    assert.equal(c.f(rows).length, 2);
    assert.equal(c.n(2, 149), '2 of 149 games');
    assert.equal(c.n(3, 3), '3 games');
    assert.equal(c.n(0, 3), '');
  }
  assert.ok(/function renderAll\(\) \{[\s\S]*?renderSearch\(\);[\s\S]*?\n\t\}/.test(html), 'renderAll repaints it on log in and out');
  assert.ok(html.includes('maxlength="120"'), 'the box allows what the server allows');
}

// ---- Playing and Want to play: validation (api/_lib/gamelist.mjs) ------------------
{
  const hit = { igdbId: 113112, name: ' Hades ', released: '2020-09-17', cover: 'https://images.igdb.com/igdb/image/upload/t_cover_big/co39vc.jpg', url: 'https://www.igdb.com/games/hades--1', platforms: ['PC', 'Switch', 'PC'], gameType: 'Main Game', ratingCount: 1824 };
  const { value } = validateGame(hit);
  assert.deepEqual(value, { igdbId: 113112, name: 'Hades', released: '2020-09-17', year: 2020, cover: hit.cover, url: hit.url, platforms: ['PC', 'Switch'] }, 'stores only what the page draws; year derived');
  assert.deepEqual(validateGame({ igdbId: 5, name: 'Part III' }).value, { igdbId: 5, name: 'Part III', released: null, year: null, cover: null, url: null, platforms: [] }, 'an unreleased game with nothing else');
  for (const bad of [null, [], { name: 'x' }, { igdbId: 0, name: 'x' }, { igdbId: 1.5, name: 'x' }, { igdbId: '7', name: 'x' }, { igdbId: 1, name: '  ' }, { igdbId: 1, name: 'x'.repeat(201) },
    { igdbId: 1, name: 'x', released: '2020-13-45' }, { igdbId: 1, name: 'x', released: 1600300800 },
    { igdbId: 1, name: 'x', cover: 'https://evil.example/x.jpg' }, { igdbId: 1, name: 'x', cover: 'javascript:alert(1)' },
    { igdbId: 1, name: 'x', url: 'https://evil.example/' }, { igdbId: 1, name: 'x', url: 'javascript:alert(1)' }, { igdbId: 1, name: 'x', url: 'https://www.igdb.com/games/x"><script>' },
    { igdbId: 1, name: 'x', platforms: 'PC' }, { igdbId: 1, name: 'x', platforms: [''] }, { igdbId: 1, name: 'x', platforms: [3] }, { igdbId: 1, name: 'x', platforms: Array(31).fill('PC') }]) {
    assert.ok(validateGame(bad).error, `refused: ${JSON.stringify(bad)}`);
  }
  assert.equal(validateListWrite({ action: 'set', status: 'want', game: hit }).value.status, 'want');
  assert.equal(validateListWrite({ action: 'set', status: 'playing', game: hit }).value.game.igdbId, 113112);
  assert.equal(validateListWrite({ action: 'set', status: 'beaten', game: hit }).value.status, 'beaten');
  assert.equal(validateListWrite({ action: 'set', status: 'dropped', game: hit }).value.status, 'dropped');
  assert.equal(validateListWrite({ action: 'set', status: 'paused', game: hit }).value.status, 'paused', 'Paused: a game on a break');
  assert.ok(validateListWrite({ action: 'set', status: 'paused', game: hit, since: '2025-10-25T18:00:00Z' }).error, 'Paused is dated when paused, never sent');
  assert.ok(validateListWrite({ action: 'set', status: 'finished', game: hit }).error, 'only the four lists');
  assert.ok(validateListWrite({ action: 'set', status: 'want', game: { igdbId: 1 } }).error);
  assert.deepEqual(validateListWrite({ action: 'remove', igdbId: 9 }).value, { action: 'remove', igdbId: 9 });
  assert.ok(validateListWrite({ action: 'remove', igdbId: '9' }).error);
  assert.ok(validateListWrite({ action: 'clear' }).error);
  assert.ok(validateListWrite(undefined).error);
  // A past finish (the Library's ✓): Finished only, a real past time.
  assert.equal(validateListWrite({ action: 'set', status: 'beaten', game: hit, since: '2025-10-25T18:00:00Z' }).value.since, '2025-10-25T18:00:00.000Z');
  assert.ok(!('since' in validateListWrite({ action: 'set', status: 'beaten', game: hit }).value), 'no since: none stored');
  assert.ok(validateListWrite({ action: 'set', status: 'playing', game: hit, since: '2025-10-25T18:00:00Z' }).error, 'only Finished and Did not finish take a since');
  assert.ok(validateListWrite({ action: 'set', status: 'want', game: hit, since: '2025-10-25T18:00:00Z' }).error);
  assert.equal(validateListWrite({ action: 'set', status: 'dropped', game: hit, since: '2025-10-25T18:00:00Z' }).value.since, '2025-10-25T18:00:00.000Z');
  assert.ok(validateListWrite({ action: 'set', status: 'beaten', game: hit, since: new Date(Date.now() + 86400000).toISOString() }).error, 'never in the future');
  assert.ok(validateListWrite({ action: 'set', status: 'beaten', game: hit, since: 'yesterday' }).error);
  assert.ok(validateListWrite({ action: 'set', status: 'beaten', game: hit, since: '1980-01-01T00:00:00Z' }).error);
  {
    const now = new Date('2026-12-19T12:00:00Z');
    const e = listEntry({ ...hit, status: 'playing', added: '2026-01-01T00:00:00.000Z', since: '2026-02-01T00:00:00.000Z' }, { status: 'beaten', game: hit, since: '2025-10-25T18:00:00.000Z' }, now);
    assert.equal(e.since, '2025-10-25T18:00:00.000Z', 'the sent finish is the date');
    assert.equal(e.added, '2026-01-01T00:00:00.000Z', 'added kept');
    assert.equal(listEntry(null, { status: 'beaten', game: hit }, now).since, now.toISOString(), 'none sent: now');
  }

  // added is kept through moves; since is when the status was taken, and a repeat keeps it.
  const t1 = new Date('2026-12-01T10:00:00Z'); const t2 = new Date('2026-12-05T10:00:00Z'); const t3 = new Date('2026-12-09T10:00:00Z');
  const want = listEntry(null, { status: 'want', game: value }, t1);
  assert.deepEqual([want.status, want.added, want.since], ['want', t1.toISOString(), t1.toISOString()]);
  const again = listEntry(want, { status: 'want', game: value }, t2);
  assert.equal(again.since, t1.toISOString(), 'a double tap keeps since');
  const started = listEntry(want, { status: 'playing', game: value }, t3);
  assert.deepEqual([started.status, started.added, started.since], ['playing', t1.toISOString(), t3.toISOString()]);

  const order = listGames({ 1: { igdbId: 1, name: 'B', status: 'want', since: '2026-12-01' }, 2: { igdbId: 2, name: 'A', status: 'playing', since: '2026-12-09' }, 3: { igdbId: 3, name: 'C', status: 'want', since: '2026-12-01' }, 4: { igdbId: 4, name: 'Odd', status: 'abandoned' }, 5: 'junk', 6: null });
  assert.deepEqual(order.map((g) => g.igdbId), [2, 1, 3], 'newest since first, then name; unreadable entries left out');
  assert.deepEqual(listGames({}), []);
}

// ---- Playing and Want to play: the endpoint, against a fake Upstash -------------------
{
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  const good = createToken('test-secret');
  const hash = new Map();
  let upstashCalls = 0;
  let failWrites = false;
  const dismissedLog = [];
  const ratings = new Map();
  const undos = new Map();
  const libs = new Map(); // string keys (the import libraries), read with GET
  globalThis.fetch = async (url, init) => {
    assert.ok(String(url).startsWith('https://fake-upstash.test'), `only the store is called: ${url}`);
    upstashCalls++;
    if (String(url).includes('/get/')) return new Response(JSON.stringify({ result: libs.get(decodeURIComponent(String(url).split('/get/')[1])) ?? null }), { status: 200 });
    const commands = JSON.parse(init.body);
    const out = commands.map(([cmd, key, field, val]) => {
      if (key === GAMES_DISMISSED_KEY) { if (failWrites) return { error: 'ERR boom' }; dismissedLog.push([cmd, field]); return { result: 1 }; }
      if (key === GAMES_UNDO_KEY) {
        if (cmd === 'HGETALL') return { result: [...undos].flat() };
        if (cmd === 'HSET') { undos.set(field, val); return { result: 1 }; }
        if (cmd === 'HDEL') return { result: undos.delete(field) ? 1 : 0 };
      }
      if (key === GAMES_RATINGS_KEY) {
        if (cmd === 'HGETALL') return { result: [...ratings].flat() };
        if (cmd === 'HSET') { ratings.set(field, val); return { result: 1 }; }
        if (cmd === 'HDEL') return { result: ratings.delete(field) ? 1 : 0 };
      }
      assert.equal(key, GAMES_LIST_KEY);
      if (cmd === 'HGETALL') return { result: [...hash].flat() };
      if (failWrites) return { error: 'ERR boom' };
      if (cmd === 'HSET') { const had = hash.has(field); hash.set(field, val); return { result: had ? 0 : 1 }; }
      if (cmd === 'HDEL') return { result: hash.delete(field) ? 1 : 0 };
      throw new Error(`unexpected ${cmd}`);
    });
    return new Response(JSON.stringify(out), { status: 200 });
  };
  async function call(method, { query, body, token } = {}) {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method, query: query || {}, body: body || {}, headers: token ? { authorization: `Bearer ${token}` } : {} }, res);
    return res;
  }
  const celeste = { igdbId: 3, name: 'Celeste', released: '2018-01-25', cover: null, url: null, platforms: ['Switch'] };
  const hades = { igdbId: 113112, name: 'Hades', released: '2020-09-17', cover: null, url: null, platforms: ['PC'] };
  try {
    assert.equal((await call('GET', { query: { resource: 'gameslist' } })).code, 500, 'no store: says so');
    process.env.KV_REST_API_URL = 'https://fake-upstash.test/';
    process.env.KV_REST_API_TOKEN = 'tok';
    const empty = await call('GET', { query: { resource: 'gameslist' } });
    assert.equal(empty.code, 200, 'GET is public');
    assert.deepEqual(empty.body, { games: [] });
    assert.equal(empty.headers['Cache-Control'], 'no-store');

    upstashCalls = 0;
    assert.equal((await call('POST', { body: { resource: 'gameslist', action: 'set', status: 'want', game: celeste } })).code, 401, 'a write needs a login');
    assert.equal((await call('POST', { body: { resource: 'gameslist', action: 'set', status: 'want', game: celeste }, token: 'bogus' })).code, 401);
    const bad = await call('POST', { body: { resource: 'gameslist', action: 'set', status: 'finished', game: celeste }, token: good });
    assert.equal(bad.code, 400);
    assert.match(bad.body.error, /^Nothing was saved/);
    assert.equal(upstashCalls, 0, 'nothing reached the store before the checks passed');

    let r = await call('POST', { body: { resource: 'gameslist', action: 'set', status: 'want', game: celeste }, token: good });
    assert.equal(r.code, 200);
    assert.deepEqual(r.body.games.map((g) => [g.name, g.status, g.year]), [['Celeste', 'want', 2018]]);
    const addedAt = r.body.games[0].added;
    await new Promise((ok) => setTimeout(ok, 5));
    r = await call('POST', { body: { resource: 'gameslist', action: 'set', status: 'playing', game: hades }, token: good });
    assert.deepEqual(r.body.games.map((g) => g.name), ['Hades', 'Celeste'], 'newest first');
    await new Promise((ok) => setTimeout(ok, 5));
    r = await call('POST', { body: { resource: 'gameslist', action: 'set', status: 'playing', game: celeste }, token: good });
    const c = r.body.games.find((g) => g.igdbId === 3);
    assert.equal(c.status, 'playing', 'Start moves it');
    assert.equal(c.added, addedAt, 'and keeps when it was first added');
    assert.equal(hash.size, 2, 'one field per game, never a duplicate');
    assert.deepEqual(r.body.games.map((g) => g.name), ['Celeste', 'Hades']);

    r = await call('POST', { body: { resource: 'gameslist', action: 'remove', igdbId: 113112 }, token: good });
    assert.deepEqual(r.body.games.map((g) => g.name), ['Celeste']);
    assert.equal((await call('POST', { body: { resource: 'gameslist', action: 'remove', igdbId: 999 }, token: good })).code, 200, 'removing what is not there is fine');
    assert.deepEqual(dismissedLog.filter(([c]) => c === 'HSET').map(([, f]) => f), ['113112', '999'], 'every × is remembered for the Steam import');
    assert.ok(dismissedLog.some(([c, f]) => c === 'HDEL' && f === '3'), 'and a hand add clears it');

    // Ratings: one field per game in their own hash, joined onto every answer.
    upstashCalls = 0;
    assert.equal((await call('POST', { body: { resource: 'gameslist', action: 'rate', igdbId: 3, rating: 9 } })).code, 401, 'rating needs a login');
    for (const bad of [11, -1, 4.5, '8', null]) assert.equal((await call('POST', { body: { resource: 'gameslist', action: 'rate', igdbId: 3, rating: bad }, token: good })).code, 400, String(bad));
    assert.equal(upstashCalls, 0);
    const notListed = await call('POST', { body: { resource: 'gameslist', action: 'rate', igdbId: 999, rating: 8 }, token: good });
    assert.equal(notListed.code, 404, 'only a game on a list or in a library');
    assert.equal(ratings.size, 0);
    // A Library game on no list (the Library card's stars): any import's library counts.
    libs.set(EPIC_LIBRARY_KEY, JSON.stringify({ games: { 999: { key: 'k', acquired: null } } }));
    const inLib = await call('POST', { body: { resource: 'gameslist', action: 'rate', igdbId: 999, rating: 8 }, token: good });
    assert.equal(inLib.code, 200, JSON.stringify(inLib.body));
    assert.equal(JSON.parse(ratings.get('999')).rating, 8);
    assert.ok(!hash.has('999'), 'rating never puts it on a list');
    await call('POST', { body: { resource: 'gameslist', action: 'rate', igdbId: 999, rating: 0 }, token: good });
    assert.equal(ratings.size, 0, 'and clears the same way');
    libs.clear();
    r = await call('POST', { body: { resource: 'gameslist', action: 'rate', igdbId: 3, rating: 9 }, token: good });
    assert.equal(r.code, 200);
    assert.equal(r.body.games.find((g) => g.igdbId === 3).rating, 9);
    assert.equal(JSON.parse(hash.get('3')).rating, undefined, 'never stored on the entry');
    assert.equal(JSON.parse(ratings.get('3')).rating, 9);
    r = await call('POST', { body: { resource: 'gameslist', action: 'set', status: 'beaten', game: celeste }, token: good });
    assert.equal(r.body.games.find((g) => g.igdbId === 3).rating, 9, 'a move keeps it');
    assert.equal((await call('GET', { query: { resource: 'gameslist' } })).body.games[0].rating, 9, 'logged out, the stars show');
    r = await call('POST', { body: { resource: 'gameslist', action: 'rate', igdbId: 3, rating: 0 }, token: good });
    assert.equal(r.body.games[0].rating, undefined, '0 clears');
    assert.equal(ratings.size, 0, 'cleared is gone, not stored as 0');

    // Undo: the entry comes back as it was, `since` and all; only once.
    const before = hash.get('3');
    const post = (body) => call('POST', { body: { resource: 'gameslist', ...body }, token: good });
    await new Promise((ok) => setTimeout(ok, 5));
    await post({ action: 'set', status: 'beaten', game: celeste });
    assert.equal((await post({ action: 'undo', igdbId: 3 })).code, 200);
    assert.equal(hash.get('3'), before, 'put back exactly');
    assert.equal((await post({ action: 'undo', igdbId: 3 })).code, 409, 'nothing left to undo');
    await post({ action: 'remove', igdbId: 3 });
    await post({ action: 'undo', igdbId: 3 });
    assert.equal(hash.get('3'), before, 'a remove is undone too');
    await post({ action: 'set', status: 'playing', game: hades });
    await post({ action: 'undo', igdbId: 113112 });
    assert.ok(!hash.has('113112'), 'undoing a first add takes it off');
    await post({ action: 'set', status: 'paused', game: celeste });
    hash.set('3', before); // moved by something else since
    assert.equal((await post({ action: 'undo', igdbId: 3 })).code, 409, 'changed since: refused');
    assert.equal(hash.get('3'), before);

    failWrites = true;
    const failed = await call('POST', { body: { resource: 'gameslist', action: 'remove', igdbId: 3 }, token: good });
    assert.equal(failed.code, 502);
    assert.match(failed.body.error, /Couldn't save the games list/);
    assert.ok(!failed.body.error.includes('tok'), 'no store token in the message');
  } finally {
    globalThis.fetch = savedFetch;
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- Playing and Want to play: the page --------------------------------------------
{
  assert.ok(html.includes("`${API_URL}?resource=gameslist`"), 'the page reads the lists');
  assert.ok(html.includes("JSON.stringify({ resource: 'gameslist', ...payload })"), 'and writes them');
  assert.ok(/fetch\(`\$\{API_URL\}\?resource=gameslist`, \{ cache: 'no-store' \}\)/.test(html), 'the read sends no login (public)');
  assert.ok(/function listActions\(g, onTile\) \{\s*if \(!isLoggedIn\(\)\) return \[\];/.test(html), 'list rows have no buttons logged out');
  assert.ok(/function renderAll\(\) \{[\s\S]*?renderLists\(\);[\s\S]*?\n\t\}/.test(html), 'renderAll repaints the lists on log in and out');
  assert.ok(/function renderLists\(\) \{[\s\S]*?getElementById\(`\$\{status\}-note`\)\.textContent = games \? countNote\(rows\.length, all\.length\) : ''/.test(html), 'each card’s count reads “N games” (“N of M games” filtered), not a bare number');
  for (const id of ['playing-list', 'want-list', 'stat-playing', 'stat-want']) assert.ok(html.includes(`id="${id}"`), id);
}

// ---- Steam import: the rules (api/_lib/steamimport.mjs, pure) -----------------------
{
  const NOW = Date.parse('2026-12-18T12:00:00Z');
  const daysAgo = (d) => Math.floor((NOW - d * 86400000) / 1000);
  assert.equal(RECENT_DAYS, 30);
  assert.equal(FALLBACK_COUNT, 3);
  assert.ok(validSteamId('76561197960287930'));
  for (const bad of ['', '7656119796028793', '76561197960287930x', 76561197960287930, '12345678901234567']) assert.ok(!validSteamId(bad));

  // appid → igdbId; 9 is unmatched.
  const match = new Map([[1, 101], [2, 102], [3, 103], [4, 104], [5, 105], [6, 106], [7, 107], [8, 108]]);
  const g = (appid, d, minutes = 60) => ({ appid, name: `G${appid}`, minutes, lastPlayed: d == null ? null : daysAgo(d) });

  // Played in the window: all of them, newest first, topped up to three.
  let p = steamPlayingIds([g(1, 40), g(2, 3), g(3, 29), g(9, 1)], match, new Set(), NOW);
  assert.deepEqual(p.ids, [102, 103, 101], 'the last 30 days, newest first, topped up to 3 with the latest before; unmatched left out');
  assert.equal(p.fallback, true, 'a top-up was needed');
  p = steamPlayingIds([g(1, 40), g(2, 3), g(3, 29), g(4, 10), g(5, 20)], match, new Set(), NOW);
  assert.deepEqual(p.ids, [102, 104, 105, 103], 'three or more in the window: all of them, no top-up');
  assert.equal(p.fallback, false);
  // None in the window: the last three played, however long ago.
  p = steamPlayingIds([g(1, 45), g(2, 120), g(3, 60), g(4, 400), g(5, null), g(6, 50, 0)], match, new Set(), NOW);
  assert.deepEqual(p.ids, [101, 103, 102], 'fallback: the three most recently played');
  assert.equal(p.fallback, true);
  // A dismissed game is skipped before counting, so three still show.
  p = steamPlayingIds([g(1, 45), g(2, 120), g(3, 60), g(4, 400)], match, new Set([101]), NOW);
  assert.deepEqual(p.ids, [103, 102, 104]);
  // Played 0 minutes, or no real date: never "played".
  assert.deepEqual(steamPlayingIds([g(1, 2, 0), g(2, null)], match, new Set(), NOW).ids, []);

  // The plan.
  const mine = (id, status, appid) => ({ igdbId: id, name: `N${id}`, status, source: 'steam', steamAppId: appid });
  const hand = (id, status) => ({ igdbId: id, name: `N${id}`, status });
  const plan = planSteamImport({
    owned: [g(1, 2), g(2, 5), g(3, 90), g(4, null, 0), g(5, 100)],
    wishlist: [{ appid: 6 }, { appid: 7 }, { appid: 9 }, { appid: 4 }],
    match,
    list: {
      102: hand(102, 'want'),        // played recently: moves to Playing though it's the manager's
      103: mine(103, 'playing', 3),  // ours, played 90 days ago: stays, as the third (top-up)
      105: hand(105, 'playing'),     // the manager's, old: never touched
      107: hand(107, 'want'),        // wishlisted and already listed by hand: left alone
      108: mine(108, 'want', 8),     // ours, off the wishlist and not owned: leaves
      104: mine(104, 'want', 4),     // ours, still wishlisted: stays
    },
    dismissed: new Set([106]),
    now: NOW,
  });
  assert.deepEqual(plan.add, [{ igdbId: 101, status: 'playing', steamAppId: 1 }], 'played recently and unlisted: Playing; the dismissed wishlist game stays off');
  assert.deepEqual(plan.move, [102]);
  assert.deepEqual(plan.remove.sort(), [108]);
  assert.equal(plan.fallback, true);
  // A top-up game on the manager's Wishlist stays there (an old play doesn't overrule it); a recent one moves.
  const top = planSteamImport({ owned: [g(1, 2), g(2, 200)], wishlist: [], match, list: { 102: hand(102, 'want') }, dismissed: new Set(), now: NOW });
  assert.deepEqual([top.add.map((a) => a.igdbId), top.move], [[101], []]);
  // With three played in the window, an old import entry leaves.
  const full = planSteamImport({ owned: [g(1, 2), g(2, 5), g(4, 6), g(3, 90)], wishlist: [], match, list: { 103: mine(103, 'playing', 3) }, dismissed: new Set(), now: NOW });
  assert.deepEqual(full.remove, [103]);

  // Bought (owned, unplayed) after wishlisting: ours stays on Want to play.
  const bought = planSteamImport({ owned: [g(8, null, 0)], wishlist: [], match, list: { 108: mine(108, 'want', 8) }, dismissed: new Set(), now: NOW });
  assert.deepEqual(bought.remove, []);
  // Finished and Did not finish are the manager's: a fresh Steam play moves neither.
  const done = planSteamImport({ owned: [g(1, 1), g(2, 2)], wishlist: [{ appid: 1 }], match, list: { 101: hand(101, 'beaten'), 102: hand(102, 'dropped') }, dismissed: new Set(), now: NOW });
  assert.deepEqual([done.add, done.move, done.remove], [[], [], []]);
  // And they don't use up the fallback's three: the next most recent fills in.
  const refill = planSteamImport({ owned: [g(1, 40), g(2, 50), g(3, 60), g(4, 70)], wishlist: [], match, list: { 101: hand(101, 'beaten') }, dismissed: new Set(), now: NOW });
  assert.equal(refill.fallback, true);
  assert.deepEqual(refill.add.map((a) => a.igdbId), [102, 103, 104]);
  // Fallback: an old play moves only the import's own Want to play entries.
  const fb = planSteamImport({ owned: [g(1, 60), g(2, 70)], wishlist: [], match, list: { 101: hand(101, 'want'), 102: mine(102, 'want', 2) }, dismissed: new Set(), now: NOW });
  assert.equal(fb.fallback, true);
  assert.deepEqual(fb.move, [102]);
  // A wishlist game that is also being played goes to Playing once, not twice.
  const both = planSteamImport({ owned: [g(6, 1)], wishlist: [{ appid: 6 }], match, list: {}, dismissed: new Set(), now: NOW });
  assert.deepEqual(both.add, [{ igdbId: 106, status: 'playing', steamAppId: 6 }]);
  // Our Want to play game, now played: moved (and stays ours, so it can leave later).
  const started = planSteamImport({ owned: [g(6, 1)], wishlist: [{ appid: 6 }], match, list: { 106: mine(106, 'want', 6) }, dismissed: new Set(), now: NOW });
  assert.deepEqual([started.add, started.move, started.remove], [[], [106], []]);
  // A hand change sheds the import's marks, so the game is the manager's from then on.
  const handSet = listEntry(mine(106, 'want', 6), { status: 'playing', game: { igdbId: 106, name: 'N106', released: null, year: null, cover: null, url: null, platforms: [] } }, new Date(NOW));
  assert.ok(!('source' in handSet) && !('steamAppId' in handSet));
  const imp = importEntry({ igdbId: 5, name: 'X' }, 'want', 55, new Date(NOW));
  assert.deepEqual([imp.source, imp.steamAppId, imp.status, imp.added, imp.since], ['steam', 55, 'want', new Date(NOW).toISOString(), new Date(NOW).toISOString()]);

  // Matches: ask only about the unseen and stale misses.
  const mh = { 1: { igdbId: 101, at: '2026-01-01T00:00:00Z' }, 2: { igdbId: null, at: new Date(NOW - 2 * 86400000).toISOString() }, 3: { igdbId: null, at: new Date(NOW - 8 * 86400000).toISOString() } };
  assert.deepEqual(appIdsToMatch([1, 2, 3, 4, 4], mh, NOW), [3, 4], 'a hit never again; a miss after a week; the unseen now');

  // The library: play time by IGDB id; two app ids on one game add up; unmatched played games listed.
  const lib = libraryDoc([g(1, 5, 30), g(2, 9, 10), { appid: 11, name: 'Remaster', minutes: 20, lastPlayed: daysAgo(1) }, g(9, 3, 7), g(9, 3, 0)], new Map([...match, [11, 101]]), NOW);
  assert.deepEqual(lib.games[101], { appid: 1, minutes: 50, lastPlayed: daysAgo(1) });
  assert.deepEqual(lib.games[102], { appid: 2, minutes: 10, lastPlayed: daysAgo(9) });
  assert.deepEqual(lib.unmatched, [{ appid: 9, name: 'G9' }], 'only played ones');

  // Play time on the lists: copied in, never stored; none without a library.
  const listed = [{ igdbId: 101, name: 'A' }, { igdbId: 555, name: 'PS game' }];
  const withPlay = withSteamPlay(listed, lib);
  assert.deepEqual(withPlay[0].steam, { minutes: 50, lastPlayed: daysAgo(1) });
  assert.ok(!('steam' in withPlay[1]), 'a game Steam lacks gets nothing');
  assert.ok(!('steam' in listed[0]), 'the stored entry is not touched');
  assert.equal(withSteamPlay(listed, null), listed);
  assert.equal(withSteamPlay(listed, { games: 'junk' }), listed);
}

// ---- Steam import: reading Steam and matching on IGDB (fake hosts) ------------------
{
  const steamFake = (owned, wishlist, { status = 200 } = {}) => {
    const urls = [];
    const fn = async (url) => {
      urls.push(url);
      if (status !== 200) return new Response('{}', { status });
      if (url.includes('GetOwnedGames')) return new Response(JSON.stringify({ response: { game_count: owned.length, games: owned } }), { status: 200 });
      if (url.includes('GetWishlist')) return new Response(JSON.stringify({ response: { items: wishlist } }), { status: 200 });
      throw new Error(`unexpected ${url}`);
    };
    return { fn, urls };
  };
  const ok = steamFake([{ appid: 70, name: 'Half-Life', playtime_forever: 0, rtime_last_played: 0 }, { appid: 990080, name: 'Hogwarts Legacy', playtime_forever: 3324, rtime_last_played: 1738500000 }, { appid: 5, playtime_forever: 3, rtime_last_played: 86400 }], [{ appid: 39210, priority: 0, date_added: 1678000000 }]);
  const read = await readSteam({ key: 'K', steamId: '76561197960287930' }, ok.fn);
  assert.deepEqual(read.owned, [
    { appid: 70, name: 'Half-Life', minutes: 0, lastPlayed: null },
    { appid: 990080, name: 'Hogwarts Legacy', minutes: 3324, lastPlayed: 1738500000 },
    { appid: 5, name: null, minutes: 3, lastPlayed: null },
  ], "RUN 1's 1970 dates read as unknown");
  assert.deepEqual(read.wishlist, [{ appid: 39210, added: 1678000000 }]);
  assert.ok(ok.urls[0].includes('include_played_free_games=1') && ok.urls[0].includes('steamid=76561197960287930'));
  await assert.rejects(readSteam({ key: 'K', steamId: '76561197960287930' }, steamFake([], []).fn), (e) => /Game details to Public/.test(e.message) && /No list was changed/.test(e.message), 'an empty library is an error');
  await assert.rejects(readSteam({ key: 'SECRETKEY', steamId: '76561197960287930' }, steamFake([], [], { status: 403 }).fn), (e) => e.status === 503 && /STEAM_API_KEY/.test(e.message) && !e.message.includes('SECRETKEY'));
  await assert.rejects(readSteam({ key: 'SECRETKEY', steamId: '76561197960287930' }, steamFake([], [], { status: 500 }).fn), (e) => !e.message.includes('SECRETKEY'));

  forgetIgdbToken();
  const bodies = [];
  const igdbFake = async (url, init) => {
    if (url.startsWith('https://id.twitch.tv/')) return new Response(JSON.stringify({ access_token: 'tok', expires_in: 5000000 }), { status: 200 });
    bodies.push([url, init.body]);
    if (url.endsWith('/external_games')) return new Response(JSON.stringify([{ id: 1, game: 113112, uid: '1145360' }, { id: 2, game: 999, uid: '1145360' }, { id: 3, game: 7, uid: 'junk' }]), { status: 200 });
    return new Response(JSON.stringify([{ id: 113112, name: 'Hades', first_release_date: 1600300800, url: 'https://www.igdb.com/games/hades--1', platforms: [{ abbreviation: 'PC' }] }]), { status: 200 });
  };
  const cfg = { clientId: 'cid', clientSecret: 'shh' };
  const m = await steamMatches(cfg, [1145360, 1145360, 70, -1, 1.5], igdbFake);
  assert.deepEqual([...m], [[1145360, 113112]], 'the first answer for an app id wins; junk uids ignored');
  assert.equal(bodies[0][1], 'fields game, uid; where external_game_source = 1 & uid = ("1145360","70"); limit 500;', 'numbers only reach the query');
  const many = Array.from({ length: 1001 }, (_, i) => i + 1);
  bodies.length = 0;
  await steamMatches(cfg, many, igdbFake);
  assert.equal(bodies.length, 3, 'chunks of 500');
  bodies.length = 0;
  const det = await gamesByIds(cfg, [113112, 113112, 0], igdbFake);
  assert.ok(bodies[0][1].includes('where id = (113112); limit 500;'));
  assert.deepEqual(det.map((d) => [d.igdbId, d.name, d.year, d.platforms]), [[113112, 'Hades', 2020, ['PC']]]);
  forgetIgdbToken();
}

// ---- Steam import: the endpoint, against fake Upstash, Steam and IGDB ----------------
{
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_|TWITCH_|STEAM_|GAMETIME_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  process.env.KV_REST_API_URL = 'https://fake-upstash.test';
  process.env.KV_REST_API_TOKEN = 'tok';
  const good = createToken('test-secret');
  // A small Redis: strings and hashes, the commands store.mjs sends.
  const kv = new Map();
  const hash = (k) => { if (!kv.has(k)) kv.set(k, new Map()); return kv.get(k); };
  const run = ([cmd, key, ...args]) => {
    switch (cmd) {
      case 'GET': return kv.has(key) ? kv.get(key) : null;
      case 'SET': { if (args.includes('NX') && kv.has(key)) return null; kv.set(key, args[0]); return 'OK'; }
      case 'PTTL': return 60000;
      case 'DEL': return kv.delete(key) ? 1 : 0;
      case 'HGETALL': return kv.has(key) ? [...kv.get(key)].flat() : [];
      case 'HSET': { let n = 0; for (let i = 0; i < args.length; i += 2) { if (!hash(key).has(args[i])) n++; hash(key).set(args[i], args[i + 1]); } return n; }
      case 'HSETNX': { if (hash(key).has(args[0])) return 0; hash(key).set(args[0], args[1]); return 1; }
      case 'HDEL': return kv.has(key) && kv.get(key).delete(args[0]) ? 1 : 0;
      default: throw new Error(`fake redis: ${cmd}`);
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    assert.ok(u.startsWith('https://fake-upstash.test'), `only the store goes through global fetch: ${u}`);
    if (u.includes('/get/')) return new Response(JSON.stringify({ result: run(['GET', decodeURIComponent(u.split('/get/')[1])]) }), { status: 200 });
    const body = JSON.parse(init.body);
    if (u.endsWith('/pipeline')) return new Response(JSON.stringify(body.map((c) => ({ result: run(c) }))), { status: 200 });
    return new Response(JSON.stringify({ result: run(body) }), { status: 200 });
  };
  const hget = (k) => Object.fromEntries([...(kv.get(k) || new Map())].map(([f, v]) => [f, JSON.parse(v)]));
  const nowSec = Math.floor(Date.now() / 1000);
  let owned = [
    { appid: 1, name: 'Played lately', playtime_forever: 600, rtime_last_played: nowSec - 3 * 86400 },
    { appid: 2, name: 'Old', playtime_forever: 900, rtime_last_played: nowSec - 200 * 86400 },
    { appid: 3, name: 'Never played', playtime_forever: 0, rtime_last_played: 0 },
  ];
  let wishlist = [{ appid: 4, priority: 0, date_added: nowSec - 86400 }];
  let steamCalls = 0; let igdbCalls = 0; let failIgdb = false;
  const fake = async (url, init) => {
    if (url.startsWith('https://api.steampowered.com/')) {
      steamCalls++;
      if (url.includes('GetOwnedGames')) return new Response(JSON.stringify({ response: { games: owned } }), { status: 200 });
      return new Response(JSON.stringify({ response: { items: wishlist } }), { status: 200 });
    }
    if (url.startsWith('https://id.twitch.tv/')) return new Response(JSON.stringify({ access_token: 'tw', expires_in: 5000000 }), { status: 200 });
    igdbCalls++;
    if (failIgdb) return new Response('[]', { status: 500 });
    if (url.endsWith('/external_games')) {
      const uids = [...init.body.matchAll(/"(\d+)"/g)].map((x) => x[1]);
      return new Response(JSON.stringify(uids.filter((u) => u !== '3').map((u) => ({ game: 100 + Number(u), uid: u }))), { status: 200 });
    }
    const ids = init.body.match(/where id = \(([^)]*)\)/)[1].split(',').map(Number);
    return new Response(JSON.stringify(ids.map((id) => ({ id, name: `Game ${id}`, url: 'https://www.igdb.com/games/odd.slug' }))), { status: 200 });
  };
  async function call(body, token) {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method: 'POST', query: {}, body: { resource: 'gamesrefresh', ...body }, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, fake);
    return res;
  }
  try {
    forgetIgdbToken();
    assert.equal((await call({})).code, 401, 'no login, no schedule secret');
    assert.equal((await call({}, 'bogus')).code, 401);
    process.env.GAMETIME_CHECK_SECRET = 'cron-secret';
    assert.equal((await call({}, 'wrong-secret')).code, 401);
    assert.match((await call({}, 'cron-secret')).body.error, /TWITCH_CLIENT_ID/, 'the schedule gets in; IGDB is not configured yet');
    process.env.TWITCH_CLIENT_ID = 'cid';
    process.env.TWITCH_CLIENT_SECRET = 'sec';
    process.env.STEAM_API_KEY = 'K';
    process.env.STEAM_ID = 'not-an-id';
    const neither = await call({}, good);
    assert.equal(neither.code, 503, 'neither source configured: nothing runs');
    assert.match(neither.body.error, /Steam: .*STEAM_ID.* PlayStation: .*PSN_NPSSO/);
    process.env.STEAM_ID = '76561197960287930';
    assert.equal(steamCalls + igdbCalls, 0, 'nothing went out before the checks passed');
    assert.equal((await call({ action: 'status' }, good)).body.status.ok, false, 'the refused run is recorded');

    // A hand-placed game and a dismissed one already in the store.
    hash(GAMES_LIST_KEY).set('102', JSON.stringify({ igdbId: 102, name: 'Mine', status: 'want' }));
    hash(GAMES_DISMISSED_KEY).set('104', JSON.stringify({ at: 'x' }));
    const first = await call({}, 'cron-secret');
    assert.equal(first.code, 200, JSON.stringify(first.body));
    const list = hget(GAMES_LIST_KEY);
    assert.equal(list[101].status, 'playing', 'played lately: Playing');
    assert.equal(list[101].source, 'steam');
    assert.equal(list[101].steamAppId, 1);
    assert.equal(list[101].url, null, "an IGDB link the validator refuses costs the link, not the game");
    assert.equal(list[102].status, 'want', 'old, and the manager’s: untouched');
    assert.ok(!list[103] && !list[104], 'never played, and dismissed: not listed');
    assert.deepEqual(first.body.status.added, ['Game 101 (Playing)']);
    assert.equal(first.body.status.by, 'schedule');
    assert.equal(first.body.status.steam.matched, 3, 'app ids 1, 2 and 4 matched, 3 not');
    assert.equal(first.body.status.psn.ok, false, 'no PSN_NPSSO: PlayStation is frozen, Steam still runs');
    assert.match(first.body.status.psn.error, /PSN_NPSSO/);
    assert.ok(!('code' in first.body.status.psn), 'the internal HTTP code stays out of the status');
    assert.ok(!('games' in first.body), 'the schedule gets the outcome only: cron-job.org fails a large answer');
    const pub = await (async () => { const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; await handler({ method: 'GET', query: { resource: 'gameslist' }, body: {}, headers: {} }, res); return res; })();
    assert.equal(pub.code, 200);
    assert.deepEqual(pub.body.games.find((x) => x.igdbId === 102).steam, { minutes: 900, lastPlayed: nowSec - 200 * 86400 }, 'and so does the public read');
    assert.ok(!('steam' in hget(GAMES_LIST_KEY)[101]), 'play time is never stored on the entry');
    assert.deepEqual(hget(STEAM_MATCH_KEY)[3].igdbId, null, 'a miss is remembered');
    const lib = JSON.parse(kv.get(STEAM_LIBRARY_KEY));
    assert.deepEqual(Object.keys(lib.games).sort(), ['101', '102'], 'owned, matched games (never-played 3 is unmatched)');
    assert.ok(!kv.has(STEAM_LOCK_KEY), 'the lock is released');

    // Second run: nothing new to ask IGDB; the lately-played game ages out; a new wishlist game.
    igdbCalls = 0;
    owned = owned.map((x) => (x.appid === 1 ? { ...x, rtime_last_played: nowSec - 45 * 86400 } : x));
    wishlist = [{ appid: 5 }];
    const second = await call({}, good);
    assert.equal(second.code, 200, JSON.stringify(second.body));
    const l2 = hget(GAMES_LIST_KEY);
    assert.deepEqual(second.body.games.map((x) => x.igdbId).sort(), [101, 102, 105], 'the Admin button gets the whole list');
    assert.equal(second.body.games.find((x) => x.igdbId === 101).steam.minutes, 600, 'with play time');
    assert.equal(second.body.status.fallback, true, 'nothing in 30 days');
    assert.equal(l2[101].status, 'playing', 'the fallback keeps the last played on Playing');
    assert.equal(l2[105].status, 'want', 'wishlist: Want to play');
    assert.equal(l2[102].status, 'want', 'a fallback game the manager put on Want to play stays there');
    assert.deepEqual(second.body.status.moved, []);
    assert.equal(second.body.status.by, 'admin');
    assert.equal(igdbCalls, 2, 'one match query (app id 5 only) and one details query');

    // × on an imported game: off, and the next run leaves it off.
    const x = await (async () => { const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; await handler({ method: 'POST', query: {}, body: { resource: 'gameslist', action: 'remove', igdbId: 105 }, headers: { authorization: `Bearer ${good}` } }, res); return res; })();
    assert.equal(x.code, 200);
    assert.ok(hget(GAMES_DISMISSED_KEY)[105], '× is remembered');
    await call({}, good);
    assert.ok(!hget(GAMES_LIST_KEY)[105], 'a dismissed game stays off');
    // Adding it by hand clears the dismissal.
    const back = await (async () => { const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; await handler({ method: 'POST', query: {}, body: { resource: 'gameslist', action: 'set', status: 'want', game: { igdbId: 105, name: 'Game 105' } }, headers: { authorization: `Bearer ${good}` } }, res); return res; })();
    assert.equal(back.code, 200);
    assert.ok(!hget(GAMES_DISMISSED_KEY)[105]);
    assert.ok(!('source' in hget(GAMES_LIST_KEY)[105]), 'and it is the manager’s now');

    // A failure changes no list and is recorded.
    const before = JSON.stringify(hget(GAMES_LIST_KEY));
    wishlist = [{ appid: 6 }];
    failIgdb = true;
    const failed = await call({}, good);
    assert.equal(failed.code, 502);
    assert.equal(JSON.stringify(hget(GAMES_LIST_KEY)), before, 'no list write');
    const st = (await call({ action: 'status' }, good)).body.status;
    assert.equal(st.ok, false);
    assert.match(st.error, /IGDB/);
    failIgdb = false;
    // An empty library (private profile) is refused the same way.
    const keep = owned; owned = [];
    assert.equal((await call({}, good)).code, 502);
    assert.equal(JSON.stringify(hget(GAMES_LIST_KEY)), before);
    owned = keep;
    // One run at a time.
    kv.set(STEAM_LOCK_KEY, '1');
    assert.equal((await call({}, good)).code, 409);
    assert.ok(kv.has(STEAM_LOCK_KEY), "another run's lock is left alone");
    kv.delete(STEAM_LOCK_KEY);
    // Switched off on the Platforms card: nothing read, nothing changed, and said so.
    kv.set(GAMES_SETTINGS_KEY, JSON.stringify({ platforms: {}, steamImport: false, psnImport: false, epicImport: false }));
    steamCalls = 0; igdbCalls = 0;
    const listBefore = JSON.stringify(hget(GAMES_LIST_KEY));
    const off = await call({}, 'cron-secret');
    assert.equal(off.code, 200);
    assert.match(off.body.skipped, /switched off/);
    assert.equal(steamCalls + igdbCalls, 0, 'Steam and IGDB untouched');
    assert.equal(JSON.stringify(hget(GAMES_LIST_KEY)), listBefore, 'no list change');
    const offStatus = (await call({ action: 'status' }, good)).body.status;
    assert.deepEqual([offStatus.ok, offStatus.off, offStatus.by], [true, true, 'schedule']);
    kv.set(GAMES_SETTINGS_KEY, JSON.stringify({ steamImport: true }));
    assert.equal((await call({}, good)).code, 200, 'and back on, it runs');
    // Status is login-only: the schedule's secret runs an import instead.
    assert.equal((await call({ action: 'status' })).code, 401);
  } finally {
    forgetIgdbToken();
    globalThis.fetch = savedFetch;
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- PlayStation import: the pure parts (api/_lib/psnimport.mjs, planImport) ----------
{
  assert.equal(durationMinutes('PT169H6M32S'), 10147);
  assert.equal(durationMinutes('P1DT2H'), 1560);
  assert.equal(durationMinutes('PT0S'), 0);
  for (const bad of [null, '', 'P', 'PT', '169h', 'PT1H2X']) assert.equal(durationMinutes(bad), null, String(bad));

  const g = groupTitles([
    { titleId: 'PPSA01_00', name: 'Game PS5', concept: { id: 10 }, playDuration: 'PT2H', lastPlayedDateTime: '2026-12-10T00:00:00Z' },
    { titleId: 'CUSA01_00', name: 'Game PS4', concept: { id: 10 }, playDuration: 'PT1H', lastPlayedDateTime: '2025-01-01T00:00:00Z' },
    { titleId: 'CUSA02_00', name: 'No concept', playDuration: 'PT30M', lastPlayedDateTime: '2026-12-15T00:00:00Z' },
    { titleId: 'CUSA03_00', concept: { id: 11 }, playDuration: 'PT1H' },
    null,
  ]);
  assert.deepEqual(g, [
    { key: 't:CUSA02_00', conceptId: null, name: 'No concept', minutes: 30, lastPlayed: Date.parse('2026-12-15T00:00:00Z') / 1000 },
    { key: '10', conceptId: 10, name: 'Game PS5', minutes: 180, lastPlayed: Date.parse('2026-12-10T00:00:00Z') / 1000 },
  ], 'one game per concept, minutes added, the latest play and its name; nameless dropped; newest first');

  assert.equal(cleanName('Grounded PS4® & PS5®'), 'Grounded');
  assert.equal(cleanName('Hogwarts Legacy PS5 Version'), 'Hogwarts Legacy');
  assert.equal(cleanName('Ghost of Tsushima (PS4 & PS5)'), 'Ghost of Tsushima');
  assert.equal(cleanName('Call of Duty®: Modern Warfare® III'), 'Call of Duty: Modern Warfare III');
  assert.equal(cleanName('Marvel’s Spider-Man 2'), 'Marvel’s Spider-Man 2', 'a real title is left alone');

  const now = Date.parse('2026-12-18T00:00:00Z');
  const seen = { 1: { igdbId: 5, at: 'x' }, 2: { igdbId: null, at: '2026-12-17T00:00:00Z' }, 3: { igdbId: null, at: '2026-11-01T00:00:00Z' } };
  assert.deepEqual(keysToMatch(['1', '2', '3', '4'].map((key) => ({ key })), seen, now).map((x) => x.key), ['3', '4'], 'unseen, and a miss older than the retry');

  // Matching: concept ids in one query, then exact names for the misses, most played first, within the budget.
  const bodies = [];
  const igdbFake = async (url, init) => {
    if (url.startsWith('https://id.twitch.tv/')) return new Response(JSON.stringify({ access_token: 'tw', expires_in: 5000000 }), { status: 200 });
    bodies.push([url, init.body]);
    if (url.endsWith('/external_games')) return new Response(JSON.stringify([{ game: 900, uid: '100' }, { game: 901, uid: '999' }]), { status: 200 });
    if (init.body.includes('"Solo"')) return new Response(JSON.stringify([{ id: 700 }]), { status: 200 });
    if (init.body.includes('"Twins"')) return new Response(JSON.stringify([{ id: 701 }, { id: 702 }]), { status: 200 });
    return new Response('[]', { status: 200 });
  };
  const kvp = new Map();
  const cfgp = { clientId: 'cid', clientSecret: 'sec', store: { get: async (k) => kvp.get(k) ?? null, set: async (k, v) => { kvp.set(k, v); } } };
  forgetIgdbToken();
  const games = [
    { key: '100', conceptId: 100, name: 'By concept', minutes: 50 },
    { key: '101', conceptId: 101, name: 'Solo™', minutes: 40 },
    { key: '102', conceptId: 102, name: 'Twins', minutes: 30 },
    { key: 't:X', conceptId: null, name: 'Netflix', minutes: 20 },
    { key: '103', conceptId: 103, name: 'Over budget', minutes: 1 },
  ];
  const m = await psnMatches(cfgp, games, igdbFake, 3);
  assert.ok(bodies[0][1].includes(`external_game_source = ${PSN_STORE_SOURCE} & uid = ("100","101","102","103")`), 'concept ids only, one query');
  assert.deepEqual([...m.found].map(([k, v]) => [k, v.igdbId, v.by]), [['100', 900, 'concept'], ['101', 700, 'name']], 'a uid nobody asked for is ignored; one name answer matches, two do not');
  assert.ok(bodies.some(([, b]) => b.includes('where name ~ "Solo" & platforms = (')), 'the cleaned name, on PlayStation platforms');
  assert.deepEqual([...m.looked].sort(), ['101', '102', 't:X'], 'the budget: three name lookups; "Over budget" waits, unrecorded');
  assert.equal(NAME_LOOKUPS_PER_RUN, 15);
  forgetIgdbToken();

  const match = new Map([['100', 900], ['101', 700]]);
  const played = [
    { key: '100', name: 'A', minutes: 50, lastPlayed: 2000 },
    { key: '101', name: 'B', minutes: 0, lastPlayed: 3000 },
    { key: 't:X', name: 'Netflix', minutes: 99, lastPlayed: 4000 },
  ];
  assert.deepEqual(psnPlays(played, match), [{ igdbId: 900, lastPlayed: 2000, source: 'psn', ref: '100' }], 'matched and played only (apps never match)');
  const lib = psnLibraryDoc(played, match, 0);
  assert.deepEqual(lib.games, { 900: { key: '100', minutes: 50, lastPlayed: 2000 }, 700: { key: '101', minutes: 0, lastPlayed: 3000 } });
  assert.deepEqual(lib.unmatched, [{ key: 't:X', name: 'Netflix' }]);
  assert.deepEqual(withPsnPlay([{ igdbId: 900 }, { igdbId: 1 }], lib), [{ igdbId: 900, psn: { minutes: 50, lastPlayed: 2000 } }, { igdbId: 1 }]);

  // planImport across both platforms.
  const day = 86400;
  const nowS = Math.floor(now / 1000);
  const plays = [
    { igdbId: 1, lastPlayed: nowS - 40 * day, source: 'steam', ref: 11 },
    { igdbId: 2, lastPlayed: nowS - 3 * day, source: 'psn', ref: '22' },
    { igdbId: 3, lastPlayed: nowS - 50 * day, source: 'psn', ref: '33' },
    { igdbId: 3, lastPlayed: nowS - 5 * day, source: 'steam', ref: 33 },
  ];
  const list = {
    1: { igdbId: 1, name: 'Steam old', status: 'playing', source: 'steam' },
    4: { igdbId: 4, name: 'PS old', status: 'playing', source: 'psn' },
    5: { igdbId: 5, name: 'Mine', status: 'playing' },
  };
  const both = planImport({ plays, list, dismissed: new Set(), now });
  assert.deepEqual(both.add, [{ igdbId: 2, status: 'playing', source: 'psn', ref: '22' }, { igdbId: 3, status: 'playing', source: 'steam', ref: 33 }], 'played in 30 days on either; a game on both counts once, by its latest play');
  assert.deepEqual(both.remove.sort(), [4], 'PlayStation’s stale entry goes; Steam’s is the top-up to 3; the manager’s stays');
  assert.equal(both.fallback, true);
  const busy = planImport({ plays: [...plays, { igdbId: 9, lastPlayed: nowS - day, source: 'psn', ref: '99' }], list, dismissed: new Set(), now });
  assert.deepEqual(busy.remove.sort(), [1, 4], 'three played in the window: both sources’ stale entries go');
  assert.equal(busy.fallback, false);
  const psnDown = planImport({ plays: plays.filter((p) => p.source === 'steam'), list, dismissed: new Set(), frozen: new Set(['psn']), now });
  assert.deepEqual(psnDown.remove, [], 'PlayStation unread: its entries are left alone');
  // A paused game is the manager's: a play never moves it back to Playing,
  // and it isn't one of the fallback's three.
  const paused = planImport({ plays, list: { ...list, 2: { igdbId: 2, name: 'On a break', status: 'paused' } }, dismissed: new Set(), now });
  assert.ok(!paused.add.some((a) => a.igdbId === 2) && !paused.move.includes(2), 'played, but Paused stays Paused');
  assert.deepEqual(paused.add.map((a) => a.igdbId), [3], 'the others are still placed');
  const psnDownBusy = planImport({ plays: [...plays.filter((p) => p.source === 'steam'), { igdbId: 10, lastPlayed: nowS - day, source: 'steam', ref: 10 }, { igdbId: 12, lastPlayed: nowS - 2 * day, source: 'steam', ref: 12 }], list, dismissed: new Set(), frozen: new Set(['psn']), now });
  assert.deepEqual(psnDownBusy.remove, [1], 'only Steam’s own stale entry goes');
  const old = planImport({ plays: [
    { igdbId: 1, lastPlayed: nowS - 40 * day, source: 'steam', ref: 11 },
    { igdbId: 6, lastPlayed: nowS - 41 * day, source: 'psn', ref: '66' },
    { igdbId: 7, lastPlayed: nowS - 60 * day, source: 'psn', ref: '77' },
    { igdbId: 8, lastPlayed: nowS - 90 * day, source: 'steam', ref: 88 },
  ], list, dismissed: new Set(), now });
  assert.equal(old.fallback, true);
  assert.deepEqual(playingIds([
    { igdbId: 1, lastPlayed: nowS - 40 * day }, { igdbId: 6, lastPlayed: nowS - 41 * day }, { igdbId: 7, lastPlayed: nowS - 60 * day }, { igdbId: 8, lastPlayed: nowS - 90 * day },
  ], new Set(), now).ids, [1, 6, 7], 'the fallback’s three are the latest across both platforms');
  assert.deepEqual(old.add.map((a) => [a.igdbId, a.source]), [[6, 'psn'], [7, 'psn']]);
  assert.deepEqual(old.remove.sort(), [4], 'Steam’s fallback game stays; PlayStation’s old one goes');

  assert.deepEqual(importEntry({ igdbId: 9, name: 'N' }, 'playing', '22', new Date(0), 'psn'), { igdbId: 9, name: 'N', status: 'playing', added: '1970-01-01T00:00:00.000Z', since: '1970-01-01T00:00:00.000Z', source: 'psn', psnKey: '22' });
  assert.ok(!('psnKey' in listEntry({ igdbId: 9, source: 'psn', psnKey: '22', status: 'playing' }, { status: 'beaten', game: { igdbId: 9, name: 'N' } })), 'a hand change makes it the manager’s');
}

// ---- Library: the server's parts (api/_lib/gameslibrary.mjs) --------------------------
{
  const now = Date.parse('2026-12-19T00:00:00Z');
  const steamLib = { games: { 1: { minutes: 60, lastPlayed: 100 }, 2: { minutes: 0, lastPlayed: null } } };
  const psnLib = { games: { 2: { minutes: 600, lastPlayed: 300 }, 3: { minutes: 30, lastPlayed: 200 } } };
  const fresh = new Date(now - 86400000).toISOString();
  const old = new Date(now - (DETAILS_MAX_AGE_DAYS + 5) * 86400000).toISOString();
  const older = new Date(now - (DETAILS_MAX_AGE_DAYS + 9) * 86400000).toISOString();
  const details = { 1: { name: 'One', at: old }, 2: { name: 'Two', at: fresh }, 9: { name: 'Gone', at: older }, 4: { name: 'Four', at: older } };
  assert.deepEqual(detailIdsToFetch(steamLib, psnLib, details, now), [3, 1], 'missing first, then stale; only games in a library');
  assert.deepEqual(detailIdsToFetch(steamLib, psnLib, details, now, 1), [3], 'capped a run');
  assert.deepEqual(detailIdsToFetch(null, undefined, {}, now), []);
  assert.deepEqual(detailEntry({ igdbId: 5, name: 'N', released: '2020-01-02', year: 2020, cover: null, url: null, platforms: ['PC'], rating: 88, ratingCount: 12, gameType: 'x' }, new Date(now)),
    { igdbId: 5, name: 'N', released: '2020-01-02', year: 2020, cover: null, url: null, platforms: ['PC'], rating: 88, ratingCount: 12, at: new Date(now).toISOString() }, 'search-only fields dropped');
  const full = { 1: { igdbId: 1, name: 'One', rating: 90, at: 'x' }, 2: { igdbId: 2, name: 'Two', rating: null, at: 'x' } };
  const built = buildLibrary({ steamLib, psnLib, details: full, ratings: { 2: { rating: 8 }, 1: { rating: 99 } }, list: { 2: { status: 'beaten' } } });
  assert.equal(built.missing, 1, 'game 3 has no details yet');
  assert.deepEqual(built.games, [
    { igdbId: 1, name: 'One', rating: 90, steam: { minutes: 60, lastPlayed: 100 } },
    { igdbId: 2, name: 'Two', rating: null, steam: { minutes: 0, lastPlayed: null }, psn: { minutes: 600, lastPlayed: 300 }, myRating: 8, status: 'beaten' },
  ], 'each platform’s time, my rating (a bad one dropped), its list');
}

// ---- PlayStation import: the endpoint, against fake Upstash, Sony, Steam and IGDB ------
{
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_|TWITCH_|STEAM_|GAMETIME_|PSN_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  process.env.KV_REST_API_URL = 'https://fake-upstash.test';
  process.env.KV_REST_API_TOKEN = 'tok';
  process.env.TWITCH_CLIENT_ID = 'cid';
  process.env.TWITCH_CLIENT_SECRET = 'sec';
  process.env.STEAM_API_KEY = 'K';
  process.env.STEAM_ID = '76561197960287930';
  const NPSSO = 'npsso-secret-value-0123456789';
  process.env.PSN_NPSSO = NPSSO;
  const good = createToken('test-secret');
  const kv = new Map();
  const hash = (k) => { if (!kv.has(k)) kv.set(k, new Map()); return kv.get(k); };
  const run = ([cmd, key, ...args]) => {
    switch (cmd) {
      case 'GET': return kv.has(key) ? kv.get(key) : null;
      case 'SET': { if (args.includes('NX') && kv.has(key)) return null; kv.set(key, args[0]); return 'OK'; }
      case 'PTTL': return 60000;
      case 'DEL': return kv.delete(key) ? 1 : 0;
      case 'HGETALL': return kv.has(key) ? [...kv.get(key)].flat() : [];
      case 'HSET': { let n = 0; for (let i = 0; i < args.length; i += 2) { if (!hash(key).has(args[i])) n++; hash(key).set(args[i], args[i + 1]); } return n; }
      case 'HSETNX': { if (hash(key).has(args[0])) return 0; hash(key).set(args[0], args[1]); return 1; }
      case 'HDEL': return kv.has(key) && kv.get(key).delete(args[0]) ? 1 : 0;
      default: throw new Error(`fake redis: ${cmd}`);
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    assert.ok(u.startsWith('https://fake-upstash.test'), `only the store goes through global fetch: ${u}`);
    if (u.includes('/get/')) return new Response(JSON.stringify({ result: run(['GET', decodeURIComponent(u.split('/get/')[1])]) }), { status: 200 });
    const body = JSON.parse(init.body);
    if (u.endsWith('/pipeline')) return new Response(JSON.stringify(body.map((c) => ({ result: run(c) }))), { status: 200 });
    return new Response(JSON.stringify({ result: run(body) }), { status: 200 });
  };
  const hget = (k) => Object.fromEntries([...(kv.get(k) || new Map())].map(([f, v]) => [f, JSON.parse(v)]));
  const nowSec = Math.floor(Date.now() / 1000);
  const iso = (s) => new Date(s * 1000).toISOString();
  let titles = [
    { titleId: 'PPSA1_00', name: 'Recent PS5', concept: { id: 500 }, playDuration: 'PT10H', lastPlayedDateTime: iso(nowSec - 2 * 86400) },
    { titleId: 'CUSA2_00', name: 'Netflix', concept: { id: 501 }, playDuration: 'PT200H', lastPlayedDateTime: iso(nowSec - 86400) },
    { titleId: 'CUSA3_00', name: 'Old PS4', concept: { id: 502 }, playDuration: 'PT5H', lastPlayedDateTime: iso(nowSec - 300 * 86400) },
  ];
  let npssoGood = true;
  let sony = [];
  const fake = async (url, init = {}) => {
    if (url.startsWith('https://ca.account.sony.com/')) {
      sony.push(url.split('?')[0]);
      if (url.includes('/authorize')) {
        assert.equal(init.headers.Cookie, `npsso=${NPSSO}`);
        assert.equal(init.redirect, 'manual');
        return new Response(null, { status: 302, headers: { location: npssoGood ? 'com.scee.psxandroid.scecompcall://redirect/?code=v3.CODE&cid=x' : 'https://ca.account.sony.com/error' } });
      }
      assert.ok(init.body.includes('code=v3.CODE'));
      return new Response(JSON.stringify({ access_token: 'psn-access', refresh_token: 'psn-refresh', expires_in: 3599 }), { status: 200 });
    }
    if (url.startsWith('https://m.np.playstation.com/')) {
      sony.push(url.split('?')[0]);
      assert.equal(init.headers.Authorization, 'Bearer psn-access');
      assert.ok(!url.includes('categories'), 'no categories param (RUN 1: it reads the most)');
      return new Response(JSON.stringify({ titles, totalItemCount: titles.length, nextOffset: null }), { status: 200 });
    }
    if (url.startsWith('https://api.steampowered.com/')) {
      if (url.includes('GetOwnedGames')) return new Response(JSON.stringify({ response: { games: [{ appid: 7, name: 'Steam old', playtime_forever: 60, rtime_last_played: nowSec - 100 * 86400 }] } }), { status: 200 });
      return new Response(JSON.stringify({ response: { items: [] } }), { status: 200 });
    }
    if (url.startsWith('https://id.twitch.tv/')) return new Response(JSON.stringify({ access_token: 'tw', expires_in: 5000000 }), { status: 200 });
    if (url.endsWith('/external_games')) {
      if (init.body.includes(`external_game_source = ${PSN_STORE_SOURCE}`)) return new Response(JSON.stringify([{ game: 5000, uid: '500' }, { game: 5002, uid: '502' }]), { status: 200 });
      return new Response(JSON.stringify([{ game: 7000, uid: '7' }]), { status: 200 });
    }
    if (init.body.includes('where name ~')) return new Response('[]', { status: 200 });
    const ids = init.body.match(/where id = \(([^)]*)\)/)[1].split(',').map(Number);
    return new Response(JSON.stringify(ids.map((id) => ({ id, name: `Game ${id}` }))), { status: 200 });
  };
  async function call(body, token) {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method: 'POST', query: {}, body: { resource: 'gamesrefresh', ...body }, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, fake);
    return res;
  }
  try {
    forgetIgdbToken();
    const first = await call({}, good);
    assert.equal(first.code, 200, JSON.stringify(first.body));
    assert.deepEqual(sony, ['https://ca.account.sony.com/api/authz/v3/oauth/authorize', 'https://ca.account.sony.com/api/authz/v3/oauth/token', 'https://m.np.playstation.com/api/gamelist/v2/users/me/titles'], 'three Sony requests: sign in, one page');
    const list = hget(GAMES_LIST_KEY);
    assert.deepEqual(Object.keys(list).sort(), ['5000', '5002', '7000'], 'the recent PlayStation game, topped up to 3 with the old PS4 and Steam ones; Netflix never matched');
    assert.deepEqual([list[5000].status, list[5000].source, list[5000].psnKey], ['playing', 'psn', '500']);
    assert.deepEqual(first.body.status.psn, { ok: true, played: 3, matched: 2, waiting: 0 });
    assert.equal(first.body.status.steam.ok, true);
    assert.equal(first.body.status.fallback, true, 'one played in 30 days: topped up');
    assert.deepEqual(first.body.games.find((x) => x.igdbId === 5000).psn, { minutes: 600, lastPlayed: nowSec - 2 * 86400 }, 'the run answers with PlayStation play time');
    assert.equal(hget(PSN_MATCH_KEY)[501].igdbId, null, 'the app’s miss is remembered (it had its name turn)');
    assert.equal(hget(PSN_MATCH_KEY)[500].by, 'concept');
    assert.deepEqual(Object.keys(JSON.parse(kv.get(PSN_LIBRARY_KEY)).games).sort(), ['5000', '5002']);
    const pub = await (async () => { const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; await handler({ method: 'GET', query: { resource: 'gameslist' }, body: {}, headers: {} }, res); return res; })();
    assert.deepEqual(pub.body.games.find((x) => x.igdbId === 5000).psn, { minutes: 600, lastPlayed: nowSec - 2 * 86400 }, 'and so does the public read');
    // The import filled the Library's details, and the public Library reads them (no IGDB call).
    assert.deepEqual(Object.keys(hget(LIBRARY_DETAILS_KEY)).sort(), ['5000', '5002', '7000']);
    assert.deepEqual(first.body.status.library, { fetched: 3 });
    const libCall = async () => { const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } }; await handler({ method: 'GET', query: { resource: 'gameslibrary' }, body: {}, headers: {} }, res, async () => { throw new Error('the Library never calls out'); }); return res; };
    const lib = await libCall();
    assert.equal(lib.code, 200, JSON.stringify(lib.body));
    assert.equal(lib.body.missing, 0);
    const byIdL = Object.fromEntries(lib.body.games.map((x) => [x.igdbId, x]));
    assert.deepEqual(Object.keys(byIdL).sort(), ['5000', '5002', '7000'], 'both libraries');
    assert.equal(byIdL[5000].name, 'Game 5000');
    assert.deepEqual(byIdL[5000].psn, { minutes: 600, lastPlayed: nowSec - 2 * 86400 });
    assert.equal(byIdL[7000].steam.minutes, 60);
    assert.equal(byIdL[5000].status, 'playing', 'which list it is on');
    assert.ok(!('at' in byIdL[5000]), 'the cache stamp stays on the server');

    // An expired NPSSO: PlayStation is frozen (its entry stays), Steam still runs, and the status says what to do.
    npssoGood = false;
    const second = await call({}, 'cron-secret-unset');
    assert.equal(second.code, 401);
    const expiredRun = await call({}, good);
    assert.equal(expiredRun.code, 200, JSON.stringify(expiredRun.body));
    assert.equal(expiredRun.body.status.psn.ok, false);
    assert.match(expiredRun.body.status.psn.error, /expired/);
    assert.equal(hget(GAMES_LIST_KEY)[5000].status, 'playing', 'the PlayStation game stays while PlayStation can’t be read');
    assert.equal(expiredRun.body.status.steam.ok, true);
    // Nothing that signs in ever reaches the store or an answer.
    const everything = JSON.stringify([...kv]) + JSON.stringify(first.body) + JSON.stringify(expiredRun.body);
    for (const secret of [NPSSO, 'psn-access', 'psn-refresh', 'v3.CODE']) assert.ok(!everything.includes(secret), `${secret} is never stored or sent back`);

    // PlayStation switched off on the Platforms card: Sony isn't called, its entries stay.
    npssoGood = true;
    kv.set(GAMES_SETTINGS_KEY, JSON.stringify({ steamImport: true, psnImport: false }));
    sony = [];
    const off = await call({}, good);
    assert.equal(off.code, 200);
    assert.deepEqual(off.body.status.psn, { off: true });
    assert.deepEqual(sony, [], 'Sony untouched');
    assert.equal(hget(GAMES_LIST_KEY)[5000].status, 'playing');
  } finally {
    forgetIgdbToken();
    globalThis.fetch = savedFetch;
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- Platforms: settings (api/_lib/gamesettings.mjs) ---------------------------------
{
  assert.deepEqual(PLATFORM_CHOICES.map((c) => c.id), ['playstation', 'steam', 'epic', 'switch', 'xbox']);
  assert.ok(PLATFORM_CHOICES.find((c) => c.id === 'steam').igdb.includes('PC') && PLATFORM_CHOICES.find((c) => c.id === 'epic').igdb.includes('PC'), 'Steam and Epic both mean PC');
  assert.deepEqual(PLATFORM_CHOICES.filter((c) => c.import).map((c) => [c.id, c.import]), [['playstation', 'psnImport'], ['steam', 'steamImport'], ['epic', 'epicImport']], 'PlayStation, Steam and Epic have imports');
  // Every IGDB name a choice maps to is one platformName produces.
  const produced = new Set(['PS5', 'PS4', 'PS3', 'PS2', 'PS1', 'PSP', 'PSV', 'PSVR', 'PSVR2', 'Series X|S', 'XONE', 'X360', 'XBOX', 'Switch', 'Switch 2', 'PC'].map((a) => platformName({ abbreviation: a })));
  produced.add('Steam VR');
  for (const c of PLATFORM_CHOICES) for (const n of c.igdb) assert.ok(produced.has(n), `${c.id}: ${n} is a name the search produces`);

  const d = defaultSettings();
  assert.deepEqual(d, { platforms: { playstation: true, steam: true, epic: true, switch: true, xbox: true }, steamImport: true, psnImport: true, epicImport: true, updatedAt: null }, 'nothing saved: everything on, as before the card');
  assert.deepEqual(readSettings(null), d);
  assert.deepEqual(readSettings({ platforms: { xbox: false, wii: true, steam: 'no' }, steamImport: false, updatedAt: 'T' }), { platforms: { ...d.platforms, xbox: false }, steamImport: false, psnImport: true, epicImport: true, updatedAt: 'T' }, 'lenient: unknown dropped, bad fields default');
  const all = { playstation: true, steam: true, epic: false, switch: true, xbox: false };
  assert.deepEqual(validateSettings({ settings: { platforms: all, steamImport: false } }).value, { platforms: all, steamImport: false, psnImport: true, epicImport: true }, 'a page from before psnImport still saves; on');
  assert.deepEqual(validateSettings({ settings: { platforms: all, steamImport: true, psnImport: false, epicImport: false } }).value, { platforms: all, steamImport: true, psnImport: false, epicImport: false });
  assert.ok(validateSettings({ settings: { platforms: all, steamImport: true, epicImport: 1 } }).error);
  assert.ok(validateSettings({ settings: { platforms: all, steamImport: true, psnImport: 'no' } }).error);
  for (const bad of [undefined, {}, { settings: [] }, { settings: { platforms: all } }, { settings: { platforms: { ...all, wii: true }, steamImport: true } }, { settings: { platforms: { ...all, xbox: 1 }, steamImport: true } }, { settings: { platforms: { steam: true }, steamImport: true } }, { settings: { platforms: all, steamImport: 'yes' } }]) {
    assert.ok(validateSettings(bad).error, JSON.stringify(bad));
  }
}

// ---- Platforms: the endpoint ------------------------------------------------------------
{
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  process.env.KV_REST_API_URL = 'https://fake-upstash.test';
  process.env.KV_REST_API_TOKEN = 'tok';
  const good = createToken('test-secret');
  const kv = new Map();
  let calls = 0;
  globalThis.fetch = async (url, init = {}) => {
    calls++;
    const u = String(url);
    if (u.includes('/get/')) return new Response(JSON.stringify({ result: kv.get(decodeURIComponent(u.split('/get/')[1])) ?? null }), { status: 200 });
    const [cmd, key, val] = JSON.parse(init.body);
    assert.equal(cmd, 'SET'); assert.equal(key, GAMES_SETTINGS_KEY);
    kv.set(key, val);
    return new Response(JSON.stringify({ result: 'OK' }), { status: 200 });
  };
  async function call(method, { body, token } = {}) {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    await handler({ method, query: method === 'GET' ? { resource: 'gamessettings' } : {}, body: { resource: 'gamessettings', ...(body || {}) }, headers: token ? { authorization: `Bearer ${token}` } : {} }, res);
    return res;
  }
  try {
    const first = await call('GET');
    assert.equal(first.code, 200, 'GET is public');
    assert.deepEqual(first.body.settings, defaultSettings());
    assert.deepEqual(first.body.choices, PLATFORM_CHOICES, 'the choices ride along');
    const settings = { platforms: { playstation: true, steam: true, epic: false, switch: true, xbox: false }, steamImport: false };
    calls = 0;
    assert.equal((await call('POST', { body: { settings } })).code, 401, 'a save needs a login');
    assert.equal((await call('POST', { body: { settings: { ...settings, steamImport: 'off' } }, token: good })).code, 400);
    assert.equal(calls, 0, 'nothing reached the store before the checks passed');
    const saved = await call('POST', { body: { settings }, token: good });
    assert.equal(saved.code, 200);
    assert.deepEqual({ ...saved.body.settings, updatedAt: null }, { ...settings, psnImport: true, epicImport: true, updatedAt: null });
    assert.ok(saved.body.settings.updatedAt);
    assert.deepEqual((await call('GET')).body.settings, saved.body.settings, 'read back as saved');
  } finally {
    globalThis.fetch = savedFetch;
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- Platforms: the page's platform line, run in a vm --------------------------------------
{
  const { runInNewContext } = await import('node:vm');
  const m = html.match(/\t(function myPlatforms\([\s\S]*?\n\t\})/);
  assert.ok(m, 'myPlatforms');
  const ctx = { platformChoices: PLATFORM_CHOICES, gameSettings: null };
  runInNewContext(`${m[1]}\nthis.myPlatforms = myPlatforms;`, ctx);
  const sp = ['PS3', 'PS4', 'PC', 'Xbox 360', 'Xbox One', 'Switch'];
  assert.deepEqual(ctx.myPlatforms(sp), sp, 'no settings: the full line');
  ctx.gameSettings = { ...defaultSettings() };
  assert.deepEqual(ctx.myPlatforms(sp), sp, 'nothing saved yet: the full line');
  ctx.gameSettings = { platforms: { playstation: true, steam: true, epic: false, switch: true, xbox: false }, steamImport: true, updatedAt: 'T' };
  assert.deepEqual(ctx.myPlatforms(sp), ['PS3', 'PS4', 'PC', 'Switch'], 'saved: only mine');
  assert.deepEqual(ctx.myPlatforms(['Mac', 'iOS']), ['Mac', 'iOS'], 'none of mine: the full line, never empty');
  ctx.gameSettings = { platforms: { playstation: false, steam: false, epic: true, switch: false, xbox: false }, steamImport: true, updatedAt: 'T' };
  assert.deepEqual(ctx.myPlatforms(sp), ['PC'], 'Epic alone still means PC');
  ctx.gameSettings = { platforms: { playstation: false, steam: false, epic: false, switch: false, xbox: false }, steamImport: true, updatedAt: 'T' };
  assert.deepEqual(ctx.myPlatforms(sp), sp, 'none ticked: the full line');
  assert.ok(html.includes("const facts = [g.year || 'Unreleased', myPlatforms(g.platforms).join(', ')]"), 'every row uses it (search and lists)');
  assert.ok(/function adminView\(\) \{[\s\S]*?buildPlatformsCard\(\)[\s\S]*?\n\t\}/.test(html), 'the Admin tab has the Platforms card');
  assert.ok(html.includes("fetch(`${API_URL}?resource=gamessettings`, { cache: 'no-store' })"), 'settings read without a login');
}

// ---- Steam import: the page -------------------------------------------------------
{
  assert.ok(/function adminView\(\) \{[\s\S]*?buildSteamCard\(\)[\s\S]*?\n\t\}/.test(html), 'the Admin tab has the Imports card');
  assert.ok(html.includes("JSON.stringify({ resource: 'gamesrefresh', ...body })"), 'which posts gamesrefresh');
  assert.ok(html.includes("timeZone: 'America/Chicago'"), 'times in Central, as myTV');
}

// ---- Play time and long lists: the page's own functions, run in a vm ----------------
{
  const { runInNewContext } = await import('node:vm');
  const pick = (name) => { const m = html.match(new RegExp(`\\t(function ${name}\\([\\s\\S]*?\\n\\t\\})`)); assert.ok(m, name); return m[1]; };
  const ctx = {};
  runInNewContext(`${pick('ctYear')}\n${pick('shortDay')}\n${pick('playHours')}\n${pick('playText')}\nthis.playHours = playHours; this.steamPlayText = (st) => playText({ steam: st }); this.playText = playText; this.shortDay = shortDay;`, ctx);
  assert.equal(ctx.playHours(6), '6m');
  assert.equal(ctx.playHours(60), '1h');
  assert.equal(ctx.playHours(165), '2.8h');
  assert.equal(ctx.playHours(3324), '55h');
  assert.equal(ctx.steamPlayText(null), '');
  assert.equal(ctx.steamPlayText({ minutes: 0, lastPlayed: 1738500000 }), '', 'never played: nothing');
  assert.equal(ctx.steamPlayText({ minutes: 3324, lastPlayed: null }), '55h on Steam');
  assert.equal(ctx.steamPlayText({ minutes: 3324, lastPlayed: Date.parse('2025-02-02T18:00:00Z') / 1000 }), '55h on Steam · played Feb 2, 2025', 'another year shows the year');
  const thisYear = new Date().toLocaleString('en-US', { timeZone: 'America/Chicago', year: 'numeric' });
  const t = Date.parse(`${thisYear}-03-04T18:00:00Z`) / 1000;
  assert.equal(ctx.steamPlayText({ minutes: 90, lastPlayed: t }), '1.5h on Steam · played Mar 4', 'this year leaves it out');
  // Central, not UTC: 03:00 UTC on the 5th is still the 4th in Chicago.
  assert.equal(ctx.steamPlayText({ minutes: 90, lastPlayed: Date.parse('2025-03-05T03:00:00Z') / 1000 }), '1.5h on Steam · played Mar 4, 2025');
  assert.ok(html.includes("if (status === 'playing') return rows.sort((a, b) => playedAt(b) - playedAt(a)"), 'Playing: last played first');
  // Both platforms: each one's hours, then the latest play on either.
  assert.equal(ctx.playText({ steam: { minutes: 408, lastPlayed: Date.parse('2025-11-02T18:00:00Z') / 1000 }, psn: { minutes: 720, lastPlayed: Date.parse('2025-12-03T18:00:00Z') / 1000 } }), '6.8h on Steam · 12h on PlayStation · played Dec 3, 2025');
  assert.equal(ctx.playText({ psn: { minutes: 10146, lastPlayed: null } }), '169h on PlayStation');
  assert.equal(ctx.playText({ steam: { minutes: 0, lastPlayed: 5 }, psn: { minutes: 0 } }), '');
  {
    const pc = {};
    runInNewContext(`${html.match(/\t(const playedAt = \(g\) => \{[\s\S]*?\n\t\};)/)[1]}\nthis.playedAt = playedAt;`, pc);
    assert.equal(pc.playedAt({ steam: { lastPlayed: 100 }, psn: { lastPlayed: 200 }, since: '2020-01-01' }), 200000, 'the later of the two');
    assert.equal(pc.playedAt({ since: '2020-01-01T00:00:00Z' }), Date.parse('2020-01-01T00:00:00Z'), 'no play: when it was listed');
  }
  assert.equal(ctx.shortDay(Date.parse('2024-12-18T03:00:00Z')), 'Dec 17, 2024', 'Central, with another year');

  // Playing, Paused, Finished and Did not finish: the moves each list allows, and the totals.
  const la = html.match(/\t(function listActions\([\s\S]*?\n\t\})/)[1];
  const buttonsFor = (status) => {
    const made = [];
    const c = { isLoggedIn: () => true, listBusy: new Set(), LIST_LABEL: { want: 'Wishlist', playing: 'Playing', paused: 'Paused', beaten: 'Finished', dropped: 'Did not finish' }, window: {},
      gameBtn: (text) => { made.push(text); return {}; }, el: (tag, a) => { made.push(a.text || a.class.split(' ')[1]); return { addEventListener() {} }; }, setListed() {}, removeListed() {} };
    runInNewContext(`${la}\nlistActions({ igdbId: 1, name: 'X', status: '${status}' });`, c);
    return made;
  };
  assert.deepEqual(buttonsFor('playing'), ['pause', '✓', 'stop'], 'Playing: ‖ pauses, ✓ and ■ move it, no remove');
  assert.deepEqual(buttonsFor('paused'), ['▶\uFE0E', '✓', 'stop'], 'Paused: ▶ resumes, ✓ and ■ as Playing');
  assert.deepEqual(buttonsFor('beaten'), ['↺', 'stop'], 'Finished: ↺ plays again, ■ moves to Did not finish');
  assert.deepEqual(buttonsFor('dropped'), ['▶\uFE0E', 'pause', '✓', '−'], 'Did not finish: ▶ (resume), ‖ (pause), ✓ (finished after all) and the remove −');
  // Finished's row: ■ moves it to Did not finish at the last play; Wishlist's tile − takes it off.
  {
    const tile = (g) => {
      const made = [];
      const c = { isLoggedIn: () => true, listBusy: new Set(), LIST_LABEL: { want: 'Wishlist', beaten: 'Finished' },
        el: (tag, a) => { const b = { text: a.text || a.class.split(' ')[1], title: a.title, addEventListener(_, f) { b.click = f; } }; made.push(b); return b; },
        setListed: (...a) => { c.sent = ['set', ...a.slice(1)]; }, removeListed: () => { c.sent = ['remove']; } };
      runInNewContext(`${la}\nlistActions(${JSON.stringify(g)}, ${g.status === 'want'});`, c);
      return { made, c };
    };
    let t = tile({ igdbId: 1, name: 'X', status: 'beaten', psn: { lastPlayed: 1761400000 }, steam: { lastPlayed: 1700000000 } });
    assert.deepEqual(t.made.map((b) => b.text), ['↺', 'stop']);
    t.made[1].click();
    assert.deepEqual(t.c.sent, ['set', 'dropped', new Date(1761400000 * 1000).toISOString()], 'Finished ■ moves, dated the last play');
    t = tile({ igdbId: 1, name: 'X', status: 'beaten' });
    t.made[1].click();
    assert.deepEqual(t.c.sent, ['set', 'dropped', null], 'never played: dated now');
    t = tile({ igdbId: 1, name: 'X', status: 'want' });
    t.made[1].click();
    assert.deepEqual(t.c.sent, ['remove'], 'Wishlist − still takes it off');
    // A Playing row: ✓ and ■ move it, dated the last play (null = now).
    const row = (g) => {
      const made = [];
      const c = { isLoggedIn: () => true, listBusy: new Set(), LIST_LABEL: {},
        el: (tag, a) => { const b = { text: a.text || a.class.split(' ')[1], addEventListener(_, f) { b.click = f; } }; made.push(b); return b; },
        gameBtn: (text) => { made.push({ text }); return {}; },
        setListed: (...a) => { c.sent = a.slice(1); }, removeListed: () => { c.sent = ['remove']; } };
      runInNewContext(`${la}\nlistActions(${JSON.stringify(g)}, false);`, c);
      return { made, c };
    };
    const p = row({ igdbId: 2, name: 'Y', status: 'playing', steam: { lastPlayed: 1761400000 } });
    p.made[0].click();
    assert.deepEqual(p.c.sent, ['paused'], 'Playing ‖: Paused, dated now');
    p.made[1].click();
    assert.deepEqual(p.c.sent, ['beaten', new Date(1761400000 * 1000).toISOString()], 'Playing ✓: Finished at the last play');
    p.made[2].click();
    assert.deepEqual(p.c.sent, ['dropped', new Date(1761400000 * 1000).toISOString()], 'Playing ■: Did not finish at the last play');
    const pz = row({ igdbId: 3, name: 'Z', status: 'paused', psn: { lastPlayed: 1761400000 } });
    pz.made[0].click();
    assert.deepEqual(pz.c.sent, ['playing'], 'Paused ▶: back to Playing');
    pz.made[1].click();
    assert.deepEqual(pz.c.sent, ['beaten', new Date(1761400000 * 1000).toISOString()], 'Paused ✓: Finished at the last play');
    pz.made[2].click();
    assert.deepEqual(pz.c.sent, ['dropped', new Date(1761400000 * 1000).toISOString()], 'Paused ■: Did not finish at the last play');
    // Did not finish: ▶ back to Playing; − removes only once confirmed.
    for (const yes of [false, true]) {
      const d = (() => {
        const made = [];
        const c = { isLoggedIn: () => true, listBusy: new Set(), LIST_LABEL: {}, window: { confirm: (m) => { c.asked = m; return yes; } },
          el: (tag, a) => { const b = { text: a.text || a.class.split(' ')[1], addEventListener(_, f) { b.click = f; } }; made.push(b); return b; },
          setListed: (...a) => { c.sent = a.slice(1); }, removeListed: () => { c.sent = ['remove']; } };
        runInNewContext(`${la}\nlistActions({ igdbId: 4, name: 'W', status: 'dropped' }, false);`, c);
        return { made, c };
      })();
      d.made[0].click();
      assert.deepEqual(d.c.sent, ['playing'], '▶ resumes');
      d.made[1].click();
      assert.deepEqual(d.c.sent, ['paused'], '‖ pauses, dated now');
      d.c.sent = null;
      d.made[3].click();
      assert.ok(/Permanently remove W from all lists/.test(d.c.asked), 'asks first');
      assert.deepEqual(d.c.sent, yes ? ['remove'] : null, yes ? 'confirmed: removed' : 'cancelled: nothing sent');
    }
    // Did not finish's ✓: Finished, dated the last play, else the day it was given up on.
    {
      const dnf = (g) => {
        const c = { isLoggedIn: () => true, listBusy: new Set(), LIST_LABEL: {}, window: { confirm: () => true }, made: [],
          el: (tag, a) => { const b = { text: a.text || a.class.split(' ')[1], addEventListener(_, f) { b.click = f; } }; c.made.push(b); return b; },
          setListed: (...a) => { c.sent = a.slice(1); }, removeListed() {} };
        runInNewContext(`${la}\nlistActions(${JSON.stringify(g)}, false);`, c);
        c.made[2].click();
        return c.sent;
      };
      assert.deepEqual(dnf({ igdbId: 5, name: 'V', status: 'dropped', since: '2026-01-02T00:00:00.000Z', psn: { lastPlayed: 1761400000 } }), ['beaten', new Date(1761400000 * 1000).toISOString()], 'the last play');
      assert.deepEqual(dnf({ igdbId: 5, name: 'V', status: 'dropped', since: '2026-01-02T00:00:00.000Z' }), ['beaten', '2026-01-02T00:00:00.000Z'], 'no play: the day it went on Did not finish');
      assert.deepEqual(dnf({ igdbId: 5, name: 'V', status: 'dropped' }), ['beaten', null], 'neither: now');
    }
    // Wishlist tiles from the Steam import link to the Steam store page.
    {
      const sl = html.match(/\t(function steamLink\([\s\S]*?\n\t\})/)[1];
      const link = (g, logged = true) => { const c = { isLoggedIn: () => logged, el: (tag, a) => ({ tag, ...a }) }; runInNewContext(`${sl}\nthis.out = steamLink(${JSON.stringify(g)});`, c); return c.out; };
      assert.equal(link({ steamAppId: 1145360 }).href, 'https://store.steampowered.com/app/1145360/');
      assert.equal(link({ steamAppId: 1145360 }, false), null, 'logged out: none');
      assert.equal(link({ name: 'hand-added' }), null, 'no Steam app id: none');
      assert.equal(link({ steamAppId: '1/../x' }), null, 'only a whole number');
    }
    const q = row({ igdbId: 3, name: 'Z', status: 'playing' });
    q.made[1].click();
    assert.deepEqual(q.c.sent, ['beaten', null], 'never played: now');
  }
  // The Library's ▶ and ✓: hidden where the game already is; ✓ sends the last play.
  {
    const lib = html.match(/\t(function libraryActions\([\s\S]*?\n\t\})/)[1];
    const run = (g, on, logged = true) => {
      const made = [];
      const c = { isLoggedIn: () => logged, games: [], listBusy: new Set(), shortDay: () => 'Oct 25',
        lastPlayOf: (x) => Math.max(0, (x.steam && x.steam.lastPlayed) || 0, (x.psn && x.psn.lastPlayed) || 0),
        el: (tag, a) => { const b = { text: a.text || a.class.split(' ')[1], title: a.title, addEventListener(_, f) { b.click = f; } }; made.push(b); return b; },
        setListed: (...a) => { c.sent = a; } };
      runInNewContext(`${lib}\nthis.out = libraryActions(${JSON.stringify(g)}, ${JSON.stringify(on)});`, c);
      return { made, c };
    };
    const g = { igdbId: 5, name: 'X', steam: { lastPlayed: 1700000000 }, psn: { lastPlayed: 1761400000 } };
    let r = run(g, null);
    assert.deepEqual(r.made.map((b) => b.text), ['▶\uFE0E', 'pause', '✓', 'stop'], 'on no list: all four');
    r.made[1].click();
    assert.deepEqual(r.c.sent.slice(1), ['paused'], '‖ puts it on Paused, dated now');
    r.made[2].click();
    assert.deepEqual(r.c.sent.slice(1), ['beaten', new Date(1761400000 * 1000).toISOString()], 'finished at the later last play');
    r.made[0].click();
    assert.deepEqual(r.c.sent.slice(1), ['playing']);
    r.made[3].click();
    assert.deepEqual(r.c.sent.slice(1), ['dropped', new Date(1761400000 * 1000).toISOString()], '■ moves to Did not finish at the last play, never removes');
    for (const status of ['playing', 'paused', 'beaten', 'dropped']) assert.deepEqual(run(g, { status }).made, [], `already on ${status}: no buttons`);
    assert.deepEqual(run(g, { status: 'want' }).made.map((b) => b.text), ['▶\uFE0E', 'pause', '✓', 'stop'], 'on Wishlist: all four');
    r = run({ igdbId: 6, name: 'Y' }, null);
    r.made[2].click();
    assert.equal(r.c.sent[2], null, 'never played: no since, so now');
    assert.equal(run(g, null, false).made.length, 0, 'logged out: none');
  }
  for (const id of ['beaten-list', 'dropped-list', 'stat-beaten', 'stat-beaten-year']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes("g.status === 'beaten' && Date.parse(g.since) && ctYear(new Date(Date.parse(g.since))) === thisYear"), 'Finished this year counts by the Central year it was finished');
  assert.ok(!html.includes('Show all'), 'no Show all: myTV’s pager and strips instead');
}

// ---- Discover: IGDB's lists, the platform filter, the cache ---------------------------
{
  // The platform ids: every choice has some; Steam and Epic are both PC.
  for (const c of PLATFORM_CHOICES) assert.ok(c.ids.length && c.ids.every(Number.isSafeInteger), `${c.id} has IGDB ids`);
  const allIds = [...new Set(PLATFORM_CHOICES.flatMap((c) => c.ids))].sort((a, b) => a - b);
  assert.deepEqual(chosenPlatformIds(defaultSettings()), allIds, 'nothing saved: every platform');
  const noXbox = chosenPlatformIds({ platforms: { playstation: true, steam: true, epic: true, switch: true, xbox: false } });
  assert.deepEqual(noXbox, [6, 8, 9, 38, 48, 130, 165, 167, 390, 508], 'Xbox off: its four ids gone, PC once');
  assert.deepEqual(chosenPlatformIds({ platforms: { playstation: false, steam: false, epic: false, switch: false, xbox: false } }), allIds, 'none ticked counts as all');
  assert.deepEqual(chosenPlatformIds({ platforms: { epic: true } }), [6], 'Epic alone is PC');

  const aq = anticipatedQuery([48, 6, 6, -1, 1.5], 1800000000.7);
  assert.ok(aq.includes('where first_release_date > 1800000000 & hypes > 0 & platforms = (48,6) & themes != (42); sort hypes desc; limit 100;'), aq);
  assert.ok(anticipatedQuery([], 1).includes('hypes > 0 & themes != (42);'), 'no platforms: no platform filter, still no erotic theme');
  assert.equal(EROTIC_THEME, 42);
  assert.ok(popularEnough({ total_rating_count: 20 }) && popularEnough({ hypes: 25 }) && !popularEnough({ total_rating_count: 19, hypes: 24 }) && !popularEnough({}), 'popular needs 20 ratings or 25 hypes');
  await assert.rejects(igdbQuery({ clientId: 'c', clientSecret: 's' }, '../games', 'x', async () => { throw new Error('no call'); }), /Bad IGDB endpoint/);

  // Against a fake Twitch and IGDB.
  forgetIgdbToken();
  const bodies = [];
  let fail = {};
  const fake = async (url, init) => {
    if (url.startsWith('https://id.twitch.tv/')) return new Response(JSON.stringify({ access_token: 'tw', expires_in: 5000000 }), { status: 200 });
    const endpoint = url.split('/v4/')[1];
    bodies.push([endpoint, init.body]);
    if (fail[endpoint]) return new Response('[]', { status: 500 });
    const hit = (id, extra = {}) => ({ id, name: `G${id}`, url: `https://www.igdb.com/games/g${id}`, first_release_date: 1900000000, cover: { image_id: `c${id}` }, platforms: [{ abbreviation: 'PS5' }], ...extra });
    if (endpoint === 'popularity_primitives') return new Response(JSON.stringify([{ game_id: 3, value: 9 }, { game_id: 1, value: 8 }, { game_id: 2, value: 7 }, { game_id: 4, value: 6 }, { game_id: 5, value: 5 }, { game_id: 3, value: 1 }]), { status: 200 });
    if (init.body.includes('where id = (')) {
      // IGDB answers in its own order; 5 isn't on the platforms (left out by the query).
      return new Response(JSON.stringify([hit(1, { total_rating_count: 500 }), hit(2, { total_rating_count: 3 }), hit(3, { hypes: 40 }), hit(4, { total_rating_count: 90, game_type: { type: 'Pack / Addon' } })]), { status: 200 });
    }
    return new Response(JSON.stringify([hit(10, { hypes: 300 }), hit(11, { hypes: 200, game_type: { type: 'DLC' } }), hit(12, { hypes: 100 })]), { status: 200 });
  };
  const cfg = { clientId: 'cid', clientSecret: 'sec' };
  const ant = await anticipatedGames(cfg, [167], 1800000000, fake);
  assert.deepEqual(ant.map((g) => g.igdbId), [10, 12], 'IGDB order kept, add-ons dropped');
  assert.equal(ant[0].cover, 'https://images.igdb.com/igdb/image/upload/t_cover_big/c10.jpg', 'shaped as a search hit, so + can store it');
  bodies.length = 0;
  const pop = await popularGames(cfg, [167, 6], fake);
  assert.equal(bodies[0][0], 'popularity_primitives');
  assert.equal(bodies[0][1], `fields game_id, value; where popularity_type = ${POPULAR_TYPE}; sort value desc; limit 500;`);
  assert.equal(POPULAR_TYPE, 1, 'Visits');
  assert.ok(bodies[1][1].includes('where id = (3,1,2,4,5) & platforms = (167,6) & themes != (42); limit 500;'), bodies[1][1]);
  assert.deepEqual(pop.map((g) => g.igdbId), [3, 1], 'popularity order, not IGDB’s; too few ratings and add-ons dropped');
  assert.equal(DISCOVER_SHOW, 50);

  // The cache document.
  const key = discoverKey([6, 167]);
  assert.equal(key, 'p:6,167');
  const now = Date.parse('2026-12-18T12:00:00Z');
  const doc = { key, at: new Date(now - 3600e3).toISOString(), anticipated: [], popular: null };
  assert.ok(discoverFresh(doc, key, now));
  assert.ok(!discoverFresh(doc, 'p:6', now), 'other platforms: rebuild');
  assert.ok(!discoverFresh({ ...doc, at: new Date(now - DISCOVER_MAX_AGE_MS - 1).toISOString() }, key, now), 'older than six hours: rebuild');
  assert.ok(!discoverFresh({ key, at: doc.at, anticipated: null, popular: null }, key, now), 'no list at all: rebuild');
  assert.ok(!discoverFresh(null, key, now));
  fail = { popularity_primitives: true };
  const half = await buildDiscover(cfg, [6, 167], fake, now);
  assert.deepEqual(half.anticipated.map((g) => g.igdbId), [10, 12]);
  assert.equal(half.popular, null, 'one list failing leaves the other');
  assert.match(half.errors.popular, /IGDB answered/);
  assert.equal(half.key, key); assert.equal(half.at, new Date(now).toISOString());
  fail = { popularity_primitives: true, games: true };
  await assert.rejects(buildDiscover(cfg, [6], fake, now), /IGDB answered/, 'both failing throws, so the old document is served');
  forgetIgdbToken();

  assert.deepEqual(ignoredIds({ 12: {}, x: {}, 0: {}, 7: {} }), [7, 12]);
  assert.deepEqual(validateDiscoverWrite({ action: 'ignore', igdbId: 5 }).value, { action: 'ignore', igdbId: 5 });
  for (const bad of [null, {}, { action: 'ignore' }, { action: 'ignore', igdbId: '5' }, { action: 'ignore', igdbId: -1 }, { action: 'hide', igdbId: 5 }]) assert.ok(validateDiscoverWrite(bad).error, JSON.stringify(bad));
}

// ---- Discover: the endpoint, against fake Upstash and IGDB -----------------------------
{
  const savedEnv = { ...process.env };
  const savedFetch = globalThis.fetch;
  for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_|TWITCH_)/.test(k)) delete process.env[k];
  process.env.SESSION_SECRET = 'test-secret';
  process.env.KV_REST_API_URL = 'https://fake-upstash.test';
  process.env.KV_REST_API_TOKEN = 'tok';
  const good = createToken('test-secret');
  const kv = new Map();
  const hash = (k) => { if (!kv.has(k)) kv.set(k, new Map()); return kv.get(k); };
  const run = ([cmd, key, ...args]) => {
    switch (cmd) {
      case 'GET': return kv.has(key) ? kv.get(key) : null;
      case 'SET': kv.set(key, args[0]); return 'OK';
      case 'HGETALL': return kv.has(key) ? [...kv.get(key)].flat() : [];
      case 'HSET': hash(key).set(args[0], args[1]); return 1;
      case 'HDEL': return kv.has(key) && kv.get(key).delete(args[0]) ? 1 : 0;
      default: throw new Error(`fake redis: ${cmd}`);
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    assert.ok(u.startsWith('https://fake-upstash.test'), `only the store goes through global fetch: ${u}`);
    if (u.includes('/get/')) return new Response(JSON.stringify({ result: run(['GET', decodeURIComponent(u.split('/get/')[1])]) }), { status: 200 });
    const body = JSON.parse(init.body);
    if (u.endsWith('/pipeline')) return new Response(JSON.stringify(body.map((c) => ({ result: run(c) }))), { status: 200 });
    return new Response(JSON.stringify({ result: run(body) }), { status: 200 });
  };
  let igdbCalls = 0; let igdbDown = false; const queries = [];
  const fake = async (url, init) => {
    if (url.startsWith('https://id.twitch.tv/')) return new Response(JSON.stringify({ access_token: 'tw', expires_in: 5000000 }), { status: 200 });
    igdbCalls++;
    queries.push(init.body);
    if (igdbDown) return new Response('[]', { status: 500 });
    if (url.endsWith('/popularity_primitives')) return new Response(JSON.stringify([{ game_id: 1, value: 2 }]), { status: 200 });
    return new Response(JSON.stringify([{ id: 1, name: 'One', total_rating_count: 50, url: 'https://www.igdb.com/games/one' }]), { status: 200 });
  };
  async function call(method, body, token) {
    const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
    await handler({ method, query: method === 'GET' ? { resource: 'gamesdiscover' } : {}, body: { resource: 'gamesdiscover', ...(body || {}) }, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, fake);
    return res;
  }
  try {
    forgetIgdbToken();
    const none = await call('GET');
    assert.equal(none.code, 503, 'no Twitch app and nothing cached: say so');
    assert.match(none.body.error, /TWITCH_CLIENT_ID/);
    assert.equal(igdbCalls, 0);
    process.env.TWITCH_CLIENT_ID = 'cid';
    process.env.TWITCH_CLIENT_SECRET = 'sec';
    const first = await call('GET');
    assert.equal(first.code, 200, 'GET is public');
    assert.deepEqual(first.body.popular.map((g) => g.name), ['One']);
    assert.deepEqual(first.body.anticipated.map((g) => g.name), ['One']);
    assert.equal(first.body.stale, false);
    assert.deepEqual(first.body.ignored, []);
    assert.equal(igdbCalls, 3, 'three IGDB requests a rebuild');
    assert.ok(queries.every((q) => !q.includes('platforms =') || q.includes(`platforms = (${chosenPlatformIds(defaultSettings()).join(',')})`)), 'nothing saved: every platform');
    assert.ok(kv.has(DISCOVER_CACHE_KEY), 'cached');
    await call('GET');
    assert.equal(igdbCalls, 3, 'the next load is the cache');

    // Saving the platforms rebuilds for the new ones.
    kv.set(GAMES_SETTINGS_KEY, JSON.stringify({ platforms: { playstation: true, steam: false, epic: false, switch: false, xbox: false }, steamImport: true, updatedAt: 'T' }));
    queries.length = 0;
    await call('GET');
    assert.equal(igdbCalls, 6, 'other platforms: rebuilt');
    assert.ok(queries.some((q) => q.includes('platforms = (8,9,38,48,165,167,390)')), queries.join('\n'));

    // IGDB down: the old lists, marked stale.
    kv.set(GAMES_SETTINGS_KEY, JSON.stringify({ platforms: { playstation: false, steam: true, epic: false, switch: false, xbox: false }, steamImport: true, updatedAt: 'T2' }));
    igdbDown = true;
    const stale = await call('GET');
    assert.equal(stale.code, 200);
    assert.equal(stale.body.stale, true, 'a failed rebuild serves the old lists');
    assert.deepEqual(stale.body.popular.map((g) => g.name), ['One']);
    igdbDown = false;

    // Not interested.
    assert.equal((await call('POST', { action: 'ignore', igdbId: 1 })).code, 401, 'needs a login');
    assert.equal((await call('POST', { action: 'ignore', igdbId: 'x' }, good)).code, 400);
    const ig = await call('POST', { action: 'ignore', igdbId: 1 }, good);
    assert.deepEqual(ig.body, { ignored: [1] });
    assert.ok(hash(DISCOVER_IGNORED_KEY).has('1'), 'one hash field per game');
    assert.deepEqual((await call('GET')).body.ignored, [1], 'the page hides it');
    assert.deepEqual((await call('POST', { action: 'unignore', igdbId: 1 }, good)).body, { ignored: [] });
    assert.equal((await call('PUT')).code, 405);
  } finally {
    globalThis.fetch = savedFetch;
    forgetIgdbToken();
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// ---- Discover: the page, run in a vm ------------------------------------------------------
{
  const { runInNewContext } = await import('node:vm');
  const pick = (name) => { const m = html.match(new RegExp(`\\t(function ${name}\\([\\s\\S]*?\\n\\t\\})`)); assert.ok(m, name); return m[1]; };
  const ctx = {};
  runInNewContext(`${pick('releaseDay')}\n${pick('discoverRows')}\nthis.releaseDay = releaseDay; this.discoverRows = discoverRows;`, ctx);
  assert.equal(ctx.releaseDay('2027-02-23'), '02/23/27', 'myTV’s tile date');
  assert.equal(ctx.releaseDay('2027-12-31'), '2027', 'IGDB’s year-only date reads as the year');
  assert.equal(ctx.releaseDay('2027-01-01'), '01/01/27', 'a calendar date: no time-zone shift');
  assert.equal(ctx.releaseDay(null), '');
  ctx.discover = { anticipated: [{ igdbId: 1 }, { igdbId: 2 }, { igdbId: 3 }], popular: null };
  ctx.discoverIgnored = new Set([3]);
  ctx.listed = (id) => (id === 2 ? { status: 'want' } : null);
  assert.deepEqual(runInNewContext('discoverRows("anticipated").map((g) => g.igdbId)', ctx), [1], 'listed and ignored games are hidden');
  assert.equal(runInNewContext('discoverRows("popular").length', ctx), 0, 'a failed list is empty here; renderDiscover says why');
  for (const id of ['discover-list', 'discover-note']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes('data-view="anticipated"') && html.includes('data-view="popular"'), 'the two views');
  assert.ok(html.includes("fetch(`${API_URL}?resource=gamesdiscover`, { cache: 'no-store' })"), 'read without a login');
  assert.ok(/function renderLists\(\) \{[\s\S]*?renderDiscover\(\);[\s\S]*?\n\t\}/.test(html), 'a game added to a list leaves Discover');
  assert.ok(/setStatus\('Platforms saved\.', 'ok'\);\s*loadDiscover\(\);/.test(html), 'saving the platforms reloads Discover');
  assert.ok(/function discoverActions\(g\) \{\s*if \(!isLoggedIn\(\) \|\| !games\) return \[\];/.test(html), 'logged out: no buttons');

  // myTV's layout: five rows a page with ‹ 1–5 of 20 ›; Review, Want to play and Discover as strips.
  const fp = pick('fillPaged');
  const made = [];
  const node = (tag, a = {}, kids = []) => ({ tag, ...a, kids, disabled: false, children: kids, textContent: '', append(...k) { this.kids.push(...k); }, appendChild(k) { this.kids.push(k); }, addEventListener(t, f) { this.click = f; }, classList: { hidden: false, toggle(c, on) { this.hidden = on; } } });
  const boxes = { 'playing-list': node('div'), 'playing-pager': node('div') };
  const pc = { PAGE_SIZE: 5, listPage: { playing: 0 }, el: node, document: { getElementById: (id) => boxes[id] }, renderLists: () => {} };
  runInNewContext(`${fp}\nthis.fillPaged = fillPaged;`, pc);
  const rows = Array.from({ length: 12 }, (_, i) => i + 1);
  const page = () => { boxes['playing-list'].kids = []; boxes['playing-pager'].kids = []; pc.fillPaged('playing', rows, (r) => r, 'EMPTY'); return [boxes['playing-list'].kids, boxes['playing-pager'].kids[1] && boxes['playing-pager'].kids[1].text]; };
  assert.deepEqual(JSON.parse(JSON.stringify(page())), [[1, 2, 3, 4, 5], '1–5 of 12']);
  pc.listPage.playing = 2;
  assert.deepEqual(JSON.parse(JSON.stringify(page())), [[11, 12], '11–12 of 12']);
  pc.listPage.playing = 9;
  assert.deepEqual(JSON.parse(JSON.stringify(page())), [[11, 12], '11–12 of 12'], 'past the end (after a move): the last page');
  assert.ok(boxes['playing-pager'].kids[2].disabled && !boxes['playing-pager'].kids[0].disabled, 'the arrows grey out at the ends');
  boxes['playing-list'].kids = []; boxes['playing-pager'].kids = [];
  pc.fillPaged('playing', [1, 2], (r) => r, 'EMPTY');
  assert.ok(boxes['playing-pager'].classList.hidden, 'one page: no pager');
  boxes['playing-list'].kids = [];
  pc.fillPaged('playing', [], (r) => r, 'EMPTY');
  assert.deepEqual(boxes['playing-list'].kids, ['EMPTY']);
  assert.ok(html.includes('.game-actions:has(> .tile-btn:nth-child(3)) { max-width: calc(2 * 1.5rem + 0.35rem); }'), 'more than two round buttons on a row: two to a line, on every card');
  for (const key of ['playing', 'paused', 'beaten', 'dropped']) assert.ok(html.includes(`<div class="game-list" id="${key}-list">`) && html.includes(`id="${key}-pager"`), `${key}: rows with a pager`);
  for (const id of ['want-list', 'discover-list']) assert.ok(html.includes(`<div class="strip" id="${id}">`) && html.includes(`data-strip="${id}" data-dir="1"`), `${id} is a strip with arrows`);
  assert.ok(!html.includes('want-pager') && !html.includes('h-upcoming') && !html.includes('Releasing soon</h2>'), 'Releasing soon is gone; Want to play has no pager');
  {
    const at = (id) => html.indexOf(`id="${id}"`);
    assert.ok(at('h-playing') < at('h-paused') && at('h-paused') < at('h-beaten') && at('h-beaten') < at('h-dropped') && at('h-dropped') < at('h-wishlist'), 'Playing beside Paused, then Finished beside Did not finish');
    for (const id of ['h-paused', 'h-beaten', 'h-dropped']) assert.ok(html.includes(`<section class="card half" aria-labelledby="${id}">`), `${id} is a half card`);
  }
  assert.ok(/fillStrip\('want-list'/.test(html) && html.includes("btn('▶\\uFE0E', 'Start: move to Playing'"), "Want to play's tiles start with ▶");
  {
    const wc = { releaseDay: runInNewContext(`${pick('releaseDay')}\nreleaseDay`, {}) };
    const wantWhen = runInNewContext(`${pick('wantWhen')}\nwantWhen`, wc);
    assert.equal(wantWhen({ released: null }), 'TBA');
    assert.equal(wantWhen({ released: '2099-03-05', year: 2099 }), 'Out 03/05/99');
    assert.equal(wantWhen({ released: '2099-12-31', year: 2099 }), 'Out 2099', 'a year-only date shows the year');
    assert.equal(wantWhen({ released: '2023-02-10', year: 2023 }), '2023', 'out: the year');
  }
  assert.ok(html.includes('const PAGE_SIZE = 5;'), 'five a page, as myTV');
  // A missing or dead cover becomes a lettered tile.
  const ce = pick('coverEl');
  const cc = { el: (tag, a) => ({ tag, ...a, addEventListener() {} }) };
  runInNewContext(`${ce}\nthis.coverEl = coverEl;`, cc);
  assert.equal(cc.coverEl({ name: 'The Witcher IV' }, false).text, 'W', 'a row: the initial, past "The"');
  assert.equal(cc.coverEl({ name: 'The Witcher IV' }, true).text, 'The Witcher IV', 'a tile: the name');
  assert.equal(cc.coverEl({ name: 'X', cover: 'https://images.igdb.com/a.jpg' }, true).tag, 'img');
}

// ---- Ratings: validation and the join ----------------------------------------------------
{
  assert.deepEqual(validateListWrite({ action: 'rate', igdbId: 5, rating: 10 }).value, { action: 'rate', igdbId: 5, rating: 10 });
  assert.deepEqual(validateListWrite({ action: 'rate', igdbId: 5, rating: 0 }).value, { action: 'rate', igdbId: 5, rating: 0 }, '0 clears');
  for (const bad of [{ action: 'rate', igdbId: 5 }, { action: 'rate', igdbId: 0, rating: 5 }, { action: 'rate', igdbId: 5, rating: 10.5 }]) assert.ok(validateListWrite(bad).error, JSON.stringify(bad));
  assert.equal(GAMES_RATINGS_KEY, 'games:ratings');
  const g = [{ igdbId: 1, name: 'A' }, { igdbId: 2, name: 'B' }, { igdbId: 3, name: 'C' }];
  assert.deepEqual(withRatings(g, { 1: { rating: 7 }, 2: { rating: 0 }, 3: { rating: 'x' }, 9: { rating: 4 } }).map((x) => x.rating), [7, undefined, undefined], 'only a real 1–10 joins');
  assert.deepEqual(withRatings(g, null), g);
}

// ---- Ratings: the page, run in a vm ---------------------------------------------------------
{
  const { runInNewContext } = await import('node:vm');
  const pick = (name) => { const m = html.match(new RegExp(`\\t(function ${name}\\([\\s\\S]*?\\n\\t\\})`)); assert.ok(m, name); return m[1]; };
  const ctx = { cardView: { paused: 'recent', beaten: 'recent', dropped: 'rating' }, cardReverse: { paused: false, beaten: false, dropped: false }, playedAt: () => 0 };
  const ordered = html.match(/\t(const ORDERED_LISTS = [^\n]*)/)[1];
  runInNewContext(`${ordered}\n${pick('stars')}\n${pick('byRating')}\n${pick('shelfRows')}\nthis.stars = stars; this.byRating = byRating; this.shelfRows = shelfRows;`, ctx);
  assert.equal(ctx.stars(9), '★★★★½', 'myTV’s look');
  assert.equal(ctx.stars(10), '★★★★★');
  assert.equal(ctx.stars(1), '½');
  assert.equal(ctx.stars(0), '');
  const ids = (rows) => JSON.stringify(rows.map((g) => g.igdbId));
  ctx.games = [
    { igdbId: 2, name: 'B', status: 'dropped', since: '2026-12-03' },
    { igdbId: 3, name: 'C', status: 'dropped', since: '2026-12-02', rating: 8 },
    { igdbId: 1, name: 'A', status: 'dropped', since: '2026-12-01', rating: 4 },
    { igdbId: 4, name: 'D', status: 'playing', since: '2026-12-04', rating: 8 },
    { igdbId: 5, name: 'E', status: 'beaten', since: '2026-12-05', rating: 10 },
  ];
  assert.equal(ids(ctx.shelfRows('dropped')), '[3,1,2]', 'Rating: best first, unrated last');
  ctx.cardReverse.dropped = true;
  assert.equal(ids(ctx.shelfRows('dropped')), '[1,3,2]', 'reversed: worst first, unrated still last');
  ctx.cardView.dropped = 'recent';
  assert.equal(ids(ctx.shelfRows('dropped')), '[1,3,2]', 'Recent reversed: oldest first (the list comes newest first)');
  ctx.cardReverse.dropped = false;
  assert.equal(ids(ctx.shelfRows('dropped')), '[2,3,1]', 'Recent: the server’s order, newest first');
  // Finished and Paused order the same way, each by its own toggle.
  ctx.games.push({ igdbId: 6, name: 'F', status: 'beaten', since: '2026-12-04' }, { igdbId: 7, name: 'G', status: 'beaten', since: '2026-12-03', rating: 6 },
    { igdbId: 8, name: 'H', status: 'paused', since: '2026-12-06' }, { igdbId: 9, name: 'I', status: 'paused', since: '2026-12-05', rating: 7 });
  assert.equal(ids(ctx.shelfRows('beaten')), '[5,6,7]', 'Finished, Recent: newest first, only Finished games');
  ctx.cardView.beaten = 'rating';
  assert.equal(ids(ctx.shelfRows('beaten')), '[5,7,6]', 'Finished, Rating: best first, unrated last');
  ctx.cardReverse.beaten = true;
  assert.equal(ids(ctx.shelfRows('beaten')), '[7,5,6]', 'reversed: worst first, unrated still last');
  assert.equal(ids(ctx.shelfRows('paused')), '[8,9]', 'Paused, Recent: newest first');
  ctx.cardView.paused = 'rating';
  assert.equal(ids(ctx.shelfRows('paused')), '[9,8]', 'Paused, Rating');
  for (const key of ['playing', 'paused', 'beaten', 'dropped']) assert.ok(html.includes(`id="${key}-rate-bar"`), `${key}-rate-bar`);
  for (const key of ['paused', 'beaten', 'dropped']) assert.ok(html.includes(`data-card="${key}" data-view="recent"`) && html.includes(`data-card="${key}" data-view="rating"`), `${key}: Recent / Rating`);
  assert.ok(!html.includes('data-card="beaten" data-view="rated"') && !html.includes('topRated'), 'Finished has no Top rated view any more');
  assert.ok(html.includes("dropped: { key: 'mygames.droppedView', views: ['recent', 'rating'], start: 'rating'"), 'Did not finish opens on Rating, as myTV');
  assert.ok(html.includes("discover: { key: 'mygames.discoverView'"), 'Discover keeps the view it remembered');
  assert.ok(html.includes("writeList(g.igdbId, { action: 'rate', igdbId: g.igdbId, rating: value }"), 'a rating goes through the list write (one at a time per game)');
  {
    const rh = html.match(/const RATE_HOME = \{[^\n]*\};/)[0];
    assert.ok(/playing: .*paused: .*beaten: .*dropped: .*library: /.test(rh), 'Playing, Paused, Finished, Did not finish and the Library have stars');
    assert.ok(!/\bwant:/.test(rh), 'Want to play has no stars, as myTV’s Want to watch');
  }
}

// ---- Library: the page's sorting and filtering, run in a vm ----------------------------
{
  const { runInNewContext } = await import('node:vm');
  const pick = (name) => { const m = html.match(new RegExp(`\\t(function ${name}\\([\\s\\S]*?\\n\\t\\})`)); assert.ok(m, name); return m[1]; };
  const ctx = {};
  const helpers = html.match(/\t(const minutesOf = [^\n]*\n\tconst lastPlayOf = [^\n]*)/)[1];
  runInNewContext(`${helpers}\n${pick('libraryRows')}\n${pick('libraryFiltered')}\nthis.libraryRows = libraryRows; this.libraryFiltered = libraryFiltered;`, ctx);
  const rows = [
    { igdbId: 1, name: 'Bravo', released: '2020-05-01', rating: 80, ratingCount: 10, steam: { minutes: 600, lastPlayed: 100 } },
    { igdbId: 2, name: 'Alpha', released: '2023-01-01', rating: 95, ratingCount: 5, psn: { minutes: 60, lastPlayed: 300 } },
    { igdbId: 3, name: 'Charlie', released: null, rating: null, steam: { minutes: 0, lastPlayed: null } },
    { igdbId: 4, name: 'Pokémon', released: '2021-01-01', rating: 95, ratingCount: 50, steam: { minutes: 30, lastPlayed: 50 }, psn: { minutes: 30, lastPlayed: 200 } },
  ];
  const ids = (r) => JSON.stringify(r.map((g) => g.igdbId));
  assert.equal(ids(ctx.libraryRows(rows, 'recent', false)), '[2,4,1,3]', 'latest play on either platform; never played last');
  assert.equal(ids(ctx.libraryRows(rows, 'recent', true)), '[1,4,2,3]', 'reversed, never played still last');
  assert.equal(ids(ctx.libraryRows(rows, 'played', false)), '[1,2,4,3]', 'hours on both platforms added');
  assert.equal(ids(ctx.libraryRows(rows, 'released', false)), '[2,4,1,3]', 'newest first; no date last');
  assert.equal(ids(ctx.libraryRows(rows, 'rated', false)), '[4,2,1,3]', "IGDB's rating, more ratings first on a tie; unrated last");
  const mine = { 1: 6, 3: 10, 4: 6 };
  assert.equal(ids(ctx.libraryRows(rows, 'mine', false, (g) => mine[g.igdbId])), '[3,1,4,2]', 'my stars, best first; ties by name; unrated last');
  assert.equal(ids(ctx.libraryRows(rows, 'mine', true, (g) => mine[g.igdbId])), '[1,4,3,2]', 'reversed, unrated still last');
  assert.equal(ids(ctx.libraryRows([{ ...rows[0], myRating: 8 }, rows[1]], 'mine', false)), '[1,2]', "default: the server's myRating");
  assert.ok(!html.includes('data-view="name"'), 'no A–Z');
  assert.equal(ids(ctx.libraryFiltered(rows, 'psn', false, '')), '[2,4]');
  assert.equal(ids(ctx.libraryFiltered(rows, 'steam', true, '')), '[1,4]', 'Played only drops the never-played');
  assert.equal(ids(ctx.libraryFiltered(rows, 'all', false, ' pokemon ')), '[4]', 'case and accents ignored');
  for (const id of ['library-list', 'library-pager', 'library-note', 'library-played']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(!html.includes('id="library-filter"'), 'the Search box filters the Library: no box of its own');
  assert.ok(html.includes('libraryFiltered(library, cardView.libplat, libraryPlayedEl.checked, searchInput.value)'));
  // History, back after the Library: games finished per year (CT, by `since`)
  // and Recently played from the Library.
  for (const id of ['h-history', 'history-chart', 'history-recent', 'history-note']) assert.ok(html.includes(`id="${id}"`), id);
  const hist = {};
  runInNewContext(`${helpers}\n${pick('ctYear')}\n${pick('historyModel')}\nthis.historyModel = historyModel;`, hist);
  const list = [
    { igdbId: 1, status: 'beaten', since: '2024-03-01T00:00:00Z' },
    { igdbId: 2, status: 'beaten', since: '2026-01-01T03:00:00Z' }, // still Dec 31, 2025 in Central Time
    { igdbId: 3, status: 'beaten', since: '2026-06-01T00:00:00Z' },
    { igdbId: 4, status: 'dropped', since: '2023-06-01T00:00:00Z' },
    { igdbId: 5, status: 'beaten', since: null },
  ];
  const h = hist.historyModel(list, rows, 2026, 2);
  assert.equal(JSON.stringify(h.perYear), JSON.stringify([{ year: 2024, games: 1 }, { year: 2025, games: 1 }, { year: 2026, games: 1 }]), 'Finished only, Central Time years, first year through this one');
  assert.equal(h.finished, 3);
  assert.equal(JSON.stringify(hist.historyModel([{ status: 'beaten', since: '2023-05-01T12:00:00Z' }], [], 2026).perYear.map((y) => y.games)), '[1,0,0,0]', 'a year with none shows 0');
  assert.equal(hist.historyModel([], [], 2026).perYear.length, 0, 'nothing finished: no chart');
  assert.equal(JSON.stringify(h.recent.map((r) => [r.igdbId, r.at])), '[[2,300000],[4,200000]]', 'latest play on any platform, newest first, never played left out, capped');
  assert.ok(/loadLibrary\(\); \/\/ the import fills the Library's details/.test(html), 'an import reloads the Library');
}

// ---- Epic import (api/_lib/epicimport.mjs) ------------------------------------------
{
  assert.ok(validEpicCode('0123456789abcdef0123456789ABCDEF'));
  for (const bad of [null, '', 'abc', '0123456789abcdef0123456789abcdeg', '"0123456789abcdef0123456789abcdef"']) assert.ok(!validEpicCode(bad), String(bad));
  const cat = (paths, extra = {}) => ({ title: 'T', categories: paths.map((path) => ({ path })), ...extra });
  assert.equal(epicKind(cat(['games', 'applications'])), 'game', 'games are in applications too (probe-epic RUN 1)');
  assert.equal(epicKind(cat(['applications'])), 'other');
  assert.equal(epicKind(cat(['games', 'applications'], { mainGameItem: { id: 'x' } })), 'dlc');
  assert.equal(epicKind(cat(['addons', 'games'])), 'dlc');
  assert.equal(epicKind(cat(['games'], { title: 'Unreal Editor' })), 'other', 'tools are never games');
  for (const t of ['Fortnite Public Testing', 'Game Soundtrack', 'Something Beta', 'Rocket League PTR']) assert.ok(isToolTitle(t), t);
  for (const t of ['Beat Saber', 'Alphabet Soup', 'Control']) assert.ok(!isToolTitle(t), t);
  assert.equal(cleanEpicName('Dragon Age™: Inquisition – Game of the Year Edition'), 'Dragon Age: Inquisition');
  assert.equal(cleanEpicName('Predator: Hunting Grounds Standard Edition'), 'Predator: Hunting Grounds');
  assert.equal(normName('Deus Ex - Mankind Divided'), normName('Deus Ex: Mankind Divided'), 'punctuation never matters (RUN 2)');
  assert.equal(normName('Pokémon Rock & Roll'), 'pokemonrockandroll');
  // Several equal names: the one on the Epic store, then the most rated.
  const cands = [
    { id: 1, name: 'Control', total_rating_count: 900 },
    { id: 2, name: 'Control', total_rating_count: 10, external_games: [{ external_game_source: 26 }] },
    { id: 3, name: 'Control Ultimate', total_rating_count: 5000 },
  ];
  assert.equal(pickEpicMatch('Control', cands), 2);
  assert.equal(pickEpicMatch('Control', cands.filter((c) => c.id !== 2)), 1, 'no Epic listing: most rated');
  assert.equal(pickEpicMatch('Control Ultimate Edition', [{ id: 3, name: 'Control Ultimate' }]), null, 'only the cleaned or the own name, never a partial');
  assert.equal(pickEpicMatch('Deus Ex - Mankind Divided', [{ id: 9, name: 'Deus Ex: Mankind Divided' }]), 9);
  assert.equal(pickEpicMatch('X', null), null);

  const now = Date.parse('2026-12-19T00:00:00Z');
  const records = [
    { key: 'a', namespace: 'n1', acquired: '2021-01-01' },
    { key: 'b', namespace: 'n1', acquired: '2020-01-01' },
    { key: 'c', namespace: 'n2', acquired: null },
    { key: 'd', namespace: 'n3', acquired: '2022-01-01' },
    { key: 'a', namespace: 'n1', acquired: '2021-01-01' },
  ];
  const byNs = catalogToFetch(records, { a: { title: 'A', kind: 'game' } });
  assert.deepEqual([...byNs], [['n1', ['b']], ['n2', ['c']], ['n3', ['d']]], 'only items not yet read, by namespace');
  assert.deepEqual([...catalogToFetch(records, {}, 2)], [['n1', ['a', 'b']]], 'capped a run');
  const match = {
    a: { title: 'A', kind: 'game', igdbId: 10, at: 'x' },
    b: { title: 'B', kind: 'game', igdbId: 10, at: 'x' },
    c: { title: 'C', kind: 'game', igdbId: null, at: new Date(now - 86400000).toISOString(), v: MATCH_VERSION },
    d: { title: 'D', kind: 'dlc' },
  };
  assert.deepEqual(epicKeysToMatch(records, { ...match, c: { ...match.c, at: '2020-01-01' }, e: { kind: 'game', title: 'E' } }, now).map((r) => r.key), ['c'], 'an old miss is asked again; DLC never');
  assert.deepEqual(epicKeysToMatch(records, match, now), [], 'a fresh miss waits');
  assert.deepEqual(epicKeysToMatch(records, { ...match, c: { ...match.c, v: undefined } }, now).map((r) => r.key), ['c'], "a fresh miss from the older matcher (IGDB's search, which matched nothing) is asked again at once");
  assert.deepEqual(epicNameVariants('Deus Ex - Mankind Divided'), ['Deus Ex - Mankind Divided', 'Deus Ex: Mankind Divided']);
  assert.deepEqual(epicNameVariants('Dragon Age™: Inquisition – Game of the Year Edition'), ['Dragon Age: Inquisition – Game of the Year Edition', 'Dragon Age: Inquisition: Game of the Year Edition', 'Dragon Age - Inquisition – Game of the Year Edition', 'Dragon Age: Inquisition'], 'Epic\'s own spelling first, then cleaned; four at most');
  assert.deepEqual(epicNameVariants('Control'), ['Control']);
  const doc = epicLibraryDoc(records, match, now);
  assert.deepEqual(doc.games, { 10: { key: 'b', acquired: '2020-01-01' } }, 'one entry per IGDB game, its earliest acquisition');
  assert.deepEqual([doc.owned, doc.unmatched], [3, 1], 'DLC is not counted');

  // The Library joins Epic: owned, with no play time.
  const built = buildLibrary({ epicLib: doc, details: { 10: { igdbId: 10, name: 'Ten', at: 'x' } } });
  assert.deepEqual(built.games, [{ igdbId: 10, name: 'Ten', epic: { acquired: '2020-01-01' } }]);
  assert.deepEqual(detailIdsToFetch(null, null, {}, now, undefined, doc), [10], 'the import fetches Epic games\' details too');

  // List answers carry Epic ownership the way they carry play time (never stored).
  assert.deepEqual(withEpicOwned([{ igdbId: 10 }, { igdbId: 11 }], doc), [{ igdbId: 10, epic: { acquired: '2020-01-01' } }, { igdbId: 11 }]);
  assert.deepEqual(withEpicOwned([{ igdbId: 10 }], null), [{ igdbId: 10 }]);
  // The Library rates like the list cards: its own bar, the manager's stars (list first, else the server's join).
  assert.ok(html.includes('id="library-rate-bar"'));
  assert.ok(/library: \(\) => \(library \|\| \[\]\)\.map\(\(g\) => \(\{ \.\.\.g, rating: libraryRating\(g\) \}\)\)/.test(html), 'RATE_HOME.library');
  assert.ok(html.includes("[starsLine(live, 'library', true)]"), 'every Library row has the stars button');
  {
    const lr = html.match(/\t(function libraryRating\([\s\S]*?\n\t\})/)[1];
    const c = { games: [{ igdbId: 1, rating: 6 }, { igdbId: 2 }] };
    (await import("node:vm")).runInNewContext(`const listed = (id) => games.find((g) => g.igdbId === id) || null;\n${lr}\nthis.r = [libraryRating({ igdbId: 1, myRating: 9 }), libraryRating({ igdbId: 2, myRating: 9 }), libraryRating({ igdbId: 3, myRating: 4 }), libraryRating({ igdbId: 4 })];`, c);
    assert.equal(JSON.stringify(c.r), '[6,null,4,null]', "a listed game's own stars (even none) win; else the server's");
  }
  // Platform marks beside each name: PlayStation, Steam, Epic, from the joined libraries.
  assert.ok(/const OWNED_ICONS = \[\s*\['psn',[^\n]*\n\s*\['steam',[^\n]*\n\s*\['epic',/.test(html), "the manager's order");
  assert.ok(html.includes("el('div', { class: 'game-name' }, [title, ownedIcons(g)])"), 'rows: after the name');
  assert.ok(html.includes("el('span', { class: 'tile-cover' }, [coverEl(g, true), icons])"), "tiles: on the cover's corner");
  // The page: an Epic filter.
  assert.ok(html.includes('data-card="libplat" data-view="epic"'));
  assert.ok(html.includes("views: ['all', 'psn', 'steam', 'epic']"));
  assert.ok(html.includes("epicImport: gameSettings.epicImport !== false"), 'Platforms saves the Epic switch');
}

// ---- Epic import: sign-in and a run through gamesrefresh ------------------------------
{
  const savedFetch = globalThis.fetch;
  const savedEnv = { ...process.env };
  process.env.SESSION_SECRET = 'test-secret';
  process.env.KV_REST_API_URL = 'https://fake-upstash.test';
  process.env.KV_REST_API_TOKEN = 'tok';
  process.env.TWITCH_CLIENT_ID = 'cid';
  process.env.TWITCH_CLIENT_SECRET = 'sec';
  delete process.env.STEAM_API_KEY; delete process.env.PSN_NPSSO;
  const good = createToken('test-secret');
  const kv = new Map();
  const hash = (k) => { if (!kv.has(k)) kv.set(k, new Map()); return kv.get(k); };
  const run = ([cmd, key, ...args]) => {
    switch (cmd) {
      case 'GET': return kv.has(key) ? kv.get(key) : null;
      case 'SET': { if (args.includes('NX') && kv.has(key)) return null; kv.set(key, args[0]); return 'OK'; }
      case 'PTTL': return 60000;
      case 'DEL': return kv.delete(key) ? 1 : 0;
      case 'HGETALL': return kv.has(key) ? [...kv.get(key)].flat() : [];
      case 'HSET': { let n = 0; for (let i = 0; i < args.length; i += 2) { if (!hash(key).has(args[i])) n++; hash(key).set(args[i], args[i + 1]); } return n; }
      case 'HSETNX': { if (hash(key).has(args[0])) return 0; hash(key).set(args[0], args[1]); return 1; }
      case 'HDEL': return kv.has(key) && kv.get(key).delete(args[0]) ? 1 : 0;
      default: throw new Error(`fake redis: ${cmd}`);
    }
  };
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    assert.ok(u.startsWith('https://fake-upstash.test'), `only the store goes through global fetch: ${u}`);
    if (u.includes('/get/')) return new Response(JSON.stringify({ result: run(['GET', decodeURIComponent(u.split('/get/')[1])]) }), { status: 200 });
    const body = JSON.parse(init.body);
    if (u.endsWith('/pipeline')) return new Response(JSON.stringify(body.map((c) => ({ result: run(c) }))), { status: 200 });
    return new Response(JSON.stringify({ result: run(body) }), { status: 200 });
  };
  const CODE = 'c0de'.repeat(8);
  let refreshN = 0; let refreshGood = true; let epicCalls = [];
  const fake = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('/account/api/oauth/token')) {
      const p = new URLSearchParams(init.body);
      epicCalls.push(`token:${p.get('grant_type')}`);
      assert.equal(p.get('token_type'), 'eg1');
      if (p.get('grant_type') === 'authorization_code' && p.get('code') !== CODE) return new Response(JSON.stringify({ errorCode: 'errors.com.epicgames.account.oauth.authorization_code_not_found' }), { status: 400 });
      if (p.get('grant_type') === 'refresh_token' && (!refreshGood || p.get('refresh_token') !== `epic-refresh-${refreshN}`)) return new Response(JSON.stringify({ errorCode: 'errors.com.epicgames.account.auth_token.invalid_refresh_token' }), { status: 400 });
      refreshN++;
      return new Response(JSON.stringify({ access_token: 'epic-access', refresh_token: `epic-refresh-${refreshN}`, refresh_expires_at: '2027-12-19T00:00:00Z', account_id: 'acct-secret' }), { status: 200 });
    }
    if (u.includes('/library/api/public/items')) {
      epicCalls.push('library');
      assert.equal(init.headers.Authorization, 'bearer epic-access');
      const page2 = u.includes('cursor=next');
      const records = page2
        ? [{ catalogItemId: 'g2', namespace: 'ns2', acquisitionDate: '2022-02-02T00:00:00Z' }, { catalogItemId: 'dlc', namespace: 'ns1' }]
        : [{ catalogItemId: 'g1', namespace: 'ns1', acquisitionDate: '2021-01-01T00:00:00Z' }, { catalogItemId: 'app', namespace: 'ns3' }];
      return new Response(JSON.stringify({ records, responseMetadata: page2 ? {} : { nextCursor: 'next' } }), { status: 200 });
    }
    if (u.includes('/bulk/items')) {
      epicCalls.push('catalog');
      const all = {
        g1: { title: 'Deus Ex - Mankind Divided', categories: [{ path: 'games' }, { path: 'applications' }] },
        g2: { title: 'Nothing Like It™', categories: [{ path: 'games' }, { path: 'applications' }] },
        dlc: { title: 'A DLC', categories: [{ path: 'addons' }], mainGameItem: { id: 'g1' } },
        app: { title: 'Some App', categories: [{ path: 'applications' }] },
      };
      const ids = new URL(u).searchParams.getAll('id');
      return new Response(JSON.stringify(Object.fromEntries(ids.map((id) => [id, all[id]]))), { status: 200 });
    }
    if (u.startsWith('https://id.twitch.tv/')) return new Response(JSON.stringify({ access_token: 'tw', expires_in: 5000000 }), { status: 200 });
    if (u.endsWith('/multiquery')) {
      epicCalls.push('igdb:multiquery');
      assert.ok(!/\bsearch\b/.test(init.body), "never IGDB's search: inside a multiquery it answers []");
      const qs = [...init.body.matchAll(/query games "(g\d+)" \{([^}]*)\}/g)];
      const igdbGames = [{ id: 77, name: 'Deus Ex: Mankind Divided', total_rating_count: 500 }, { id: 78, name: 'Something Else' }];
      return new Response(JSON.stringify(qs.map(([, n, q]) => {
        assert.match(q, /& platforms = \(6\)/);
        const asked = [...q.matchAll(/name ~ "([^"]*)"/g)].map((m) => m[1].toLowerCase());
        return { name: n, result: igdbGames.filter((x) => asked.includes(x.name.toLowerCase())) };
      })), { status: 200 });
    }
    if (u.endsWith('/games')) {
      epicCalls.push('igdb:games');
      const ids = init.body.match(/where id = \(([^)]*)\)/)[1].split(',').map(Number);
      return new Response(JSON.stringify(ids.map((id) => ({ id, name: `Game ${id}` }))), { status: 200 });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const res0 = () => ({ code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });
  async function call(body, token = good) {
    const res = res0();
    await handler({ method: 'POST', query: {}, body: { resource: 'gamesrefresh', ...body }, headers: token ? { authorization: `Bearer ${token}` } : {} }, res, fake);
    return res;
  }
  try {
    forgetIgdbToken();
    kv.set(GAMES_SETTINGS_KEY, JSON.stringify({ steamImport: false, psnImport: false }));
    // Not signed in: a note, not a failure; nothing else on, so the run says so and nothing goes out.
    assert.equal((await call({ action: 'status' })).body.epicConnected, false);
    const notYet = await call({});
    assert.equal(notYet.code, 409);
    assert.match(notYet.body.error, /Epic isn't signed in/);
    assert.deepEqual(epicCalls, []);
    // Sign-in is login-only, and a bad code is refused before Epic is asked.
    assert.equal((await call({ action: 'epic-connect', code: CODE }, null)).code, 401);
    assert.equal((await call({ action: 'epic-connect', code: 'nope' })).code, 400);
    assert.deepEqual(epicCalls, []);
    const used = await call({ action: 'epic-connect', code: 'f'.repeat(32) });
    assert.equal(used.code, 400);
    assert.match(used.body.error, /already used or has expired/);
    const ok = await call({ action: 'epic-connect', code: ` ${CODE} ` });
    assert.equal(ok.code, 200, JSON.stringify(ok.body));
    assert.deepEqual(ok.body, { epicConnected: true }, 'the answer carries no token');
    assert.equal(JSON.parse(kv.get(EPIC_TOKEN_KEY)).refreshToken, 'epic-refresh-1');
    assert.ok(!JSON.stringify(JSON.parse(kv.get(EPIC_TOKEN_KEY))).includes('epic-access'), 'the access token is never stored');
    assert.equal((await call({ action: 'status' })).body.epicConnected, true);

    // A run: refresh (rotated and saved), two library pages, catalog per namespace, IGDB by name.
    epicCalls = [];
    const first = await call({}, 'cron-unset');
    assert.equal(first.code, 401);
    const r1 = await call({});
    assert.equal(r1.code, 200, JSON.stringify(r1.body));
    assert.equal(JSON.parse(kv.get(EPIC_TOKEN_KEY)).refreshToken, 'epic-refresh-2', 'the rotated refresh token is kept');
    assert.deepEqual(r1.body.status.epic, { ok: true, owned: 2, matched: 1, waiting: 0 }, 'two games (DLC and the app aren’t), one matched');
    assert.deepEqual(r1.body.status.steam, { off: true });
    assert.deepEqual([r1.body.status.added, r1.body.status.moved, r1.body.status.removed], [[], [], []], 'Epic never touches the lists');
    assert.deepEqual(epicCalls.filter((c) => c === 'catalog').length, 3, 'one bulk read per namespace');
    const lib = JSON.parse(kv.get(EPIC_LIBRARY_KEY));
    assert.deepEqual(lib.games, { 77: { key: 'g1', acquired: '2021-01-01T00:00:00Z' } });
    assert.equal(JSON.parse(hash(EPIC_MATCH_KEY).get('g2')).igdbId, null, 'a miss is remembered');
    assert.equal(JSON.parse(hash(EPIC_MATCH_KEY).get('app')).kind, 'other');
    assert.ok(hash(LIBRARY_DETAILS_KEY).has('77'), 'the Library gets its details');
    // The public Library shows it.
    const pub = res0();
    await handler({ method: 'GET', query: { resource: 'gameslibrary' }, body: {}, headers: {} }, pub);
    assert.deepEqual(pub.body.games.map((g) => [g.igdbId, g.epic]), [[77, { acquired: '2021-01-01T00:00:00Z' }]]);

    // A second run reads nothing it already knows from the catalog or IGDB.
    epicCalls = [];
    const r2 = await call({});
    assert.equal(r2.code, 200);
    assert.deepEqual(epicCalls, ['token:refresh_token', 'library', 'library'], 'no catalog, no IGDB');

    // Epic refuses the refresh: that source fails, the status says to sign in again, the Library keeps its games.
    refreshGood = false;
    const r3 = await call({});
    assert.equal(r3.code, 503);
    assert.match(r3.body.error, /paste a fresh code/);
    assert.ok(kv.get(EPIC_LIBRARY_KEY), 'the Library keeps Epic’s games');
    refreshGood = true;

    // Nothing that signs in ever reaches an answer or (beyond the refresh token) the store.
    const everything = JSON.stringify([...kv].filter(([k]) => k !== EPIC_TOKEN_KEY)) + JSON.stringify([ok.body, r1.body, r2.body, r3.body]);
    for (const secret of [CODE, 'epic-access', 'epic-refresh', 'acct-secret']) assert.ok(!everything.includes(secret), `${secret} is never stored or sent back`);

    // Switched off: Epic isn't called. Sign out forgets the token.
    kv.set(GAMES_SETTINGS_KEY, JSON.stringify({ steamImport: false, psnImport: false, epicImport: false }));
    epicCalls = [];
    assert.match((await call({})).body.skipped, /all switched off/);
    assert.deepEqual(epicCalls, []);
    assert.deepEqual((await call({ action: 'epic-disconnect' })).body, { epicConnected: false });
    assert.equal((await call({ action: 'status' })).body.epicConnected, false);
  } finally {
    forgetIgdbToken();
    globalThis.fetch = savedFetch;
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }
}

// Every inline script in the page compiles (the vm picks above only see a few
// functions; a stray quote elsewhere breaks the whole page).
{
  const { Script } = await import('node:vm');
  const blocks = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 1);
  blocks.forEach((b, i) => assert.doesNotThrow(() => new Script(b), `script block ${i} compiles`));
}

console.log('test-mygames: ok');
