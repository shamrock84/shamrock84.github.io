// Fish logged by the fishermen themselves during a trip (fish.html's My Catch
// card): validation and the rules shared by api/fam.js (`?resource=fishcatches`)
// and test-fish-catches.mjs.
//
// One hash per trip, `fish:catches:<tripId>`, one field per FISH, never a
// running total:
//   <event id> → { name: 'Gary', day: 0, kept: true, at: 1798380000000 }
//   <event id> → { void: true }        (undone)
// The phone makes the id when the button is tapped. That is what makes a bad
// signal safe: a fish is written with HSETNX, so a tap re-sent because the
// answer never arrived is stored once, and four phones never read-modify-write
// a shared number. An undo overwrites the field with a tombstone rather than
// deleting it, so a late re-send of the fish can't bring it back.
//
// Kept apart from the trip log (`fish:trips`, fishtrips.mjs) on purpose: that
// document is replaced whole by the Trips card's Save, which would erase any
// fish logged since the editor opened. The two meet only on the page
// (mergeLive in fish.html): a count typed in the Trips card wins, a blank one
// shows the live count. So the manager overrides or finalises a day by filling
// it in, and nothing here can change first fish, biggest fish or species.
//
// Fish are still accepted for a day the manager has filled in: a phone may
// have been out of signal until after that. They show as a hint in the Trips
// card, never in the public numbers.
//
// A fish is filed under the fisherman's NAME: renaming one in the Trips card
// orphans the fish logged under the old name (still stored, not shown).

import { isRealDate } from './fishtrips.mjs';

export const catchesKey = (tripId) => `fish:catches:${tripId}`;
export const MAX_EVENTS = 100;
const EVENT_ID = /^c[a-z0-9]{8,40}$/;
const DAY_MS = 86400000;
// How long before the first day and after the last one fish are accepted. The
// front is only slack for time zones; the back is for a phone that didn't get
// a signal, or wasn't opened, until long after. A trip without a date takes
// none, so the old trips can't be written to.
const OPEN_BEFORE_DAYS = 1;
const OPEN_AFTER_DAYS = 30;

export function acceptsCatches(trip, now = Date.now()) {
  if (!trip || !isRealDate(trip.date)) return false;
  const start = Date.parse(`${trip.date}T00:00:00Z`);
  return now >= start - OPEN_BEFORE_DAYS * DAY_MS && now < start + (trip.days.length + OPEN_AFTER_DAYS) * DAY_MS;
}

export const cleanName = (v) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').toLowerCase() : '');

// Whether the request is well formed at all; what each event says is judged one
// by one below, so a single bad one can't hold up the rest of a phone's queue.
export function validateCatchRequest(body) {
  const b = body || {};
  if (typeof b.trip !== 'string' || !/^[A-Za-z0-9_-]{1,40}$/.test(b.trip)) return 'trip must be a trip id.';
  if (!Array.isArray(b.events) || b.events.length > MAX_EVENTS) return `events must be a list of at most ${MAX_EVENTS}.`;
  if (b.events.some((e) => !e || typeof e !== 'object' || !EVENT_ID.test(e.id))) return 'every event needs an id.';
  return null;
}

// Splits a phone's events into what to write and what is refused, with why.
// Names are stored as the trip log spells them. `owner` is the fisherman whose
// passcode came with the request, who may log and undo only their own fish (the
// ids are public, so an undo is checked against `stored`, the trip's hash); null
// means the manager's login, which may do either for anyone.
export function planCatches(trip, events, { owner = null, stored = {}, now = Date.now() } = {}) {
  const adds = {};
  const voids = {};
  const rejected = [];
  const open = acceptsCatches(trip, now);
  for (const e of events) {
    const refuse = (error) => rejected.push({ id: e.id, void: e.void === true, error });
    if (!trip) { refuse('That trip is no longer in the log.'); continue; }
    if (!open) { refuse('That trip isn’t open for logging fish.'); continue; }
    const whose = e.void === true ? (stored[e.id] && stored[e.id].name) : e.name;
    if (owner !== null && whose && cleanName(whose) !== cleanName(owner)) { refuse(`That fish is ${String(whose).slice(0, 30)}’s.`); continue; }
    if (e.void === true) { voids[e.id] = { void: true }; continue; }
    const angler = trip.anglers.find((a) => cleanName(a.name) === cleanName(e.name));
    if (!angler) { refuse(`${String(e.name || 'That name').slice(0, 30)} isn’t on this trip.`); continue; }
    if (!Number.isInteger(e.day) || e.day < 0 || e.day >= trip.days.length) { refuse('This trip has no such day.'); continue; }
    if (typeof e.kept !== 'boolean' || !Number.isSafeInteger(e.at) || e.at <= 0) { refuse('Malformed fish.'); continue; }
    adds[e.id] = { name: angler.name, day: e.day, kept: e.kept, at: e.at };
  }
  return { adds, voids, rejected };
}

// Which trips' fish a read carries: those still taking fish, and those whose
// counts were never all filled in (their live counts are the only ones there are).
export function tripsWithCatches(trips, now = Date.now()) {
  return trips.filter((t) => t.date && (acceptsCatches(t, now) || t.anglers.some((a) => a.days.some((d) => d.caught == null && d.kept == null))));
}

// A stored hash as the page reads it: the fish, oldest first, undone ones left out.
export function catchList(hash) {
  return Object.entries(hash || {})
    .filter(([, v]) => v && !v.void && typeof v.name === 'string')
    .map(([id, v]) => ({ id, name: v.name, day: v.day, kept: v.kept === true, at: v.at }))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
}

// ---- Passcodes: one per fisherman, set by the manager on the Admin tab ----------
// A hash, cleaned name → passcode, read and written only with the login
// (`fishcodes`). Stored as typed, not hashed, so the manager can look one up
// for somebody who forgot it; it opens nothing but logging that person's fish.
export const CODES_KEY = 'fish:codes';
export const MIN_CODE = 4;
const MAX_CODE = 30;
// As typed on a phone keyboard: spacing at the ends and capitals don't count.
export const cleanPasscode = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

// { codes: { Gary: '1234', Jason: '' } } → what to set and what to clear (blank).
// Names not mentioned are left alone.
export function validateCodes(body) {
  const codes = body && body.codes;
  if (codes === null || typeof codes !== 'object' || Array.isArray(codes) || Object.keys(codes).length > 40) return { error: '`codes` must map names to passcodes.' };
  const set = {};
  const clear = [];
  for (const [name, raw] of Object.entries(codes)) {
    const key = cleanName(name);
    const code = cleanPasscode(raw);
    if (!key || key.length > 30 || typeof raw !== 'string') return { error: 'every passcode needs a name.' };
    if (!code) clear.push(key);
    else if (code.length < MIN_CODE || code.length > MAX_CODE) return { error: `${name}’s passcode must be ${MIN_CODE} to ${MAX_CODE} characters.` };
    else set[key] = code;
  }
  return { set, clear };
}
