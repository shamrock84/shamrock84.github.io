// Files attached to a task on any site's Tasks card (task-attachments.js on the
// page side). One store for all eight sites, reached through api/fam.js as
// `resource=taskfile`, because the Vercel function cap is spent.
//
// A task carries only references: `files: [{ id, name, type, size }]`. The bytes
// live in Upstash, never the repo, since tasks are private: a meta record at
// `taskfile:<id>` and the base64 split across `taskfile:<id>:<n>`, so no single
// store request is large. The meta is written last, so a half-finished upload
// reads as "not there" rather than as a cut-off file.
//
// Reads need the login like the tasks themselves, which is why the page fetches
// a file with its token instead of pointing an <img> at it.
//
// A reference that leaves the task list takes its bytes with it
// (deleted, or completed: mergeTasks in plans.js keeps no files on a done task;
// releaseDroppedFiles, called after every task write in plans.js, vikings.js,
// bangers.js and fam.js). An absent `files` means "not mentioned", never "none":
// a device holding a copy of the task from before the file was attached would
// otherwise delete it by moving the task. Removing the last one is an
// explicit `[]` (keepUnmentionedFiles).

import { randomBytes } from 'node:crypto';
import { storeGet, storeSet, storeReleaseAll } from './store.mjs';

export const MAX_FILES_PER_TASK = 5;
// Base64 adds a third, and Vercel refuses a request body over 4.5MB.
export const MAX_FILE_BYTES = 3 * 1024 * 1024;
export const PART_CHARS = 800 * 1024;
const MAX_PARTS = Math.ceil((Math.ceil(MAX_FILE_BYTES / 3) * 4) / PART_CHARS);
const MAX_NAME_LENGTH = 120;
const FILE_ID = /^[a-f0-9]{24}$/;
const MIME = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;
// Served as themselves; anything else (HTML and SVG can carry script) goes out
// as a plain download.
const INLINE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

export const isFileId = (id) => typeof id === 'string' && FILE_ID.test(id);
export const fileKey = (id) => `taskfile:${id}`;
const partKey = (id, n) => `taskfile:${id}:${n}`;
const cleanName = (name) => String(name || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_NAME_LENGTH) || 'file';
const cleanType = (type) => (typeof type === 'string' && type.length <= 100 && MIME.test(type) ? type.toLowerCase() : 'application/octet-stream');

// Messages for one task's `files`, empty when it is valid or absent.
export function validateTaskFiles(files, at) {
  if (files === undefined) return [];
  if (!Array.isArray(files)) return [`${at} must be a list`];
  if (files.length > MAX_FILES_PER_TASK) return [`${at} has more than ${MAX_FILES_PER_TASK} entries`];
  const bad = files.some((f) => !f || typeof f !== 'object' || !isFileId(f.id)
    || typeof f.name !== 'string' || f.name.length > MAX_NAME_LENGTH || typeof f.type !== 'string' || typeof f.size !== 'number');
  return bad ? [`${at} has an entry that is not a file reference`] : [];
}

// The stored shape: known fields only.
export function normalizeTaskFiles(files) {
  return (Array.isArray(files) ? files : [])
    .filter((f) => f && isFileId(f.id))
    .map((f) => ({ id: f.id, name: cleanName(f.name), type: cleanType(f.type), size: Number(f.size) || 0 }));
}

// Pure: `incoming` with the stored files put back on any task that doesn't
// mention them.
export function keepUnmentionedFiles(stored, incoming) {
  const out = { ...(incoming || {}) };
  for (const [id, task] of Object.entries(out)) {
    const had = stored && stored[id] && stored[id].files;
    if (had && task && typeof task === 'object' && task.files === undefined) out[id] = { ...task, files: had };
  }
  return out;
}

const fileIds = (tasks) => Object.values(tasks || {}).flatMap((t) => (t && Array.isArray(t.files) ? t.files.map((f) => f.id) : []));

export function droppedFileIds(before, after) {
  const kept = new Set(fileIds(after));
  return fileIds(before).filter((id) => isFileId(id) && !kept.has(id));
}

async function removeFiles(store, ids) {
  await storeReleaseAll(store, ids.flatMap((id) => [fileKey(id), ...Array.from({ length: MAX_PARTS }, (_, n) => partKey(id, n))]));
}

// After the task list is saved. Best effort: a leftover file only costs space.
export async function releaseDroppedFiles(store, before, after) {
  const ids = droppedFileIds(before, after);
  if (ids.length) await removeFiles(store, ids).catch(() => {});
}

// GET ?resource=taskfile&id=…        → the bytes
// POST { resource, name, type, data } → { file: reference } (data is base64)
// POST { resource, remove: id }       → for an upload whose task went away first
// The caller has already checked the login.
export async function handleTaskFile(req, res, store) {
  if (req.method === 'GET') {
    const id = req.query && req.query.id;
    const meta = isFileId(id) ? await storeGet(store, fileKey(id)) : null;
    const parts = meta ? await Promise.all(Array.from({ length: meta.parts }, (_, n) => storeGet(store, partKey(id, n)))) : [];
    if (!meta || parts.some((p) => typeof p !== 'string')) { res.status(404).json({ error: 'That file is no longer stored.' }); return; }
    res.setHeader('Content-Type', INLINE_TYPES.has(meta.type) ? meta.type : 'application/octet-stream');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200);
    res.end(Buffer.from(parts.join(''), 'base64'));
    return;
  }
  const body = req.body || {};
  if (body.remove !== undefined) {
    if (!isFileId(body.remove)) { res.status(400).json({ error: 'Nothing was removed — not a file id.' }); return; }
    await removeFiles(store, [body.remove]);
    res.status(200).json({ removed: body.remove });
    return;
  }
  const data = body.data;
  if (typeof data !== 'string' || !data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    res.status(400).json({ error: 'Nothing was saved — the file was empty or unreadable.' });
    return;
  }
  const size = (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (size > MAX_FILE_BYTES) {
    res.status(413).json({ error: `Nothing was saved — files can be up to ${MAX_FILE_BYTES / 1024 / 1024} MB.` });
    return;
  }
  const file = { id: randomBytes(12).toString('hex'), name: cleanName(body.name), type: cleanType(body.type), size };
  const parts = [];
  for (let i = 0; i < data.length; i += PART_CHARS) parts.push(data.slice(i, i + PART_CHARS));
  await Promise.all(parts.map((p, n) => storeSet(store, partKey(file.id, n), p)));
  await storeSet(store, fileKey(file.id), { ...file, parts: parts.length });
  res.status(200).json({ file });
}
