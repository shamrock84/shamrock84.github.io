// Vercel serverless function: writes config/leagues.json back to the repo on
// behalf of the Admin tab in myffl.html, so leagues can be added, edited, and
// removed from the page instead of by hand-editing the file.
//
// Requires a valid Bearer token from api/login.js — same stateless token the
// lineup editor uses, so the shared site password is only ever typed once.
//
// Needs GITHUB_CONTENTS_TOKEN (a fine-grained PAT scoped to this repo with
// Contents: Read and write) as a Vercel project environment variable. That is
// deliberately NOT the same token as trigger-sync.js's GITHUB_DISPATCH_TOKEN:
// trigger-sync only needs to start a workflow, so it should stay unable to
// rewrite repository files no matter what (least privilege, even now that
// it is login-gated too).
//
// Everything here is validated server-side before a single byte is committed.
// This path skips pull requests entirely, so the syntax-check workflow never
// sees it — and config/leagues.json feeds the 4-hour sync, live-scoring, and
// submit-lineup alike. A malformed write would break all three at once, with
// the only symptom being data quietly going stale.

import { verifyToken } from './_lib/auth.mjs';
import { applyCors } from './_lib/cors.mjs';
import { storeGet, storeSet } from './_lib/store.mjs';
import { resolveStore } from './plans.js';

// Commissioner contacts ({ leagueId: email or link }) live here, in the Upstash
// store, and never in the repo: config/leagues.json and data/rosters.json are
// both public, and these are other people's addresses. GET returns them (login
// required); a save sends `commishContacts` with only the entries that changed,
// '' meaning cleared, so a stale tab or a failed read can't wipe the rest.
// A commishContact still sitting on a league, in the committed file or sent by
// a page cached from before the move, is adopted into the store by the same
// save that strips it from the file (RETIRED_KEYS).
const CONTACTS_KEY = 'myffl:commish-contacts';
const MAX_CONTACTS = 200;
const MAX_CONTACT_LENGTH = 300;

const OWNER = 'shamrock84';
const REPO = 'shamrock84.github.io';
const PATH = 'config/leagues.json';
const BRANCH = 'main';

const LEAGUE_TYPES = new Set(['dynasty', 'salarycap', 'draftonly', 'redraft']);
const PROVIDERS = new Set(['mfl', 'espn', 'sleeper']);
// A toolbar entry's visual treatment — shared between a league's own entry
// and a quickLinks entry (see config/leagues.json's own _readme entry for
// 'style'). 'plain' is not itself a valid value here: it's what an unset
// field means, the same convention rankingType/scoring already use.
const QUICKLINK_STYLES = new Set(['gold', 'purple']);
// Who sees a toolbar entry. Unset means always; 'never' hides it for everyone
// (logged in too), 'loggedin' hides it from logged-out visitors. Shared by a
// league's entry and a quickLinks entry, like the style field above.
const QUICKLINK_VISIBILITIES = new Set(['never', 'loggedin']);

// Retired fields. Anything listed here is stripped on save rather than being
// carried through by mergeLeague's unknown-key passthrough, which is what keeps
// a removed field from living forever in the config.
//   format — 'auction' always agreed with type 'salarycap', which now drives
//            the salary/contract UI on its own; 'dynasty' was never read.
//   commishEmail — renamed to commishContact, which accepts a URL as well as
//                  an email address (for a commissioner who'd rather not be
//                  emailed at all).
//   commishContact — moved to the private store (CONTACTS_KEY above). Listing
//                  it here is what keeps an address out of the public repo.
//   cutdownRosterSize — renamed to rosterLimit, which every league type now
//                  carries. mergeLeague reads the old key when the new one is
//                  absent, so a save from a page loaded before the rename
//                  keeps the number instead of dropping it.
const RETIRED_KEYS = new Set(['format', 'commishEmail', 'commishContact', 'cutdownRosterSize']);
// The injury designations MFL's league settings offer for "Player Must Be
// Classified As ... Before Being Deactivated" (the IR rule). MFL's API doesn't
// expose that setting (probe-mfl-ir-eligibility.mjs), so it is set by hand.
// Stored as a list in this order, which is also the order the Admin tab
// shows them in.
const IR_ELIGIBILITY = ['IR', 'OUT', 'DOUBTFUL', 'QUESTIONABLE'];
const RANKING_TYPES = new Set(['DYNASTY', 'DRAFT', 'ROS', 'WEEKLY', 'ADP']);
const SCORING_FORMATS = new Set(['PPR', 'HALF', 'STD']);

// Written back in this order so a change to one league shows up as a one-line
// diff rather than a reshuffle. Anything not listed here is preserved and
// appended after — see mergeLeague below for why that matters.
const KEY_ORDER = [
  'id', 'franchiseId', 'name', 'displayName', 'type', 'provider',
  'tags', 'lineupPilot', 'rankingType', 'scoring', 'season', 'startYear', 'rulesUrl',
  'rosterLimit', 'irEligibility', 'irSalaryPercent',
  'nickname', 'style', 'visibility',
  'dues', 'payout1', 'payout2', 'payout3', 'payoutDivisionWinner', 'payoutWeeklyHigh', 'payoutSeasonHigh',
];

// The Finances card's placement payout fields, in the order the Admin tab
// labels them. Flat rather than a rank->amount table because every league
// here is assumed to pay exactly the top 3 — see leagueFinancesSummary in
// myffl.html, which reads these same three field names.
const PAYOUT_FIELDS = [['payout1', '1st place payout'], ['payout2', '2nd place payout'], ['payout3', '3rd place payout']];

// A third, independent payout — not tied to final placement at all (a team
// can have the league's best regular-season record and still lose the
// bracket final), so kept out of PAYOUT_FIELDS. leagueFinancesSummary adds
// it into Won for a year when league.franchiseId matches that year's
// league.results[].divisionWinnerFranchiseId — stamped by the SAME
// placement backfill that fills rank/total/guessed (mflDivisionWinner/
// espnDivisionWinner in scripts/lib/history.mjs, no separate pass or extra
// request), so unlike SCORING_PAYOUT_FIELDS below it's expected to be
// populated as soon as a year's Finish is, not lag behind it.
const DIVISION_PAYOUT_FIELDS = [['payoutDivisionWinner', 'division winner payout']];

// A second, independent pair of payouts — not tied to a finish's rank at
// all, so kept out of PAYOUT_FIELDS rather than folded in. leagueFinancesSummary
// adds these into Won for a year when league.franchiseId matches that
// year's league.results[].scoring.weeklyHigh/seasonHigh (see
// backfillLeagueScoringRecords in fetch-rosters.mjs for how that field is
// populated — a separate, on-demand backfill, so it's expected to be absent
// on most years for a while after this shipped).
const SCORING_PAYOUT_FIELDS = [
  ['payoutWeeklyHigh', 'weekly high score payout'],
  ['payoutSeasonHigh', 'season high score payout'],
];

// quickLinks entries: a top-level array of extra header-toolbar links, a
// sibling of leagues rather than a field on one — see config/leagues.json's
// own _readme entry for the schema and why both fields are required (unlike
// a league's own nickname, there's no live name for a plain external link
// to fall back to).
// `group` is free text: every link sharing one (case-insensitively) folds into
// a single dropdown pill in the toolbar, labelled with that name.
const LINK_KEY_ORDER = ['url', 'nickname', 'style', 'visibility', 'group'];

// The one permanent, non-editable quickLinks entry: `{ "type": "leagues" }`
// marks where the league links sit in the toolbar as a single solid block, so
// ordinary links can be placed before or after it. It carries no url,
// nickname or style. Exactly one is kept: validateQuickLinks refuses a
// second, and withLeagueLinksEntry puts a missing one back at the front (the
// position every config had before the entry existed).
const LEAGUE_LINKS_TYPE = 'leagues';
function isLeagueLinksEntry(link) {
  return !!link && typeof link === 'object' && link.type === LEAGUE_LINKS_TYPE;
}
function withLeagueLinksEntry(links) {
  const list = Array.isArray(links) ? links : [];
  return list.some(isLeagueLinksEntry) ? list : [{ type: LEAGUE_LINKS_TYPE }, ...list];
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

// Dues and each payout are the same shape: a non-negative dollar amount, or
// blank to mean "not entered yet." Zero is a legitimate, deliberate answer
// (a league that pays $0 for a spot still has a real number there) and must
// validate the same as any other amount — this only rejects negative values
// and non-numeric text.
function isValidMoneyField(v) {
  if (v == null || v === '') return true;
  return Number.isFinite(Number(v)) && Number(v) >= 0;
}

// Exported for the unit test in scripts/test-save-leagues.mjs. Vercel only ever
// invokes the default export, so extra named exports cost nothing at runtime.
export { validate, validateQuickLinks, mergeLeague, mergeLink, serialize, isStaleBase, withLeagueLinksEntry, validateContacts, mergeContacts, CONTACTS_KEY };

// Returns an array of human-readable problems — empty means valid. Phrased for
// someone reading them in a browser, not a stack trace.
function validate(leagues) {
  const errors = [];
  if (!Array.isArray(leagues)) return ['Expected a list of leagues.'];
  if (leagues.length === 0) return ['At least one league is required.'];

  leagues.forEach((league, i) => {
    const where = `Row ${i + 1}`;
    if (!league || typeof league !== 'object' || Array.isArray(league)) {
      errors.push(`${where}: not a league entry.`);
      return;
    }
    const label = isNonEmptyString(league.name) ? `${where} (${league.name.trim()})` : where;

    if (!isNonEmptyString(league.id)) errors.push(`${label}: league ID is required.`);
    // Optional. The Admin tab stopped setting it once the name shown there
    // came from the live sync instead, and it was only ever a fallback for
    // when the provider can't be reached. Still has to be text if present,
    // so a hand-edited config can't put an object here.
    if (league.name != null && typeof league.name !== 'string') {
      errors.push(`${label}: name must be text.`);
    }
    if (!LEAGUE_TYPES.has(league.type)) {
      errors.push(`${label}: type must be one of ${[...LEAGUE_TYPES].join(', ')}.`);
    }
    // franchiseId may be blank or absent — fetch-rosters.mjs treats that as
    // "not configured yet" and renders the league with an explanatory error
    // rather than failing. That's a legitimate half-set-up state: you often add
    // a league before you've looked up your own team ID within it, so an empty
    // string has to pass here, not just an omitted key.
    if (league.franchiseId != null && typeof league.franchiseId !== 'string') {
      errors.push(`${label}: team ID must be text, or left blank.`);
    }
    if (league.provider != null && !PROVIDERS.has(league.provider)) {
      errors.push(`${label}: provider must be one of ${[...PROVIDERS].join(', ')}, or left blank for MFL.`);
    }
    if (league.rankingType != null && !RANKING_TYPES.has(league.rankingType)) {
      errors.push(`${label}: rankings must be one of ${[...RANKING_TYPES].join(', ')}, or left blank.`);
    }
    if (league.scoring != null && !SCORING_FORMATS.has(league.scoring)) {
      errors.push(`${label}: scoring must be one of ${[...SCORING_FORMATS].join(', ')}, or left blank.`);
    }
    // Pins the league to one season instead of letting the sync follow its
    // rollover. Range-checked rather than free-form: this value goes straight
    // into a provider URL path, and a typo here doesn't fail loudly — it just
    // makes the league quietly stop updating.
    if (league.season != null && league.season !== '') {
      const year = Number(league.season);
      if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        errors.push(`${label}: season must be a four-digit year, or left blank to follow the league's own rollover.`);
      }
    }
    // A floor on how far back this league's history is this manager's own —
    // see yearsNeedingHistoryBackfill in fetch-rosters.mjs and
    // isBeforeStartYear in myffl.html for how it's used. Same range-check
    // as season, for the same reason: a typo here doesn't fail loudly, it
    // just quietly hides or shows years nobody asked for.
    if (league.startYear != null && league.startYear !== '') {
      const year = Number(league.startYear);
      if (!Number.isInteger(year) || year < 2000 || year > 2100) {
        errors.push(`${label}: start year must be a four-digit year, or left blank if this league's whole history is yours.`);
      }
    }
    // A manual escape hatch for when MFL's own history.league[] chain is
    // broken or missing for a season (see historyLeagueIds in
    // fetch-rosters.mjs's applyHistoryLeagueIdOverrides and this file's own
    // _readme entry) — a year -> league-id map, hand-provided once a manager
    // has tracked the real id down. There's deliberately no Admin tab field
    // for this: it's rare enough, and specific enough per-league, that a
    // form wouldn't earn its keep — hand-editing config/leagues.json is the
    // only way in, same as this endpoint's own unknown-key passthrough
    // already assumes for fields the tab doesn't know about. Still
    // validated here like every other field, so a malformed hand-edit fails
    // loudly instead of quietly corrupting a sync.
    if (league.historyLeagueIds != null) {
      const overrides = league.historyLeagueIds;
      if (typeof overrides !== 'object' || Array.isArray(overrides)) {
        errors.push(`${label}: historyLeagueIds must be an object mapping year to league ID.`);
      } else {
        for (const [year, id] of Object.entries(overrides)) {
          const y = Number(year);
          if (!Number.isInteger(y) || y < 2000 || y > 2100) {
            errors.push(`${label}: historyLeagueIds key "${year}" must be a four-digit year.`);
          }
          if (!isNonEmptyString(id)) {
            errors.push(`${label}: historyLeagueIds["${year}"] must be a non-empty league ID.`);
          }
        }
      }
    }
    if (league.lineupPilot != null && typeof league.lineupPilot !== 'boolean') {
      errors.push(`${label}: lineup editor setting must be on or off.`);
    }
    if (league.tags != null) {
      if (!Array.isArray(league.tags) || !league.tags.every(isNonEmptyString)) {
        errors.push(`${label}: tags must be a list of words.`);
      }
    }
    // Only salary-cap leagues use this (it's who/where the contract-length
    // summary is sent), but the check is on shape rather than on type: a
    // league that changes type shouldn't have its contact silently discarded,
    // and the Admin tab already hides the field where it doesn't apply.
    // Either an email address (mailto:, pre-filled with the plan) or a link
    // (opened as-is) is valid — a URL is how a commissioner who doesn't want
    // to be emailed for this can still be reached. slack:// is accepted
    // alongside http(s):// for exactly that case — a deep link straight to
    // a DM (slack://channel?team=TEAM_ID&id=USER_ID), which Slack's own docs
    // confirm is the real scheme; there is no separate slack://user form.
    if (league.commishContact != null && league.commishContact !== '') {
      if (!isContact(league.commishContact)) errors.push(`${label}: ${CONTACT_RULE}`);
    }
    if (league.rulesUrl != null && league.rulesUrl !== '') {
      if (!isNonEmptyString(league.rulesUrl) || !/^https?:\/\//i.test(league.rulesUrl)) {
        errors.push(`${label}: rules link must start with http:// or https://.`);
      }
    }
    // Every league type (the Admin tab offers it everywhere; cut planning, the
    // one consumer that is Dynasty-only — see cutsNeededFor in myffl.html —
    // gates itself), checked on shape rather than on type
    // for the same reason commishContact above is: a league that changes type
    // shouldn't have a hand-set number silently discarded, and the Admin tab
    // already hides the field where it can't apply. A roster size, not a
    // dollar amount, so isValidMoneyField isn't the right check — this has to
    // be a whole number of players. The upper bound is loose on purpose: it's
    // there to catch a year typed into the wrong box (2023), not to have an
    // opinion about how deep a dynasty roster may be.
    if (league.rosterLimit != null && league.rosterLimit !== '') {
      const size = Number(league.rosterLimit);
      if (!Number.isInteger(size) || size < 1 || size > 100) {
        errors.push(`${label}: roster limit must be a whole number of players, or left blank.`);
      }
    }
    // Which injury designations let a player be moved to IR. A list of known
    // codes; absent or empty means "not recorded", not "nobody qualifies".
    if (league.irEligibility != null) {
      if (!Array.isArray(league.irEligibility) || !league.irEligibility.every((c) => IR_ELIGIBILITY.includes(c))) {
        errors.push(`${label}: IR eligibility must be a list drawn from ${IR_ELIGIBILITY.join(', ')}.`);
      }
    }
    // Salary-cap leagues only (what share of an IR player's salary counts
    // against the cap — see capSummaryNumbers in myffl.html), checked on shape
    // rather than type like rosterLimit above. 0 is a real answer (IR is
    // free) and must pass; 50 vs 0.5 is the mistake the bounds can't catch, so
    // the Admin tab's label says percent.
    if (league.irSalaryPercent != null && league.irSalaryPercent !== '') {
      const pct = typeof league.irSalaryPercent === 'string' ? Number(league.irSalaryPercent.trim()) : league.irSalaryPercent;
      if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) {
        errors.push(`${label}: IR salary percent must be a number from 0 to 100, or left blank.`);
      }
    }
    // Free text shown everywhere a league is named on the page in place of
    // the live-synced name — see leagueDisplayName in myffl.html. No format
    // to enforce beyond "it's text", same as name/nickname.
    if (league.displayName != null && typeof league.displayName !== 'string') {
      errors.push(`${label}: display name must be text.`);
    }
    // Free text shown in the header's quick-link toolbar in place of the full
    // league name — no format to enforce beyond "it's text", same as name.
    if (league.nickname != null && typeof league.nickname !== 'string') {
      errors.push(`${label}: nickname must be text.`);
    }
    // The toolbar entry's visual treatment — see QUICKLINK_STYLES above.
    // Blank/unset means plain, same convention as rankingType/scoring.
    if (league.style != null && league.style !== '' && !QUICKLINK_STYLES.has(league.style)) {
      errors.push(`${label}: toolbar style must be gold, purple, or left blank for plain.`);
    }
    if (league.visibility != null && league.visibility !== '' && !QUICKLINK_VISIBILITIES.has(league.visibility)) {
      errors.push(`${label}: toolbar visibility must be never, loggedin, or left blank for always.`);
    }
    // Feeds the History tab's Finances card. All six are optional and
    // independent — a league can have dues entered with no payouts yet, or
    // vice versa; the card renders whatever's known and dashes the rest.
    if (!isValidMoneyField(league.dues)) {
      errors.push(`${label}: dues must be a non-negative dollar amount, or left blank.`);
    }
    for (const [key, fieldLabel] of [...PAYOUT_FIELDS, ...DIVISION_PAYOUT_FIELDS, ...SCORING_PAYOUT_FIELDS]) {
      if (!isValidMoneyField(league[key])) {
        errors.push(`${label}: ${fieldLabel} must be a non-negative dollar amount, or left blank.`);
      }
    }
  });

  // Every lookup in this codebase is leagues.find((l) => l.id === id), so a
  // duplicate id doesn't error anywhere — it silently shadows the later league.
  const ids = leagues.filter((l) => l && isNonEmptyString(l.id)).map((l) => l.id.trim());
  const dupes = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
  if (dupes.length) errors.push(`Duplicate league ID(s): ${dupes.join(', ')}. Each league needs its own.`);

  return errors;
}

// quickLinks is optional at the top level — an omitted or empty array is a
// config with no extra links, not an error. Unlike a league's own nickname
// (which falls back to the live league name), a plain external link has
// nothing to fall back to, so both fields are required here.
function validateQuickLinks(links) {
  if (links == null) return [];
  const errors = [];
  if (!Array.isArray(links)) return ['Quick links: expected a list.'];

  let leagueBlocks = 0;
  links.forEach((link, i) => {
    const where = `Quick link ${i + 1}`;
    if (!link || typeof link !== 'object' || Array.isArray(link)) {
      errors.push(`${where}: not a valid entry.`);
      return;
    }
    if (isLeagueLinksEntry(link)) {
      leagueBlocks++;
      if (leagueBlocks > 1) errors.push(`${where}: the League Links block can appear only once.`);
      return;
    }
    if (!isNonEmptyString(link.nickname)) errors.push(`${where}: nickname is required.`);
    if (!isNonEmptyString(link.url) || !/^https?:\/\//i.test(link.url)) {
      errors.push(`${where}: link must start with http:// or https://.`);
    }
    // Same style vocabulary as a league's own toolbar entry — see
    // QUICKLINK_STYLES above. Blank/unset means plain.
    if (link.style != null && link.style !== '' && !QUICKLINK_STYLES.has(link.style)) {
      errors.push(`${where}: style must be gold, purple, or left blank for plain.`);
    }
    if (link.visibility != null && link.visibility !== '' && !QUICKLINK_VISIBILITIES.has(link.visibility)) {
      errors.push(`${where}: visibility must be never, loggedin, or left blank for always.`);
    }
    if (link.group != null && typeof link.group !== 'string') {
      errors.push(`${where}: group must be text.`);
    }
  });

  return errors;
}

const CONTACT_RULE = 'commissioner contact must be an email address or a link starting with http://, https://, or slack://.';

function isContact(value) {
  const contact = isNonEmptyString(value) ? value.trim() : '';
  if (!contact || contact.length > MAX_CONTACT_LENGTH) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) || /^(https?|slack):\/\//i.test(contact);
}

// `changes` is the page's { leagueId: contact } diff; absent means none.
// Takes the leagues too so an error can name the league rather than its id.
function validateContacts(changes, leagues) {
  if (changes === undefined) return [];
  if (changes === null || typeof changes !== 'object' || Array.isArray(changes)) return ['commishContacts must be an object.'];
  const entries = Object.entries(changes);
  if (entries.length > MAX_CONTACTS) return [`commishContacts has more than ${MAX_CONTACTS} entries.`];
  const nameOf = (id) => (Array.isArray(leagues) ? leagues : []).find((l) => String(l?.id).trim() === id)?.name || id;
  return entries.filter(([, v]) => v !== '' && !isContact(v)).map(([id]) => `${nameOf(id)}: ${CONTACT_RULE}`);
}

// The contacts document after a save. Later sources win: what the committed
// file still carries fills gaps only, then a pre-move page's leagues, then the
// explicit changes.
function mergeContacts(stored, { fileLeagues = [], leagues = [], changes = {} } = {}) {
  const next = new Map(Object.entries(stored || {}));
  const held = (list) => (list || []).filter((l) => l && isContact(l.commishContact)).map((l) => [String(l.id).trim(), l.commishContact.trim()]);
  for (const [id, contact] of held(fileLeagues)) if (!next.has(id)) next.set(id, contact);
  for (const [id, contact] of held(leagues)) next.set(id, contact);
  for (const [id, value] of Object.entries(changes)) {
    if (value === '') next.delete(id);
    else next.set(id, value.trim());
  }
  return Object.fromEntries(next);
}

// Drops blank optional fields, trims strings, and — importantly — carries
// through any key this endpoint doesn't know about. The Admin tab only renders
// the fields in KEY_ORDER, so without this a field added to the config later
// would be silently erased the first time someone pressed Save.
//
// out is prototype-less rather than a plain {}: the unknown-key passthrough
// below assigns with out[k] = v where k comes straight from the request body,
// and on a normal object a key of "__proto__" wouldn't create an own property
// at all — it would hit Object.prototype's setter and repoint out's
// prototype. Object.create(null) has no such setter, so that key lands as an
// ordinary own property like any other, which is what serialize/formatLeague
// (both plain Object.entries/JSON.stringify calls) already expect.
function mergeLeague(league) {
  const out = Object.create(null);
  const put = (k, v) => { if (v !== undefined && v !== null && v !== '') out[k] = v; };
  // Stored as a real JSON number (not a quoted string like season) — these
  // are arithmetic inputs to leagueFinancesSummary's won - dues, not an
  // identifier compared against a provider's own string season.
  const putMoney = (k, v) => {
    if (v == null || v === '') return;
    const n = Number(v);
    if (Number.isFinite(n)) out[k] = n;
  };
  // Same "store it unquoted" treatment for a count rather than an amount —
  // validate() has already rejected anything that isn't a whole number, so
  // this only has to drop the blank case.
  const putNumber = (k, v) => {
    if (v == null || v === '') return;
    const n = Number(v);
    if (Number.isInteger(n)) out[k] = n;
  };

  put('id', String(league.id).trim());
  put('franchiseId', league.franchiseId == null ? '' : String(league.franchiseId).trim());
  put('name', league.name == null ? '' : String(league.name).trim());
  put('displayName', league.displayName == null ? '' : String(league.displayName).trim());
  put('type', league.type);
  put('provider', league.provider);
  if (Array.isArray(league.tags) && league.tags.length) out.tags = league.tags.map((t) => t.trim());
  if (league.lineupPilot === true) out.lineupPilot = true;
  put('rankingType', league.rankingType);
  put('scoring', league.scoring);
  put('season', league.season == null ? '' : String(league.season).trim());
  put('startYear', league.startYear == null ? '' : String(league.startYear).trim());
  put('rulesUrl', league.rulesUrl);
  // A real JSON number like the payouts below, not a quoted string like
  // season: it's arithmetic (rosterCount - rosterLimit in cutsNeededFor),
  // and it is already stored unquoted in the three leagues that carried it
  // before this tab knew the field existed — reaching it through mergeLeague's
  // unknown-key passthrough would have turned those into strings the first
  // time anyone pressed Save.
  putNumber('rosterLimit', league.rosterLimit ?? league.cutdownRosterSize);
  // Kept in the canonical order whatever order the request listed them in, so
  // ticking boxes in a different sequence is never a diff.
  if (Array.isArray(league.irEligibility)) {
    const codes = IR_ELIGIBILITY.filter((c) => league.irEligibility.includes(c));
    if (codes.length) out.irEligibility = codes;
  }
  // A real number, and 0 survives (putMoney only drops blank/null): IR that
  // costs nothing is a legitimate setting, distinct from blank, which means
  // the page's default.
  putMoney('irSalaryPercent', league.irSalaryPercent);
  put('nickname', league.nickname == null ? '' : String(league.nickname).trim());
  put('style', league.style);
  put('visibility', league.visibility);
  putMoney('dues', league.dues);
  putMoney('payout1', league.payout1);
  putMoney('payout2', league.payout2);
  putMoney('payout3', league.payout3);
  putMoney('payoutDivisionWinner', league.payoutDivisionWinner);
  putMoney('payoutWeeklyHigh', league.payoutWeeklyHigh);
  putMoney('payoutSeasonHigh', league.payoutSeasonHigh);

  for (const [k, v] of Object.entries(league)) {
    if (!KEY_ORDER.includes(k) && !RETIRED_KEYS.has(k) && v !== undefined) out[k] = v;
  }
  return out;
}

// Same shape as mergeLeague, much smaller schema: a quick link is just a url
// and a nickname, both required (validateQuickLinks already rejected a save
// missing either), so there's no dropped-if-blank logic to mirror here. Still
// passes through unknown keys the same way, for the same reason — a field
// added to this schema later shouldn't be erased by an Admin-tab save that
// predates it knowing about that field.
function mergeLink(link) {
  const out = Object.create(null);
  if (isLeagueLinksEntry(link)) {
    out.type = LEAGUE_LINKS_TYPE;
    return out;
  }
  out.url = String(link.url).trim();
  out.nickname = String(link.nickname).trim();
  if (link.style != null && link.style !== '') out.style = link.style;
  if (link.visibility != null && link.visibility !== '') out.visibility = link.visibility;
  const group = link.group == null ? '' : String(link.group).trim();
  if (group) out.group = group;
  for (const [k, v] of Object.entries(link)) {
    if (!LINK_KEY_ORDER.includes(k) && v !== undefined) out[k] = v;
  }
  return out;
}

// Matches the file's existing hand-written spacing exactly — `{ "a": 1, "b": 2 }`
// and `["x", "y"]`, not JSON.stringify's compact form. Without this, the first
// save would reformat all 18 lines and bury the one real change in whitespace
// churn; with it, saving an unchanged config is a genuine no-op.
function formatValue(value) {
  if (Array.isArray(value)) return `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
  // A plain object (currently only historyLeagueIds) — same spaced-out
  // convention formatEntry itself uses for a whole league or link
  // (`{ "a": 1 }`, not JSON.stringify's cramped `{"a":1}`), so a hand-edit
  // written in that readable style round-trips through a save byte-for-byte.
  if (value !== null && typeof value === 'object') {
    const pairs = Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${formatValue(v)}`);
    return `{ ${pairs.join(', ')} }`;
  }
  return JSON.stringify(value);
}

// One line per entry — shared by leagues and quickLinks, since both are
// flat objects serialized the same spaced-out way.
function formatEntry(entry) {
  const pairs = Object.entries(entry).map(([k, v]) => `${JSON.stringify(k)}: ${formatValue(v)}`);
  return `{ ${pairs.join(', ')} }`;
}

// Hand-rolled rather than JSON.stringify(obj, null, 2) so each league/link stays
// on one line, matching how the file is already written. That keeps a one-league
// edit to a one-line diff, which is the difference between being able to eyeball
// what the Admin tab did and having to read a 200-line reshuffle.
function serialize(readme, leagues, quickLinks = []) {
  const lines = ['{'];
  if (readme !== undefined) {
    lines.push('  "_readme": [');
    const entries = Array.isArray(readme) ? readme : [readme];
    entries.forEach((entry, i) => {
      lines.push(`    ${JSON.stringify(entry)}${i === entries.length - 1 ? '' : ','}`);
    });
    lines.push('  ],');
  }
  lines.push('  "leagues": [');
  leagues.forEach((league, i) => {
    lines.push(`    ${formatEntry(league)}${i === leagues.length - 1 ? '' : ','}`);
  });
  lines.push('  ],');
  lines.push('  "quickLinks": [');
  quickLinks.forEach((link, i) => {
    lines.push(`    ${formatEntry(link)}${i === quickLinks.length - 1 ? '' : ','}`);
  });
  lines.push('  ]');
  lines.push('}');
  return lines.join('\n') + '\n';
}

async function githubGet(token) {
  const res = await fetch(
    `https://api.github.com/repos/${OWNER}/${REPO}/contents/${PATH}?ref=${BRANCH}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    }
  );
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Couldn't read the current config (GitHub returned ${res.status}): ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  const text = Buffer.from(json.content, 'base64').toString('utf8');
  return { sha: json.sha, text, parsed: JSON.parse(text) };
}

// True when the page told us which version it loaded and that is no longer
// the current one. A missing or malformed baseSha is "not told", never stale.
function isStaleBase(baseSha, currentSha) {
  if (typeof baseSha !== 'string' || !/^[0-9a-f]{40}$/.test(baseSha)) return false;
  return baseSha !== currentSha;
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
  const noStore = { error: 'No store is configured on this deployment (see resolveStore in api/plans.js), so commissioner contacts are unavailable.' };
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    if (!store) {
      res.status(500).json(noStore);
      return;
    }
    try {
      res.status(200).json({ contacts: (await storeGet(store, CONTACTS_KEY)) || {} });
    } catch (err) {
      res.status(502).json({ error: `Couldn't read the commissioner contacts: ${err.message}` });
    }
    return;
  }

  const token = process.env.GITHUB_CONTENTS_TOKEN;
  if (!token) {
    res.status(500).json({
      error: 'GITHUB_CONTENTS_TOKEN is not configured on this deployment. Add a fine-grained token with Contents: Read and write in the Vercel project settings.',
    });
    return;
  }

  const { leagues, quickLinks, baseSha, commishContacts } = req.body || {};
  const errors = [...validate(leagues), ...validateQuickLinks(quickLinks), ...validateContacts(commishContacts, leagues)];
  if (errors.length) {
    res.status(400).json({ error: 'Nothing was saved — please fix these first:', details: errors });
    return;
  }

  try {
    // Re-read immediately before writing: the sha doubles as the concurrency
    // check, and _readme is taken from the file rather than the browser so the
    // schema notes can never be edited or dropped from the Admin tab.
    const { sha, text, parsed } = await githubGet(token);
    // That re-read only protects the instant between this GET and the PUT
    // below. The window that matters is the one since the browser LOADED the
    // config: a save made from a stale copy — another device, or a reload
    // while Pages is still publishing the previous save — would otherwise
    // overwrite the newer file wholesale and silently undo it. So the page
    // sends the git blob sha of the exact bytes it loaded (gitBlobSha in
    // myffl.html), and a mismatch is refused.
    // Absent (an older cached page, or a browser without crypto.subtle) it
    // falls back to the old behaviour rather than blocking the save.
    if (isStaleBase(baseSha, sha)) {
      res.status(409).json({
        error: 'The league config changed since this page loaded it (another save, possibly still publishing). Nothing was saved — reload in a few minutes and make your change again.',
      });
      return;
    }
    const content = serialize(parsed._readme, leagues.map(mergeLeague), withLeagueLinksEntry(quickLinks).map(mergeLink));

    // Contacts are stored BEFORE the commit: that commit is what removes them
    // from the file, so a store failure must stop it or the address is lost.
    // Skipped when there is nothing to store, so a store outage only ever
    // blocks a save that touches a contact.
    const touchesContacts = Object.keys(commishContacts || {}).length > 0
      || [...(parsed.leagues || []), ...leagues].some((l) => l && l.commishContact);
    if (touchesContacts) {
      if (!store) {
        res.status(500).json(noStore);
        return;
      }
      const stored = (await storeGet(store, CONTACTS_KEY)) || {};
      await storeSet(store, CONTACTS_KEY, mergeContacts(stored, { fileLeagues: parsed.leagues, leagues, changes: commishContacts }));
    }

    // A contact-only edit leaves the file as it was; committing it anyway
    // would be an empty commit and a pointless Pages deploy.
    if (content === text) {
      res.status(200).json({ ok: true, count: leagues.length, commit: null, sha });
      return;
    }

    const putRes = await fetch(
      `https://api.github.com/repos/${OWNER}/${REPO}/contents/${PATH}`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: `Update league config (${leagues.length} leagues) from the Admin tab`,
          content: Buffer.from(content, 'utf8').toString('base64'),
          sha,
          branch: BRANCH,
        }),
      }
    );

    if (putRes.status === 409) {
      res.status(409).json({
        error: 'The config changed while you were editing. Reload the page and make your change again.',
      });
      return;
    }
    if (!putRes.ok) {
      const body = await putRes.text();
      throw new Error(`GitHub returned ${putRes.status}: ${body.slice(0, 300)}`);
    }

    const saved = await putRes.json();
    // The new file's blob sha, so the page can keep saving from this session
    // without a reload tripping the stale-base check above.
    res.status(200).json({ ok: true, count: leagues.length, commit: saved.commit?.sha || null, sha: saved.content?.sha || null });
  } catch (err) {
    res.status(502).json({ error: `Failed to save: ${err.message}` });
  }
}
