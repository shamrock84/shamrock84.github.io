// myGames' settings (mygames.html's Admin tab, Platforms card): which
// platforms the manager plays on, and whether the Steam and PlayStation
// imports run. One
// small document, `games:settings`, replaced whole on each change (one
// editor, one card: unlike games:list, no two writers to race). api/fam.js
// serves it as `resource=gamessettings`: GET public (the shortened platform
// lines show logged out too), POST login-gated.
//
// PLATFORM_CHOICES is the one place the choices and their IGDB platform
// names live; the GET answer carries it, so the page never keeps a copy.
// The names are igdb.mjs platformName's output. IGDB has a single PC: it
// can't tell a Steam purchase from an Epic one, so both choices mean PC
// (and Steam also covers Steam VR). A game none of whose platforms is
// chosen keeps its full list on the page rather than showing nothing.
//
// With nothing saved yet, every platform is on and the Steam import runs:
// how the site behaved before this card existed.

export const GAMES_SETTINGS_KEY = 'games:settings';

// `ids` are IGDB's platform ids, for the Discover card's query (probe-igdb
// RUN 4 read them: PS5 167, PS4 48, PS3 9, PS2 8, PSP 38, PS VR 165, PS VR2
// 390, PC 6, Switch 130, Switch 2 508, Series X|S 169, Xbox One 49, Xbox 360
// 12, Xbox 11). PS1, Vita and Steam VR are named but have no id here: that
// run didn't read theirs, and Discover's lists are new games anyway.
export const PLATFORM_CHOICES = [
  { id: 'playstation', label: 'PlayStation', igdb: ['PS5', 'PS4', 'PS3', 'PS2', 'PS1', 'PSP', 'Vita', 'PS VR', 'PS VR2'], ids: [167, 48, 9, 8, 38, 165, 390], import: 'psnImport' },
  { id: 'steam', label: 'Steam', igdb: ['PC', 'Steam VR'], ids: [6], import: 'steamImport' },
  { id: 'epic', label: 'Epic', igdb: ['PC'], ids: [6], import: 'epicImport' },
  { id: 'switch', label: 'Nintendo Switch', igdb: ['Switch', 'Switch 2'], ids: [130, 508] },
  { id: 'xbox', label: 'Xbox', igdb: ['Xbox Series X|S', 'Xbox One', 'Xbox 360', 'Xbox'], ids: [169, 49, 12, 11] },
];

// The IGDB platform ids Discover filters on: the ticked platforms', sorted.
// None ticked counts as all (as the platform lines do: nothing is hidden by
// an empty choice).
export function chosenPlatformIds(settings) {
  const on = PLATFORM_CHOICES.filter((c) => settings && settings.platforms && settings.platforms[c.id]);
  return [...new Set((on.length ? on : PLATFORM_CHOICES).flatMap((c) => c.ids))].sort((a, b) => a - b);
}

export function defaultSettings() {
  return { platforms: Object.fromEntries(PLATFORM_CHOICES.map((c) => [c.id, true])), steamImport: true, psnImport: true, epicImport: true, updatedAt: null };
}

// What is stored, read leniently: a missing or unreadable field takes its
// default, an unknown platform is dropped.
export function readSettings(stored) {
  const out = defaultSettings();
  if (!stored || typeof stored !== 'object') return out;
  if (stored.platforms && typeof stored.platforms === 'object') {
    for (const c of PLATFORM_CHOICES) if (typeof stored.platforms[c.id] === 'boolean') out.platforms[c.id] = stored.platforms[c.id];
  }
  if (typeof stored.steamImport === 'boolean') out.steamImport = stored.steamImport;
  if (typeof stored.psnImport === 'boolean') out.psnImport = stored.psnImport;
  if (typeof stored.epicImport === 'boolean') out.epicImport = stored.epicImport;
  if (typeof stored.updatedAt === 'string') out.updatedAt = stored.updatedAt;
  return out;
}

// A save from the card: every platform as true/false, steamImport, and
// psnImport and epicImport (optional, so a page from before them can still
// save; then on).
export function validateSettings(body) {
  const s = body && body.settings;
  if (!s || typeof s !== 'object' || Array.isArray(s)) return { error: 'settings must be an object.' };
  const p = s.platforms;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return { error: 'settings.platforms must be an object.' };
  const ids = PLATFORM_CHOICES.map((c) => c.id);
  const unknown = Object.keys(p).filter((k) => !ids.includes(k));
  if (unknown.length) return { error: `Unknown platform: ${unknown.join(', ')}.` };
  for (const id of ids) if (typeof p[id] !== 'boolean') return { error: `settings.platforms.${id} must be true or false.` };
  if (typeof s.steamImport !== 'boolean') return { error: 'settings.steamImport must be true or false.' };
  if (s.psnImport !== undefined && typeof s.psnImport !== 'boolean') return { error: 'settings.psnImport must be true or false.' };
  if (s.epicImport !== undefined && typeof s.epicImport !== 'boolean') return { error: 'settings.epicImport must be true or false.' };
  return { value: { platforms: Object.fromEntries(ids.map((id) => [id, p[id]])), steamImport: s.steamImport, psnImport: s.psnImport !== false, epicImport: s.epicImport !== false } };
}
