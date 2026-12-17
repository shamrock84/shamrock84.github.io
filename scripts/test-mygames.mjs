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
import { GAMES_LIST_KEY, validateGame, validateListWrite, listEntry, listGames } from '../api/_lib/gamelist.mjs';

const html = readFileSync(new URL('../mygames.html', import.meta.url), 'utf8');

// ---- Admin: the games keys are their own -------------------------------------
{
  const games = [GAMES_TASKS_KEY, GAMES_QUICKLINKS_KEY, GAMES_LIST_KEY];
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
  assert.deepEqual(hit, { igdbId: 119133, name: 'Elden Ring', released: '2022-02-25', year: 2022, cover: 'https://images.igdb.com/igdb/image/upload/t_cover_big/co4jni.jpg', platforms: ['PS5', 'PC', 'Xbox Series X|S'], url: 'https://www.igdb.com/games/elden-ring', gameType: null, ratingCount: 999 });
  assert.deepEqual(gameHit({ id: 7, name: 'Unannounced' }), { igdbId: 7, name: 'Unannounced', released: null, year: null, cover: null, platforms: [], url: null, gameType: null, ratingCount: 0 }, 'no date, cover or platforms');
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
  assert.ok(html.includes('<section class="card hidden" aria-labelledby="h-search" id="search-card">'), 'Add a game starts hidden (logged out)');
  assert.ok(html.includes("card.classList.toggle('hidden', !isLoggedIn());"), 'and shows only logged in');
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
  assert.ok(validateListWrite({ action: 'set', status: 'beaten', game: hit }).error, 'only the two lists so far');
  assert.ok(validateListWrite({ action: 'set', status: 'want', game: { igdbId: 1 } }).error);
  assert.deepEqual(validateListWrite({ action: 'remove', igdbId: 9 }).value, { action: 'remove', igdbId: 9 });
  assert.ok(validateListWrite({ action: 'remove', igdbId: '9' }).error);
  assert.ok(validateListWrite({ action: 'clear' }).error);
  assert.ok(validateListWrite(undefined).error);

  // added is kept through moves; since is when the status was taken, and a repeat keeps it.
  const t1 = new Date('2026-12-01T10:00:00Z'); const t2 = new Date('2026-12-05T10:00:00Z'); const t3 = new Date('2026-12-09T10:00:00Z');
  const want = listEntry(null, { status: 'want', game: value }, t1);
  assert.deepEqual([want.status, want.added, want.since], ['want', t1.toISOString(), t1.toISOString()]);
  const again = listEntry(want, { status: 'want', game: value }, t2);
  assert.equal(again.since, t1.toISOString(), 'a double tap keeps since');
  const started = listEntry(want, { status: 'playing', game: value }, t3);
  assert.deepEqual([started.status, started.added, started.since], ['playing', t1.toISOString(), t3.toISOString()]);

  const order = listGames({ 1: { igdbId: 1, name: 'B', status: 'want', since: '2026-12-01' }, 2: { igdbId: 2, name: 'A', status: 'playing', since: '2026-12-09' }, 3: { igdbId: 3, name: 'C', status: 'want', since: '2026-12-01' }, 4: { igdbId: 4, name: 'Odd', status: 'beaten' }, 5: 'junk', 6: null });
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
  globalThis.fetch = async (url, init) => {
    assert.ok(String(url).startsWith('https://fake-upstash.test'), `only the store is called: ${url}`);
    upstashCalls++;
    const commands = JSON.parse(init.body);
    const out = commands.map(([cmd, key, field, val]) => {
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
    const bad = await call('POST', { body: { resource: 'gameslist', action: 'set', status: 'beaten', game: celeste }, token: good });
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
  assert.ok(/function listActions\(g\) \{\s*if \(!isLoggedIn\(\)\) return \[\];/.test(html), 'list rows have no buttons logged out');
  assert.ok(/function renderAll\(\) \{[\s\S]*?renderLists\(\);[\s\S]*?\n\t\}/.test(html), 'renderAll repaints the lists on log in and out');
  for (const id of ['playing-list', 'want-list', 'stat-playing', 'stat-want']) assert.ok(html.includes(`id="${id}"`), id);
}

console.log('test-mygames: ok');
