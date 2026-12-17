// Replays Hardcover changes onto Goodreads. Orchestration only; the
// reasoning, the limits and what is (and isn't) replayed live in
// scripts/lib/goodreads.mjs.
//
// Run by .github/workflows/sync-books.yml right after data/books.json is
// written, so a myBooks save reaches Goodreads within a minute or two.
// Inputs (env): GOODREADS_COOKIE (unset: skipped, so the books sync works
// without it), HARDCOVER_TOKEN (for Goodreads ids), GOODREADS_DRY_RUN=1
// (read and plan, write nothing). Paths: BOOKS_PATH, GOODREADS_STATE_PATH.
//
// State: data/goodreads-sync.json, per Hardcover user_book id, the
// Goodreads-visible state last replayed ({shelf, rating}) and, once found,
// the Goodreads edition (`gr`). No file means the first run: the baseline is
// recorded and nothing is written to Goodreads.
//
// Failure policy:
//   - A change not finished this run (budget spent, the WAF, an error) stays
//     planned and is retried next run. Writes are safe to repeat: each run
//     re-reads the edition's page and sends only what still differs.
//   - A book that fails MAX_TRIES runs in a row is given up on (a warning),
//     so one bad book can't hold the queue forever.
//   - A signed-out cookie fails the run (red, emailed), after saving the
//     state: it needs a new GOODREADS_COOKIE secret. Nothing is requested
//     when there is nothing to replay, so an expired cookie shows up at the
//     next change, not before.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import {
  baselineState, planChanges, pruneState, settled, serializeState, goodreadsClient, adoptProgress,
  findSession, sessionPosition, progressMatches,
  CANDIDATES_QUERY, candidatePaths, findEdition, writesNeeded, GoodreadsLimit, GoodreadsAuth,
} from './lib/goodreads.mjs';
import { hardcoverQuery } from './lib/hardcover.mjs';

export const MAX_TRIES = 3;

export async function run({ env = process.env, fetchImpl = fetch, sleep, log = console.log } = {}) {
  const BOOKS = env.BOOKS_PATH || 'data/books.json';
  const STATE = env.GOODREADS_STATE_PATH || 'data/goodreads-sync.json';
  const DRY = env.GOODREADS_DRY_RUN === '1' || env.GOODREADS_DRY_RUN === 'true';
  const cookie = env.GOODREADS_COOKIE || '';
  const hcToken = env.HARDCOVER_TOKEN || '';
  if (!cookie.trim()) { log('GOODREADS_COOKIE is not set; Goodreads replay skipped.'); return 0; }
  const books = JSON.parse(readFileSync(BOOKS, 'utf8')).books || [];
  const before = existsSync(STATE) ? readFileSync(STATE, 'utf8') : null;

  if (!before) {
    const base = baselineState(books);
    log(`No ${STATE}: recording the baseline (${books.length} books); nothing is replayed until something changes in Hardcover.`);
    if (!DRY) writeFileSync(STATE, serializeState(base));
    return 0;
  }

  const state = pruneState(JSON.parse(before), books);
  if (adoptProgress(state, books)) log('Recorded current Hardcover progress for books tracked before progress was (nothing posted for it).');
  const plan = planChanges(books, state);
  let failed = 0, authFailed = false;
  const save = () => {
    const out = serializeState(state);
    if (DRY) log('Dry run: state not written.');
    else if (out !== before) { writeFileSync(STATE, out); log(`Wrote ${STATE}.`); }
  };

  // Changes Goodreads can't show (to Paused or DNF, a removed rating or
  // progress) settle without a request.
  const work = [];
  for (const c of plan) {
    if (!c.shelf && c.rating == null && c.progress == null) state.books[c.book.id] = settled(state.books[c.book.id], c.want);
    else work.push(c);
  }
  log(`${plan.length} change(s) since last replay; ${work.length} for Goodreads.`);
  if (!work.length) { save(); return 0; }

  // Goodreads id candidates from Hardcover, for books not yet resolved.
  let candidates = new Map();
  const unresolved = work.filter(c => !state.books[c.book.id]?.gr).map(c => c.book.id);
  if (unresolved.length) {
    try {
      const data = await hardcoverQuery(hcToken, CANDIDATES_QUERY, { ids: unresolved }, fetchImpl);
      candidates = new Map((data.user_books || []).map(ub => [ub.id, ub]));
    } catch (err) {
      log(`::warning::Hardcover candidates unavailable (${err.message}); unresolved books wait for the next run.`);
    }
  }

  const client = goodreadsClient(cookie, { fetchImpl, ...(sleep ? { sleep } : {}) });
  for (const c of work) {
    const id = c.book.id;
    const onRecord = Boolean(state.books[id]); // in the baseline, or replayed since
    const prev = state.books[id] || { shelf: null, rating: null };
    const label = `"${c.book.title}"`;
    try {
      const paths = prev.gr ? [`/book/show/${prev.gr}`] : candidatePaths(candidates.get(id));
      if (!paths.length) {
        if (!prev.gr && !candidates.has(id)) continue; // no candidates this run; retried next run
        log(`::warning::${label}: no Goodreads id or ISBN in Hardcover; not replayed.`);
        state.books[id] = settled(prev, c.want);
        continue;
      }
      const page = await findEdition(client, paths);
      if (!page) {
        log(`::warning::${label}: none of ${paths.join(', ')} loaded on Goodreads; not replayed.`);
        state.books[id] = settled(prev, c.want);
        continue;
      }
      // No candidate is shelved. For a book on record since the baseline,
      // that means Goodreads holds it under an edition Hardcover didn't name,
      // and writing to the first candidate would make a duplicate (Piranesi,
      // 2026-12-16). Only a book added to Hardcover after the baseline may
      // take the first candidate. The change is settled with a warning
      // (retrying finds nothing new); giving the book its Goodreads number as
      // "gr" in the state file makes the next change go there.
      if (!page.shelf && !prev.gr && onRecord) {
        log(`::warning::${label}: none of the ${paths.length} Goodreads editions Hardcover lists is on your shelves, so nothing was written (it would be a duplicate). If the book is on Goodreads, add "gr":"<its /book/show number>" to user_book ${id} in ${STATE}.`);
        state.books[id] = settled(prev, c.want);
        continue;
      }
      const writes = writesNeeded(c, page);
      if (writes.length > client.callsLeft) {
        log(`${label} needs ${writes.length} write(s), ${client.callsLeft} left this run; it and the rest wait for the next run.`);
        break;
      }
      if (c.progress != null && client.postsLeft < 1) {
        log(`${label} has progress to post and the run's ${client.postsUsed} progress posts are spent; it and the rest wait for the next run.`);
        break;
      }
      const parts = writes.map(w => (w.kind === 'shelf' ? `shelf → ${w.input.shelfName}` : `rating → ${w.input.rating}★`));
      // What Goodreads held before, and how this edition was chosen, so a log
      // alone shows the write went to the edition the manager had shelved:
      // "remembered" (gr from an earlier run), "shelved" (the candidate that
      // had a shelf) or "first candidate" (none had one: a book new to Goodreads).
      const how = prev.gr ? 'remembered' : page.shelf ? 'shelved' : 'first candidate';
      let was = `was ${page.shelf || 'unshelved'}${page.rating ? `, ${page.rating}★` : ''}`;
      if (!DRY) for (const w of writes) await client.mutate(page.jwt, w.query, w.input);
      // Progress after the shelf: a book moved to Reading in this same save
      // only appears among Goodreads' reading sessions once shelved. Posted
      // only if Goodreads has the book currently-reading and at another
      // position: a repeat would be a second feed update.
      if (c.progress != null && DRY && c.shelf === 'currently-reading' && page.shelf !== 'currently-reading') {
        parts.push(`progress → ${c.progress}% (once shelved)`); // a dry run doesn't shelve, so Goodreads can't show it yet
      } else if (c.progress != null) {
        const session = findSession(await client.readingSessions({ fresh: writes.some(w => w.input.shelfName === 'currently-reading') }), page.legacyId);
        if (!session) {
          parts.push(`progress ${c.progress}% not posted (not currently-reading on Goodreads)`);
          log(`::warning::${label}: Goodreads #${page.legacyId} isn't among your currently-reading books there, so progress ${c.progress}% wasn't posted.`);
        } else {
          was += `, at ${sessionPosition(session)}`;
          if (progressMatches(session, c.progress)) parts.push(`progress already ${c.progress}%`);
          else {
            if (!DRY) await client.postProgress(page.legacyId, c.progress);
            parts.push(`progress → ${c.progress}%`);
          }
        }
      }
      const what = parts.join(', ') || 'already matches';
      if (DRY) { log(`Dry run: ${label} → Goodreads #${page.legacyId} (${how} edition; ${was}): ${what}`); continue; }
      state.books[id] = settled(prev, c.want, page.legacyId);
      log(`${label} → Goodreads #${page.legacyId} (${how} edition; ${was}): ${what}`);
    } catch (err) {
      if (err instanceof GoodreadsAuth) { authFailed = true; log(`::error::${err.message}. Copy the Cookie header from a signed-in goodreads.com page into the GOODREADS_COOKIE secret.`); break; }
      if (err instanceof GoodreadsLimit) { log(`::warning::${err.message}; the remaining changes wait for the next run.`); break; }
      failed++;
      const tries = (prev.tries || 0) + 1;
      if (tries >= MAX_TRIES) {
        log(`::warning::${label}: ${err.message}. Failed ${tries} runs in a row; given up (change it again in Hardcover to retry).`);
        state.books[id] = settled(prev, c.want);
      } else {
        log(`::warning::${label}: ${err.message} (try ${tries} of ${MAX_TRIES}).`);
        state.books[id] = { ...prev, tries };
      }
    }
  }
  log(`Goodreads requests: ${client.pagesUsed} page(s), ${client.callsUsed} API call(s), ${client.postsUsed} progress post(s).`);
  save();
  return authFailed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await run();
