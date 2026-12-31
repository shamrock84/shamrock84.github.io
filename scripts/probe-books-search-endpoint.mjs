// How long myBooks' Add a book search takes END TO END through the deployed
// api/fam.js (resource=booksearch): login, then the same search several
// times, each timed, with Vercel's x-vercel-id (which names the edge and
// function regions) printed so a slow leg can be placed. READ-ONLY: search
// writes nothing. Run by probe-hardcover-writes.yml with timing_test ticked,
// next to phaseTiming, which times Hardcover directly from the runner.
//
// Input: SITE_PASSWORD (repository secret, as mark-tasks-done.yml).
// Output goes to the public Actions log: timings, statuses and hit counts,
// never the token.
const API_BASE = process.env.MYFFL_API_BASE || 'https://shamrock84-github-io.vercel.app';
const password = process.env.SITE_PASSWORD;
if (!password) { console.log('SITE_PASSWORD not set; skipped.'); process.exit(0); }

const t = () => performance.now();
const login = await fetch(`${API_BASE}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
const { token, error } = await login.json();
if (!login.ok) { console.log(`login failed (${login.status}): ${error}`); process.exit(1); }

console.log('######## booksearch through the deployed api/fam.js ########');
async function search(query) {
  const t0 = t();
  try {
    const res = await fetch(`${API_BASE}/api/fam`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ resource: 'booksearch', query }) });
    const body = await res.json().catch(() => ({}));
    const ms = Math.round(t() - t0);
    console.log(`  ${`"${query}"`.padEnd(24)} ${String(ms).padStart(6)} ms  HTTP ${res.status}  ${res.ok ? `${body.search?.results?.length ?? '?'} hits` : body.error}  [${res.headers.get('x-vercel-id')}]`);
  } catch (err) {
    console.log(`  ${`"${query}"`.padEnd(24)} ${String(Math.round(t() - t0)).padStart(6)} ms  transport: ${err.cause?.message || err.message}`);
  }
}
for (const q of ['The Will of the Many', 'The strength', 'Piranesi', 'The strength', 'Red Rising']) await search(q);
for (const gap of [30, 90]) {
  console.log(`  (idle ${gap}s)`);
  await new Promise((r) => setTimeout(r, gap * 1000));
  await search('The strength');
}
