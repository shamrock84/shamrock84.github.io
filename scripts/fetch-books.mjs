// Writes data/books.json from the manager's Hardcover library. Orchestration
// only; the reasoning lives in scripts/lib/hardcover.mjs.
//
// Run by .github/workflows/sync-books.yml (HARDCOVER_TOKEN secret).
//
// Unlike the rosters sync, this one fails loudly. It has one source, so a
// failure means the page would be wrong, and the token's lifetime is unknown
// (it isn't a JWT; probe-hardcover.mjs RUN 1): a red run is how an expired
// token gets noticed. On any failure the previous file is left untouched.
//
// `updatedAt` moves only when the books change, so an unchanged library
// writes nothing, makes no commit and starts no Pages deploy.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { fetchHardcoverLibrary, buildBooks, serializeBooks, looksTruncated } from './lib/hardcover.mjs';

const OUT = process.env.BOOKS_PATH || 'data/books.json';
const token = process.env.HARDCOVER_TOKEN || '';

function fail(message) {
  console.log(`::error::${message}`);
  process.exit(1);
}

if (!token.trim()) fail('HARDCOVER_TOKEN is not set; data/books.json left as it was.');

let previous = null;
if (existsSync(OUT)) {
  try { previous = JSON.parse(readFileSync(OUT, 'utf8')); } catch { console.log(`::warning::${OUT} is not valid JSON; it will be replaced.`); }
}

let library;
try {
  library = await fetchHardcoverLibrary(token);
} catch (err) {
  fail(`Hardcover read failed (${err.message}); ${OUT} left as it was. If this says unauthorized, the token has likely expired: make a new one at hardcover.app/account/api and update the HARDCOVER_TOKEN secret.`);
}

if (library.editionError) console.log(`::warning::Edition page counts unavailable (${library.editionError}); Now reading shows the book's page count instead.`);
const next = buildBooks(library.rows, library.editionPages);
const prevCount = previous?.books?.length || 0;
if (looksTruncated(prevCount, next.books.length)) {
  fail(`Hardcover returned ${next.books.length} public books, down from ${prevCount}. Refusing to overwrite ${OUT}; check the account and the token.`);
}

const unchanged = previous
  && JSON.stringify(previous.books) === JSON.stringify(next.books)
  && JSON.stringify(previous.counts) === JSON.stringify(next.counts)
  && previous.hidden === next.hidden;

console.log(`Hardcover: ${library.rows.length} books for ${library.username}; ${next.books.length} public, ${next.hidden} hidden. ${Object.entries(next.counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
if (unchanged) {
  console.log(`No change since ${previous.updatedAt}; ${OUT} not rewritten.`);
  process.exit(0);
}

const snapshot = { version: 1, source: 'hardcover', user: library.username, updatedAt: new Date().toISOString(), ...next };
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, serializeBooks(snapshot));
console.log(`Wrote ${OUT} (${next.books.length} books).`);
