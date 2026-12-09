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
// `resource=bookpause` ({ userBookId }) moves Currently Reading to Paused.
//
// myBooks' Holds card reads the manager's Libby holds live (api/_lib/
// libby.mjs; undocumented Libby interface), all POST and login-gated:
// `resource=libbypair` ({ code }: the 8 digits from Libby's Copy To Another
// Device) pairs a new Libby "device" and keeps its token in the store
// (`books:libby`), never answering with it; `resource=libbyholds`
// ({ refresh? }) → { paired, pairedAt, holds, cards, holdFields }, cached
// 2 minutes per instance; `resource=libbyunpair` forgets the token.
// Libby's phone now ASKS for a code instead of showing one, so
// `resource=libbycode` makes a fresh Libby chip, keeps its token pending
// (`books:libby:pending`, 15 minutes) and answers { code } for the page to
// show; `resource=libbycheck` is polled by the page until the phone has
// linked it, then moves the token to `books:libby`.
//
// fish.html's Photos tab reads its own album through `?resource=fishphotos`: same
// code and cache rules, but the token is the FISH_PHOTOS_ALBUM Vercel variable
// and the cache entry is separate from myFAM's.
// (FISH_PHOTOS_ALBUM is set in Vercel production, and must be an old-style token
// from a Public Website link, https://www.icloud.com/sharedalbum/#<token>: the newer
// photos.icloud.com/shared/album/055-… links 404 on this API. A change to it needs a deploy.)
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

import { verifyToken } from './_lib/auth.mjs';
import { applyCors } from './_lib/cors.mjs';
import { storeGet, storeSet, storeRelease } from './_lib/store.mjs';
import { resolveStore } from './plans.js';
import { fetchSharedAlbum } from './_lib/sharedalbum.mjs';
import { fetchCalendar, monthWindow } from './_lib/calendarfeed.mjs';
import { validateTaskPatch, applyTaskPatch, validateQuickLinks, normalizeQuickLinks } from './vikings.js';
import { validateTrips, normalizeTrips, SEED_TRIPS } from './_lib/fishtrips.mjs';
import { validateLures, normalizeLures, decodeLurePhoto, isLureId } from './_lib/fishlures.mjs';
import { validateBookUpdate, updateReadingBook, validateBookSearch, searchBooks, validateBookAdd, addBook, validateBookResume, resumeBook, pauseBook } from './_lib/bookupdate.mjs';
import { validatePairCode, pairLibby, fetchHolds, startPairing, checkPairing, acquireChip } from './_lib/libby.mjs';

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
// The Equipment tab's favourite lures (api/_lib/fishlures.mjs): public GET, login-gated
// POST, an empty list until the first Save.
const FISH_LURES_KEY = 'fish:lures';
// One key per lure picture (a JPEG data URL), so the lures list stays small.
const lurePhotoKey = (id) => `fish:lurephoto:${id}`;
// mybooks.html (myBooks): its own Tasks and Quick Links, never shared.
const BOOKS_TASKS_KEY = 'books:tasks';
const BOOKS_QUICKLINKS_KEY = 'books:quicklinks';
// The paired Libby token ({ identity, pairedAt, cards }). Read only by
// handleLibby; never sent to the page.
const BOOKS_LIBBY_KEY = 'books:libby';
const BOOKS_LIBBY_PENDING_KEY = 'books:libby:pending';
const LIBBY_PENDING_SECONDS = 15 * 60;
const LIBBY_CACHE_MS = 2 * 60 * 1000;
let libbyCache = null; // { at, body } for libbyholds; dropped on pair/unpair

export { TASKS_KEY, QUICKLINKS_KEY, FISH_TASKS_KEY, FISH_QUICKLINKS_KEY, FISH_TRIPS_KEY, FISH_LURES_KEY, BOOKS_TASKS_KEY, BOOKS_QUICKLINKS_KEY };

// Which Tasks / Quick Links pair a resource name addresses: one entry per site
// on this endpoint. Quick-links reads are public; task reads need the login.
const TASK_RESOURCES = { tasks: TASKS_KEY, fishtasks: FISH_TASKS_KEY, bookstasks: BOOKS_TASKS_KEY };
const QUICKLINK_RESOURCES = { quicklinks: QUICKLINKS_KEY, fishquicklinks: FISH_QUICKLINKS_KEY, booksquicklinks: BOOKS_QUICKLINKS_KEY };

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

// Auth has already been checked by the caller.
async function handleStoreResource(req, res, resource) {
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  try {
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
// The five Hardcover resources share this gate and differ only in what they
// validate, call and answer: bookupdate (progress/review), booksearch (the
// Add a book search; POST so the query isn't cached or logged in a URL) and
// bookadd (adds to the card's shelf), bookresume (Want/Paused/DNF → Reading)
// and bookpause (Reading → Paused).
const HARDCOVER_RESOURCES = {
  bookupdate: { validate: validateBookUpdate, run: updateReadingBook, key: 'book', verb: 'save to' },
  booksearch: { validate: validateBookSearch, run: searchBooks, key: 'search', verb: 'search' },
  bookadd: { validate: validateBookAdd, run: addBook, key: 'book', verb: 'add to' },
  bookresume: { validate: validateBookResume, run: resumeBook, key: 'book', verb: 'resume in' },
  bookpause: { validate: validateBookResume, run: pauseBook, key: 'book', verb: 'pause in' },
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

// myBooks → Libby (api/_lib/libby.mjs). POST only, login checked first.
// A 409 from Libby (pairing no longer accepted) is passed on as 409, never
// 401, which the page reads as its own login expiring.
export const LIBBY_RESOURCES = ['libbypair', 'libbyholds', 'libbyunpair', 'libbycode', 'libbycheck'];
async function handleLibby(req, res, fetchFn, resource) {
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
  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({ error: 'No store is configured on this deployment (see resolveStore in api/plans.js).' });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (resource === 'libbypair') {
      const { value, error } = validatePairCode(req.body);
      if (error) { res.status(400).json({ error }); return; }
      const { identity, cards } = await pairLibby(value.code, fetchFn);
      const pairedAt = new Date().toISOString();
      await storeSet(store, BOOKS_LIBBY_KEY, { identity, pairedAt, cards });
      libbyCache = null;
      res.status(200).json({ paired: true, pairedAt, cards });
      return;
    }
    if (resource === 'libbycode') {
      const { identity, chip, code, expiresAt } = await startPairing(fetchFn);
      await storeSet(store, BOOKS_LIBBY_PENDING_KEY, { identity, chip, code, startedAt: new Date().toISOString() }, LIBBY_PENDING_SECONDS);
      res.status(200).json(expiresAt ? { code, expiresAt } : { code });
      return;
    }
    if (resource === 'libbycheck') {
      const pending = await storeGet(store, BOOKS_LIBBY_PENDING_KEY);
      if (!pending?.identity) { res.status(410).json({ error: 'No code is waiting (they last 15 minutes here). Get a new code.' }); return; }
      if (!pending.code) { res.status(410).json({ error: 'That code is from before an update. Get a new code.' }); return; }
      let got;
      try {
        got = await checkPairing(pending.identity, pending.code, fetchFn, pending.chip || null);
      } catch (err) {
        // Libby matched the code but a later step failed: the code is spent,
        // so forget it (410 stops the page's polling and shows the reason).
        if (!err.final) throw err;
        await storeRelease(store, BOOKS_LIBBY_PENDING_KEY);
        res.status(410).json({ error: err.message });
        return;
      }
      if (!got.paired) {
        // Libby replaces a code every minute: keep and show the new one.
        if (got.code) {
          await storeSet(store, BOOKS_LIBBY_PENDING_KEY, { ...pending, code: got.code }, LIBBY_PENDING_SECONDS);
          res.status(200).json(got.expiresAt ? { paired: false, waiting: true, code: got.code, expiresAt: got.expiresAt } : { paired: false, waiting: true, code: got.code });
          return;
        }
        res.status(200).json({ paired: false, waiting: true });
        return;
      }
      const pairedAt = new Date().toISOString();
      await storeSet(store, BOOKS_LIBBY_KEY, { identity: got.identity, chip: got.chip || null, pairedAt, cards: got.cards });
      await storeRelease(store, BOOKS_LIBBY_PENDING_KEY);
      libbyCache = null;
      res.status(200).json({ paired: true, pairedAt, cards: got.cards });
      return;
    }
    if (resource === 'libbyunpair') {
      await storeRelease(store, BOOKS_LIBBY_KEY);
      libbyCache = null;
      res.status(200).json({ paired: false });
      return;
    }
    const refresh = (req.body || {}).refresh === true;
    if (!refresh && libbyCache && Date.now() - libbyCache.at < LIBBY_CACHE_MS) {
      res.status(200).json(libbyCache.body);
      return;
    }
    const stored = await storeGet(store, BOOKS_LIBBY_KEY);
    if (!stored?.identity) {
      res.status(200).json({ paired: false });
      return;
    }
    let got;
    try {
      got = await fetchHolds(stored.identity, fetchFn);
    } catch (err) {
      // A refused token: ask for a fresh one for the same chip first, as
      // libbyapp.com does (Sentry#acquireChip on missing_chip), and keep it.
      if (err.status !== 409 || !stored.chip) throw err;
      const fresh = await acquireChip(stored.identity, stored.chip, fetchFn).catch(() => null);
      if (!fresh) throw err;
      await storeSet(store, BOOKS_LIBBY_KEY, { ...stored, identity: fresh.identity, chip: fresh.chip });
      got = await fetchHolds(fresh.identity, fetchFn);
    }
    const body = { paired: true, pairedAt: stored.pairedAt || null, ...got };
    libbyCache = { at: Date.now(), body };
    res.status(200).json(body);
  } catch (err) {
    // Libby's messages never carry the token (it travels only in a header).
    res.status(err.status || 502).json({ error: err.status ? err.message : `Couldn't reach the store or Libby: ${err.message}` });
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
  if (LIBBY_RESOURCES.includes(resource)) {
    await handleLibby(req, res, fetchFn, resource);
    return;
  }
  if (Object.hasOwn(HARDCOVER_RESOURCES, resource)) {
    await handleBookUpdate(req, res, fetchFn, resource);
    return;
  }
  // Only the store resources exist here; anything else is a mistake.
  const STORE_RESOURCES = [...Object.keys(TASK_RESOURCES), ...Object.keys(QUICKLINK_RESOURCES), 'fishtrips', 'fishlures', 'fishlurephoto'];
  if (!STORE_RESOURCES.includes(resource)) {
    res.status(req.method === 'GET' ? 405 : 400).json({ error: `Unknown resource: use ${STORE_RESOURCES.map((r) => `"${r}"`).join(', ')} or (GET) "photos" / "fishphotos" / "calendar".` });
    return;
  }

  // Everything but the public quick-links, trip-log, lures and lure-picture reads needs a login.
  if (req.method === 'POST' || Object.hasOwn(TASK_RESOURCES, resource)) {
    const sessionSecret = process.env.SESSION_SECRET;
    if (!sessionSecret) {
      res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
      return;
    }
    if (!bearerOk(req)) {
      res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
      return;
    }
  }
  await handleStoreResource(req, res, resource);
}
