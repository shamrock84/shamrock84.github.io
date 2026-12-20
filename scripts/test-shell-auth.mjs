// Pins the login handoff between a per-app host shell (shells/<key>.html on
// <key>.melbostads.com) and the page it frames (shell-auth.js; why, there).
// What can drift silently:
//  - a page that stops loading shell-auth.js, or writes or clears its token
//    without telling the shell: the login is then lost, or a logout comes
//    back, only on that app's host and only on iOS;
//  - a shell that loses its listener, or answers an origin other than
//    melbostads.com;
//  - the frame taking a token from anything but its parent at an https
//    *.melbostads.com origin, or sending one before it knows that origin.
// shell-auth.js runs in a vm with a fake window; the shells' listener is
// pulled out of each file and run against a fake frame.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
const source = read('shell-auth.js');

// A Storage stand-in with its methods on a prototype, as the real one has,
// so shell-auth.js's write hook (patched on Storage.prototype) sees it.
function makeStorageClass() {
  class FakeStorage {
    constructor(init = {}) { this.map = new Map(Object.entries(init)); }
    get length() { return this.map.size; }
    key(i) { return [...this.map.keys()][i] ?? null; }
    getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
    setItem(k, v) { this.map.set(k, String(v)); }
    removeItem(k) { this.map.delete(k); }
    clear() { this.map.clear(); }
  }
  return FakeStorage;
}
function storage(init = {}) { return new (makeStorageClass())(init); }

// A framed page. `ancestor` is location.ancestorOrigins[0] (undefined: the
// browser has none, as Firefox). `local` is what its localStorage holds when
// the script runs.
function framedPage({ token = null, local = {}, ancestor, top = true } = {}) {
  const posted = [];
  const listeners = {};
  const timers = [];
  let reloads = 0;
  const parent = { postMessage: (data, origin) => posted.push(JSON.parse(JSON.stringify({ data, origin }))) };
  const Storage = makeStorageClass();
  const win = {
    Storage,
    localStorage: new Storage({ ...local, ...(token ? { mflAuthToken: token } : {}) }),
    sessionStorage: new Storage(),
    document: { visibilityState: 'visible' },
    location: { ancestorOrigins: ancestor ? [ancestor] : [], reload: () => { reloads++; } },
    addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
  };
  win.self = win;
  win.parent = top ? parent : win;
  win.top = top ? parent : win;
  const setTimeout = (fn) => { timers.push(fn); return timers.length; };
  const clearTimeout = (id) => { if (id) timers[id - 1] = null; };
  vm.runInContext(source, vm.createContext({ window: win, setTimeout, clearTimeout }));
  const answer = (data, origin = 'https://ffl.melbostads.com', from = parent) => (listeners.message || []).forEach((fn) => fn({ data, origin, source: from }));
  const flush = () => { const t = timers.splice(0); t.forEach((fn) => fn && fn()); };
  const fire = (type) => (listeners[type] || []).forEach((fn) => fn({}));
  const sent = (type) => posted.filter((m) => m.data.type === type);
  return { win, posted, answer, flush, fire, sent, get reloads() { return reloads; } };
}

// Not framed: nothing is sent, and save() is a no-op.
{
  const p = framedPage({ top: false });
  assert.equal(p.posted.length, 0, 'unframed, the page asks nothing');
  p.win.shellAuth.save('t');
  assert.equal(p.posted.length, 0, 'unframed, save sends nothing');
}

// Framed: asks once, with no token in the request.
{
  const p = framedPage({ token: 'mine' });
  assert.deepEqual(JSON.parse(JSON.stringify(p.posted)), [{ data: { type: 'melbostads-auth-get' }, origin: '*' }], 'the request carries no token');
}

// The shell has a token this page lacks: written, then one reload.
{
  const p = framedPage();
  p.answer({ type: 'melbostads-auth', token: 'kept' });
  assert.equal(p.win.localStorage.getItem('mflAuthToken'), 'kept');
  assert.equal(p.reloads, 1, 'reloads so the page reads the token it starts with');
  p.answer({ type: 'melbostads-auth', token: 'kept' });
  assert.equal(p.reloads, 1, 'already holding it, no second reload');
}

// No loop: a reload for a token moments ago is not repeated, in case the
// storage drops the write across the reload.
{
  const p = framedPage();
  p.win.sessionStorage.setItem('shellAuthReloaded', String(Date.now() - 2000));
  p.answer({ type: 'melbostads-auth', token: 'kept' });
  assert.equal(p.reloads, 0, 'no second reload within seconds');
}
// But a tab Safari restores keeps its sessionStorage: an earlier restore in
// the same tab must not stop this one's reload (myTV stayed logged out).
{
  const p = framedPage();
  p.win.sessionStorage.setItem('shellAuthReloaded', String(Date.now() - 3600000));
  p.answer({ type: 'melbostads-auth', token: 'kept' });
  assert.equal(p.reloads, 1, 'an older reload in the same tab does not block this one');
}

// Answers from anywhere else are ignored.
for (const [origin, from, why] of [
  ['https://evil.example', undefined, 'another site'],
  ['http://ffl.melbostads.com', undefined, 'plain http'],
  ['https://melbostads.com.evil.example', undefined, 'a lookalike host'],
  ['https://ffl.melbostads.com', {}, 'a window other than the parent'],
]) {
  const p = framedPage();
  p.answer({ type: 'melbostads-auth', token: 'x' }, origin, from);
  assert.equal(p.win.localStorage.getItem('mflAuthToken'), null, `ignores ${why}`);
  assert.equal(p.reloads, 0);
}

// A token the shell lacks (a login from before) is sent on the first answer,
// to that origin only.
{
  const p = framedPage({ token: 'mine' });
  p.answer({ type: 'melbostads-auth', token: null });
  assert.deepEqual(p.sent('melbostads-auth-set'), [{ data: { type: 'melbostads-auth-set', token: 'mine' }, origin: 'https://ffl.melbostads.com' }]);
  assert.equal(p.reloads, 0);
}

// save(): straight to the ancestor origin when the browser gives it...
{
  const p = framedPage({ ancestor: 'https://tv.melbostads.com' });
  p.win.shellAuth.save('new');
  p.win.shellAuth.save(null);
  assert.deepEqual(JSON.parse(JSON.stringify(p.posted.slice(1))), [
    { data: { type: 'melbostads-auth-set', token: 'new' }, origin: 'https://tv.melbostads.com' },
    { data: { type: 'melbostads-auth-set', token: null }, origin: 'https://tv.melbostads.com' },
  ]);
}
// ...an ancestor that isn't a shell is not trusted...
{
  const p = framedPage({ ancestor: 'https://evil.example' });
  p.win.shellAuth.save('new');
  assert.equal(p.posted.length, 1, 'nothing sent to an unknown framer');
}
// ...else held until the shell has answered, and a logout made meanwhile is
// not undone by the shell's old token.
{
  const p = framedPage();
  p.win.shellAuth.save(null);
  assert.equal(p.posted.length, 1);
  p.answer({ type: 'melbostads-auth', token: 'old' });
  assert.deepEqual(p.sent('melbostads-auth-set'), [{ data: { type: 'melbostads-auth-set', token: null }, origin: 'https://ffl.melbostads.com' }]);
  assert.equal(p.win.localStorage.getItem('mflAuthToken'), null, 'the logout stands');
  assert.equal(p.reloads, 0);
}

// The rest of the storage: a visit that starts empty (Safari) restores the
// shell's copy and reloads once, with the token in the same reload.
{
  const p = framedPage();
  p.answer({ type: 'melbostads-auth', token: 'kept', state: { tvTab: 'admin', 'card-collapsed:tasks': '1', mflAuthToken: 'never' } });
  assert.equal(p.win.localStorage.getItem('tvTab'), 'admin');
  assert.equal(p.win.localStorage.getItem('card-collapsed:tasks'), '1');
  assert.equal(p.win.localStorage.getItem('mflAuthToken'), 'kept', 'the token comes from its own field, never the state');
  assert.equal(p.reloads, 1, 'one reload for both');
}
// Logged out, the state alone still restores.
{
  const p = framedPage();
  p.answer({ type: 'melbostads-auth', token: null, state: { tvTab: 'admin' } });
  assert.equal(p.win.localStorage.getItem('tvTab'), 'admin');
  assert.equal(p.reloads, 1);
}
// Storage that kept its keys is never overwritten from the copy.
{
  const p = framedPage({ local: { tvTab: 'shows' } });
  p.answer({ type: 'melbostads-auth', token: null, state: { tvTab: 'admin', other: 'x' } });
  assert.equal(p.win.localStorage.getItem('tvTab'), 'shows', 'a kept value stands');
  assert.equal(p.win.localStorage.getItem('other'), null, 'nothing is added either');
  assert.equal(p.reloads, 0);
  assert.deepEqual(p.sent('melbostads-state-set').at(-1).data.state, { tvTab: 'shows' }, 'it sends its own instead');
}
// Nothing is sent back before the answer, or an empty visit would overwrite
// the copy it is about to restore; after it, writes follow (debounced), and
// leaving the page sends a pending one at once. The token never rides along.
{
  const p = framedPage();
  p.win.localStorage.setItem('tvTab', 'early');
  p.flush();
  assert.equal(p.sent('melbostads-state-set').length, 0, 'nothing before the answer');
  p.answer({ type: 'melbostads-auth', token: null, state: null });
  assert.equal(p.reloads, 0, 'nothing to restore');
  assert.deepEqual(p.sent('melbostads-state-set').at(-1).data.state, { tvTab: 'early' });
  p.win.localStorage.setItem('tvTab', 'admin');
  p.win.localStorage.setItem('mflAuthToken', 'tok');
  p.win.sessionStorage.setItem('ignored', '1');
  assert.equal(p.sent('melbostads-state-set').length, 1, 'debounced');
  p.flush();
  assert.deepEqual(p.sent('melbostads-state-set').at(-1).data.state, { tvTab: 'admin' }, 'sent, without the token or sessionStorage');
  p.win.localStorage.removeItem('tvTab');
  p.fire('pagehide');
  assert.deepEqual(p.sent('melbostads-state-set').at(-1).data.state, {}, 'pagehide sends a pending write at once');
  assert.ok(p.sent('melbostads-state-set').every((m) => m.origin === 'https://ffl.melbostads.com'), 'only to the shell');
}
// A second answer (anyone replaying one) changes nothing.
{
  const p = framedPage();
  p.answer({ type: 'melbostads-auth', token: null, state: null });
  p.answer({ type: 'melbostads-auth', token: 'x', state: { a: 'b' } });
  assert.equal(p.win.localStorage.getItem('a'), null);
  assert.equal(p.reloads, 0);
}

// Every page loads it, and tells the shell at every write of its token.
for (const f of ['index.html', 'vikings.html', 'myffl.html', 'fish.html', 'mybooks.html', 'mytv.html', 'mygames.html', 'bangers.html']) {
  const html = read(f);
  assert.match(html, /<script src="\/site-switcher\.js" data-site="[a-z]+"><\/script>\n\t*<script src="\/shell-auth\.js"><\/script>/, `${f} loads shell-auth.js in <head>`);
  const lines = html.split('\n');
  lines.forEach((line, i) => {
    if (/localStorage\.setItem\(AUTH_TOKEN_KEY/.test(line)) assert.match(lines[i + 1], /window\.shellAuth\.save\(authToken\)/, `${f}:${i + 1} tells the shell of a login`);
    if (/localStorage\.removeItem\(AUTH_TOKEN_KEY/.test(line)) assert.match(lines[i + 1], /window\.shellAuth\.save\(null\)/, `${f}:${i + 1} tells the shell of a logout`);
  });
}

// Every shell answers the framed page, and only it.
for (const key of ['fam', 'vst', 'ffl', 'fish', 'books', 'tv', 'games', 'bangers']) {
  const html = read(`shells/${key}.html`);
  const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
  const listeners = [];
  const toFrame = [];
  const frameWin = { postMessage: (data, origin) => toFrame.push({ data, origin }) };
  const frame = { contentWindow: frameWin, src: '' };
  const local = storage({ mflAuthToken: 'stored' });
  const ctx = vm.createContext({
    document: { getElementById: () => frame },
    location: { search: '', hash: '' },
    localStorage: local,
    window: { addEventListener: (t, fn) => { if (t === 'message') listeners.push(fn); } },
  });
  vm.runInContext(script, ctx);
  const send = (data, origin = 'https://melbostads.com', from = frameWin) => listeners.forEach((fn) => fn({ data, origin, source: from }));
  send({ type: 'melbostads-auth-get' }, 'https://evil.example');
  send({ type: 'melbostads-auth-get' }, 'https://melbostads.com', {});
  assert.equal(toFrame.length, 0, `shells/${key}.html answers only its frame at melbostads.com`);
  send({ type: 'melbostads-auth-get' });
  assert.deepEqual(JSON.parse(JSON.stringify(toFrame)), [{ data: { type: 'melbostads-auth', token: 'stored', state: null }, origin: 'https://melbostads.com' }], `shells/${key}.html answers with its token`);
  send({ type: 'melbostads-state-set', state: { tvTab: 'admin', mflAuthToken: 'sneaky', bad: 5 } }, 'https://evil.example');
  assert.equal(local.getItem('melbostadsFrameState'), null, `shells/${key}.html takes state only from its frame`);
  send({ type: 'melbostads-state-set', state: { tvTab: 'admin', mflAuthToken: 'sneaky', bad: 5 } });
  send({ type: 'melbostads-auth-get' });
  assert.deepEqual(JSON.parse(JSON.stringify(toFrame.at(-1).data.state)), { tvTab: 'admin' }, `shells/${key}.html keeps the state, strings only, never the token`);
  assert.equal(toFrame.at(-1).data.token, 'stored', 'the state never carries the token');
  send({ type: 'melbostads-auth-set', token: 'x' }, 'https://evil.example');
  assert.equal(local.getItem('mflAuthToken'), 'stored');
  send({ type: 'melbostads-auth-set', token: 'fresh' });
  assert.equal(local.getItem('mflAuthToken'), 'fresh', `shells/${key}.html keeps a login`);
  send({ type: 'melbostads-auth-set', token: null });
  assert.equal(local.getItem('mflAuthToken'), null, `shells/${key}.html forgets on logout`);
}

console.log('test-shell-auth: ok');
