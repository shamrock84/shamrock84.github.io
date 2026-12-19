// What the Epic Games Store answers for the manager's account: the first step
// toward myGames (mygames.html) importing Epic games and play time. Epic has
// no public API for a player's library; these are the endpoints the Epic
// launcher itself uses, as the open-source launcher Legendary calls them
// (github.com/legendary-gl/legendary, legendary/api/egs.py: the hosts, the
// launcher's client id:secret, the sign-in and the library paging are copied
// from it). Play time is Playnite's Epic library plugin's endpoint. Nothing
// here is Epic documentation, so this run is what settles them. Epic's hosts
// are unreachable from the sandbox this repo is edited in, so it runs in
// GitHub Actions (probe-epic.yml).
//
// Sign-in: EPIC_AUTH_CODE (a repository secret) is a one-time authorization
// code. Signed in at epicgames.com, open
//   https://www.epicgames.com/id/api/redirect?clientId=34a02cf8f4414e29b15921876da36f9a&responseType=code
// and copy "authorizationCode" from the JSON it shows. It is single-use and
// expires within minutes, so run the probe right after saving it. It goes to
// Epic only (code → access + refresh tokens); no token, code or account id is
// ever printed: each is masked in the log.
//
// Read-only: two sign-in calls, then GETs (library pages, one catalog request
// per namespace, play time).
//
// The log is PUBLIC (this is a public repository): it lists game titles and
// play time, never anything that signs in.
//
// What it is meant to settle:
//   1. Does the launcher's sign-in work from a code, and how long does it last
//      (expires_in, refresh_expires) — does a refresh rotate the refresh token?
//   2. The library: how many records, what kinds (games, DLC, apps, Unreal
//      assets), and which fields identify a game (namespace, catalogItemId,
//      appName).
//   3. The catalog: titles, categories, release dates, DLC → main game.
//   4. Play time: does the playtime endpoint answer, in what unit, with a
//      last-played date or not, keyed by what?
//   5. How many games IGDB matches, and by which key: its Epic
//      external_game_sources keyed by catalog id, namespace, app name or store
//      slug; then an exact name on PC. Needs TWITCH_CLIENT_ID /
//      TWITCH_CLIENT_SECRET (skipped without them). IGDB is public data, so its
//      samples are printed whole.
//
// RUN log (record what each run settled here, as probe-psn.mjs does):
//   RUN 1 (2026-12-19, the manager's account; two earlier tries failed on an
//     expired code, `authorization_code_not_found`): every call answered 200.
//     - Sign-in works from the code. The access token lasts 36 HOURS, the
//       refresh token 365 DAYS (refresh_expires 31540000), and a refresh
//       ROTATES it (single-use, like Trakt's: save the new one first). So an
//       import can sign in once and refresh for a year.
//     - Library: 424 records in 4 pages (~100 each, cursor), all recordType
//       APPLICATION, sandboxType PUBLIC, every one with an appName; 359
//       namespaces; no Unreal assets. Acquired 2018–2026, mostly 2023–2026
//       (Epic's free games).
//     - Catalog: one bulk request per namespace, all 200; 410 items. A game
//       is in BOTH `games` and `applications` (388 applications, 380 games),
//       so RUN 1's filter (no `applications`) kept none: fixed to `games`, no
//       mainGameItem, no addons/digitalextras. 38 have mainGameItem (DLC).
//       No product slug in customAttributes. releaseInfo dates on only 86.
//     - Play time: /playtime/account/<id>/all answered 200 with NO rows.
//       Whether play time exists at all is open (RUN 2 tries per-artifact).
//     - IGDB: source 26 "Epic Games Store", 11,371 entries; uid is 32 hex
//       characters (like Epic's ids), url store.epicgames.com/en-US/p/<slug>.
//       Which Epic id it is: RUN 2, now that games get through.
//   RUN 2 (2026-12-19, a fresh code): tokens, library and catalog as RUN 1.
//     - 383 base games once `applications` no longer excludes them (category
//       sets: applications+games 291, +public 87; addons 20).
//     - Play time: /all again 200 and empty; playtime/account/<id> is 405
//       (not a GET); per artifact (…/artifact/<appName>) answers 200 with
//       totalTime 0 for the 8 most recently acquired, likely never played.
//       Whether ANY game has time is still open: RUN 3 asks every base game.
//     - IGDB source 26: NO Epic id we hold matches its uid (catalogItemId,
//       namespace, appName, productId all 0 hits); the catalog has no store
//       slug. By exact name on PC: one game for 200 of 250, several for 10
//       (Fortnite, GRIME, LOVE…), none for 40, mostly tools and editions
//       (Football Manager editors, a soundtrack, PTR/beta builds, "– Game of
//       the Year Edition"). RUN 3 reads IGDB's uid for name matches to see
//       what it is.

const OAUTH = 'https://account-public-service-prod03.ol.epicgames.com/account/api/oauth/token';
const LIBRARY = 'https://library-service.live.use1a.on.epicgames.com/library/api/public';
const CATALOG = 'https://catalog-public-service-prod06.ol.epicgames.com/catalog/api/shared/namespace';
// The Epic launcher's own client id:secret (Legendary's _user_basic / _pw_basic).
const BASIC = `Basic ${Buffer.from('34a02cf8f4414e29b15921876da36f9a:daafbccc737745039dffe53d94fc76cf').toString('base64')}`;
const UA = 'UELauncher/11.0.1-14907503+++Portal+Release-Live Windows/10.0.19041.1.256.64bit';
const MAX_PAGES = 30; // a cap, so a paging bug can't hammer Epic
const MAX_CATALOG = 400; // catalog requests, one per namespace
const FULL = process.env.PROBE_FULL === 'true';
const mask = (v) => { if (v && process.env.GITHUB_ACTIONS) console.log(`::add-mask::${v}`); };
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const tally = (rows, key) => Object.entries(rows.reduce((m, r) => { const k = String(key(r)); m[k] = (m[k] || 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');
const span = (s) => (s ? `${s}s = ${(s / 3600).toFixed(1)}h = ${(s / 86400).toFixed(1)} days` : 'absent');

async function token(params, label) {
  const r = await fetch(OAUTH, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: BASIC, 'User-Agent': UA }, body: new URLSearchParams({ ...params, token_type: 'eg1' }).toString() });
  const raw = await r.json().catch(() => ({}));
  for (const k of ['access_token', 'refresh_token', 'account_id', 'displayName', 'in_app_id', 'device_id']) mask(raw[k]);
  console.log(`== ${label}: HTTP ${r.status}; access token ${raw.access_token ? 'present' : 'ABSENT'}, expires_in ${span(raw.expires_in)}; refresh token ${raw.refresh_token ? 'present' : 'ABSENT'}, refresh_expires ${span(raw.refresh_expires)}; client ${raw.client_id || '?'}, token_type ${raw.token_type || '?'}`);
  console.log(`   fields: ${Object.keys(raw).join(', ')}`);
  if (!raw.access_token) {
    console.error(`   error: ${raw.errorCode || '?'} ${raw.errorMessage || ''}`);
    if (raw.errorCode === 'errors.com.epicgames.oauth.corrective_action_required') console.error(`   Epic wants an action first (${raw.correctiveAction}): open ${raw.continuationUrl}`);
    if (/authorization_code|invalid_grant/i.test(raw.errorCode || '')) console.error('   The code is used or expired: get a fresh one (see probe-epic.yml) and run again straight away.');
    return null;
  }
  return raw;
}

async function get(url, at) {
  await pause(150);
  const r = await fetch(url, { headers: { Authorization: `bearer ${at}`, 'User-Agent': UA } });
  const body = await r.json().catch(() => null);
  const limits = [...r.headers].filter(([k]) => /rate|limit|retry/i.test(k)).map(([k, v]) => `${k}: ${v}`).join(', ');
  return { status: r.status, body, limits };
}

async function library(at) {
  const records = [];
  let cursor = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const q = new URLSearchParams({ includeMetadata: 'true' });
    if (cursor) q.set('cursor', cursor);
    const r = await get(`${LIBRARY}/items?${q}`, at);
    const got = r.body && Array.isArray(r.body.records) ? r.body.records.length : 0;
    console.log(`== library page ${page}: HTTP ${r.status}, ${got} records${r.limits ? `; ${r.limits}` : ''}`);
    if (r.status !== 200) { console.log(`   body: ${JSON.stringify(r.body).slice(0, 500)}`); break; }
    records.push(...(r.body.records || []));
    cursor = r.body.responseMetadata && r.body.responseMetadata.nextCursor;
    if (!cursor || !got) break;
  }
  if (!records.length) return records;
  console.log(`\n== library: ${records.length} records`);
  console.log(`   fields on a record: ${[...new Set(records.flatMap((x) => Object.keys(x)))].join(', ')}`);
  if (FULL) console.log(`   first record, whole: ${JSON.stringify(records[0], null, 2)}`);
  console.log(`   by recordType: ${tally(records, (x) => x.recordType)}`);
  console.log(`   by sandboxType: ${tally(records, (x) => x.sandboxType)}`);
  console.log(`   namespace "ue" (Unreal Marketplace assets): ${records.filter((x) => x.namespace === 'ue').length}`);
  console.log(`   distinct namespaces: ${new Set(records.map((x) => x.namespace)).size}; with an appName: ${records.filter((x) => x.appName).length}`);
  const acq = records.map((x) => x.acquisitionDate).filter(Boolean).sort();
  if (acq.length) console.log(`   acquired ${acq[0]} … ${acq[acq.length - 1]}; per year: ${tally(records.filter((x) => x.acquisitionDate), (x) => x.acquisitionDate.slice(0, 4))}`);
  return records;
}

// One bulk request per namespace (Legendary asks one item at a time; the
// endpoint takes several ids).
async function catalog(at, records) {
  const byNs = new Map();
  for (const x of records) if (x.namespace && x.catalogItemId && x.namespace !== 'ue') (byNs.get(x.namespace) || byNs.set(x.namespace, []).get(x.namespace)).push(x.catalogItemId);
  const items = new Map();
  let n = 0;
  const statuses = [];
  for (const [ns, ids] of byNs) {
    if (++n > MAX_CATALOG) { console.log(`   catalog: stopped at ${MAX_CATALOG} namespaces`); break; }
    const q = new URLSearchParams({ includeDLCDetails: 'true', includeMainGameDetails: 'true', country: 'US', locale: 'en' });
    for (const id of ids.slice(0, 50)) q.append('id', id);
    const r = await get(`${CATALOG}/${encodeURIComponent(ns)}/bulk/items?${q}`, at);
    statuses.push(r.status);
    if (r.status === 200 && r.body) for (const [id, item] of Object.entries(r.body)) items.set(id, item);
  }
  console.log(`\n== catalog: ${byNs.size} namespaces asked, HTTP ${tally(statuses, (s) => s)}; ${items.size} items`);
  if (!items.size) return items;
  const all = [...items.values()];
  console.log(`   fields on an item: ${[...new Set(all.flatMap((x) => Object.keys(x)))].join(', ')}`);
  if (FULL) console.log(`   first item, whole: ${JSON.stringify(all[0], null, 2).slice(0, 4000)}`);
  console.log(`   categories: ${tally(all.flatMap((x) => (x.categories || []).map((c) => c.path)), (p) => p)}`);
  console.log(`   category sets: ${tally(all, (x) => (x.categories || []).map((c) => c.path).sort().join('+') || '(none)')}`);
  console.log(`   with mainGameItem (DLC/add-ons): ${all.filter((x) => x.mainGameItem).length}`);
  const attrs = tally(all.flatMap((x) => Object.keys(x.customAttributes || {})), (k) => k);
  console.log(`   customAttributes keys: ${attrs.slice(0, 600)}`);
  console.log(`   with a releaseInfo date: ${all.filter((x) => (x.releaseInfo || []).some((r) => r.dateAdded)).length}; with keyImages: ${all.filter((x) => (x.keyImages || []).length).length}`);
  return items;
}

// A base game: in `games` (games are in `applications` too, RUN 1), not DLC.
const isGame = (item) => item && !item.mainGameItem && (item.categories || []).some((c) => c.path === 'games') && !(item.categories || []).some((c) => /^(addons|digitalextras)/.test(c.path));

async function playtime(at, accountId, records, items) {
  const r = await get(`${LIBRARY}/playtime/account/${accountId}/all`, at);
  const rows = Array.isArray(r.body) ? r.body : [];
  console.log(`\n== playtime (all): HTTP ${r.status}, ${rows.length} rows${r.limits ? `; ${r.limits}` : ''}`);
  if (r.status !== 200) { console.log(`   body: ${JSON.stringify(r.body).slice(0, 500).replaceAll(accountId, '<account>')}`); return rows; }
  if (!rows.length) {
    // RUN 1: /all came back empty. Try one game at a time, and the account
    // path alone, for a few library entries (most recently acquired first).
    console.log(`   body: ${JSON.stringify(r.body).slice(0, 300).replaceAll(accountId, '<account>')}`);
    const r2 = await get(`${LIBRARY}/playtime/account/${accountId}`, at);
    console.log(`   playtime/account/<id>: HTTP ${r2.status} ${JSON.stringify(r2.body).slice(0, 300).replaceAll(accountId, '<account>')}`);
    // RUN 3: every base game, one at a time (RUN 2's 8 newest were all 0).
    const picks = records.filter((x) => x.appName && isGame(items.get(x.catalogItemId))).slice(0, 400);
    const found = [];
    const codes = [];
    for (const x of picks) {
      const r3 = await get(`${LIBRARY}/playtime/account/${accountId}/artifact/${encodeURIComponent(x.appName)}`, at);
      codes.push(r3.status);
      const t = r3.body && Number(r3.body.totalTime);
      if (t > 0) found.push({ ...r3.body, accountId: undefined, artifactId: x.appName, title: items.get(x.catalogItemId).title });
    }
    console.log(`   per artifact, ${picks.length} base games: HTTP ${tally(codes, (c) => c)}; with totalTime > 0: ${found.length}`);
    if (found.length) console.log(`   fields: ${Object.keys(found[0]).join(', ')}`);
    for (const f of found.sort((a, b) => b.totalTime - a.totalTime).slice(0, 25)) console.log(`   - ${f.title}: totalTime ${f.totalTime} (${(f.totalTime / 3600).toFixed(1)}h if seconds) ${JSON.stringify({ ...f, title: undefined, artifactId: undefined, totalTime: undefined })}`);
    return found;
  }
  console.log(`   fields on a row: ${[...new Set(rows.flatMap((x) => Object.keys(x)))].join(', ')}`);
  const sample = { ...rows[0] }; delete sample.accountId;
  console.log(`   first row (account id left out): ${JSON.stringify(sample)}`);
  const byApp = new Map(records.filter((x) => x.appName).map((x) => [x.appName, x]));
  const named = (row) => { const rec = byApp.get(row.artifactId); const it = rec && items.get(rec.catalogItemId); return it ? it.title : `(artifact ${row.artifactId}, not in the library)`; };
  const joined = rows.filter((x) => byApp.has(x.artifactId)).length;
  console.log(`   artifactId joins a library appName: ${joined} of ${rows.length}`);
  const total = rows.reduce((s, x) => s + (Number(x.totalTime) || 0), 0);
  console.log(`   total totalTime ${total} (as seconds: ${(total / 3600).toFixed(0)} hours); zero: ${rows.filter((x) => !Number(x.totalTime)).length}`);
  console.log('   10 most played:');
  for (const x of [...rows].sort((a, b) => (b.totalTime || 0) - (a.totalTime || 0)).slice(0, 10)) console.log(`   - ${named(x)}: totalTime ${x.totalTime} (${((x.totalTime || 0) / 3600).toFixed(1)}h if seconds)`);
  return rows;
}

// ---- 5. IGDB matching ----------------------------------------------------------
const IGDB = 'https://api.igdb.com/v4';
const quote = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
async function igdbMatching(records, items, plays) {
  const cid = (process.env.TWITCH_CLIENT_ID || '').trim();
  const secret = (process.env.TWITCH_CLIENT_SECRET || '').trim();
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

  // The games: library records whose catalog item is a base game.
  const playByApp = new Map(plays.map((p) => [p.artifactId, Number(p.totalTime) || 0]));
  const games = records.filter((x) => isGame(items.get(x.catalogItemId))).map((x) => {
    const it = items.get(x.catalogItemId);
    const ca = it.customAttributes || {};
    const slug = (ca['com.epicgames.app.productSlug'] && ca['com.epicgames.app.productSlug'].value) || null;
    return { title: it.title, catalogItemId: x.catalogItemId, namespace: x.namespace, appName: x.appName || null, productId: x.productId || null, slug: slug && slug.replace(/\/home$/, ''), seconds: playByApp.get(x.appName) || 0 };
  });
  const totalSeconds = games.reduce((s, g) => s + g.seconds, 0);
  console.log(`\n== IGDB matching: ${games.length} base games (of ${records.length} records); ${games.filter((g) => g.seconds).length} with play time; with a product slug: ${games.filter((g) => g.slug).length}`);

  try {
    const sources = await igdb('external_game_sources', 'fields id, name; limit 200;');
    const epic = sources.filter((s) => /epic/i.test(s.name));
    console.log(`   IGDB external_game_sources: ${sources.length}; Epic-like: ${epic.map((s) => `${s.id} ${s.name}`).join('; ') || 'NONE'}`);
    for (const src of epic) {
      const sample = await igdb('external_games', `fields uid, url, name, game, platform; where external_game_source = ${src.id}; sort id desc; limit 5;`);
      const count = await igdb('external_games/count', `where external_game_source = ${src.id};`);
      console.log(`   source ${src.id} (${src.name}): ${count?.count ?? '?'} entries; newest 5: ${JSON.stringify(sample)}`);
    }
    if (!epic.length) return;
    const srcIds = epic.map((s) => s.id).join(',');

    const forms = { catalogItemId: (g) => g.catalogItemId, namespace: (g) => g.namespace, appName: (g) => g.appName, productId: (g) => g.productId, slug: (g) => g.slug };
    const matched = new Map(); // catalogItemId -> { game, form }
    const byForm = {};
    for (const [form, keyOf] of Object.entries(forms)) {
      const owner = new Map();
      for (const g of games) { const k = keyOf(g); if (k) owner.set(k, g); }
      const keys = [...owner.keys()];
      let hits = 0;
      for (let i = 0; i < keys.length; i += 300) {
        const rows = await igdb('external_games', `fields game, uid; where external_game_source = (${srcIds}) & uid = (${keys.slice(i, i + 300).map(quote).join(',')}); limit 500;`);
        for (const r of rows) { const g = owner.get(r.uid); if (g && r.game) { hits++; if (!matched.has(g.catalogItemId)) matched.set(g.catalogItemId, { game: r.game, form }); } }
      }
      byForm[form] = hits;
    }
    // A store URL holding the slug (store.epicgames.com/…/p/<slug>), for a handful.
    const urlTry = games.filter((g) => g.slug && !matched.has(g.catalogItemId)).slice(0, 5);
    let urlHits = 0;
    for (const g of urlTry) {
      const rows = await igdb('external_games', `fields game, uid, url; where external_game_source = (${srcIds}) & url ~ *${quote(`/${g.slug}`)}*; limit 3;`);
      if (rows.length) { urlHits++; console.log(`   url has /${g.slug} (${g.title}): ${JSON.stringify(rows)}`); }
    }
    const idSeconds = games.filter((g) => matched.has(g.catalogItemId)).reduce((s, g) => s + g.seconds, 0);
    console.log(`   by key: ${matched.size} of ${games.length} games (${Math.round((100 * matched.size) / (games.length || 1))}%, ${Math.round((100 * idSeconds) / (totalSeconds || 1))}% of play time); uid hits by form: ${Object.entries(byForm).map(([f, n]) => `${f} ${n}`).join(', ')}`);
    console.log(`   slug in a URL (tried ${urlTry.length} unmatched): ${urlHits}`);

    // The rest by an exact (case-blind) name on PC (IGDB platform 6).
    const rest = games.filter((g) => !matched.has(g.catalogItemId)).sort((a, b) => b.seconds - a.seconds);
    const byName = { one: [], several: [], none: [] };
    for (const g of rest.slice(0, 250)) {
      const name = String(g.title).replace(/[™®©]/g, '').replace(/\s+/g, ' ').trim();
      const rows = await igdb('games', `fields id, name, first_release_date; where name ~ ${quote(name)} & platforms = (6); limit 5;`);
      byName[rows.length === 1 ? 'one' : rows.length ? 'several' : 'none'].push({ g, name, rows });
    }
    console.log(`   by exact name on PC (${Math.min(rest.length, 250)} tried): one ${byName.one.length}, several ${byName.several.length}, none ${byName.none.length}`);
    // RUN 2: no id of ours matched source 26's uid. For a few name matches,
    // IGDB's own Epic entry next to the ids we hold (Epic's public catalog
    // ids, not the account's), to see what its uid is.
    const look = byName.one.slice(0, 6);
    if (look.length) {
      const rows = await igdb('external_games', `fields game, uid, url, name; where external_game_source = (${srcIds}) & game = (${look.map((x) => x.rows[0].id).join(',')}); limit 50;`);
      for (const x of look) {
        const mine = rows.filter((r) => r.game === x.rows[0].id);
        console.log(`   ${x.g.title}: ours namespace ${x.g.namespace}, catalogItemId ${x.g.catalogItemId}, productId ${x.g.productId}, appName ${x.g.appName}; IGDB ${mine.length ? mine.map((r) => `uid ${r.uid} url ${r.url}`).join(' | ') : 'has no Epic entry'}`);
      }
    }
    console.log(`   several, e.g.: ${byName.several.slice(0, 8).map((x) => `${x.name} → ${x.rows.map((r) => `${r.name} (${r.first_release_date ? new Date(r.first_release_date * 1000).getUTCFullYear() : '?'})`).join(' / ')}`).join('; ') || 'none'}`);
    console.log(`   no match: ${byName.none.slice(0, FULL ? 80 : 30).map((x) => x.g.title).join('; ') || 'none'}`);

    // Spot check the key matches: Epic title → IGDB name.
    const sample = games.filter((g) => matched.has(g.catalogItemId)).sort((a, b) => b.seconds - a.seconds).slice(0, 12);
    if (sample.length) {
      const back = await igdb('games', `fields name; where id = (${sample.map((g) => matched.get(g.catalogItemId).game).join(',')}); limit 20;`);
      const byId = new Map(back.map((x) => [x.id, x.name]));
      console.log(`   spot check (Epic → IGDB): ${sample.map((g) => `${g.title} → ${byId.get(matched.get(g.catalogItemId).game) || '?'} [${matched.get(g.catalogItemId).form}]`).join('; ')}`);
    }
  } catch (err) {
    console.log(`\n== IGDB matching failed: ${err.message}`);
  }
}

async function main() {
  const code = (process.env.EPIC_AUTH_CODE || '').trim();
  if (!code) { console.error('EPIC_AUTH_CODE is not set: add it as a repository secret (see probe-epic.yml).'); process.exitCode = 1; return; }
  mask(code);
  const first = await token({ grant_type: 'authorization_code', code }, 'token (from the authorization code)');
  if (!first) { process.exitCode = 1; return; }
  // A refresh, as an import would between runs: does it work, and does it
  // hand back a new refresh token (which then has to be saved, as Trakt's)?
  const again = await token({ grant_type: 'refresh_token', refresh_token: first.refresh_token }, 'token (refreshed)');
  if (again) console.log(`   refresh token rotated: ${again.refresh_token ? again.refresh_token !== first.refresh_token : 'no new one sent'}`);
  const at = (again || first).access_token;
  const accountId = first.account_id;

  const records = await library(at);
  const items = records.length ? await catalog(at, records) : new Map();
  const plays = accountId ? await playtime(at, accountId, records, items) : [];
  if (items.size) {
    const games = records.filter((x) => isGame(items.get(x.catalogItemId)));
    console.log(`\n== base games (catalog category games, no mainGameItem): ${games.length}`);
    console.log(`   e.g.: ${games.slice(0, 15).map((x) => items.get(x.catalogItemId).title).join('; ')}`);
    await igdbMatching(records, items, plays);
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.env.PROBE_MOCK) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
