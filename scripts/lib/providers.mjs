// Shared MFL/ESPN fetch logic used by both scripts/fetch-rosters.mjs (the
// full GitHub Actions sync) and api/live-scoring.js (the Vercel live-scoring
// proxy). Keeping this in one place means the two never drift out of sync.

import { nflSeasonPhase } from './fantasypros.mjs';

// The NFL season year, NOT the calendar year: January and the first half of
// February still belong to the season that kicked off the September before.
// Reading the calendar here broke every league at midnight on 2027-01-01, in
// fantasy championship week: MFL's 2027 login and ESPN's 2027 leagues both
// answered "Not Found", so live scoring returned nothing and every sync died
// at the login. Pinned by test-season-year.mjs.
//
// `let` because mflLogin steps it back a year, once, when the offseason has
// begun but MFL hasn't opened the new season's site. Importers see the change
// (live binding), so the global lookups below follow the login.
export let YEAR = process.env.MFL_YEAR || String(nflSeasonPhase().season);
const ESPN_S2 = process.env.ESPN_S2;
const ESPN_SWID = process.env.ESPN_SWID;
// fantasy.espn.com's API redirects (sometimes to a generic marketing page
// instead of a clean auth error) — lm-api-reads is the current stable host
// used directly by maintained ESPN API client libraries.
const espnBase = (season) =>
  `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${season}/segments/0/leagues`;

// Which season a given league is being read from. YEAR is only the fallback:
// leagues roll over to a new season on their own commissioner's schedule,
// anywhere from February to April for MFL and later still for redraft, so the
// sync resolves a season per league (see resolveSeason in fetch-rosters.mjs)
// and hangs it on the league object. Every league-scoped call below reads it
// from here, which is why none of them needed a new parameter.
//
// Global lookups — the player database, bye weeks, the injury report — stay on
// YEAR deliberately. They aren't league-scoped, MFL player IDs are stable
// across seasons, and the one field that is season-specific (bye weeks) only
// matters once games are being played, by which point every league has rolled
// over and the distinction is moot.
export function seasonOf(league) {
  return String(league?.season || YEAR);
}

export const POSITION_ORDER = ['QB', 'RB', 'WR', 'TE', 'PK', 'PN', 'Off', 'DL', 'DE', 'DT', 'LB', 'CB', 'S', 'DB', 'Def'];

export function positionRank(pos) {
  const idx = POSITION_ORDER.indexOf(pos);
  return idx === -1 ? POSITION_ORDER.length : idx;
}

function formatPlayerName(raw) {
  if (!raw) return '';
  const parts = raw.split(', ');
  return parts.length === 2 ? `${parts[1]} ${parts[0]}` : raw;
}

// NFL injury-report designation (Questionable/Doubtful/Out/etc.), collapsed
// to the short badge MFL's own roster page shows next to a name — e.g. "(O)"
// for Out. Each provider spells these differently (MFL: "Out"; ESPN:
// "OUT"/"INJURY_RESERVE" with underscores; Sleeper: "IR"/"Sus"), so this is
// the one place that reconciles them into a single vocabulary. Returns null
// for anyone healthy/unlisted so callers can skip rendering a badge entirely
// rather than showing something like "(ACTIVE)".
const INJURY_STATUS_MAP = {
  QUESTIONABLE: 'Q',
  DOUBTFUL: 'D',
  OUT: 'O',
  PROBABLE: 'P',
  'DAY TO DAY': 'DTD',
  'INJURY RESERVE': 'IR',
  'INJURED RESERVE': 'IR',
  IR: 'IR',
  PUP: 'PUP',
  'PHYSICALLY UNABLE TO PERFORM': 'PUP',
  NFI: 'NFI',
  'NON FOOTBALL INJURY': 'NFI',
  // MFL's own spelling of the two reserve lists, verified against the real
  // injury report by probe-injury-detail.yml (2 IR-PUP and 1 IR-NFI in a
  // 325-row August report). The hyphen is already a space by the time this
  // map is consulted, and without these two entries the length fallback below
  // sliced "IR PUP" to "IR " — a trailing-space string that renders as a
  // convincing "IR" and ranks -1 in INJURY_SEVERITY, so a season-long reserve
  // designation sorted *below* a Questionable and lost every disagreement to
  // it. PUP and NFI were already in that list waiting for these.
  'IR PUP': 'PUP',
  'IR NFI': 'NFI',
  // Not an injury, and reaches the page as its own designation for the same
  // reason HOL does. Spelled out here rather than left to the slice, which
  // produced the same 'RET' by accident. It is deliberately *not* in
  // INJURY_SEVERITY: a retired player is a roster problem but not a triage
  // one, and ranking him above IR would put him at the top of a card whose
  // first row should be the thing you can still do something about.
  RETIRED: 'RET',
  SUSPENDED: 'SUSP',
  SUS: 'SUSP',
  SUSPENSION: 'SUSP',
  COV: 'COVID',
  'COVID-19': 'COVID',
};

export function normalizeInjuryStatus(raw) {
  if (!raw) return null;
  const key = String(raw).trim().toUpperCase().replace(/[_-]/g, ' ');
  if (!key || key === 'ACTIVE' || key === 'HEALTHY') return null;
  return INJURY_STATUS_MAP[key] || (key.length <= 4 ? key : key.slice(0, 3));
}

export function leagueUrl(league) {
  if (league.provider === 'espn') {
    return `https://fantasy.espn.com/football/team?leagueId=${league.id}&teamId=${league.franchiseId}`;
  }
  if (league.provider === 'sleeper') {
    return `https://sleeper.com/leagues/${league.id}`;
  }
  return `https://www.myfantasyleague.com/${seasonOf(league)}/home/${league.id}`;
}

// --- MFL ---

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Retries a request that failed in a way that says "ask again later" rather
// than "this will never work".
//
// mflGet retries a 429 and nothing else, and a transport failure — fetch itself
// rejecting, before there is any status to read — threw straight out. For a
// per-league read that is fine: the league falls back to the previous snapshot
// and the other seventeen carry on. For the login it is not, because the login
// runs before any of that machinery exists. Seen in the wild on 2026-09-05: a
// ten-second UND_ERR_CONNECT_TIMEOUT reaching myfantasyleague.com threw out of
// main() and took the entire scheduled run with it, costing a four-hour cycle
// over one blip.
//
// So: a transport failure and the two status families that mean "later" are
// retried, and everything else is handed back for the caller to interpret. In
// particular a 200 carrying no session cookie is deliberately NOT retried —
// that is what wrong credentials look like, and it should fail fast and say so
// rather than spending fourteen seconds to reach the same conclusion.
//
// The backoff is more generous than mflGet's on purpose. There, waiting longer
// competes with the rest of the run for the same rate-limit window; here the
// alternative to waiting is not a stale league, it is no sync at all.
// One entry per retry, so the array length is the retry count. Exported with
// the helper only so a test can substitute a fast schedule — waiting out the
// real fourteen seconds to assert on the give-up path would be the slowest
// thing in the suite by an order of magnitude.
export const TRANSIENT_RETRY_DELAYS_MS = [2000, 4000, 8000];

export async function fetchWithTransientRetry(url, options, label, delays = TRANSIENT_RETRY_DELAYS_MS) {
  let lastError = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    if (attempt > 0) await sleep(delays[attempt - 1]);
    try {
      const res = await fetch(url, options);
      // 429 is the rate limiter; 5xx is MFL itself being unwell. Both are worth
      // a second ask. A 4xx is an answer, not a hiccup, so it goes back as-is.
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`${label} failed (${res.status})`);
        continue;
      }
      return res;
    } catch (err) {
      // undici puts the useful part on .cause (UND_ERR_CONNECT_TIMEOUT and
      // friends); err.message alone is the uninformative "fetch failed".
      lastError = new Error(`${label} failed: ${err.cause?.code || err.message}`);
    }
  }
  throw lastError;
}

export async function mflLogin(username, password) {
  const url = `https://api.myfantasyleague.com/${YEAR}/login?USERNAME=${encodeURIComponent(username)}&PASSWORD=${encodeURIComponent(password)}&XML=1`;
  const res = await fetchWithTransientRetry(url, { redirect: 'follow' }, 'MFL login');
  const text = await res.text();

  let cookie = null;
  const setCookieHeaders = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  for (const sc of setCookieHeaders) {
    const m = sc && sc.match(/MFL_USER_ID=[^;]+/);
    if (m) { cookie = m[0]; break; }
  }
  if (!cookie) {
    const m = text.match(/MFL_USER_ID=[^;"'\s]+/);
    if (m) cookie = m[0];
  }
  if (!cookie) {
    // The season year turns over the day after the Super Bowl, and MFL opens
    // the new year's site on its own schedule. Until it does, last year's site
    // is the live one. Offseason only: in season a missing site is a real
    // fault, and quietly reading last year would show finished games as live.
    // Cannot loop: YEAR no longer equals the season once stepped back.
    const { inSeason, season } = nflSeasonPhase();
    const siteMissing = res.status === 404 || /<h1>\s*not found/i.test(text);
    if (siteMissing && !inSeason && !process.env.MFL_YEAR && YEAR === String(season)) {
      console.warn(`MFL has no ${YEAR} site yet; using ${season - 1}`);
      YEAR = String(season - 1);
      return mflLogin(username, password);
    }
    throw new Error(`MFL login did not return a session cookie. Response: ${text.slice(0, 300)}`);
  }
  return cookie;
}

// Dedicated login for lineup submission, kept fully separate from
// mflLogin() (used everywhere else) rather than risk touching that
// proven/shared read path. Confirmed via live testing that /import needs
// TWO things exports never needed: (1) the login itself scoped to the
// league via L=, and (2) the import call sent to the SAME regional host
// (e.g. www43.myfantasyleague.com) that login redirects to — the generic
// api.myfantasyleague.com host doesn't recognize the league-scoped session
// even though the cookie itself is domain-wide (.myfantasyleague.com) and
// present either way. This resolves that host dynamically from the
// login's redirect chain instead of hardcoding a shard number.
async function mflLoginForImport(username, password, leagueId, season = YEAR) {
  const url = `https://api.myfantasyleague.com/${season}/login?USERNAME=${encodeURIComponent(username)}&PASSWORD=${encodeURIComponent(password)}&L=${leagueId}&XML=1`;
  const res = await fetch(url, { redirect: 'follow' });
  const text = await res.text();

  let cookie = null;
  const setCookieHeaders = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie')].filter(Boolean);
  for (const sc of setCookieHeaders) {
    const m = sc && sc.match(/MFL_USER_ID=[^;]+/);
    if (m) { cookie = m[0]; break; }
  }
  if (!cookie) {
    const m = text.match(/MFL_USER_ID=[^;"'\s]+/);
    if (m) cookie = m[0];
  }
  if (!cookie) {
    throw new Error(`MFL league-scoped login did not return a session cookie. Response: ${text.slice(0, 300)}`);
  }

  const hostMatch = res.url.match(/^https:\/\/([^/]+)\//);
  const host = hostMatch ? hostMatch[1] : 'api.myfantasyleague.com';
  return { cookie, host };
}

// ---- MFL request pacing ----------------------------------------------------
// The 429s are a *burst* problem, not a volume problem, and until this gate
// existed nothing in a sync limited its own send rate: every request went out
// the instant the previous response resolved. A steady-state run issues on the
// order of a hundred MFL requests (roster, standings, scoring and lineup passes
// across the MFL leagues, plus the global player/bye/injury lookups), and
// across 29 committed snapshots of data/rosters.json, 24 carried at least one
// 429 — clustered in the leagues at the tail of each pass, exactly where
// cumulative burst exhaustion would put them.
//
// The retry below is the reactive half: it only helps once MFL has already
// refused. This is the proactive half — a floor on the gap between two request
// *starts*, which is the only knob that changes whether the refusal happens.
//
// Off by default, and deliberately so. api/live-scoring.js shares this module
// and fans out across every league at once on a ~30s poll; serializing that
// behind a gate would add seconds of latency to a user-facing tab which is not
// what trips the limit (its franchise names are cached for an hour, so it
// spends one request per league per poll). Pacing is opt-in, and the batch
// entry points are the ones that opt in — see setMflRequestInterval's callers.
let mflRequestIntervalMs = 0;

// Only the request *starts* are serialized; requests already in flight still
// overlap. A plain "has enough time passed?" check would be racy under the
// Promise.all fan-outs in fetchLeagueRoster and fetchStandings — two concurrent
// callers would read the same timestamp, both decide they were clear to go, and
// send the very burst being prevented. Queuing each caller on a promise chain is
// what makes the interval hold across concurrent callers as well as serial ones.
let mflGate = Promise.resolve();
let mflLastRequestAt = 0;

// ms = 0 disables pacing (the default). Call once at startup.
export function setMflRequestInterval(ms) {
  mflRequestIntervalMs = Number(ms) || 0;
}

function paceMflRequest() {
  if (mflRequestIntervalMs <= 0) return Promise.resolve();
  const turn = mflGate.then(async () => {
    const remaining = mflRequestIntervalMs - (Date.now() - mflLastRequestAt);
    if (remaining > 0) await sleep(remaining);
    // Stamped after the wait, not before, so the interval is measured between
    // consecutive starts rather than drifting off one fixed origin.
    mflLastRequestAt = Date.now();
  });
  mflGate = turn;
  return turn;
}

// A short human reason for a rejected fetch, read off undici's .cause (or the
// first of an AggregateError's, which is what a dual-stack connect timeout
// looks like). Unknown codes pass through as the code, which is still far more
// useful than "fetch failed". Exported for the test.
const TRANSPORT_REASONS = {
  UND_ERR_CONNECT_TIMEOUT: 'connect timeout',
  ETIMEDOUT: 'connect timeout',
  UND_ERR_HEADERS_TIMEOUT: 'response timeout',
  UND_ERR_BODY_TIMEOUT: 'response timeout',
  ECONNRESET: 'connection reset',
  UND_ERR_SOCKET: 'connection closed',
  ECONNREFUSED: 'connection refused',
  ENOTFOUND: 'DNS lookup failed',
  EAI_AGAIN: 'DNS lookup failed',
};
export function describeTransportError(err) {
  const code = err?.cause?.code || err?.cause?.errors?.[0]?.code || err?.code;
  return TRANSPORT_REASONS[code] || code || err?.message || 'network error';
}

// Whether mflGet sleeps and retries a 429 (1.5s, 3s, 4.5s: up to 9s on one
// request) or surfaces it at once as an error carrying `status: 429`. On by
// default, which is right for everything the page depends on. The sync's
// history backfill turns it off for its own duration: that pass is bonus data
// that runs last, already treats the first 429 as "stop for this run"
// (mflRateLimited), and was spending most of a rate-limited run asleep in
// retries it then abandoned anyway. Module state, like the pacing interval
// above, and safe for the same reason: nothing else talks to MFL while that
// pass runs (the sync's other fetches are ESPN/FantasyPros hosts).
let mflRetryOn429 = true;

export function setMflRetryOn429(enabled) {
  mflRetryOn429 = !!enabled;
}

// year defaults to the current season; pass a specific year (e.g. for
// prior-season lookups) to hit that year's API host instead. A full sync
// makes a lot of MFL requests back-to-back, and MFL rate-limits bursts
// (429) — retry with a short backoff instead of failing leagues that just
// happened to be later in the sync. Retries recurse through here, so they are
// paced like any other request.
//
// host defaults to the generic api.myfantasyleague.com — every existing
// caller keeps that behavior unchanged. fetchMflOwnerNames is the one caller
// that passes a league's own regional host (its `baseURL`, e.g.
// "https://www43.myfantasyleague.com") instead — see that function's own
// comment for why the generic host can't be trusted for privileged fields.
export async function mflGet(path, cookie, year = YEAR, attempt = 1, host = 'https://api.myfantasyleague.com') {
  await paceMflRequest();
  let res;
  try {
    res = await fetch(`${host}/${year}${path}`, {
      headers: cookie ? { Cookie: cookie } : {},
      redirect: 'follow',
    });
  } catch (cause) {
    // fetch rejecting means no HTTP answer at all: the connection never
    // happened or died. undici's own message is the uninformative "fetch
    // failed" (the real reason is on .cause), which is what the page's "Sync
    // failing" row showed. `transport` is what lets the sync tell this apart
    // from an HTTP error: a host that cannot be reached will not answer the
    // league's next request either, and each attempt costs a ten-second connect
    // timeout (see unreachable in fetch-rosters.mjs).
    const err = new Error(`MFL unreachable: ${describeTransportError(cause)}`);
    err.transport = true;
    err.cause = cause;
    throw err;
  }
  if (res.status === 429 && mflRetryOn429 && attempt < 4) {
    await sleep(attempt * 1500);
    return mflGet(path, cookie, year, attempt + 1, host);
  }
  if (!res.ok) {
    // The status rides on the error because one caller has to tell a definitive
    // 404 apart from a transient failure: see mflLeagueExists.
    const err = new Error(`MFL request failed (${res.status}): ${path} (year ${year})`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

// Does this league exist yet in the given season? This is what lets the sync
// follow each league's own rollover instead of a date on the calendar: MFL
// commissioners roll a league over anywhere between February and April, and
// redraft leagues later still, so "it's 2027 now" says nothing about whether
// any particular league has a 2027 home yet.
//
// Deliberately TYPE=league and not TYPE=rosters. A redraft league that HAS
// rolled over has no players on it until the draft, so an empty-roster test
// would strand exactly those leagues on last season all summer. The league
// record exists the moment the commissioner rolls over, which is the thing
// actually being asked about.
//
// Returns false rather than throwing: "not there yet" is the expected answer
// for most of the year, not an error.
//
// Verified against the real API via .github/workflows/probe-league-season.yml
// (league 26696, seasons 2026 and 2028): a season the league is in returns
// {encoding, league, version} with league.id and league.name populated; a
// season it isn't in returns a clean HTTP 404. mflGet retries 429 and nothing
// else, so that 404 throws immediately rather than burning three round trips —
// a negative probe costs one fast request. The data.error check below never
// fired, and is kept only because it costs nothing and fails in the safe
// direction (a false negative just leaves a league where it already was).
export async function mflLeagueExists(league, cookie, season) {
  try {
    const data = await mflGet(`/export?TYPE=league&L=${league.id}&JSON=1`, cookie, season);
    // A 200 is not the same as a league. Confirmed in the wild against a league
    // whose new season hadn't been set up: the request answers fine and carries
    // no usable league record, which is why this checks the body rather than
    // trusting the status.
    if (data?.error) return false;
    return Boolean(data?.league?.id || data?.league?.name);
  } catch (err) {
    // 404 is MFL's definitive "no such league-season". Anything else — a 429
    // from the probe burst, a network blip — means we simply don't know, and
    // null says so. That distinction matters because the caller acts on false
    // by walking a league back a season; it must never do that on a hiccup.
    if (err.status === 404) return false;
    return null;
  }
}

// ESPN keeps the same league id across seasons, so the same question is
// answerable the same way — expected to 404 on a season the league isn't in.
//
// Confirmed alongside MFL via probe-league-season.yml (league 1966972, seasons
// 2026 and 2028): a season the league is in returns a body with id, seasonId
// and settings; a season it isn't in returns HTTP 404 with a JSON
// GENERAL_NOT_FOUND payload, which espnGet turns into a throw.
//
// One caveat MFL doesn't have, and it survives that verification: ESPN reads
// are cookie-authenticated, so expired espn_s2/SWID make every season fail,
// which reads here as "doesn't exist" for all of them. Safe — the league stays
// where it is and is never dragged backwards — but it means an ESPN league
// would silently never roll over. Two things catch it: the roster fetch for
// that league would be erroring on its card anyway, and the probe treats a
// false control season as a hard failure for exactly this reason.
//
// Sleeper has no equivalent and deliberately isn't probed: there, a new season
// is a whole new league id and the old one keeps answering forever, so nothing
// can be inferred from a request succeeding. Those stay put until the id is
// edited in the Admin tab, which is the desired behaviour anyway.
export async function espnLeagueExists(league, season) {
  try {
    const data = await espnGet({ ...league, season }, 'view=mSettings');
    return Boolean(data?.id || data?.settings);
  } catch (err) {
    // Same tri-state as MFL, and it earns its keep here: a 401 from expired
    // espn_s2/SWID now reads as "don't know" rather than "the season is gone",
    // so stale cookies can't walk an ESPN league backwards. Missing cookies
    // throw before any request and carry no status, which lands here too.
    if (err.status === 404) return false;
    return null;
  }
}

// --- Scoring format detection -------------------------------------------
//
// config/leagues.json's `scoring` picks which FantasyPros list the ECR column
// is drawn from, and that choice comes down to a single number: what a
// reception is worth. 1 is PPR, 0.5 is half, 0 (or no rule at all) is standard.
// Every provider publishes it, so it never needs to be transcribed from a rules
// document by hand.
//
// Anything that isn't one of those three values returns null rather than being
// rounded to the nearest. FantasyPros publishes exactly three lists; a league
// scoring 0.25 or 1.5 per catch isn't any of them, and guessing would put the
// ECR column quietly on the wrong one.
export function receptionPointsToFormat(points) {
  if (points == null || !Number.isFinite(points)) return null;
  if (points === 0) return 'STD';
  if (points === 0.5) return 'HALF';
  if (points === 1) return 'PPR';
  return null;
}

// MFL's exports come from XML, so every leaf is wrapped as {$t: "value"} and a
// single-element list arrives as a bare object rather than an array.
const mflText = (v) => (v && typeof v === 'object' ? v.$t : v);
const asArray = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

// The positions a reception rate has to describe. QB and PK can technically be
// credited a catch and Def never is, so including them would let a rule that
// covers nobody relevant outvote the one that covers everybody.
const RECEIVING_POSITIONS = ['RB', 'WR', 'TE'];

// TYPE=rules, verified against the real API (probe-league-scoring.yml):
//   rules.positionRules[] = { positions: "QB|RB|WR|TE|PK", rule: [ ... ] }
//   rule[]                = { event: {$t:"CC"}, points: {$t:"*1"}, range: {...} }
// CC is the catch/reception event. The leading * on points means "per event",
// which is exactly the per-reception rate wanted here.
//
// Rules are scoped to position groups, so a league with a TE premium carries two
// CC rules at different rates — nine of these eighteen leagues do. The rate that
// describes the league is the one most receiving positions actually get, so this
// counts positions rather than rules: RB and WR on 0.5 with TE on 1.0 is a half-PPR
// league with a TE premium, not a coin flip. Ties go to the lower rate, since a
// premium is the thing added on top.
export async function fetchMflReceptionPoints(league, cookie) {
  const data = await mflGet(`/export?TYPE=rules&L=${league.id}&JSON=1`, cookie, seasonOf(league));
  // position -> rate, so each receiving position is counted exactly once even
  // when it appears in more than one group.
  const byPosition = new Map();
  const detail = [];
  for (const group of asArray(data?.rules?.positionRules)) {
    const positions = String(mflText(group?.positions) ?? '').split('|').map((x) => x.trim());
    const covered = positions.filter((x) => RECEIVING_POSITIONS.includes(x));
    for (const rule of asArray(group?.rule)) {
      if (mflText(rule?.event) !== 'CC') continue;
      const n = Number(String(mflText(rule?.points) ?? '').replace(/^\*/, ''));
      if (!Number.isFinite(n)) continue;
      detail.push({ positions: positions.join('|'), points: n });
      for (const pos of covered) byPosition.set(pos, n);
    }
  }
  // No reception rule for any receiving position is a real answer, not a
  // failure: that's standard scoring.
  if (byPosition.size === 0) return { points: 0, values: detail.map((d) => d.points), detail };

  const counts = new Map();
  for (const rate of byPosition.values()) counts.set(rate, (counts.get(rate) || 0) + 1);
  const points = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  return { points, values: [...byPosition.values()], detail, byPosition: Object.fromEntries(byPosition) };
}

// The general-purpose sibling fetchMflReceptionPoints never needed to be:
// every event code addBoxscoreToStatIndex/ESPN_BOXSCORE_TO_MFL_EVENT can
// produce, priced per POSITION (a league can and does run a TE premium on
// CC — see fetchMflReceptionPoints' own comment — so a flat league-wide
// rate would misprice a TE's reception same as it would there). Returns
// Map<position, Map<eventCode, rate>>; a position/code with no matching
// rule is simply absent, which mflStatBreakdownFromBoxscore reads the
// same way it reads a stat the player didn't record — no row, not a
// guessed rate. `*` on points means "per event" (fetchMflReceptionPoints'
// own comment); a rule with no leading `*` (a flat bonus at a yardage
// threshold, e.g. FG/MG's range-keyed rows) is out of scope here the same
// way kicking is out of scope for the ESPN/Sleeper breakdowns — this
// project has no confident way to reduce a threshold table to a single
// per-unit rate, so it's skipped rather than misapplied to every yard.
export async function fetchMflSkillPositionRates(league, cookie) {
  const data = await mflGet(`/export?TYPE=rules&L=${league.id}&JSON=1`, cookie, seasonOf(league));
  const byPosition = new Map();
  for (const group of asArray(data?.rules?.positionRules)) {
    const positions = String(mflText(group?.positions) ?? '').split('|').map((x) => x.trim());
    for (const rule of asArray(group?.rule)) {
      const event = mflText(rule?.event);
      if (!event || !(event in MFL_EVENT_LABELS)) continue;
      const rawPoints = String(mflText(rule?.points) ?? '');
      if (!rawPoints.startsWith('*')) continue;
      const rate = Number(rawPoints.slice(1));
      if (!Number.isFinite(rate)) continue;
      for (const pos of positions) {
        if (!byPosition.has(pos)) byPosition.set(pos, new Map());
        byPosition.get(pos).set(event, rate);
      }
    }
  }
  return byPosition;
}

// The breakdown behind a clicked MFL score, built from data MFL's own API
// never carries (see mfl/README.md) — every category present in BOTH the
// ESPN-boxscore-derived statIndex (this player actually recorded it) and
// this league's own per-position rates (this league's rules actually
// price it), same "recorded AND priced" gate espnStatBreakdown/
// sleeperStatBreakdown apply, and the same largest-contribution-first
// order. Deliberately NOT reconciled against the player's real MFL score
// (no check that the two sums agree) — MFL's own boxscore-vs-team-total
// discrepancy the probe already found for a real player's passing yards
// (RUN 5: 178 individual vs 168 team-total) means an exact match isn't
// guaranteed even when every rate is right, and this project has chosen
// to ship the breakdown anyway rather than hold it on a reconciliation
// check. Revisit if a visibly-wrong sum turns out to be common in
// practice rather than a rare edge case.
function mflStatBreakdownFromBoxscore(name, position, statIndex, ratesByPosition) {
  const stats = statIndex?.get(normalizeBoxscoreName(name));
  const rates = ratesByPosition?.get(position);
  if (!stats || !rates) return [];
  const rows = [];
  for (const [event, raw] of Object.entries(stats)) {
    const rate = rates.get(event);
    if (rate == null) continue;
    rows.push({ label: MFL_EVENT_LABELS[event], raw, points: rate * raw });
  }
  rows.sort((a, b) => Math.abs(b.points) - Math.abs(a.points));
  return rows;
}

// statId 53 is receptions. An absent item means the league scores none.
async function fetchEspnReceptionPoints(league) {
  const data = await espnGet(league, 'view=mSettings');
  const items = data?.settings?.scoringSettings?.scoringItems || [];
  const rec = items.find((i) => i.statId === 53);
  const points = rec ? Number(rec.points) : 0;
  return { points: Number.isFinite(points) ? points : null, values: rec ? [points] : [] };
}

// scoring_settings.rec. Note bonus_rec_te and rec_fd sit alongside it — those
// are bonuses on top, not the base rate, so they're deliberately ignored.
async function fetchSleeperReceptionPoints(league) {
  const data = await sleeperGet(`/league/${league.id}`);
  const rec = data?.scoring_settings?.rec;
  const points = rec == null ? 0 : Number(rec);
  return { points: Number.isFinite(points) ? points : null, values: [points] };
}

// { format, points, values } — format is null when the league doesn't map onto
// one of FantasyPros' three lists, which is the caller's cue to leave it alone.
export async function detectScoringFormat(league, cookie) {
  const provider = league.provider || 'mfl';
  const read = provider === 'espn'
    ? fetchEspnReceptionPoints(league)
    : provider === 'sleeper'
    ? fetchSleeperReceptionPoints(league)
    : fetchMflReceptionPoints(league, cookie);
  // Spread rather than repack: the per-position breakdown is the evidence for
  // the base rate, and dropping it here left the probe printing "undefined"
  // for exactly the nine leagues whose answer most needed checking.
  const info = await read;
  return { ...info, format: receptionPointsToFormat(info.points) };
}

export async function loadPlayerMap(cookie) {
  const data = await mflGet('/export?TYPE=players&DETAILS=1&JSON=1', cookie);
  const list = data?.players?.player ?? [];
  const map = new Map();
  for (const p of list) {
    map.set(p.id, {
      name: formatPlayerName(p.name),
      position: p.position || '',
      team: p.team || 'FA',
    });
  }
  return map;
}

// Bye week per NFL team, e.g. "PHI" -> "10". One global call (not
// per-league) — team codes match the `team` field already on every player
// record, so no translation needed.
export async function fetchNflByeWeeks(cookie) {
  const data = await mflGet('/export?TYPE=nflByeWeeks&JSON=1', cookie);
  const list = data?.nflByeWeeks?.team ?? [];
  const map = new Map();
  for (const t of list) {
    map.set(t.id, t.bye_week ?? null);
  }
  return map;
}

// What MFL carries about an injury beyond the designation itself: a body part
// and an expected return date, both of which probe-injury-detail.yml found
// filled on 325 of 325 rows. Pure, and separate from the fetch, so the parsing
// rules below are testable without reaching MFL (scripts/test-injury-detail.mjs).
//
// Two of those rules are judgement rather than transcription:
//
// `details` reads "Undisclosed" for a large share of the report, which is the
// feed saying it doesn't know. Printing that word under a player's name spends
// a line to say nothing, so it becomes no detail at all — the same distinction
// the page draws everywhere else between "nothing to report" and "not asked".
//
// `exp_return` is kept verbatim as a string rather than parsed into a date.
// The page decides whether a return date is worth showing at all (it carries a
// season-end sentinel for retired and season-ending cases), and a date that
// crossed the sync as a Date would arrive there as an ISO timestamp claiming a
// precision the feed doesn't have.
export function injuryEntryFromRow(row) {
  const status = normalizeInjuryStatus(row?.status);
  if (!status) return null;
  const rawPart = String(row?.details ?? '').trim();
  const part = rawPart && rawPart.toLowerCase() !== 'undisclosed' ? rawPart : null;
  const until = String(row?.exp_return ?? '').trim() || null;
  return { status, detail: part || until ? { part, until } : null };
}

// NFL injury report, keyed by MFL player id — like fetchNflByeWeeks, a
// plain NFL-schedule-adjacent fact rather than anything league-specific, so
// one global call per sync instead of once per league. MFL's TYPE=injuries
// doesn't take a league param at all.
export async function fetchMflInjuries(cookie) {
  const data = await mflGet('/export?TYPE=injuries&JSON=1', cookie);
  const rawRows = data?.injuries?.injury;
  const rows = Array.isArray(rawRows) ? rawRows : rawRows ? [rawRows] : [];
  const map = new Map();
  for (const r of rows) {
    const entry = injuryEntryFromRow(r);
    if (entry) map.set(r.id, entry);
  }
  return map;
}

// Season-to-date fantasy points for a specific set of players, under this
// league's own scoring rules. MFL requires an explicit PLAYERS= list — a
// bare league-wide request just returns an empty placeholder. Reads 0 for
// everyone before the season starts, which is correct (no games played).
async function fetchMflSeasonPoints(league, cookie, playerIds) {
  if (playerIds.length === 0) return new Map();
  const data = await mflGet(
    `/export?TYPE=playerScores&W=YTD&L=${league.id}&PLAYERS=${playerIds.join(',')}&JSON=1`,
    cookie,
    seasonOf(league)
  );
  const rawRows = data?.playerScores?.playerScore;
  const rows = Array.isArray(rawRows) ? rawRows : rawRows ? [rawRows] : [];
  const map = new Map();
  for (const r of rows) {
    map.set(r.id, r.score !== '' && r.score != null ? Number(r.score) : 0);
  }
  return map;
}

// Same as fetchMflSeasonPoints but for last season — confirmed working
// against real data for long-running dynasty leagues (same league ID
// resolves fine against last year's API host). Expected to fail for
// single-season bestball leagues, which get a fresh ID every year; callers
// should treat failure as "no prior-year data available", not an error.
async function fetchMflPriorYearPoints(league, cookie, playerIds) {
  if (playerIds.length === 0) return new Map();
  const priorYear = Number(seasonOf(league)) - 1;
  const data = await mflGet(
    `/export?TYPE=playerScores&W=YTD&L=${league.id}&PLAYERS=${playerIds.join(',')}&JSON=1`,
    cookie,
    priorYear
  );
  const rawRows = data?.playerScores?.playerScore;
  const rows = Array.isArray(rawRows) ? rawRows : rawRows ? [rawRows] : [];
  const map = new Map();
  for (const r of rows) {
    map.set(r.id, r.score !== '' && r.score != null ? Number(r.score) : 0);
  }
  return map;
}

// The share of an IR player's salary MFL counts against the cap, read off the
// league's own settings: TYPE=league carries it as `includeIRWithSalary`, a
// percentage string ("50" in all four salary-cap leagues — probe-mfl-cap-totals
// RUN 1). It is a league-level key, so no franchise or commissioner session is
// needed. Null when absent or not a 0-100 number, which the page reads as
// "unknown, use the default"; a real "0" must come back as 0 (IR is free), so
// emptiness is tested before the number is, never with ||. Not to be confused
// with `injuredReserve`/`taxiSquad`, which are slot limits.
export function mflIrSalaryPercent(leagueData) {
  const raw = leagueData?.league?.includeIRWithSalary;
  if (raw == null || String(raw).trim() === '') return null;
  const pct = Number(raw);
  return Number.isFinite(pct) && pct >= 0 && pct <= 100 ? pct : null;
}

// Auction/salary-cap leagues only. TYPE=salaryAdjustments returns the whole
// league's adjustment history (drops, carry-overs, etc.) regardless of the
// FRANCHISE param, so this fetches once and sums the entries that belong to
// our franchise — matches the "Salary Adjustments" total MFL's own UI shows.
async function fetchSalaryAdjustments(league, cookie) {
  const data = await mflGet(`/export?TYPE=salaryAdjustments&L=${league.id}&JSON=1`, cookie, seasonOf(league));
  const rawRows = data?.salaryAdjustments?.salaryAdjustment;
  const rows = Array.isArray(rawRows) ? rawRows : rawRows ? [rawRows] : [];
  return rows
    .filter((r) => r.franchise_id === league.franchiseId)
    .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);
}

// Starting-lineup slot requirements (e.g. "1 QB, 2-3 RB, 2-3 WR, 1-2 TE, 1
// PK, 1 Def"), parsed from TYPE=league's `starters.position` node — the
// same league export fetchLeagueRoster already fetches for franchise/team
// info, just a different part of it. A slot's own `limit` can already be a
// range ("2-3") for a single position; a slot whose `name` joins multiple
// positions with "+" (e.g. "RB+WR+TE") is a genuine flex spot — it widens
// every position it's eligible for by its own max, without lowering any of
// their already-established minimums (a flex slot is optional on top of
// the dedicated ones, not a second guaranteed starter at every position it
// could fill).
// The same starters node, parsed for arithmetic instead of display: the
// generic slot shape the power score fills ([{ positions, count }], see
// computePowerScore in lib/fantasypros.mjs — the shape lives as plain data
// precisely so this file never has to import that one; api/ imports this
// file and vercel.json's ignoreCommand doesn't list fantasypros.mjs).
//
// Dedicated slots contribute their *minimum* — the guaranteed starters — and
// two kinds of flex sit on top: slots whose name joins positions with "+"
// (a literal flex spot, counted at its max), and the gap between
// `starters.count` (the true lineup size, when MFL provides it) and
// everything already accounted for, eligible to any skill position whose
// own range has headroom (max > min). That gap is how "1 QB, 2-3 RB, 2-3
// WR, 1-2 TE, 1 PK, 1 Def / count 9" becomes one flex slot rather than
// being lost to the min-sum. Without a count the mins stand alone — an
// undercount, but the same undercount for every franchise in the league,
// which is the only property the ordinal needs.
//
// Kicker/defense/IDP slots never become entries (see POWER_POSITIONS for
// why), but their minimums still count against `starters.count`, or the gap
// would hand their slots to flex.
const POWER_SKILL_POSITIONS = new Set(['QB', 'RB', 'WR', 'TE']);

// The roster-size limits themselves — not the starting lineup, the whole
// roster: how many players a franchise may carry ROSTER/TAXI_SQUAD/
// INJURED_RESERVE, and per position. All four come off TYPE=league, which
// fetchLeagueRoster already fetches every run for franchise/team info —
// nothing extra requested for this.
//
// This exists because a franchise can legally sit *over* one of these
// limits for a while: MFL enforces them at certain deadlines (post-draft
// cutdown, the day after a trade window closes) rather than blocking the
// roster move itself, so a trade or a waiver claim can leave a roster
// briefly — or, if nobody notices, not so briefly — over its limit. MFL's
// own site flags this, but probe-roster-validity.yml established there is
// no field anywhere in TYPE=league or TYPE=rosters that says so: every key
// name on both responses was dumped by hand against a league confirmed to
// be over its limit (OSD, August 2026 — rosterSize 28, actually carrying
// 29) and none of them read as a verdict. So, like the power score, this
// is computed from raw counts against raw limits rather than a value MFL
// hands over already judged — see rosterLimitProblems in myffl.html, which
// is where the counting happens (the roster this compares against is
// already on the page, so there's nothing to duplicate here).
//
// Limits are strings of the same "min-max" shape `starters.position.limit`
// already uses (parsed the same way, one line up in this file) — a bare
// number for size/taxi/ir, "0-23" for a position entry that isn't
// meaningfully capped, something tighter for a league that actually
// restricts a position. Nulled out individually rather than failing the
// whole object when one piece is missing or unparseable, since a league
// missing just injuredReserve (redraft leagues often don't offer an IR
// slot at all) still has a real rosterSize worth checking.
export function parseRosterLimits(leagueData) {
  const league = leagueData?.league;
  if (!league) return null;

  const toCount = (raw) => {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };

  const rawPositionLimits = league.rosterLimits?.position;
  const positionList = Array.isArray(rawPositionLimits)
    ? rawPositionLimits
    : rawPositionLimits
    ? [rawPositionLimits]
    : [];
  const position = positionList
    .map((slot) => {
      const [minStr, maxStr] = String(slot?.limit ?? '').split('-');
      const min = toCount(minStr) ?? 0;
      const max = maxStr !== undefined ? toCount(maxStr) : min;
      // "0-0" is the same off-switch startingSlotCounts already treats it
      // as, confirmed on the same field by probe-roster-validity.yml
      // against two different leagues: OSD (dynasty, no per-position rule)
      // carried "0-23" for every position, while Wise Guys and Super Cap
      // (salary-cap, drafted by auction rather than by position-slotted
      // rounds) carried "0-0" for every one — not a rule forbidding the
      // position, just MFL's way of saying no per-position cap is
      // configured for an auction-format league. Treating it as a real
      // limit of zero is exactly the bug that shape produces: a legal
      // three-quarterback roster reads as "3 over the 0 limit."
      if (min === 0 && max === 0) return null;
      return slot?.name && max != null ? { position: slot.name, max } : null;
    })
    .filter(Boolean);

  const size = toCount(league.rosterSize);
  const taxi = toCount(league.taxiSquad);
  const ir = toCount(league.injuredReserve);
  if (size == null && taxi == null && ir == null && position.length === 0) return null;

  return { size, taxi, ir, position };
}

export function startingSlotCounts(leagueData) {
  const rawSlots = leagueData?.league?.starters?.position;
  const slots = Array.isArray(rawSlots) ? rawSlots : rawSlots ? [rawSlots] : [];
  if (slots.length === 0) return null;

  const dedicated = new Map(); // position -> { min, max }
  const flexSlots = [];
  for (const slot of slots) {
    const positions = String(slot.name || '').split('+').map((s) => s.trim()).filter(Boolean);
    if (positions.length === 0) continue;
    const [minStr, maxStr] = String(slot.limit ?? '').split('-');
    const min = Number(minStr) || 0;
    const max = maxStr !== undefined ? (Number(maxStr) || min) : min;
    if (min === 0 && max === 0) continue;
    if (positions.length === 1) {
      const existing = dedicated.get(positions[0]) || { min: 0, max: 0 };
      dedicated.set(positions[0], { min: existing.min + min, max: existing.max + max });
    } else {
      flexSlots.push({ positions, count: max });
    }
  }

  const entries = [];
  let accounted = 0;
  for (const [pos, { min }] of dedicated) {
    accounted += min;
    if (POWER_SKILL_POSITIONS.has(pos) && min > 0) entries.push({ positions: [pos], count: min });
  }
  for (const f of flexSlots) {
    accounted += f.count;
    const skill = f.positions.filter((p) => POWER_SKILL_POSITIONS.has(p));
    if (skill.length > 0 && f.count > 0) entries.push({ positions: skill, count: f.count });
  }

  const total = Number(leagueData?.league?.starters?.count);
  if (Number.isFinite(total) && total > accounted) {
    const eligible = [...dedicated]
      .filter(([pos, { min, max }]) => POWER_SKILL_POSITIONS.has(pos) && max > min)
      .map(([pos]) => pos);
    if (eligible.length > 0) entries.push({ positions: eligible, count: total - accounted });
  }

  return entries.length > 0 ? entries : null;
}

// Sleeper spells the whole lineup out as a flat array on the league object
// the roster fetch already has — ["QB","RB","RB","WR","WR","TE","FLEX",
// "SUPER_FLEX",...] — so this is a vocabulary mapping, not a request.
// Bench/reserve/taxi rows and kicker/defense/IDP slots are dropped for the
// same reasons as everywhere else in the power score.
const SLEEPER_FLEX_POSITIONS = {
  FLEX: ['RB', 'WR', 'TE'],
  SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'],
  WRRB_FLEX: ['WR', 'RB'],
  REC_FLEX: ['WR', 'TE'],
};

export function slotsFromSleeperRosterPositions(rosterPositions) {
  if (!Array.isArray(rosterPositions) || rosterPositions.length === 0) return null;
  const counts = new Map();
  for (const raw of rosterPositions) {
    const slot = String(raw || '').toUpperCase();
    const positions = POWER_SKILL_POSITIONS.has(slot) ? [slot] : SLEEPER_FLEX_POSITIONS[slot];
    if (!positions) continue;
    const key = positions.join('+');
    const existing = counts.get(key) || { positions, count: 0 };
    existing.count++;
    counts.set(key, existing);
  }
  const entries = [...counts.values()];
  return entries.length > 0 ? entries : null;
}

// The whole Sleeper lineup, one entry per slot in roster_positions order, each
// the positions it accepts joined by '+' in the players' own spelling (K,
// DEF): the snapshot's `startingSlots`, read by the digest's start/sit advice
// (startSitRecommendation in myffl.html). Unlike the power-score slots above
// it keeps kicker and defense, since a lineup is matched slot for slot.
// Bench, reserve and taxi rows are not lineup slots. Any other label (IDP, a
// flex this map has never seen) makes the whole list null rather than
// partial: a missing slot would misjudge which lineups are legal.
const SLEEPER_STARTING_SLOT_POSITIONS = {
  QB: ['QB'], RB: ['RB'], WR: ['WR'], TE: ['TE'], K: ['K'], DEF: ['DEF'],
  ...SLEEPER_FLEX_POSITIONS,
};
const SLEEPER_NON_LINEUP_SLOTS = new Set(['BN', 'IR', 'TAXI']);

export function sleeperStartingSlots(rosterPositions) {
  if (!Array.isArray(rosterPositions)) return null;
  const slots = [];
  for (const raw of rosterPositions) {
    const label = String(raw || '').toUpperCase();
    if (SLEEPER_NON_LINEUP_SLOTS.has(label)) continue;
    const accepts = SLEEPER_STARTING_SLOT_POSITIONS[label];
    if (!accepts) return null;
    slots.push(accepts.join('+'));
  }
  return slots.length > 0 ? slots : null;
}

// How many players the lineup holds in total, from the same node's `count`.
// The requirement string above can only give the sum of each slot's minimum,
// which undercounts whenever a flex slot exists ("1 QB, 2-3 RB, 2-3 WR, 1-2
// TE, 1 PK, 1 Def" starts 9, not 8), so the page's lineup-validity check
// reads this when it has it. Null when MFL doesn't say, never a guess.
export function startingLineupSize(leagueData) {
  const raw = leagueData?.league?.starters?.count;
  const n = Number(raw);
  return raw != null && raw !== '' && Number.isInteger(n) && n > 0 ? n : null;
}

export function formatStartingLineupRequirement(leagueData) {
  const rawSlots = leagueData?.league?.starters?.position;
  const slots = Array.isArray(rawSlots) ? rawSlots : rawSlots ? [rawSlots] : [];
  if (slots.length === 0) return null;

  const dedicated = new Map(); // position -> { min, max }
  const flexMax = new Map(); // position -> extra max contributed by flex slots

  for (const slot of slots) {
    const positions = String(slot.name || '').split('+').map((s) => s.trim()).filter(Boolean);
    if (positions.length === 0) continue;
    const [minStr, maxStr] = String(slot.limit ?? '').split('-');
    const min = Number(minStr) || 0;
    const max = maxStr !== undefined ? (Number(maxStr) || min) : min;
    if (min === 0 && max === 0) continue;

    if (positions.length === 1) {
      const pos = positions[0];
      const existing = dedicated.get(pos) || { min: 0, max: 0 };
      dedicated.set(pos, { min: existing.min + min, max: existing.max + max });
    } else {
      for (const pos of positions) {
        flexMax.set(pos, (flexMax.get(pos) || 0) + max);
      }
    }
  }

  const allPositions = new Set([...dedicated.keys(), ...flexMax.keys()]);
  const parts = [...allPositions]
    .sort((a, b) => positionRank(a) - positionRank(b))
    .map((pos) => {
      const ded = dedicated.get(pos) || { min: 0, max: 0 };
      const totalMax = ded.max + (flexMax.get(pos) || 0);
      if (ded.min === 0 && totalMax === 0) return null;
      return ded.min === totalMax ? `${ded.min} ${pos}` : `${ded.min}-${totalMax} ${pos}`;
    })
    .filter(Boolean);

  return parts.length > 0 ? parts.join(', ') : null;
}

// The players on one franchise's roster, as MFL's XML-derived JSON leaves
// them: absent when the franchise is empty, a bare object when it holds
// exactly one player, an array otherwise.
function mflRosterPlayers(franchise) {
  const raw = franchise?.player;
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

// Every player held by any franchise in the league — the complement of the
// free agent pool, which is what the Top Available card is derived from: a
// player is available only if *nobody* in the league has him, and our own
// roster cannot answer that. Names rather than ids because that is what the
// ranking lists join on; see normalizePlayerName in lib/fantasypros.mjs.
//
// This is its own request, made in its own late pass by fetch-rosters.mjs,
// rather than a widening of the FRANCHISE-scoped export in fetchLeagueRoster.
// Widening that one looked free — same endpoint, same request count — but the
// league-wide export is a much heavier response, and the first sync to try it
// spent enough of MFL's rate limit that three scoring fetches and a lineup
// fetch behind it came back 429. Availability is the least important thing
// this sync collects, so it goes last and it is the thing that degrades.
// Returns `{ names, franchises }` — the flat name list availability joins on,
// and the same players grouped per franchise, which is what the power score
// grades. One response, parsed one level deeper; the second consumer is why
// this stopped returning a bare array. Franchise player ids here are MFL's
// own, the same id space the projections' `mflid` lives in — the join the
// power score leans on.
export async function fetchMflRosteredNames(league, cookie, playerMap) {
  const data = await mflGet(`/export?TYPE=rosters&L=${league.id}&JSON=1`, cookie, seasonOf(league));

  const rawFranchises = Array.isArray(data?.rosters?.franchise)
    ? data.rosters.franchise
    : data?.rosters?.franchise
    ? [data.rosters.franchise]
    : [];

  const names = [];
  const franchises = [];
  for (const f of rawFranchises) {
    const players = [];
    for (const p of mflRosterPlayers(f)) {
      const name = playerMap.get(p.id)?.name;
      if (!name) continue;
      names.push(name);
      players.push({ id: String(p.id), name });
    }
    franchises.push({ franchiseId: String(f.id), players });
  }
  return names.length > 0 ? { names, franchises } : null;
}

// Whether a league's draft has finished, read from MFL's TYPE=draftResults.
//
// The signal, verified against the real API by probe-draft-status.yml: MFL
// returns *every* pick in the draft, and an unmade one comes back with an
// empty `player` and an empty `timestamp`. So one unmade pick means the draft
// is not done. August Judgment Day returned 216 picks — 65 made, 151 unmade —
// while four settled leagues returned every pick filled (216/0, 180/0, 41/0,
// 41/0). No timestamps or roster-size guessing needed.
//
// `null` means "couldn't tell", which is its own answer and must not be
// confused with "not finished": a league with no draft scheduled returns zero
// picks (Worlds Collide does), and so does one whose draft MFL simply doesn't
// carry. Those keep their wire rather than being hidden on a guess.
//
// Split from the fetch so the parsing can be pinned by a test — the shapes
// here are undocumented and unreachable from a sandbox, so the fixtures in
// scripts/test-draft-status.mjs are copied from what the probe actually
// printed.
export function draftStatusFromResults(data) {
  const unit = data?.draftResults?.draftUnit;
  // A league can run more than one draft unit (a per-division draft, say).
  // Every one of them has to be finished for the league to be finished.
  const units = Array.isArray(unit) ? unit : unit ? [unit] : [];

  let made = 0;
  let unmade = 0;
  for (const u of units) {
    const raw = u?.draftPick;
    const picks = Array.isArray(raw) ? raw : raw ? [raw] : [];
    for (const pick of picks) {
      if (pick?.player) made++;
      else unmade++;
    }
  }

  if (made + unmade === 0) return null;
  return { made, unmade, complete: unmade === 0 };
}

export async function fetchMflDraftStatus(league, cookie) {
  const data = await mflGet(`/export?TYPE=draftResults&L=${league.id}&JSON=1`, cookie, seasonOf(league));
  return draftStatusFromResults(data);
}

// Sleeper says so directly on the league object the roster fetch already has
// in hand, so this costs nothing. Its lifecycle runs pre_draft -> drafting ->
// in_season -> complete; the first two are the ones with an unfinished draft.
// An unrecognised or missing status is "couldn't tell", same as MFL's.
const SLEEPER_UNDRAFTED = new Set(['pre_draft', 'drafting']);

export function sleeperDraftInProgress(status) {
  if (!status) return null;
  return SLEEPER_UNDRAFTED.has(String(status));
}

// Future (unmade) draft picks a franchise currently owns — MFL's
// TYPE=futureDraftPicks, confirmed for real via probe-future-draft-picks.yml
// (2026-09, two leagues: MNMx Dynasty and Iron Bank). Findings that shaped
// this:
//   - One call returns EVERY franchise's future picks at once, keyed by
//     franchise id — FRANCHISE= is accepted but silently ignored (identical
//     body with or without it). So this is never re-fetched per franchise;
//     fetchLeagueRoster below picks our own id out of the list it already
//     has.
//   - Each pick is just {year, round, originalPickFor} — no pick-number or
//     slot field exists anywhere in the response, because draft order isn't
//     set this many months out. Year + round is genuinely all there is.
//   - originalPickFor is the franchise that would have picked in that slot
//     absent any trade — it equals the *owning* franchise's own id for a
//     natural pick, and names a different franchise when the pick was
//     acquired via trade. A pick traded away simply isn't in the owning
//     franchise's list any more (it moved to whoever holds it now), so this
//     list is already "what I currently own" with no reconciliation needed.
//   - TYPE=assets returns a similar pick list with a human-readable
//     "Round 1 Draft Pick from <team>" description, but failed with a
//     "requires logged in user" error for one of the two probed leagues and
//     not the other — inconsistent enough to skip. futureDraftPicks worked
//     cleanly both times.
export function parseFutureDraftPicks(picksData, franchiseId, nameById) {
  const raw = picksData?.futureDraftPicks?.franchise;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const mine = list.find((f) => f.id === franchiseId);
  if (!mine) return [];
  const rawPicks = mine.futureDraftPick;
  const picks = Array.isArray(rawPicks) ? rawPicks : rawPicks ? [rawPicks] : [];
  return picks
    .map((p) => ({
      year: Number(p.year),
      round: Number(p.round),
      // null for a natural pick — see the function comment — so the Rosters
      // card can leave the "via" column blank rather than printing our own
      // team name back at us.
      originalTeamName: p.originalPickFor === franchiseId ? null : (nameById.get(p.originalPickFor) || p.originalPickFor),
    }))
    .sort((a, b) => a.year - b.year || a.round - b.round);
}

// cachedLeagueData is optional — pass an already-fetched TYPE=league response
// (from fetchMflLeagueData) to skip re-reading it. The full sync passes it, so
// the roster, standings and scoring passes share one read per league; omit it
// and this fetches its own exactly as it always did.
export async function fetchLeagueRoster(league, cookie, playerMap, byeWeeks, injuries, cachedLeagueData) {
  // Dynasty/Salary Cap only — a draft-only or redraft league has no future
  // picks worth showing (draft-only re-drafts from scratch every year;
  // redraft the same), so this is one extra request only for the league
  // types that can actually use it.
  const needsDraftPicks = league.type === 'dynasty' || league.type === 'salarycap';
  // .catch, not a bare call inside Promise.all: a futureDraftPicks failure
  // (a 429, say) must not take the roster/league fetch down with it — this
  // section is much lower stakes than the roster itself. Isolating it here
  // keeps the request parallel with the other two instead of paying a
  // second round trip just to wrap it in its own try/catch afterward.
  const draftPicksPromise = needsDraftPicks
    ? mflGet(`/export?TYPE=futureDraftPicks&L=${league.id}&JSON=1`, cookie, seasonOf(league)).catch((err) => {
        console.error(`Failed to fetch future draft picks for ${league.name}: ${err.message}`);
        return null;
      })
    : Promise.resolve(null);
  const [leagueData, rostersData, futureDraftPicksData] = await Promise.all([
    cachedLeagueData ?? fetchMflLeagueData(league, cookie),
    mflGet(`/export?TYPE=rosters&L=${league.id}&FRANCHISE=${league.franchiseId}&JSON=1`, cookie, seasonOf(league)),
    draftPicksPromise,
  ]);

  const franchises = leagueData?.league?.franchises?.franchise ?? [];
  const franchiseList = Array.isArray(franchises) ? franchises : [franchises];
  const franchiseInfo = franchiseList.find((f) => f.id === league.franchiseId);
  // Built here rather than inline in parseFutureDraftPicks so a "via" team name
  // resolves off the TYPE=league response already in hand — no second request
  // just to name a trade partner. The sync hands this same map on to the
  // standings and scoring passes rather than letting them re-read it.
  const nameById = mflFranchiseNames(leagueData);

  // null means "couldn't tell" (not fetched, or the fetch failed) and is
  // left alone rather than coerced to [] — same distinction `available`
  // draws elsewhere in this codebase, and for the same reason: a real,
  // confirmed empty list (every pick traded away) is worth showing as
  // "nothing," but a failed fetch is not the same fact and must not render
  // as one.
  let draftPicks = null;
  if (needsDraftPicks && futureDraftPicksData) {
    try {
      draftPicks = parseFutureDraftPicks(futureDraftPicksData, league.franchiseId, nameById);
    } catch (err) {
      console.error(`Failed to parse future draft picks for ${league.name}: ${err.message}`);
    }
  }

  const rosterFranchise = Array.isArray(rostersData?.rosters?.franchise)
    ? rostersData.rosters.franchise[0]
    : rostersData?.rosters?.franchise;

  if (!rosterFranchise) {
    throw new Error('No roster data returned for this franchise');
  }

  const rawPlayers = mflRosterPlayers(rosterFranchise);

  const basePlayers = rawPlayers.map((p) => {
    const info = playerMap.get(p.id) || {};
    return {
      id: p.id,
      name: info.name || `Unknown Player (${p.id})`,
      position: info.position || '',
      team: info.team || 'FA',
      bye: byeWeeks?.get(info.team) ?? null,
      status: p.status || 'ROSTER',
      // Only meaningful for auction-format leagues; MFL includes these on
      // the roster export directly for leagues with a salary cap enabled.
      salary: p.salary ?? null,
      contractYear: p.contractYear ?? null,
      injuryStatus: injuries?.get(p.id)?.status ?? null,
      // Exact, by MFL player id. Every other provider's rosters have to reach
      // this same report by name instead — see attachInjuryDetail in
      // fetch-rosters.mjs, which is where the two sides can be joined without
      // providers.mjs taking a dependency on fantasypros.mjs (api/ imports
      // this file, and vercel.json's ignoreCommand doesn't cover that one).
      injuryDetail: injuries?.get(p.id)?.detail ?? null,
    };
  });

  // Points lookups are best-effort — a hiccup here shouldn't take down a
  // roster fetch that otherwise succeeded, so players just show no PTS.
  // priorYearPts is expected to fail for single-season bestball leagues
  // (fresh league ID every year) — that's fine, it just stays empty there.
  const playerIds = basePlayers.map((p) => p.id);
  let pointsMap = new Map();
  try {
    pointsMap = await fetchMflSeasonPoints(league, cookie, playerIds);
  } catch (err) {
    console.error(`Failed to fetch season points for ${league.name}: ${err.message}`);
  }
  let priorYearPointsMap = new Map();
  try {
    priorYearPointsMap = await fetchMflPriorYearPoints(league, cookie, playerIds);
  } catch (err) {
    console.error(`Failed to fetch prior-year points for ${league.name}: ${err.message}`);
  }

  const players = basePlayers
    .map((p) => ({
      ...p,
      pts: pointsMap.has(p.id) ? pointsMap.get(p.id) : null,
      priorYearPts: priorYearPointsMap.has(p.id) ? priorYearPointsMap.get(p.id) : null,
    }))
    .sort((a, b) => positionRank(a.position) - positionRank(b.position) || a.name.localeCompare(b.name));

  // Salary cap totals: only meaningful for salary-cap leagues. The cap amount
  // comes off the league export we already fetched above; salary adjustments
  // needs its own request. This used to key off a separate `format: 'auction'`
  // field that always agreed with the type, so the type alone drives it now.
  let salaryCap = null;
  let salaryAdjustments = null;
  let irSalaryPercentMfl = null;
  if (league.type === 'salarycap') {
    const capAmount = leagueData?.league?.salaryCapAmount;
    salaryCap = capAmount ? Number(capAmount) : null;
    // Echoed beside the config's own irSalaryPercent override, which wins on
    // the page — see capSummaryNumbers in myffl.html.
    irSalaryPercentMfl = mflIrSalaryPercent(leagueData);
    try {
      salaryAdjustments = await fetchSalaryAdjustments(league, cookie);
    } catch (err) {
      console.error(`Failed to fetch salary adjustments for ${league.name}: ${err.message}`);
    }
  }

  let startingLineup = null;
  let lineupSize = null;
  let lineupSlots = null;
  try {
    startingLineup = formatStartingLineupRequirement(leagueData);
    lineupSize = startingLineupSize(leagueData);
    // The arithmetic version of the same node, for the power score. Never
    // written to data/rosters.json — fetch-rosters.mjs consumes it in the
    // same run and deletes it before the file is written.
    lineupSlots = startingSlotCounts(leagueData);
  } catch (err) {
    console.error(`Failed to parse starting lineup requirements for ${league.name}: ${err.message}`);
  }

  let rosterLimits = null;
  try {
    rosterLimits = parseRosterLimits(leagueData);
  } catch (err) {
    console.error(`Failed to parse roster limits for ${league.name}: ${err.message}`);
  }

  return {
    id: league.id,
    name: league.name,
    type: league.type,
    leagueName: leagueData?.league?.name || league.name,
    franchiseId: league.franchiseId,
    teamName: franchiseInfo?.name || league.name,
    url: leagueUrl(league),
    players,
    salaryCap,
    salaryAdjustments,
    irSalaryPercentMfl,
    startingLineup,
    lineupSize,
    lineupSlots,
    rosterLimits,
    draftPicks,
    updatedAt: new Date().toISOString(),
    error: null,
  };
}

// cachedFranchiseInfo is optional and mirrors fetchScoring's own parameter:
// pass the { nameById, ownerById } pair (from fetchMflFranchiseNames, or
// built directly off an already-fetched TYPE=league response via
// mflFranchiseNames/mflFranchiseOwnerNames) to skip the TYPE=league read.
// Omit it and this fetches its own, which is what keeps standings working for a
// league whose roster pass failed and so never cached one.
export async function fetchStandings(league, cookie, cachedFranchiseInfo) {
  const [{ nameById, ownerById, divisionById = new Map() }, standingsData] = await Promise.all([
    cachedFranchiseInfo ? Promise.resolve(cachedFranchiseInfo) : fetchMflFranchiseNames(league, cookie),
    mflGet(`/export?TYPE=leagueStandings&L=${league.id}&JSON=1`, cookie, seasonOf(league)),
  ]);

  const rawRows = standingsData?.leagueStandings?.franchise;
  const rows = Array.isArray(rawRows) ? rawRows : rawRows ? [rawRows] : [];

  if (rows.length === 0) {
    throw new Error('No standings data returned for this league');
  }

  // Rows arrive pre-sorted by MFL's own tiebreakers, so rank = array order.
  return withDivisions(rows.map((r) => ({
    franchiseId: r.id,
    teamName: nameById.get(r.id) || r.id,
    // Almost always null — see mflOwnerName's own comment for why. Read the
    // same way ESPN's ownerName is (teamNameWithOwner in myffl.html).
    ownerName: ownerById.get(r.id) || null,
    wins: Number(r.h2hw ?? 0),
    losses: Number(r.h2hl ?? 0),
    ties: Number(r.h2ht ?? 0),
    pointsFor: Number(r.pf ?? 0).toFixed(2),
    pointsAgainst: Number(r.pa ?? 0).toFixed(2),
    isMe: r.id === league.franchiseId,
    ...divisionFields(divisionById.get(r.id)),
  })));
}

// ---- Standings tab: divisions -----------------------------------------------
// The Standings card's Division view (renderLeagueStandingsBody in myffl.html)
// groups a league's own standings rows by `divisionId`, labelled `division`.
// Every provider's division membership rides on a response its standings
// fetch already makes — MFL's TYPE=league (franchise `division` against
// `divisions.division[]`), ESPN's team `divisionId` against mSettings'
// `scheduleSettings.divisions`, Sleeper's roster `settings.division` against
// the league's `metadata.division_N` names — so this costs no extra MFL or
// ESPN request (Sleeper's league object is one extra, unmetered read).
//
// None of those fields had been read by this project before, so every one is
// read defensively: a league whose response doesn't carry them simply ends up
// with no division fields, and the page offers no Division toggle for it.
// The next committed snapshot is the confirmation — a league known to run
// divisions that shows none there means a field name here is wrong.

// { divisionId, division } for one row, or nothing at all.
function divisionFields(div) {
  if (!div || div.id == null || div.id === '') return {};
  return { divisionId: String(div.id), division: div.name || `Division ${div.id}` };
}

// Strips the division fields back off unless they describe a real split: every
// row in one, and at least two distinct. A league with one division (ESPN and
// Sleeper both default to that shape) or a partial answer would otherwise
// offer a Division view that is either the League view again or misleading,
// and the fields would be bytes every visitor downloads for nothing.
export function withDivisions(rows) {
  const ids = new Set(rows.map((r) => r.divisionId));
  if (ids.has(undefined) || ids.size < 2) {
    return rows.map(({ divisionId, division, ...rest }) => rest);
  }
  return rows;
}

// franchise id -> { id, name }, off an already-fetched TYPE=league response.
// `divisions.division` is a lone object rather than an array when a league
// has exactly one, the same MFL quirk every other list here handles.
export function mflFranchiseDivisions(leagueData) {
  const rawDivisions = leagueData?.league?.divisions?.division;
  const divisionList = Array.isArray(rawDivisions) ? rawDivisions : rawDivisions ? [rawDivisions] : [];
  const nameById = new Map(divisionList.map((d) => [String(d.id), d.name]));
  const franchises = leagueData?.league?.franchises?.franchise ?? [];
  const franchiseList = Array.isArray(franchises) ? franchises : [franchises];
  const byFranchise = new Map();
  for (const f of franchiseList) {
    if (f?.division == null || f.division === '') continue;
    const id = String(f.division);
    byFranchise.set(f.id, { id, name: nameById.get(id) || null });
  }
  return byFranchise;
}

// ---- History tab: past-season final placement ------------------------------
// See scripts/lib/history.mjs for the derivation itself (bracket name
// classification, the placement algorithm) and probe-league-history.yml /
// scripts/probe-league-history.mjs for how each call below was confirmed
// against the real API. All read-only; none of this touches current-season
// data.

// MFL's own year->league-id map for this league, straight off TYPE=league's
// `history.league[]` — far better than walking mflLeagueExists backward one
// year at a time, since it works even across an id change (one real league
// in this config used four different ids between 2006 and 2016 before
// settling on the one config carries today). The id is embedded in each
// entry's own url rather than carried as a separate field. Answers the same
// regardless of which season you ask it in, so callers pass the league's
// own current season rather than needing a special-case call.
const MFL_HISTORY_URL_ID_RE = /\/home\/(\w+)\s*$/;
export async function fetchMflLeagueHistory(league, cookie, season) {
  const data = await mflGet(`/export?TYPE=league&L=${league.id}&JSON=1`, cookie, season);
  const entries = data?.league?.history?.league;
  const list = Array.isArray(entries) ? entries : entries ? [entries] : [];
  return list
    .map((e) => {
      const match = MFL_HISTORY_URL_ID_RE.exec(String(e.url || '').trim());
      return match ? { year: String(e.year), id: match[1] } : null;
    })
    .filter(Boolean);
}

// Everything computeMflSeasonPlacements needs for one specific past,
// completed season: the regular-season order (its fallback for a gap
// bracket data can't resolve), the bracket listing, and every bracket's own
// game tree. `yearLeagueId` is that year's own id (see
// fetchMflLeagueHistory above) since MFL leagues can change id across their
// history — never assume the league's *current* id answers for an old year.
export async function fetchMflSeasonBracketData(yearLeagueId, cookie, year) {
  const [standingsData, bracketsData] = await Promise.all([
    mflGet(`/export?TYPE=leagueStandings&L=${yearLeagueId}&JSON=1`, cookie, year),
    mflGet(`/export?TYPE=playoffBrackets&L=${yearLeagueId}&JSON=1`, cookie, year),
  ]);

  const rawRows = standingsData?.leagueStandings?.franchise;
  const rows = Array.isArray(rawRows) ? rawRows : rawRows ? [rawRows] : [];
  const regularSeasonOrder = rows.map((r) => r.id);

  const rawBrackets = bracketsData?.playoffBrackets?.playoffBracket;
  const brackets = (Array.isArray(rawBrackets) ? rawBrackets : rawBrackets ? [rawBrackets] : [])
    .map((b) => ({ id: String(b.id), name: b.name, teamsInvolved: b.teamsInvolved, bracketWinnerTitle: b.bracketWinnerTitle }));

  const bracketDataById = new Map();
  for (const b of brackets) {
    try {
      const data = await mflGet(
        `/export?TYPE=playoffBracket&L=${yearLeagueId}&BRACKET_ID=${b.id}&JSON=1`,
        cookie,
        year
      );
      if (data?.playoffBracket) bracketDataById.set(b.id, data.playoffBracket);
    } catch (err) {
      // A 429 means MFL is rate-limited RIGHT NOW, which says nothing about
      // whether this bracket has real data — every other in-flight request
      // is equally unreliable at that moment. Swallowing it and computing a
      // placement from whichever brackets happened to survive is exactly
      // how a rate-limit blip gets permanently baked in as a false
      // "guessed" placement: computeMflSeasonPlacements can't tell a bracket
      // that's genuinely missing from one that just failed to fetch, so it
      // falls back to regular-season order for real, and the caller then
      // writes that into `results` believing it did a complete job — a
      // season's placement is never re-fetched once recorded, so a bad
      // guess born from a rate limit would never get a second chance. Only
      // a 429 gets this treatment; any other failure (a malformed id, some
      // other genuine gap) still degrades in place — see
      // computeMflSeasonPlacements's own fallback for that case.
      if (err.status === 429) throw err;
      console.error(`Failed to fetch playoff bracket ${b.id} for league ${yearLeagueId} (${year}): ${err.message}`);
    }
  }

  return { leagueFranchiseIds: regularSeasonOrder, regularSeasonOrder, brackets, bracketDataById };
}

// A past season's team list carrying ESPN's own computed final rank
// (rankCalculatedFinal — see espnSeasonPlacement in scripts/lib/history.mjs).
// Same host/auth as fetchEspnStandings, just the extra mStandings view for
// the field that one doesn't read.
export async function fetchEspnSeasonTeams(league, season) {
  const data = await espnGet({ ...league, season }, 'view=mTeam&view=mStandings');
  return data?.teams || [];
}

// ---- History tab: weekly/season high-score payouts -------------------------
// See backfillLeagueScoringRecords in fetch-rosters.mjs for the derivation
// and its own separate budget (a season's worth of weekly totals costs far
// more than a bracket ever does, which is why this isn't folded into the
// placement backfill above). MFL only — every league in this config that
// pays out on a weekly/season high score is MFL.

// A past season's final week and that year's own franchise names — needed
// because a league can change id across its history (see
// fetchMflLeagueHistory), so `yearLeagueId` must be that year's own id, not
// the league's current one. `endWeek`, not `lastRegularSeasonWeek`: the
// weekly/season high-score payout runs through a league's own playoff
// bracket, not just its regular season — see backfillLeagueScoringRecords's
// own comment for why the fetch window is a fixed weeks-1-through-18 (a
// separate weekly-high winner is awarded every one of them), capped by
// whichever of that or `endWeek` is smaller. The season-total award stops
// summing at week 17 regardless — that cutoff is applied later, in
// computeSeasonScoringRecords.
export async function fetchMflSeasonMeta(yearLeagueId, cookie, year) {
  const data = await mflGet(`/export?TYPE=league&L=${yearLeagueId}&JSON=1`, cookie, year);
  const endWeek = Number(data?.league?.endWeek);
  const franchises = data?.league?.franchises?.franchise ?? [];
  const franchiseList = Array.isArray(franchises) ? franchises : [franchises];
  const nameById = new Map(franchiseList.map((f) => [f.id, f.name]));
  return { endWeek, nameById };
}

// One week's per-franchise point total for a past season, from
// TYPE=weeklyResults. Summed from each franchise's own starting lineup
// (player.status === 'starter') rather than trusted off a franchise-level
// convenience field: a fantasy team's score for a week IS the sum of its
// starters' scores, by definition, so this is correct regardless of
// whichever other total field the response may or may not also carry — the
// same player-level status field fetchMflLineup already reads off this
// identical endpoint for the live lineup pilot.
//
// A franchise with no active head-to-head game that week — a bye, an
// eliminated team with no consolation game, anything past its bracket's own
// final — does NOT appear inside weeklyResults.matchup at all. Confirmed
// against real data via probe-weekly-scores.yml (league 26696, 2021, week
// 15): that franchise instead appears as a flat entry directly under
// weeklyResults.franchise, sibling to matchup rather than nested in it, and
// it carries a completely real, valid score (its lineup still counts even
// with nobody to play). Reading matchup alone silently drops that
// franchise's week from computeSeasonScoringRecords entirely — invisible
// even though the score is real, which is a live bug: that same week, the
// true weekly-high winner (142.5) was one of the flat entries, while the
// bugged computation crowned a matchup entry at 90.3. Both shapes can
// appear in the same response at once (some franchises still have a live
// game, others don't), so both are read and merged.
export function parseMflWeekScores(data) {
  const sumStarters = (f) => {
    const players = Array.isArray(f.player) ? f.player : f.player ? [f.player] : [];
    return players
      .filter((p) => p.status === 'starter')
      .reduce((sum, p) => sum + (Number(p.score) || 0), 0);
  };

  const matchups = data?.weeklyResults?.matchup;
  const matchupList = Array.isArray(matchups) ? matchups : matchups ? [matchups] : [];
  const totals = [];
  for (const m of matchupList) {
    const franchises = Array.isArray(m.franchise) ? m.franchise : m.franchise ? [m.franchise] : [];
    for (const f of franchises) {
      totals.push({ franchiseId: f.id, points: sumStarters(f) });
    }
  }

  const flat = data?.weeklyResults?.franchise;
  const flatList = Array.isArray(flat) ? flat : flat ? [flat] : [];
  for (const f of flatList) {
    totals.push({ franchiseId: f.id, points: sumStarters(f) });
  }

  return totals;
}

export async function fetchMflWeekScores(yearLeagueId, cookie, year, week) {
  const data = await mflGet(`/export?TYPE=weeklyResults&L=${yearLeagueId}&W=${week}&JSON=1`, cookie, year);
  return parseMflWeekScores(data);
}

// The raw TYPE=league response. Exported so a single read can be shared across
// the roster, standings and scoring passes of one sync instead of each fetching
// it for itself — see mflFranchiseInfoById in fetch-rosters.mjs for what that
// used to cost.
export async function fetchMflLeagueData(league, cookie) {
  return mflGet(`/export?TYPE=league&L=${league.id}&JSON=1`, cookie, seasonOf(league));
}

// franchise id -> name, off an already-fetched TYPE=league response. Pure, and
// the one definition of a map that three call sites used to each build for
// themselves — identically, which is what made the extra requests pure waste.
export function mflFranchiseNames(leagueData) {
  const franchises = leagueData?.league?.franchises?.franchise ?? [];
  const franchiseList = Array.isArray(franchises) ? franchises : [franchises];
  return new Map(franchiseList.map((f) => [f.id, f.name]));
}

// The real person behind an MFL franchise, mirroring espnOwnerName's role
// for the Standings/Scoring cards' "Team Name (Owner)" treatment
// (teamNameWithOwner in myffl.html).
//
// First name only, matching espnOwnerName's own reasoning: a parenthetical
// read at a glance next to a score or a record doesn't need the owner's
// full "Lee Ryan". Some owners' `owner_name` is already just a first name
// or a nickname ("Tyler", "Jabroni") — splitting on whitespace and taking
// the first token is a no-op for those and trims the rest consistently.
export function mflOwnerName(franchise) {
  const raw = franchise?.owner_name;
  if (!raw) return null;
  return String(raw).trim().split(/\s+/)[0] || null;
}

// Pure extraction off an already-fetched TYPE=league response — does NOT
// fetch anything itself. Kept separate from fetchMflOwnerNames below because
// probes and tests want to build this map off a fixture response without a
// network call.
//
// CORRECTION (2026-09-14): this project previously believed `owner_name`
// only appears when the request's session cookie belongs to a user with
// COMMISSIONER access to that specific league, per MFL's own docs and
// probe-mfl-owner-name.mjs's runs #1-#2. That verdict inferred commissioner
// access from owner_name's presence itself, and was never checked against
// anything independent. The project's manager confirmed directly that the
// account is NOT commissioner on several leagues that showed owner_name and
// IS commissioner on several that didn't — the opposite of the theory — and
// run #3 caught the set of leagues showing it changing entirely between two
// reads taken the same day, which no stable per-league fact (commissioner
// access or otherwise) can explain. The real cause, confirmed by run #4:
// every MFL request in this project goes through mflGet's hardcoded
// api.myfantasyleague.com host, and MFL's session/privilege recognition is
// tied to a league's own regional host (`baseURL`, e.g. "www43") — the
// same host-routing problem mflLoginForImport's own comment already
// diagnosed for lineup submission, just never applied to reads. Queried
// against its own baseURL, every single MFL league in this config returned
// real owner_name for every franchise — see fetchMflOwnerNames.
export function mflFranchiseOwnerNames(leagueData) {
  const franchises = leagueData?.league?.franchises?.franchise ?? [];
  const franchiseList = Array.isArray(franchises) ? franchises : [franchises];
  return new Map(franchiseList.map((f) => [f.id, mflOwnerName(f)]));
}

// The host-corrected fetch that actually gets real owner names — see
// mflFranchiseOwnerNames' own comment for the full story. Takes the
// generic-host TYPE=league response the caller already has (for its
// `baseURL`) and issues ONE MORE TYPE=league request, this time directly
// against that league's own regional host, and extracts owner names from
// THAT response instead. Paced through the same mflGet gate as every other
// MFL request, so it inherits whatever interval the sync/live-scoring
// already set.
//
// Degrades to an empty map — never throws — on a missing baseURL or a
// failed request, matching "the sync degrades, it never fails": a league
// whose owner names can't be fetched this way just renders with no owner
// annotations, exactly like before this fix existed.
export async function fetchMflOwnerNames(league, cookie, leagueData) {
  const baseURL = leagueData?.league?.baseURL;
  if (!baseURL) return new Map();
  try {
    const hostData = await mflGet(`/export?TYPE=league&L=${league.id}&JSON=1`, cookie, seasonOf(league), 1, baseURL);
    return mflFranchiseOwnerNames(hostData);
  } catch {
    return new Map();
  }
}

// Fetches the franchise-id -> name AND franchise-id -> owner-name maps for
// an MFL league (the part of TYPE=league that fetchStandings/fetchScoring
// need). Names come off the generic-host response as always; owner names go
// through fetchMflOwnerNames' extra, host-corrected request. Callers that
// already have both maps cached (e.g. the sync's own already-fetched
// TYPE=league read for the roster pass) build them directly instead — see
// fetch-rosters.mjs's mflFranchiseInfoById.
export async function fetchMflFranchiseNames(league, cookie) {
  const leagueData = await fetchMflLeagueData(league, cookie);
  const [nameById, ownerById] = [mflFranchiseNames(leagueData), await fetchMflOwnerNames(league, cookie, leagueData)];
  // Both ride on the same cached pair for free — read off the TYPE=league
  // response already in hand. Only fetchScoring's best-ball path reads
  // lineupSpec; only fetchStandings reads divisionById.
  return { nameById, ownerById, lineupSpec: bestBallLineupSpec(leagueData), divisionById: mflFranchiseDivisions(leagueData) };
}

// franchiseInfo ({ nameById, ownerById }) is optional — pass a cached one
// (from fetchMflFranchiseNames) to skip the TYPE=league call. Omit it to
// fetch fresh every time (what the full sync does, since it only runs once
// every few hours anyway).
//
// TYPE=liveScoring nests franchises two levels down, under liveScoring.matchup[]
// — never as a flat liveScoring.franchise list. This was probed wrong for a
// while: fetchScoring originally read the flat shape, which live data never
// populates, so rows.length was always 0 and every MFL league reported "No
// live scoring available yet" regardless of whether games were live.
// probe-live-scoring-matchup.yml against a real in-progress week (league
// 26696, week 1, 2026-09-07) confirmed the real shape: each matchup entry
// pairs exactly the franchises playing each other that week (a bye stands
// alone), which is also the head-to-head pairing the Scoring tab wants — so
// unlike the comment this replaces once claimed, MFL does expose it, in the
// same place ESPN and Sleeper keep theirs.
// Homegrown win-probability estimate. MFL's own number (the "Win Probability"
// row on its live-scoring page) is a 400-trial client-side Monte Carlo
// simulation — mfl_win_prob.js, pulled and read directly by
// probe-win-probability.yml — that samples every still-playing starter's
// remaining stat line against a proprietary live-projections feed
// (live_proj_WW.txt) and real-time per-team NFL game state, converts each
// trial to fantasy points via the league's scoring rules, and reports the
// share of trials where one side's simulated total is higher. Neither input
// is reachable through anything this project already fetches, and porting
// the simulation itself is a much larger undertaking than this feature
// warrants — see the probe's own header for the full shape of what MFL does.
//
// This is a coarser stand-in, in the same spirit as computePowerScore's
// homegrown power rankings (see fantasypros.mjs): it never claims to match
// MFL's own figure, only to give a reasonable one-line read using data this
// project already has — current score plus minutesRemaining (below).
//
// The model: project each team's final score by adding its projected
// remaining points to its current score, then convert the projected margin
// to a probability via a normal approximation whose uncertainty grows with
// the total remaining player-minutes of BOTH teams combined. That
// combined-total framing (rather than each team's own remaining minutes
// separately) is deliberate: modeled as independent players, variance is
// additive regardless of which team contributes it, so the total is what
// actually governs how much of the outcome is still undecided — not how
// that total happens to be split.
//
// "Projected remaining points" is deliberately not computed in here.
// estimateRemainingPoints (below) prefers each still-playing starter's own
// FantasyPros weekly projection, prorated by how much of their game is left
// — a specific player's own projection beats a league-wide flat rate,
// which used to be applied identically regardless of whose players were
// actually still on the field. WP_POINTS_PER_MINUTE is what it falls back
// to per player when no projection is reachable (missing API key, a
// name-join miss, the endpoint down for this poll) — never an all-or-
// nothing switch for the whole estimate, since one unmatched bench call-up
// on an otherwise-projected lineup shouldn't blank out everyone else's
// numbers.
//
// WP_POINTS_PER_MINUTE and WP_VARIANCE_PER_MINUTE are calibrated against a
// full, untouched 9-starter/60-minute-each lineup (540 remaining
// player-minutes, matching what fetchScoring's minutesRemaining reports
// before kickoff): ~100 points is a mid-range weekly starting-lineup total
// (0.185/min), and a ~28-point standard deviation is in line with typical
// week-to-week scoring swings (var = 28^2/540 ≈ 1.45/min). Both are starting
// points for an estimate, not a fit to this league's actual scoring rules.
// WP_LOGISTIC_SCALE is the standard logistic-to-normal-CDF approximation
// constant (1.702), not a tuned value.
//
// Clamped to [1, 99] while ANY player-minute of either team remains
// unplayed — the same guard mfl_win_prob.js itself applies — so this never
// reads as a sure thing while real football could still change it. Only
// once both teams show zero minutes remaining does it resolve to the actual
// deterministic outcome (100/0, or 50/50 on a tie).
const WP_POINTS_PER_MINUTE = 0.185;
const WP_VARIANCE_PER_MINUTE = 1.45;
const WP_LOGISTIC_SCALE = 1.702;

// remainingA/remainingB are each team's own projected additional points
// over its own remaining playing time — from estimateRemainingPoints when a
// projection index reached the caller, or omitted entirely (falling back to
// the flat WP_POINTS_PER_MINUTE * minutes this whole function used
// unconditionally before projections existed) when it didn't. Either way
// the uncertainty term still keys off raw minutes, not remaining points —
// projections narrow the *margin* estimate, they say nothing about how much
// of the outcome is still undecided.
export function estimateWinProbability(scoreA, minutesA, scoreB, minutesB, remainingA, remainingB) {
  const totalMinutes = minutesA + minutesB;
  if (totalMinutes <= 0) {
    if (scoreA === scoreB) return 50;
    return scoreA > scoreB ? 100 : 0;
  }
  const projectedA = scoreA + (remainingA ?? WP_POINTS_PER_MINUTE * minutesA);
  const projectedB = scoreB + (remainingB ?? WP_POINTS_PER_MINUTE * minutesB);
  const projectedMargin = projectedA - projectedB;
  const uncertainty = Math.sqrt(WP_VARIANCE_PER_MINUTE * totalMinutes);
  const z = projectedMargin / uncertainty;
  const raw = 100 / (1 + Math.exp(-WP_LOGISTIC_SCALE * z));
  return Math.min(99, Math.max(1, Math.round(raw)));
}

// A starter who is known not to play this week: a designation that settles it
// (Out, any reserve list, suspension, inactive-for-the-season) on the player's
// own `injuryStatus`, normalized by normalizeInjuryStatus. His game clock may
// still be running or untouched, but he can never add a point, so the win
// probability must neither project him nor count his minutes as undecided —
// otherwise a team whose last "player left" is on IR reads as still live and
// the estimate is clamped to 1/99 while the outcome is settled. Doubtful and
// Questionable are deliberately not here: they play often enough to project.
// A player who already has points on the board is playing whatever a stale
// report says. Mirrors the page's INJURY_SETTLED plus 'O'.
const KNOWN_OUT_STATUSES = new Set(['O', 'IR', 'IR R', 'PUP', 'NFI', 'SUSP', 'HOL', 'NA', 'RET']);
export function isKnownOut(p) {
  return KNOWN_OUT_STATUSES.has(p?.injuryStatus) && !p.points;
}

// Player-minutes of one team's starters that are still undecided: the sum of
// their own clocks, minus any known-out starter's. `fallbackMinutes` is the
// provider's own team-level figure, used when no starter list reached us.
function undecidedMinutes(team) {
  const outSeconds = (team.players || []).reduce((n, p) => n + (isKnownOut(p) ? (p.secondsRemaining || 0) : 0), 0);
  return Math.max(0, team.minutesRemaining - Math.round(outSeconds / 60));
}

// Sums one team's still-playing starters' own projected remaining points —
// projectPlayer(player) => this week's full projected points for them, or
// null/undefined when no projection reached the caller (no API key this
// poll, a name-join miss, the projections endpoint down) — prorated by how
// much of their own game is left (secondsRemaining/3600, the same full-game
// convention gameSecondsRemaining uses everywhere else). A player with no
// projection falls back individually to WP_POINTS_PER_MINUTE, never taking
// the rest of the team down with him. `players` is the per-team starter
// list fetchScoring/fetchEspnScoring/fetchSleeperScoring now attach (id for
// MFL, name for ESPN/Sleeper — projectPlayer is the caller's problem to
// resolve either against a projection index, same split fetchProjections'
// byMflId/byName already draws). Omitting projectPlayer entirely (rather
// than passing one that always returns null) is how a caller with no
// projection index at all opts out of this function altogether, back to
// estimateWinProbability's own unconditional flat rate — see
// attachWinProbabilities.
export function estimateRemainingPoints(players, projectPlayer) {
  let total = 0;
  for (const p of players || []) {
    if (!(p.secondsRemaining > 0) || isKnownOut(p)) continue;
    const fraction = p.secondsRemaining / 3600;
    const projected = projectPlayer ? projectPlayer(p) : null;
    total += (projected != null ? projected : WP_POINTS_PER_MINUTE * 60) * fraction;
  }
  return total;
}

// ---- Best ball ---------------------------------------------------------
// A best-ball league (tag 'BestBall') has no lineup to set: the platform
// re-picks the highest-scoring legal lineup from the WHOLE roster every week.
// Two things in the starter-only estimate above go wrong there. A bench
// player who has not played yet can still displace a starter, and a starter
// who has already played can still be displaced — so the projected final
// score is the best legal lineup over everyone, not "score so far plus what
// today's starters have left".
//
// The lineup shape is MFL's per-position range plus a total ("1-2 QB, 2-4 RB,
// 3-5 WR, 1-3 TE" with starters.count 9): every position's minimum is filled
// first, then the remaining slots go to the best players left, never past a
// position's own maximum. That is exact for this shape, not merely greedy.
// A league with a multi-position (flex) slot, or no readable count, returns
// null and stays on the starter-only estimate rather than guessing.
export function bestBallLineupSpec(leagueData) {
  const rawSlots = leagueData?.league?.starters?.position;
  const slots = Array.isArray(rawSlots) ? rawSlots : rawSlots ? [rawSlots] : [];
  const total = Number(leagueData?.league?.starters?.count);
  if (slots.length === 0 || !Number.isFinite(total) || total <= 0) return null;
  const positions = {};
  for (const slot of slots) {
    const name = String(slot.name || '').trim();
    if (!name) continue;
    if (name.includes('+')) return null;
    const [minStr, maxStr] = String(slot.limit ?? '').split('-');
    const min = Number(minStr) || 0;
    const max = maxStr !== undefined ? (Number(maxStr) || min) : min;
    if (min === 0 && max === 0) continue;
    const at = positions[name] || { min: 0, max: 0 };
    positions[name] = { min: at.min + min, max: at.max + max };
  }
  return Object.keys(positions).length > 0 ? { positions, total } : null;
}

// Sum of the best legal lineup's values. `entries` are {position, value}.
// A position with fewer players than its minimum simply seats fewer.
export function bestBallLineupTotal(entries, spec) {
  const byPos = new Map();
  for (const e of entries) {
    if (!spec.positions[e.position]) continue;
    if (!byPos.has(e.position)) byPos.set(e.position, []);
    byPos.get(e.position).push(e.value);
  }
  let total = 0;
  let seated = 0;
  const rest = [];
  for (const [pos, list] of byPos) {
    list.sort((a, b) => b - a);
    const { min, max } = spec.positions[pos];
    list.slice(0, min).forEach((v) => { total += v; seated++; });
    list.slice(min, max).forEach((v) => rest.push(v));
  }
  rest.sort((a, b) => b - a);
  for (const v of rest) {
    if (seated >= spec.total) break;
    total += v;
    seated++;
  }
  return total;
}

// The score each bench player must pass to be seated, as things stand: every
// other player held at his points so far. The best lineup either seats him or
// it doesn't, so the team total is max(T0, x + R), where T0 is today's best
// lineup and R the best lineup of everyone else around him in a seat; he adds
// nothing below T0 - R and point for point above it. That bar is the score of
// the starter he would knock out, which can be at another position: with a
// flex, a bench RB can take RB2, slide the RB2 into the flex and push a WR
// out, so his bar is that WR's score, not the lowest RB's. Set as
// `bestBallBar` (null when his position can't be seated); the night card
// (computeMondayNightMania in myffl.html) turns it into a target. Cents, so
// the subtraction doesn't drift.
export function attachBestBallBars(team, spec) {
  const bench = team.bench || [];
  if (bench.length === 0) return;
  const cents = (p) => Math.round(Number(p.points ?? 0) * 100) || 0;
  const all = [...(team.players || []), ...bench];
  const base = all.map((p) => ({ position: p.position, value: cents(p) }));
  const t0 = bestBallLineupTotal(base, spec);
  const SEATED = 1e9;
  for (const b of bench) {
    if (!spec.positions[b.position]) { b.bestBallBar = null; continue; }
    const i = all.indexOf(b);
    const forced = base.map((e, j) => (j === i ? { ...e, value: SEATED } : e));
    const rest = bestBallLineupTotal(forced, spec) - SEATED;
    b.bestBallBar = (t0 - rest) / 100;
  }
}

// One team's best-ball projection: everyone on the roster counts, each at
// what they have already scored plus what is left of their own game times
// their projection. A finished game (or a bye) is just its actual score.
// Bench entries carry no game clock from MFL (mflNonstarterBench pins
// secondsRemaining to 0), so theirs comes off the NFL scoreboard by team —
// `nflClocks`, the same map ESPN/Sleeper use; a player whose team is not on
// it (bye, unknown team) is treated as finished rather than invented.
// Returns null when the roster cannot be read into positions (the sync's
// fetchScoring has no player map), so the caller falls back cleanly.
// `minutes` is the roster's unplayed player-minutes and doubles as the
// card's "min left" (fetchScoring): only players whose position the lineup
// can seat count, since a kicker in a league that starts none (or a player
// the map couldn't place) can never change the score.
export function bestBallProjection(team, spec, projectPlayer, nflClocks) {
  const starters = team.players || [];
  const bench = team.bench || [];
  const all = [...starters.map((p) => [p, p.secondsRemaining]), ...bench.map((p) => [p, nflClocks?.get(p.team)])];
  if (all.length === 0 || all.every(([p]) => !p.position)) return null;
  let minutes = 0;
  const entries = all.map(([p, seconds]) => {
    const left = seconds > 0 && !isKnownOut(p) ? seconds : 0;
    if (spec.positions[p.position]) minutes += left / 60;
    let value = p.points ?? 0;
    if (left > 0) {
      const projected = projectPlayer ? projectPlayer(p) : null;
      value += (projected != null ? projected : WP_POINTS_PER_MINUTE * 60) * (left / 3600);
    }
    return { position: p.position, value };
  });
  return { projectedScore: bestBallLineupTotal(entries, spec), minutes: Math.round(minutes) };
}

// Attaches winProb to each team in a two-team matchup (a bye — one team, no
// opponent — is left alone, since there's nothing to compare against). Reads
// score/minutesRemaining that must already be on each team object.
//
// projectPlayer is optional and, when passed, is handed to
// estimateRemainingPoints for both sides of the matchup — omit it
// altogether (rather than passing one that always returns null) to fall
// straight back to estimateWinProbability's flat per-minute rate for every
// player, the same behavior this had before projections existed.
export function attachWinProbabilities(teams, matchups, projectPlayer) {
  const byId = new Map(teams.map((t) => [t.franchiseId, t]));
  for (const m of matchups) {
    if (m.teamIds.length !== 2) continue;
    const [a, b] = m.teamIds.map((id) => byId.get(id));
    if (!a || !b) continue;
    // Best ball: both sides need a projection (a bye has no opponent and
    // never reaches here). While anything is still to be played the
    // projected best lineup replaces "score so far + starters' remainder";
    // once nothing is, the provider's own scores are the answer.
    if (a.bestBall && b.bestBall && a.bestBall.minutes + b.bestBall.minutes > 0) {
      a.winProb = estimateWinProbability(a.bestBall.projectedScore, a.bestBall.minutes, b.bestBall.projectedScore, b.bestBall.minutes, 0, 0);
      b.winProb = 100 - a.winProb;
      continue;
    }
    const remainingA = projectPlayer ? estimateRemainingPoints(a.players, projectPlayer) : undefined;
    const remainingB = projectPlayer ? estimateRemainingPoints(b.players, projectPlayer) : undefined;
    const minutesA = undecidedMinutes(a);
    const minutesB = undecidedMinutes(b);
    a.winProb = estimateWinProbability(a.score, minutesA, b.score, minutesB, remainingA, remainingB);
    b.winProb = 100 - a.winProb;
    // "N min left" and the (W)/(L) mark read this figure, so it must agree
    // with the estimate above: a known-out starter's clock is not time left.
    a.minutesRemaining = minutesA;
    b.minutesRemaining = minutesB;
  }
}

// Shared by ESPN and Sleeper (below) for the same minutesRemaining MFL gets
// for free from TYPE=liveScoring — neither provider's own fantasy API
// exposes a live game clock anywhere (probe-espn-sleeper-live-time.yml
// checked ESPN's mScoreboard/mRoster/mBoxscore/mLiveScoring views and
// Sleeper's matchups/state endpoints; nothing). What both DO have is each
// player's real NFL team, so this fetches the one thing genuinely missing —
// real-time per-game clock/quarter — from ESPN's public, unauthenticated
// site API (not the fantasy API: no ESPN_S2/SWID needed, and it's the same
// underlying NFL data regardless of which fantasy platform asks), keyed by
// team abbreviation so either provider can join its own rostered players
// against it. One request covers every NFL game for the week — call this
// once per poll/sync, never per league.
//
// secondsRemaining per team: 3600 (a full untouched game, matching the
// convention fetchScoring's minutesRemaining already established) while the
// game hasn't kicked off, 0 once it's over, and (quarters left) x 900 +
// the current quarter's own clock while in progress — a coarse regulation
// model that doesn't specially handle overtime's shorter period; an OT game
// still resolves to a small positive number, close enough for an estimate
// that's already a coarse stand-in (see estimateWinProbability's own
// comment). A team with no game at all this week (a bye) is simply absent
// from the map, which callers must treat as 0 remaining, same as "game over".
//
// Three providers name the same NFL team differently, and this map is what
// lets one scoreboard answer all three. MFL pads its codes to three letters
// (GBP/JAC/KCC/LVR/NEP/NOS/SFO/TBB) where ESPN and Sleeper use the short
// forms the scoreboard itself does; ESPN's own scoreboard has also been seen
// to spell Washington WSH against the WAS in ESPN_PRO_TEAM_MAP. Rather than
// normalize the player's team (which is DISPLAYED — see appendTeamSuffix's
// rule that LVR from MFL is meant to sit beside LV from Sleeper), the games
// map below is keyed under EVERY spelling of each team. A consumer then does
// a plain lookup on whatever code its provider gave it, with nothing to
// normalize and no shared constant to drift across the sync boundary.
//
// Entries are alias -> canonical, and the canonical side is whatever the
// scoreboard uses. Deliberately no 'LA': it has meant both Rams and
// Chargers, and a wrong join here would put a player in the wrong game,
// which reads as perfectly plausible.
const NFL_TEAM_ALIASES = {
  GBP: 'GB', JAC: 'JAX', KCC: 'KC', LVR: 'LV', NEP: 'NE', NOS: 'NO', SFO: 'SF', TBB: 'TB',
  WSH: 'WAS', WAS: 'WSH', ARZ: 'ARI', ARI: 'ARZ',
};

// Every spelling a given scoreboard abbreviation should answer to, itself
// included. Both directions are covered because which side is canonical
// depends on the provider asking — MFL says LVR and the scoreboard says LV,
// but for Washington it has been the scoreboard carrying the odd spelling.
function nflTeamKeys(abbr) {
  const keys = new Set([abbr]);
  for (const [alias, canonical] of Object.entries(NFL_TEAM_ALIASES)) {
    if (canonical === abbr) keys.add(alias);
    if (alias === abbr) keys.add(canonical);
  }
  return [...keys];
}

// One request, two views. This is the richer one: per NFL team, who they play,
// when, and where the game currently stands — everything the Scoring tab's
// detail drawer needs for its "@PIT Sun 12:00 PM" line, off the same public,
// unauthenticated scoreboard fetchNflGameClocks was already making.
//
// `kickoff` crosses the wire as the scoreboard's own ISO timestamp and is
// deliberately NOT formatted here: this runs on Vercel in UTC, so any
// "Sun 12:00 PM" built server-side would be wrong for the person reading it.
// The page formats it in the viewer's own timezone.
//
// `detail` is the scoreboard's own short status string, used verbatim rather
// than rebuilt from period/clock — those two are already read below for
// secondsRemaining, but turning them back into display text would mean
// reinventing overtime, halftime and end-of-quarter wording the scoreboard
// already words correctly. Its real shape, confirmed by
// probe-live-scoring-players.yml against a live game: "4:35 - 1st" while in
// progress (NOT "Q3 5:22", an earlier guess), "Final" once over.
// The point spread and total on ESPN's scoreboard, for the NFL tab's game
// rows. Shape confirmed by probe-espn-odds.mjs RUN 1 (2026-11-21, week 11):
// `competitions[0].odds[0]` carries `spread`, `overUnder`, and
// `homeTeamOdds`/`awayTeamOdds` with a boolean `favorite`. Only the first
// entry is read, because DraftKings was the sole provider.
//
//   * `spread` is the HOME team's line: negative when the home team is
//     favored (BUF home, -16.5), positive when the road team is (PIT at PHI
//     came back 3.5). Rather than trust that sign, the favorite is read off
//     the `favorite` flags first, and the sign is only the fallback. The
//     result is favorite-relative so the page never has to interpret it.
//   * A pick'em is `spread` 0: no favorite, `line` 0, shown as "PK".
//   * A missing `spread` is NOT zero. `Number(null)` is 0, which would
//     render every game ESPN has no line for as a pick'em, so each number is
//     read through `finiteOrNull`.
//   * ESPN drops `odds` once a game is final, so a finished game returns
//     null. Past lines can't be reconstructed from this feed.
// Returns { favorite: abbr|null, line: number|null (0 or negative),
// total: number|null }, or null when there is neither a line nor a total.
export function parseNflOdds(competition) {
  const odds = competition?.odds?.[0];
  if (!odds) return null;
  const finiteOrNull = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const spread = finiteOrNull(odds.spread);
  const total = finiteOrNull(odds.overUnder);
  if (spread == null && total == null) return null;
  const abbrOf = (side) => competition.competitors?.find((c) => c.homeAway === side)?.team?.abbreviation || null;
  let favorite = null;
  if (spread != null && spread !== 0) {
    if (odds.homeTeamOdds?.favorite === true) favorite = abbrOf('home');
    else if (odds.awayTeamOdds?.favorite === true) favorite = abbrOf('away');
    else favorite = abbrOf(spread < 0 ? 'home' : 'away');
  }
  // A line with no identifiable favorite can't be shown as one; it drops to
  // null rather than guessing a side.
  const line = spread == null ? null : spread === 0 ? 0 : favorite ? -Math.abs(spread) : null;
  return { favorite, line, total };
}

export async function fetchNflGames() {
  const res = await fetch('https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard');
  if (!res.ok) {
    throw new Error(`NFL scoreboard request failed (${res.status})`);
  }
  const data = await res.json();
  const games = new Map();
  for (const event of data.events || []) {
    const competition = event.competitions?.[0];
    const status = competition?.status;
    const competitors = competition?.competitors || [];
    const state = status?.type?.state;
    let secondsRemaining;
    if (state === 'post') {
      secondsRemaining = 0;
    } else if (state === 'in') {
      const period = Number(status?.period ?? 0);
      const clock = Number(status?.clock ?? 0);
      secondsRemaining = Math.max(0, (4 - period) * 900 + clock);
    } else {
      // 'pre', or anything unrecognized — treat as not yet started.
      secondsRemaining = 3600;
    }
    const kickoff = competition?.date || event.date || null;
    const detail = status?.type?.shortDetail || null;
    // TV network(s), e.g. "NBC" or "ESPN/ABC". UNPROBED against a live
    // response (ESPN's host is unreachable from the dev sandbox): the shape
    // read is ESPN's documented `competitions[0].broadcasts[].names[]`, with
    // `geoBroadcasts[].media.shortName` as a fallback. Both are read
    // defensively, so a miss yields null and the page omits the label.
    const networks = [];
    for (const b of competition?.broadcasts || []) {
      for (const n of b?.names || []) networks.push(n);
    }
    if (!networks.length) {
      for (const g of competition?.geoBroadcasts || []) {
        const n = g?.media?.shortName;
        if (n) networks.push(n);
      }
    }
    const broadcast = [...new Set(networks.filter(Boolean))].join('/') || null;
    const odds = parseNflOdds(competition);
    for (const c of competitors) {
      const abbr = c.team?.abbreviation;
      if (!abbr) continue;
      // A competitor with no identifiable opponent still gets an entry —
      // secondsRemaining is what the win-probability model needs and does
      // not depend on knowing who the other side is. The opponent half just
      // comes back null and the drawer omits that part of the line.
      const other = competitors.find((o) => o !== c)?.team?.abbreviation || null;
      const entry = {
        opponent: other,
        isHome: c.homeAway === 'home',
        kickoff,
        state: state || 'pre',
        detail,
        secondsRemaining,
        // The event id, for fetchEspnBoxscore below — added purely so
        // api/live-scoring.js can collect the distinct game ids in play
        // this week without a second scoreboard fetch. Every existing
        // reader of this map (gameClocksFromGames, playerGameLine) reads
        // only the fields above, so this is additive.
        id: event.id,
        // This competitor's own abbreviation, kept alongside `opponent` so
        // a consumer can dedupe the map back down to one row per GAME
        // rather than one per team — the NFL tab's scoreboard cards do
        // this (buildNflGamesList in myffl.html): every alias of this team
        // (see nflTeamKeys below) points at the SAME entry object, so
        // `abbr` alone would still be ambiguous once aliased, but `id`
        // plus `isHome` plus this field is enough to pair the two sides
        // back up. Additive, same as `id` above.
        team: abbr,
        // The scoreboard's own running score, a string ("0" pregame) cast
        // to a number here so a consumer never has to. Additive.
        score: c.score != null ? Number(c.score) : null,
        // TV network label for the NFL tab's game rows. Additive.
        broadcast,
        // Point spread and total (see parseNflOdds), or null. Additive.
        odds,
      };
      for (const key of nflTeamKeys(abbr)) games.set(key, entry);
    }
  }
  return games;
}

// The public per-game boxscore behind the MFL half of the stat-breakdown
// popover (see mfl/README.md): MFL's own API is contractually forbidden
// from exposing raw NFL stats (Developers Program ToS item 7), but this —
// the same unauthenticated ESPN SITE api fetchNflGames already reads, not
// their fantasy API — publishes a full per-player boxscore for any NFL
// game regardless of fantasy platform. Confirmed real via
// probe-live-scoring-players.yml RUN 5/6: `boxscore.players[]` is one
// entry per team, each carrying `statistics[]` categories (passing,
// rushing, receiving, defensive, ...) with parallel `keys`/`labels` and
// per-athlete `stats` arrays in the same order. Read defensively by the
// caller — an ESPN outage or shape change here costs this feature alone,
// never a score.
export async function fetchEspnBoxscore(eventId) {
  const res = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/summary?event=${eventId}`);
  if (!res.ok) {
    throw new Error(`ESPN boxscore request failed (${res.status}) for event ${eventId}`);
  }
  const data = await res.json();
  return data.boxscore || null;
}

// Same normalization FantasyPros' own join (normalizePlayerName in
// fantasypros.mjs) uses — kept as its own copy rather than an import,
// since this file is deliberately self-contained (two Vercel functions
// import it directly by path; see .vercelignore's own note on why).
// Accents/punctuation/case/suffixes all vary between ESPN's "Drake Maye"
// and MFL's own player name, so both sides of the join run through this.
const BOXSCORE_NAME_SUFFIX = /\s+(jr|sr|ii|iii|iv|v)$/;
function normalizeBoxscoreName(raw) {
  if (!raw) return '';
  let s = String(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[.'’`]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  while (BOXSCORE_NAME_SUFFIX.test(s)) s = s.replace(BOXSCORE_NAME_SUFFIX, '');
  return s;
}

// ESPN boxscore (category, stat key) -> the MFL TYPE=rules event code it
// answers. Confirmed against real data: probe-live-scoring-players.yml
// RUN 5/6 for the category/key shapes, RUN 4/7 for allRules' own
// shortDescription of each code (PY="Passing Yards", #P="Number of
// Passing TDs", IN="Pass Interceptions Thrown", RY="Rushing Yards",
// #R="Number of Rushing TDs", CY="Receiving Yards", #C="Number of
// Receiving TDs", CC="Receptions"). Deliberately scoped to skill-position
// offense only, matching this project's existing ESPN/Sleeper
// stat-breakdown scope (see ESPN_STAT_LABELS/SLEEPER_STAT_LABELS' own
// comments) — kicking and team defense would need a different join (by
// team, not by player name) and no confident source exists for FG-
// distance buckets at all, so both are left out rather than guessed at.
// Passing's own "interceptions" key (INTs THROWN) is a DIFFERENT category
// from the defensive "interceptions" category (INTs CAUGHT) confirmed
// distinct by RUN 6 — scoping this map by category, not by key alone, is
// what keeps the two from colliding.
const ESPN_BOXSCORE_TO_MFL_EVENT = {
  passing: { passingYards: 'PY', passingTouchdowns: '#P', interceptions: 'IN' },
  rushing: { rushingYards: 'RY', rushingTouchdowns: '#R' },
  receiving: { receivingYards: 'CY', receivingTouchdowns: '#C', receptions: 'CC' },
};

// Human labels for the MFL event codes above, worded to match
// ESPN_STAT_LABELS/SLEEPER_STAT_LABELS' own phrasing for the same concept
// so the popover reads identically regardless of which provider fed it —
// confirmed verbatim against TYPE=allRules' shortDescription for each
// (see the map above's own comment).
const MFL_EVENT_LABELS = {
  PY: 'Passing Yards',
  '#P': 'Passing Touchdowns',
  IN: 'Interceptions Thrown',
  RY: 'Rushing Yards',
  '#R': 'Rushing Touchdowns',
  CY: 'Receiving Yards',
  '#C': 'Receiving Touchdowns',
  CC: 'Receptions',
};

// Folds one game's ESPN boxscore into a shared, normalized-name-keyed
// index of { eventCode: rawValue }, ready to cross against
// fetchMflSkillPositionRates' own per-position rates. `into` is mutated
// and returned so a caller (api/live-scoring.js) can accumulate every
// game in play this week into ONE map — MFL rosters players from any NFL
// team, so there's no per-league way to know in advance which games
// matter, and a plain name key (rather than name+team) is what
// fetchScoring's existing win-probability join already relies on
// elsewhere too. A name collision (two same-named players, one of them
// not who this project means) is accepted here the same way it is for
// the FantasyPros name join — rare enough in practice, and a wrong
// breakdown reads as a wrong number rather than a crash either way.
export function addBoxscoreToStatIndex(boxscore, into = new Map()) {
  for (const team of boxscore?.players || []) {
    for (const category of team.statistics || []) {
      const keyMap = ESPN_BOXSCORE_TO_MFL_EVENT[category.name];
      if (!keyMap) continue;
      const keyIndexes = Object.entries(keyMap)
        .map(([espnKey, mflCode]) => [category.keys.indexOf(espnKey), mflCode])
        .filter(([i]) => i !== -1);
      if (keyIndexes.length === 0) continue;
      for (const athlete of category.athletes || []) {
        const name = normalizeBoxscoreName(athlete.athlete?.displayName);
        if (!name) continue;
        const entry = into.get(name) || {};
        for (const [i, mflCode] of keyIndexes) {
          const raw = Number(athlete.stats?.[i]);
          if (Number.isFinite(raw) && raw !== 0) entry[mflCode] = raw;
        }
        // Only stored if this pass actually added something — a player who
        // recorded nothing in this category (or whose every stat here is a
        // genuine 0) gets no entry at all, not an empty one a later lookup
        // would still have to filter through.
        if (Object.keys(entry).length > 0) into.set(name, entry);
      }
    }
  }
  return into;
}

// A human box score has passing above rushing above receiving regardless of
// what order ESPN's own statistics[] array happens to list them in — this
// project has never confirmed that order is stable (the MFL join above
// doesn't care, since it keys by category name), so display order is
// decided here rather than trusted off the wire.
const BOXSCORE_CATEGORY_ORDER = ['passing', 'rushing', 'receiving'];

// Columns dropped from the drawer on user request — not wrong, just not
// wanted: a QB's own SACKS count, a category's LONG (longest single play),
// and passing's own RTG (the NFL's own composite passer rating, a derived
// stat rather than a raw count like everything else on the line) all read
// as secondary next to C/ATT/YDS/TD, and cutting them narrows every table
// by a column each, which is real width back on a phone-width drawer.
// Matched by ESPN's own label text rather than a key name, since that's
// the one thing confirmed identical wherever a column appears more than
// once (rushing's and receiving's LONG are two different keys —
// longRushing/longReception — but the same label); a column keyed
// differently under the same label is still excluded, which is the
// intent, not a coincidence to guard against.
const BOXSCORE_EXCLUDED_LABELS = new Set(['SACKS', 'LONG', 'RTG']);

// Player-level box score lines for the NFL tab's own per-game drawer
// (buildNflGamesList's cards in myffl.html) — a human-readable rendering of
// the same raw boxscore addBoxscoreToStatIndex above reduces to MFL event
// codes. Deliberately a separate function rather than a second consumer of
// that one: this keeps ESPN's own column labels and values verbatim (a
// passing line's "23/33" stays one string, never decomposed into
// completions/attempts), where the MFL join needs the opposite — numeric
// values it can price against a league's own scoring rules. Same
// skill-position-offense scope as that join (passing/rushing/receiving
// only — see ESPN_BOXSCORE_TO_MFL_EVENT's own comment for why kicking and
// team defense are excluded), read off that exact same category allowlist
// (its keys, not a second literal list) so the two can never scope-drift
// apart. Only what a display needs crosses into the return value — never
// the athlete ids/headshots/jersey numbers ESPN's response also carries.
// Returns [] for a team with nothing in scope (e.g. a defense-only
// showing so far), never a placeholder entry a caller would have to filter.
export function nflBoxscorePlayerLines(boxscore) {
  const categoryNames = new Set(Object.keys(ESPN_BOXSCORE_TO_MFL_EVENT));
  const teams = [];
  for (const team of boxscore?.players || []) {
    const byName = new Map();
    for (const category of team.statistics || []) {
      if (!categoryNames.has(category.name)) continue;
      const labels = category.labels || [];
      // Index-based, not a second pass over labels after the fact — stats
      // are positional (parallel to labels), so a dropped column has to
      // drop the same index out of every athlete's own stats array or the
      // remaining values shift under the wrong header.
      const keepIndexes = labels.reduce((acc, label, i) => {
        if (!BOXSCORE_EXCLUDED_LABELS.has(label)) acc.push(i);
        return acc;
      }, []);
      const athletes = (category.athletes || [])
        .map((a) => ({ name: a.athlete?.displayName || null, stats: keepIndexes.map((i) => (a.stats || [])[i]) }))
        .filter((a) => a.name);
      if (athletes.length > 0) byName.set(category.name, { labels: keepIndexes.map((i) => labels[i]), athletes });
    }
    if (byName.size === 0) continue;
    const categories = BOXSCORE_CATEGORY_ORDER
      .filter((name) => byName.has(name))
      .map((name) => ({ name, ...byName.get(name) }));
    teams.push({ team: team.team?.abbreviation || null, categories });
  }
  return teams;
}

// Projects the games map down to what the win-probability model consumes:
// team abbreviation -> seconds left in that team's game. Pure, so a caller
// that already has the games map (api/live-scoring.js does) pays one request
// for both rather than fetching the scoreboard twice.
export function gameClocksFromGames(games) {
  const clocks = new Map();
  for (const [abbr, game] of games) clocks.set(abbr, game.secondsRemaining);
  return clocks;
}

export async function fetchNflGameClocks() {
  return gameClocksFromGames(await fetchNflGames());
}

// The single place to move the weekly rollover cutoff — a day and an hour,
// both in Central Time, nothing else to touch. Currently Wednesday at 7 PM,
// the manager's own choice: it shipped at Wednesday noon, then moved after
// they watched MFL roll from week 3 to week 4 (2026-09-30) and placed the
// switch between 7 and 8 PM Central — observed by hand, not caught at the
// exact minute, so the hour is the earliest edge of that window. They may
// ask for this to move again.
//
// Everything reads it from here. The sync and api/live-scoring.js call
// isPastWeeklyRolloverCutoff, which defaults to it; myffl.html can't import
// this file, so fetch-rosters.mjs writes it into data/rosters.json as
// `weeklyRolloverCutoff` and the page's pastWeeklyRolloverCutoff reads it
// from there (which is why a change reaches the page at the next sync, not
// at merge). The page's copy of the comparison logic is pinned against this
// one by test-problems-digest.mjs.
//
// `weekday` must be one of Intl's short weekday spellings
// (Sun/Mon/Tue/Wed/Thu/Fri/Sat); `hourCT` is 0-23. After editing either,
// update the boundary times test-scoring-week-hold.mjs pins.
export const WEEKLY_ROLLOVER_CUTOFF = { weekday: 'Wed', hourCT: 19 };

// The `pastRolloverCutoff` signal fetchEspnScoring/fetchSleeperScoring use
// to decide whether it's still safe to hold a provider's own "current" week
// and keep answering for its predecessor instead — see fetchEspnScoring's
// own comment for the full history. This shipped 2026-09-24 gated on
// whether the new week's first real NFL game had kicked off
// (nflWeekHasStarted, since removed); the manager's own week-to-week
// observation is that MFL itself appears to roll over well before
// Thursday's kickoff, so this now pins a fixed wall-clock cutoff instead,
// configured by WEEKLY_ROLLOVER_CUTOFF just above. MFL's own trigger has never
// been probed and can't be inferred: its TYPE=liveScoring call takes no
// week parameter at all, so whatever decides when IT switches is entirely
// internal to MFL's servers (confirmed by reading MFL's own developer docs,
// mfl/README.md — nothing there names a rollover time either).
//
// Central Time is read via Intl's own IANA tz database (America/Chicago)
// rather than a fixed UTC offset, so this needs no DST table of its own.
// Deliberately NOT the pattern nflSeasonPhase's kickoff/offseason dates use
// (pure UTC day arithmetic, in fantasypros.mjs) — those only ever compare
// whole calendar days, where a timezone can't change which day a moment
// falls on. This compares a specific HOUR within a specific day, which DST
// genuinely shifts by an hour twice a year, so it has to ask a real
// timezone rather than hardcode either offset.
//
// WEEK_ORDER_FROM_TUESDAY anchors the 7-day comparison at Tuesday rather
// than the calendar's own Sunday start, since the hold window can only ever
// fall in the Tuesday-through-cutoff span: NFL games run Thursday/Sunday/
// Monday (occasionally Saturday late season), so every provider's own
// "current period" signal has always already advanced by Tuesday morning —
// see fetchEspnScoring's own comment, "the moment the previous week is
// fully scored," and Monday Night Football is always over well before
// Tuesday. Anchoring here, rather than comparing weekday NAMES directly,
// is what makes the cutoff genuinely movable to any day/hour rather than
// only correct for the one Tue/Wed pair this shipped with — a cutoff moved
// to, say, Thursday would correctly hold all of Tuesday and Wednesday too,
// not just skip straight to checking Thursday's hour.
const WEEK_ORDER_FROM_TUESDAY = ['Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon'];

export function isPastWeeklyRolloverCutoff(now = new Date(), cutoff = WEEKLY_ROLLOVER_CUTOFF) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    weekday: 'short',
    hour: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(now);
  const weekday = parts.find((p) => p.type === 'weekday')?.value;
  const hour = Number(parts.find((p) => p.type === 'hour')?.value);
  const dayIndex = WEEK_ORDER_FROM_TUESDAY.indexOf(weekday);
  const cutoffIndex = WEEK_ORDER_FROM_TUESDAY.indexOf(cutoff.weekday);
  if (dayIndex < cutoffIndex) return false;
  if (dayIndex > cutoffIndex) return true;
  return hour >= cutoff.hourCT;
}

// Every currently-set starter on one franchise's liveScoring entry, for the
// remaining-points win-probability model (estimateWinProbability's caller)
// to value against FantasyPros projections instead of a flat per-minute
// rate, and for the Scoring tab's per-matchup detail drawer.
//
// `players.player` was once assumed to carry the WHOLE roster here (starter
// and nonstarter both, filtered by `status`) — that assumption was wrong
// for the plain (no-argument) call: probe-live-scoring-players.yml RUN 1
// (2026-09-10) found only 9 entries, the 9 starters, zero nonstarters, on a
// dynasty roster that certainly has a bench. RUN 8 (2026-09-16) found the
// fix: `TYPE=liveScoring` takes a `DETAILS=1` argument (see mfl/README.md)
// that DOES return nonstarters too — 227 total entries against this same
// league's 9-starter lineups, every nonstarter carrying a real, non-null
// `score`. fetchScoring below requests DETAILS=1 for exactly this reason,
// so this list genuinely does carry the whole roster now. Object-or-array-
// or-absent, the same shape every other MFL list export uses (see
// mflRosterPlayers). `id` is the same MFL player-id space fetchProjections'
// `byMflId` already joins against.
//
// A prior fix (RUN 4/9, since reverted) tried sourcing bench points from
// TYPE=playerScores&RULES=1 (a per-league "recalculate this player's score"
// call) joined against TYPE=rosters for identity — two extra MFL requests
// per league, every poll a bench drawer was open. RUN 10 (2026-09-16) found
// that endpoint isn't just occasionally stale, it's fundamentally wrong for
// this: of 137 nonstarter ids present in both sources, only 8 agreed and
// 129 disagreed — every single disagreement was playerScores confidently
// reporting 0 for a player DETAILS=1 (the same source starters already
// trust) showed a real, often large score. Never resurrect that path.
//
// Shared by mflLiveStarters and mflNonstarterBench below — both build the
// same shape off the same list, filtered to opposite `status` values.
// `secondsRemaining` is the one field that differs: a starter's feeds the
// remaining-points win-probability model (estimateWinProbability's
// caller), so it reads the real `gameSecondsRemaining`; a bench player's
// own game clock has no bearing on this matchup's outcome, so the caller
// passes 0 — the field stays only so a bench row and a starter row share
// one shape.
//
// Also carries what the Scoring tab's per-matchup detail drawer renders:
// `name`/`position`/`team` (resolved through the optional `playerMap` from
// loadPlayerMap — MFL's liveScoring response has ids and nothing else, so
// without a map those come back null and the drawer falls back to showing
// the raw id) and `points`, this player's own score so far this week.
//
// `points` is read defensively and lands null when the field is absent —
// probe-live-scoring-players.yml is what confirms it against a live week,
// and the drawer renders a null as "--" (exactly what ESPN's own live
// scoreboard shows for a player whose game hasn't started). A missing
// points field must degrade to a dash rather than a confident 0.0, which
// would read as "played and scored nothing".
function mflPlayerEntry(p, playerMap, boxscoreStatIndex, mflRatesByPosition, secondsRemaining, injuries) {
  const info = playerMap?.get(String(p.id));
  return {
    id: String(p.id),
    secondsRemaining,
    name: info?.name ?? null,
    position: info?.position ?? null,
    team: info?.team ?? null,
    // Feeds isKnownOut; `injuries` is fetchMflInjuries' global id -> entry map.
    injuryStatus: injuries?.get(String(p.id))?.status ?? null,
    points: p.score == null || p.score === '' ? null : Number(p.score),
    // See mflStatBreakdownFromBoxscore's own comment — MFL's API has
    // no source for this at all (mfl/README.md), so it's built from
    // ESPN's public (non-fantasy) boxscore instead, joined by name.
    // Both trailing args are optional; either missing degrades to [].
    stats: mflStatBreakdownFromBoxscore(info?.name, info?.position, boxscoreStatIndex, mflRatesByPosition),
  };
}

function mflLiveStarters(f, playerMap, boxscoreStatIndex, mflRatesByPosition, injuries) {
  const raw = f.players?.player;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .filter((p) => String(p.status).toLowerCase() === 'starter')
    .map((p) => mflPlayerEntry(p, playerMap, boxscoreStatIndex, mflRatesByPosition, Number(p.gameSecondsRemaining ?? 0), injuries));
}

// The bench half of the Scoring tab's nested "Show bench" drawer
// (appendBenchDetail in myffl.html) — everyone in this SAME DETAILS=1
// response mflLiveStarters didn't already claim as a starter. No second
// request, no roster/week join: unlike the reverted approach above, this
// costs nothing beyond what fetchScoring already fetches for starters,
// exactly the same "for free" posture ESPN's mRoster and Sleeper's
// matchups already have (see fetchEspnScoring/fetchSleeperScoring).
function mflNonstarterBench(f, playerMap, boxscoreStatIndex, mflRatesByPosition, injuries) {
  const raw = f.players?.player;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list
    .filter((p) => String(p.status).toLowerCase() !== 'starter')
    .map((p) => mflPlayerEntry(p, playerMap, boxscoreStatIndex, mflRatesByPosition, 0, injuries));
}

// projectPlayer is optional — see attachWinProbabilities' own comment for
// what passing (or omitting) one does to the win-probability estimate.
// MFL's starters carry `id`, the same MFL player-id space fetchProjections'
// byMflId already joins against.
//
// playerMap (from loadPlayerMap) is also optional, and only the Scoring
// tab's detail drawer needs it: MFL's liveScoring response identifies
// players by id alone, so without a map each starter's name/position/team
// come back null. Deliberately a parameter rather than fetched here —
// loadPlayerMap is one big GLOBAL request (every player in the league
// universe, not league-scoped), so it must be fetched once per run and
// shared across every league, never once per fetchScoring call. The sync
// already loads it for the roster pass; api/live-scoring.js caches it at
// module level for the same reason it caches franchise names.
//
// boxscoreStatIndex (from addBoxscoreToStatIndex, built across every NFL
// game in play this week — GLOBAL, not league-scoped, same reasoning as
// playerMap) and mflRatesByPosition (from fetchMflSkillPositionRates,
// league-scoped and worth caching hard since a league's scoring rules
// essentially never change in-season) are both optional too — omitted,
// every starter's `stats` comes back [] via mflStatBreakdownFromBoxscore,
// same as before this feature existed.
//
// Bench (mflNonstarterBench) needs nothing this function doesn't already
// have — no extra parameter, no extra request. Two earlier approaches were
// tried and reverted; see mflPlayerEntry's own comment for why both are
// dead ends not worth revisiting: sourcing bench from TYPE=rosters +
// TYPE=playerScores&RULES=1 cost two extra MFL requests per league every
// poll and, worse, RUN 10 proved playerScores itself unreliable for
// nonstarters regardless of which week it was asked for.
export async function fetchScoring(league, cookie, franchiseInfo, projectPlayer, playerMap, boxscoreStatIndex, mflRatesByPosition, nflClocks, injuries) {
  const [{ nameById, ownerById, lineupSpec }, liveData] = await Promise.all([
    franchiseInfo ? Promise.resolve(franchiseInfo) : fetchMflFranchiseNames(league, cookie),
    // DETAILS=1 is what makes players.player carry the WHOLE roster
    // (starters and bench both) rather than just the 9 starters — see
    // mflPlayerEntry's own comment for how that was confirmed live.
    mflGet(`/export?TYPE=liveScoring&L=${league.id}&DETAILS=1&JSON=1`, cookie, seasonOf(league)),
  ]);

  const live = liveData?.liveScoring;
  const rawMatchups = live?.matchup;
  const matchupList = Array.isArray(rawMatchups) ? rawMatchups : rawMatchups ? [rawMatchups] : [];

  const rows = [];
  const matchups = [];
  for (const m of matchupList) {
    const franchises = Array.isArray(m.franchise) ? m.franchise : m.franchise ? [m.franchise] : [];
    const teamIds = [];
    for (const f of franchises) {
      rows.push(f);
      teamIds.push(f.id);
    }
    if (teamIds.length) matchups.push({ teamIds });
  }

  if (rows.length === 0) {
    throw new Error('No live scoring available yet');
  }

  // gameSecondsRemaining is franchise-level in the raw response and already
  // sums every one of that team's starters' own remaining game clocks (a
  // fresh 9-starter lineup reads 32400 = 9 x 3600, confirmed against the
  // same real capture fetchScoring's matchup fix used) — so this is exactly
  // "how many player-minutes has this team not played yet", no extra fetch.
  const teams = rows.map((f) => {
    const starters = mflLiveStarters(f, playerMap, boxscoreStatIndex, mflRatesByPosition, injuries);
    return {
      franchiseId: f.id,
      teamName: nameById.get(f.id) || f.id,
      // Almost always null — see mflOwnerName's own comment for why. Read
      // the same way ESPN's ownerName is (teamNameWithOwner in myffl.html).
      ownerName: ownerById.get(f.id) || null,
      score: Number(f.score ?? 0),
      minutesRemaining: Math.round(Number(f.gameSecondsRemaining ?? 0) / 60),
      isMe: f.id === league.franchiseId,
      players: starters,
      bench: mflNonstarterBench(f, playerMap, boxscoreStatIndex, mflRatesByPosition, injuries),
    };
  });

  // Best ball only (tag 'BestBall'), and only where a lineup shape and a
  // player map both reached us — otherwise every team keeps the starter-only
  // estimate. Held on the team object just long enough for
  // attachWinProbabilities, then dropped: it is intermediate state. Its
  // minutes replace minutesRemaining afterwards — every rostered player can
  // still score, so "min left" counts the bench too, and the Week line's
  // (W)/(L) waits for the bench as well. Set after win probability so that
  // estimate reads exactly what it did before.
  if (lineupSpec && Array.isArray(league.tags) && league.tags.includes('BestBall')) {
    for (const t of teams) {
      t.bestBall = bestBallProjection(t, lineupSpec, projectPlayer, nflClocks);
      attachBestBallBars(t, lineupSpec);
    }
  }
  attachWinProbabilities(teams, matchups, projectPlayer);
  for (const t of teams) {
    if (t.bestBall) t.minutesRemaining = t.bestBall.minutes;
    delete t.bestBall;
  }

  const sortedTeams = teams
    .sort((a, b) => b.score - a.score)
    .map((t) => ({ ...t, score: t.score.toFixed(2) }));

  return { week: live?.week ?? null, teams: sortedTeams, matchups };
}

// Which of the franchise's currently-rostered players are set as starters
// for the current week. liveScoring (what fetchScoring uses) is gated by
// the season actually being live, so pre-season this uses weeklyResults
// instead — confirmed against real data that it carries starter/nonstarter
// status independent of whether the week's games have started.
// `week` comes from the caller (fetch-rosters.mjs resolves it once via
// currentNflWeek(), the same provider-agnostic Sleeper read used elsewhere)
// and falls back to 1 only when that resolution itself failed — there is
// only ever a week 1 to look at before the season starts anyway. This used
// to hardcode W=1 unconditionally, which meant the digest kept reporting
// "week 1" problems (bye, injury, ineligible-slot) forever once the real
// week moved on.
// Pilot feature: only called for leagues flagged lineupPilot in
// config/leagues.json, so an API shape surprise here can't break the sync.
export async function fetchMflLineup(league, cookie, week) {
  const w = week || 1;
  const weeklyData = await mflGet(`/export?TYPE=weeklyResults&L=${league.id}&W=${w}&JSON=1`, cookie, seasonOf(league));
  const matchups = weeklyData?.weeklyResults?.matchup;
  const matchupList = Array.isArray(matchups) ? matchups : matchups ? [matchups] : [];
  let mine = null;
  for (const m of matchupList) {
    const franchises = Array.isArray(m.franchise) ? m.franchise : m.franchise ? [m.franchise] : [];
    const found = franchises.find((f) => f.id === league.franchiseId);
    if (found) { mine = found; break; }
  }
  if (!mine) {
    throw new Error(`No week-${w} weeklyResults data for this franchise yet`);
  }

  const rawPlayers = mine.player
    ? (Array.isArray(mine.player) ? mine.player : [mine.player])
    : [];
  const starterIds = rawPlayers
    .filter((p) => String(p.status || '').toLowerCase() === 'starter')
    .map((p) => p.id);

  return { week: String(w), starterIds };
}

// Submits a starting lineup for the given week. Confirmed against MFL's own
// interactive API-test docs (api_info?STATE=test&CCAT=import&TYPE=lineup):
// TYPE is "lineup", not "setLineup" — that earlier guess was rejected
// outright ("Invalid Data Type"). Required: L, W, STARTERS (comma-separated
// player ids). FRANCHISE_ID must be OMITTED here — confirmed via a live
// test error ("Can not specify a FRANCHISE_ID other than the owner's"):
// it's only for a commissioner acting on another owner's behalf, and our
// login IS the owner, so MFL infers the franchise automatically. Takes
// username/password directly (not a pre-existing cookie) because it needs
// its own league-scoped login — see mflLoginForImport. Like every /import
// call, this returns XML regardless of JSON=1, so fetch as text.
export async function submitMflLineup(username, password, league, starterIds, week) {
  const season = seasonOf(league);
  const { cookie, host } = await mflLoginForImport(username, password, league.id, season);
  const url = `https://${host}/${season}/import?TYPE=lineup&L=${league.id}&W=${week}&STARTERS=${starterIds.join(',')}&JSON=1`;
  const res = await fetch(url, { headers: { Cookie: cookie }, redirect: 'follow' });
  const bodyText = await res.text();
  return { status: res.status, ok: res.ok, bodyText, host };
}

// --- ESPN fantasy football (undocumented API, reverse-engineered from the
// community — field names/IDs below are best-effort; verified working
// against real leagues for standings/scoring as of this writing) ---

const ESPN_POSITION_MAP = { 1: 'QB', 2: 'RB', 3: 'WR', 4: 'TE', 5: 'PK', 16: 'Def' };
export const ESPN_PRO_TEAM_MAP = {
  0: 'FA', 1: 'ATL', 2: 'BUF', 3: 'CHI', 4: 'CIN', 5: 'CLE', 6: 'DAL', 7: 'DEN', 8: 'DET', 9: 'GB',
  10: 'TEN', 11: 'IND', 12: 'KC', 13: 'LV', 14: 'LAR', 15: 'MIA', 16: 'MIN', 17: 'NE', 18: 'NO', 19: 'NYG',
  20: 'NYJ', 21: 'PHI', 22: 'ARI', 23: 'PIT', 24: 'LAC', 25: 'SF', 26: 'SEA', 27: 'TB', 28: 'WAS', 29: 'CAR',
  30: 'JAX', 33: 'BAL', 34: 'HOU',
};
const ESPN_IR_SLOT_ID = 21;
// Community-documented (not yet probed against a real league of ours, see
// probe-espn-lineup-slots.mjs): 20 is the bench slot. Everything that is
// neither bench nor IR is presumed a starter for fetchEspnLineup below —
// there's no need to know which slot maps to which position, only whether
// a player is one of the two "not playing this week" states.
const ESPN_BENCH_SLOT_ID = 20;

export function espnTeamName(team) {
  return team?.name || [team?.location, team?.nickname].filter(Boolean).join(' ').trim() || String(team?.id ?? '');
}

// The real person behind a team, for the redraft leagues' Standings and
// Scoring cards ("Team Name (Owner)", teamNameWithOwner in myffl.html) —
// team names there are commissioner jokes, so a manager scanning either
// still needs to know whose team is whose. Confirmed against both real ESPN
// redraft leagues by probe-espn-team-owners.yml: a team's `owners` array
// holds member GUIDs, resolved against the league response's own top-level
// `members` array. Only the first owner is used — ESPN allows co-owners, but
// this project has nowhere to show more than one name. `members` was
// confirmed present on a response carrying view=mTeam regardless of which
// other views rode along (fetchEspnScoring's mScoreboard/mTeam/mRoster and
// the probe's mTeam/mSettings/mRoster both returned it), which is why
// fetchEspnStandings' existing bare view=mTeam call was trusted for this
// too rather than adding another view.
//
// firstName alone, not the full "Manager" name ESPN's own site shows (that's
// firstName + lastName, e.g. "Christopher Staloch" — confirmed against a
// real team-and-owner pair) and not displayName, the account's login handle
// (e.g. "cstaloch" for that same person, never shown as the manager anywhere
// in ESPN's UI). A parenthetical read at a glance alongside a score or a
// record is plenty served by a first name, without running the row long;
// displayName is kept only as a fallback for the rare account with no name
// fields set. Returns null (never a fallback string) when anything is
// missing or unrecognized, so a wrong guess about the shape omits the
// parenthetical instead of rendering "(undefined)" or a raw GUID.
export function espnOwnerName(team, members) {
  const ownerId = team?.owners?.[0];
  if (!ownerId) return null;
  const member = (members || []).find((m) => m.id === ownerId);
  if (!member) return null;
  return member.firstName || member.displayName || null;
}

export async function espnGet(league, viewParams) {
  return espnFetch(`${espnBase(seasonOf(league))}/${league.id}?${viewParams}`);
}

// The authenticated fetch behind espnGet, taking a whole URL so the one
// caller that needs a NON-league endpoint (fetchEspnPlayerNames, which reads
// the season-wide player list) shares the cookie and redirect handling.
// extraHeaders is for that caller's x-fantasy-filter; everyone else omits it.
async function espnFetch(startUrl, extraHeaders = {}) {
  if (!ESPN_S2 || !ESPN_SWID) {
    throw new Error('ESPN_S2 and ESPN_SWID environment variables are required for ESPN leagues.');
  }
  const cookie = `espn_s2=${ESPN_S2}; SWID=${ESPN_SWID}`;
  let url = startUrl;

  // fetch() drops the Cookie header on cross-origin redirects (WHATWG spec),
  // and ESPN's API is known to redirect fantasy.espn.com -> a different host
  // (e.g. lm-api-reads.fantasy.espn.com) for reads. Follow redirects manually
  // so our auth cookie doesn't silently vanish mid-request.
  let res;
  for (let hop = 0; hop < 5; hop++) {
    res = await fetch(url, { headers: { ...extraHeaders, Cookie: cookie }, redirect: 'manual' });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) break;
      url = new URL(location, url).toString();
      continue;
    }
    break;
  }

  const bodyText = await res.text();
  if (!res.ok) {
    const err = new Error(`ESPN request failed (${res.status}) at ${url}: ${bodyText.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  try {
    return JSON.parse(bodyText);
  } catch (err) {
    throw new Error(
      `ESPN response wasn't valid JSON (status ${res.status}, ${bodyText.length} bytes) at ${url}: ${bodyText.slice(0, 300)}`
    );
  }
}

// ESPN's lineupSlotId -> the positions a slot accepts. Verified against two
// real leagues (probe-espn-lineup-slot-counts.mjs RUN 1): every id below
// appeared in a player's own `eligibleSlots` with exactly these positions.
// Do NOT assume a position has ONE slot id: LHF seats its WRs in slot 5
// (WR/TE) while the other league uses slot 4 (WR only), so the league's own
// lineupSlotCounts is what says which exist. 20 is bench and 21 is IR; they
// are not lineup slots. Any other id with a count (IDP, team QB, ...) is
// unknown, so the whole requirement is null rather than a partial guess.
const ESPN_LINEUP_SLOT_POSITIONS = {
  0: ['QB'],
  2: ['RB'],
  3: ['RB', 'WR'],
  4: ['WR'],
  5: ['WR', 'TE'],
  6: ['TE'],
  7: ['QB', 'RB', 'WR', 'TE'],
  16: ['Def'],
  17: ['PK'],
  23: ['RB', 'WR', 'TE'],
};
const ESPN_NON_LINEUP_SLOTS = new Set([20, 21]);

// The ESPN half of formatStartingLineupRequirement: the same "1 QB, 2-3 RB,
// ..." string the Game-Time Watchlist's swapKeepsLineupLegal judges a swap
// against. It reuses that formatter by rebuilding MFL's slot shape, so the
// two providers can't drift apart in format. Position-level only, so it is
// LOOSER than ESPN's real rules (a WR/TE slot pair can't say "WR and TE
// together must be 2"): it can let an illegal swap through, never block a
// legal one. Null when settings are absent or any slot is unrecognised.
export function espnStartingLineupRequirement(rosterSettings) {
  const counts = rosterSettings?.lineupSlotCounts;
  if (!counts || typeof counts !== 'object') return null;
  const position = [];
  for (const [rawId, rawCount] of Object.entries(counts)) {
    const id = Number(rawId);
    const count = Number(rawCount);
    if (!Number.isInteger(count) || count <= 0 || ESPN_NON_LINEUP_SLOTS.has(id)) continue;
    const accepts = ESPN_LINEUP_SLOT_POSITIONS[id];
    if (!accepts) return null;
    position.push({ name: accepts.join('+'), limit: String(count) });
  }
  return formatStartingLineupRequirement({ league: { starters: { position } } });
}

// The real ESPN lineup as one entry per slot, each the positions it accepts
// joined by '+' ("RB+WR+TE"), for the digest's start/sit advice
// (startSitRecommendation in myffl.html), which needs what the requirement
// string above can't say: that a WR/TE slot pair holds two players between
// them. Ordered by slot id so a re-read gives an identical snapshot line.
// Null on absent settings or any unrecognised slot id, never a partial list:
// a missing slot would make a legal lineup look unmatchable, or the reverse.
export function espnStartingSlots(rosterSettings) {
  const counts = rosterSettings?.lineupSlotCounts;
  if (!counts || typeof counts !== 'object') return null;
  const slots = [];
  const ids = Object.keys(counts).map(Number).sort((a, b) => a - b);
  for (const id of ids) {
    const count = Number(counts[id]);
    if (!Number.isInteger(count) || count <= 0 || ESPN_NON_LINEUP_SLOTS.has(id)) continue;
    const accepts = ESPN_LINEUP_SLOT_POSITIONS[id];
    if (!accepts) return null;
    for (let i = 0; i < count; i++) slots.push(accepts.join('+'));
  }
  return slots.length > 0 ? slots : null;
}

// Bye week for a standard-abbreviation team (ESPN's spelling) out of MFL's
// nflByeWeeks map. Tries MFL's odd codes first (GB -> GBP), then the team as
// given, then the Washington/Arizona spelling variants; null when unknown
// (a free agent, or a map that failed to load).
export function byeWeekForTeam(byeWeeks, team) {
  if (!byeWeeks || !team || team === 'FA') return null;
  const keys = [SLEEPER_TEAM_TO_MFL_BYE_KEY[team], team, ...nflTeamKeys(team)];
  for (const k of keys) {
    const v = k ? byeWeeks.get(k) : undefined;
    if (v != null && v !== '') return v;
  }
  return null;
}

export async function fetchEspnLeagueRoster(league, byeWeeks) {
  // mRoster alone returns team objects with an empty roster.entries unless
  // scoped to a specific team/period — rosterForTeamId + scoringPeriodId
  // populate it. This used to pin scoringPeriodId=1 on the theory that team
  // MEMBERSHIP was period-agnostic and only lineup slot (start/bench) varied
  // by week — untested at the time, since both ESPN leagues had 0 players
  // (no draft yet). Confirmed wrong live 2026-09-18: pinned to period 1,
  // mRoster returns the roster as it stood in week 1, so a drop/add made in
  // week 2+ never shows up — two managers each had a since-dropped player
  // still listed weeks after cutting him. The current matchup period is
  // therefore read first, off the same mScoreboard view fetchEspnLineup
  // already reads for the identical reason, then the roster is scoped to
  // it — pre-draft this is still period 1, so nothing changes before a
  // season starts.
  // proTeamSchedules_wl is an attempt at getting bye weeks alongside the
  // rest — UNVERIFIED, since both ESPN leagues have 0 players (no draft
  // yet) so there's nothing to check this against. Bye/pts extraction below
  // is defensive and falls back to null on any shape mismatch rather than
  // breaking the roster fetch.
  const scoreboard = await espnGet(league, 'view=mScoreboard');
  const period = scoreboard.status?.currentMatchupPeriod || 1;

  const data = await espnGet(
    league,
    `view=mRoster&view=mTeam&view=mSettings&view=proTeamSchedules_wl&rosterForTeamId=${league.franchiseId}&scoringPeriodId=${period}`
  );

  const teams = data.teams || [];
  const team = teams.find((t) => String(t.id) === String(league.franchiseId));
  if (!team) {
    throw new Error(`No team ${league.franchiseId} found in ESPN league ${league.id}`);
  }

  const byeByProTeamId = new Map(
    (data.settings?.proTeams || []).map((t) => [t.id, t.byeWeek ?? null])
  );
  // ESPN's own byeWeek came back empty for every player on the first real
  // rosters, so fall back to MFL's nflByeWeeks map (the same global lookup
  // MFL and Sleeper use). A real ESPN value still wins when it is positive.
  const byeFor = (proTeamId, team) => {
    const own = Number(byeByProTeamId.get(proTeamId));
    if (own > 0) return byeByProTeamId.get(proTeamId);
    return byeWeekForTeam(byeWeeks, team);
  };

  const rawEntries = team.roster?.entries || [];
  const players = rawEntries
    .map((e) => {
      const p = e.playerPoolEntry?.player || {};
      const seasonStat = (p.stats || []).find((s) => s.statSourceId === 0 && s.statSplitTypeId === 0);
      return {
        id: String(e.playerId),
        name: p.fullName || `Unknown Player (${e.playerId})`,
        position: ESPN_POSITION_MAP[p.defaultPositionId] || '',
        team: ESPN_PRO_TEAM_MAP[p.proTeamId] ?? 'FA',
        bye: byeFor(p.proTeamId, ESPN_PRO_TEAM_MAP[p.proTeamId]),
        pts: seasonStat?.appliedTotal ?? null,
        status: e.lineupSlotId === ESPN_IR_SLOT_ID ? 'INJURED_RESERVE' : 'ROSTER',
        injuryStatus: normalizeInjuryStatus(p.injuryStatus),
      };
    })
    .sort((a, b) => positionRank(a.position) - positionRank(b.position) || a.name.localeCompare(b.name));

  // Never fails the roster read: a settings shape change just leaves the
  // requirement null, which filters nothing (the pre-existing behaviour).
  let startingLineup = null;
  let startingSlots = null;
  try {
    startingLineup = espnStartingLineupRequirement(data.settings?.rosterSettings);
    startingSlots = espnStartingSlots(data.settings?.rosterSettings);
  } catch (err) {
    console.error(`Failed to parse starting lineup requirements for ${league.name}: ${err.message}`);
  }

  return {
    id: league.id,
    name: league.name,
    type: league.type,
    leagueName: data.settings?.name || league.name,
    franchiseId: league.franchiseId,
    teamName: espnTeamName(team),
    url: leagueUrl(league),
    players,
    startingLineup,
    startingSlots,
    updatedAt: new Date().toISOString(),
    error: null,
  };
}

// The ESPN half of fetchMflRosteredNames, and a second request for the same
// reason it is on MFL — plus one of its own: the roster fetch above pins
// rosterForTeamId to get its entries populated at all, and dropping that is
// exactly the sort of change that can't be verified from here (see the
// comment on fetchEspnLeagueRoster). An empty answer is "don't know" rather
// than "nobody is rostered", since the unscoped view is suspected of
// returning empty entries.
// scoringPeriodId is pinned to the current matchup period for the same
// reason fetchEspnLeagueRoster now is: pinning it to 1 answered with week
// 1's team membership all season, so a since-dropped player never left this
// list and a since-added one never joined it — silently corrupting every
// consumer of "who's rostered" (Top Available, power rankings).
// Shaped like fetchMflRosteredNames' answer for the same two consumers. ESPN
// player ids are ESPN's own, useless against the projections — the power
// score joins these by name.
export async function fetchEspnRosteredNames(league) {
  const scoreboard = await espnGet(league, 'view=mScoreboard');
  const period = scoreboard.status?.currentMatchupPeriod || 1;
  const data = await espnGet(league, `view=mRoster&scoringPeriodId=${period}`);
  const names = [];
  const franchises = [];
  for (const team of data.teams || []) {
    const players = [];
    for (const entry of team.roster?.entries || []) {
      const name = entry.playerPoolEntry?.player?.fullName;
      if (!name) continue;
      names.push(name);
      players.push({ id: String(entry.playerId ?? ''), name });
    }
    franchises.push({ franchiseId: String(team.id), players });
  }
  return names.length > 0 ? { names, franchises } : null;
}

export async function fetchEspnStandings(league) {
  // mSettings rides along on the same request for its division names only
  // (see withDivisions' own comment above); mTeam alone carries each team's
  // divisionId but not what the division is called.
  const data = await espnGet(league, 'view=mTeam&view=mSettings');
  const teams = data.teams || [];
  if (teams.length === 0) {
    throw new Error('No standings data returned for this league');
  }
  const divisionNames = new Map((data.settings?.scheduleSettings?.divisions || []).map((d) => [String(d.id), d.name]));

  return withDivisions(teams
    .map((t) => ({
      franchiseId: String(t.id),
      teamName: espnTeamName(t),
      ownerName: espnOwnerName(t, data.members),
      wins: t.record?.overall?.wins ?? 0,
      losses: t.record?.overall?.losses ?? 0,
      ties: t.record?.overall?.ties ?? 0,
      pointsFor: Number(t.record?.overall?.pointsFor ?? 0).toFixed(2),
      pointsAgainst: Number(t.record?.overall?.pointsAgainst ?? 0).toFixed(2),
      isMe: String(t.id) === String(league.franchiseId),
      ...divisionFields(t.divisionId == null ? null : { id: t.divisionId, name: divisionNames.get(String(t.divisionId)) }),
    }))
    .sort((a, b) => b.wins - a.wins || Number(b.pointsFor) - Number(a.pointsFor)));
}

// Sums remaining game-clock seconds across a matchup side's ACTIVE starters
// only (bench and IR excluded, same as fetchEspnLineup's convention) — a
// bench player's remaining game time doesn't affect this team's score, so
// it must not affect its estimated win probability either. rosterForCurrentScoringPeriod
// is what carries player entries here (added by the view=mRoster this
// function's caller requests alongside mScoreboard); a proTeamId with no
// entry in ESPN_PRO_TEAM_MAP, or a team abbreviation absent from clockMap
// (a bye week, or the scoreboard simply not covering it), silently
// contributes 0 rather than throwing — an estimate is never worth crashing
// the whole card over one unresolved player.
//
// Also returns each counted starter's own name and remaining seconds — the
// remaining-points win-probability model (estimateWinProbability's caller)
// values them individually against FantasyPros projections instead of a
// flat per-minute rate. ESPN has no id space FantasyPros' projections join
// against (see fetchProjections' byMflId/byName split), so name is what
// travels here, same as fetchEspnLeagueRoster's own player list.
//
// Also carries what the Scoring tab's per-matchup detail drawer renders:
// `position`/`team` off the same player object the name comes from, and
// `points` — this player's own score so far this week, which ESPN puts on
// playerPoolEntry.appliedStatTotal. That field is community-documented
// rather than probed, which is why it is read defensively and lands null
// when absent (probe-live-scoring-players.yml is what confirms it against a
// live week). The drawer renders a null as "--", never a confident 0.0,
// which would claim the player played and scored nothing.
//
// No slot label travels here. lineupSlotId IS on every entry, but this
// project only knows two of its values — 20 (bench) and 21 (IR), both
// community-documented and only the ones needed to answer "is this player
// playing this week". Mapping the rest onto FLEX/WR-TE/etc. would be
// guesswork of exactly the kind DEFAULT_POWER_SLOTS already stands in for
// elsewhere, so the drawer groups by real `position` instead — which every
// provider agrees on — and lets probe-live-scoring-players.yml's slot
// histogram be the thing that eventually answers it off real data.
//
// Those same two slot ids are also what routes an entry to `bench` instead
// of `players` below, for the Scoring tab's nested "Show bench" drawer
// (appendBenchDetail in myffl.html) — bench and IR are lumped into one
// bucket there rather than splitting IR out as a third list no other
// provider could fill in. No second request: `entries` already carries
// every one of these slots, the same view=mRoster read fetchEspnScoring's
// caller makes for the starters alone today. MFL's bench used to need a
// genuinely separate request for this (two, in fact); mflPlayerEntry's own
// comment covers why TYPE=liveScoring&DETAILS=1 answers it for free now,
// the same way ESPN's mRoster always did.
// Labels for the ESPN stat-category ids behind the Scoring tab's per-player
// stat-breakdown popover ("7.4 points for 74 Receiving Yards"). 42/43/53 are
// CONFIRMED live — probe-live-scoring-players.yml RUN 2 (week 1, 2026) read
// Puka Nacua's actual (statSourceId 0) entry as
// appliedStats {42: 7.4, 53: 5} against raw stats {42: 74, 53: 5}, and Jaxon
// Smith-Njigba's as appliedStats {42: 12.2, 43: 6, 53: 8} against raw
// {42: 122, 43: 1, 53: 8} — 1 receiving TD at a 6-point rate. The passing/
// rushing entries below are the same numeric ids every major open-source
// ESPN fantasy library agrees on (a stable, decade-old undocumented API),
// but — unlike 42/43/53 — have never been individually confirmed against
// one of this project's own leagues, since the only live data caught so far
// was a receiving performance. An id with no label here is dropped from the
// breakdown rather than guessed at (see espnStatBreakdown), which is why
// kicking and team-defense categories are absent entirely: this project has
// no confident id list for either yet. Re-run the probe once a QB/RB or
// kicker/defense performance is live to fill in the gap.
const ESPN_STAT_LABELS = {
  0: 'Pass Attempts',
  1: 'Pass Completions',
  3: 'Passing Yards',
  4: 'Passing Touchdowns',
  19: 'Passing 2-Point Conversions',
  20: 'Interceptions Thrown',
  // Rushing ids are 23-26. They were once written as 24-27 (off by one), which
  // showed a 65-yard game as "65 Rushing Attempts" and a TD as "1 Rushing
  // Yards" (week 4, 2026 screenshot). 24 = yards is confirmed by that data.
  23: 'Rushing Attempts',
  24: 'Rushing Yards',
  25: 'Rushing Touchdowns',
  26: 'Rushing 2-Point Conversions',
  42: 'Receiving Yards', // CONFIRMED live
  43: 'Receiving Touchdowns', // CONFIRMED live
  44: 'Receiving 2-Point Conversions',
  53: 'Receptions', // CONFIRMED live — same id fetchEspnReceptionPoints reads
  72: 'Fumbles Lost',
};

// The breakdown behind a clicked score in the drawer: every category this
// project has a label for that actually contributed points, largest
// contribution first (the reading order a manager wants — "what mattered
// most"). Reads the CURRENT WEEK's real (not projected) stat line —
// statSourceId 0, scoped to this scoringPeriodId — which is a different
// filter from fetchEspnLeagueRoster's own statSplitTypeId-0 season-to-date
// read; RUN 2 confirmed the real weekly entry actually carries
// statSplitTypeId 1, not 0. Returns [] (never null) so the caller can treat
// "no breakdown" and "no stats array at all" the same way.
function espnStatBreakdown(statsArray, scoringPeriodId) {
  const entry = (statsArray || []).find(
    (s) => s.statSourceId === 0 && s.scoringPeriodId === scoringPeriodId
  );
  if (!entry?.appliedStats) return [];
  const rows = [];
  for (const [id, points] of Object.entries(entry.appliedStats)) {
    const label = ESPN_STAT_LABELS[id];
    if (!label || !points) continue;
    rows.push({ label, raw: entry.stats?.[id] ?? null, points: Number(points) });
  }
  rows.sort((a, b) => Math.abs(b.points) - Math.abs(a.points));
  return rows;
}

// summedScore is a fallback only — the caller prefers the side's own
// totalPointsLive (see fetchEspnScoring's comment) and reaches for this sum
// solely if that field is ever absent from a response.
function espnTeamLiveStarters(teamSide, clockMap, currentPeriod) {
  const entries = teamSide?.rosterForCurrentScoringPeriod?.entries || [];
  let seconds = 0;
  let summedScore = 0;
  const players = [];
  const bench = [];
  for (const e of entries) {
    const p = e.playerPoolEntry?.player;
    const abbr = ESPN_PRO_TEAM_MAP[p?.proTeamId];
    const points = e.playerPoolEntry?.appliedStatTotal;
    const playerOut = {
      name: p?.fullName || '',
      secondsRemaining: clockMap.get(abbr) ?? 0,
      position: ESPN_POSITION_MAP[p?.defaultPositionId] ?? null,
      team: abbr ?? null,
      injuryStatus: normalizeInjuryStatus(p?.injuryStatus),
      points: points == null ? null : Number(points),
      stats: espnStatBreakdown(p?.stats, currentPeriod),
    };
    if (e.lineupSlotId === ESPN_BENCH_SLOT_ID || e.lineupSlotId === ESPN_IR_SLOT_ID) {
      bench.push(playerOut);
      continue;
    }
    seconds += playerOut.secondsRemaining;
    summedScore += points == null ? 0 : Number(points);
    players.push(playerOut);
  }
  return { minutesRemaining: Math.round(seconds / 60), score: summedScore, players, bench };
}

// `currentPeriod` is ESPN's OWN idea of "the current week," read off
// data.status verbatim. Until 2026-09-24 this project trusted it blind with
// no attempt to hold it back until the new week's games had actually
// started — a deliberate call made 2026-09-16 while looking at the
// manager's screenshot of ESPN's Scoring card already reading "Week 2, 0-0"
// on a Wednesday while MFL (which sends no explicit week at all — see this
// function's own bare TYPE=liveScoring call) was still showing week 1's
// completed matchup. Confirmed live that day: ESPN league 421871710
// reported `currentMatchupPeriod: 2` with every player's appliedStatTotal
// at 0, while MFL league 26696's un-parameterized liveScoring call was
// still returning the SAME week-1 final scores it had days earlier.
//
// That write-up named three costs and said "if this gets revisited: start
// with a probe on cost #1" (can a past scoring period still be read once
// currentMatchupPeriod has moved past it) "before writing any fetching
// code — the answer decides whether this is a small change or a
// caching-layer change." probe-espn-sleeper-past-period.yml answered it
// 2026-09-24: requesting `scoringPeriodId=<currentPeriod - 1>` DOES scope
// the roster/schedule read to that week, with real final `totalPoints` and
// populated per-player `appliedTotal` — not ignored, not zeroed. That
// answer turned out to dissolve cost #3 too (module-cache durability across
// a cold start), not just cost #1: the "obvious implementation" that
// worried about cold starts was going to CACHE last week's tally in memory
// to survive past the rollover. Since ESPN answers for the explicit past
// period on demand, no caching is needed at all — `pastRolloverCutoff ===
// false` below just asks for `currentPeriod - 1` instead of "current,"
// fresh, every poll, same one request this function already made. That also
// dissolves cost #2 (the freshness/staleness tradeoff): a late correction
// to last week's stats still lands, because every poll re-reads that
// period live rather than freezing a snapshot the moment it rolled.
//
// `pastRolloverCutoff` is the caller's answer to "is it safe to show the
// new period yet" — see isPastWeeklyRolloverCutoff's own comment for what
// decides that (a fixed Wednesday-7-PM-Central-Time cutoff, not NFL game
// state) and why. Computed once per poll, not fetched, so this function
// never needs to call it itself. Defaults to true (today's original
// behavior — always trust currentPeriod blind) so a caller that hasn't been
// updated to pass it is unaffected. Sleeper gets the identical rule (see
// fetchSleeperScoring below).
//
// clockMap is optional — pass one from fetchNflGameClocks (shared across
// every ESPN/Sleeper league in one poll/sync, since it's the same NFL data
// regardless of league) to skip fetching it again here. projectPlayer is
// also optional — see attachWinProbabilities' own comment. ESPN's starters
// carry `name`, not an id — see espnTeamLiveStarters' comment for why.
//
// The team score reads the SIDE's own `totalPointsLive`, never the matchup
// object's `totalPoints` — that field is a batched/end-of-day figure, not a
// live one. probe-live-scoring-players.yml RUN 1 caught the two disagreeing
// during a live game (totalPoints read 0 while starters summed to 4.10), and
// RUN 3 (2026-09-13, week 1, live Sunday slate) confirmed it gets worse than
// "lags a few minutes": every ESPN league's `totalPoints` read flat 0 hours
// into the slate, with several starters already carrying real scores from
// finished games. RUN 3 also confirmed `totalPointsLive` lives on the SIDE
// (home/away), not the matchup, and matched espnTeamLiveStarters' own summed
// appliedStatTotal exactly (26.2 both ways) — so it's read here as the
// primary source, with the sum kept only as a defensive fallback for a
// response that somehow omits it. Preferring ESPN's own number over the sum
// means a team-level manual scoring adjustment (not tied to any player's
// stat line) is still counted; a pure sum would silently drop it.
//
// The held-week branch below reads `totalPoints` instead, never
// `totalPointsLive` — probe-espn-sleeper-past-period.yml found the latter
// simply absent (`undefined`) on a past period's side objects, ESPN only
// populates it for whatever period it currently calls current. `totalPoints`
// is exactly the batched/final figure the live branch above avoids for a
// game still in progress, which is precisely correct once that week is over:
// there is no more "batched vs live" gap to worry about. The held branch also
// passes espnTeamLiveStarters an EMPTY clock map rather than this poll's real
// one — that week's games are all long finished, and clockMap only ever
// carries THIS week's schedule, so a real lookup would answer for the wrong
// week's games entirely. An empty map makes every player's own
// secondsRemaining resolve to its `?? 0` default, which makes
// minutesRemaining read 0 team-wide — the same "matchup complete" state a
// genuinely finished current week already produces, so the Scoring tab's
// existing green/red win-loss styling (0 minutes, 100% win prob) applies
// with no new rendering path.
export async function fetchEspnScoring(league, clockMap, projectPlayer, pastRolloverCutoff = true) {
  const [data, clocks] = await Promise.all([
    espnGet(league, 'view=mScoreboard&view=mTeam&view=mRoster'),
    clockMap ? Promise.resolve(clockMap) : fetchNflGameClocks(),
  ]);
  const teamsById = new Map((data.teams || []).map((t) => [t.id, espnTeamName(t)]));
  const ownerById = new Map((data.teams || []).map((t) => [t.id, espnOwnerName(t, data.members)]));
  const currentPeriod = data.status?.currentMatchupPeriod;

  const holdPrevious = pastRolloverCutoff === false && currentPeriod > 1;
  const period = holdPrevious ? currentPeriod - 1 : currentPeriod;
  const scheduleSource = holdPrevious
    ? await espnGet(league, `view=mScoreboard&view=mTeam&view=mRoster&scoringPeriodId=${period}`)
    : data;
  const schedule = (scheduleSource.schedule || []).filter((m) => m.matchupPeriodId === period);

  // The head-to-head pairing is already sitting right here in `schedule` —
  // each entry IS one week's matchup (home vs away) — so it's captured
  // alongside `rows` rather than reconstructed later from a flattened list.
  // A bye (a team with no opponent that week) has only one side present.
  const rows = [];
  const matchups = [];
  for (const m of schedule) {
    const teamIds = [];
    if (m.home) {
      const { minutesRemaining, score: summedScore, players, bench } = espnTeamLiveStarters(m.home, holdPrevious ? new Map() : clocks, period);
      rows.push({ teamId: m.home.teamId, score: (holdPrevious ? m.home.totalPoints : m.home.totalPointsLive) ?? summedScore, minutesRemaining, players, bench });
      teamIds.push(String(m.home.teamId));
    }
    if (m.away) {
      const { minutesRemaining, score: summedScore, players, bench } = espnTeamLiveStarters(m.away, holdPrevious ? new Map() : clocks, period);
      rows.push({ teamId: m.away.teamId, score: (holdPrevious ? m.away.totalPoints : m.away.totalPointsLive) ?? summedScore, minutesRemaining, players, bench });
      teamIds.push(String(m.away.teamId));
    }
    if (teamIds.length) matchups.push({ teamIds });
  }
  if (rows.length === 0) {
    throw new Error('No live scoring available yet');
  }

  const teams = rows.map((r) => ({
    franchiseId: String(r.teamId),
    teamName: teamsById.get(r.teamId) || String(r.teamId),
    ownerName: ownerById.get(r.teamId) || null,
    score: r.score,
    minutesRemaining: r.minutesRemaining,
    isMe: String(r.teamId) === String(league.franchiseId),
    players: r.players,
    bench: r.bench,
  }));

  attachWinProbabilities(teams, matchups, projectPlayer);

  const sortedTeams = teams
    .sort((a, b) => b.score - a.score)
    .map((t) => ({ ...t, score: t.score.toFixed(2) }));

  return { week: period ?? null, teams: sortedTeams, matchups };
}

// Read-only: which of the franchise's currently-rostered players are set as
// starters, for the same lineup-pilot table fetchMflLineup and
// fetchSleeperLineup feed. Unlike fetchMflLineup this is never paired with
// a submit function — see submit-lineup.js's comment for why ESPN stays
// off the write allowlist; myffl.html renders this for display only.
//
// Two requests, not one: mRoster only populates roster.entries when scoped
// to a specific scoringPeriodId (see fetchEspnLeagueRoster's comment), and
// the period that actually reflects "this week's lineup" is the league's
// current matchup period, not the scoringPeriodId=1 preseason default that
// function uses for its own (period-agnostic) purpose. So the current
// period is read first, off the same mScoreboard view fetchEspnScoring
// uses, then the roster is re-fetched scoped to it.
export async function fetchEspnLineup(league) {
  const scoreboard = await espnGet(league, 'view=mScoreboard');
  const period = scoreboard.status?.currentMatchupPeriod || 1;

  const data = await espnGet(
    league,
    `view=mRoster&rosterForTeamId=${league.franchiseId}&scoringPeriodId=${period}`
  );
  const team = (data.teams || []).find((t) => String(t.id) === String(league.franchiseId));
  if (!team) {
    throw new Error(`No team ${league.franchiseId} found in ESPN league ${league.id}`);
  }

  const starterIds = (team.roster?.entries || [])
    .filter((e) => e.lineupSlotId !== ESPN_BENCH_SLOT_ID && e.lineupSlotId !== ESPN_IR_SLOT_ID)
    .map((e) => String(e.playerId));
  return { week: String(period), starterIds };
}

// --- Waivers & auctions (the Waivers tab, via api/waivers.js) ---
//
// Live-only, like the Scoring tab's detail drawer, and deliberately never
// written into data/rosters.json: a pending waiver claim (who you're after,
// what you bid, who you'd drop) is strategy about leagues other people play
// in — the same category as a plan, which is why plans live in Upstash and
// not the public repo. The snapshot is served openly; these must not be.
//
// Nothing in this section had been confirmed against our own leagues when
// it first shipped (api.myfantasyleague.com is unreachable from the sandbox
// it was written in). probe-waivers-auctions.yml RUN 1 (2026-10-01, with real
// claims filed and auctions open) then confirmed the MFL auction log, the
// ESPN pending-claim shape, and that pendingWaivers needs the league's own
// host — and caught the MFL claim string being underscore-separated, not the
// pipe form first assumed (see parseMflAddsDrops). Every parser still
// degrades to "couldn't read" rather than a confident "nothing pending".

// One `addsDrops` string -> an array of { adds, bid, drops }, one per pair
// it carries. CONFIRMED on our own leagues by probe-waivers-auctions.yml
// RUN 1 (2026-10-01), digits masked:
//   "NNNNN_NNNNN,NNNN_NNNN"  rolling priority (waiverRequest, MNMx):
//                            comma-separated add_drop pairs
//   "NNNNN_NN_NNNNN"         blind bid (blindBidWaiverRequest, OSD and
//                            Survivor): add_bid_drop
// So segments are comma-separated and fields underscore-separated: two
// fields are add_drop, three are add_bid_drop. A drop of all zeroes means
// none. This shipped first reading a pipe form ("8851,|425000|15777,")
// another public MFL client reported; none of our leagues sent that form.
// It is still accepted, since nothing proves MFL never sends it.
// Returns null for anything that doesn't yield plain numeric ids, so the
// caller can say "couldn't read" rather than render a garbled id.
const splitMflIds = (s) => String(s || '').split(',').map((x) => x.trim()).filter((x) => x && !/^0+$/.test(x));
const numericOrNull = (s) => (s !== '' && s != null && Number.isFinite(Number(s)) ? Number(s) : null);
export function parseMflAddsDrops(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let claims;
  if (raw.includes('|')) {
    const parts = raw.split('|');
    claims = [parts.length >= 3
      ? { adds: splitMflIds(parts[0]), bid: numericOrNull(parts[1]), drops: splitMflIds(parts[2]) }
      : { adds: splitMflIds(parts[0]), bid: null, drops: splitMflIds(parts[1]) }];
  } else {
    claims = raw.split(',').map((x) => x.trim()).filter(Boolean).map((seg) => {
      const f = seg.split('_');
      if (f.length === 3) return { adds: splitMflIds(f[0]), bid: numericOrNull(f[1]), drops: splitMflIds(f[2]) };
      if (f.length === 2) return { adds: splitMflIds(f[0]), bid: null, drops: splitMflIds(f[1]) };
      if (f.length === 1) return { adds: splitMflIds(f[0]), bid: null, drops: [] };
      return null;
    });
  }
  const ok = claims.length > 0 && claims.every((c) => c
    && [...c.adds, ...c.drops].every((id) => /^\d+$/.test(id))
    && (c.adds.length || c.drops.length));
  return ok ? claims : null;
}

// TYPE=pendingWaivers names its record after the league's waiver SYSTEM —
// `waiverRequest` for rolling priority, `blindBidWaiverRequest` for blind
// bidding (both confirmed by RUN 1; a single claim comes back as an object,
// several as an array) — so records are found by shape rather than by
// name. Returns one { round, bid, adds, drops, timestamp } per add/drop
// pair, in the order MFL lists them. A record whose string doesn't parse
// THROWS: a claim we can't read must surface as "couldn't read", never be
// dropped into a list that then looks shorter than it is.
const MFL_CLAIM_STRING_KEYS = ['addsDrops', 'add_bid_drop', 'add_drop', 'addDrop', 'transaction'];
export function parseMflPendingWaivers(data) {
  const root = data?.pendingWaivers;
  if (root == null) return [];
  const claims = [];
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (!node || typeof node !== 'object') return;
    const key = MFL_CLAIM_STRING_KEYS.find((k) => typeof node[k] === 'string');
    if (key) {
      const parsed = parseMflAddsDrops(node[key]);
      if (!parsed) throw new Error('MFL sent a pending claim in a format this page doesn’t recognise');
      for (const c of parsed) {
        claims.push({
          round: node.round != null && node.round !== '' ? String(node.round) : null,
          bid: c.bid,
          adds: c.adds,
          drops: c.drops,
          timestamp: Number(node.timestamp) || null,
        });
      }
      return;
    }
    Object.values(node).forEach(walk);
  };
  walk(root);
  return claims;
}

// Owner access: read against the league's OWN regional host, never the
// generic one — the same host-routing failure fetchMflOwnerNames documents,
// where api.myfantasyleague.com does not reliably recognize a privileged
// session. Throws (rather than returning []) on an MFL error body, so the
// card can say "couldn't read" instead of "nothing pending".
export async function fetchMflPendingWaivers(league, cookie, leagueData) {
  const host = leagueData?.league?.baseURL || undefined;
  const data = await mflGet(`/export?TYPE=pendingWaivers&L=${league.id}&JSON=1`, cookie, seasonOf(league), 1, host);
  if (data?.error) throw new Error(`MFL: ${mflText(data.error) || 'error'}`);
  return parseMflPendingWaivers(data);
}

// Folds MFL's auction transaction log into auctions, open and finished.
// MFL records an auction as AUCTION_INIT (nomination), AUCTION_BID (each
// raise) and AUCTION_WON (close); each carries `transaction:
// "playerId|amount|..."`, confirmed on all four Salary Cap leagues by
// probe-waivers-auctions.yml RUN 1 — the third segment is empty or free text
// like "<team> forced bid increase", ignored here. Timestamps are unix
// seconds, as MFL sends.
//
// WHEN AN AUCTION ENDS. Not an MFL-wide rule: it is a per-league setting,
// and the manager states that every one of their auction leagues currently
// uses "24 hours after the high bidder changed". Note what that does NOT
// say: a high bidder raising their OWN bid does not restart the clock. That
// is exactly what RUN 4 saw and a "24h after the last bid" reading cannot
// explain — across 117 finished auctions the gap from last bid to close
// ran from 15 minutes to 77 hours, with a floor of exactly 24.0h from
// NOMINATION in every league. So the clock starts at the nomination and
// restarts only when a bid arrives from a franchise other than the current
// high bidder. `highBidderSince` is that moment; `endsAt` is 24h after it.
// Both are derived here from the log and never read from MFL, which exposes
// no end time for an email auction (RUN 4: no timer setting at all).
// AUCTION_END_HOURS is a constant, not a config field, because it is the
// same everywhere today; if a league ever changes, that is the one place to
// make it per-league.
//
// RUN 5 CHECKED IT against 88 finished auctions: not one closed before its
// predicted end (the clock is real, and no bid can be placed after it). The
// close is nonetheless often LATER than predicted — median 0.4 to 2.4 hours
// per league, but 28% over six hours and the worst 53 — and that lag is not
// a pattern to model. The manager's explanation, which fits the scatter:
// MFL does not resolve an expired email auction until someone visits the
// page, so the AUCTION_WON row appears whenever somebody next looks. endsAt
// is therefore the moment bidding closes, not the moment MFL records the
// result, and a past-due auction legitimately reads "Ending" until then.
//
// AN AUCTION CAN ALSO END WITHOUT AN AUCTION_WON. RUN 9 (2026-12-03): a
// Wise Guys player was dropped (FREE_AGENT "|id,"), nominated and bid on,
// then the commissioner put him back on a roster — a LOAD_ROSTERS row
// "id,|" with by_commish — and MFL never wrote AUCTION_WON or any cancel
// type. Reading only the three AUCTION_* types left him "Ending" for a month.
// So any later non-auction row whose transaction ADDS the player (the
// segment before the first '|', the same adds|drops form FREE_AGENT uses)
// closes his auction: a rostered player cannot be up for auction. Such a
// close is not a win, so it is not counted in `finished` (RUN 5's timing).
export const AUCTION_END_HOURS = 24;
const MFL_AUCTION_TYPES = new Set(['AUCTION_INIT', 'AUCTION_BID', 'AUCTION_WON']);
function foldMflAuctions(transactionsData) {
  const list = asArray(transactionsData?.transactions?.transaction)
    .filter((t) => typeof t?.transaction === 'string')
    .map((t) => ({ ...t, ts: Number(t.timestamp) || 0 }))
    .sort((a, b) => a.ts - b.ts);
  const open = new Map();
  const finished = [];
  for (const t of list) {
    if (!MFL_AUCTION_TYPES.has(t.type)) {
      // A roster add (FREE_AGENT, LOAD_ROSTERS, ...) ends any open auction
      // for the player it adds; see RUN 9 above.
      for (const id of t.transaction.split('|')[0].split(',')) open.delete(id.trim());
      continue;
    }
    const [playerId, amount] = t.transaction.split('|');
    if (!playerId) continue;
    if (t.type === 'AUCTION_WON') {
      const done = open.get(playerId);
      if (done) finished.push({ ...done, wonAt: t.ts || null });
      open.delete(playerId);
      continue;
    }
    const prev = open.get(playerId);
    const bid = Number(amount);
    const franchiseId = t.franchise || null;
    // A nomination, or any bid from someone other than the current high
    // bidder, (re)starts the clock; the same franchise raising does not.
    const bidderChanged = !prev || t.type === 'AUCTION_INIT' || prev.franchiseId !== franchiseId;
    const highBidderSince = bidderChanged ? t.ts || null : prev.highBidderSince;
    open.set(playerId, {
      playerId,
      bid: Number.isFinite(bid) && amount !== '' ? bid : null,
      franchiseId,
      startedAt: t.type === 'AUCTION_INIT' || !prev ? t.ts || null : prev.startedAt,
      lastBidAt: t.ts || null,
      highBidderSince,
      endsAt: highBidderSince ? highBidderSince + AUCTION_END_HOURS * 3600 : null,
      bids: (prev?.bids || 0) + 1,
    });
  }
  return { open, finished };
}

// The auctions still open: { playerId, bid, franchiseId, startedAt,
// lastBidAt, highBidderSince, endsAt, bids }, soonest-ending first (the one
// to act on), an unknown end last.
export function activeMflAuctions(transactionsData) {
  return [...foldMflAuctions(transactionsData).open.values()]
    .sort((a, b) => (a.endsAt ?? Infinity) - (b.endsAt ?? Infinity));
}

// The auctions that have closed, each with its own wonAt beside the endsAt
// the rule above predicts — what probe-waivers-auctions.yml RUN 5 compares.
export function finishedMflAuctions(transactionsData) {
  return foldMflAuctions(transactionsData).finished;
}

// MFL's own auctions page for a league: options?L=<id>&O=43, which the
// manager confirmed is the same page for every MFL league (their Iron Bank
// example is https://www46.myfantasyleague.com/2026/options?L=35217&O=43).
// Sent to the league's OWN regional host (`baseURL`, "www46" there) when
// TYPE=league supplied one, the same host every other privileged read here
// goes to; otherwise the generic www host, which MFL redirects the way it
// does the /home/<id> link leagueUrl() has always built. The Auctions card
// links each league's name here, since this is the page that card is about.
export const MFL_AUCTION_OPTION = 43;
export function mflAuctionPageUrl(league, leagueData) {
  const base = String(leagueData?.league?.baseURL || 'https://www.myfantasyleague.com').replace(/\/+$/, '');
  return `${base}/${seasonOf(league)}/options?L=${league.id}&O=${MFL_AUCTION_OPTION}`;
}

// A franchise's remaining blind-bid dollars, off a TYPE=league response.
// Confirmed by probe-waivers-auctions.yml RUN 7: the franchise row carries
// `bbidAvailableBalance` ("88.00") and the league carries `bbidSeasonLimit`
// ("100") and `currentWaiverType` ("BBID_FCFS" for the two leagues that bid).
// Null for a league that doesn't run blind bidding, or when the row or field
// is missing — "couldn't tell" must not render as $0 left.
export function mflBlindBidBalance(leagueData, franchiseId) {
  const lg = leagueData?.league;
  if (!/^BBID/i.test(String(lg?.currentWaiverType || ''))) return null;
  const rows = [].concat(lg?.franchises?.franchise ?? []);
  const mine = rows.find((f) => String(f.id) === String(franchiseId));
  const balance = Number(mine?.bbidAvailableBalance);
  if (mine?.bbidAvailableBalance == null || mine.bbidAvailableBalance === '' || !Number.isFinite(balance)) return null;
  const limit = Number(lg.bbidSeasonLimit);
  return { balance, limit: Number.isFinite(limit) && limit > 0 ? limit : null };
}

// How far back the transaction log is read for auctions. An auction whose
// nomination is older than this but that is still being bid on is still
// found (any BID inside the window opens it); one with no activity at all
// inside the window is treated as closed. Fetched unfiltered and filtered
// here rather than trusting TRANS_TYPE with a comma list, which would read
// as "no auctions" if MFL didn't accept it.
export const MFL_AUCTION_LOOKBACK_DAYS = 30;
export async function fetchMflActiveAuctions(league, cookie, leagueData) {
  const host = leagueData?.league?.baseURL || undefined;
  const data = await mflGet(`/export?TYPE=transactions&L=${league.id}&DAYS=${MFL_AUCTION_LOOKBACK_DAYS}&JSON=1`, cookie, seasonOf(league), 1, host);
  if (data?.error) throw new Error(`MFL: ${mflText(data.error) || 'error'}`);
  return activeMflAuctions(data);
}

// ESPN's transaction log (view=mTransactions2) carries the owner's own
// claims as type WAIVER, visible only to the team's own cookie, which is the
// ESPN_S2/SWID pair every ESPN read here already sends. Shape confirmed on
// both ESPN leagues by probe-waivers-auctions.yml RUN 1 and RUN 6: numeric
// teamId and bidAmount, proposedDate (and processDate once processed) in
// epoch milliseconds, items[] of { type: 'ADD'|'DROP', playerId }, and NO
// subOrder (or any claim-order field: `rating` is 0 on every claim).
//
// A PENDING RECORD IS NOT A PENDING CLAIM. RUN 6 found that ESPN does not
// update a claim when it processes it: the original WAIVER/PENDING record
// (isPending: true) stays exactly as it was, and a SEPARATE record is written
// for the outcome (EXECUTED, FAILED_INVALIDPLAYERSOURCE,
// FAILED_PLAYERALREADYDROPPED, ...) with the same adds and drops and a later
// processDate. Every stale PENDING record in both leagues had such a twin,
// and ESPN's own pending list (mPendingTransactions) was empty. Reading
// status alone therefore showed claims resolved for 40+ hours as pending.
// A claim is resolved when ANY non-pending record of this team has the same
// adds and drops and was processed at or after this one was proposed; a
// claim filed again later, after that, has a later proposedDate and stays.
//
// FAAB. Neither ESPN league bids: acquisitionSettings reads
// WAIVERS_TRADITIONAL with isUsingAcquisitionBudget false, and every
// bidAmount is 0, so a "$0" was just an empty field. `faab` (true/false from
// those settings, null when they couldn't be read) decides whether a bid
// shows; without it a bid is shown only when it is above zero. In a
// non-FAAB league the number that means something is the TEAM's waiver
// priority (teams[].waiverRank), passed in as `priority`.
const espnClaimKey = (t) => {
  const ids = (type) => asArray(t.items).filter((i) => i?.type === type).map((i) => String(i.playerId)).sort().join(',');
  return `${ids('ADD')}|${ids('DROP')}`;
};
export function parseEspnPendingWaivers(data, franchiseId, { faab = null, priority = null } = {}) {
  const mine = asArray(data?.transactions)
    .filter((t) => t?.type === 'WAIVER' && String(t.teamId) === String(franchiseId));
  // RUN 8: a cancelled claim is a SECOND record, status CANCELED with
  // executionType CANCEL and a processDate, whose isPending flag stays true.
  // So status decides when there is one; isPending is only the fallback for a
  // record with none. Reading the flag first listed the cancel record as a
  // claim of its own and left the original PENDING one without a twin.
  const unresolved = (t) => (t.status ? t.status === 'PENDING' : t.isPending === true);
  const processed = mine.filter((t) => !unresolved(t));
  const resolved = (t) => processed.some((q) => espnClaimKey(q) === espnClaimKey(t)
    && Number(q.processDate ?? q.proposedDate ?? 0) >= Number(t.proposedDate ?? 0));
  return mine
    .filter((t) => unresolved(t) && !resolved(t))
    .sort((a, b) => (a.proposedDate ?? 0) - (b.proposedDate ?? 0))
    .map((t) => {
      const bid = Number(t.bidAmount);
      const showBid = faab === true || (faab === null && Number.isFinite(bid) && bid > 0);
      return {
        id: t.id ?? null,
        round: null,
        bid: showBid && Number.isFinite(bid) ? bid : null,
        priority: faab === true ? null : (Number.isFinite(Number(priority)) && priority != null ? Number(priority) : null),
        adds: asArray(t.items).filter((i) => i?.type === 'ADD').map((i) => String(i.playerId)),
        drops: asArray(t.items).filter((i) => i?.type === 'DROP').map((i) => String(i.playerId)),
        timestamp: t.proposedDate ? Math.round(Number(t.proposedDate) / 1000) : null,
      };
    });
}

// Four reads beside the status one, in parallel. mTransactions2 is the log
// above. mPendingTransactions is ESPN's own pending list — RUN 6 only ever
// saw it empty, so its populated shape is unverified: its records are folded
// into the same parse (same shape assumed, deduped by id) and a failure just
// drops it, since the log alone is now correct. mSettings says whether the
// league is FAAB, and mTeam carries this team's waiverRank. Either of those
// failing leaves its field unknown rather than costing the claims.
export async function fetchEspnPendingWaivers(league) {
  const status = await espnGet(league, 'view=mStatus');
  const period = status?.scoringPeriodId || status?.status?.currentMatchupPeriod || 1;
  const [log, pending, settings, teams] = await Promise.all([
    espnGet(league, `view=mTransactions2&scoringPeriodId=${period}`),
    espnGet(league, 'view=mPendingTransactions').catch(() => null),
    espnGet(league, 'view=mSettings').catch(() => null),
    espnGet(league, 'view=mTeam').catch(() => null),
  ]);
  const seen = new Set();
  const transactions = [...asArray(log?.transactions), ...asArray(pending?.pendingTransactions)]
    .filter((t) => !t?.id || !seen.has(t.id) && seen.add(t.id));
  const budget = settings?.settings?.acquisitionSettings?.isUsingAcquisitionBudget;
  const me = asArray(teams?.teams).find((t) => String(t?.id) === String(league.franchiseId));
  return parseEspnPendingWaivers({ transactions }, league.franchiseId, {
    faab: typeof budget === 'boolean' ? budget : null,
    priority: me?.waiverRank ?? null,
  });
}

// Names for a handful of ESPN player ids — a pending claim is usually on a
// free agent, whom no roster read here ever saw. Read from the season-wide
// player list (`/players?view=players_wl`), filtered to just these ids by
// ESPN's x-fantasy-filter header. Settled by probe-waivers-auctions.yml
// RUN 3: this matched every id in both leagues (5/5, 3/3), each entry flat
// with fullName/defaultPositionId/proTeamId. The league-scoped
// kona_player_info request this shipped with answered HTTP 400 in both, and
// the same list without the filter is only its first 50 players. Returns
// id -> { name, position, team }; a failure returns an empty map (the card
// falls back to the raw id) rather than costing the claims themselves.
export async function fetchEspnPlayerNames(league, ids) {
  const wanted = [...new Set(ids.map(Number).filter(Number.isFinite))];
  if (wanted.length === 0) return new Map();
  try {
    const data = await espnFetch(
      `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${seasonOf(league)}/players?view=players_wl`,
      { 'x-fantasy-filter': JSON.stringify({ filterIds: { value: wanted } }) }
    );
    const map = new Map();
    for (const entry of asArray(data)) {
      const p = entry?.player || entry;
      if (p?.id == null) continue;
      map.set(String(p.id), {
        name: p.fullName || String(p.id),
        position: ESPN_POSITION_MAP[p.defaultPositionId] || '',
        team: ESPN_PRO_TEAM_MAP[p.proTeamId] || 'FA',
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

// --- Sleeper ---
// Sleeper's API is fully public — no login, cookies, or API key needed for
// any of it, unlike MFL (login) or ESPN (espn_s2/SWID cookies).

const SLEEPER_BASE = 'https://api.sleeper.app/v1';

async function sleeperGet(path) {
  const res = await fetch(`${SLEEPER_BASE}${path}`);
  if (!res.ok) {
    throw new Error(`Sleeper request failed (${res.status}): ${path}`);
  }
  return res.json();
}

// state.week reads 0 until the season actually starts; display_week covers
// preseason. Factored out of fetchSleeperScoring so currentNflWeek (below)
// can share the exact same resolution rather than drifting from it —
// fetchSleeperLineup's own week fallback is deliberately one step further
// (falls all the way to week 1 rather than staying unresolved), so it keeps
// its own inline copy instead of sharing this one.
function resolveNflWeek(state) {
  return state.week > 0 ? state.week : state.display_week;
}

// The current NFL week, independent of any one league or provider — for a
// caller (the live-scoring win-probability model) that needs a week number
// to ask FantasyPros' per-week projections for, but may have no Sleeper
// league in play at all to read one off of. Sleeper's own /state/nfl is
// public and unauthenticated (no league or account scoping), so this is a
// safe global read rather than reaching for an unconfirmed field shape on
// some other provider's response — see resolveNflWeek's own fallback.
export async function currentNflWeek() {
  const state = await sleeperGet('/state/nfl');
  return resolveNflWeek(state);
}

// One week's raw matchup rows for a Sleeper league, for a caller that needs a
// SPECIFIC week rather than whatever /state/nfl calls current (api/weekly-
// results.js asks for the week that just finished).
export async function fetchSleeperWeekMatchups(league, week) {
  return sleeperGet(`/league/${league.id}/matchups/${week}`);
}

// Sleeper's full player database (~12k players) — fetch once and share
// across every Sleeper league in a sync, same role as loadPlayerMap (MFL).
// Sleeper's database lists a two-way player (Travis Hunter: WR and CB) under a
// defensive position, so taking fantasy_positions[0] blindly put a lone `DB`
// in the snapshot even though no league scores IDP. Prefer the first offensive
// slot-eligible position Sleeper lists; only when it lists none does the
// first listed (or `position`) stand, and fetch-rosters.mjs then repairs it
// from the FantasyPros position rank (positionFromPosRank).
export const SLEEPER_OFFENSIVE_POSITIONS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];

export function sleeperFantasyPosition(p) {
  const listed = (p?.fantasy_positions || []).filter(Boolean);
  return listed.find((pos) => SLEEPER_OFFENSIVE_POSITIONS.includes(pos))
    || (SLEEPER_OFFENSIVE_POSITIONS.includes(p?.position) ? p.position : null)
    || listed[0]
    || p?.position
    || '';
}

// "WR89" -> 'WR'. Only the four skill positions, since those are the ones a
// FantasyPros position rank can vouch for here; anything else is null.
export function positionFromPosRank(posRank) {
  const m = /^(QB|RB|WR|TE)\d+$/.exec(String(posRank || ''));
  return m ? m[1] : null;
}

export async function loadSleeperPlayerMap() {
  const data = await sleeperGet('/players/nfl');
  const map = new Map();
  for (const [id, p] of Object.entries(data)) {
    map.set(id, {
      name: p.full_name || [p.first_name, p.last_name].filter(Boolean).join(' ') || `Unknown Player (${id})`,
      position: sleeperFantasyPosition(p),
      team: p.team || 'FA',
      injuryStatus: normalizeInjuryStatus(p.injury_status),
    });
  }
  return map;
}

// users + rosters have to be joined to get a display team name — Sleeper
// rosters only carry an owner_id, the team name lives on the user's
// metadata (or falls back to their display name).
//
// ownerById is the same join, for the Standings/Scoring cards' "Team Name
// (Owner)" treatment (teamNameWithOwner in myffl.html, already applied to
// ESPN via espnOwnerName). Unlike MFL, Sleeper's own user list is public —
// no commissioner-only gate — but Sleeper users don't have separate
// first/last name fields the way ESPN's members do, only `username` and a
// self-chosen `display_name`. display_name is what Sleeper's own UI shows
// as the manager's identity everywhere, so it's used as-is rather than
// split like espnOwnerName/mflOwnerName do for a real "First Last" name.
// Free off the same already-fetched users/rosters read, no extra request.
async function sleeperTeamNames(league) {
  const [users, rosters] = await Promise.all([
    sleeperGet(`/league/${league.id}/users`),
    sleeperGet(`/league/${league.id}/rosters`),
  ]);
  const userById = new Map(users.map((u) => [u.user_id, u]));
  const names = new Map();
  const ownerById = new Map();
  for (const r of rosters) {
    const user = userById.get(r.owner_id);
    names.set(String(r.roster_id), user?.metadata?.team_name || user?.display_name || `Team ${r.roster_id}`);
    ownerById.set(String(r.roster_id), user?.display_name || null);
  }
  return { names, ownerById, rosters };
}

// MFL's nflByeWeeks map (shared with the MFL sync — bye weeks are a plain
// NFL-schedule fact, not provider-specific) is keyed by MFL's own team
// codes, which use non-standard 3-letter abbreviations for 8 teams. Sleeper
// uses the standard codes for all of them. Confirmed against MFL's actual
// TYPE=nflByeWeeks team list — every other team's code already matches.
const SLEEPER_TEAM_TO_MFL_BYE_KEY = {
  GB: 'GBP',
  JAX: 'JAC',
  KC: 'KCC',
  LV: 'LVR',
  NE: 'NEP',
  NO: 'NOS',
  SF: 'SFO',
  TB: 'TBB',
};

// Sleeper doesn't expose season-to-date fantasy points directly, but each
// week's matchups response includes players_points — every rostered
// player's score for that week, already computed under this league's own
// scoring settings. Summing those across every completed week gives the
// same "season points under this league's rules" that MFL/ESPN show,
// without needing to pull raw stats and reimplement scoring ourselves.
async function fetchSleeperSeasonPoints(league) {
  const state = await sleeperGet('/state/nfl');
  // Preseason: state.week is 0 and nothing has been played yet.
  const lastCompletedWeek = state.week > 0 ? state.week : 0;
  if (lastCompletedWeek === 0) return new Map();

  const weeklyMatchups = await Promise.all(
    Array.from({ length: lastCompletedWeek }, (_, i) => sleeperGet(`/league/${league.id}/matchups/${i + 1}`))
  );

  const totals = new Map();
  for (const matchups of weeklyMatchups) {
    for (const m of matchups || []) {
      for (const [playerId, points] of Object.entries(m.players_points || {})) {
        totals.set(playerId, (totals.get(playerId) || 0) + (Number(points) || 0));
      }
    }
  }
  return totals;
}

export async function fetchSleeperLeagueRoster(league, playerMap, byeWeeks) {
  const [leagueData, { names, rosters }, seasonPoints] = await Promise.all([
    sleeperGet(`/league/${league.id}`),
    sleeperTeamNames(league),
    fetchSleeperSeasonPoints(league).catch(() => new Map()),
  ]);

  const roster = rosters.find((r) => String(r.roster_id) === String(league.franchiseId));
  if (!roster) {
    throw new Error(`No roster ${league.franchiseId} found in Sleeper league ${league.id}`);
  }

  const taxiSet = new Set((roster.taxi || []).map(String));
  const reserveSet = new Set((roster.reserve || []).map(String));

  const players = (roster.players || [])
    .map((id) => {
      const info = playerMap.get(String(id)) || {};
      let status = 'ROSTER';
      if (reserveSet.has(String(id))) status = 'INJURED_RESERVE';
      else if (taxiSet.has(String(id))) status = 'TAXI_SQUAD';
      const byeKey = SLEEPER_TEAM_TO_MFL_BYE_KEY[info.team] || info.team;
      return {
        id: String(id),
        name: info.name || `Unknown Player (${id})`,
        position: info.position || '',
        team: info.team || 'FA',
        bye: byeWeeks?.get(byeKey) ?? null,
        pts: seasonPoints.has(String(id)) ? seasonPoints.get(String(id)) : null,
        status,
        injuryStatus: info.injuryStatus ?? null,
      };
    })
    .sort((a, b) => positionRank(a.position) - positionRank(b.position) || a.name.localeCompare(b.name));

  return {
    id: league.id,
    name: league.name,
    type: league.type,
    leagueName: leagueData.name || league.name,
    franchiseId: league.franchiseId,
    teamName: names.get(String(league.franchiseId)) || league.name,
    url: leagueUrl(league),
    players,
    // Free with the rosters we already have in hand — sleeperTeamNames
    // fetches every roster in the league, not just ours.
    rosteredNames: rosters.flatMap((r) =>
      (r.players || []).map((id) => playerMap.get(String(id))?.name).filter(Boolean)
    ),
    // The per-franchise view of the same rosters, for the power score — which
    // is why Sleeper's power refreshes every sync while MFL/ESPN's follow the
    // once-a-day roster read. Ids here are Sleeper's, which look exactly like
    // MFL ids (small numeric strings) and must never be joined as them; the
    // power score joins these by name (see computeLeaguePower's joinById).
    rosterFranchises: rosters.map((r) => ({
      franchiseId: String(r.roster_id),
      players: (r.players || [])
        .map((id) => ({ id: String(id), name: playerMap.get(String(id))?.name }))
        .filter((p) => p.name),
    })),
    // Sleeper also spells out the lineup slots on the league object — again
    // free, and consumed/deleted by fetch-rosters.mjs like lineupSlots on MFL.
    lineupSlots: slotsFromSleeperRosterPositions(leagueData.roster_positions),
    // The full lineup, kept in the snapshot (see sleeperStartingSlots).
    startingSlots: sleeperStartingSlots(leagueData.roster_positions),
    // Also free: it's a field on the league object fetched above. MFL needs
    // its own request for the same answer.
    draftInProgress: sleeperDraftInProgress(leagueData.status),
    updatedAt: new Date().toISOString(),
    error: null,
  };
}

export async function fetchSleeperStandings(league) {
  // The league object is read for division names only, so a failure there
  // costs the names, never the standings (see withDivisions' own comment).
  const [{ names, ownerById, rosters }, leagueObj] = await Promise.all([
    sleeperTeamNames(league),
    sleeperGet(`/league/${league.id}`).catch(() => null),
  ]);
  if (rosters.length === 0) {
    throw new Error('No standings data returned for this league');
  }

  return withDivisions(rosters
    .map((r) => {
      // Sleeper numbers divisions from 1; 0 or absent means none.
      const div = Number(r.settings?.division) || null;
      const pointsFor = Number(r.settings?.fpts ?? 0) + Number(r.settings?.fpts_decimal ?? 0) / 100;
      const pointsAgainst = Number(r.settings?.fpts_against ?? 0) + Number(r.settings?.fpts_against_decimal ?? 0) / 100;
      return {
        franchiseId: String(r.roster_id),
        teamName: names.get(String(r.roster_id)) || `Team ${r.roster_id}`,
        // Read the same way ESPN's/MFL's ownerName is (teamNameWithOwner in
        // myffl.html) — see sleeperTeamNames' own comment for why this is
        // display_name rather than a split first/last name.
        ownerName: ownerById.get(String(r.roster_id)) || null,
        wins: r.settings?.wins ?? 0,
        losses: r.settings?.losses ?? 0,
        ties: r.settings?.ties ?? 0,
        pointsFor: pointsFor.toFixed(2),
        pointsAgainst: pointsAgainst.toFixed(2),
        isMe: String(r.roster_id) === String(league.franchiseId),
        ...divisionFields(div && { id: div, name: leagueObj?.metadata?.[`division_${div}`] }),
      };
    })
    .sort((a, b) => b.wins - a.wins || Number(b.pointsFor) - Number(a.pointsFor)));
}

// Sums remaining game-clock seconds across a roster's own starters (Sleeper
// lists them explicitly in `starters`, unlike ESPN which needs a slot-id
// filter) via each player's NFL team from playerMap. A player missing from
// playerMap, on a bye, or whose team isn't in clockMap (the scoreboard
// simply not covering it) contributes 0 rather than throwing — same
// silently-graceful handling as espnTeamLiveStarters, for the same
// reason: this is an estimate, not worth crashing the card over one player.
//
// Also returns each starter's own name and remaining seconds — see
// espnTeamLiveStarters' comment for why name, not id, is what the
// remaining-points win-probability model joins Sleeper players against.
//
// Also carries what the Scoring tab's per-matchup detail drawer renders:
// `position`/`team` off the same playerMap entry the name comes from, and
// `points` — this player's own score so far this week, read from the
// `players_points` map that rides along on the very matchup response
// fetchSleeperScoring already fetched (hence `pointsById` here, passed in
// rather than fetched: it costs nothing extra). Read defensively, landing
// null when the map or the key is absent, so the drawer shows "--" rather
// than a confident 0.0 claiming the player played and scored nothing.
//
// Human labels for the Sleeper raw-stat keys behind the Scoring tab's
// stat-breakdown popover, restricted to keys this project can both name AND
// price: `fetchSleeperWeekStats` supplies the raw per-category count, and
// the league's own `scoring_settings` (same object fetchSleeperReceptionPoints
// already reads .rec off of) supplies the per-unit point value — a category
// present in one map but not the other contributes nothing and is dropped
// (see sleeperStatBreakdown). CONFIRMED via probe-live-scoring-players.yml
// RUN 2 (week 1, 2026): Brock Purdy's real /stats/nfl/regular/<season>/
// <week> entry carried pass_yd/pass_td/pass_int/pass_2pt/rush_yd/rush_2pt/
// rec/rec_yd/rec_td/fum_lost verbatim under these exact key names. Kicking
// and team-defense categories are deliberately absent — no live kicker or
// defense performance has been caught by the probe yet, and a wrong label
// there is worse than no popover at all.
const SLEEPER_STAT_LABELS = {
  pass_yd: 'Passing Yards',
  pass_td: 'Passing Touchdowns',
  pass_int: 'Interceptions Thrown',
  pass_2pt: 'Passing 2-Point Conversions',
  rush_yd: 'Rushing Yards',
  rush_td: 'Rushing Touchdowns',
  rush_2pt: 'Rushing 2-Point Conversions',
  rec: 'Receptions',
  rec_yd: 'Receiving Yards',
  rec_td: 'Receiving Touchdowns',
  rec_2pt: 'Receiving 2-Point Conversions',
  bonus_rec_te: 'Tight End Reception Bonus',
  fum_lost: 'Fumbles Lost',
};

// The breakdown behind a clicked Sleeper score: every labeled category this
// player actually recorded (a nonzero raw value) that this league's own
// rules actually price (a nonzero scoring_settings rate), largest point
// contribution first — same reading order as espnStatBreakdown. Returns []
// when either input is missing (a poll that skipped the weekly-stats fetch,
// or a league whose scoring_settings didn't load) rather than throwing —
// this is a display enrichment, never worth failing the score over.
function sleeperStatBreakdown(playerId, weeklyStats, scoringSettings) {
  const raw = weeklyStats?.[String(playerId)];
  if (!raw || !scoringSettings) return [];
  const rows = [];
  for (const [key, label] of Object.entries(SLEEPER_STAT_LABELS)) {
    const value = raw[key];
    const rate = scoringSettings[key];
    if (!value || !rate) continue;
    rows.push({ label, raw: value, points: Number(rate) * Number(value) });
  }
  rows.sort((a, b) => Math.abs(b.points) - Math.abs(a.points));
  return rows;
}

// Note Sleeper's `starters` array is slot-ORDERED (it lines up with the
// league's own roster_positions), which is the one place a real slot label
// would be free. It is deliberately not used: ESPN cannot supply the same
// thing without guessing at lineupSlotId values this project has never
// probed, and a drawer that labelled slots for one provider and positions
// for another would be two different cards wearing one name. Position is
// what all three agree on.
//
// One entry, shared by both the starters loop and the bench one below —
// same fields either way, only which half of the roster they're built for
// differs.
function sleeperRosterPlayerEntry(id, playerMap, clockMap, pointsById, weeklyStats, scoringSettings) {
  const info = playerMap.get(String(id));
  const points = pointsById?.[String(id)];
  return {
    name: info?.name || '',
    secondsRemaining: clockMap.get(info?.team) ?? 0,
    position: info?.position ?? null,
    team: info?.team ?? null,
    injuryStatus: info?.injuryStatus ?? null,
    points: points == null ? null : Number(points),
    stats: sleeperStatBreakdown(id, weeklyStats, scoringSettings),
  };
}

// rosterIds is Sleeper's own `players` field on the matchup entry — the
// franchise's FULL roster for the week, riding along on the exact same
// `/matchups/<week>` read fetchSleeperScoring already makes for
// `players_points` (see that field's own comment). Bench, for the Scoring
// tab's nested "Show bench" drawer (appendBenchDetail in myffl.html), is
// simply whichever of those ids isn't also in `starters` — no second
// request, unlike loadSleeperPlayerMap/fetchSleeperWeekStats, which really
// are separate global fetches.
function sleeperTeamLiveStarters(starterIds, rosterIds, playerMap, clockMap, pointsById, weeklyStats, scoringSettings) {
  let seconds = 0;
  const players = [];
  for (const id of starterIds || []) {
    const entry = sleeperRosterPlayerEntry(id, playerMap, clockMap, pointsById, weeklyStats, scoringSettings);
    seconds += entry.secondsRemaining;
    players.push(entry);
  }

  const starterSet = new Set((starterIds || []).map(String));
  const bench = (rosterIds || [])
    .filter((id) => !starterSet.has(String(id)))
    .map((id) => sleeperRosterPlayerEntry(id, playerMap, clockMap, pointsById, weeklyStats, scoringSettings));

  return { minutesRemaining: Math.round(seconds / 60), players, bench };
}

// The public per-player weekly raw-stat endpoint behind the Sleeper half of
// the stat-breakdown popover — confirmed live via probe-live-scoring-
// players.yml RUN 2 (GET /stats/nfl/regular/<season>/<week> -> 200, keyed by
// player id, categories named exactly as SLEEPER_STAT_LABELS expects).
// League-independent (every Sleeper league in a poll shares one response for
// the same week), same role as loadSleeperPlayerMap — fetch once, pass to
// every fetchSleeperScoring call rather than refetching per league.
export async function fetchSleeperWeekStats(season, week) {
  return sleeperGet(`/stats/nfl/regular/${season}/${week}`);
}

// clockMap and playerMap are both optional — pass a pre-fetched clockMap
// (from fetchNflGameClocks, shared across every ESPN/Sleeper league in one
// poll/sync) and playerMap (from loadSleeperPlayerMap, already loaded once
// per sync wherever a Sleeper league exists) to skip re-fetching either.
// projectPlayer is also optional — see attachWinProbabilities' own comment.
// weeklyStats is also optional (from fetchSleeperWeekStats, shared the same
// way as clockMap/playerMap) — omitted, the stat-breakdown popover simply
// has nothing to show for this league's players, same graceful-absence
// posture as a missing projectPlayer.
// Sleeper's starters carry `name`, not an id — see espnTeamLiveStarters'
// comment for why.
//
// `week` here is Sleeper's OWN "current" flag (resolveNflWeek off
// /state/nfl), same category of provider-owned signal as ESPN's
// currentPeriod — see fetchEspnScoring's own comment for the full history:
// trusted blind until 2026-09-24, when probe-espn-sleeper-past-period.yml
// confirmed live that `/matchups/{week}` still answers for a week after
// `/state/nfl` has ticked past it, with real final `points`/
// `starters_points`/`players_points` (2,629.7 summed points across a real
// league's week 2, read the same day state.week already read 3) — so
// Sleeper gets the same `pastRolloverCutoff` treatment ESPN does, for the
// same reason (no caching needed; each poll just asks for `week - 1`
// instead of "current" while the cutoff hasn't passed yet).
//
// `pastRolloverCutoff` is the caller's answer to "is it safe to show the
// new week yet" — see isPastWeeklyRolloverCutoff's own comment for the rule
// (a fixed Wednesday-7-PM-Central-Time cutoff). Computed once per poll and
// shared across every ESPN/Sleeper league, never fetched here. Defaults to
// true so a caller that hasn't been updated is unaffected.
export async function fetchSleeperScoring(league, clockMap, playerMap, projectPlayer, weeklyStats, pastRolloverCutoff = true) {
  const [state, { names, ownerById }, clocks, players, leagueData] = await Promise.all([
    sleeperGet('/state/nfl'),
    sleeperTeamNames(league),
    clockMap ? Promise.resolve(clockMap) : fetchNflGameClocks(),
    playerMap ? Promise.resolve(playerMap) : loadSleeperPlayerMap(),
    sleeperGet(`/league/${league.id}`),
  ]);
  const currentWeek = resolveNflWeek(state);
  if (!currentWeek) {
    throw new Error('No live scoring available yet');
  }
  const holdPrevious = pastRolloverCutoff === false && currentWeek > 1;
  const week = holdPrevious ? currentWeek - 1 : currentWeek;

  const rawMatchups = await sleeperGet(`/league/${league.id}/matchups/${week}`);
  if (!rawMatchups || rawMatchups.length === 0) {
    throw new Error('No live scoring available yet');
  }

  // A held previous week is over — every game is final, so, same as
  // fetchEspnScoring's held branch, an EMPTY clock map (rather than this
  // poll's real one, which only ever carries THIS week's games) makes every
  // player's secondsRemaining resolve to 0, which reads as "matchup
  // complete" through the exact same styling a genuinely finished current
  // week already gets. `m.points` (Sleeper's own team total) needs no
  // equivalent swap — unlike ESPN's totalPointsLive, it was already
  // confirmed live to carry the real final number for a held week.
  const scoringSettings = leagueData?.scoring_settings || null;
  const teams = rawMatchups.map((m) => {
    const live = sleeperTeamLiveStarters(m.starters, m.players, players, holdPrevious ? new Map() : clocks, m.players_points, weeklyStats, scoringSettings);
    return {
      franchiseId: String(m.roster_id),
      teamName: names.get(String(m.roster_id)) || `Team ${m.roster_id}`,
      ownerName: ownerById.get(String(m.roster_id)) || null,
      score: m.points ?? 0,
      minutesRemaining: live.minutesRemaining,
      isMe: String(m.roster_id) === String(league.franchiseId),
      players: live.players,
      bench: live.bench,
    };
  });

  // Sleeper pairs opponents by a shared matchup_id — group by it rather than
  // assuming exactly two rosters share each id, since a missing id (a bye,
  // in a league with an odd team count) has to stand alone rather than get
  // lumped in with every other unpaired roster under the same `null`/`undefined` key.
  const groups = new Map();
  let byeCounter = 0;
  for (const m of rawMatchups) {
    const key = m.matchup_id != null ? `m${m.matchup_id}` : `bye${byeCounter++}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(String(m.roster_id));
  }
  const matchups = [...groups.values()].map((teamIds) => ({ teamIds }));

  attachWinProbabilities(teams, matchups, projectPlayer);

  const sortedTeams = teams
    .sort((a, b) => b.score - a.score)
    .map((t) => ({ ...t, score: t.score.toFixed(2) }));

  return { week, teams: sortedTeams, matchups };
}

// Read-only: which of the franchise's players are currently set as
// starters. Unlike fetchMflLineup, this is never paired with a submit
// function — Sleeper's public API has no lineup-write endpoint (confirmed
// against their own docs: "This is a read only API. At this time, there's
// no write API access."), so myffl.html only ever renders this for
// display, never with a Save/Submit control. Same week-resolution as
// fetchSleeperScoring (display_week covers preseason, before state.week
// ticks past 0) — falling back further to week 1 when even display_week
// is still unset, same known-limitation tradeoff fetchMflLineup already
// makes for MFL. Confirmed necessary in practice: SFB16 runs its own Week
// 1 during the NFL preseason, ahead of Sleeper's global state ticking
// over at all, so without this fallback its lineup never resolves even
// once a manager has actually set one. Pilot feature: only called for
// leagues flagged lineupPilot in config/leagues.json.
export async function fetchSleeperLineup(league) {
  const state = await sleeperGet('/state/nfl');
  const week = state.week > 0 ? state.week : (state.display_week || 1);

  const matchups = await sleeperGet(`/league/${league.id}/matchups/${week}`);
  const mine = (matchups || []).find((m) => String(m.roster_id) === String(league.franchiseId));
  if (!mine) {
    throw new Error(`No matchup data for roster ${league.franchiseId} in week ${week}`);
  }

  // Sleeper represents an empty starting slot as the literal string "0",
  // not an omitted entry — filter those out along with any other falsy id.
  const starterIds = (mine.starters || []).filter((id) => id && id !== '0').map(String);
  return { week: String(week), starterIds };
}
