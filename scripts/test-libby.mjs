// Pins myBooks' Libby holds (api/_lib/libby.mjs, api/fam.js resource=
// libbypair|libbyholds|libbyunpair) against a fake Libby and a fake Upstash.
// What can drift silently:
//  - the token leaking: it is kept in the store and must never be in an
//    answer to the page, nor in a message;
//  - a write to Libby: this code only ever reads (chip/sync) once paired;
//  - the gating: every resource needs the login, and a pairing Libby no
//    longer accepts must answer 409, never 401 (the page would log out);
//  - the pairing order (chip, then clone with the code, then sync), copied
//    from odmpy's libby.py;
//  - a hold field that's missing breaking the card: every field is optional.
//
// Run: node scripts/test-libby.mjs

import assert from 'node:assert/strict';
import handler, { LIBBY_RESOURCES } from '../api/fam.js';
import { validatePairCode, holdRecord, fetchHolds, pairLibby, startPairing, checkPairing, acquireChip, LIBBY_BASE, LIBBY_WEB_CHIP } from '../api/_lib/libby.mjs';

// sentry-read.svc.overdrive.com now fails TLS (a certificate for other
// OverDrive names); the API answers on sentry.libbyapp.com.
assert.equal(LIBBY_BASE, 'https://sentry.libbyapp.com/');
import { createToken } from '../api/_lib/auth.mjs';

const quiet = console.warn;
console.warn = () => {};

// ---- validation and the hold record ------------------------------------------
assert.deepEqual(validatePairCode({ resource: 'libbypair', code: '1234 5678' }).value, { code: '12345678' }, 'spaces typed while copying are dropped');
assert.deepEqual(validatePairCode({ code: '1234-5678' }).value, { code: '12345678' });
for (const code of ['1234567', '123456789', 'abcdefgh', 12345678, undefined]) assert.match(validatePairCode({ code }).error, /8 digits/, String(code));
assert.match(validatePairCode({ code: '12345678', identity: 'x' }).error, /Unexpected/);

const RAW = {
  id: 9001, title: 'Sand', firstCreatorName: 'Hugh Howey', type: { id: 'audiobook' }, cardId: '111',
  holdListPosition: 3, ownedCopies: 2, estimatedWaitDays: 14, placedDate: '2026-11-30T15:02:11Z', isAvailable: false,
  covers: { cover510Wide: { href: 'https://img/510.jpg' }, cover150Wide: { href: 'https://img/150.jpg' }, cover300Wide: { href: 'https://img/300.jpg' } },
};
assert.deepEqual(holdRecord(RAW), { id: '9001', title: 'Sand', author: 'Hugh Howey', cover: 'https://img/150.jpg', format: 'audiobook', position: 3, copies: 2, waitDays: 14, placed: '2026-11-30', ready: false });
assert.deepEqual(holdRecord({ title: 'Bare' }), { title: 'Bare', ready: false }, 'every other field is optional');
assert.equal(holdRecord({ title: 'x', isAvailable: true }).ready, true);
assert.equal(holdRecord({ title: 'x', covers: { cover150Wide: { href: 'http://insecure' } } }).cover, undefined, 'only https covers');
assert.equal(holdRecord({ id: 1 }), null, 'no title, no row');
assert.equal(holdRecord(null), null);

// ---- a fake Libby --------------------------------------------------------------
function fakeLibby({ cloneStatus = 200, syncResult = 'synchronized', cards = [{ cardId: '111', library: { name: 'Hennepin' } }], holds = [RAW], syncStatus = 200, codeAnswer = { code: '87654321', expiry: 1796800000 }, linkedFor = null } = {}) {
  const calls = [];
  // linkedFor: the token whose sync sees the cards (null: every token).
  // linked: the phone has entered the code. nextCode: Libby replaced an
  // expired code. Answers as recorded from libbyapp.com (probe-libby-web).
  // cloned: chip/clone was sent with the right blessing (only then does a
  // sync show the cards, as with the real Libby: cards=0 until then).
  const state = { linked: true, nextCode: null, cloned: false, cloneStatus: 200 };
  const fetchImpl = async (url, opt) => {
    assert.ok(url.startsWith(LIBBY_BASE), url);
    assert.ok(opt.signal, 'every call has a timeout');
    const path = url.slice(LIBBY_BASE.length);
    calls.push({ path, method: opt.method, auth: opt.headers.Authorization || null, body: opt.body || null, type: opt.headers['Content-Type'] || null });
    if (path === 'chip/clone' && opt.method === 'POST') {
      assert.equal(opt.headers['Content-Type'], 'application/json');
      assert.deepEqual(JSON.parse(opt.body), { blessing: 'SECRET-BLESSING' });
      state.cloned = state.cloneStatus === 200;
      return new Response(JSON.stringify(state.cloneStatus === 200 ? { result: 'cloned' } : { result: 'nope' }), { status: state.cloneStatus });
    }
    if (path.startsWith(`${LIBBY_WEB_CHIP}&v=`) && opt.method === 'POST') return new Response(JSON.stringify({ chip: 'abc-def', identity: 'SECRET-RENEWED', syncable: true, primary: true }));
    const json = (status, b) => new Response(JSON.stringify(b), { status });
    if (path === 'chip?client=dewey' && opt.method === 'POST') return json(200, { identity: opt.headers.Authorization ? 'SECRET-RENEWED' : 'SECRET-IDENTITY', syncable: false });
    if (path === LIBBY_WEB_CHIP && opt.method === 'POST') return json(200, { chip: 'abc-def', identity: opt.headers.Authorization ? 'SECRET-RENEWED' : 'SECRET-IDENTITY', syncable: false, primary: true });
    if (path === 'chip/clone/code?role=pointer' && opt.method === 'GET') return json(200, { result: 'regenerated', ...codeAnswer });
    if (path.startsWith('chip/clone/code?code=') && opt.method === 'GET') {
      assert.ok(path.endsWith('&role=pointer'), path);
      if (state.linked) return json(200, { result: 'fulfilled', blessing: 'SECRET-BLESSING' }); // as Libby answered, 2026-12-09
      return json(200, state.nextCode ? { result: 'regenerated', code: state.nextCode, expiry: 1796800060 } : { result: 'retained', ...codeAnswer });
    }
    if (path === 'chip/clone/code' && opt.method === 'POST') return json(cloneStatus, cloneStatus === 200 ? { result: 'cloned' } : { result: 'upstream_failure' });
    if (path === 'chip/sync' && opt.method === 'GET') {
      const sees = state.linked && (!linkedFor || opt.headers.Authorization === `Bearer ${linkedFor}`) && (state.cloned || !state.pairingFlow);
      return json(syncStatus, syncStatus === 200 ? { result: syncResult, cards: sees ? cards : [], holds: sees ? holds : [], loans: [] } : { result: 'unauthorized' });
    }
    throw new Error(`unexpected Libby call ${opt.method} ${path}`);
  };
  return { fetchImpl, calls, state };
}

{
  const lib = fakeLibby();
  assert.deepEqual(await pairLibby('12345678', lib.fetchImpl), { identity: 'SECRET-IDENTITY', cards: 1 });
  assert.deepEqual(lib.calls.map((c) => [c.method, c.path, c.auth]), [['POST', 'chip?client=dewey', null], ['POST', 'chip/clone/code', 'Bearer SECRET-IDENTITY'], ['GET', 'chip/sync', 'Bearer SECRET-IDENTITY']], "odmpy's order: chip, clone with the code, sync");
  assert.equal(lib.calls[1].body, 'code=12345678');
  assert.equal(lib.calls[1].type, 'application/x-www-form-urlencoded', 'the code goes as a form, as odmpy sends it');
  await assert.rejects(pairLibby('12345678', fakeLibby({ cards: [] }).fetchImpl), (e) => e.status === 400 && /didn't pair/.test(e.message), 'no card on it: not paired');
  await assert.rejects(pairLibby('12345678', fakeLibby({ syncResult: 'nope' }).fetchImpl), /didn't pair/);
  await assert.rejects(pairLibby('12345678', fakeLibby({ cloneStatus: 400 }).fetchImpl), (e) => e.status === 502);
}
{
  // The other way round (the phone asks for a code, 2026-12-09): the site
  // shows one for a fresh chip, then waits for the phone to link it.
  const lib = fakeLibby();
  const start = await startPairing(lib.fetchImpl);
  assert.deepEqual(start, { identity: 'SECRET-IDENTITY', chip: 'abc-def', code: '87654321', expiresAt: new Date(1796800000 * 1000).toISOString() });
  assert.deepEqual(lib.calls.map((c) => [c.method, c.path, c.auth]), [['POST', LIBBY_WEB_CHIP, null], ['GET', 'chip/clone/code?role=pointer', 'Bearer SECRET-IDENTITY']], "libbyapp.com's own order: its chip request, then a code with role=pointer");
  assert.equal(LIBBY_WEB_CHIP, 'chip?c=d%3A22.3.0&s=0');
  assert.equal((await startPairing(fakeLibby({ codeAnswer: { code: 12345678 } }).fetchImpl)).code, '12345678', 'a numeric code is read too');
  await assert.rejects(startPairing(fakeLibby({ codeAnswer: { nope: 1 } }).fetchImpl), (e) => e.status === 502 && /no code/.test(e.message));

  assert.equal(start.chip, 'abc-def', 'the chip id is kept, for acquireChip');
  // Waiting: the code is asked about (result retained), not the account.
  const waiting = fakeLibby();
  waiting.state.linked = false;
  waiting.state.pairingFlow = true;
  assert.deepEqual(await checkPairing('SECRET-IDENTITY', '87654321', waiting.fetchImpl, 'abc-def'), { paired: false }, 'retained: not yet');
  assert.deepEqual(waiting.calls.map((c) => [c.method, c.path, c.auth]), [['GET', 'chip/clone/code?code=87654321&role=pointer', 'Bearer SECRET-IDENTITY']], 'one call while waiting, about the code');
  // An expired code is replaced: the new one goes back to be shown.
  waiting.state.nextCode = '11112222';
  assert.deepEqual(await checkPairing('SECRET-IDENTITY', '87654321', waiting.fetchImpl, 'abc-def'), { paired: false, code: '11112222', expiresAt: new Date(1796800060 * 1000).toISOString() });
  // The phone entered it: fulfilled + blessing → chip/clone, acquireChip, sync (libbyapp.com's own order).
  waiting.state.nextCode = null;
  waiting.state.linked = true;
  waiting.calls.length = 0;
  assert.deepEqual(await checkPairing('SECRET-IDENTITY', '87654321', waiting.fetchImpl, 'abc-def'), { paired: true, identity: 'SECRET-RENEWED', chip: 'abc-def', cards: 1 });
  assert.deepEqual(waiting.calls.map((c) => [c.method, c.path, c.auth]), [
    ['GET', 'chip/clone/code?code=87654321&role=pointer', 'Bearer SECRET-IDENTITY'],
    ['POST', 'chip/clone', 'Bearer SECRET-IDENTITY'],
    ['POST', `${LIBBY_WEB_CHIP}&v=abc`, 'Bearer SECRET-IDENTITY'],
    ['GET', 'chip/sync', 'Bearer SECRET-RENEWED'],
  ], 'clone with the blessing, a fresh identity for the chip, then sync with it');
  // A refused clone or an empty account: a clear error, never "paired".
  {
    const lib = fakeLibby();
    lib.state.pairingFlow = true;
    lib.state.cloneStatus = 400;
    await assert.rejects(checkPairing('SECRET-IDENTITY', '87654321', lib.fetchImpl, 'abc-def'), (e) => e.status === 502 && /copying your account failed/.test(e.message) && !e.message.includes('SECRET'));
    const empty = fakeLibby({ cards: [] });
    empty.state.pairingFlow = true;
    await assert.rejects(checkPairing('SECRET-IDENTITY', '87654321', empty.fetchImpl, 'abc-def'), /shows no library card/);
    const refused = async (url, opt) => new Response(JSON.stringify({ result: 'fulfilled', blessing: 'failure' }));
    await assert.rejects(checkPairing('SECRET-IDENTITY', '87654321', refused), /refused the transfer/);
  }
  // acquireChip without a chip id sends no v.
  {
    const lib = fakeLibby();
    assert.deepEqual(await acquireChip('SECRET-IDENTITY', 'abc-def', lib.fetchImpl), { identity: 'SECRET-RENEWED', chip: 'abc-def' });
  }
  {
    let headers;
    await checkPairing('x', '1', async (url, opt) => { headers = opt.headers; return new Response(JSON.stringify({ result: 'retained' })); });
    assert.equal(headers.Referer, 'https://libbyapp.com/');
  }
}
{
  const out = await fetchHolds('SECRET-IDENTITY', fakeLibby({ holds: [RAW, { title: 'Other', cardId: '222' }, { nope: 1 }], cards: [{ cardId: '111', library: { name: 'Hennepin' } }, { cardId: '222', advantageKey: 'stpaul' }] }).fetchImpl);
  assert.deepEqual(out.holds.map((h) => [h.title, h.library]), [['Sand', 'Hennepin'], ['Other', 'stpaul']], 'the library is named when there are several cards; a titleless hold is dropped');
  assert.equal(out.cards, 2);
  assert.ok(out.holdFields.includes('holdListPosition') && out.holdFields.includes('nope'), 'raw key names, to check the guesses against the real thing');
  const one = await fetchHolds('x', fakeLibby().fetchImpl);
  assert.equal(one.holds[0].library, undefined, 'one card: no library name');
  await assert.rejects(fetchHolds('x', fakeLibby({ syncStatus: 401 }).fetchImpl), (e) => e.status === 409 && /Pair again/.test(e.message));
  const dropped = async () => { throw new TypeError('fetch failed', { cause: new Error('socket hang up') }); };
  await assert.rejects(fetchHolds('x', dropped), (e) => e.status === 502 && /didn't answer/.test(e.message));
}

// ---- the endpoint, with a fake Upstash -----------------------------------------
process.env.SESSION_SECRET = 'test-secret';
for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_)/.test(k)) delete process.env[k];
process.env.KV_REST_API_URL = 'https://kv.test';
process.env.KV_REST_API_TOKEN = 'kv-token';
const good = createToken('test-secret');
const kv = new Map();
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opt = {}) => {
  const u = String(url);
  if (u.startsWith('https://kv.test/get/')) {
    const key = decodeURIComponent(u.slice('https://kv.test/get/'.length));
    return new Response(JSON.stringify({ result: kv.has(key) ? kv.get(key) : null }));
  }
  if (u === 'https://kv.test') {
    const [cmd, key, value] = JSON.parse(opt.body);
    assert.equal(cmd, 'SET');
    kv.set(key, value);
    return new Response(JSON.stringify({ result: 'OK' }));
  }
  if (u === 'https://kv.test/pipeline') {
    for (const [cmd, key] of JSON.parse(opt.body)) if (cmd === 'DEL') kv.delete(key);
    return new Response(JSON.stringify([{ result: 1 }]));
  }
  throw new Error(`unexpected fetch ${u}`);
};
async function call(body, token, fetchFn, method = 'POST') {
  const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
  await handler({ method, query: method === 'GET' ? body : {}, body: method === 'POST' ? body : {}, headers: { origin: 'https://melbostads.com', ...(token ? { authorization: `Bearer ${token}` } : {}) } }, res, fetchFn);
  return res;
}
try {
  // Gating: login first, POST only; nothing reaches Libby or the store before.
  let libbyHits = 0;
  const counting = async () => { libbyHits++; throw new Error('must not be called'); };
  for (const resource of LIBBY_RESOURCES) {
    assert.equal((await call({ resource, code: '12345678' }, null, counting)).code, 401, `${resource}: no login`);
    assert.equal((await call({ resource }, 'bogus', counting)).code, 401);
    assert.equal((await call({ resource }, null, counting, 'GET')).code, 405, `${resource}: GET refused`);
  }
  assert.equal((await call({ resource: 'libbypair', code: '123' }, good, counting)).code, 400);
  assert.equal(libbyHits, 0);
  assert.equal(kv.size, 0);

  // Not paired yet.
  let r = await call({ resource: 'libbyholds' }, good, counting);
  assert.deepEqual([r.code, r.body], [200, { paired: false }]);

  // Pair: the token goes to the store, never into the answer.
  const lib = fakeLibby();
  r = await call({ resource: 'libbypair', code: '1234 5678' }, good, lib.fetchImpl);
  assert.equal(r.code, 200);
  assert.equal(r.body.paired, true);
  assert.ok(!JSON.stringify(r.body).includes('SECRET'), 'the token is never sent to the page');
  assert.equal(JSON.parse(kv.get('books:libby')).identity, 'SECRET-IDENTITY', "kept under books:libby, myBooks' own key");
  assert.equal(r.headers['Cache-Control'], 'no-store');

  // Holds: read with the stored token; only chip/sync, never a write.
  const reads = fakeLibby();
  r = await call({ resource: 'libbyholds' }, good, reads.fetchImpl);
  assert.equal(r.code, 200);
  assert.deepEqual(r.body.holds.map((h) => h.title), ['Sand']);
  assert.ok(!JSON.stringify(r.body).includes('SECRET'));
  assert.deepEqual(reads.calls.map((c) => `${c.method} ${c.path}`), ['GET chip/sync'], 'reads only');
  r = await call({ resource: 'libbyholds' }, good, reads.fetchImpl);
  assert.equal(reads.calls.length, 1, 'cached: a second look within 2 minutes asks Libby nothing');
  r = await call({ resource: 'libbyholds', refresh: true }, good, reads.fetchImpl);
  assert.equal(reads.calls.length, 2, 'refresh skips the cache');

  // A pairing Libby no longer accepts: 409, never 401 (the page would log out).
  r = await call({ resource: 'libbyholds', refresh: true }, good, fakeLibby({ syncStatus: 401 }).fetchImpl);
  assert.equal(r.code, 409);
  assert.match(r.body.error, /Pair again in Admin/);

  // The site shows a code: the fresh chip's token is pending, never sent.
  const linking = fakeLibby();
  linking.state.linked = false;
  r = await call({ resource: 'libbycheck' }, good, counting);
  assert.equal(r.code, 410, 'no code waiting');
  r = await call({ resource: 'libbycode' }, good, linking.fetchImpl);
  assert.equal(r.code, 200);
  assert.equal(r.body.code, '87654321');
  assert.ok(!JSON.stringify(r.body).includes('SECRET'), 'the pending token is never sent to the page');
  assert.equal(JSON.parse(kv.get('books:libby:pending')).identity, 'SECRET-IDENTITY');
  r = await call({ resource: 'libbycheck' }, good, linking.fetchImpl);
  assert.deepEqual(r.body, { paired: false, waiting: true });
  assert.equal(JSON.parse(kv.get('books:libby:pending')).identity, 'SECRET-IDENTITY', 'the pending token never changes while waiting');
  // Libby replaced the code: the page gets the new one, and it is the one asked about next.
  linking.state.nextCode = '11112222';
  r = await call({ resource: 'libbycheck' }, good, linking.fetchImpl);
  assert.equal(r.body.code, '11112222');
  assert.ok(!JSON.stringify(r.body).includes('SECRET'));
  assert.equal(JSON.parse(kv.get('books:libby:pending')).code, '11112222');
  linking.state.nextCode = null;
  linking.calls.length = 0;
  linking.state.linked = true;
  r = await call({ resource: 'libbycheck' }, good, linking.fetchImpl);
  assert.equal(r.body.paired, true);
  assert.ok(!JSON.stringify(r.body).includes('SECRET'));
  assert.equal(JSON.parse(kv.get('books:libby')).identity, 'SECRET-RENEWED', 'linked: the fresh identity from acquireChip becomes the pairing');
  assert.equal(JSON.parse(kv.get('books:libby')).chip, 'abc-def', 'and the chip id is kept with it');
  assert.ok(linking.calls.some((c) => c.method === 'POST' && c.path === 'chip/clone'), 'the account was copied with the blessing');
  assert.ok(!kv.has('books:libby:pending'), 'and the pending copy is gone');
  assert.ok(linking.calls[0].path.startsWith('chip/clone/code?code=11112222&'), 'the replacement code is the one checked');
  assert.ok(!linking.calls.some((c) => c.method === 'POST' && c.path === 'chip/clone/code'), 'the site never enters a code in this direction');

  // A refused stored token: a fresh one for the same chip is asked for and kept.
  {
    const lib = fakeLibby();
    const inner = lib.fetchImpl;
    let refuse = true;
    const f = async (url, opt) => (url.endsWith('chip/sync') && opt.headers.Authorization === 'Bearer SECRET-RENEWED' && refuse ? (refuse = false, new Response('{}', { status: 401 })) : inner(url, opt));
    r = await call({ resource: 'libbyholds', refresh: true }, good, f);
    assert.equal(r.code, 200, 'recovered with a fresh identity');
    assert.equal(r.body.holds.length, 1);
  }
  // A spent code after a failed step: 410 with the reason, the pending entry gone.
  {
    r = await call({ resource: 'libbycode' }, good, fakeLibby().fetchImpl);
    const lib = fakeLibby();
    lib.state.cloneStatus = 400;
    r = await call({ resource: 'libbycheck' }, good, lib.fetchImpl);
    assert.equal(r.code, 410);
    assert.match(r.body.error, /copying your account failed/);
    assert.ok(!kv.has('books:libby:pending'));
  }

  // Unpair forgets the token.
  r = await call({ resource: 'libbyunpair' }, good, counting);
  assert.deepEqual([r.code, r.body], [200, { paired: false }]);
  assert.ok(!kv.has('books:libby'));
  r = await call({ resource: 'libbyholds' }, good, counting);
  assert.deepEqual(r.body, { paired: false }, 'the cache went with it');
  assert.equal(libbyHits, 0);
} finally {
  globalThis.fetch = realFetch;
  console.warn = quiet;
}

console.log('test-libby: ok');
