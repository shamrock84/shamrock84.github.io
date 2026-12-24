// Recounts myFFL's Problems Digest after a sync and saves the number for the
// badge on myFFL's logo in the header switcher (site-switcher.js; stored by
// api/fam.js `resource=sitebadges`). Without this the count was only as fresh
// as the last time someone opened myFFL. Run by sync-fantasy-rosters.yml's
// report-problems job; the page still posts its own count when it is open.
//
// The digest's rules live only in myffl.html, so this runs that page's own
// script in a vm with the browser stubbed (as test-problems-digest.mjs does)
// rather than keeping a copy that would drift. It feeds the page what a
// logged-in load would have: the committed snapshot, the stored plans (the
// dismissed rows are in there) and the live game states, then asks its
// leagueProblemCounts(). Nothing is counted from a missing input: a failed
// read exits 1 and the last count stands.
//
// The count is never printed: this repository's Actions logs are public, and
// the digest is login-only.
//
// Usage: SITE_PASSWORD=... node scripts/report-problems.mjs

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const API_BASE = process.env.MYFFL_API_BASE || 'https://shamrock84-github-io.vercel.app';
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function fakeElement() {
	return {
		value: '', textContent: '', disabled: false, dataset: {}, style: {},
		classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
		addEventListener() {}, removeEventListener() {},
		appendChild: (child) => child, removeChild: (child) => child,
		insertBefore: (child) => child, remove() {}, focus() {}, setAttribute() {}, removeAttribute() {},
		querySelector: () => null, querySelectorAll: () => [], closest: () => null,
	};
}

// The digest's undismissed row count, summed over the leagues.
export function countProblems({ html, snapshot, games, plans }) {
	const stored = new Map();
	const context = {
		console: { log() {}, warn() {}, error() {} },
		localStorage: {
			getItem: (k) => (stored.has(k) ? stored.get(k) : null),
			setItem: (k, v) => { stored.set(k, String(v)); },
			removeItem: (k) => { stored.delete(k); },
		},
		// No timers: the page's polling would keep this process alive.
		setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
		document: {
			addEventListener() {},
			getElementById: () => fakeElement(),
			createElement: () => fakeElement(),
			createTextNode: () => fakeElement(),
			querySelector: () => null,
			querySelectorAll: () => [],
			visibilityState: 'visible',
			body: fakeElement(),
		},
		window: { addEventListener() {} },
		// The page's own load goes nowhere; its data is set below.
		fetch: () => new Promise(() => {}),
		input: JSON.stringify({ snapshot, games, plans }),
	};
	vm.createContext(context);
	vm.runInContext(html.match(/<script>([\s\S]*)<\/script>/)[1], context);
	// The page's state is in `let` bindings, reachable only from inside.
	return vm.runInContext(`(() => {
		const given = JSON.parse(input);
		authToken = 'sync';
		writePlansLocal(given.plans);
		pageData = given.snapshot;
		liveGames = given.games;
		gameStatesAttempted = true;
		invalidateProblemCounts();
		return Object.values(leagueProblemCounts()).reduce((n, c) => n + c, 0);
	})()`, context);
}

async function request(what, url, init = {}) {
	const res = await fetch(`${API_BASE}${url}`, { ...init, signal: AbortSignal.timeout(30000) });
	const body = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(`${what} failed (${res.status}): ${body.error || 'unknown error'}`);
	return body;
}

async function main() {
	const password = process.env.SITE_PASSWORD;
	if (!password) throw new Error('SITE_PASSWORD is not set in the environment.');
	const snapshot = JSON.parse(fs.readFileSync(path.join(root, 'data/rosters.json'), 'utf8'));
	if (!snapshot.leagues || !snapshot.leagues.length) throw new Error('The snapshot has no leagues.');

	const json = { 'Content-Type': 'application/json' };
	const { token } = await request('Login', '/api/login', { method: 'POST', headers: json, body: JSON.stringify({ password }) });
	const auth = { Authorization: `Bearer ${token}` };
	const [{ plans }, { games }] = await Promise.all([
		request('Reading the plans', '/api/plans', { headers: auth }),
		request('Reading the game states', '/api/live-scoring?gamesOnly=1'),
	]);
	if (!plans || !games) throw new Error('The plans or the game states came back empty.');

	const problems = countProblems({ html: fs.readFileSync(path.join(root, 'myffl.html'), 'utf8'), snapshot, games, plans });
	await request('Saving the count', '/api/fam', { method: 'POST', headers: { ...json, ...auth }, body: JSON.stringify({ resource: 'sitebadges', problems }) });
	console.log('Problem count updated.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
