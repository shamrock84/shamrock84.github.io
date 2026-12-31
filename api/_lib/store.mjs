// The Upstash REST calls shared by the endpoints that keep state between
// invocations: what game-time-check.js and weekly-results.js already sent,
// login.js's failed-attempt counters and trigger-sync.js's cooldown. Plain
// fetch, no client library — see resolveStore in api/plans.js for the
// credential naming.

export async function storeGet(store, key) {
  const res = await fetch(`${store.url}/get/${encodeURIComponent(key)}`, { headers: { Authorization: `Bearer ${store.token}` }, signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`Store read failed (${res.status})`);
  const { result } = await res.json();
  return result ? JSON.parse(result) : null;
}

export async function storeSet(store, key, value, ttlSeconds) {
  // Upstash's REST API takes a raw command as a JSON array, which is the
  // simplest way to attach the expiry. No ttlSeconds means the key never
  // expires (api/vikings.js keeps a document that must outlive any window).
  const command = ['SET', key, JSON.stringify(value)];
  if (ttlSeconds) command.push('EX', String(ttlSeconds));
  const res = await fetch(store.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${store.token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify(command),
  });
  if (!res.ok) throw new Error(`Store write failed (${res.status})`);
}

// Several commands in one round trip. Not a transaction — Upstash runs them in
// order but another client's command can land between them — so callers only
// pair commands where that interleaving is harmless.
async function storePipeline(store, commands) {
  const res = await fetch(`${store.url}/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${store.token}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(8000),
    body: JSON.stringify(commands),
  });
  if (!res.ok) throw new Error(`Store pipeline failed (${res.status})`);
  const results = await res.json();
  const failed = results.find((r) => r && r.error);
  if (failed) throw new Error(`Store command failed: ${failed.error}`);
  return results.map((r) => r.result);
}

// Takes `key` for ttlSeconds unless someone already holds it (SET NX), and
// reports the milliseconds left on whichever claim stands afterwards. Returns
// { claimed: true } or { claimed: false, remainingMs }. Atomic where it
// matters: two callers racing for the same key can't both get `claimed`.
export async function storeClaim(store, key, ttlSeconds) {
  const [set, pttl] = await storePipeline(store, [
    ['SET', key, '1', 'NX', 'EX', String(ttlSeconds)],
    ['PTTL', key],
  ]);
  return set === 'OK' ? { claimed: true } : { claimed: false, remainingMs: Math.max(0, Number(pttl) || 0) };
}

export async function storeRelease(store, key) {
  await storePipeline(store, [['DEL', key]]);
}

// Removes many keys in one command; missing ones are ignored.
export async function storeReleaseAll(store, keys) {
  if (keys.length) await storePipeline(store, [['DEL', ...keys]]);
}

// Reads several counters at once; a missing key reads as 0.
export async function storeCounts(store, keys) {
  const results = await storePipeline(store, keys.map((k) => ['GET', k]));
  return results.map((r) => Number(r) || 0);
}

// Bumps each counter and (re)sets its expiry in one round trip. Resetting the
// expiry on every bump makes it a window that slides from the LAST increment,
// which is the right shape for a failure counter: it only drains once the
// failures stop. INCR and EXPIRE travel together so a counter can never be
// left behind with no expiry at all.
export async function storeBump(store, entries) {
  const commands = [];
  for (const { key, ttlSeconds } of entries) {
    commands.push(['INCR', key], ['EXPIRE', key, String(ttlSeconds)]);
  }
  await storePipeline(store, commands);
}

// Sets a hash field only if it doesn't exist yet (HSETNX) and says whether it
// did. Atomic, so two requests racing to write the same field can't both win:
// api/bangers.js uses it so one name can't cast two votes in a year even when
// the requests land together. `value` is stored as JSON.
export async function storeHashSetNew(store, key, field, value) {
  const [added] = await storePipeline(store, [['HSETNX', key, field, JSON.stringify(value)]]);
  return Number(added) === 1;
}

// Reads whole hashes in one round trip: [{ field: value, ... }, ...] in the
// order of `keys`, an empty object for a key that doesn't exist. Upstash's REST
// API answers HGETALL as a flat [field, value, field, value, ...] list.
export async function storeHashGetAll(store, keys) {
  const results = await storePipeline(store, keys.map((k) => ['HGETALL', k]));
  return results.map((flat) => {
    const out = {};
    for (let i = 0; Array.isArray(flat) && i + 1 < flat.length; i += 2) {
      try { out[flat[i]] = JSON.parse(flat[i + 1]); } catch { /* skip an unreadable entry */ }
    }
    return out;
  });
}

// Sets (or overwrites) one hash field. api/bangers.js's Admin edit of a ballot.
export async function storeHashSet(store, key, field, value) {
  await storePipeline(store, [['HSET', key, field, JSON.stringify(value)]]);
}

// Sets many fields of one hash in a single HSET ({ field: value }); nothing
// for an empty object. myGames' Steam import writes its app id matches so.
export async function storeHashSetMany(store, key, fields) {
  const flat = Object.entries(fields).flatMap(([f, v]) => [f, JSON.stringify(v)]);
  if (!flat.length) return;
  await storePipeline(store, [['HSET', key, ...flat]]);
}

// Sets each field only if it doesn't exist yet (one HSETNX apiece, one round
// trip), then overwrites the `replace` fields. myFish's catches: re-sending a
// fish is harmless, and an undo sent with it always lands after it.
export async function storeHashAddAll(store, key, fields, replace = {}) {
  const commands = [
    ...Object.entries(fields).map(([f, v]) => ['HSETNX', key, f, JSON.stringify(v)]),
    ...Object.entries(replace).map(([f, v]) => ['HSET', key, f, JSON.stringify(v)]),
  ];
  if (commands.length) await storePipeline(store, commands);
}

// Removes one hash field; true if it existed.
export async function storeHashDelete(store, key, field) {
  const [removed] = await storePipeline(store, [['HDEL', key, field]]);
  return Number(removed) === 1;
}
