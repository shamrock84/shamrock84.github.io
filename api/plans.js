// Vercel serverless function: stores the roster planning values — planned
// contract lengths, planned salaries, planned cuts, and manually-confirmed
// Results corrections — server-side so they follow the manager between
// devices instead of living in one browser's localStorage.
//
// Why this exists: plans were browser-local from the start, which meant an
// iPad and a phone kept entirely separate copies and neither knew about the
// other. That reads as data loss even though nothing was lost.
//
// Requires a valid Bearer token from api/login.js — the same stateless token
// the lineup editor and the Admin tab use. A plan is strategy (see
// plannedSalary in myffl.html: they're withheld from logged-out viewers
// precisely because anyone can open a card), so this endpoint must never
// answer an unauthenticated read. That is also why the plans are NOT kept in
// the repo the way config/leagues.json is — this repository is public, and
// committing them would publish exactly what the logged-out gate hides.
//
// Needs an Upstash Redis store connected to the Vercel project (Storage ->
// Marketplace -> Upstash -> Redis; Vercel's own first-party "KV" product is
// retired and no longer offered in that dialog). Spoken to over its REST API
// with plain fetch rather than an SDK, to keep the project's no-dependency
// property intact — which is also why it has to be Upstash rather than the
// marketplace's "Redis" entry: that one hands back a redis:// connection
// string, and speaking that protocol would mean taking on a client library.
//
// The credentials are read under either name Vercel might inject them as,
// since the integration has used both: KV_REST_API_URL/KV_REST_API_TOKEN and
// UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN. Accepting both removes a
// setup step that otherwise fails with a 500 and no obvious cause.
//
// The site password gates a single account, so there is one plan document,
// not one per user. PLANS_KEY is that document.

import { verifyToken } from './_lib/auth.mjs';
import { applyCors } from './_lib/cors.mjs';
import { validateTaskFiles, normalizeTaskFiles, keepUnmentionedFiles, releaseDroppedFiles } from './_lib/taskfiles.mjs';

const PLANS_KEY = 'myffl:plans';

// Bounds, so a malformed or hostile client can't push an unbounded blob into
// the store. Comfortably above any real roster: 18 leagues x ~30 players is
// ~540 entries per kind.
const MAX_LEAGUES = 200;
const MAX_ENTRIES_PER_LEAGUE = 400;
const MAX_VALUE_LENGTH = 8;
const MAX_BODY_BYTES = 256 * 1024;

// resultOverrides is keyed leagueId -> year -> the manager's confirmed rank
// (a string, same shape as every other plan kind — see setResultOverride in
// myffl.html). Presence of an entry IS its confirmation; there is no
// separate confirmed flag to validate here.
// backupPlans is the Game-Time Watchlist's pick of who replaces an injured
// starter: leagueId -> starter's player id -> replacement's player id.
// notifyPlans is whether the game-time push covers a designated BENCH player:
// leagueId -> player id -> 'on' | 'off'. Absent means "follow the default" (on
// for a starter's chosen backup), which is why 'off' has to be stored.
// digestDismissals is the Problems Digest's dismissed rows: leagueId -> a
// row key (see digestProblemKey in myffl.html) -> '1'. The page deletes a
// dismissal when its problem clears, so an entry here is always a live one.
const PLAN_KINDS = ['contractPlans', 'salaryPlans', 'cutPlans', 'backupPlans', 'notifyPlans', 'resultOverrides', 'digestDismissals'];

// The Planning tab's task list. Id-keyed rather than leagueId -> playerId ->
// value — a task isn't scoped to a league or a player — so it doesn't fit
// the PLAN_KINDS shape above and gets its own validate/merge pair instead of
// joining that loop. The id is generated client-side (see makeTaskId in
// myffl.html); a real collision between two devices is not a case worth
// building for, so a collision resolves the same way PLAN_KINDS does —
// stored wins.
const MAX_TASKS = 300;
// Raised from 200: the whole plans document is validated and pushed
// atomically (see mergePlans/handler below), so one task over this limit
// doesn't just fail to save itself — it 400s every push of the entire
// document, silently blocking every other plan and task on whichever
// device holds it until it's fixed. That's exactly what happened with a
// 308-character task, and tasks are routinely used for full feature specs
// (see CLAUDE.md's "Working through the Tasks card"), so 200 was always
// going to be hit. 2000 comfortably covers that use while still bounding
// the store.
const MAX_TASK_TEXT_LENGTH = 2000;
const MAX_TASK_CATEGORY_LENGTH = 40;

// Favorites: the manager's picks that tint the page (today only NFL teams,
// highlighted and kept visible on the NFL tab's collapsed cards). One whole
// value rather than an id-keyed map, so it fits neither PLAN_KINDS nor tasks
// and gets its own validate/merge. Team codes are the page's depth-chart
// abbreviations; shape-only here, like everything else in this file.
const MAX_FAVORITE_NFL_TEAMS = 32;
const MAX_TEAM_CODE_LENGTH = 4;

// Exported for the unit test in scripts/test-plans.mjs. Vercel only ever
// invokes the default export, so extra named exports cost nothing at runtime.
export { validatePlans, mergePlans, emptyDocument, resolveStore, validateTasks, mergeTasks, validateFavorites, mergeFavorites, PLANS_KEY };

// The Upstash integration has injected its REST credentials under two
// different prefixes over time, and which one a project gets depends on when
// and how the store was connected. Take either, preferring the KV_* pair
// since a project carrying both got them from the Vercel-managed side.
// Returns null when neither pair is fully present — a half-configured pair is
// treated as absent rather than used, so the failure is the clear "not
// configured" message instead of a fetch to `undefined/get/...`.
function resolveStore(env) {
	const pairs = [
		[env.KV_REST_API_URL, env.KV_REST_API_TOKEN],
		[env.UPSTASH_REDIS_REST_URL, env.UPSTASH_REDIS_REST_TOKEN],
	];
	for (const [url, token] of pairs) {
		if (url && token) return { url: url.replace(/\/+$/, ''), token };
	}
	return null;
}

function emptyDocument() {
  return { contractPlans: {}, salaryPlans: {}, cutPlans: {}, backupPlans: {}, notifyPlans: {}, resultOverrides: {}, digestDismissals: {}, tasks: {}, favorites: { nflTeams: [] }, updatedAt: null };
}

// Returns an array of human-readable problems — empty means valid.
// Deliberately shape-only: what counts as a sensible contract length or
// salary is the page's business and changes with league settings, but the
// shape (leagueId -> playerId -> short string) is what the store depends on.
function validatePlans(plans) {
  const errors = [];
  if (plans === null || typeof plans !== 'object' || Array.isArray(plans)) {
    return ['plans must be an object'];
  }
  for (const kind of PLAN_KINDS) {
    const byLeague = plans[kind];
    if (byLeague === undefined) continue;
    if (byLeague === null || typeof byLeague !== 'object' || Array.isArray(byLeague)) {
      errors.push(`${kind} must be an object`);
      continue;
    }
    const leagueIds = Object.keys(byLeague);
    if (leagueIds.length > MAX_LEAGUES) {
      errors.push(`${kind} has more than ${MAX_LEAGUES} leagues`);
      continue;
    }
    for (const leagueId of leagueIds) {
      const entries = byLeague[leagueId];
      if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
        errors.push(`${kind}.${leagueId} must be an object`);
        continue;
      }
      const playerIds = Object.keys(entries);
      if (playerIds.length > MAX_ENTRIES_PER_LEAGUE) {
        errors.push(`${kind}.${leagueId} has more than ${MAX_ENTRIES_PER_LEAGUE} entries`);
        continue;
      }
      for (const playerId of playerIds) {
        const value = entries[playerId];
        // Numbers are accepted and normalised by mergePlans — older browsers
        // wrote them before the value was consistently a string.
        const asString = typeof value === 'number' ? String(value) : value;
        if (typeof asString !== 'string') {
          errors.push(`${kind}.${leagueId}.${playerId} must be a string`);
        } else if (asString.length > MAX_VALUE_LENGTH) {
          errors.push(`${kind}.${leagueId}.${playerId} is too long`);
        }
      }
    }
  }
  errors.push(...validateTasks(plans.tasks));
  errors.push(...validateFavorites(plans.favorites));
  return errors;
}

function validateFavorites(favorites) {
  if (favorites === undefined) return [];
  if (favorites === null || typeof favorites !== 'object' || Array.isArray(favorites)) {
    return ['favorites must be an object'];
  }
  const teams = favorites.nflTeams;
  if (teams === undefined) return [];
  if (!Array.isArray(teams)) return ['favorites.nflTeams must be an array'];
  if (teams.length > MAX_FAVORITE_NFL_TEAMS) return [`favorites.nflTeams has more than ${MAX_FAVORITE_NFL_TEAMS} entries`];
  if (teams.some((t) => typeof t !== 'string' || t.length === 0 || t.length > MAX_TEAM_CODE_LENGTH)) {
    return [`favorites.nflTeams entries must be team codes up to ${MAX_TEAM_CODE_LENGTH} characters`];
  }
  return [];
}

// A union, like every other merge here: the merge mode only runs for a device
// the store has never heard from, and a union can't destroy another device's
// picks. An un-favorite travels in replace mode, which merges against an
// empty document, so the incoming list simply is the result.
function mergeFavorites(stored, incoming) {
  const teams = new Set([...((incoming && incoming.nflTeams) || []), ...((stored && stored.nflTeams) || [])]);
  return { nflTeams: [...teams].filter((t) => typeof t === 'string' && t).sort() };
}

// Shape-only, same posture as validatePlans above: what makes a good task
// category is the page's business, not this endpoint's. `done` and
// `createdAt` are validated strictly (they drive sorting and the
// open/completed split) rather than coerced, since a malformed value here
// would silently misfile a task rather than just render oddly. `order` is
// optional — a task created before priority ordering existed has none, and
// the page falls back to createdAt for those (see taskOrderValue in
// myffl.html) — but a *present* value is still checked strictly for the
// same reason as done/createdAt.
function validateTasks(tasks) {
  const errors = [];
  if (tasks === undefined) return errors;
  if (tasks === null || typeof tasks !== 'object' || Array.isArray(tasks)) {
    return ['tasks must be an object'];
  }
  const ids = Object.keys(tasks);
  if (ids.length > MAX_TASKS) return [`tasks has more than ${MAX_TASKS} entries`];
  for (const id of ids) {
    const task = tasks[id];
    if (task === null || typeof task !== 'object' || Array.isArray(task)) {
      errors.push(`tasks.${id} must be an object`);
      continue;
    }
    if (typeof task.text !== 'string' || task.text.length === 0 || task.text.length > MAX_TASK_TEXT_LENGTH) {
      errors.push(`tasks.${id}.text must be a non-empty string up to ${MAX_TASK_TEXT_LENGTH} characters`);
    }
    if (task.category !== undefined && (typeof task.category !== 'string' || task.category.length > MAX_TASK_CATEGORY_LENGTH)) {
      errors.push(`tasks.${id}.category must be a string up to ${MAX_TASK_CATEGORY_LENGTH} characters`);
    }
    if (typeof task.done !== 'boolean') {
      errors.push(`tasks.${id}.done must be a boolean`);
    }
    if (typeof task.createdAt !== 'number') {
      errors.push(`tasks.${id}.createdAt must be a number`);
    }
    if (task.completedAt !== undefined && task.completedAt !== null && typeof task.completedAt !== 'number') {
      errors.push(`tasks.${id}.completedAt must be a number or null`);
    }
    if (task.order !== undefined && typeof task.order !== 'number') {
      errors.push(`tasks.${id}.order must be a number`);
    }
    errors.push(...validateTaskFiles(task.files, `tasks.${id}.files`));
  }
  return errors;
}

// Union of task ids, stored winning a real collision — same rule and same
// rationale as mergePlans below (an unsynced local copy may be arbitrarily
// old). A task present in only one side always survives, which is what
// makes this safe for a first-ever sync the same way mergePlans is: the
// common case is `incoming` carrying an offline device's own new or edited
// tasks that `stored` has never seen.
//
// A task missing from `incoming` (deleted, or never sent) but present in a
// task-shaped `stored`... falls through to whichever side actually has an
// object; the deletion itself is carried the same way a cleared plan is —
// by the endpoint's replace mode, which merges against an empty document,
// so a deleted task simply isn't in `incoming` at all by the time it gets
// here. See mergePlans for the full explanation of why direction matters.
function mergeTasks(stored, incoming) {
  const merged = {};
  const a = incoming || {};
  const b = stored || {};
  for (const id of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const task = b[id] !== undefined ? b[id] : a[id];
    if (task && typeof task === 'object' && !Array.isArray(task)) {
      const createdAt = typeof task.createdAt === 'number' ? task.createdAt : Date.now();
      merged[id] = {
        text: String(task.text || ''),
        category: typeof task.category === 'string' ? task.category : '',
        done: !!task.done,
        // Backfilled to createdAt for a task written before priority
        // ordering existed — the same fallback taskOrderValue applies
        // client-side, kept in sync here so a round-trip through the store
        // can't un-backfill it.
        order: typeof task.order === 'number' ? task.order : createdAt,
        createdAt,
        completedAt: typeof task.completedAt === 'number' ? task.completedAt : null,
      };
      // Attachments (api/_lib/taskfiles.mjs); the key exists only when there are some.
      // A completed task keeps none: dropping them here is what deletes the bytes.
      const files = task.done ? [] : normalizeTaskFiles(task.files);
      if (files.length) merged[id].files = files;
    }
    // A falsy/non-object value (null, the tombstone a deleted task's id
    // would carry if it somehow reached here) is dropped rather than
    // stored — same "absence is the deletion" convention normaliseEntries
    // uses for the string-valued kinds.
  }
  return merged;
}

// Union of two plan documents, two levels deep, with `stored` winning any
// key present on both.
//
// Direction matters and is the whole point of the merge mode. A device that
// has never synced posts a local document that may be empty; if that replaced
// what's stored, opening the page on a second device would wipe the plans
// made on the first — which is the exact failure this endpoint exists to fix.
// Union can't destroy anything, so it's what a first load uses.
//
// Stored wins ties because it came from whichever device wrote most recently,
// while an unsynced local value may be arbitrarily old. The cost is that a
// plan cleared on a device that hasn't synced since could come back on its
// next load; a subsequent change on that device then pushes the deletion
// through, because every change after the first load posts in replace mode.
function mergePlans(stored, incoming) {
  const out = emptyDocument();
  for (const kind of PLAN_KINDS) {
    const merged = {};
    const a = (incoming && incoming[kind]) || {};
    const b = (stored && stored[kind]) || {};
    for (const leagueId of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const entries = { ...normaliseEntries(a[leagueId]), ...normaliseEntries(b[leagueId]) };
      // An empty league object is noise — drop it so the document doesn't
      // accumulate a key per league ever touched.
      if (Object.keys(entries).length > 0) merged[leagueId] = entries;
    }
    out[kind] = merged;
  }
  out.tasks = mergeTasks((stored && stored.tasks) || {}, (incoming && incoming.tasks) || {});
  out.favorites = mergeFavorites(stored && stored.favorites, incoming && incoming.favorites);
  return out;
}

// Values are strings everywhere the page reads them; a stray number from an
// older write would otherwise compare and render differently. Empty values
// mean "no plan" and are dropped rather than stored as blanks.
function normaliseEntries(entries) {
  const out = {};
  if (!entries || typeof entries !== 'object') return out;
  for (const [playerId, value] of Object.entries(entries)) {
    const asString = typeof value === 'number' ? String(value) : value;
    if (typeof asString === 'string' && asString !== '') out[playerId] = asString;
  }
  return out;
}

async function kvGet(url, token) {
  const res = await fetch(`${url}/get/${encodeURIComponent(PLANS_KEY)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`Store read failed (${res.status})`);
  const json = await res.json();
  if (json.result === null || json.result === undefined) return emptyDocument();
  try {
    const parsed = typeof json.result === 'string' ? JSON.parse(json.result) : json.result;
    return { ...emptyDocument(), ...parsed };
  } catch {
    // A corrupt document is not worth failing a read over — the page would
    // lose its plans entirely rather than just this one stale copy. Treat it
    // as empty and let the next write replace it.
    return emptyDocument();
  }
}

async function kvSet(url, token, document) {
  const res = await fetch(`${url}/set/${encodeURIComponent(PLANS_KEY)}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'text/plain' },
    body: JSON.stringify(document),
  });
  if (!res.ok) throw new Error(`Store write failed (${res.status})`);
}

export default async function handler(req, res) {
  if (applyCors(req, res, { methods: 'GET, POST, OPTIONS', headers: 'Content-Type, Authorization' })) return;
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  const sessionSecret = process.env.SESSION_SECRET;
  if (!sessionSecret) {
    res.status(500).json({ error: 'SESSION_SECRET is not configured on this deployment.' });
    return;
  }
  const authHeader = req.headers.authorization || '';
  const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!verifyToken(bearer, sessionSecret)) {
    res.status(401).json({ error: 'Log in again — your session has expired or is invalid.' });
    return;
  }

  const store = resolveStore(process.env);
  if (!store) {
    res.status(500).json({
      error: 'No plan store is configured on this deployment. Connect an Upstash Redis store to the Vercel project (Storage → Marketplace → Upstash → Redis) so that either KV_REST_API_URL/KV_REST_API_TOKEN or UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN is set, then redeploy.',
    });
    return;
  }
  const kvUrl = store.url;
  const kvToken = store.token;

  try {
    if (req.method === 'GET') {
      res.status(200).json({ plans: await kvGet(kvUrl, kvToken) });
      return;
    }

    const body = req.body || {};
    const incoming = body.plans;
    const mode = body.mode === 'replace' ? 'replace' : 'merge';

    if (JSON.stringify(incoming || {}).length > MAX_BODY_BYTES) {
      res.status(413).json({ error: 'Plans payload is too large.' });
      return;
    }
    const errors = validatePlans(incoming);
    if (errors.length) {
      res.status(400).json({ error: 'Nothing was saved — the plans were malformed:', details: errors });
      return;
    }

    const stored = await kvGet(kvUrl, kvToken);
    // Replace still goes through mergePlans with an empty document, so the
    // normalising and empty-league pruning happen on exactly one path.
    const next = mode === 'merge'
      ? mergePlans(stored, incoming)
      : mergePlans(emptyDocument(), { ...incoming, tasks: keepUnmentionedFiles(stored.tasks, incoming && incoming.tasks) });
    next.updatedAt = Date.now();

    await kvSet(kvUrl, kvToken, next);
    await releaseDroppedFiles(store, stored.tasks, next.tasks);
    res.status(200).json({ plans: next });
  } catch (err) {
    // The page keeps a local copy and carries on when this fails, so a store
    // outage degrades to what the site did before this endpoint existed
    // rather than breaking the roster view.
    res.status(502).json({ error: `Plan store unavailable: ${err.message}` });
  }
}
