// Pins myFish's My Catch: api/_lib/fishcatches.mjs, `fishcatches` on api/fam.js
// (against a tiny in-memory Upstash) and the fish-logic block in fish.html. What
// can go wrong silently:
//  - a fish counted twice (re-sent after a lost answer) or an undone one coming back;
//  - the Trips card's Save wiping fish logged meanwhile;
//  - a passcode reaching another fisherman's fish or anything else, a name with
//    none being open to everyone, or the passcodes being readable logged out;
//  - a blank count shadowing the live one, or a live one overriding a typed one.
//
// Run: node scripts/test-fish-catches.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import handler from '../api/fam.js';
import { acceptsCatches, planCatches } from '../api/_lib/fishcatches.mjs';
import { createToken } from '../api/_lib/auth.mjs';

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failures++; console.log(`  FAIL ${name} — ${e.message}`); }
}

const html = fs.readFileSync(new URL('../fish.html', import.meta.url), 'utf8');
const block = html.match(/<script id="fish-logic">([\s\S]*?)<\/script>/);
assert.ok(block, 'fish.html keeps its pure logic in <script id="fish-logic">');
const Logic = vm.runInNewContext(`${block[1]}; FishLogic`);
const same = (a, b) => assert.deepEqual(JSON.parse(JSON.stringify(a)), b); // vm objects have another realm's prototypes

const blank = () => ({ caught: null, kept: null });
const isoDay = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const trip = (o = {}) => ({
  id: 't1', year: 2026, date: '2026-12-27', location: 'River Bend',
  days: [{ first: '', biggest: '', biggestInches: null }, { first: '', biggest: '', biggestInches: null }],
  anglers: ['Jeff', 'Gary'].map((name) => ({ name, days: [blank(), blank()] })), ...o,
});
const fish = (id, o = {}) => ({ id: `c00000000${id}`, name: 'Gary', day: 0, kept: false, at: 1000 + id, ...o });

await check('a trip past the saved limits is not shown them as current', () => {
  const on = (date) => Logic.limitsCover(trip({ date }), '2027-04-14'); // a two-day trip
  assert.deepEqual([on('2027-01-15'), on('2027-04-13'), on('2027-04-14'), on('2028-01-15')], [true, true, false, false]);
});

// ---- Rules -----------------------------------------------------------------------
await check('fish are accepted only around a dated trip', () => {
  const at = (d) => Date.parse(`${d}T18:00:00Z`);
  assert.ok(acceptsCatches(trip(), at('2026-12-27')) && acceptsCatches(trip(), at('2027-01-10')));
  assert.ok(!acceptsCatches(trip(), at('2026-12-20')) && !acceptsCatches(trip(), at('2027-03-01')));
  assert.ok(!acceptsCatches(trip({ date: null }), at('2026-12-27')), 'an undated trip takes none');
});
await check('one bad fish is refused alone; names are stored as the trip spells them', () => {
  const now = Date.parse('2026-12-27T18:00:00Z');
  const p = planCatches(trip(), [fish(1, { name: ' gary ' }), fish(2, { name: 'Bob' }), fish(3, { day: 2 }), fish(4, { kept: 'yes' })], { now });
  assert.equal(Object.keys(p.adds).length, 1);
  assert.equal(p.adds.c000000001.name, 'Gary');
  assert.deepEqual(p.rejected.map((r) => r.id), ['c000000002', 'c000000003', 'c000000004']);
});

// ---- The page's counting ---------------------------------------------------------
await check('My Catch finds the trip 2 days either side, and today\'s day', () => {
  const t = trip();
  assert.equal(Logic.catchTrip([trip({ id: 'x', date: null }), t], '2026-12-25').id, 't1');
  assert.equal(Logic.catchTrip([t], '2026-12-24'), null);
  assert.equal(Logic.catchTrip([t], '2026-12-30').id, 't1');
  assert.equal(Logic.catchTrip([t], '2026-12-31'), null);
  assert.equal(Logic.dayIndex(t, '2026-12-26'), -1);
  assert.equal(Logic.dayIndex(t, '2026-12-28'), 1);
});
await check('a fish both stored and still queued counts once; an undo wins', () => {
  const q = (e) => ({ ...e, trip: 't1' });
  same(Logic.joined([fish(1)], [q(fish(1)), q(fish(2)), { ...fish(3), trip: 'other' }], 't1').map((e) => e.id), ['c000000001', 'c000000002']);
  same(Logic.joined([fish(1)], [q(fish(2)), q({ id: fish(2).id, void: true }), q({ id: fish(1).id, void: true })], 't1'), []);
});
await check('blank shows the live count, a typed one wins, and nothing logged stays null', () => {
  const events = [fish(1), fish(2, { kept: true }), fish(3, { day: 1 })];
  const t = trip();
  t.anglers[1].days[1] = { caught: 9, kept: 4 };
  const m = Logic.mergeLive(t, events);
  same(m.anglers[1].days, [{ caught: 2, kept: 1 }, { caught: 9, kept: 4 }]);
  same(m.anglers[0].days, [blank(), blank()]);
  same(t.anglers[1].days[0], blank()); // the raw trip is what the editor saves
  same(Logic.mergeCell({ caught: 1, kept: null }, { caught: 5, kept: 3 }), { caught: 1, kept: 1 });
  same(Logic.mergeCell({ caught: null, kept: 6 }, { caught: 5, kept: 3 }), { caught: 6, kept: 6 });
});
await check('the species check compares with the day\'s kept total', () => {
  const t = trip();
  assert.equal(Logic.speciesCheck(t, 0), null);
  t.days[0].species = [{ name: 'Walleye', count: 2 }, { name: 'Sauger', count: 1 }];
  t.anglers[0].days[0] = { caught: 5, kept: 4 };
  same(Logic.speciesCheck(t, 0), { species: 3, kept: 4, ok: false });
});
await check('the queue loses only what was sent and not refused', () => {
  const add = fish(1), undo = { id: add.id, void: true }, bad = fish(2), later = fish(3);
  same(Logic.settle([add, undo, bad, later], [add, bad], [{ id: bad.id, void: false }]), [undo, bad, later]);
});

// ---- The endpoint, against an in-memory store ----------------------------------------
const savedEnv = { ...process.env };
const savedFetch = globalThis.fetch;
for (const k of Object.keys(process.env)) if (/^(UPSTASH|KV_|REDIS|STORAGE_)/.test(k)) delete process.env[k];
Object.assign(process.env, { UPSTASH_REDIS_REST_URL: 'https://store.test', UPSTASH_REDIS_REST_TOKEN: 'x', SESSION_SECRET: 'test-secret' });
const db = new Map();
function run([op, key, ...a]) {
  if (op === 'SET') { db.set(key, a[0]); return 'OK'; }
  if (op === 'GET') return db.get(key) ?? null;
  if (op === 'INCR') { db.set(key, Number(db.get(key) || 0) + 1); return db.get(key); }
  if (op === 'EXPIRE') return 1;
  const h = db.get(key) || {};
  if (op === 'HGETALL') return Object.entries(h).flat();
  if (op === 'HSETNX') { if (a[0] in h) return 0; h[a[0]] = a[1]; db.set(key, h); return 1; }
  if (op === 'HSET') { for (let i = 0; i < a.length; i += 2) h[a[i]] = a[i + 1]; db.set(key, h); return 1; }
  if (op === 'HDEL') { const had = a[0] in h; delete h[a[0]]; return had ? 1 : 0; }
  throw new Error(`unexpected ${op}`);
}
globalThis.fetch = async (url, init = {}) => {
  const path = String(url).replace('https://store.test', '');
  const ok = (body) => ({ ok: true, status: 200, json: async () => body });
  if (path.startsWith('/get/')) return ok({ result: run(['GET', decodeURIComponent(path.slice(5))]) });
  const cmd = JSON.parse(init.body);
  return ok(path === '/pipeline' ? cmd.map((c) => ({ result: run(c) })) : { result: run(cmd) });
};
async function call(method, body, token) {
  const res = { setHeader() {}, status(c) { this.code = c; return this; }, end() { return this; }, json(b) { this.body = b; return this; } };
  const headers = { 'x-real-ip': '1.2.3.4', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  await handler({ method, query: method === 'GET' ? body : {}, body: method === 'POST' ? body : {}, headers }, res);
  return res;
}
const send = (events, code = 'Walleye', name = 'Gary') => call('POST', { resource: 'fishcatches', trip: 't1', name, code, events });
const live = trip({ date: isoDay(0), year: Number(isoDay(0).slice(0, 4)) });
const login = createToken('test-secret');

await check('a name with no passcode is refused, never open; the login still works', async () => {
  assert.equal((await send([], '')).code, 401);
  assert.equal((await send([], 'x', 'constructor')).code, 401);
  assert.equal((await call('POST', { resource: 'fishcatches', trip: 't1', events: [] }, login)).code, 200);
});
await check('passcodes are read and set only with the login; blank removes one, the rest stay', async () => {
  const set = (codes, token) => call('POST', { resource: 'fishcodes', codes }, token);
  assert.equal((await call('GET', { resource: 'fishcodes' })).code, 401);
  assert.equal((await set({ Gary: 'hacked' })).code, 401);
  assert.equal((await set({ Gary: '123' }, login)).code, 400);
  assert.equal((await set({ Gary: ' Walleye ', Jeff: 'sauger', Bob: 'perch1' }, login)).code, 200);
  assert.deepEqual((await set({ Bob: '' }, login)).body.codes, { gary: 'walleye', jeff: 'sauger' });
  assert.deepEqual((await call('GET', { resource: 'fishcodes' }, login)).body.codes, { gary: 'walleye', jeff: 'sauger' });
  assert.ok(!JSON.stringify((await call('GET', { resource: 'fishcatches' })).body).includes('walleye'));
});
await check('the passcode ignores capitals and end spaces, a wrong one or another man\'s is 401, and it opens nothing else', async () => {
  assert.equal((await send([], ' WALLEYE ')).code, 200);
  assert.equal((await send([], 'perch')).code, 401);
  assert.equal((await send([], 'sauger')).code, 401);
  assert.equal((await send([], undefined)).code, 200);
  assert.equal((await call('POST', { resource: 'fishcatches', trip: 't1', events: [] })).code, 401);
  assert.equal((await call('POST', { resource: 'fishtrips', trips: [], name: 'Gary', code: 'walleye' })).code, 401);
});
await check('a re-sent fish is stored once, an undone one stays undone, and a Trips save keeps them', async () => {
  db.set('fish:trips', JSON.stringify([live]));
  await send([fish(1), fish(2, { kept: true })]);
  let r = await send([fish(1), fish(3)]);
  assert.equal(r.code, 200);
  assert.equal(r.body.catches.t1.length, 3);
  await send([{ id: fish(3).id, void: true }]);
  r = await send([fish(3)]);
  assert.deepEqual(r.body.catches.t1.map((e) => e.id), [fish(1).id, fish(2).id]);
  assert.equal((await call('POST', { resource: 'fishtrips', trips: [live] }, login)).code, 200);
  r = await call('GET', { resource: 'fishcatches' });
  assert.equal(r.code, 200, 'the read is public');
  assert.equal(r.body.catches.t1.length, 2);
  assert.equal(r.body.trips.length, 1);
});
await check('a passcode logs and undoes only its owner\'s fish; the login anyone\'s', async () => {
  const count = (r) => r.body.catches.t1.length;
  let r = await send([fish(5)], 'sauger', 'Jeff'); // fish(5) is Gary's
  assert.equal(r.body.rejected.length, 1);
  r = await send([{ id: fish(1).id, void: true, name: 'Jeff' }], 'sauger', 'Jeff');
  assert.equal(r.body.rejected.length, 1);
  assert.equal(count(r), 2);
  r = await call('POST', { resource: 'fishcatches', trip: 't1', events: [fish(6, { name: 'Jeff' }), { id: fish(1).id, void: true }] }, login);
  assert.equal(r.body.rejected.length, 0);
  assert.ok(r.body.catches.t1.some((e) => e.name === 'Jeff') && !r.body.catches.t1.some((e) => e.id === fish(1).id));
});
await check('a fish added and undone in one batch ends up undone', async () => {
  const r = await send([{ id: fish(8).id, void: true }, fish(8)]);
  assert.ok(!r.body.catches.t1.some((e) => e.id === fish(8).id));
});
await check('a malformed request is refused whole, an unknown trip per fish', async () => {
  assert.equal((await send([{ id: 'x' }])).code, 400);
  assert.equal((await send('no')).code, 400);
  const r = await call('POST', { resource: 'fishcatches', trip: 'gone', name: 'Gary', code: 'walleye', events: [fish(1)] });
  assert.equal(r.body.rejected.length, 1);
  assert.ok(!db.has('fish:catches:gone'));
});
await check('wrong passcodes run out', async () => {
  let r;
  for (let i = 0; i < 25; i++) r = await send([], 'perch');
  assert.equal(r.code, 429);
});
globalThis.fetch = savedFetch;
for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
Object.assign(process.env, savedEnv);

await check('fish-sw.js stays inside /fish and only answers for the page\'s own files', () => {
  assert.ok(html.includes("register('/fish-sw.js', { scope: '/fish' })"));
  const files = fs.readFileSync(new URL('../fish-sw.js', import.meta.url), 'utf8').match(/const FILES = \[PAGE, (.*?)\]/)[1].match(/'([^']+)'/g).map((f) => f.slice(1, -1));
  for (const f of files) assert.ok(fs.existsSync(new URL(`..${f}`, import.meta.url)), f); // a missing one fails the whole install
  assert.ok(files.includes(html.match(/FISH_ID_IMG = '([^']+)'/)[1]), 'the walleye or sauger picture opens offline');
});

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nall passed');
