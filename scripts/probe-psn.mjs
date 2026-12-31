// What PlayStation Network answers for the manager's account: the first step
// toward myGames (mygames.html) importing PlayStation play history. Sony has
// no public API; these are the endpoints the PlayStation App uses, as the
// community psn-api library (github.com/achievements-app/psn-api) calls them.
// Every URL, client id and the Basic header below are copied from its source
// (src/authenticate/*, src/user/USER_BASE_URL.ts, src/trophy/TROPHY_BASE_URL.ts);
// nothing here is Sony documentation, so this run is what settles them.
// Sony's hosts are unreachable from the sandbox this repo is edited in, so it
// runs in GitHub Actions (probe-psn.yml).
//
// Sign-in: PSN_NPSSO (a repository secret) is the `npsso` cookie of a browser
// signed in to playstation.com, read at https://ca.account.sony.com/api/v1/ssocookie.
// It is as good as the password. It goes to Sony only: NPSSO → access code
// (authorize, read from the redirect's Location) → access + refresh tokens.
// No token, code or account id is ever printed: each is masked in the log.
//
// Read-only: two sign-in calls, one refresh, then GETs (a few pages of played
// games and trophy titles). Light on purpose: a Python wrapper of the same
// API warns that heavy use can get an account banned.
//
// The log is PUBLIC (this is a public repository): it lists game titles and
// play time, never anything that signs in.
//
// What it is meant to settle:
//   1. Does the played-games list (gamelist v2) carry play time, and in what form?
//   2. How far back does it go (earliest firstPlayedDateTime, total count)?
//   3. PS4 as well as PS5? What do other `categories` values return?
//   4. How long the login lasts (expires_in, refresh_token_expires_in) and
//      whether a refresh rotates the refresh token (single-use, like Trakt's).
//   5. Trophy titles: how many, which platforms, and games there that the
//      played list lacks (PS3/Vita are expected to be trophy-only).
//   6. How many played games IGDB matches, and by what: its PlayStation
//      external_game_sources keyed by title id (CUSA…/PPSA…), by title id
//      without its _00, or by concept id; then, for the rest, an exact name on
//      a PlayStation platform. Needs TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET
//      (the same Twitch app as Vercel's); skipped without them. IGDB is public
//      data, so its samples are printed whole.
//
// RUN log (record what each run settled here, as probe-trakt.mjs does):
//   RUN 1 (2026-12-17, the manager's account): every call answered 200, and
//     no rate-limit header came back on any of them.
//     - Sign-in works as psn-api does it. The access token lasts 1 hour, the
//       refresh token only 10 DAYS (refresh_token_expires_in 863999), not the
//       two months often quoted. A refresh did NOT rotate the refresh token
//       and reported 10 days again; whether that extends its life is untested.
//       A sync that runs within 10 days of the last can refresh, or sign in
//       from the NPSSO each time; how long an NPSSO lasts is still unknown.
//     - Played games carry play time: playDuration is ISO 8601 (PT169H6M32S),
//       present and parseable on all 331, 0 on 5. Also playCount,
//       firstPlayedDateTime, lastPlayedDateTime, imageUrl and concept.media
//       images on every title. Total 4,126 hours.
//     - History goes back to PS4 launch (first played 2013-11-19); nothing
//       older: PS3 and Vita games appear only as trophy titles, without play
//       time. Newest first by lastPlayedDateTime, 200 a page (2 pages).
//     - Categories: the default ps4_game,ps5_native_game read 331 (6 of them
//       `unknown`); with NO categories param the total is 358, the most;
//       ps4_game 234, ps5_native_game 103, pspc_game 6, unknown 6. The
//       per-category totals don't add up to either (337 vs 331); read without
//       the param.
//     - One game can be several titles: 15 concepts have 2 title ids (PS4 and
//       PS5 versions, e.g. Modern Warfare III), one has 3. Group by concept.id.
//     - service: none_purchased / none(purchased) (bought), ps_plus, other.
//     - Trophy titles: 381 in one page (limit 800), platforms PS5, PS4,
//       PSVITA, PS3, PSPC and combinations. 122 names aren't in the played
//       list: 63 PS3, the Vita ones, and PS4/PS5 games whose two names differ
//       ("Grounded" vs "Grounded PS4® & PS5®"). Matching by name is
//       unreliable.
//   RUN 2 (2026-12-18, same NPSSO as RUN 1, a day later): sign-in still
//     works; tokens as RUN 1 (1 hour / 10 days, no rotation). No categories
//     param: 358 titles, 342 games by concept.
//     - IGDB matches by CONCEPT ID: source 36 "Playstation Store US" (16,030
//       entries) keeps the concept id as `uid` (its url is
//       store.playstation.com/en-us/concept/<id>). 308 of 342 games matched
//       that way (89% of play time). Title ids (CUSA…/PPSA…, with or without
//       _00) match nothing. No other PlayStation source.
//     - Of the other 34, an exact cleaned name on a PlayStation platform found
//       one game for 15 and none for 19; never several. The 19 are nearly all
//       apps (Netflix 244h, Prime Video 221h, IGN, Hulu, YouTube, Disney+…),
//       which is why only 90% of play time matches; real games left:
//       Unmechanical: Extended, Invasion!, Marathon Server Slam, PlayStation
//       VR Demo Disc.
//     - Spot check of the 12 most played id matches: all right (Dragon Age:
//       Inquisition, The Witcher 3, Baldur's Gate 3, Elden Ring…).
//   RUN 3 (2026-12-31, the same NPSSO as RUN 1, saved 2026-12-17: 14 days
//     on, past the refresh token's 10): sign-in from the NPSSO still works
//     ("authorize" 302 with an access code; tokens as RUN 1, 1 hour / 10
//     days, no rotation). So an NPSSO outlives the refresh token, and signing
//     in from it every run (psnimport.mjs) is right; it lasts at least two
//     weeks, its real life still unknown (re-check if a run reports it
//     expired). 358 titles, 342 games; 308 matched by concept id, 323 with
//     one-match names, as RUN 2. No token in the log.

const AUTH_BASE = 'https://ca.account.sony.com/api/authz/v3/oauth';
const CLIENT_ID = '09515159-7237-4370-9b40-3806e67c0891';
const REDIRECT_URI = 'com.scee.psxandroid.scecompcall://redirect';
const SCOPE = 'psn:mobile.v2.core psn:clientapp';
// The PlayStation App's own client id:secret, base64 (psn-api's value).
const BASIC = 'Basic MDk1MTUxNTktNzIzNy00MzcwLTliNDAtMzgwNmU2N2MwODkxOnVjUGprYTV0bnRCMktxc1A=';
const GAMES_BASE = 'https://m.np.playstation.com/api/gamelist/v2/users';
const TROPHY_BASE = 'https://m.np.playstation.com/api/trophy';
// RUN 1: no categories param reads the most (358 vs 331), so that is the default.
const DEFAULT_CATEGORIES = '';
const MAX_PAGES = 20; // a cap, so a paging bug can't hammer Sony

const FULL = process.env.PROBE_FULL === 'true';
// GitHub Actions hides a value from the rest of the log once it is masked.
const mask = (v) => { if (v && process.env.GITHUB_ACTIONS) console.log(`::add-mask::${v}`); };

// ISO 8601 durations as Sony sends them (PT228H56M33S) → hours.
export function durationHours(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(iso || '');
  if (!m) return null;
  const [, d, h, min, s] = m.map((x) => Number(x || 0));
  return d * 24 + h + min / 60 + s / 3600;
}

async function signIn(npsso) {
  const q = new URLSearchParams({ access_type: 'offline', client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code', scope: SCOPE });
  const auth = await fetch(`${AUTH_BASE}/authorize?${q}`, { headers: { Cookie: `npsso=${npsso}` }, redirect: 'manual' });
  const location = auth.headers.get('location') || '';
  const code = new URLSearchParams(location.split('redirect/')[1] || '').get('code');
  console.log(`== authorize: HTTP ${auth.status}, ${code ? 'got an access code' : 'NO access code'}`);
  if (!code) {
    // The Location without its query (an error page path says why), never the code.
    console.error(`   redirected to: ${location.split('?')[0] || '(nowhere)'}`);
    console.error('   The NPSSO is probably expired: sign in at playstation.com, read a new one at https://ca.account.sony.com/api/v1/ssocookie and update PSN_NPSSO.');
    return null;
  }
  mask(code);
  return token({ code, redirect_uri: REDIRECT_URI, grant_type: 'authorization_code', token_format: 'jwt' }, 'token (from the access code)');
}

async function token(params, label) {
  const r = await fetch(`${AUTH_BASE}/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: BASIC }, body: new URLSearchParams(params).toString() });
  const raw = await r.json().catch(() => ({}));
  for (const k of ['access_token', 'refresh_token', 'id_token']) mask(raw[k]);
  const hours = (s) => (s ? `${s}s = ${(s / 3600).toFixed(1)}h = ${(s / 86400).toFixed(1)} days` : 'absent');
  console.log(`== ${label}: HTTP ${r.status}; access token ${raw.access_token ? 'present' : 'ABSENT'}, expires_in ${hours(raw.expires_in)}; refresh token ${raw.refresh_token ? 'present' : 'ABSENT'}, refresh_token_expires_in ${hours(raw.refresh_token_expires_in)}; scope "${raw.scope || ''}", token_type ${raw.token_type || '?'}`);
  if (!raw.access_token) { console.error(`   error: ${raw.error || '?'} ${raw.error_description || ''}`); return null; }
  return raw;
}

async function get(url, accessToken) {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } });
  const body = await r.json().catch(() => null);
  const limits = [...r.headers].filter(([k]) => /rate|limit|retry/i.test(k)).map(([k, v]) => `${k}: ${v}`).join(', ');
  return { status: r.status, body, limits };
}

const label = (t) => `${t.name || t.localizedName} [${t.category}${t.service && t.service !== 'none' ? `, ${t.service}` : ''}] ${t.playDuration ?? '(no playDuration)'} = ${(durationHours(t.playDuration) ?? 0).toFixed(1)}h, played ${t.playCount ?? '?'}×, first ${t.firstPlayedDateTime || '?'}, last ${t.lastPlayedDateTime || '?'}`;
const tally = (rows, key) => Object.entries(rows.reduce((m, r) => { const k = String(key(r)); m[k] = (m[k] || 0) + 1; return m; }, {})).map(([k, n]) => `${k} ${n}`).join(', ');

async function playedGames(at) {
  const categories = process.env.PROBE_CATEGORIES || DEFAULT_CATEGORIES;
  const titles = [];
  let offset = 0;
  let total = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const q = new URLSearchParams({ limit: '200', offset: String(offset) });
    if (categories) q.set('categories', categories);
    const r = await get(`${GAMES_BASE}/me/titles?${q}`, at);
    const got = r.body && Array.isArray(r.body.titles) ? r.body.titles.length : 0;
    console.log(`== played games page ${page} (categories=${categories || '(none)'}, offset ${offset}): HTTP ${r.status}, ${got} titles, totalItemCount ${r.body?.totalItemCount}, nextOffset ${r.body?.nextOffset}${r.limits ? `; ${r.limits}` : ''}`);
    if (r.status !== 200 || !got) { if (r.status !== 200) console.log(`   body: ${JSON.stringify(r.body).slice(0, 500)}`); break; }
    titles.push(...r.body.titles);
    total = r.body.totalItemCount;
    if (r.body.nextOffset == null || r.body.nextOffset <= offset || titles.length >= total) break;
    offset = r.body.nextOffset;
  }
  if (!titles.length) return titles;

  console.log(`\n== played games: ${titles.length} read of ${total} total`);
  console.log(`   fields on a title: ${Object.keys(titles[0]).join(', ')}`);
  if (FULL) console.log(`   first title, whole: ${JSON.stringify(titles[0], null, 2)}`);
  console.log(`   by category: ${tally(titles, (t) => t.category)}`);
  console.log(`   by service: ${tally(titles, (t) => t.service)}`);
  const timed = titles.filter((t) => durationHours(t.playDuration) != null);
  console.log(`   with a parseable playDuration: ${timed.length}; unparseable values: ${JSON.stringify([...new Set(titles.filter((t) => t.playDuration && durationHours(t.playDuration) == null).map((t) => t.playDuration))].slice(0, 5))}`);
  console.log(`   zero play time: ${timed.filter((t) => durationHours(t.playDuration) === 0).length}`);
  const sum = timed.reduce((s, t) => s + durationHours(t.playDuration), 0);
  console.log(`   total play time: ${sum.toFixed(0)} hours`);
  const firsts = titles.map((t) => t.firstPlayedDateTime).filter(Boolean).sort();
  console.log(`   first played ranges ${firsts[0]} … ${firsts[firsts.length - 1]}`);
  console.log(`   first played per year: ${tally(titles.filter((t) => t.firstPlayedDateTime), (t) => t.firstPlayedDateTime.slice(0, 4))}`);
  console.log(`   is it newest first? ${titles.every((t, i) => i === 0 || (titles[i - 1].lastPlayedDateTime || '') >= (t.lastPlayedDateTime || ''))}`);
  console.log(`   same game twice (one title id per platform or edition): ${tally(Object.values(titles.reduce((m, t) => { const k = t.concept?.id ?? t.name; (m[k] = m[k] || []).push(t); return m; }, {})).filter((g) => g.length > 1), (g) => `${g.length} ids`) || 'none'}`);
  console.log(`   has a picture: imageUrl ${titles.filter((t) => t.imageUrl).length}, concept media images ${titles.filter((t) => t.concept?.media?.images?.length).length}`);
  console.log('\n   10 most recent:');
  for (const t of titles.slice(0, 10)) console.log(`   - ${label(t)}`);
  console.log('\n   10 most played:');
  for (const t of [...timed].sort((a, b) => durationHours(b.playDuration) - durationHours(a.playDuration)).slice(0, 10)) console.log(`   - ${label(t)}`);
  console.log('\n   10 oldest first played:');
  for (const t of [...titles].filter((t) => t.firstPlayedDateTime).sort((a, b) => a.firstPlayedDateTime.localeCompare(b.firstPlayedDateTime)).slice(0, 10)) console.log(`   - ${label(t)}`);
  return titles;
}

// Other `categories` values, one title each: whether the server takes them and
// whether they find titles the default leaves out (e.g. streaming, PC).
async function otherCategories(at) {
  console.log('\n== other categories (limit 1 each)');
  for (const categories of [null, 'ps4_game', 'ps5_native_game', 'pspc_game', 'unknown']) {
    const q = new URLSearchParams({ limit: '1', offset: '0' });
    if (categories) q.set('categories', categories);
    const r = await get(`${GAMES_BASE}/me/titles?${q}`, at);
    const err = r.status !== 200 ? ` ${JSON.stringify(r.body).slice(0, 200)}` : '';
    console.log(`   ${categories ?? '(no categories param)'}: HTTP ${r.status}, totalItemCount ${r.body?.totalItemCount ?? '-'}${err}`);
  }
}

async function trophyTitles(at, played) {
  const rows = [];
  let offset = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await get(`${TROPHY_BASE}/v1/users/me/trophyTitles?limit=800&offset=${offset}`, at);
    const got = r.body && Array.isArray(r.body.trophyTitles) ? r.body.trophyTitles.length : 0;
    console.log(`\n== trophy titles page ${page} (offset ${offset}): HTTP ${r.status}, ${got} titles, totalItemCount ${r.body?.totalItemCount}, nextOffset ${r.body?.nextOffset}${r.limits ? `; ${r.limits}` : ''}`);
    if (r.status !== 200 || !got) { if (r.status !== 200) console.log(`   body: ${JSON.stringify(r.body).slice(0, 500)}`); break; }
    rows.push(...r.body.trophyTitles);
    if (r.body.nextOffset == null || rows.length >= r.body.totalItemCount) break;
    offset = r.body.nextOffset;
  }
  if (!rows.length) return;
  console.log(`   fields on a trophy title: ${Object.keys(rows[0]).join(', ')}`);
  if (FULL) console.log(`   first trophy title, whole: ${JSON.stringify(rows[0], null, 2)}`);
  console.log(`   by platform: ${tally(rows, (t) => t.trophyTitlePlatform)}`);
  console.log(`   100% complete: ${rows.filter((t) => t.progress === 100).length}; earned a platinum: ${rows.filter((t) => t.earnedTrophies?.platinum).length}`);
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const playedNames = new Set(played.map((t) => norm(t.name || t.localizedName)));
  const missing = rows.filter((t) => !playedNames.has(norm(t.trophyTitleName)));
  console.log(`   trophy titles whose name is not in the played list: ${missing.length} (by platform: ${tally(missing, (t) => t.trophyTitlePlatform) || 'none'})`);
  for (const t of missing.slice(0, 10)) console.log(`   - ${t.trophyTitleName} [${t.trophyTitlePlatform}] ${t.progress}%, last updated ${t.lastUpdatedDateTime}`);
}

// ---- 6. IGDB matching ----------------------------------------------------------
const IGDB = 'https://api.igdb.com/v4';
const PS_PLATFORMS = [48, 167, 9, 46, 8, 38, 165, 390]; // PS4, PS5, PS3, Vita, PS2, PSP, PSVR, PSVR2
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const quote = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
// A PlayStation name as IGDB would spell it: no ™®©, no "PS4 & PS5" or
// "PS4™" tags, no trailing edition words in brackets.
export function cleanName(name) {
  return String(name || '')
    .replace(/[™®©]/g, '')
    .replace(/\s*[-–—:]?\s*\(?(PS4|PS5|PlayStation\s*[45])(\s*(&|and|\/)\s*(PS4|PS5|PlayStation\s*[45]))?\s*(Edition|Version)?\)?\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function igdbMatching(played) {
  const cid = (process.env.TWITCH_CLIENT_ID || '').trim();
  const secret = (process.env.TWITCH_CLIENT_SECRET || '').trim();
  if (!played.length) return;
  if (!cid || !secret) { console.log('\n== IGDB matching: SKIPPED (no TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET secrets in GitHub).'); return; }
  mask(secret);
  const tok = await fetch(`https://id.twitch.tv/oauth2/token?${new URLSearchParams({ client_id: cid, client_secret: secret, grant_type: 'client_credentials' })}`, { method: 'POST' });
  const tokBody = await tok.json().catch(() => ({}));
  if (!tok.ok || !tokBody.access_token) { console.log(`\n== IGDB matching: Twitch token refused (HTTP ${tok.status}).`); return; }
  mask(tokBody.access_token);
  const igdb = async (endpoint, body) => {
    await pause(350); // IGDB answers 429 to back-to-back requests (probe-igdb)
    const r = await fetch(`${IGDB}/${endpoint}`, { method: 'POST', headers: { 'Client-ID': cid, Authorization: `Bearer ${tokBody.access_token}`, 'Content-Type': 'text/plain' }, body });
    const json = await r.json().catch(() => null);
    if (!r.ok) throw new Error(`IGDB ${endpoint} HTTP ${r.status}: ${JSON.stringify(json).slice(0, 200)}`);
    return json;
  };

  // One game per concept (RUN 1: a PS4 and a PS5 title id can share one).
  const concepts = new Map();
  for (const t of played) {
    const k = String(t.concept?.id ?? `name:${t.name}`);
    const c = concepts.get(k) || { key: k, conceptId: t.concept?.id ?? null, name: t.name || t.localizedName, titleIds: [], hours: 0 };
    if (t.titleId) c.titleIds.push(t.titleId);
    c.hours += durationHours(t.playDuration) || 0;
    concepts.set(k, c);
  }
  const all = [...concepts.values()];
  const totalHours = all.reduce((s, c) => s + c.hours, 0);
  console.log(`\n== IGDB matching: ${all.length} games (concepts) from ${played.length} titles`);
  console.log(`   title id shapes: ${tally(played.filter((t) => t.titleId), (t) => t.titleId.replace(/\d/g, '9'))}`);

  try {
    const sources = await igdb('external_game_sources', 'fields id, name; limit 200;');
    const ps = sources.filter((s) => /playstation|psn|sony/i.test(s.name));
    console.log(`   IGDB external_game_sources: ${sources.length}; PlayStation-like: ${ps.map((s) => `${s.id} ${s.name}`).join('; ') || 'NONE'}`);
    for (const src of ps) {
      const sample = await igdb('external_games', `fields uid, url, name, game, platform; where external_game_source = ${src.id}; sort id desc; limit 5;`);
      const count = await igdb('external_games/count', `where external_game_source = ${src.id};`);
      console.log(`   source ${src.id} (${src.name}): ${count?.count ?? '?'} entries; newest 5: ${JSON.stringify(sample)}`);
    }

    // By key, every PlayStation source at once.
    const keyForms = {
      titleId: (c) => c.titleIds,
      'titleId without _00': (c) => c.titleIds.map((id) => id.replace(/_\d\d$/, '')),
      conceptId: (c) => (c.conceptId != null ? [String(c.conceptId)] : []),
    };
    const matched = new Map(); // concept key -> { game, form, source }
    const byForm = {};
    for (const [form, keysOf] of Object.entries(keyForms)) {
      const owner = new Map();
      for (const c of all) for (const k of keysOf(c)) owner.set(k, c);
      const keys = [...owner.keys()];
      let hits = 0;
      for (let i = 0; i < keys.length; i += 300) {
        const chunk = keys.slice(i, i + 300);
        const rows = await igdb('external_games', `fields game, uid, external_game_source; where external_game_source = (${ps.map((s) => s.id).join(',') || 0}) & uid = (${chunk.map(quote).join(',')}); limit 500;`);
        for (const r of rows) {
          const c = owner.get(r.uid);
          if (!c || !r.game) continue;
          hits++;
          if (!matched.has(c.key)) matched.set(c.key, { game: r.game, form, source: r.external_game_source });
        }
      }
      byForm[form] = hits;
    }
    // A URL holding the concept id (store.playstation.com/…/concept/<id>), for a handful.
    const urlTry = all.filter((c) => c.conceptId != null && !matched.has(c.key)).slice(0, 5);
    let urlHits = 0;
    for (const c of urlTry) {
      const rows = await igdb('external_games', `fields game, url; where url ~ *"/concept/${c.conceptId}"*; limit 3;`);
      if (rows.length) { urlHits++; console.log(`   url has concept/${c.conceptId} (${c.name}): ${JSON.stringify(rows)}`); }
    }
    const idHours = all.filter((c) => matched.has(c.key)).reduce((s, c) => s + c.hours, 0);
    console.log(`   by key: ${matched.size} of ${all.length} games matched (${Math.round((100 * matched.size) / all.length)}%, ${Math.round((100 * idHours) / (totalHours || 1))}% of play time); uid hits by form: ${Object.entries(byForm).map(([f, n]) => `${f} ${n}`).join(', ')}; by source: ${tally([...matched.values()], (m) => m.source) || 'none'}`);
    console.log(`   concept id in a URL (tried ${urlTry.length} unmatched): ${urlHits}`);

    // The rest by an exact (case-blind) cleaned name on a PlayStation platform.
    const rest = all.filter((c) => !matched.has(c.key)).sort((a, b) => b.hours - a.hours);
    const byName = { one: [], several: [], none: [] };
    for (const c of rest.slice(0, 250)) {
      const name = cleanName(c.name);
      const rows = await igdb('games', `fields name, platforms, first_release_date; where name ~ ${quote(name)} & platforms = (${PS_PLATFORMS.join(',')}); limit 5;`);
      const bucket = rows.length === 1 ? 'one' : rows.length ? 'several' : 'none';
      byName[bucket].push({ c, name, rows });
    }
    const nameHours = byName.one.reduce((s, x) => s + x.c.hours, 0);
    console.log(`   by exact name (${Math.min(rest.length, 250)} tried): one match ${byName.one.length}, several ${byName.several.length}, none ${byName.none.length}; with one-match names, ${matched.size + byName.one.length} of ${all.length} games, ${Math.round((100 * (idHours + nameHours)) / (totalHours || 1))}% of play time`);
    console.log(`   name cleaning changed: ${rest.filter((c) => cleanName(c.name) !== c.name).slice(0, 10).map((c) => `"${c.name}" → "${cleanName(c.name)}"`).join('; ') || 'nothing'}`);
    console.log(`   several, e.g.: ${byName.several.slice(0, 8).map((x) => `${x.name} → ${x.rows.map((r) => `${r.name} (${r.first_release_date ? new Date(r.first_release_date * 1000).getUTCFullYear() : '?'})`).join(' / ')}`).join('; ') || 'none'}`);
    console.log(`   no match, most played first: ${byName.none.slice(0, FULL ? 60 : 25).map((x) => `${x.c.name} (${x.c.hours.toFixed(1)}h)`).join('; ') || 'none'}`);

    // Spot check the id matches: PlayStation name → IGDB name.
    const sample = all.filter((c) => matched.has(c.key)).sort((a, b) => b.hours - a.hours).slice(0, 12);
    if (sample.length) {
      const back = await igdb('games', `fields name; where id = (${sample.map((c) => matched.get(c.key).game).join(',')}); limit 20;`);
      const byId = new Map(back.map((g) => [g.id, g.name]));
      console.log(`   spot check, most played id matches (PlayStation → IGDB): ${sample.map((c) => `${c.name} → ${byId.get(matched.get(c.key).game) || '?'} [${matched.get(c.key).form}]`).join('; ')}`);
    }
  } catch (err) {
    console.log(`\n== IGDB matching failed: ${err.message}`);
  }
}

async function main() {
  const npsso = process.env.PSN_NPSSO;
  if (!npsso) { console.error('PSN_NPSSO is not set: add it as a repository secret (see probe-psn.yml).'); process.exitCode = 1; return; }
  mask(npsso);
  const first = await signIn(npsso);
  if (!first) { process.exitCode = 1; return; }

  // A refresh, as a sync would do between NPSSO sign-ins: does it work, and
  // does it hand back a new refresh token (which then has to be saved)?
  const again = await token({ refresh_token: first.refresh_token, grant_type: 'refresh_token', token_format: 'jwt', scope: SCOPE }, 'token (refreshed)');
  if (again) console.log(`   refresh token rotated: ${again.refresh_token ? again.refresh_token !== first.refresh_token : 'no new one sent'}`);
  const at = (again || first).access_token;

  const played = await playedGames(at);
  await otherCategories(at);
  await trophyTitles(at, played);
  await igdbMatching(played);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
