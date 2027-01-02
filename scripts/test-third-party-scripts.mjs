// Two security rules that nothing else would notice being broken:
//  - no page loads a script from another host. Every site shares one origin,
//    melbostads.com, and the login token is in its localStorage, so an outside
//    script on ANY page, even a stub with no login, could read it;
//  - every workflow declares top-level `permissions:`. Without it the job token
//    gets the repository default, which may be write access to everything.
//
// Run: node scripts/test-third-party-scripts.mjs

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Files CI's sparse checkout leaves out are skipped there, and read in a full clone.
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0').filter((f) => f && fs.existsSync(path.join(root, f)));
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const TAG = /<script\b[^>]*\bsrc\s*=\s*["']?\s*(?:https?:)?\/\/[^"'\s>]+/gi;
const DYNAMIC = /\.src\s*=\s*["'`](?:https?:)?\/\/[^"'`]+\.js\b/gi;
assert.ok('<script async src="//x.test/a.js">'.match(TAG) && "s.src = '//x.test/a.js'".match(DYNAMIC), 'the patterns match');

const pages = files.filter((f) => f.endsWith('.html'));
assert.ok(pages.includes('myffl.html') && pages.length > 10, 'found the pages');
for (const f of [...pages, ...files.filter((f) => /\.js$/.test(f) && !/^(api|scripts)\//.test(f))]) {
  const text = read(f);
  assert.deepEqual([...(text.match(TAG) || []), ...(text.match(DYNAMIC) || [])], [], `${f} loads a script from another host; host a copy here instead`);
}

const workflows = files.filter((f) => /^\.github\/workflows\/.*\.ya?ml$/.test(f));
assert.ok(workflows.length > 10, 'found the workflows');
for (const f of workflows) {
  const text = read(f);
  assert.match(text, /^permissions:\n(?: +[a-z-]+: (?:read|write|none)\n)+/m, `${f} must set top-level permissions`);
}

console.log(`third-party scripts ok (${pages.length} pages, ${workflows.length} workflows)`);
