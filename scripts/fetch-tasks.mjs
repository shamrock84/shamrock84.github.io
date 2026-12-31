// Read-only CLI: pulls the Tasks card's data straight out of the shared
// store (api/plans.js -> Upstash) instead of the user retyping or
// copy-pasting task text into a chat by hand. Never posts back, so it can't
// collide with a save made from the page — it hits the same GET the page
// itself makes on every load.
//
// Requires SITE_PASSWORD in the environment (the same password api/login.js
// checks) — there is no way to read the store without it, by design (see
// api/plans.js's own comment on why plans are never in the repo). Point at a
// non-default deployment with MYFFL_API_BASE if one is ever needed.
//
// Deliberately does not filter by category — this script only fetches, and
// which categories are worth acting on is a judgment call made by whoever
// reads the output (see CLAUDE.md's note on this script for the current
// standing rule), not something to bake into a read tool that might get
// reused for other categories later. Pass a category on the command line to
// filter this one run.
//
// Usage:
//   SITE_PASSWORD=... node scripts/fetch-tasks.mjs
//   SITE_PASSWORD=... node scripts/fetch-tasks.mjs "Bug"
//   TASK_FILES_DIR=dir SITE_PASSWORD=... node scripts/fetch-tasks.mjs
// The last also downloads each listed task's attachments into dir. Only ever
// locally: this repo is public, so fetch-tasks.yml must not save them as an
// artifact.

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const API_BASE = process.env.MYFFL_API_BASE || 'https://shamrock84-github-io.vercel.app';

async function main() {
	const password = process.env.SITE_PASSWORD;
	if (!password) {
		console.error('SITE_PASSWORD is not set in the environment.');
		process.exitCode = 1;
		return;
	}

	const loginRes = await fetch(`${API_BASE}/api/login`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ password }),
	});
	const loginBody = await loginRes.json();
	if (!loginRes.ok) {
		console.error(`Login failed (${loginRes.status}): ${loginBody.error || 'unknown error'}`);
		process.exitCode = 1;
		return;
	}

	// VIKINGS_TASKS=1 reads the vikings.html Admin tab's own list (api/vikings.js
	// ?resource=tasks, login-gated on GET) instead of myFFL's plans document;
	// BANGERS_TASKS=1 does the same for bangers.html (api/bangers.js), and
	// FAM_TASKS=1 for index.html's Admin tab (api/fam.js).
	// FISH_TASKS=1 for fish.html's (api/fam.js `?resource=fishtasks`), and
	// BOOKS_TASKS=1 for mybooks.html's (api/fam.js `?resource=bookstasks`), and
	// TV_TASKS=1 for mytv.html's (api/fam.js `?resource=tvtasks`), and
	// GAMES_TASKS=1 for mygames.html's (api/fam.js `?resource=gamestasks`), which wins over every other.
	const games = process.env.GAMES_TASKS === '1';
	const tv = !games && process.env.TV_TASKS === '1';
	const books = !tv && process.env.BOOKS_TASKS === '1';
	const fish = !books && process.env.FISH_TASKS === '1';
	const fam = !books && !fish && process.env.FAM_TASKS === '1';
	const bangers = !books && !fish && !fam && process.env.BANGERS_TASKS === '1';
	const vikings = games || tv || books || fish || fam || bangers || process.env.VIKINGS_TASKS === '1';
	const ownTasks = games ? 'fam?resource=gamestasks' : tv ? 'fam?resource=tvtasks' : books ? 'fam?resource=bookstasks' : fish ? 'fam?resource=fishtasks' : `${fam ? 'fam' : bangers ? 'bangers' : 'vikings'}?resource=tasks`;
	const plansRes = await fetch(`${API_BASE}/api/${vikings ? ownTasks : 'plans'}`, {
		headers: { Authorization: `Bearer ${loginBody.token}` },
	});
	const plansBody = await plansRes.json();
	if (!plansRes.ok) {
		console.error(`Fetching plans failed (${plansRes.status}): ${plansBody.error || 'unknown error'}`);
		process.exitCode = 1;
		return;
	}

	const tasks = (vikings ? plansBody.tasks : plansBody.plans?.tasks) || {};
	const categoryFilter = process.argv[2] ? process.argv[2].trim().toLowerCase() : null;
	const entries = Object.entries(tasks).filter(
		([, t]) => !categoryFilter || (t.category || '').trim().toLowerCase() === categoryFilter,
	);
	// order falls back to createdAt the same way taskOrderValue does in
	// myffl.html, for a task written before priority ordering existed.
	entries.sort((a, b) => (a[1].order ?? a[1].createdAt ?? 0) - (b[1].order ?? b[1].createdAt ?? 0));

	if (entries.length === 0) {
		console.log(categoryFilter ? `No tasks in category "${process.argv[2]}".` : 'No tasks.');
		return;
	}

	for (const [id, t] of entries) {
		const status = t.done ? 'done' : 'open';
		const category = t.category ? ` (${t.category})` : '';
		console.log(`[${status}]${category} ${t.text}`);
		for (const f of t.files || []) {
			let where = '';
			if (process.env.TASK_FILES_DIR) {
				const res = await fetch(`${API_BASE}/api/fam?resource=taskfile&id=${f.id}`, { headers: { Authorization: `Bearer ${loginBody.token}` } });
				if (res.ok) {
					// The id keeps two "image.jpg" apart; the name is cut to safe characters.
					const file = path.join(process.env.TASK_FILES_DIR, `${f.id}-${f.name.replace(/[^\w.-]+/g, '_')}`);
					mkdirSync(process.env.TASK_FILES_DIR, { recursive: true });
					writeFileSync(file, Buffer.from(await res.arrayBuffer()));
					where = ` -> ${file}`;
				} else {
					where = ` (download failed: ${res.status})`;
				}
			}
			console.log(`    attachment: ${f.name} (${f.type}, ${Math.ceil(f.size / 1024)} KB)${where}`);
		}
	}
}

main();
