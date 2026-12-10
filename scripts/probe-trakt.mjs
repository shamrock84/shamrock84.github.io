// What Trakt answers for the manager's account, read through myTV's own link
// (api/fam.js `resource=tvtrakt`, action `get`), so it runs anywhere Vercel is
// reachable and needs only SITE_PASSWORD: the Trakt tokens stay in the store.
// api.trakt.tv itself is unreachable from the sandbox this repo is edited in.
// Run it after Connect Trakt on myTV's Admin tab (probe-trakt.yml).
//
// Read-only: GETs only (the server allows nothing else on this path).
// Prints each answer's status, pagination/limit headers and a trimmed body.
//
// RUN log (record what each run settled here, as probe-hardcover.mjs does):
//   (none yet)

const API_BASE = process.env.MYFFL_API_BASE || 'https://shamrock84-github-io.vercel.app';

function trim(value, depth = 0) {
  if (Array.isArray(value)) {
    const head = value.slice(0, 2).map((v) => trim(v, depth + 1));
    return value.length > 2 ? [...head, `… ${value.length - 2} more (${value.length} total)`] : head;
  }
  if (value && typeof value === 'object') {
    if (depth > 4) return '{…}';
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trim(v, depth + 1)]));
  }
  return value;
}

async function main() {
  const password = process.env.SITE_PASSWORD;
  if (!password) { console.error('SITE_PASSWORD is not set.'); process.exitCode = 1; return; }
  const login = await fetch(`${API_BASE}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
  const { token, error } = await login.json();
  if (!login.ok) { console.error(`Login failed (${login.status}): ${error}`); process.exitCode = 1; return; }
  const call = async (body) => {
    const r = await fetch(`${API_BASE}/api/fam`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ resource: 'tvtrakt', ...body }) });
    return { status: r.status, body: await r.json().catch(() => null) };
  };

  const status = await call({ action: 'status' });
  console.log('== status', status.status, JSON.stringify(status.body));
  if (!status.body || !status.body.connected) { console.error('Trakt is not connected: use Connect Trakt on myTV\'s Admin tab first.'); process.exitCode = 1; return; }

  const today = new Date().toISOString().slice(0, 10);
  const paths = [
    '/users/settings',
    '/sync/last_activities',
    '/sync/watched/shows?extended=noseasons',
    '/sync/history/shows?limit=3',
    '/sync/watchlist/shows?limit=3',
    '/users/hidden/dropped?type=show&limit=3',
    '/sync/ratings/shows',
    `/calendars/my/shows/${today}/14`,
    '/shows/breaking-bad/progress/watched',
    '/shows/breaking-bad/seasons?extended=episodes',
  ];
  for (const path of paths) {
    const r = await call({ action: 'get', path });
    const b = r.body || {};
    console.log(`\n== GET ${path} -> server ${r.status}, trakt ${b.status ?? '-'} ${JSON.stringify(b.headers || {})}`);
    console.log(JSON.stringify(trim(b.body ?? b), null, 1).slice(0, 3000));
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
