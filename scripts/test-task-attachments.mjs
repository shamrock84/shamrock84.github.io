// Pins files attached to a task (task-attachments.js, api/_lib/taskfiles.mjs).
// What can drift silently:
//  - the reads: tasks are private, so an attachment served without a login would
//    publish a screenshot of whatever the manager pasted;
//  - a device holding an older copy of a task deleting its files by moving or
//    editing it (an absent `files` means "not mentioned", `[]` means none);
//  - bytes left behind, or taken away while still referenced;
//  - a page missing the script or a call, where the card just has no 📎.
//
// Run: node scripts/test-task-attachments.mjs

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createToken } from '../api/_lib/auth.mjs';
import { MAX_FILE_BYTES, MAX_FILES_PER_TASK, PART_CHARS, fileKey } from '../api/_lib/taskfiles.mjs';
import fam from '../api/fam.js';
import vikings from '../api/vikings.js';
import bangers from '../api/bangers.js';
import plans, { validateTasks, mergeTasks } from '../api/plans.js';

process.env.SESSION_SECRET = 'test-secret';
process.env.KV_REST_API_URL = 'https://store.test';
process.env.KV_REST_API_TOKEN = 't';
const token = createToken('test-secret');

// Upstash, as far as these endpoints use it.
const db = new Map();
const run = ([cmd, key, ...rest]) => {
  if (cmd === 'SET') { db.set(key, rest[0]); return 'OK'; }
  if (cmd === 'GET') return db.get(key) ?? null;
  if (cmd === 'DEL') return [key, ...rest].filter((k) => db.delete(k)).length;
  throw new Error(`unexpected ${cmd}`);
};
globalThis.fetch = async (url, init = {}) => {
  const u = new URL(url);
  const [, op, key] = u.pathname.split('/');
  let out;
  if (op === 'get') out = { result: run(['GET', decodeURIComponent(key)]) };
  else if (op === 'set') out = { result: run(['SET', decodeURIComponent(key), init.body]) };
  else if (op === 'pipeline') out = JSON.parse(init.body).map((c) => ({ result: run(c) }));
  else out = { result: run(JSON.parse(init.body)) };
  return new Response(JSON.stringify(out));
};

async function call(handler, method, { query, body, auth = token, key } = {}) {
  const res = { code: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, end(b) { this.bytes = b; return this; } };
  await handler({ method, query: query || {}, body: body || {}, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(key ? { 'x-tasks-key': key } : {}) } }, res);
  return res;
}
const upload = async (bytes, name = 'shot.png', type = 'image/png') => call(fam, 'POST', { body: { resource: 'taskfile', name, type, data: Buffer.from(bytes).toString('base64') } });
const read = (id, auth) => call(fam, 'GET', { query: { resource: 'taskfile', id }, auth });
const fileKeys = () => [...db.keys()].filter((k) => k.startsWith('taskfile:'));

let failures = 0;
async function check(name, fn) {
  db.clear();
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failures++; console.log(`  FAIL ${name} — ${e.message}`); }
}

await check('a file needs a login to store, read or remove', async () => {
  const { body } = await upload('hello');
  assert.equal((await read(body.file.id, null)).code, 401);
  assert.equal((await read(body.file.id, 'bogus')).code, 401);
  assert.equal((await call(fam, 'POST', { auth: null, body: { resource: 'taskfile', data: 'aGk=' } })).code, 401);
  assert.equal((await call(fam, 'POST', { auth: null, body: { resource: 'taskfile', remove: body.file.id } })).code, 401);
  assert.equal(String((await read(body.file.id)).bytes), 'hello');
});

await check('a file at the limit survives being split; one byte more is refused', async () => {
  const big = Buffer.alloc(MAX_FILE_BYTES, 0).map((_, i) => (i * 31) % 251);
  const { code, body } = await upload(big);
  assert.equal(code, 200);
  assert.equal(body.file.size, MAX_FILE_BYTES);
  assert.ok(fileKeys().length > 2 && [...db.values()].every((v) => v.length <= PART_CHARS + 200));
  assert.ok(big.equals((await read(body.file.id)).bytes));
  await call(fam, 'POST', { body: { resource: 'taskfile', remove: body.file.id } });
  assert.deepEqual(fileKeys(), [], 'every part goes');
  assert.equal((await upload(Buffer.alloc(MAX_FILE_BYTES + 1))).code, 413);
  assert.deepEqual(fileKeys(), []);
});

await check('only pictures are served as themselves; HTML and SVG are a download', async () => {
  const type = async (t) => (await read((await upload('x', 'f', t)).body.file.id)).headers['Content-Type'];
  assert.equal(await type('image/png'), 'image/png');
  for (const t of ['text/html', 'image/svg+xml', 'nonsense']) assert.equal(await type(t), 'application/octet-stream');
});

await check('bad data and unknown ids are refused', async () => {
  for (const data of [undefined, '', 'abc', '<html', 5]) assert.equal((await call(fam, 'POST', { body: { resource: 'taskfile', data } })).code, 400);
  assert.equal((await read('a'.repeat(24))).code, 404);
  assert.equal((await read('../fam:tasks')).code, 404);
  assert.equal((await call(fam, 'POST', { body: { resource: 'taskfile', remove: 'fam:tasks' } })).code, 400);
});

const KEY = 'k'.repeat(40);
await check('the read-only key opens the two reads and nothing else', async () => {
  const id = (await upload('hello')).body.file.id;
  const get = (handler, query, key) => call(handler, 'GET', { query, auth: null, key }).then((r) => r.code);
  assert.equal(await get(fam, { resource: 'alltasks' }, KEY), 401, 'no key configured');
  process.env.TASKS_READ_KEY = 'short';
  assert.equal(await get(fam, { resource: 'alltasks' }, 'short'), 401, 'a short key counts as none');
  process.env.TASKS_READ_KEY = KEY;
  for (const bad of [undefined, '', 'x'.repeat(40)]) assert.equal(await get(fam, { resource: 'alltasks' }, bad), 401);
  assert.equal(await get(fam, { resource: 'alltasks' }, KEY), 200);
  assert.equal(await get(fam, { resource: 'taskfile', id }, KEY), 200);
  for (const resource of ['tasks', 'fishtasks', 'sitebadges']) assert.equal(await get(fam, { resource }, KEY), 401, resource);
  assert.equal(await get(plans, {}, KEY), 401);
  assert.equal(await get(vikings, { resource: 'tasks' }, KEY), 401);
  for (const body of [{ resource: 'taskfile', data: 'aGk=' }, { resource: 'taskfile', remove: id }, { resource: 'tasks', tasks: { t1: null } }]) {
    assert.equal((await call(fam, 'POST', { auth: null, key: KEY, body })).code, 401);
  }
  assert.equal((await call(fam, 'POST', { body: { resource: 'alltasks' } })).code, 400);
  delete process.env.TASKS_READ_KEY;
});

const base = { text: 'Fix it', category: 'Bug', done: false, order: 1, createdAt: 1, completedAt: null };

await check('a task carries only well-formed file references', async () => {
  const ref = { id: 'b'.repeat(24), name: 'a.png', type: 'image/png', size: 5 };
  assert.deepEqual(validateTasks({ t1: { ...base, files: [ref] } }), []);
  assert.deepEqual(validateTasks({ t1: { ...base, files: [] } }), []);
  for (const files of [{}, null, [null], [{ ...ref, id: 'fam:tasks' }], Array(MAX_FILES_PER_TASK + 1).fill(ref)]) assert.equal(validateTasks({ t1: { ...base, files } }).length, 1);
  assert.deepEqual(mergeTasks({}, { t1: { ...base, files: [{ ...ref, extra: 1 }] } }).t1.files, [ref]);
  assert.ok(!('files' in mergeTasks({}, { t1: { ...base, files: [] } }).t1));
});

// Each site's own save and read of one task.
const patchSite = (handler, resource) => ({
  save: async (task) => call(handler, 'POST', { body: { resource, tasks: { t1: task } } }),
  load: async () => (await call(handler, 'GET', { query: { resource } })).body.tasks,
});
const SITES = {
  vikings: patchSite(vikings, 'tasks'),
  bangers: patchSite(bangers, 'tasks'),
  ...Object.fromEntries(['tasks', 'fishtasks', 'bookstasks', 'tvtasks', 'gamestasks'].map((r) => [`fam ${r}`, patchSite(fam, r)])),
  myffl: {
    save: async (task) => call(plans, 'POST', { body: { mode: 'replace', plans: { tasks: task ? { t1: task } : {} } } }),
    load: async () => (await call(plans, 'GET')).body.plans.tasks,
  },
};
for (const [name, site] of Object.entries(SITES)) {
  await check(`${name}: files are kept by a save that doesn't mention them, and go with the reference`, async () => {
    const a = (await upload('one')).body.file, b = (await upload('two')).body.file;
    assert.equal((await site.save({ ...base, files: [a, b] })).code, 200);
    await site.save({ ...base, order: 2 }); // a device that never saw them
    assert.deepEqual((await site.load()).t1.files, [a, b]);
    assert.equal((await read(a.id)).code, 200);
    await site.save({ ...base, files: [b] });
    assert.equal((await read(a.id)).code, 404);
    assert.equal((await read(b.id)).code, 200);
    await site.save({ ...base, files: [] });
    assert.ok(!('files' in (await site.load()).t1));
    assert.deepEqual(fileKeys(), []);
    const d = (await upload('four')).body.file;
    await site.save({ ...base, files: [d] });
    await site.save({ ...base, done: true });
    assert.ok(!('files' in (await site.load()).t1));
    assert.deepEqual(fileKeys(), [], 'completing the task deletes its file');
    const c = (await upload('three')).body.file;
    await site.save({ ...base, files: [c] });
    await site.save(null);
    assert.deepEqual(await site.load(), {});
    assert.deepEqual(fileKeys(), [], 'deleting the task deletes its file');
  });
}

await check('alltasks answers every site, open tasks only, and nothing else of the plans', async () => {
  for (const site of Object.values(SITES)) await site.save({ ...base });
  db.set('fish:tasks', JSON.stringify({ t1: base, t2: { ...base, done: true } }));
  db.set('myffl:plans', JSON.stringify({ tasks: { t1: base }, contractPlans: { a: { b: '3' } } }));
  const { body } = await call(fam, 'GET', { query: { resource: 'alltasks' } });
  assert.deepEqual(Object.keys(body), ['sites']);
  assert.deepEqual(Object.keys(body.sites).sort(), ['bangers', 'books', 'fam', 'ffl', 'fish', 'games', 'tv', 'vst']);
  for (const tasks of Object.values(body.sites)) assert.deepEqual(Object.keys(tasks), ['t1']);
});

const source = (f) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
await check('every page with a Tasks card loads the script and makes every call', () => {
  for (const f of ['index.html', 'vikings.html', 'myffl.html', 'fish.html', 'mybooks.html', 'mytv.html', 'mygames.html', 'bangers.html']) {
    const html = source(f);
    assert.ok(html.includes('<script src="/task-attachments.js"></script>'), `${f} doesn't load it`);
    const calls = ['taskFiles?.init(', "taskFiles?.picker('new'", 'taskFiles?.picker(id', 'taskFiles?.attach(row, id)', "taskFiles?.send('new'", 'taskFiles?.send(id, id)', 'taskFiles?.removals(id)', 'taskFiles?.clear(id)'];
    if (f !== 'myffl.html') calls.push('taskFiles?.keepTyping(');
    for (const c of calls) assert.equal(html.split(c).length, 2, `${f}: ${c}`);
  }
  assert.ok(source('fish-sw.js').includes("'/task-attachments.js'"), 'myFish keeps it for offline');
});
await check('the page and the server agree on the limits', () => {
  const js = source('task-attachments.js');
  assert.equal(js.match(/MAX_FILE_BYTES = (\d+) \* 1024 \* 1024/)[1] * 1024 * 1024, MAX_FILE_BYTES);
  assert.equal(Number(js.match(/MAX_FILES = (\d+)/)[1]), MAX_FILES_PER_TASK);
});

if (failures) { console.log(`\n${failures} failed`); process.exit(1); }
console.log('\nAll task attachment checks passed.');
