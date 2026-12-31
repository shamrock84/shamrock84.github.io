// Read-only CLI: every site's open tasks in one read, with their attachments.
// What the scheduled task sweep uses (CLAUDE.md, "Working through the Tasks
// card"). fetch-tasks.mjs is the older one-site version behind fetch-tasks.yml.
//
// No password: the server takes a read-only key (TASKS_READ_KEY in Vercel,
// tasksKeyOk in api/_lib/auth.mjs) in the X-Tasks-Key header. In the
// "Shamrock84" cloud environment the network proxy adds that header, so the key
// is never in the session; elsewhere set TASKS_READ_KEY. Node ignores the
// proxy, and so sends no key, unless NODE_USE_ENV_PROXY=1 is set.
//
// Never run this in a workflow: the repo is public and so are its logs.
//
// Usage: NODE_USE_ENV_PROXY=1 node scripts/fetch-all-tasks.mjs [attachments dir]

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const API = `${process.env.MYFFL_API_BASE || 'https://shamrock84-github-io.vercel.app'}/api/fam`;
const headers = process.env.TASKS_READ_KEY ? { 'X-Tasks-Key': process.env.TASKS_READ_KEY } : {};
const dir = process.argv[2];
// site-switcher.js's keys. A site missing here prints under its key.
const NAMES = { fam: 'myFAM', vst: 'myVST', ffl: 'myFFL', fish: 'myFish', books: 'myBooks', tv: 'myTV', games: 'myGames', bangers: 'myBangers' };

if (process.env.GITHUB_ACTIONS) {
	console.error('Not in a workflow: its log is public.');
	process.exit(1);
}

const res = await fetch(`${API}?resource=alltasks`, { headers });
const body = await res.json().catch(() => ({}));
if (!res.ok || !body.sites) {
	console.error(`Fetching tasks failed (${res.status}): ${body.error || 'unknown error'}${res.status === 401 ? '\nThe read-only key was missing or wrong. See this script\'s header.' : ''}`);
	process.exit(1);
}

let failed = 0;
for (const [site, tasks] of Object.entries(body.sites)) {
	const list = Object.values(tasks).sort((a, b) => (a.order ?? a.createdAt ?? 0) - (b.order ?? b.createdAt ?? 0));
	console.log(`\n== ${NAMES[site] || site}: ${list.length} open`);
	for (const t of list) {
		console.log(`[${t.category || 'no category'}] ${t.text}`);
		for (const f of t.files || []) {
			let where = '';
			if (dir) {
				const got = await fetch(`${API}?resource=taskfile&id=${encodeURIComponent(f.id)}`, { headers });
				if (got.ok) {
					// The id keeps two "image.jpg" apart; the name is cut to safe characters.
					const file = path.join(dir, `${f.id}-${f.name.replace(/[^\w.-]+/g, '_')}`);
					mkdirSync(dir, { recursive: true });
					writeFileSync(file, Buffer.from(await got.arrayBuffer()));
					where = ` -> ${file}`;
				} else {
					failed++;
					where = ` (download failed: ${got.status})`;
				}
			}
			console.log(`    attachment: ${f.name} (${f.type}, ${Math.ceil(f.size / 1024)} KB)${where}`);
		}
	}
}
if (failed) process.exitCode = 1;
