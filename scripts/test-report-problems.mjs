// Pins scripts/report-problems.mjs: it reaches into myffl.html's script by name
// (writePlansLocal, pageData, liveGames, gameStatesAttempted,
// leagueProblemCounts), so a rename there would break the sync's badge count
// with nothing on the page looking wrong. The digest's own rules are
// test-problems-digest.mjs's.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { countProblems } from './report-problems.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const html = fs.readFileSync(path.join(root, 'myffl.html'), 'utf8');

const starter = (id, position, injuryStatus) => ({ id, name: `P${id}`, position, team: id === '1' ? 'BUF' : 'MIN', status: 'ROSTER', bye: '8', injuryStatus });
const base = { season: '2026', draftInProgress: false, lineupWeek: '1', startingLineup: '1 QB, 1 RB' };
// No weeklyRolloverCutoff: nothing is held, whatever day the suite runs.
const snapshot = {
	year: 2026,
	leagues: [
		{ ...base, id: 'A', name: 'A', starters: ['1', '2'], players: [starter('1', 'QB', 'O'), starter('2', 'RB', 'IR')] },
		{ ...base, id: 'B', name: 'B', starters: ['1', '2'], players: [starter('1', 'QB', null), starter('2', 'RB', null)], error: 'HTTP 500' },
	],
};
const count = (games, plans) => countProblems({ html, snapshot, games, plans });

assert.equal(count({}, {}), 3, 'two injured starters and a failing sync, across leagues');
assert.equal(count({}, { digestDismissals: { A: { 'injury:1': '1' } } }), 2, 'a dismissed row is not counted');
assert.equal(count({ BUF: { state: 'in' } }, {}), 2, 'a starter whose game has begun is not counted');
assert.equal(countProblems({ html, snapshot: { year: 2026, leagues: [snapshot.leagues[1]].map((l) => ({ ...l, error: undefined })) }, games: {}, plans: {} }), 0);

console.log('report problems ok');
