// Vercel serverless function: lets the "Last synced" link on the page kick
// off a fresh run of the Sync Fantasy Rosters GitHub Action on demand, instead
// of waiting for the next scheduled run (every 4 hours).
//
// That scheduled run is cron-job.org calling this same endpoint, not a
// `schedule:` trigger in the workflow: GitHub's scheduler was delayed or
// skipped runs unpredictably. The scheduler authenticates with
// GAMETIME_CHECK_SECRET as a Bearer header (cronAuthorized, like the other
// cron endpoints) and takes the same cooldown, but a cooldown hit answers 200
// `skipped` rather than 429 — a manual sync a minute earlier already did the
// job, and a 429 would read as a failed run in the scheduler's history.
//
// Otherwise login-gated: it requires the same Bearer token as every other write
// (api/login.js), and the page only shows the button when logged in. It
// used to be public, which let anyone with curl dispatch syncs — each one a
// full pass over MFL's rate limit, on the manager's account. It holds a
// write-scoped GitHub token (GITHUB_DISPATCH_TOKEN — a fine-grained PAT
// limited to this repo's Actions: write permission, never MFL/ESPN
// credentials).
//
// It also enforces a cooldown, held in the plans Upstash store rather than
// in this module: a module-level timestamp resets on every cold start, and
// two concurrent instances each keep their own. Its length is set by how
// long a sync RUNS, not how fast a person clicks — a run takes 60-120s and
// the workflow queues dispatches rather than dropping them, so a gap shorter
// than a run lets syncs go back to back. With the login gate the cooldown
// guards against an accidental double-click or a stuck retry, not an
// attacker, which is why COOLDOWN_MS can sit closer to a run's length.
//
// With no store configured, or the store unreachable, it falls back to the
// old module-level check, so the button keeps working through an outage.
//
// `?target=books` dispatches myBooks' Hardcover sync (sync-books.yml) instead,
// for mybooks.html's sync button — a query parameter, not a body field, so
// the CORS preflight stays as it is. It rides this endpoint because Hobby
// caps the deployment at 12 functions. Each target has its own cooldown key,
// so a books click never blocks a rosters sync or the cron. A books run takes
// ~30s and touches only Hardcover, so its cooldown is shorter.
//
// `?target=books&after=save` is the sync mybooks.html sends by itself after a
// Hardcover save, add or move. It has its own key and only a 10-second floor
// (a stuck loop's guard, not a rate limit): the 2-minute window refused the
// second of two saves a minute apart, leaving the published file without it
// until the page's retry or the next scheduled run. Back-to-back runs are fine
// here: sync-books.yml's concurrency group keeps one run and one pending,
// a newer dispatch replacing the pending one, and the page itself sends the
// next one only once the last has finished. `after` means nothing to rosters.

import { cronAuthorized, verifyToken } from './_lib/auth.mjs';
import { applyCors } from './_lib/cors.mjs';
import { storeClaim, storeRelease } from './_lib/store.mjs';
import { resolveStore } from './plans.js';

const OWNER = 'shamrock84';
const REPO = 'shamrock84.github.io';
const REF = 'main';

const COOLDOWN_MS = 5 * 60 * 1000; // 5 min
const BOOKS_COOLDOWN_MS = 2 * 60 * 1000;
const BOOKS_SAVE_COOLDOWN_MS = 10 * 1000;
const TARGETS = {
  rosters: { workflow: 'sync-fantasy-rosters.yml', cooldownKey: 'sync:cooldown', cooldownMs: COOLDOWN_MS },
  books: { workflow: 'sync-books.yml', cooldownKey: 'sync:books:cooldown', cooldownMs: BOOKS_COOLDOWN_MS },
};
const BOOKS_AFTER_SAVE = { workflow: 'sync-books.yml', cooldownKey: 'sync:books:save:cooldown', cooldownMs: BOOKS_SAVE_COOLDOWN_MS };

function queryParam(req, name) {
  const v = req.query?.[name];
  if (v != null) return v;
  return req.url ? new URL(req.url, 'http://x').searchParams.get(name) : null;
}

// No target is rosters, so cron-job.org's call and myFFL's button are unchanged.
function targetOf(req) {
  const t = queryParam(req, 'target') || 'rosters';
  if (!Object.hasOwn(TARGETS, t)) return null;
  if (t === 'books' && queryParam(req, 'after') === 'save') return BOOKS_AFTER_SAVE;
  return TARGETS[t];
}

// Fallback only — see the header. Resets on cold start. Per cooldown key.
const lastTriggeredAt = {};

function cooldownRefusal(res, remainingMs, target) {
  const minutes = Math.max(1, Math.ceil(remainingMs / 60000));
  res.status(429).json({
    error: target.cooldownMs < 60000
      ? 'A sync was requested a few seconds ago — try again shortly.'
      : `A sync was requested recently. Manual syncs are limited to one every ${target.cooldownMs / 60000} minutes — try again in ${minutes} min.`,
    retryAfterSeconds: Math.ceil(remainingMs / 1000),
  });
}

// Returns { ok: true, release } when this request may dispatch, or
// { ok: false, remainingMs } when it's inside the cooldown. `release` hands
// the cooldown back if the dispatch then fails, so a GitHub hiccup doesn't
// cost the manager ten minutes.
async function takeCooldown({ cooldownKey, cooldownMs }) {
  const store = resolveStore(process.env);
  if (store) {
    try {
      const claim = await storeClaim(store, cooldownKey, cooldownMs / 1000);
      if (!claim.claimed) return { ok: false, remainingMs: claim.remainingMs };
      return { ok: true, release: () => storeRelease(store, cooldownKey).catch(() => {}) };
    } catch (err) {
      console.error(`trigger-sync: shared cooldown unavailable, using this instance's: ${err.message}`);
    }
  }
  const previous = lastTriggeredAt[cooldownKey] || 0;
  const sinceLast = Date.now() - previous;
  if (sinceLast < cooldownMs) return { ok: false, remainingMs: cooldownMs - sinceLast };
  lastTriggeredAt[cooldownKey] = Date.now();
  return { ok: true, release: async () => { lastTriggeredAt[cooldownKey] = previous; } };
}

export default async function handler(req, res) {
  if (applyCors(req, res, { methods: 'POST, OPTIONS', headers: 'Authorization' })) return;
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }
  const target = targetOf(req);
  if (!target) {
    res.status(400).json({ error: 'Unknown sync target.' });
    return;
  }

  const authHeader = req.headers.authorization || '';
  // Checked before the cooldown, so an unauthenticated request can't spend it
  // and lock the manager out of their own button.
  const fromCron = cronAuthorized(req, process.env.GAMETIME_CHECK_SECRET);
  if (!fromCron) {
    const sessionSecret = process.env.SESSION_SECRET;
    if (!sessionSecret) {
      res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
      return;
    }
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!verifyToken(bearer, sessionSecret)) {
      res.status(401).json({ error: 'Log in to sync.' });
      return;
    }
  }

  const token = process.env.GITHUB_DISPATCH_TOKEN;
  if (!token) {
    res.status(500).json({ error: 'GITHUB_DISPATCH_TOKEN is not configured on this deployment.' });
    return;
  }

  const cooldown = await takeCooldown(target);
  if (!cooldown.ok && fromCron) {
    res.status(200).json({ ok: true, skipped: 'cooldown', retryAfterSeconds: Math.ceil(cooldown.remainingMs / 1000) });
    return;
  }
  if (!cooldown.ok) {
    cooldownRefusal(res, cooldown.remainingMs, target);
    return;
  }

  try {
    const ghRes = await fetch(
      `https://api.github.com/repos/${OWNER}/${REPO}/actions/workflows/${target.workflow}/dispatches`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        // return_run_details: GitHub answers with the run it started, so
        // myBooks can watch that run instead of guessing it from a list.
        body: JSON.stringify({ ref: REF, return_run_details: true }),
      }
    );
    if (!ghRes.ok) {
      const bodyText = await ghRes.text();
      throw new Error(`GitHub API returned ${ghRes.status}: ${bodyText.slice(0, 300)}`);
    }
    // The dispatch has happened, so an unreadable answer is not a failure.
    const run = await ghRes.json().catch(() => null);
    res.status(200).json({ ok: true, ...(run?.workflow_run_id ? { runId: run.workflow_run_id } : {}) });
  } catch (err) {
    await cooldown.release();
    res.status(502).json({ error: `Failed to trigger sync: ${err.message}` });
  }
}

export { COOLDOWN_MS, BOOKS_COOLDOWN_MS, BOOKS_SAVE_COOLDOWN_MS };
