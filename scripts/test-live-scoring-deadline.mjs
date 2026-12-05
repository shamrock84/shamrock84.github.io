// api/live-scoring.js answers by its own deadline even when MFL never does.
//
// Real failure (2026-11-30, Monday night, production): MFL hosts stopped
// answering Vercel's connections, each request cost a 10s connect timeout, and
// an MFL league's names → rates → liveScoring chain stacked three of them. The
// function hit Vercel's 30s maxDuration and the page got a bare 504 for two
// polls out of three, so every league lost its scores, ESPN and Sleeper too.
//
// This drives the real handler with MFL hanging forever on everything but the
// login, and pins that it still answers 200, promptly, with each MFL league
// carrying a deadline error rather than the whole response being lost.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setMflRequestInterval } from './lib/providers.mjs';

process.env.MFL_USERNAME = 'test-user';
process.env.MFL_PASSWORD = 'test-pass';
delete process.env.FANTASYPROS_API_KEY;

let mflHung = 0;
globalThis.fetch = async (input) => {
	const url = String(input);
	if (url.includes('myfantasyleague.com')) {
		if (url.includes('/login')) {
			return new Response('<status>OK</status>', { status: 200, headers: { 'set-cookie': 'MFL_USER_ID=abc; path=/' } });
		}
		mflHung++;
		return new Promise(() => {}); // a host that never answers
	}
	// ESPN, Sleeper and anything else: a fast, unhelpful answer. Their leagues
	// may fail on it; what matters is that they don't wait on MFL.
	return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
};

const mod = await import('../api/live-scoring.js');
setMflRequestInterval(0);
mod.setLiveScoringDeadlineMs(1000);

function fakeRes() {
	const res = { statusCode: null, body: null, headers: {} };
	res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
	res.getHeader = (k) => res.headers[k.toLowerCase()];
	res.status = (code) => { res.statusCode = code; return res; };
	res.json = (body) => { res.body = body; return res; };
	res.end = () => res;
	return res;
}

const res = fakeRes();
const startedAt = Date.now();
await mod.default({ method: 'GET', query: {}, headers: { origin: 'https://melbostads.com' } }, res);
const tookMs = Date.now() - startedAt;

assert.equal(res.statusCode, 200, 'answers 200 with partial data rather than running out the clock');
assert.ok(tookMs < 4000, `answers soon after the 1s deadline, took ${tookMs}ms`);
assert.ok(mflHung > 0, 'the stub really did leave MFL requests hanging');

const config = JSON.parse(readFileSync(new URL('../config/leagues.json', import.meta.url), 'utf8'));
const mflIds = new Set(config.leagues.filter((l) => !l.provider || l.provider === 'mfl').map((l) => String(l.id)));
const mflLeagues = res.body.leagues.filter((l) => mflIds.has(String(l.id)));
assert.ok(mflLeagues.length > 0, 'the config has MFL leagues with live scoring');
for (const l of mflLeagues) {
	assert.equal(l.scoring, null, `${l.name}: no scores`);
	assert.match(l.scoringError, /no answer from MFL within/, `${l.name}: a deadline error, got ${l.scoringError}`);
}

console.log('test-live-scoring-deadline.mjs OK');
process.exit(0); // don't wait on anything the abandoned MFL requests left behind
