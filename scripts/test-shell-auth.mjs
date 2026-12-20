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

function storage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    map: m,
  };
}

// A framed page. `ancestor` is location.ancestorOrigins[0] (undefined: the
// browser has none, as Firefox).
function framedPage({ token = null, ancestor, top = true } = {}) {
  const posted = [];
  const listeners = [];
  let reloads = 0;
  const parent = { postMessage: (data, origin) => posted.push({ data, origin }) };
  const win = {
    localStorage: storage(token ? { mflAuthToken: token } : {}),
    sessionStorage: storage(),
    location: { ancestorOrigins: ancestor ? [ancestor] : [], reload: () => { reloads++; } },
    addEventListener: (type, fn) => { if (type === 'message') listeners.push(fn); },
  };
  win.self = win;
  win.parent = top ? parent : win;
  win.top = top ? parent : win;
  vm.runInContext(source, vm.createContext({ window: win }));
  const answer = (data, origin = 'https://ffl.melbostads.com', from = parent) => listeners.forEach((fn) => fn({ data, origin, source: from }));
  return { win, posted, answer, get reloads() { return reloads; } };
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
  assert.deepEqual(JSON.parse(JSON.stringify(p.posted.at(-1))), { data: { type: 'melbostads-auth-set', token: 'mine' }, origin: 'https://ffl.melbostads.com' });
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
  assert.deepEqual(JSON.parse(JSON.stringify(p.posted.at(-1))), { data: { type: 'melbostads-auth-set', token: null }, origin: 'https://ffl.melbostads.com' });
  assert.equal(p.win.localStorage.getItem('mflAuthToken'), null, 'the logout stands');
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
  assert.deepEqual(JSON.parse(JSON.stringify(toFrame)), [{ data: { type: 'melbostads-auth', token: 'stored' }, origin: 'https://melbostads.com' }], `shells/${key}.html answers with its token`);
  send({ type: 'melbostads-auth-set', token: 'x' }, 'https://evil.example');
  assert.equal(local.getItem('mflAuthToken'), 'stored');
  send({ type: 'melbostads-auth-set', token: 'fresh' });
  assert.equal(local.getItem('mflAuthToken'), 'fresh', `shells/${key}.html keeps a login`);
  send({ type: 'melbostads-auth-set', token: null });
  assert.equal(local.getItem('mflAuthToken'), null, `shells/${key}.html forgets on logout`);
}

console.log('test-shell-auth: ok');
