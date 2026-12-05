// Pins the depth charts' split out of data/rosters.json into
// data/depth-charts.json (DEPTH_CHARTS_PATH in fetch-rosters.mjs,
// loadDepthCharts in myffl.html). Each failure here is silent in production:
//   - depthCharts creeping back onto the snapshot's `output` object puts ~33KB
//     gzipped back on every page load, with nothing visibly wrong;
//   - serializeDepthCharts changing shape breaks the page, which assigns the
//     parsed file to pageData.depthCharts as is;
//   - dropping a loadDepthCharts call leaves the NFL tab without its Depth
//     Charts card when it is opened by a tab click (switchToView) or is the
//     tab the page loads on (renderGrid);
//   - not resetting depthChartsLoad with a new snapshot (init) makes a sync
//     reload skip the fetch, and the card never comes back.
// The browser behaviour itself (one fetch, inserted after the other NFL cards,
// old inline snapshots still rendering) was checked with Playwright.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { serializeDepthCharts } from './fetch-rosters.mjs';

const depthCharts = {
  generatedAt: '2026-12-04T23:25:30.627Z',
  teams: {
    ARI: { name: 'Arizona Cardinals', QB: [{ id: '1', name: 'A "Quoted" Name', rank: 1, role: null, injuryStatus: 'O' }] },
    ATL: { name: 'Atlanta Falcons', RB: [] },
  },
  teamCount: 32,
  failureCount: 0,
};
const text = serializeDepthCharts(depthCharts);
assert.deepEqual(JSON.parse(text), depthCharts, 'round-trips to the same object');
assert.deepEqual(Object.keys(JSON.parse(text)), Object.keys(depthCharts), 'keeps key order');
const lines = text.split('\n');
assert.ok(lines.some((l) => l.startsWith('"ARI": {')) && lines.some((l) => l.startsWith('"ATL": {')), 'one line per team');
assert.ok(text.endsWith('}\n'), 'ends with a newline like serializeSnapshot');
assert.deepEqual(JSON.parse(serializeDepthCharts({ ...depthCharts, teams: {} })).teams, {}, 'empty teams still parse');

const sync = readFileSync(new URL('./fetch-rosters.mjs', import.meta.url), 'utf8');
const outputBlock = sync.match(/\n  const output = \{\n([\s\S]*?)\n  \};\n/);
assert.ok(outputBlock, 'found the snapshot output object');
assert.doesNotMatch(outputBlock[1], /^\s*depthCharts\b/m, 'depthCharts must not ride data/rosters.json');
assert.match(outputBlock[1], /^\s*depthChartEcrType,/m, 'depthChartEcrType stays: it names a list in rankingPools');
assert.match(sync, /if \(depthCharts\) await writeFile\(DEPTH_CHARTS_PATH, serializeDepthCharts\(depthCharts\)\);/, 'written beside the snapshot, never as null');

const push = readFileSync(new URL('./push-snapshot.sh', import.meta.url), 'utf8');
assert.match(push, /^FILES="\$\{SNAPSHOT_FILES:-[^"}]*\bdata\/depth-charts\.json\b/m, 'push-snapshot.sh re-applies the file on a moved main');

const page = readFileSync(new URL('../myffl.html', import.meta.url), 'utf8');
assert.match(page, /const DEPTH_CHARTS_URL = 'data\/depth-charts\.json';/);
assert.equal((page.match(/startNflPolling\(\);\s*loadDepthCharts\(\);/g) || []).length, 2, 'loaded from both switchToView and renderGrid');
assert.match(page, /pageData = data;\s*depthChartsLoad = null;/, 'init resets the load with each new snapshot');
assert.match(page, /if \(!pageData \|\| pageData\.depthCharts \|\| depthChartsLoad/, 'an inline (pre-split) snapshot is used as is');

console.log('depth charts split ok');
