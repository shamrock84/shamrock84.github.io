#!/usr/bin/env node
// Unit tests for YEAR (scripts/lib/providers.mjs), the season every league
// without its own `season` is read from, and for mflLogin's offseason step
// back. YEAR is fixed when the module loads, so each case loads a fresh copy
// under a fake clock. Live scoring never sets league.season, so a wrong YEAR
// takes out every league at once.

import assert from 'node:assert/strict';

delete process.env.MFL_YEAR;
const RealDate = Date;
const realFetch = globalThis.fetch;
let copy = 0;

async function providersAt(iso) {
	const fixed = RealDate.parse(iso);
	globalThis.Date = class extends RealDate {
		constructor(...args) { super(...(args.length ? args : [fixed])); }
		static now() { return fixed; }
	};
	return import(`./lib/providers.mjs?season-year=${copy++}`);
}

const response = (status, text, cookies = []) => ({
	ok: status === 200,
	status,
	url: '',
	headers: { getSetCookie: () => cookies, get: () => null },
	text: async () => text,
	json: async () => ({}),
});

// An MFL where only the given years' sites exist.
function mflWith(years) {
	const asked = [];
	globalThis.fetch = async (url) => {
		const year = String(url).match(/myfantasyleague\.com\/(\d{4})\//)[1];
		asked.push(year);
		return years.includes(year)
			? response(200, '<status>OK</status>', ['MFL_USER_ID=abc; path=/'])
			: response(404, '<H1>Not Found</H1>');
	};
	return asked;
}

try {
	for (const [iso, year] of [
		['2026-12-31T23:59:00Z', '2026'],
		['2027-01-01T00:01:00Z', '2026'], // the break this file exists for
		['2027-01-03T18:00:00Z', '2026'], // week 17 Sunday
		['2027-02-14T20:00:00Z', '2026'], // Super Bowl
		['2027-02-16T12:00:00Z', '2027'],
		['2027-09-12T18:00:00Z', '2027'],
	]) {
		const p = await providersAt(iso);
		assert.equal(p.YEAR, year, `${iso} is the ${year} season`);
		assert.equal(p.seasonOf({ id: '1' }), year);
		assert.equal(p.seasonOf({ id: '1', season: '2025' }), '2025', 'a league with its own season keeps it');
	}

	// New Year's Day: the login asks the site that exists.
	let p = await providersAt('2027-01-01T14:00:00Z');
	let asked = mflWith(['2026']);
	assert.equal(await p.mflLogin('u', 'p'), 'MFL_USER_ID=abc');
	assert.deepEqual(asked, ['2026']);

	// Offseason, new site not open: step back, and global lookups follow.
	p = await providersAt('2027-02-16T12:00:00Z');
	asked = mflWith(['2026']);
	assert.equal(await p.mflLogin('u', 'p'), 'MFL_USER_ID=abc');
	assert.equal(p.YEAR, '2026');
	await p.mflGet('/export?TYPE=injuries&JSON=1', 'c');
	assert.deepEqual(asked, ['2027', '2026', '2026']);

	// Offseason, new site open: no step back.
	p = await providersAt('2027-03-15T12:00:00Z');
	asked = mflWith(['2026', '2027']);
	await p.mflLogin('u', 'p');
	assert.deepEqual(asked, ['2027']);

	// Neither site answers: one step back, then the error.
	p = await providersAt('2027-02-16T12:00:00Z');
	asked = mflWith([]);
	await assert.rejects(() => p.mflLogin('u', 'p'), /did not return a session cookie/);
	assert.deepEqual(asked, ['2027', '2026']);

	// In season a missing site is an error, never last year's data.
	p = await providersAt('2027-10-10T12:00:00Z');
	asked = mflWith(['2026']);
	await assert.rejects(() => p.mflLogin('u', 'p'), /did not return a session cookie/);
	assert.deepEqual(asked, ['2027']);
} finally {
	globalThis.Date = RealDate;
	globalThis.fetch = realFetch;
}

console.log('season year: all checks passed');
