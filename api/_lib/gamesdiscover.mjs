// myGames' Discover card (mygames.html, api/fam.js `resource=gamesdiscover`):
// IGDB's Anticipated and Popular lists (igdb.mjs anticipatedGames,
// popularGames), filtered to the platforms ticked on the Platforms card
// (gamesettings.mjs chosenPlatformIds).
//
// Public, like the lists, so it is cached: one document in Upstash
// (`games:discover:cache`, no expiry) rebuilt when older than DISCOVER_MAX_AGE
// or built for other platforms (`key`). A failed rebuild serves the old
// document rather than nothing; a list IGDB refused is null with its reason,
// and the other still shows. Three IGDB requests a rebuild, so a public page
// load costs IGDB nothing most of the time.
//
// The manager's "not interested" (−) is ours: `games:discover:ignored`, a hash
// field per IGDB id, one HSET/HDEL a change (never a read-modify-write). The
// page hides ignored games and games already on a list; the server sends both
// lists whole, so a + or − needs no rebuild.

import { anticipatedGames, popularGames } from './igdb.mjs';

export const DISCOVER_CACHE_KEY = 'games:discover:cache';
export const DISCOVER_IGNORED_KEY = 'games:discover:ignored';
export const DISCOVER_MAX_AGE_MS = 6 * 3600 * 1000;
export const DISCOVER_LISTS = ['anticipated', 'popular'];

export const discoverKey = (platformIds) => `p:${platformIds.join(',')}`;

// A cached document still good for these platforms at `now`.
export function discoverFresh(doc, key, now = Date.now()) {
  return !!(doc && doc.key === key && Date.parse(doc.at) > now - DISCOVER_MAX_AGE_MS && DISCOVER_LISTS.some((l) => Array.isArray(doc[l])));
}

// Both lists, each on its own: one failing leaves the other. Throws only when
// both fail, so the caller can fall back to the old document.
export async function buildDiscover(cfg, platformIds, fetchImpl = fetch, now = Date.now()) {
  const doc = { key: discoverKey(platformIds), at: new Date(now).toISOString(), errors: {} };
  try { doc.anticipated = await anticipatedGames(cfg, platformIds, now / 1000, fetchImpl); } catch (e) { doc.anticipated = null; doc.errors.anticipated = e.message; }
  try { doc.popular = await popularGames(cfg, platformIds, fetchImpl); } catch (e) { doc.popular = null; doc.errors.popular = e.message; }
  if (!doc.anticipated && !doc.popular) throw Object.assign(new Error(doc.errors.anticipated || doc.errors.popular), { status: 502 });
  return doc;
}

export const ignoredIds = (hash) => Object.keys(hash || {}).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);

export function validateDiscoverWrite(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (b.action !== 'ignore' && b.action !== 'unignore') return { error: 'action must be "ignore" or "unignore".' };
  if (!Number.isSafeInteger(b.igdbId) || b.igdbId <= 0) return { error: 'igdbId must be a positive whole number.' };
  return { value: { action: b.action, igdbId: b.igdbId } };
}
