// Vercel serverless function behind the Admin tab of index.html (myFAM, the
// melbostads.com home page): its Tasks card and its Quick Links card, the same
// two features as vikings.html's and bangers.html's Admin tabs.
//
// Unlike api/bangers.js there is no committed file here: the Family tab has no
// data yet, so this endpoint is the Upstash-backed half only. Both resources
// are NOT in the repo: they change constantly and tasks are private, so they
// live in the Upstash store (resolveStore in plans.js) under their own keys,
// apart from the Vikings page's, the Bangers page's and myFFL's. They go
// through `?resource=tasks` / `?resource=quicklinks`, and the validators,
// per-task patch and link normalisation are vikings.js's own, imported so the
// pages can never disagree about a task or a link.
//
// Access: the quick-links GET is public (logged-out visitors see the toolbar),
// the tasks GET needs the Bearer token, and every POST does.
//
// mybooks.html (myBooks) rides here too, for the same reason: its Admin tab's
// Tasks and Quick Links are `?resource=bookstasks` / `?resource=booksquicklinks`,
// keys `books:*`, with the same gating (quick-links GET public, the rest
// login-gated). Its reading data is not here: that is data/books.json.
// myBooks' Hardcover calls go through here too, all POST and login-gated
// (api/_lib/bookupdate.mjs; HARDCOVER_TOKEN Vercel variable, 503 when unset;
// no store involved): `resource=bookupdate` ({ userBookId, pages?|percent?,
// review?, rating? }) sets progress and the review of a Currently Reading
// book, or finishes it with a rating (Hardcover marks a rated book Read);
// `resource=booksearch` ({ query }) searches Hardcover for the Add a book
// panels; `resource=bookadd` ({ bookId, shelf?, finished?, rating? }) adds a
// book to Want to Read, Reading, Paused, Did not finish or Read (with an
// optional finish date and rating), only if it is not
// in the library at all (adding would move it); `resource=bookresume`
// ({ userBookId }) moves a Want to Read, Paused or Did Not Finish book to
// Currently Reading (the page's Reading and Resume buttons);
// `resource=bookpause` ({ userBookId }) moves Currently Reading to Paused;
// `resource=bookstop` ({ userBookId }) moves Reading or Paused to Did Not
// Finish; `resource=bookrate` ({ userBookId, rating }) re-rates a Read book;
// `resource=bookremove` ({ userBookId }) deletes a bare Want to Read row.
// `resource=booksdiscover` is myBooks' Discover card (api/_lib/booksdiscover.mjs):
// GET public → { anticipated, popular, at, errors, stale, ignored }, cached 6
// hours in the store; POST { action: 'ignore' | 'unignore', bookId }
// login-gated → { ignored }.
//
// mytv.html (myTV) rides here as well: its Admin tab's Tasks and Quick Links
// are `?resource=tvtasks` / `?resource=tvquicklinks`, keys `tv:*`, same gating.
// mygames.html (myGames) too: Tasks and Quick Links are
// `?resource=gamestasks` / `?resource=gamesquicklinks`, keys `games:*`, same
// gating. `resource=gamesearch` (POST only, login-gated) is the Games tab's
// Add a game search, on IGDB (api/_lib/igdb.mjs; TWITCH_CLIENT_ID and
// TWITCH_CLIENT_SECRET Vercel variables): { query } → { search: { query,
// results } }. `resource=gameslist` is the manager's own lists (Playing, Want
// to play; api/_lib/gamelist.mjs, one Upstash hash `games:list`): GET is
// public, POST { action: 'set', game, status } | { action: 'remove', igdbId }
// | { action: 'rate', igdbId, rating } (0–10, 0 clears; `games:ratings`) is
// login-gated, and every answer is the whole list, { games }, each game with
// its rating.
// `resource=gamesrefresh` (POST) is the Steam and PlayStation import
// (api/_lib/steamimport.mjs, psnimport.mjs; STEAM_API_KEY, STEAM_ID and
// PSN_NPSSO Vercel variables): cron-job.org's call with
// GAMETIME_CHECK_SECRET as a Bearer header, or the Admin tab's button with a
// login; { action: 'status' } (login) reads the last run's outcome instead
// (and whether Epic is signed in). { action: 'epic-connect', code } (login)
// exchanges Epic's one-time code and keeps only the refresh token
// (api/_lib/epicimport.mjs); { action: 'epic-disconnect' } forgets it. Epic
// feeds the Library only, never the lists.
// `resource=gamessettings` is the Admin tab's Platforms card
// (api/_lib/gamesettings.mjs): GET public → { settings, choices }, POST
// { settings } login-gated, replacing the document whole. Its steamImport,
// psnImport and epicImport switches leave that source out of gamesrefresh
// (all off: a no-op that says so).
// `resource=gameslibrary` (GET, public) is the Library card
// (api/_lib/gameslibrary.mjs): every game in the imported libraries with
// IGDB's details, its play time, rating and list → { games, missing }. It
// reads only the store; the import fills the details.
// `resource=gamesdiscover` is the Discover card (api/_lib/gamesdiscover.mjs):
// GET public → { anticipated, popular, at, errors, ignored }, IGDB's lists
// for the ticked platforms, cached 6 hours; POST { action: 'ignore' |
// 'unignore', igdbId } login-gated → { ignored }.
// `resource=tvtrakt` (POST only, login-gated) is myTV's link to Trakt
// (api/_lib/trakt.mjs; TRAKT_CLIENT_ID Vercel variable, no secret: PKCE):
// { action: 'start' | 'poll' | 'status' | 'disconnect' } connects the account
// from the Admin tab, and { action: 'get', path } is a read-only pass-through
// (GET, allowlisted paths) for scripts/probe-trakt.mjs and the page;
// { action: 'history-add' | 'watchlist-add' | 'drop', shows } are the only
// writes (validated, rebuilt; see trakt.mjs), for the Television Time import.
// { action: 'shows', refresh? } is the Shows tab's whole model, built and
// cached server-side (api/_lib/tvshows.mjs); a write clears the cache.
// { action: 'watched', show, season, number } and { action: 'unwatched', …,
// historyId } are its watched button and Undo: one play added, or removed by
// its history id, and the cached model patched (tvshows.mjs markWatched).
// { action: 'search', query } is the Shows tab's show search (Trakt's, with
// posters), and { action: 'watchlist', show } its "+ Watchlist"; its
// "✓ S01E01" is `watched`. A ✓ on a show on the watchlist sends `unlist: true`
// (it leaves the watchlist; its Undo sends `relist: true`).
// { action: 'start-show', show } is Want to watch's Start (to Watching, no play),
// { action: 'unstart-show', show } is its Undo,
// { action: 'drop-show', show } the Watching card's stop button (to Did
// not finish), { action: 'restore-show', show } the Dropped card's Restore, and
// { action: 'rate', show, rating } a show's stars (Trakt's 1–10; 0 clears).
// { action: 'anticipated-ignore', show, ignore? } is the Anticipated card's −
// (ignore: false is its Undo); stored here, nothing goes to Trakt.
// { action: 'hold', show, season, until, weekly?, premiere? } holds a non-US
// show's season until its US date, or (weekly) one episode a week from its US
// premiere, which drops `premiere` episodes at once (default 1; until: null
// clears); stored here, nothing goes to Trakt.
// { action: 'dropped-restore-watched', dryRun? } un-drops every dropped show
// with every aired episode watched (scripts/restore-watched-dropped.mjs);
// it only lists them unless dryRun is false.
// { action: 'watchlist-clear-started', dryRun? } takes every show with a play
// off the watchlist (a one-off, scripts/clear-watchlist-started.mjs); it only
// lists them unless dryRun is false.
// The Trakt tokens live in the store (tv:trakt:*) and never leave the server.
//
// `resource=sitebadges` (login-gated both ways) is the counts on the header
// switcher's logos (site-switcher.js): GET → { counts: { <site key>: { tasks,
// problems? } } }, every site's open tasks in one read. The one place that
// reads across the sites' task keys, and it only ever answers counts. myFFL's
// Problems Digest is computed in myffl.html (it needs the live game states),
// so POST { problems } is that page reporting its own count, kept in
// `myffl:problems`; it is as fresh as the last time myFFL was open, on any device.
//
// fish.html's Photos tab reads its own album through `?resource=fishphotos`: same
// code and cache rules, but the token is the FISH_PHOTOS_ALBUM Vercel variable
// and the cache entry is separate from myFAM's.
// (FISH_PHOTOS_ALBUM is set in Vercel production, and must be an old-style token
// from a Public Website link, https://www.icloud.com/sharedalbum/#<token>: the newer
// photos.icloud.com/shared/album/055-… links 404 on this API. A change to it needs a deploy.)
//
// `?resource=taskfile` holds the files attached to any site's tasks, login-gated
// both ways (api/_lib/taskfiles.mjs).
// `?resource=alltasks` (GET only) is every site's open tasks in one read, for
// scripts/fetch-all-tasks.mjs. These two reads also take the read-only key
// (tasksKeyOk in api/_lib/auth.mjs); nothing else does.
//
// A third resource, `?resource=photos`, is the Photos card's public iCloud
// Shared Album (api/_lib/sharedalbum.mjs). It touches no store, needs no login
// (the Family tab is public, and the album link is already shareable) and reads
// the album token from the FAM_PHOTOS_ALBUM Vercel variable, so the token stays
// out of the repo and the page source. Its cache is tied to when Apple's signed
// image links expire (see photoCacheMs), and `&refresh=1` skips it and needs the
// Bearer token.
//
// `?resource=calendar` is the Calendar card's public iCloud calendar feed
// (api/_lib/calendarfeed.mjs), same shape: no store, no login, link in the
// FAM_CALENDAR_ICS Vercel variable (webcal:// or https://), one `?month=` at a time.
//
// Changing FAM_PHOTOS_ALBUM or FAM_CALENDAR_ICS only reaches a NEW deployment,
// and vercel.json's ignoreCommand cancels a dashboard "Redeploy" of a commit that
// already shipped (nothing under api/ changed). Ship the change with any commit
// that touches api/, such as an edit to this comment.
//
// Why its own file and not a third `resource` on bangers.js: that file's other
// job is committing data/bangers.json, and a Hobby deployment may hold 12
// functions. This is the 12th, so the cap is now spent. A next endpoint means
// folding two of these site endpoints together first. (Count api/*.js.)

import { verifyToken, cronAuthorized, tasksKeyOk } from './_lib/auth.mjs';
import { applyCors } from './_lib/cors.mjs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { storeGet, storeSet, storeClaim, storeRelease, storeHashGetAll, storeHashSet, storeHashSetNew, storeHashSetMany, storeHashAddAll, storeHashDelete, storeCounts, storeBump } from './_lib/store.mjs';
import { resolveStore, PLANS_KEY } from './plans.js';
import { fetchSharedAlbum } from './_lib/sharedalbum.mjs';
import { fetchCalendar, monthWindow } from './_lib/calendarfeed.mjs';
import { validateTaskPatch, applyTaskPatch, validateQuickLinks, normalizeQuickLinks, TASKS_KEY as VIKINGS_TASKS_KEY } from './vikings.js';
import { TASKS_KEY as BANGERS_TASKS_KEY } from './bangers.js';
import { validateTrips, normalizeTrips, SEED_TRIPS } from './_lib/fishtrips.mjs';
import { catchesKey, validateCatchRequest, planCatches, tripsWithCatches, catchList, cleanName, cleanPasscode, validateCodes, CODES_KEY } from './_lib/fishcatches.mjs';
import { handleTaskFile, releaseDroppedFiles } from './_lib/taskfiles.mjs';
import { validateLures, normalizeLures, decodeLurePhoto, isLureId } from './_lib/fishlures.mjs';
import { startLink, pollLink, linkStatus, unlink, traktGet, traktWrite } from './_lib/trakt.mjs';
import { loadShows, publicShows, SHOWS_LAST_KEY, markWatched, unmarkWatched, searchShows, addToWatchlist, removeFromWatchlist, restoreShow, clearStartedFromWatchlist, rateShow, setHold, dropShow, startShow, unstartShow, restoreWatchedDropped, ignoreAnticipated, SHOWS_CACHE_KEY } from './_lib/tvshows.mjs';
import { validateGameSearch, searchGames, igdbStore, steamMatches, gamesByIds } from './_lib/igdb.mjs';
import { GAMES_LIST_KEY, GAMES_RATINGS_KEY, GAMES_UNDO_KEY, sameEntry, validateListWrite, validateGame, listEntry, importEntry, listGames, withRatings } from './_lib/gamelist.mjs';
import { GAMES_SETTINGS_KEY, PLATFORM_CHOICES, readSettings, validateSettings, chosenPlatformIds } from './_lib/gamesettings.mjs';
import { DISCOVER_CACHE_KEY, DISCOVER_IGNORED_KEY, discoverKey, discoverFresh, buildDiscover, ignoredIds, validateDiscoverWrite } from './_lib/gamesdiscover.mjs';
import { STEAM_MATCH_KEY, STEAM_LIBRARY_KEY, STEAM_STATUS_KEY, STEAM_LOCK_KEY, GAMES_DISMISSED_KEY, validSteamId, readSteam, appIdsToMatch, planImport, steamPlays, libraryDoc, withSteamPlay } from './_lib/steamimport.mjs';
import { LIBRARY_DETAILS_KEY, detailIdsToFetch, detailEntry, buildLibrary } from './_lib/gameslibrary.mjs';
import { EPIC_TOKEN_KEY, EPIC_MATCH_KEY, EPIC_LIBRARY_KEY, validEpicCode, exchangeEpicCode, refreshEpic, readEpicLibrary, catalogToFetch, readEpicCatalog, epicKeysToMatch, epicMatches, epicLibraryDoc, MATCH_VERSION, withEpicOwned } from './_lib/epicimport.mjs';
import { PSN_MATCH_KEY, PSN_LIBRARY_KEY, readPsn, keysToMatch, psnMatches, psnPlays, psnLibraryDoc, withPsnPlay } from './_lib/psnimport.mjs';
import { validateBookUpdate, updateReadingBook, validateBookSearch, searchBooks, validateBookAdd, addBook, validateBookResume, resumeBook, pauseBook, stopBook, validateBookRate, rateBook, removeWantedBook } from './_lib/bookupdate.mjs';
import { BOOKS_DISCOVER_CACHE_KEY, BOOKS_DISCOVER_IGNORED_KEY, booksDiscoverFresh, buildBooksDiscover, validateBooksDiscoverWrite } from './_lib/booksdiscover.mjs';

// Upstash keys. Deliberately not vikings.js's or bangers.js's: sharing one
// would show each page the other's tasks and toolbar.
const TASKS_KEY = 'fam:tasks';
const QUICKLINKS_KEY = 'fam:quicklinks';
const MAX_TASKS = 300;
// fish.html (myFish) rides this same endpoint, because the Hobby cap of 12
// functions is spent: its own Tasks, Quick Links and trip log, under their own
// keys (`fishtasks` / `fishquicklinks` / `fishtrips`). Never share keys with
// myFAM's. `fishtrips` GET is public (the Ice Fishing tab is for everyone) and
// answers with the seed trips until the first Save (api/_lib/fishtrips.mjs).
const FISH_TASKS_KEY = 'fish:tasks';
const FISH_QUICKLINKS_KEY = 'fish:quicklinks';
const FISH_TRIPS_KEY = 'fish:trips';
// Fish the fishermen log themselves (`fishcatches`, api/_lib/fishcatches.mjs):
// GET is public, POST takes a fisherman's name and passcode, for that fisherman's
// fish only, or the login. The passcodes themselves are `fishcodes`, login only
// BOTH ways: its GET must never become public like the other fish reads.
const FISH_CODE_MAX_FAILURES = 20; // per IP: the whole group may share one
const FISH_CODE_WINDOW_SECONDS = 15 * 60;
// The Equipment tab's favourite lures (api/_lib/fishlures.mjs): public GET, login-gated
// POST, an empty list until the first Save.
const FISH_LURES_KEY = 'fish:lures';
// One key per lure picture (a JPEG data URL), so the lures list stays small.
const lurePhotoKey = (id) => `fish:lurephoto:${id}`;
// mybooks.html (myBooks): its own Tasks and Quick Links, never shared.
const BOOKS_TASKS_KEY = 'books:tasks';
const BOOKS_QUICKLINKS_KEY = 'books:quicklinks';
// mytv.html (myTV): its own Tasks and Quick Links, never shared.
const TV_TASKS_KEY = 'tv:tasks';
const TV_QUICKLINKS_KEY = 'tv:quicklinks';
// mygames.html (myGames): its own Tasks and Quick Links, never shared.
const GAMES_TASKS_KEY = 'games:tasks';
const GAMES_QUICKLINKS_KEY = 'games:quicklinks';

export { TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY, TV_TASKS_KEY, TV_QUICKLINKS_KEY, GAMES_TASKS_KEY, GAMES_QUICKLINKS_KEY };

// Which Tasks / Quick Links pair a resource name addresses: one entry per site
// on this endpoint. Quick-links reads are public; task reads need the login.
const TASK_RESOURCES = { tasks: TASKS_KEY, fishtasks: FISH_TASKS_KEY, bookstasks: BOOKS_TASKS_KEY, tvtasks: TV_TASKS_KEY, gamestasks: GAMES_TASKS_KEY };
const QUICKLINK_RESOURCES = { quicklinks: QUICKLINKS_KEY, fishquicklinks: FISH_QUICKLINKS_KEY, booksquicklinks: BOOKS_QUICKLINKS_KEY, tvquicklinks: TV_QUICKLINKS_KEY, gamesquicklinks: GAMES_QUICKLINKS_KEY };

// site-switcher.js's SITES keys → where that site's tasks live. myFFL's are
// inside its plans document, so its reader differs (openTasks).
const BADGE_TASK_KEYS = { fam: TASKS_KEY, vst: VIKINGS_TASKS_KEY, ffl: PLANS_KEY, fish: FISH_TASKS_KEY, books: BOOKS_TASKS_KEY, tv: TV_TASKS_KEY, games: GAMES_TASKS_KEY, bangers: BANGERS_TASKS_KEY };
const FFL_PROBLEMS_KEY = 'myffl:problems';
const MAX_PROBLEMS = 9999;
export { BADGE_TASK_KEYS, FFL_PROBLEMS_KEY };

// Same rule as every page's Admin tab count (updateAdminTabBadge).
const isOpenTask = (t) => !!t && typeof t === 'object' && !t.done;
const openTasks = (tasks) => Object.values(tasks || {}).filter(isOpenTask).length;

// Public, store-less feeds share one cached path (Calendar), and Photos has its
// own below. Module-level: resets on a cold start, which is fine.
const FEED_CACHE_MS = 5 * 60 * 1000;
const feedCache = {};
// Photos: Apple's image links are signed and die at their `url_expiry` (~20 minutes
// after they are issued), so the response may only be reused while the links still
// have a healthy margin left. How long that is comes from the links themselves, so
// it follows Apple if the expiry ever changes: served until PHOTO_URL_MARGIN_MS
// before the earliest expiry, but at least PHOTO_CACHE_MIN_MS, and never longer
// than PHOTO_CACHE_MAX_MS. With no expiry in the response, PHOTO_CACHE_FALLBACK_MS.
// Never cache this response for hours on a fixed timer: the links would be dead.
const PHOTO_URL_MARGIN_MS = 10 * 60 * 1000;
const PHOTO_CACHE_MIN_MS = 60 * 1000;
const PHOTO_CACHE_MAX_MS = 12 * 60 * 60 * 1000;
const PHOTO_CACHE_FALLBACK_MS = 5 * 60 * 1000;
export function photoCacheMs(expires, now) {
  const exp = Date.parse(expires);
  if (!Number.isFinite(exp)) return PHOTO_CACHE_FALLBACK_MS;
  return Math.min(PHOTO_CACHE_MAX_MS, Math.max(PHOTO_CACHE_MIN_MS, exp - PHOTO_URL_MARGIN_MS - now));
}
// One cached album per Vercel variable: myFAM's (`photos`, FAM_PHOTOS_ALBUM) and
// myFish's (`fishphotos`, FISH_PHOTOS_ALBUM) are separate albums and must never
// share an entry. Each is { token, until, body }.
const photoCaches = {};
export function resetPhotosCache() {
  for (const k of Object.keys(feedCache)) delete feedCache[k];
  for (const k of Object.keys(photoCaches)) delete photoCaches[k];
}

// The secret may be a bare token (Photos) or a link (Calendar, stored as
// webcal:// but fetched as https://), so the token part is scrubbed on its own.
function scrubSecret(message, secret) {
  const token = secret.includes('/') ? secret.replace(/\/+$/, '').split('/').pop() : secret;
  let out = message;
  for (const s of [secret, token]) if (s) out = out.split(s).join('…');
  return out;
}

async function handleFeed(res, { name, envVar, what, load }) {
  const secret = process.env[envVar];
  if (!secret) {
    res.status(503).json({ error: `${envVar} is not configured on this deployment.` });
    return;
  }
  const now = Date.now();
  const hit = feedCache[name];
  if (!hit || hit.secret !== secret || now - hit.at > FEED_CACHE_MS) {
    try {
      feedCache[name] = { secret, at: now, body: await load(secret) };
    } catch (err) {
      // Never "nothing there": a failed read is an error the card shows as one.
      // The secret is only ever in a URL, so scrub it from the message.
      res.status(502).json({ error: `Couldn't read the ${what}: ${scrubSecret(String(err.message), secret)}` });
      return;
    }
  }
  res.setHeader('Cache-Control', 'public, max-age=60');
  res.status(200).json(feedCache[name].body);
}

async function handlePhotos(req, res, fetchFn, envVar = 'FAM_PHOTOS_ALBUM') {
  const token = process.env[envVar];
  if (!token) {
    res.status(503).json({ error: `${envVar} is not configured on this deployment.` });
    return;
  }
  // A forced refresh is the one login-gated read here (the page shows its button
  // only when logged in); checked before any call to Apple.
  const force = req.query && (req.query.refresh === '1' || req.query.refresh === 'true');
  if (force) {
    if (!process.env.SESSION_SECRET) {
      res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
      return;
    }
    if (!bearerOk(req)) {
      res.status(401).json({ error: 'Log in again to refresh the album.' });
      return;
    }
  }
  const now = Date.now();
  const cached = photoCaches[envVar];
  if (force || !cached || cached.token !== token || now >= cached.until) {
    try {
      const body = await fetchSharedAlbum(token, fetchFn);
      photoCaches[envVar] = { token, until: now + photoCacheMs(body.expires, now), body };
    } catch (err) {
      // Never "no photos": a failed read is an error the card shows as one, and a
      // failed refresh leaves the earlier cache alone.
      res.status(502).json({ error: `Couldn't read the album: ${scrubSecret(String(err.message), token)}` });
      return;
    }
  }
  res.setHeader('Cache-Control', force ? 'no-store' : 'public, max-age=60');
  res.status(200).json(photoCaches[envVar].body);
}

function bearerOk(req) {
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  return verifyToken(bearer, process.env.SESSION_SECRET);
}

function clientIp(req) {
  const real = req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',')[0];
  return String(real).trim() || 'unknown';
}

function passcodeMatches(given, expected) {
  const digest = (v) => createHash('sha256').update(cleanPasscode(v), 'utf8').digest();
  return !!cleanPasscode(given) && timingSafeEqual(digest(given), digest(expected));
}

// The passcodes card on myFish's Admin tab.
async function handleFishCodes(req, res) {
  if (!process.env.SESSION_SECRET || !bearerOk(req)) {
    res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
    return;
  }
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  try {
    if (req.method === 'POST') {
      const { set, clear, error } = validateCodes(req.body);
      if (error) { res.status(400).json({ error: `Nothing was saved — ${error}` }); return; }
      await storeHashSetMany(store, CODES_KEY, set);
      for (const name of clear) await storeHashDelete(store, CODES_KEY, name);
    }
    const [codes] = await storeHashGetAll(store, [CODES_KEY]);
    res.status(200).json({ codes });
  } catch (err) {
    res.status(502).json({ error: `Couldn't ${req.method === 'POST' ? 'save' : 'read'} the passcodes: ${err.message}` });
  }
}

// myFish's My Catch card. The POST answers per event (`rejected`), so one bad
// fish never blocks a phone's queue; everything not listed there is stored.
// An empty `events` just checks the passcode.
async function handleFishCatches(req, res) {
  const body = req.body || {};
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  try {
    let owner = null; // the login: anyone's fish
    if (req.method === 'POST' && !(process.env.SESSION_SECRET && bearerOk(req))) {
      owner = cleanName(body.name);
      const ipKey = `fish:codefail:${clientIp(req)}`;
      const [fails] = await storeCounts(store, [ipKey]);
      if (fails >= FISH_CODE_MAX_FAILURES) { res.status(429).json({ error: 'Too many wrong passcodes. Try again in 15 minutes.' }); return; }
      const [codes] = await storeHashGetAll(store, [CODES_KEY]);
      const expected = owner && Object.hasOwn(codes, owner) ? codes[owner] : '';
      if (!cleanPasscode(expected)) { res.status(401).json({ error: 'No passcode has been set for that name yet.' }); return; }
      if (!passcodeMatches(body.code, expected)) {
        await storeBump(store, [{ key: ipKey, ttlSeconds: FISH_CODE_WINDOW_SECONDS }]);
        res.status(401).json({ error: 'Wrong passcode.' });
        return;
      }
    }
    const problem = req.method === 'POST' ? validateCatchRequest(body) : null;
    if (problem) { res.status(400).json({ error: `Nothing was saved — ${problem}` }); return; }
    const log = await storeGet(store, FISH_TRIPS_KEY);
    const trips = Array.isArray(log) ? log : SEED_TRIPS;
    let rejected = [];
    if (req.method === 'POST' && body.events.length) {
      const undoing = owner !== null && body.events.some((e) => e.void === true);
      const [stored] = undoing ? await storeHashGetAll(store, [catchesKey(body.trip)]) : [{}];
      const plan = planCatches(trips.find((t) => t.id === body.trip), body.events, { owner, stored });
      rejected = plan.rejected;
      await storeHashAddAll(store, catchesKey(body.trip), plan.adds, plan.voids);
    }
    // Both methods answer with the current picture, trips included, so one poll
    // keeps the whole Ice Fishing tab fresh.
    const live = tripsWithCatches(trips);
    const hashes = live.length ? await storeHashGetAll(store, live.map((t) => catchesKey(t.id))) : [];
    const catches = {};
    live.forEach((t, i) => { catches[t.id] = catchList(hashes[i]); });
    res.status(200).json({ trips, catches, rejected });
  } catch (err) {
    res.status(502).json({ error: `Couldn't ${req.method === 'POST' ? 'save' : 'read'} the catches: ${err.message}` });
  }
}

// Auth has already been checked by the caller.
async function handleStoreResource(req, res, resource) {
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  try {
    if (resource === 'sitebadges') {
      if (req.method === 'POST') {
        const problems = (req.body || {}).problems;
        if (!Number.isInteger(problems) || problems < 0 || problems > MAX_PROBLEMS) {
          res.status(400).json({ error: 'Nothing was saved — problems must be a whole number.' });
          return;
        }
        await storeSet(store, FFL_PROBLEMS_KEY, { count: problems, at: Date.now() });
        res.status(200).json({ problems });
        return;
      }
      const keys = Object.keys(BADGE_TASK_KEYS);
      const [problems, ...docs] = await Promise.all([FFL_PROBLEMS_KEY, ...keys.map((k) => BADGE_TASK_KEYS[k])].map((k) => storeGet(store, k)));
      const counts = {};
      keys.forEach((k, i) => { counts[k] = { tasks: openTasks(k === 'ffl' ? docs[i] && docs[i].tasks : docs[i]) }; });
      counts.ffl.problems = (problems && problems.count) || 0;
      res.status(200).json({ counts });
      return;
    }
    if (resource === 'alltasks') {
      const keys = Object.keys(BADGE_TASK_KEYS);
      const docs = await Promise.all(keys.map((k) => storeGet(store, BADGE_TASK_KEYS[k])));
      const sites = {};
      keys.forEach((k, i) => { sites[k] = Object.fromEntries(Object.entries((k === 'ffl' ? docs[i] && docs[i].tasks : docs[i]) || {}).filter(([, t]) => isOpenTask(t))); });
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ sites });
      return;
    }
    if (resource === 'taskfile') {
      await handleTaskFile(req, res, store);
      return;
    }
    if (resource === 'fishtrips') {
      if (req.method === 'GET') {
        const stored = await storeGet(store, FISH_TRIPS_KEY);
        res.status(200).json(Array.isArray(stored) ? { trips: stored, seeded: false } : { trips: SEED_TRIPS, seeded: true });
        return;
      }
      const { errors } = validateTrips(req.body);
      if (errors.length) {
        res.status(400).json({ error: 'Nothing was saved — the request was malformed:', details: errors });
        return;
      }
      const trips = normalizeTrips(req.body.trips);
      await storeSet(store, FISH_TRIPS_KEY, trips);
      res.status(200).json({ trips, seeded: false });
      return;
    }
    if (resource === 'fishlurephoto') {
      if (req.method === 'GET') {
        const id = req.query && req.query.id;
        const stored = isLureId(id) ? await storeGet(store, lurePhotoKey(id)) : null;
        const bytes = decodeLurePhoto(stored);
        if (!bytes) { res.status(404).json({ error: 'No photo.' }); return; }
        // The page's URL carries the version token, so a changed photo is a new URL.
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.status(200);
        res.end(bytes);
        return;
      }
      const body = req.body || {};
      const bytes = decodeLurePhoto(body.image);
      if (!isLureId(body.id) || !bytes) {
        res.status(400).json({ error: 'Nothing was saved — send a lure id and a small JPEG data URL.' });
        return;
      }
      await storeSet(store, lurePhotoKey(body.id), body.image);
      res.status(200).json({ id: body.id, photo: Date.now().toString(36) });
      return;
    }
    if (resource === 'fishlures') {
      if (req.method === 'GET') {
        const stored = await storeGet(store, FISH_LURES_KEY);
        res.status(200).json({ lures: Array.isArray(stored) ? stored : [] });
        return;
      }
      const { errors } = validateLures(req.body);
      if (errors.length) {
        res.status(400).json({ error: 'Nothing was saved — the request was malformed:', details: errors });
        return;
      }
      const lures = normalizeLures(req.body.lures);
      const before = await storeGet(store, FISH_LURES_KEY);
      await storeSet(store, FISH_LURES_KEY, lures);
      // A lure that was removed, or whose photo was cleared, loses its stored picture.
      // Only now, after the list is saved, so Remove in an unsaved draft never
      // breaks what is live. Best effort: a leftover picture is harmless.
      const keep = new Set(lures.filter((l) => l.photo).map((l) => l.id));
      for (const old of Array.isArray(before) ? before : []) {
        if (old.photo && !keep.has(old.id) && isLureId(old.id)) await storeRelease(store, lurePhotoKey(old.id)).catch(() => {});
      }
      res.status(200).json({ lures });
      return;
    }
    const quickKey = QUICKLINK_RESOURCES[resource];
    const tasksKey = TASK_RESOURCES[resource];
    if (quickKey) {
      if (req.method === 'GET') {
        res.status(200).json({ links: (await storeGet(store, quickKey)) || [] });
        return;
      }
      const { errors } = validateQuickLinks(req.body);
      if (errors.length) {
        res.status(400).json({ error: 'Nothing was saved — the request was malformed:', details: errors });
        return;
      }
      const links = normalizeQuickLinks(req.body.links);
      await storeSet(store, quickKey, links);
      res.status(200).json({ links });
      return;
    }
    const storedTasks = (await storeGet(store, tasksKey)) || {};
    if (req.method === 'GET') {
      res.status(200).json({ tasks: storedTasks });
      return;
    }
    const { errors } = validateTaskPatch(req.body);
    if (errors.length) {
      res.status(400).json({ error: 'Nothing was saved — the request was malformed:', details: errors });
      return;
    }
    const nextTasks = applyTaskPatch(storedTasks, req.body);
    if (Object.keys(nextTasks).length > MAX_TASKS) {
      res.status(400).json({ error: `Nothing was saved — more than ${MAX_TASKS} tasks.` });
      return;
    }
    await storeSet(store, tasksKey, nextTasks);
    await releaseDroppedFiles(store, storedTasks, nextTasks);
    res.status(200).json({ tasks: nextTasks });
  } catch (err) {
    res.status(502).json({ error: `Store unavailable: ${err.message}` });
  }
}

// Printable ASCII only, after the optional "Bearer " prefix is removed.
export function validTokenText(raw) {
  const t = String(raw || '').trim().replace(/^Bearer\s+/i, '');
  return t.length > 0 && /^[\x21-\x7e]+$/.test(t);
}

// myBooks → Hardcover (api/_lib/bookupdate.mjs). POST only; the login is
// checked before anything reaches Hardcover, then the body is validated.
// The eight Hardcover resources share this gate and differ only in what they
// validate, call and answer: bookupdate (progress/review), booksearch (the
// Add a book search; POST so the query isn't cached or logged in a URL) and
// bookadd (adds to the card's shelf), bookresume (Want/Paused/DNF → Reading),
// bookpause (Reading → Paused), bookstop (Reading/Paused → Did not finish)
// bookrate (re-rate a finished book) and bookremove (off Want to read).
const HARDCOVER_RESOURCES = {
  bookupdate: { validate: validateBookUpdate, run: updateReadingBook, key: 'book', verb: 'save to' },
  booksearch: { validate: validateBookSearch, run: searchBooks, key: 'search', verb: 'search' },
  bookadd: { validate: validateBookAdd, run: addBook, key: 'book', verb: 'add to' },
  bookresume: { validate: validateBookResume, run: resumeBook, key: 'book', verb: 'resume in' },
  bookpause: { validate: validateBookResume, run: pauseBook, key: 'book', verb: 'pause in' },
  bookstop: { validate: validateBookResume, run: stopBook, key: 'book', verb: 'stop in' },
  bookrate: { validate: validateBookRate, run: rateBook, key: 'book', verb: 'rate in' },
  bookremove: { validate: validateBookResume, run: removeWantedBook, key: 'book', verb: 'remove from' },
};
async function handleBookUpdate(req, res, fetchFn, resource = 'bookupdate') {
  const spec = HARDCOVER_RESOURCES[resource];
  if (req.method !== 'POST') {
    res.status(405).json({ error: `${resource} is POST only.` });
    return;
  }
  if (!process.env.SESSION_SECRET) {
    res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
    return;
  }
  if (!bearerOk(req)) {
    res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
    return;
  }
  const token = process.env.HARDCOVER_TOKEN;
  if (!token) {
    res.status(503).json({ error: 'HARDCOVER_TOKEN is not configured on this deployment.' });
    return;
  }
  // A token holds only printable ASCII. Anything else (the first save failed
  // on a "…" in it: a shortened copy of the token) can't go in a header, and
  // fetch's error about it is cryptic. Say what is wrong, never the value.
  if (!validTokenText(token)) {
    res.status(503).json({ error: 'HARDCOVER_TOKEN in Vercel contains a character a token never has (such as "…"), so it looks shortened or mangled. Paste the full token from hardcover.app/account/api again; it takes effect with the next deploy of api/.' });
    return;
  }
  const { value, error } = spec.validate(req.body);
  if (error) {
    res.status(400).json({ error: resource === 'booksearch' ? error : `Nothing was saved — ${error}` });
    return;
  }
  try {
    const out = await spec.run(token, value, fetchFn);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ [spec.key]: out });
  } catch (err) {
    // The token never appears in a message (it travels only in a header).
    res.status(err.status || 502).json({ error: err.status ? err.message : `Couldn't ${spec.verb} Hardcover: ${err.message}` });
  }
}

// myBooks' Discover card: handleGamesDiscover's shape, on Hardcover. GET is
// public and reaches Hardcover only when the cached lists are stale; a failed
// rebuild answers the old ones with `stale: true`.
async function handleBooksDiscover(req, res, fetchFn) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ error: 'booksdiscover is GET or POST.' });
    return;
  }
  if (req.method === 'POST') {
    if (!process.env.SESSION_SECRET) {
      res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
      return;
    }
    if (!bearerOk(req)) {
      res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
      return;
    }
  }
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  try {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'POST') {
      const { value, error } = validateBooksDiscoverWrite(req.body);
      if (error) {
        res.status(400).json({ error: `Nothing was saved — ${error}` });
        return;
      }
      if (value.action === 'ignore') await storeHashSet(store, BOOKS_DISCOVER_IGNORED_KEY, String(value.bookId), { at: new Date().toISOString() });
      else await storeHashDelete(store, BOOKS_DISCOVER_IGNORED_KEY, String(value.bookId));
      const [ignored] = await storeHashGetAll(store, [BOOKS_DISCOVER_IGNORED_KEY]);
      res.status(200).json({ ignored: ignoredIds(ignored) });
      return;
    }
    const [cached, [ignored]] = await Promise.all([
      storeGet(store, BOOKS_DISCOVER_CACHE_KEY).catch(() => null),
      storeHashGetAll(store, [BOOKS_DISCOVER_IGNORED_KEY]),
    ]);
    let doc = cached;
    let stale = false;
    if (!booksDiscoverFresh(cached)) {
      try {
        if (!validTokenText(process.env.HARDCOVER_TOKEN)) throw Object.assign(new Error('HARDCOVER_TOKEN is not configured on this deployment, or looks mangled.'), { status: 503 });
        doc = await buildBooksDiscover(process.env.HARDCOVER_TOKEN, fetchFn);
        await storeSet(store, BOOKS_DISCOVER_CACHE_KEY, doc);
      } catch (err) {
        if (!doc) throw err;
        stale = doc === cached; // else the new lists, only not cached
      }
    }
    res.status(200).json({ anticipated: doc.anticipated ?? null, popular: doc.popular ?? null, at: doc.at, errors: doc.errors || {}, stale, ignored: ignoredIds(ignored) });
  } catch (err) {
    // The token never appears in a message (it travels only in a header).
    res.status(err.status || 502).json({ error: err.status ? err.message : `Couldn't load Discover: ${err.message}` });
  }
}

// myGames → IGDB (api/_lib/igdb.mjs): the Add a game search. POST only, so
// the query isn't cached or logged in a URL, and login-gated like myBooks'
// search: logged out the page hides the card, and a stranger can't spend the
// Twitch app's IGDB allowance. The store only keeps Twitch's app token; with
// no store the search still works, asking Twitch for a token per cold start.
async function handleGameSearch(req, res, fetchFn) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'gamesearch is POST only.' });
    return;
  }
  if (!process.env.SESSION_SECRET) {
    res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
    return;
  }
  if (!bearerOk(req)) {
    res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
    return;
  }
  const clientId = (process.env.TWITCH_CLIENT_ID || '').trim();
  const clientSecret = (process.env.TWITCH_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    res.status(503).json({ error: 'TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are not both configured on this deployment (IGDB needs a Twitch developer app).' });
    return;
  }
  if (!validTokenText(clientId) || !validTokenText(clientSecret)) {
    res.status(503).json({ error: 'TWITCH_CLIENT_ID or TWITCH_CLIENT_SECRET in Vercel contains a character they never have (such as "…"), so one looks shortened or mangled. Paste both again from dev.twitch.tv/console; they take effect with the next deploy of api/.' });
    return;
  }
  const { value, error } = validateGameSearch(req.body);
  if (error) {
    res.status(400).json({ error });
    return;
  }
  try {
    const search = await searchGames({ clientId, clientSecret, store: igdbStore(resolveStore(process.env)) }, value, fetchFn);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ search });
  } catch (err) {
    // Neither credential ever appears in a message.
    res.status(err.status || 502).json({ error: err.status ? err.message : `Couldn't search IGDB: ${err.message}` });
  }
}

// myTV → Trakt (api/_lib/trakt.mjs). POST only; the store holds the link (no
// store, no Trakt). Login-gated like the Hardcover calls, except `shows`, the
// Shows tab's read: myTV is public, so anyone gets the model. Logged out it
// never reaches Trakt (no sync, forced or not): tvshows.mjs publicShows serves
// the cache or the last model built. Every other action (writes, search, the
// link, raw `get`) still needs the login.
const TV_PUBLIC_ACTIONS = ['shows'];
const TV_TRAKT_ACTIONS = ['start', 'poll', 'status', 'disconnect', 'get', 'shows', 'watched', 'unwatched', 'search', 'watchlist', 'watchlist-off', 'anticipated-ignore', 'start-show', 'unstart-show', 'drop-show', 'restore-show', 'rate', 'hold', 'watchlist-clear-started', 'dropped-restore-watched', 'history-add', 'watchlist-add', 'drop'];
// Trakt's client id and the store, or an error answer and null. Shared by
// tvtrakt and tvrefresh.
function tvContext(res, fetchFn) {
  const clientId = (process.env.TRAKT_CLIENT_ID || '').trim();
  if (!clientId) {
    res.status(503).json({ error: 'TRAKT_CLIENT_ID is not configured on this deployment.' });
    return null;
  }
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return null;
  }
  const kv = {
    get: (k) => storeGet(store, k),
    set: (k, v, ttl) => storeSet(store, k, v, ttl),
    del: (k) => storeRelease(store, k),
  };
  res.setHeader('Cache-Control', 'no-store');
  // TMDB_API_TOKEN is optional: posters for the Shows tab (tvshows.mjs addPosters).
  return { kv, fetchFn, clientId, tmdbToken: (process.env.TMDB_API_TOKEN || '').trim() || null };
}

// myTV's hourly refresh: cron-job.org (the scheduler the roster sync and the
// game-time checks use, with the same GAMETIME_CHECK_SECRET as a Bearer
// header; cronAuthorized) calls GET or POST `resource=tvrefresh`, which
// rebuilds the Shows model from Trakt (loadShows, refresh), so the public
// view (publicShows, which never reads Trakt) is never more than an hour
// old. Cron-only: no login token is accepted, it writes nothing to Trakt,
// and it answers a short summary rather than the model.
async function handleTvRefresh(req, res, fetchFn) {
  if (!process.env.GAMETIME_CHECK_SECRET) {
    res.status(500).json({ error: 'GAMETIME_CHECK_SECRET is not configured on this deployment.' });
    return;
  }
  if (!cronAuthorized(req, process.env.GAMETIME_CHECK_SECRET)) {
    res.status(401).json({ error: 'tvrefresh is for the scheduler: send GAMETIME_CHECK_SECRET as a Bearer header.' });
    return;
  }
  const ctx = tvContext(res, fetchFn);
  if (!ctx) return;
  try {
    const m = await loadShows({ ...ctx, refresh: true });
    res.status(200).json({ ok: true, builtAt: m.builtAt, watching: m.watching.length + m.stalled.length, upcoming: m.upcoming.length, progressRead: m.progressRead });
  } catch (err) {
    res.status(err.status || 502).json({ error: err.status ? err.message : `Couldn't reach Trakt: ${err.message}` });
  }
}

async function handleTvTrakt(req, res, fetchFn) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'tvtrakt is POST only.' });
    return;
  }
  const action = (req.body || {}).action;
  const loggedIn = !!process.env.SESSION_SECRET && bearerOk(req);
  if (!loggedIn && !TV_PUBLIC_ACTIONS.includes(action)) {
    if (!process.env.SESSION_SECRET) res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
    else res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
    return;
  }
  if (!TV_TRAKT_ACTIONS.includes(action)) {
    res.status(400).json({ error: `Unknown action: use ${TV_TRAKT_ACTIONS.map((a) => `"${a}"`).join(', ')}.` });
    return;
  }
  const ctx = tvContext(res, fetchFn);
  if (!ctx) return;
  const { kv } = ctx;
  try {
    if (action === 'start') res.status(200).json(await startLink(ctx));
    else if (action === 'poll') res.status(200).json(await pollLink(ctx));
    else if (action === 'status') res.status(200).json(await linkStatus(ctx));
    else if (action === 'disconnect') { await unlink(ctx); await kv.del(SHOWS_CACHE_KEY).catch(() => {}); await kv.del(SHOWS_LAST_KEY).catch(() => {}); res.status(200).json({ connected: false }); }
    else if (action === 'get') res.status(200).json(await traktGet({ ...ctx, path: req.body.path }));
    else if (action === 'shows') res.status(200).json(loggedIn ? await loadShows({ ...ctx, refresh: req.body.refresh === true }) : await publicShows(ctx));
    // The Shows tab's watched button and its Undo (they patch the cache themselves).
    // `unlist`: the show was on the watchlist, so it leaves it; `relist` puts it back on Undo.
    else if (action === 'watched') res.status(200).json(await markWatched({ ...ctx, show: req.body.show, season: req.body.season, number: req.body.number, unlist: req.body.unlist === true }));
    else if (action === 'unwatched') res.status(200).json(await unmarkWatched({ ...ctx, show: req.body.show, season: req.body.season, number: req.body.number, historyId: req.body.historyId, relist: req.body.relist === true }));
    // One-off cleanup (scripts/clear-watchlist-started.mjs): lists unless dryRun is a literal false.
    else if (action === 'dropped-restore-watched') res.status(200).json(await restoreWatchedDropped({ ...ctx, dryRun: req.body.dryRun !== false }));
    else if (action === 'watchlist-clear-started') res.status(200).json(await clearStartedFromWatchlist({ ...ctx, dryRun: req.body.dryRun !== false }));
    // A show's star rating, 1–10 on Trakt's scale, 0 to clear (tvshows.mjs rateShow).
    else if (action === 'rate') res.status(200).json(await rateShow({ ...ctx, show: req.body.show, rating: req.body.rating }));
    // A non-US show's US date (tvshows.mjs setHold); rebuilds the model.
    else if (action === 'hold') res.status(200).json(await setHold({ ...ctx, show: req.body.show, season: req.body.season, until: req.body.until === null ? null : req.body.until, weekly: req.body.weekly, premiere: req.body.premiere }));
    // Want to watch's Start: to Watching without a play (tvshows.mjs startShow).
    else if (action === 'start-show') res.status(200).json(await startShow({ ...ctx, show: req.body.show }));
    // Start's Undo: back to Want to watch (tvshows.mjs unstartShow).
    else if (action === 'unstart-show') res.status(200).json(await unstartShow({ ...ctx, show: req.body.show }));
    // Watching's stop button: to Did not finish (tvshows.mjs dropShow).
    else if (action === 'drop-show') res.status(200).json(await dropShow({ ...ctx, show: req.body.show }));
    // The Dropped card's Restore (tvshows.mjs restoreShow).
    else if (action === 'restore-show') res.status(200).json(await restoreShow({ ...ctx, show: req.body.show }));
    // The Shows tab's search and its "+ Watchlist" (which patches the cache).
    else if (action === 'search') res.status(200).json(await searchShows({ ...ctx, query: req.body.query }));
    else if (action === 'watchlist') res.status(200).json(await addToWatchlist({ ...ctx, show: req.body.show }));
    else if (action === 'watchlist-off') res.status(200).json(await removeFromWatchlist({ ...ctx, show: req.body.show }));
    // The Anticipated card's − and its Undo (ignore: false); stored here, nothing goes to Trakt.
    else if (action === 'anticipated-ignore') res.status(200).json(await ignoreAnticipated({ ...ctx, show: req.body.show, ignore: req.body.ignore !== false }));
    else {
      const out = await traktWrite({ ...ctx, action, body: req.body });
      // The Shows tab's cached model is stale after any write.
      await kv.del(SHOWS_CACHE_KEY).catch(() => {});
      res.status(200).json(out);
    }
  } catch (err) {
    res.status(err.status || 502).json({ error: err.status ? err.message : `Couldn't reach Trakt: ${err.message}` });
  }
}

// A Trakt history write of up to 1,000 episodes can take Trakt several
// seconds; the default limit was too tight to be sure of an answer. 60, not
// 30: myTV's first load after its history index is built (or found out of
// step) reads all ~47 pages of Trakt's play history (tvshows.mjs).
export const config = { maxDuration: 60 };

// myGames' lists (api/_lib/gamelist.mjs). Public to read, like myTV's
// shelves; a write is one HSET or HDEL on its own field, then the whole list
// comes back so the page redraws from what is stored.
async function handleGamesList(req, res) {
  if (req.method === 'POST') {
    if (!process.env.SESSION_SECRET) {
      res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
      return;
    }
    if (!bearerOk(req)) {
      res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
      return;
    }
  }
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  let write = null;
  if (req.method === 'POST') {
    const { value, error } = validateListWrite(req.body);
    if (error) {
      res.status(400).json({ error: `Nothing was saved — ${error}` });
      return;
    }
    write = value;
  }
  try {
    if (write && write.action === 'set') {
      const id = String(write.game.igdbId);
      const [hash, dismissed] = await storeHashGetAll(store, [GAMES_LIST_KEY, GAMES_DISMISSED_KEY]);
      const entry = listEntry(hash[id], write);
      await storeHashSet(store, GAMES_UNDO_KEY, id, { entry: hash[id] || null, dismissed: dismissed[id] || null, after: { status: entry.status, since: entry.since } });
      await storeHashSet(store, GAMES_LIST_KEY, id, entry);
      // Placed by hand: the Steam import may see it again.
      await storeHashDelete(store, GAMES_DISMISSED_KEY, id);
    } else if (write && write.action === 'undo') {
      const id = String(write.igdbId);
      const [hash, undo] = await storeHashGetAll(store, [GAMES_LIST_KEY, GAMES_UNDO_KEY]);
      const was = undo[id];
      if (!was || !sameEntry(hash[id], was.after)) {
        res.status(409).json({ error: `Nothing was saved — ${was ? 'that game has changed since' : 'there is nothing to undo for that game'}.` });
        return;
      }
      if (was.entry) await storeHashSet(store, GAMES_LIST_KEY, id, was.entry);
      else await storeHashDelete(store, GAMES_LIST_KEY, id);
      if (was.dismissed) await storeHashSet(store, GAMES_DISMISSED_KEY, id, was.dismissed);
      else await storeHashDelete(store, GAMES_DISMISSED_KEY, id);
      await storeHashDelete(store, GAMES_UNDO_KEY, id);
    } else if (write && write.action === 'rate') {
      // A listed game, or one in an import's library (the Library card rates
      // games on no list too); never an id the manager has nowhere.
      const [hash] = await storeHashGetAll(store, [GAMES_LIST_KEY]);
      const inLibrary = async () => {
        const libs = await Promise.all([STEAM_LIBRARY_KEY, PSN_LIBRARY_KEY, EPIC_LIBRARY_KEY].map((k) => storeGet(store, k).catch(() => null)));
        return libs.some((lib) => lib && lib.games && typeof lib.games === 'object' && lib.games[String(write.igdbId)]);
      };
      if (!hash[String(write.igdbId)] && !(await inLibrary())) {
        res.status(404).json({ error: 'Nothing was saved — that game is on none of your lists and in none of your libraries.' });
        return;
      }
      if (write.rating) await storeHashSet(store, GAMES_RATINGS_KEY, String(write.igdbId), { rating: write.rating, at: new Date().toISOString() });
      else await storeHashDelete(store, GAMES_RATINGS_KEY, String(write.igdbId));
    } else if (write) {
      const id = String(write.igdbId);
      const [hash, dismissed] = await storeHashGetAll(store, [GAMES_LIST_KEY, GAMES_DISMISSED_KEY]);
      await storeHashSet(store, GAMES_UNDO_KEY, id, { entry: hash[id] || null, dismissed: dismissed[id] || null, after: null });
      await storeHashDelete(store, GAMES_LIST_KEY, String(write.igdbId));
      // Taken off by hand: the Steam import never puts it back.
      await storeHashSet(store, GAMES_DISMISSED_KEY, String(write.igdbId), { at: new Date().toISOString() });
    }
    const [hash, ratings] = await storeHashGetAll(store, [GAMES_LIST_KEY, GAMES_RATINGS_KEY]);
    // Play time rides along; without it the lists still come back.
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ games: withRatings(await withPlay(store, listGames(hash)), ratings) });
  } catch (err) {
    res.status(502).json({ error: `${write ? 'Couldn\'t save' : 'Couldn\'t read'} the games list: ${err.message}` });
  }
}

// Steam's and PlayStation's play time on each game that has it, from the
// libraries the last import wrote. Without them the lists still come back.
async function withPlay(store, games) {
  const [steamLib, psnLib, epicLib] = await Promise.all([STEAM_LIBRARY_KEY, PSN_LIBRARY_KEY, EPIC_LIBRARY_KEY].map((k) => storeGet(store, k).catch(() => null)));
  return withEpicOwned(withPsnPlay(withSteamPlay(games, steamLib), psnLib), epicLib);
}

// The import (api/_lib/steamimport.mjs has the rules, psnimport.mjs the
// PlayStation side). One run at a time (a 2-minute claim, still under the
// Steam-era key). Each source is read on its own: one that fails (or is
// switched off) is frozen, its entries left alone, and the other still runs;
// both failing changes nothing. Every read, IGDB's included, comes before the
// first list write.
async function handleGamesRefresh(req, res, fetchFn) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'gamesrefresh is POST only.' });
    return;
  }
  const byCron = !!process.env.GAMETIME_CHECK_SECRET && cronAuthorized(req, process.env.GAMETIME_CHECK_SECRET);
  const byLogin = !byCron && !!process.env.SESSION_SECRET && bearerOk(req);
  if (!byCron && !byLogin) {
    res.status(401).json({ error: 'gamesrefresh needs a login, or GAMETIME_CHECK_SECRET as a Bearer header from the scheduler.' });
    return;
  }
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  const action = (req.body || {}).action;
  if (byLogin && action === 'status') {
    try {
      res.setHeader('Cache-Control', 'no-store');
      const [status, epicToken] = await Promise.all([storeGet(store, STEAM_STATUS_KEY), storeGet(store, EPIC_TOKEN_KEY)]);
      res.status(200).json({ status, epicConnected: !!(epicToken && epicToken.refreshToken) });
    } catch (err) {
      res.status(502).json({ error: `Couldn't read the import status: ${err.message}` });
    }
    return;
  }
  // Epic sign-in: the code is exchanged at once and only the refresh token is
  // kept; neither ever goes back to the page or into a message.
  if (byLogin && (action === 'epic-connect' || action === 'epic-disconnect')) {
    res.setHeader('Cache-Control', 'no-store');
    try {
      if (action === 'epic-disconnect') {
        await storeSet(store, EPIC_TOKEN_KEY, null);
        res.status(200).json({ epicConnected: false });
        return;
      }
      const code = (req.body || {}).code;
      if (!validEpicCode(code)) {
        res.status(400).json({ error: 'Paste the authorizationCode value: 32 letters and digits, without the quotes.' });
        return;
      }
      await storeSet(store, EPIC_TOKEN_KEY, await exchangeEpicCode(code, fetchFn));
      res.status(200).json({ epicConnected: true });
    } catch (err) {
      res.status(err.status || 502).json({ error: err.status ? err.message : `Couldn't sign in to Epic: ${err.message}` });
    }
    return;
  }
  const by = byCron ? 'schedule' : 'admin';
  // Switched off on the Platforms card: nothing is read or changed, and the
  // status says why (the schedule keeps calling; that's harmless).
  let settings;
  try {
    settings = readSettings(await storeGet(store, GAMES_SETTINGS_KEY));
  } catch (err) {
    res.status(502).json({ error: `Couldn't reach the store: ${err.message}` });
    return;
  }
  if (!settings.steamImport && !settings.psnImport && !settings.epicImport) {
    const status = { at: new Date().toISOString(), ok: true, off: true, by };
    await storeSet(store, STEAM_STATUS_KEY, status).catch(() => {});
    res.status(200).json({ status, skipped: 'The Steam, PlayStation and Epic imports are all switched off on the Admin tab.' });
    return;
  }
  const clientId = (process.env.TWITCH_CLIENT_ID || '').trim();
  const clientSecret = (process.env.TWITCH_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    res.status(503).json({ error: 'TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are not both configured on this deployment (IGDB matches the imported games).' });
    return;
  }
  let claimed = false;
  try {
    const claim = await storeClaim(store, STEAM_LOCK_KEY, 120);
    if (!claim.claimed) {
      res.status(409).json({ error: `An import is already running; try again in ${Math.ceil(claim.remainingMs / 1000)}s.` });
      return;
    }
    claimed = true;
  } catch (err) {
    res.status(502).json({ error: `Couldn't reach the store: ${err.message}` });
    return;
  }
  const now = new Date();
  const at = now.toISOString();
  // Vercel stops the function at 60s: Epic's catalog and IGDB reads stop
  // starting new requests here and carry on next run.
  const epicDeadline = Date.now() + 30000;
  const failed = (label, err) => ({ ok: false, error: err.status ? err.message : `Couldn't read ${label}: ${err.message}`, code: err.status || 502 });
  try {
    const igdb = { clientId, clientSecret, store: igdbStore(store) };
    const [steamMatchHash, psnMatchHash, list, dismissedHash] = await storeHashGetAll(store, [STEAM_MATCH_KEY, PSN_MATCH_KEY, GAMES_LIST_KEY, GAMES_DISMISSED_KEY]);
    const frozen = new Set();
    const report = {};

    // Steam.
    let steam = null;
    let steamNew = {};
    const steamMatch = new Map();
    if (!settings.steamImport) { frozen.add('steam'); report.steam = { off: true }; }
    else {
      try {
        const key = (process.env.STEAM_API_KEY || '').trim();
        const steamId = (process.env.STEAM_ID || '').trim();
        if (!key || !validSteamId(steamId)) throw Object.assign(new Error('STEAM_API_KEY and STEAM_ID (the 17-digit SteamID64) must both be set in Vercel.'), { status: 503 });
        steam = await readSteam({ key, steamId }, fetchFn);
        const ask = appIdsToMatch([...steam.owned, ...steam.wishlist].map((g) => g.appid), steamMatchHash, now.getTime());
        const found = ask.length ? await steamMatches(igdb, ask, fetchFn) : new Map();
        steamNew = Object.fromEntries(ask.map((id) => [String(id), { igdbId: found.has(id) ? found.get(id) : null, at }]));
        for (const [id, m] of Object.entries({ ...steamMatchHash, ...steamNew })) if (m && Number.isSafeInteger(m.igdbId)) steamMatch.set(Number(id), m.igdbId);
        report.steam = { ok: true, owned: steam.owned.length, wishlist: steam.wishlist.length, matched: [...steam.owned, ...steam.wishlist].filter((g) => steamMatch.has(g.appid)).length };
      } catch (err) {
        steam = null;
        frozen.add('steam');
        report.steam = failed('Steam', err);
      }
    }

    // PlayStation.
    let played = null;
    let psnNew = {};
    const psnMatch = new Map();
    if (!settings.psnImport) { frozen.add('psn'); report.psn = { off: true }; }
    else {
      try {
        const npsso = (process.env.PSN_NPSSO || '').trim();
        if (!npsso) throw Object.assign(new Error('PSN_NPSSO is not set in Vercel (the same value as the GitHub secret).'), { status: 503 });
        played = await readPsn(npsso, fetchFn);
        const ask = keysToMatch(played, psnMatchHash, now.getTime());
        const { found, looked } = ask.length ? await psnMatches(igdb, ask, fetchFn) : { found: new Map(), looked: new Set() };
        psnNew = Object.fromEntries(ask.filter((g) => found.has(g.key) || looked.has(g.key)).map((g) => [g.key, found.has(g.key) ? { igdbId: found.get(g.key).igdbId, by: found.get(g.key).by, at } : { igdbId: null, at }]));
        for (const [k, m] of Object.entries({ ...psnMatchHash, ...psnNew })) if (m && Number.isSafeInteger(m.igdbId)) psnMatch.set(k, m.igdbId);
        report.psn = { ok: true, played: played.length, matched: played.filter((g) => psnMatch.has(g.key)).length, waiting: ask.length - Object.keys(psnNew).length };
      } catch (err) {
        played = null;
        frozen.add('psn');
        report.psn = failed('PlayStation', err);
      }
    }

    // Epic (epicimport.mjs): the Library only, never the lists, so planImport
    // never sees it. Not signed in is a note, not a failure.
    let epic = null;
    let epicMatchAll = null;
    let epicNew = {};
    if (!settings.epicImport) report.epic = { off: true };
    else {
      try {
        const saved = await storeGet(store, EPIC_TOKEN_KEY);
        if (!saved || !saved.refreshToken) report.epic = { notConnected: true };
        else {
          const { accessToken, saved: next } = await refreshEpic(saved, fetchFn);
          // The refresh token rotates: keep the new one before anything else.
          await storeSet(store, EPIC_TOKEN_KEY, next);
          const records = await readEpicLibrary(accessToken, fetchFn);
          const [epicMatchHash] = await storeHashGetAll(store, [EPIC_MATCH_KEY]);
          const catalog = await readEpicCatalog(accessToken, catalogToFetch(records, epicMatchHash), fetchFn, { deadline: epicDeadline });
          for (const [k, v] of catalog) epicNew[k] = v;
          epicMatchAll = { ...epicMatchHash, ...epicNew };
          const ask = epicKeysToMatch(records, epicMatchAll, now.getTime()).map((r) => ({ key: r.key, title: epicMatchAll[r.key].title }));
          const { found, looked } = ask.length ? await epicMatches(igdb, ask, fetchFn, { deadline: epicDeadline }) : { found: new Map(), looked: new Set() };
          for (const k of looked) epicNew[k] = { ...epicMatchAll[k], igdbId: found.has(k) ? found.get(k) : null, at, v: MATCH_VERSION };
          epicMatchAll = { ...epicMatchHash, ...epicNew };
          epic = epicLibraryDoc(records, epicMatchAll, now.getTime());
          const unread = new Set(records.map((r) => r.key).filter((k) => !epicMatchAll[k] || typeof epicMatchAll[k].kind !== 'string')).size;
          report.epic = { ok: true, owned: epic.owned, matched: Object.keys(epic.games).length, waiting: unread + ask.length - looked.size };
        }
      } catch (err) {
        epic = null;
        report.epic = failed('Epic', err);
      }
    }

    // Nothing read: nothing changes, and the status says why.
    if (!steam && !played && !epic) {
      const errs = [['Steam', report.steam], ['PlayStation', report.psn], ['Epic', report.epic]].filter(([, r]) => r && r.ok === false);
      throw Object.assign(new Error(errs.length ? errs.map(([l, r]) => (errs.length > 1 ? `${l}: ${r.error}` : r.error)).join(' ') : 'Epic isn\'t signed in yet, and the other imports are off.'), { status: errs.length ? errs[0][1].code : 409 });
    }

    const dismissed = new Set(Object.keys(dismissedHash).map(Number));
    const plan = planImport({
      plays: [...(steam ? steamPlays(steam.owned, steamMatch) : []), ...(played ? psnPlays(played, psnMatch) : [])],
      wishlist: steam ? steam.wishlist.map((w) => ({ igdbId: steamMatch.get(w.appid), ref: w.appid })) : [],
      ownedIds: new Set(steam ? steam.owned.map((g) => steamMatch.get(g.appid)).filter(Number.isSafeInteger) : []),
      list, dismissed, frozen, now: now.getTime(),
    });
    const details = plan.add.length ? await gamesByIds(igdb, plan.add.map((a) => a.igdbId), fetchFn) : [];
    const byId = new Map(details.map((g) => [g.igdbId, g]));

    // Reads done; now the writes.
    if (steam) {
      await storeHashSetMany(store, STEAM_MATCH_KEY, steamNew);
      await storeSet(store, STEAM_LIBRARY_KEY, libraryDoc(steam.owned, steamMatch, now.getTime()));
    }
    if (played) {
      await storeHashSetMany(store, PSN_MATCH_KEY, psnNew);
      await storeSet(store, PSN_LIBRARY_KEY, psnLibraryDoc(played, psnMatch, now.getTime()));
    }
    if (epic) {
      if (Object.keys(epicNew).length) await storeHashSetMany(store, EPIC_MATCH_KEY, epicNew);
      await storeSet(store, EPIC_LIBRARY_KEY, epic);
    }
    const done = { added: [], moved: [], removed: [], skipped: [] };
    for (const a of plan.add) {
      // An odd cover or link from IGDB costs the game its picture or link, never its place.
      const hit = byId.get(a.igdbId);
      const value = validateGame(hit).value || (hit && validateGame({ ...hit, cover: null, url: null }).value);
      if (!value) { done.skipped.push(a.igdbId); continue; }
      // HSETNX: a game placed by hand meanwhile wins.
      if (await storeHashSetNew(store, GAMES_LIST_KEY, String(a.igdbId), importEntry(value, a.status, a.ref, now, a.source))) done.added.push(`${value.name} (${a.status === 'playing' ? 'Playing' : 'Wishlist'})`);
    }
    for (const id of plan.move) {
      const e = list[String(id)];
      await storeHashSet(store, GAMES_LIST_KEY, String(id), { ...e, status: 'playing', since: at });
      done.moved.push(e.name);
    }
    for (const id of plan.remove) {
      await storeHashDelete(store, GAMES_LIST_KEY, String(id));
      done.removed.push(list[String(id)].name);
    }
    for (const r of Object.values(report)) delete r.code;
    const status = { at, ok: true, by, fallback: plan.fallback, ...done, steam: report.steam, psn: report.psn, epic: report.epic };
    // The Library card's details (gameslibrary.mjs): best effort, after the
    // list writes, so a failure here costs only the card's newest games.
    try {
      const [steamLib, psnLib, epicLib] = await Promise.all([STEAM_LIBRARY_KEY, PSN_LIBRARY_KEY, EPIC_LIBRARY_KEY].map((k) => storeGet(store, k)));
      const [details] = await storeHashGetAll(store, [LIBRARY_DETAILS_KEY]);
      const ids = detailIdsToFetch(steamLib, psnLib, details, now.getTime(), undefined, epicLib);
      if (ids.length) {
        const hits = await gamesByIds(igdb, ids, fetchFn);
        if (hits.length) await storeHashSetMany(store, LIBRARY_DETAILS_KEY, Object.fromEntries(hits.map((h) => [String(h.igdbId), detailEntry(h, now)])));
      }
      status.library = { fetched: ids.length };
    } catch (err) {
      status.library = { error: `Couldn't fetch the Library's details: ${err.message}` };
    }
    await storeSet(store, STEAM_STATUS_KEY, status);
    // The schedule gets the outcome only: cron-job.org fails a job whose answer
    // is too large, and the whole list (~165KB) is. Only the page reads the list.
    if (byCron) {
      res.status(200).json({ status });
      return;
    }
    const [after, ratings] = await storeHashGetAll(store, [GAMES_LIST_KEY, GAMES_RATINGS_KEY]);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ status, games: withRatings(await withPlay(store, listGames(after)), ratings) });
  } catch (err) {
    const message = err.status ? err.message : `Couldn't finish the import: ${err.message}`;
    await storeSet(store, STEAM_STATUS_KEY, { at, ok: false, by, error: message }).catch(() => {});
    res.status(err.status || 502).json({ error: message });
  } finally {
    if (claimed) await storeRelease(store, STEAM_LOCK_KEY).catch(() => {});
  }
}

// The Library card (api/_lib/gameslibrary.mjs): public, store reads only.
async function handleGamesLibrary(req, res) {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'gameslibrary is GET only.' });
    return;
  }
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  try {
    const [steamLib, psnLib, epicLib] = await Promise.all([STEAM_LIBRARY_KEY, PSN_LIBRARY_KEY, EPIC_LIBRARY_KEY].map((k) => storeGet(store, k)));
    const [details, ratings, list] = await storeHashGetAll(store, [LIBRARY_DETAILS_KEY, GAMES_RATINGS_KEY, GAMES_LIST_KEY]);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json(buildLibrary({ steamLib, psnLib, epicLib, details, ratings, list }));
  } catch (err) {
    res.status(502).json({ error: `Couldn't read the library: ${err.message}` });
  }
}

// The Platforms card (api/_lib/gamesettings.mjs). Answers carry the choices
// too, so the page holds no copy of them.
// The Discover card. GET is public and serves the cached lists, rebuilding
// them from IGDB when stale or built for other platforms; if that fails, the
// old lists go back with `stale: true` (or the error, with none kept). POST
// (login) is "not interested" and its undo.
async function handleGamesDiscover(req, res, fetchFn) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ error: 'gamesdiscover is GET or POST.' });
    return;
  }
  if (req.method === 'POST') {
    if (!process.env.SESSION_SECRET) {
      res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
      return;
    }
    if (!bearerOk(req)) {
      res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
      return;
    }
  }
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  try {
    if (req.method === 'POST') {
      const { value, error } = validateDiscoverWrite(req.body);
      if (error) {
        res.status(400).json({ error: `Nothing was saved — ${error}` });
        return;
      }
      if (value.action === 'ignore') await storeHashSet(store, DISCOVER_IGNORED_KEY, String(value.igdbId), { at: new Date().toISOString() });
      else await storeHashDelete(store, DISCOVER_IGNORED_KEY, String(value.igdbId));
      const [ignored] = await storeHashGetAll(store, [DISCOVER_IGNORED_KEY]);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ ignored: ignoredIds(ignored) });
      return;
    }
    const [settingsRaw, cached, [ignored]] = await Promise.all([
      storeGet(store, GAMES_SETTINGS_KEY),
      storeGet(store, DISCOVER_CACHE_KEY).catch(() => null),
      storeHashGetAll(store, [DISCOVER_IGNORED_KEY]),
    ]);
    const platformIds = chosenPlatformIds(readSettings(settingsRaw));
    const key = discoverKey(platformIds);
    let doc = cached;
    let stale = false;
    if (!discoverFresh(cached, key)) {
      const clientId = (process.env.TWITCH_CLIENT_ID || '').trim();
      const clientSecret = (process.env.TWITCH_CLIENT_SECRET || '').trim();
      try {
        if (!clientId || !clientSecret || !validTokenText(clientId) || !validTokenText(clientSecret)) {
          throw Object.assign(new Error('TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET are not both configured on this deployment (IGDB needs a Twitch developer app).'), { status: 503 });
        }
        doc = await buildDiscover({ clientId, clientSecret, store: igdbStore(store) }, platformIds, fetchFn);
        await storeSet(store, DISCOVER_CACHE_KEY, doc);
      } catch (err) {
        if (!cached) throw err;
        stale = true; // the old lists, even if built for other platforms, beat nothing
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ anticipated: doc.anticipated ?? null, popular: doc.popular ?? null, at: doc.at, errors: doc.errors || {}, stale, ignored: ignoredIds(ignored) });
  } catch (err) {
    // Neither Twitch credential ever appears in a message.
    res.status(err.status || 502).json({ error: err.status ? err.message : `Couldn't load Discover: ${err.message}` });
  }
}

async function handleGamesSettings(req, res) {
  if (req.method === 'POST') {
    if (!process.env.SESSION_SECRET) {
      res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
      return;
    }
    if (!bearerOk(req)) {
      res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
      return;
    }
  }
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  try {
    let settings;
    if (req.method === 'POST') {
      const { value, error } = validateSettings(req.body);
      if (error) {
        res.status(400).json({ error: `Nothing was saved — ${error}` });
        return;
      }
      settings = { ...value, updatedAt: new Date().toISOString() };
      await storeSet(store, GAMES_SETTINGS_KEY, settings);
    } else {
      settings = readSettings(await storeGet(store, GAMES_SETTINGS_KEY));
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ settings, choices: PLATFORM_CHOICES });
  } catch (err) {
    res.status(502).json({ error: `${req.method === 'POST' ? 'Couldn\'t save' : 'Couldn\'t read'} the settings: ${err.message}` });
  }
}

export default async function handler(req, res, fetchFn = fetch) {
  if (applyCors(req, res, { methods: 'GET, POST, OPTIONS', headers: 'Content-Type, Authorization' })) return;
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const resource = req.method === 'GET' ? (req.query && req.query.resource) : (req.body || {}).resource;
  if (req.method === 'GET' && resource === 'photos') {
    await handlePhotos(req, res, fetchFn);
    return;
  }
  if (req.method === 'GET' && resource === 'fishphotos') {
    await handlePhotos(req, res, fetchFn, 'FISH_PHOTOS_ALBUM');
    return;
  }
  if (req.method === 'GET' && resource === 'calendar') {
    // One month at a time (`?month=YYYY-MM`, default this month); each month is
    // cached on its own for the same five minutes.
    const win = monthWindow(req.query && req.query.month);
    if (!win) {
      res.status(400).json({ error: 'Use ?month=YYYY-MM, between 2020 and 2035.' });
      return;
    }
    await handleFeed(res, { name: `calendar:${win.month}`, envVar: 'FAM_CALENDAR_ICS', what: 'calendar', load: (url) => fetchCalendar(url, fetchFn, win).then((cal) => ({ ...cal, month: win.month })) });
    return;
  }
  if (resource === 'tvtrakt') {
    await handleTvTrakt(req, res, fetchFn);
    return;
  }
  if (resource === 'tvrefresh') {
    await handleTvRefresh(req, res, fetchFn);
    return;
  }
  if (resource === 'gamesearch') {
    await handleGameSearch(req, res, fetchFn);
    return;
  }
  if (resource === 'gameslist') {
    await handleGamesList(req, res);
    return;
  }
  if (resource === 'gamessettings') {
    await handleGamesSettings(req, res);
    return;
  }
  if (resource === 'gameslibrary') {
    await handleGamesLibrary(req, res);
    return;
  }
  if (resource === 'gamesdiscover') {
    await handleGamesDiscover(req, res, fetchFn);
    return;
  }
  if (resource === 'gamesrefresh') {
    await handleGamesRefresh(req, res, fetchFn);
    return;
  }
  if (resource === 'booksdiscover') {
    await handleBooksDiscover(req, res, fetchFn);
    return;
  }
  if (Object.hasOwn(HARDCOVER_RESOURCES, resource)) {
    await handleBookUpdate(req, res, fetchFn, resource);
    return;
  }
  if (resource === 'fishcodes') {
    await handleFishCodes(req, res);
    return;
  }
  if (resource === 'fishcatches') {
    await handleFishCatches(req, res);
    return;
  }
  // Only the store resources exist here; anything else is a mistake.
  const STORE_RESOURCES = [...Object.keys(TASK_RESOURCES), ...Object.keys(QUICKLINK_RESOURCES), 'fishtrips', 'fishlures', 'fishlurephoto', 'sitebadges', 'taskfile', 'alltasks'];
  if (!STORE_RESOURCES.includes(resource) || (resource === 'alltasks' && req.method !== 'GET')) {
    res.status(req.method === 'GET' ? 405 : 400).json({ error: `Unknown resource: use ${STORE_RESOURCES.map((r) => `"${r}"`).join(', ')} or (GET) "photos" / "fishphotos" / "calendar".` });
    return;
  }

  // Everything but the public quick-links, trip-log, lures and lure-picture reads needs a login.
  if (req.method === 'POST' || resource === 'sitebadges' || resource === 'taskfile' || resource === 'alltasks' || Object.hasOwn(TASK_RESOURCES, resource)) {
    const sessionSecret = process.env.SESSION_SECRET;
    if (!sessionSecret) {
      res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
      return;
    }
    const keyed = req.method === 'GET' && (resource === 'taskfile' || resource === 'alltasks') && tasksKeyOk(req);
    if (!keyed && !bearerOk(req)) {
      res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
      return;
    }
  }
  await handleStoreResource(req, res, resource);
}
