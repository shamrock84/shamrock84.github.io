// Commissioner contacts are other people's addresses, and both config/leagues.json
// and data/rosters.json are public, so they live in the private store behind the
// login (CONTACTS_KEY in api/save-leagues.js). What would go wrong silently:
//  - an address written back to either public file;
//  - the save that strips them committing after the store write failed, losing them;
//  - a save that never loaded the contacts wiping the stored ones;
//  - an unauthenticated read.
// GitHub and Upstash are faked; the page's own script runs in a vm.
//
// Run: node scripts/test-commish-contacts.mjs

import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import handler, { serialize, CONTACTS_KEY } from '../api/save-leagues.js';
import { createToken } from '../api/_lib/auth.mjs';
import { serializeSnapshot } from './fetch-rosters.mjs';

const SECRET = 'test-secret';
Object.assign(process.env, { SESSION_SECRET: SECRET, GITHUB_CONTENTS_TOKEN: 'gh-test', KV_REST_API_URL: 'https://kv.test', KV_REST_API_TOKEN: 'kv-test' });
const auth = { authorization: `Bearer ${createToken(SECRET)}` };
const sha = 'a'.repeat(40);

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failures++; console.log(`  FAIL ${name}: ${e.message}`); }
}

const cap = (id, extra = {}) => ({ id, franchiseId: '0001', name: `League ${id}`, type: 'salarycap', ...extra });
const links = [{ type: 'leagues' }];

// One call through the handler. Returns what it answered, stored and committed.
async function call({ method = 'POST', body, headers = auth, fileLeagues = [cap('1')], stored = null, storeDown = false } = {}) {
  const log = [];
  const state = { stored, committed: null };
  const reply = (json, status = 200) => ({ ok: status < 400, status, json: async () => json, text: async () => JSON.stringify(json) });
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('https://kv.test')) {
      if (storeDown) return reply({}, 500);
      if (u.includes('/get/')) { assert.ok(u.endsWith(encodeURIComponent(CONTACTS_KEY))); return reply({ result: state.stored && JSON.stringify(state.stored) }); }
      const [cmd, key, value] = JSON.parse(opts.body);
      assert.deepEqual([cmd, key], ['SET', CONTACTS_KEY]);
      state.stored = JSON.parse(value); log.push('store');
      return reply({ result: 'OK' });
    }
    if (opts.method === 'PUT') {
      state.committed = Buffer.from(JSON.parse(opts.body).content, 'base64').toString('utf8'); log.push('commit');
      return reply({ commit: { sha: 'c' }, content: { sha: 'd' } });
    }
    return reply({ sha, content: Buffer.from(serialize(['x'], fileLeagues, links)).toString('base64') });
  };
  const res = { statusCode: 0, body: null, setHeader() {}, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, end() { return this; } };
  await handler({ method, headers, body }, res);
  return { status: res.statusCode, body: res.body, log, ...state };
}

await check('a read needs a login', async () => {
  const r = await call({ method: 'GET', headers: {}, stored: { 1: 'c@example.com' } });
  assert.equal(r.status, 401);
  assert.ok(!JSON.stringify(r.body).includes('example.com'));
});
await check('a logged-in read returns the contacts', async () => {
  assert.deepEqual((await call({ method: 'GET', stored: { 1: 'c@example.com' } })).body, { contacts: { 1: 'c@example.com' } });
  assert.deepEqual((await call({ method: 'GET' })).body, { contacts: {} });
});
await check('the first save moves addresses out of the file, store first', async () => {
  const r = await call({ fileLeagues: [cap('1', { commishContact: 'c@example.com' })], body: { leagues: [cap('1')], quickLinks: links, commishContacts: {} } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.stored, { 1: 'c@example.com' });
  assert.ok(!r.committed.includes('c@example.com'));
  assert.deepEqual(r.log, ['store', 'commit']);
});
await check('a page cached from before the move has its contact adopted, not published', async () => {
  const r = await call({ stored: { 1: 'old@example.com' }, body: { leagues: [cap('1', { commishContact: 'new@example.com', dues: 5 })], quickLinks: links } });
  assert.deepEqual(r.stored, { 1: 'new@example.com' });
  assert.ok(!r.committed.includes('new@example.com'));
});
await check('a store failure stops the commit', async () => {
  const r = await call({ storeDown: true, fileLeagues: [cap('1', { commishContact: 'c@example.com' })], body: { leagues: [cap('1')], quickLinks: links, commishContacts: {} } });
  assert.equal(r.status, 502);
  assert.equal(r.committed, null);
});
await check('a save with no contact in it works while the store is down', async () => {
  const r = await call({ storeDown: true, body: { leagues: [cap('1', { dues: 5 })], quickLinks: links, commishContacts: {} } });
  assert.equal(r.status, 200);
  assert.ok(r.committed);
});
await check('changes set and clear only their own leagues, without an empty commit', async () => {
  const r = await call({ stored: { 1: 'a@example.com', 2: 'b@example.com' }, body: { leagues: [cap('1')], quickLinks: links, commishContacts: { 1: '', 3: ' slack://channel?id=U1 ' } } });
  assert.deepEqual(r.stored, { 2: 'b@example.com', 3: 'slack://channel?id=U1' });
  assert.equal(r.committed, null);
  assert.equal(r.body.sha, sha);
});
await check('clearing one still in the file does not bring it back', async () => {
  const r = await call({ fileLeagues: [cap('1', { commishContact: 'c@example.com' })], body: { leagues: [cap('1')], quickLinks: links, commishContacts: { 1: '' } } });
  assert.deepEqual(r.stored, {});
});
await check('a malformed contact is refused by league name', async () => {
  const r = await call({ body: { leagues: [cap('1')], quickLinks: links, commishContacts: { 1: 'nope' } } });
  assert.equal(r.status, 400);
  assert.match(r.body.details[0], /^League 1: /);
});
await check('the snapshot never carries a contact', () => {
  const text = serializeSnapshot({ year: 2026, leagues: [{ id: '1', commishContact: 'c@example.com', name: 'A' }] });
  assert.ok(!text.includes('commishContact'));
  assert.deepEqual(JSON.parse(text).leagues, [{ id: '1', name: 'A' }]);
});

// --- the page ---
const html = fs.readFileSync(new URL('../myffl.html', import.meta.url), 'utf8');
const node = () => ({
  children: [], dataset: {}, style: {}, textContent: '', classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
  addEventListener() {}, removeEventListener() {}, setAttribute(k, v) { this[k] = v; }, appendChild(c) { this.children.push(c); return c; },
  insertBefore() {}, remove() {}, focus() {}, querySelector: () => null, querySelectorAll: () => [], closest: () => null,
});
const context = {
  console, setTimeout, clearTimeout, setInterval, clearInterval, TextDecoder, TextEncoder,
  localStorage: { getItem: (k) => (k === 'mflAuthToken' ? 'test-token' : null), setItem() {}, removeItem() {} },
  document: { addEventListener() {}, getElementById: node, createElement: node, createTextNode: node, querySelector: () => null, querySelectorAll: () => [], visibilityState: 'visible', body: node() },
  window: { addEventListener() {} },
  fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
};
vm.createContext(context);
vm.runInContext(html.match(/<script>([\s\S]*)<\/script>/)[1], context);
const run = (code) => JSON.parse(vm.runInContext(`JSON.stringify((() => { ${code} })())`, context));

await check('the page sends only changed contacts, never on a league', () => {
  const p = run(`commishContacts = { 1: 'a@example.com', 2: 'b@example.com' };
    leagueConfig = { leagues: [{ id: '1', commishContact: 'a@example.com' }, { id: '2', commishContact: 'b@example.com' }], quickLinks: [] };
    adminDraft = [{ id: '1', commishContact: 'a@example.com' }, { id: '2' }, { id: '3', commishContact: 'n@example.com' }];
    adminLinksDraft = []; return adminSavePayload();`);
  assert.deepEqual(p.commishContacts, { 2: '', 3: 'n@example.com' });
  assert.deepEqual(p.leagues, [{ id: '1' }, { id: '2' }, { id: '3' }]);
});
await check('the page changes no contact when they never loaded', () => {
  const p = run(`commishContacts = null; adminDraft = [{ id: '1' }, { id: '2' }]; return adminSavePayload();`);
  assert.deepEqual(p.commishContacts, {});
});
await check('the contact link comes from the store, and goes with the login', () => {
  const link = `(() => { const a = buildContractContactLink({ id: '1', name: 'A', players: [{ id: '9', name: 'P' }] }); return a && a.href; })()`;
  const setup = `getContractPlan = () => '2'; commishContacts = { 1: 'a@example.com' };`;
  assert.match(run(`${setup} return ${link};`), /^mailto:a%40example\.com\?/);
  assert.equal(run(`renderGrid = () => {}; doLogout(); return [commishContacts, leagueConfig, ${link}].every((v) => v === null);`), true);
});

console.log(failures ? `\n${failures} check(s) failed.` : '\nAll commissioner contact checks passed.');
process.exit(failures ? 1 : 0);
