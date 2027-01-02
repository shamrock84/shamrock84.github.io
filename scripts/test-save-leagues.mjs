#!/usr/bin/env node
// Unit tests for the validation and serialisation behind the Admin tab
// (api/save-leagues.js). Pure functions, no network and no secrets, so unlike
// the other scripts in here this runs anywhere — including in CI on every PR.
//
// Worth testing properly: this is the one write path in the project that skips
// pull requests entirely and commits straight to main. config/leagues.json
// feeds the 4-hour sync, live scoring, and lineup submission alike, so a bad
// write breaks all three at once and the only symptom is data quietly going
// stale. These functions are the only thing standing in the way.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { validate, validateQuickLinks, mergeLeague, mergeLink, serialize, isStaleBase, withLeagueLinksEntry } from '../api/save-leagues.js';

let failures = 0;
function check(name, pass, detail = '') {
  if (pass) {
    console.log(`  ok    ${name}`);
  } else {
    console.log(`  FAIL  ${name}${detail ? ` — ${detail}` : ''}`);
    failures++;
  }
}

// A minimal league that passes, so each case below varies exactly one thing.
const base = () => ({ id: '123', franchiseId: '0001', name: 'Test', type: 'draftonly' });
const withField = (k, v) => [{ ...base(), [k]: v }];

// ---- validate: the happy path is the real config ----
const CONFIG_PATH = fileURLToPath(new URL('../config/leagues.json', import.meta.url));
const real = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
check('the live config validates', validate(real.leagues).length === 0, JSON.stringify(validate(real.leagues)));

// ---- validate: rejections ----
check('rejects a non-array', validate('nope').length === 1);
check('rejects an empty list', validate([]).length === 1);
check('rejects a missing id', validate(withField('id', '')).length > 0);
check('rejects a non-text name', validate(withField('name', { oops: 1 })).length > 0);
check('rejects an unknown type', validate(withField('type', 'keeper')).length > 0);
check('rejects an unknown provider', validate(withField('provider', 'yahoo')).length > 0);
check('rejects the retired bestball type', validate(withField('type', 'bestball')).length > 0);
check('rejects an unknown ranking type', validate(withField('rankingType', 'VIBES')).length > 0);
check('rejects an unknown scoring format', validate(withField('scoring', 'TE-PREMIUM')).length > 0);
// The season pin goes straight into a provider URL path, and a bad one doesn't
// fail loudly — the league just quietly stops updating.
check('rejects a non-numeric season', validate(withField('season', 'next')).length > 0);
check('rejects a two-digit season', validate(withField('season', '27')).length > 0);
check('rejects a fractional season', validate(withField('season', '2027.5')).length > 0);
check('allows a four-digit season', validate(withField('season', '2027')).length === 0,
  JSON.stringify(validate(withField('season', '2027'))));
check('allows a blank season (follow the rollover)', validate(withField('season', '')).length === 0);
// Same range-check as season, same reasoning: a typo here doesn't fail
// loudly, it quietly hides or shows years nobody asked for.
check('rejects a non-numeric startYear', validate(withField('startYear', 'a while ago')).length > 0);
check('rejects a two-digit startYear', validate(withField('startYear', '23')).length > 0);
check('rejects a fractional startYear', validate(withField('startYear', '2023.5')).length > 0);
check('allows a four-digit startYear', validate(withField('startYear', '2023')).length === 0,
  JSON.stringify(validate(withField('startYear', '2023'))));
check('allows a blank startYear (this league\'s whole history is yours)', validate(withField('startYear', '')).length === 0);
check('rejects a non-boolean lineup flag', validate(withField('lineupPilot', 'yes')).length > 0);
check('rejects tags that are not a list', validate(withField('tags', 'Superflex')).length > 0);
check('rejects a rules link with no scheme', validate(withField('rulesUrl', 'docs.google.com/x')).length > 0);
// nickname — free text shown in the header's quick-link toolbar instead of
// the full league name.
check('rejects a non-text nickname', validate(withField('nickname', { oops: 1 })).length > 0);
check('allows a blank nickname', validate(withField('nickname', '')).length === 0);
check('allows a short nickname', validate(withField('nickname', 'MNMx')).length === 0);
// style — the toolbar entry's visual treatment, shared with quickLinks below.
check('rejects an unknown toolbar style', validate(withField('style', 'silver')).length > 0);
check('allows a blank toolbar style (plain)', validate(withField('style', '')).length === 0);
check('allows a gold toolbar style', validate(withField('style', 'gold')).length === 0);
check('allows a purple toolbar style', validate(withField('style', 'purple')).length === 0);
// visibility — who sees the toolbar entry; blank means always.
check('rejects an unknown toolbar visibility', validate(withField('visibility', 'sometimes')).length > 0);
check('allows blank, never and loggedin toolbar visibility', ['', 'never', 'loggedin'].every((v) => validate(withField('visibility', v)).length === 0));
check('mergeLeague keeps visibility and drops blank', mergeLeague({ id: '1', visibility: 'never' }).visibility === 'never' && !('visibility' in mergeLeague({ id: '1', visibility: '' })));
check('rejects a quick link with an unknown visibility',
  validateQuickLinks([{ url: 'https://example.com', nickname: 'Example', visibility: 'x' }]).length > 0);
check('mergeLink keeps visibility', mergeLink({ url: 'https://example.com', nickname: 'E', visibility: 'loggedin' }).visibility === 'loggedin');
// displayName — free text overriding the live-synced name everywhere on the
// page (leagueDisplayName), not just the toolbar the way nickname is.
check('rejects a non-text displayName', validate(withField('displayName', { oops: 1 })).length > 0);
check('allows a blank displayName', validate(withField('displayName', '')).length === 0);
check('allows a trimmed-down displayName', validate(withField('displayName', '#SFB16 - Cloud (FF 7)')).length === 0);
// The contract-length summary is addressed with this, and a malformed one fails
// silently: the mailto still opens, it just reaches nobody.
check('rejects a commissioner contact with no @ and no scheme', validate(withField('commishContact', 'not-an-email')).length > 0);
check('rejects a commissioner contact with no domain dot', validate(withField('commishContact', 'a@b')).length > 0);
check('rejects a commissioner contact with a space', validate(withField('commishContact', 'a b@c.com')).length > 0);
check('allows a normal commissioner email', validate(withField('commishContact', 'commish@example.com')).length === 0,
  JSON.stringify(validate(withField('commishContact', 'commish@example.com'))));
// A URL is the alternative to an email — for a commissioner who'd rather not
// be emailed for this at all.
check('allows an https commissioner contact link', validate(withField('commishContact', 'https://discord.gg/abc123')).length === 0,
  JSON.stringify(validate(withField('commishContact', 'https://discord.gg/abc123'))));
check('allows an http commissioner contact link', validate(withField('commishContact', 'http://example.com/contact')).length === 0);
check('rejects a commissioner contact link with no scheme', validate(withField('commishContact', 'discord.gg/abc123')).length > 0);
// slack:// deep links straight to a DM are a legitimate contact too — see
// slack://channel?team=TEAM_ID&id=USER_ID in the schema note.
check('allows a slack commissioner contact link', validate(withField('commishContact', 'slack://channel?team=T12345678&id=U12345678')).length === 0,
  JSON.stringify(validate(withField('commishContact', 'slack://channel?team=T12345678&id=U12345678'))));
check('allows a blank commissioner contact', validate(withField('commishContact', '')).length === 0);

// Dynasty-only in the Admin tab (cut planning is gated to that type), but
// validated on shape rather than on type — the same convention commishContact
// above follows, so a league that changes type doesn't have a hand-set number
// silently discarded. A whole number of players, never a dollar amount and
// never a year: 2023 in this box is the mistake the upper bound exists to
// catch, since the field sits two rows from Start Year on the same form.
check('rejects a non-numeric roster limit', validate(withField('rosterLimit', 'twenty three')).length > 0);
check('rejects a fractional roster limit', validate(withField('rosterLimit', '22.5')).length > 0);
check('rejects a zero roster limit', validate(withField('rosterLimit', 0)).length > 0);
check('rejects a negative roster limit', validate(withField('rosterLimit', -5)).length > 0);
check('rejects a year typed into the roster limit', validate(withField('rosterLimit', '2023')).length > 0);
check('allows a normal roster limit', validate(withField('rosterLimit', 23)).length === 0,
  JSON.stringify(validate(withField('rosterLimit', 23))));
check('allows a roster limit typed as text by the Admin tab',
  validate(withField('rosterLimit', '23')).length === 0,
  JSON.stringify(validate(withField('rosterLimit', '23'))));
check('allows a blank roster limit', validate(withField('rosterLimit', '')).length === 0);
// irSalaryPercent: share of an IR salary counted against the cap. Validated
// on shape, not type. 0 is a real answer (IR is free) and must survive both
// validation and mergeLeague, which drops blanks.
check('allows a normal IR salary percent', validate(withField('irSalaryPercent', 50)).length === 0);
check('allows an IR salary percent typed as text', validate(withField('irSalaryPercent', '50')).length === 0);
check('allows an IR salary percent of 0', validate(withField('irSalaryPercent', 0)).length === 0);
check('allows a fractional IR salary percent', validate(withField('irSalaryPercent', '37.5')).length === 0);
check('allows a blank IR salary percent', validate(withField('irSalaryPercent', '')).length === 0);
check('rejects a negative IR salary percent', validate(withField('irSalaryPercent', -1)).length > 0);
check('rejects an IR salary percent over 100', validate(withField('irSalaryPercent', 101)).length > 0);
check('rejects a non-numeric IR salary percent', validate(withField('irSalaryPercent', 'half')).length > 0);
check('stores an IR salary percent as a number', mergeLeague({ ...base(), irSalaryPercent: '50' }).irSalaryPercent === 50);
check('keeps an IR salary percent of 0', mergeLeague({ ...base(), irSalaryPercent: '0' }).irSalaryPercent === 0);
check('drops a blank IR salary percent', !('irSalaryPercent' in mergeLeague({ ...base(), irSalaryPercent: '' })));
// Not a type error, matching commishContact's own case just below: the tab
// hides the field off-type, it doesn't reject the value.
check('allows a roster limit on a non-dynasty league',
  validate([{ ...base(), type: 'redraft', rosterLimit: 23 }]).length === 0);
// Deliberately not tied to type: switching a league away from Salary Cap and
// back must not silently discard the contact.
check('allows a commissioner contact on a non-salarycap league',
  validate([{ ...base(), type: 'redraft', commishContact: 'c@example.com' }]).length === 0);
check('rejects a non-object row', validate([null]).length > 0);
// Feeds the History tab's Finances card. Zero is a real, deliberate answer
// (a league that pays $0 for a spot) and must validate like any amount —
// only negative numbers and non-numeric text are rejected.
check('rejects negative dues', validate(withField('dues', -50)).length > 0);
check('rejects non-numeric dues', validate(withField('dues', 'fifty')).length > 0);
check('allows a blank dues field', validate(withField('dues', '')).length === 0);
check('allows a zero dues field', validate(withField('dues', 0)).length === 0,
  JSON.stringify(validate(withField('dues', 0))));
check('rejects a negative payout', validate(withField('payout2', -1)).length > 0);
check('rejects a non-numeric payout', validate(withField('payout1', 'lots')).length > 0);
check('allows a zero payout', validate(withField('payout3', 0)).length === 0);
check('allows all three payouts blank', validate([base()]).length === 0);
// Weekly/season high-score payouts are a second, independent pair — not
// tied to a finish's rank the way payout1/2/3 are — but validate the same:
// a non-negative dollar amount, or blank.
check('rejects a negative weekly-high payout', validate(withField('payoutWeeklyHigh', -1)).length > 0);
check('rejects a non-numeric season-high payout', validate(withField('payoutSeasonHigh', 'lots')).length > 0);
check('allows a zero weekly-high payout', validate(withField('payoutWeeklyHigh', 0)).length === 0);
check('allows both high-score payouts blank', validate([base()]).length === 0);
// Division winner payout — independent of Finish (best regular-season
// record, not necessarily the eventual bracket winner), same non-negative
// dollar-amount-or-blank validation as every other payout field.
check('rejects a negative division-winner payout', validate(withField('payoutDivisionWinner', -1)).length > 0);
check('rejects a non-numeric division-winner payout', validate(withField('payoutDivisionWinner', 'lots')).length > 0);
check('allows a zero division-winner payout', validate(withField('payoutDivisionWinner', 0)).length === 0);
check('allows a blank division-winner payout', validate([base()]).length === 0);
// historyLeagueIds — a manual escape hatch for a broken/missing MFL
// history.league[] chain (see fetch-rosters.mjs's
// applyHistoryLeagueIdOverrides and config/leagues.json's own _readme
// entry). No Admin tab field for it; validated here so a malformed
// hand-edit fails loudly instead of quietly corrupting a sync.
check('allows a league with no historyLeagueIds', validate([base()]).length === 0);
check('allows a valid historyLeagueIds map',
  validate(withField('historyLeagueIds', { '2010': '34034', '2015': '39564' })).length === 0,
  JSON.stringify(validate(withField('historyLeagueIds', { '2010': '34034', '2015': '39564' }))));
check('rejects a historyLeagueIds that is an array', validate(withField('historyLeagueIds', ['34034'])).length > 0);
check('rejects a historyLeagueIds that is a string', validate(withField('historyLeagueIds', 'nope')).length > 0);
check('rejects a historyLeagueIds key that is not a four-digit year',
  validate(withField('historyLeagueIds', { '15': '39564' })).length > 0);
check('rejects a historyLeagueIds value that is blank',
  validate(withField('historyLeagueIds', { '2015': '' })).length > 0);

// The whole reason the endpoint checks this: every lookup in the codebase is
// leagues.find((l) => l.id === id), so a duplicate shadows rather than errors.
const dupes = validate([base(), { ...base(), name: 'Other' }]);
check('rejects duplicate ids', dupes.length === 1 && dupes[0].includes('123'), JSON.stringify(dupes));

// ---- validateQuickLinks: the happy path is the real config ----
check('the live config\'s quickLinks validates', validateQuickLinks(real.quickLinks).length === 0,
  JSON.stringify(validateQuickLinks(real.quickLinks)));
check('an omitted quickLinks is valid (no extra links configured)', validateQuickLinks(undefined).length === 0);
check('an empty quickLinks list is valid', validateQuickLinks([]).length === 0);
check('a valid quick link is valid',
  validateQuickLinks([{ url: 'https://example.com', nickname: 'Example' }]).length === 0,
  JSON.stringify(validateQuickLinks([{ url: 'https://example.com', nickname: 'Example' }])));
check('the League Links block validates with no url or nickname', validateQuickLinks([{ type: 'leagues' }]).length === 0);
check('a second League Links block is refused', validateQuickLinks([{ type: 'leagues' }, { type: 'leagues' }]).length === 1);
check('the live config carries the League Links block once', (real.quickLinks || []).filter((l) => l.type === 'leagues').length === 1);
check('mergeLink keeps only the type of the League Links block', JSON.stringify(mergeLink({ type: 'leagues', url: 'x', style: 'gold' })) === '{"type":"leagues"}');
check('a missing League Links block is restored at the front', JSON.stringify(withLeagueLinksEntry([{ url: 'https://a.com', nickname: 'A' }])[0]) === '{"type":"leagues"}');
check('an existing League Links position is kept', withLeagueLinksEntry([{ url: 'https://a.com', nickname: 'A' }, { type: 'leagues' }])[1].type === 'leagues');
check('rejects a quickLinks that is not a list', validateQuickLinks('nope').length === 1);
check('rejects a non-object quick link entry', validateQuickLinks([null]).length > 0);
check('rejects a quick link missing a nickname',
  validateQuickLinks([{ url: 'https://example.com' }]).length > 0);
check('rejects a quick link missing a url', validateQuickLinks([{ nickname: 'Example' }]).length > 0);
check('rejects a quick link whose url has no scheme',
  validateQuickLinks([{ url: 'example.com', nickname: 'Example' }]).length > 0);
check('allows an http quick link', validateQuickLinks([{ url: 'http://example.com', nickname: 'Example' }]).length === 0);
// style — same plain/gold/purple vocabulary a league's own toolbar entry uses.
check('rejects a quick link with an unknown style',
  validateQuickLinks([{ url: 'https://example.com', nickname: 'Example', style: 'silver' }]).length > 0);
check('allows a quick link with no style (plain)',
  validateQuickLinks([{ url: 'https://example.com', nickname: 'Example' }]).length === 0);
check('allows a gold quick link style',
  validateQuickLinks([{ url: 'https://example.com', nickname: 'Example', style: 'gold' }]).length === 0);
check('allows a purple quick link style',
  validateQuickLinks([{ url: 'https://example.com', nickname: 'Example', style: 'purple' }]).length === 0);

// group — links sharing a name fold into one dropdown pill.
check('allows a quick link group',
  validateQuickLinks([{ url: 'https://example.com', nickname: 'Example', group: 'Tools' }]).length === 0);
check('rejects a non-text quick link group',
  validateQuickLinks([{ url: 'https://example.com', nickname: 'Example', group: 5 }]).length > 0);

// ---- mergeLink ----
const mergedLink = mergeLink({ url: '  https://example.com  ', nickname: '  Example  ' });
check('trims a quick link url', mergedLink.url === 'https://example.com', JSON.stringify(mergedLink));
check('trims a quick link nickname', mergedLink.nickname === 'Example', JSON.stringify(mergedLink));
check('key order is stable for a quick link', Object.keys(mergedLink).join() === 'url,nickname');
check('drops a blank quick link style', !('style' in mergedLink));
check('keeps a quick link style', mergeLink({ url: 'https://example.com', nickname: 'Example', style: 'gold' }).style === 'gold');
check('trims and keeps a quick link group', mergeLink({ url: 'https://example.com', nickname: 'Example', group: '  Tools ' }).group === 'Tools');
check('drops a blank quick link group', !('group' in mergeLink({ url: 'https://example.com', nickname: 'Example', group: '  ' })));
check('preserves unknown fields on a quick link',
  mergeLink({ url: 'https://example.com', nickname: 'Example', someFutureField: 1 }).someFutureField === 1);

// ---- validate: things that must be allowed ----
// Regression: an empty team ID used to be rejected, which made it impossible to
// add a league before looking up your own franchise id inside it.
check('allows a blank team id', validate(withField('franchiseId', '')).length === 0,
  JSON.stringify(validate(withField('franchiseId', ''))));
check('allows an omitted team id', validate([{ id: '1', name: 'x', type: 'redraft' }]).length === 0);
check('allows omitted optional fields', validate([base()]).length === 0);
// The Admin tab no longer sets a name — it shows the live one from the last
// sync — so a league added there arrives with none until its first sync.
check('allows a blank name', validate(withField('name', '')).length === 0,
  JSON.stringify(validate(withField('name', ''))));
check('allows an omitted name', validate([{ id: '1', type: 'redraft' }]).length === 0,
  JSON.stringify(validate([{ id: '1', type: 'redraft' }])));
check('error messages fall back to the row number when unnamed',
  validate([{ id: '1', type: 'bogus' }])[0].includes('Row 1'));
check('error messages name the league', validate([{ ...base(), type: 'bogus' }])[0].includes('Test'));

// ---- mergeLeague ----
const merged = mergeLeague({ ...base(), franchiseId: '', tags: [], lineupPilot: false, rulesUrl: '' });
check('drops a blank team id', !('franchiseId' in merged), JSON.stringify(merged));
check('drops empty tags', !('tags' in merged));
check('drops lineupPilot when off', !('lineupPilot' in merged));
check('drops a blank rules link', !('rulesUrl' in merged));
// The file is public; contacts go to the private store (test-commish-contacts.mjs).
check('never writes a commissioner contact to the config', !('commishContact' in mergeLeague({ ...base(), commishContact: 'c@example.com' })));
// Stored unquoted, like the payouts and unlike season/startYear — cutsNeededFor
// subtracts it from a roster count. The Admin tab's text input hands it over as
// a string, so this is the conversion that keeps the three leagues that already
// carried it as JSON numbers from being rewritten as strings on the first save.
check('stores a roster limit as a number', mergeLeague({ ...base(), rosterLimit: '23' }).rosterLimit === 23);
check('drops a blank roster limit', !('rosterLimit' in mergeLeague({ ...base(), rosterLimit: '' })));
// The key this field had before it applied to every league type: a save from
// a page loaded before the rename must not lose the number.
check('reads the retired cutdownRosterSize key', mergeLeague({ ...base(), cutdownRosterSize: 22 }).rosterLimit === 22);
check('never writes the retired cutdownRosterSize key', !('cutdownRosterSize' in mergeLeague({ ...base(), cutdownRosterSize: 22 })));
check('rosterLimit wins over the retired key', mergeLeague({ ...base(), rosterLimit: 23, cutdownRosterSize: 22 }).rosterLimit === 23);
check('a cleared rosterLimit is not resurrected from the retired key', !('rosterLimit' in mergeLeague({ ...base(), rosterLimit: '', cutdownRosterSize: 22 })));
check('allows an IR eligibility list', validate(withField('irEligibility', ['IR', 'OUT'])).length === 0);
check('rejects an unknown IR eligibility code', validate(withField('irEligibility', ['IR', 'SUSPENDED'])).length > 0);
check('rejects IR eligibility that is not a list', validate(withField('irEligibility', 'IR')).length > 0);
check('stores IR eligibility in canonical order', JSON.stringify(mergeLeague({ ...base(), irEligibility: ['QUESTIONABLE', 'IR'] }).irEligibility) === '["IR","QUESTIONABLE"]');
check('drops an empty IR eligibility list', !('irEligibility' in mergeLeague({ ...base(), irEligibility: [] })));
check('drops a blank nickname', !('nickname' in mergeLeague({ ...base(), nickname: '' })));
check('trims a nickname', mergeLeague({ ...base(), nickname: '  MNMx  ' }).nickname === 'MNMx');
check('drops a blank toolbar style', !('style' in mergeLeague({ ...base(), style: '' })));
check('keeps a toolbar style', mergeLeague({ ...base(), style: 'purple' }).style === 'purple');
check('drops a blank displayName', !('displayName' in mergeLeague({ ...base(), displayName: '' })));
check('trims a displayName', mergeLeague({ ...base(), displayName: '  #SFB16 - Cloud (FF 7)  ' }).displayName === '#SFB16 - Cloud (FF 7)');
check('drops a blank season', !('season' in mergeLeague({ ...base(), season: '' })));
check('keeps a season pin as a string', mergeLeague({ ...base(), season: 2027 }).season === '2027');
check('drops a blank startYear', !('startYear' in mergeLeague({ ...base(), startYear: '' })));
check('keeps a startYear as a string', mergeLeague({ ...base(), startYear: 2023 }).startYear === '2023');
check('keeps the required fields', merged.id === '123' && merged.name === 'Test' && merged.type === 'draftonly');
// Retired keys are stripped rather than carried through by the unknown-field
// passthrough — otherwise a removed field would live in the config forever.
check('strips the retired format key',
  !('format' in mergeLeague({ ...base(), format: 'auction' })),
  JSON.stringify(mergeLeague({ ...base(), format: 'auction' })));
check('strips the retired commishEmail key',
  !('commishEmail' in mergeLeague({ ...base(), commishEmail: 'c@example.com' })),
  JSON.stringify(mergeLeague({ ...base(), commishEmail: 'c@example.com' })));
check('still preserves genuinely unknown keys alongside retired ones',
  mergeLeague({ ...base(), format: 'auction', somethingNew: 1 }).somethingNew === 1);
check('drops a blank name', !('name' in mergeLeague({ id: '1', type: 'redraft', name: '' })));
// Regression: String(undefined) is the string "undefined", which would have
// written a league literally named undefined into the config.
check('drops an omitted name rather than stringifying it',
  !('name' in mergeLeague({ id: '1', type: 'redraft' })),
  JSON.stringify(mergeLeague({ id: '1', type: 'redraft' })));
check('trims whitespace', mergeLeague({ ...base(), name: '  Padded  ' }).name === 'Padded');
check('keeps lineupPilot when on', mergeLeague({ ...base(), lineupPilot: true }).lineupPilot === true);
check('key order is stable', Object.keys(mergeLeague(base())).join() === 'id,franchiseId,name,type');
// Stored as real JSON numbers, not quoted strings like season — these feed
// arithmetic (won - dues) rather than being compared as an identifier.
check('stores dues as a number', mergeLeague({ ...base(), dues: '100' }).dues === 100,
  JSON.stringify(mergeLeague({ ...base(), dues: '100' })));
check('stores a payout as a number', mergeLeague({ ...base(), payout1: '500' }).payout1 === 500);
check('stores a weekly-high payout as a number', mergeLeague({ ...base(), payoutWeeklyHigh: '25' }).payoutWeeklyHigh === 25);
check('drops a blank season-high payout', !('payoutSeasonHigh' in mergeLeague({ ...base(), payoutSeasonHigh: '' })));
check('stores a division-winner payout as a number', mergeLeague({ ...base(), payoutDivisionWinner: '75' }).payoutDivisionWinner === 75);
check('drops a blank division-winner payout', !('payoutDivisionWinner' in mergeLeague({ ...base(), payoutDivisionWinner: '' })));
check('drops a blank dues field', !('dues' in mergeLeague({ ...base(), dues: '' })));
check('drops blank payout fields', !('payout1' in mergeLeague({ ...base(), payout1: '' })));
// Zero is a real, deliberate answer and must survive — not be dropped the
// way put()'s empty-string/null/undefined check drops a genuinely blank field.
check('keeps a zero dues value rather than dropping it',
  mergeLeague({ ...base(), dues: 0 }).dues === 0,
  JSON.stringify(mergeLeague({ ...base(), dues: 0 })));
check('keeps a zero payout value rather than dropping it',
  mergeLeague({ ...base(), payout3: 0 }).payout3 === 0);

// The Admin tab only renders the fields it knows about. Without this, any field
// added to the config later would be wiped the first time someone pressed Save.
const preserved = mergeLeague({ ...base(), someFutureField: { nested: true } });
check('preserves unknown fields', JSON.stringify(preserved.someFutureField) === '{"nested":true}', JSON.stringify(preserved));

// ---- serialize ----
const out = serialize(real._readme, real.leagues.map(mergeLeague), (real.quickLinks || []).map(mergeLink));
const reparsed = JSON.parse(out);
check('output is valid JSON', Array.isArray(reparsed.leagues));
check('round-trips every league', reparsed.leagues.length === real.leagues.length);
check('preserves the _readme notes', JSON.stringify(reparsed._readme) === JSON.stringify(real._readme));
check('round-trip is lossless', JSON.stringify(reparsed.leagues) === JSON.stringify(real.leagues.map(mergeLeague)));
check('round-trips quickLinks', Array.isArray(reparsed.quickLinks) && reparsed.quickLinks.length === (real.quickLinks || []).length);
// One line per league keeps a one-league edit to a one-line diff, which is what
// makes an Admin-tab commit reviewable at a glance in the repo history.
const leagueLines = out.split('\n').filter((l) => l.trim().startsWith('{ "id"'));
check('one line per league', leagueLines.length === real.leagues.length, `got ${leagueLines.length}`);
check('ends with a newline', out.endsWith('\n'));

// The property that makes Admin-tab commits readable: saving without editing
// anything rewrites the file byte-for-byte identically, so the only diff a real
// save produces is the change itself rather than whole-file whitespace churn.
const onDisk = await readFile(CONFIG_PATH, 'utf8');
// Bar one thing: a commissioner contact still in the file is moved to the
// private store by the next save (test-commish-contacts.mjs).
check('an unedited save is a byte-for-byte no-op', out === onDisk.replace(/, "commishContact": "[^"]*"/g, ''),
  out === onDisk ? '' : 'serialize() no longer matches the file\'s hand-written spacing');
check('array spacing matches the existing style', serialize(undefined, [{ tags: ['a', 'b'] }]).includes('["a", "b"]'));
check('handles a config with no _readme', JSON.parse(serialize(undefined, [mergeLeague(base())])).leagues.length === 1);
check('defaults quickLinks to an empty array when omitted',
  JSON.parse(serialize(undefined, [mergeLeague(base())])).quickLinks.length === 0);
check('serializes a quick link one per line', serialize(undefined, [], [mergeLink({ url: 'https://example.com', nickname: 'Example' })])
  .includes('{ "url": "https://example.com", "nickname": "Example" }'));

// --- Stale-base check: a save made from an out-of-date copy is refused ---
// The page sends the git blob sha of the config bytes it loaded; the server
// compares it with the file's current sha. Absent or malformed means "not
// told" and must never block a save (older cached pages send nothing).
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
check('stale base: a different sha is stale', isStaleBase(SHA_A, SHA_B) === true);
check('stale base: the same sha is current', isStaleBase(SHA_A, SHA_A) === false);
check('stale base: no sha sent is never stale', isStaleBase(undefined, SHA_B) === false && isStaleBase(null, SHA_B) === false);
check('stale base: a malformed sha is never stale', isStaleBase('abc', SHA_B) === false && isStaleBase(42, SHA_B) === false);

// --- The page's gitBlobSha must be git's own object id ---
// Lifted from myffl.html and run as-is, then checked against git's id for an
// empty file and against `git hash-object` on the real config. If these ever
// disagree, every Admin save would be refused as stale.
{
  const pageSource = await readFile(fileURLToPath(new URL('../myffl.html', import.meta.url)), 'utf8');
  const fnSource = pageSource.match(/async function gitBlobSha\(bytes\) \{[\s\S]*?\n\t\t\}/)?.[0];
  check('gitBlobSha: found in myffl.html', Boolean(fnSource));
  if (fnSource) {
    const gitBlobSha = new Function(`${fnSource}; return gitBlobSha;`)();
    check('gitBlobSha: empty file is git\'s well-known empty-blob id',
      (await gitBlobSha(new Uint8Array())) === 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
    const configPath = fileURLToPath(new URL('../config/leagues.json', import.meta.url));
    const bytes = new Uint8Array(await readFile(configPath));
    const expected = execFileSync('git', ['hash-object', configPath], { encoding: 'utf8' }).trim();
    check('gitBlobSha: matches git hash-object on config/leagues.json', (await gitBlobSha(bytes)) === expected);
  }
}

console.log(failures === 0 ? '\nAll save-leagues checks passed.' : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
