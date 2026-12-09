// Records how Libby's OWN web client (libbyapp.com) runs "Display Setup
// Code": the device that shows a code, which the manager then types into
// Libby on the phone (Menu → Copy To Another Device). Written for a myBooks
// Holds card (Libby holds, read live), which was built and then REMOVED
// (2026-12-09) because Libby refused the last step. Kept so a future attempt
// starts from what was learned, not from third-party tools.
//
// THE OUTCOME (2026-12-09), with probe-libby-source.mjs:
//   - Host: sentry.libbyapp.com. sentry-read.svc.overdrive.com (odmpy, the
//     calibre plugin) now serves a certificate for *.odrsre.overdrive.com
//     and fails TLS.
//   - Libby's phone now ASKS for a code; the new device shows it. The web
//     client: POST chip?c=d:22.3.0&s=0 (no auth) → { chip, identity,
//     syncable: false, primary: true }; GET chip/clone/code?role=pointer
//     (Bearer) → { result: 'regenerated', code, expiry (+60s) }; then every
//     3s GET chip/clone/code?code=<code>&role=pointer → result 'retained'
//     while waiting, a new code each minute, and { result: 'fulfilled',
//     blessing } once the phone has entered it (seen from a Vercel server).
//   - Then (its main.js): POST chip/clone, JSON { blessing }, Bearer; then
//     acquireChip (POST chip?c=…&s=0&v=<chip prefix>, Bearer) and a sync.
//   - From a server, POST chip/clone answered HTTP 403. Every earlier step
//     worked. Third-party tools report OverDrive refusing non-Libby clients
//     since about late September 2026 (notmarek/libbydl issue #8,
//     JavaGT/libby-archiver#41). Getting past it would mean impersonating
//     the browser further (Origin, cookies): not done, and likely against
//     Libby's terms. Polling chip/sync instead of the code (odmpy, libbydl,
//     shelf) never shows a card: the account only moves with chip/clone.
//
// What it does: opens libbyapp.com in headless Chromium, clicks through the
// first-run screens towards "Display Setup Code" by visible text, and logs
// every request to an OverDrive/Libby host while it waits on the code screen
// (which is when the web client polls for the phone).
//
// Output goes to the public Actions log, so it prints ONLY:
//   - method, host and path of each request (path segments that look like
//     ids or tokens become <id>), query KEY names, request header NAMES,
//     the status, and the top-level KEY names of a JSON answer;
//   - the visible button/link texts of each screen (Libby's own UI words);
//   - the code's length, never the code, unless SHOW_CODE=1 (only for a run
//     where the manager will type it into the phone; a code links a phone's
//     account to THIS throwaway browser, so it is harmless to others, but it
//     is printed only when asked).
// No account is signed in; the browser starts empty and is thrown away.
//
// Env: WAIT_SECONDS (default 60): how long to keep watching on the code
// screen. SHOW_CODE=1: print the code (see above).
//
// Needs Playwright with Chromium (the workflow installs it).
import { chromium } from 'playwright';

const WAIT_SECONDS = Math.min(Number(process.env.WAIT_SECONDS) || 60, 600);
const SHOW_CODE = process.env.SHOW_CODE === '1';
const WATCH = /overdrive\.com|libbyapp\.com|odrsre|contentreserve/i;

const log = (...a) => console.log(...a);
const tokenish = (seg) => seg.length >= 16 || /^[0-9a-f-]{8,}$/i.test(seg) || /^\d{5,}$/.test(seg);
function describeUrl(u) {
  try {
    const url = new URL(u);
    const path = url.pathname.split('/').map((s) => (s && tokenish(s) ? '<id>' : s)).join('/');
    // Query VALUES only when short and not token-like (Libby's settings
    // such as role=…); anything else is <redacted>.
    const q = [...url.searchParams].map(([k, v]) => `${k}=${v.length <= 24 && !tokenish(v) ? v : '<redacted>'}`);
    return `${url.host}${path}${q.length ? `?${q.join('&')}` : ''}`;
  } catch { return '<bad url>'; }
}

const seen = new Map(); // key → { count, statuses:Set, keys:Set, headers:Set, first }
let phase = 'start';
const t0 = Date.now();
function record(key, info) {
  const e = seen.get(key) || { count: 0, statuses: new Set(), keys: new Set(), headers: new Set(), phases: new Set(), first: ((Date.now() - t0) / 1000).toFixed(1) };
  e.count++;
  if (info.status) e.statuses.add(info.status);
  for (const k of info.keys || []) e.keys.add(k);
  for (const h of info.headers || []) e.headers.add(h);
  e.phases.add(phase);
  seen.set(key, e);
}

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();

page.on('response', async (res) => {
  const req = res.request();
  const url = req.url();
  if (!WATCH.test(new URL(url).host)) return;
  if (['image', 'font', 'stylesheet', 'media'].includes(req.resourceType())) return;
  const key = `${req.method()} ${describeUrl(url)}`;
  const headers = Object.keys(await req.allHeaders().catch(() => ({}))).filter((h) => !/^(sec-|accept-|user-agent|referer|origin|content-length|connection|host|cookie)/i.test(h));
  let keys = [];
  const type = res.headers()['content-type'] || '';
  if (type.includes('json')) {
    const body = await res.json().catch(() => null);
    if (body && typeof body === 'object') keys = Array.isArray(body) ? [`[array ${body.length}]`] : Object.keys(body);
    // chip/clone/code: its `result` (a status word) and when the code
    // expires, relative to now. Never the code or a token.
    if (body && /chip\/clone\/code|\/chip\?/.test(url)) {
      const exp = Number(body.expiry);
      keys = keys.map((k) => (k === 'result' ? `result=${String(body.result).slice(0, 30)}` : k === 'expiry' && exp ? `expiry=+${Math.round((exp > 1e12 ? exp : exp * 1000) - Date.now()) / 1000}s` : k === 'syncable' || k === 'primary' ? `${k}=${body[k]}` : k));
    }
  }
  record(key, { status: res.status(), keys, headers });
  if (/\/chip|\/api\/|sentry|svc\.overdrive/.test(url)) log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s ${phase}] ${key} → ${res.status()}${keys.length ? ` keys=${keys.join(',')}` : ''}${headers.length ? ` hdrs=${headers.join(',')}` : ''}`);
});

async function screen(label) {
  const texts = await page.$$eval('button, a, [role=button], h1, h2, h3, label', (els) => els
    .filter((e) => e.offsetParent !== null)
    .map((e) => `${e.tagName.toLowerCase()}:${(e.innerText || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()}`)
    .filter((t) => t.length > 2 && t.length < 120)).catch(() => []);
  log(`\n=== screen: ${label} (${page.url().replace(/[?#].*/, '')}) ===`);
  for (const t of [...new Set(texts)].slice(0, 40)) log(`  ${t}`);
  await page.screenshot({ path: `libby-${label.replace(/\W+/g, '-')}.png` }).catch(() => {});
}

// Click the first visible element whose text matches, if any.
async function clickText(re, label) {
  const loc = page.locator('button, a, [role=button], [role=link]').filter({ hasText: re });
  const n = await loc.count();
  for (let i = 0; i < n; i++) {
    const el = loc.nth(i);
    if (await el.isVisible().catch(() => false)) {
      log(`\n>>> click "${(await el.innerText()).replace(/\s+/g, ' ').trim().slice(0, 80)}" (${label})`);
      await el.click().catch((e) => log(`    click failed: ${e.message.split('\n')[0]}`));
      await page.waitForTimeout(2500);
      return true;
    }
  }
  return false;
}

// The 8-digit code on screen, if one is showing.
async function codeOnScreen() {
  const text = await page.evaluate(() => document.body.innerText).catch(() => '');
  const m = text.replace(/[\s-]/g, ' ').match(/\b(\d{4}) ?(\d{4})\b/) || text.match(/\b(\d{8})\b/);
  return m ? m.slice(1).join('') : null;
}

try {
  phase = 'load';
  await page.goto('https://libbyapp.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForTimeout(15000);
  await screen('first');
  // Libby's own error banner, if any: its details are Libby's words.
  if (false && await clickText(/encountered a problem/i, 'problem details')) {
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const i = text.search(/problem|error/i);
    log(`  problem text: ${text.slice(Math.max(0, i - 100), i + 600).replace(/\s+/g, ' ')}`);
    await screen('problem');
    await clickText(/dismiss|close|ok|back/i, 'close problem');
  }

  // Towards "Display Setup Code". The words are guesses from Libby's help
  // page (help.libbyapp.com/6070) and are logged screen by screen, so a
  // miss shows what to click next time.
  const steps = [
    [/display setup code/i, 'the target'],
    [/recover your data|copy from another device|set up from another device|another device|i already use libby|already have libby/i, 'towards copying'],
    [/^\s*yes\b/i, 'a yes'],
    [/setup code|set up code|use a code|enter a code|have a code/i, 'a code option'],
    [/^\s*(next|continue|get started|start)\s*$/i, 'onward'],
  ];
  for (let round = 1; round <= 8; round++) {
    if (await codeOnScreen()) break;
    let clicked = false;
    phase = `step${round}`;
    for (const [re, label] of steps) {
      if (await clickText(re, label)) { clicked = true; break; }
    }
    await screen(`after-step-${round}`);
    if (!clicked) { log('  (nothing matched; stopping the walk)'); break; }
  }

  const code = await codeOnScreen();
  const onCodeScreen = [...seen.keys()].some((k) => k.includes('chip/clone/code'));
  if (!code && onCodeScreen) {
    phase = 'code-screen';
    log(`\nA code was fetched (chip/clone/code) but not read off the screen; watching ${WAIT_SECONDS}s anyway…`);
    await page.waitForTimeout(WAIT_SECONDS * 1000);
    await screen('code-screen-end');
  } else if (!code) {
    log('\nNo code on screen. The screens above show where the walk stopped.');
  } else {
    log(`\nCODE SHOWN: ${SHOW_CODE ? code : `${code.length} digits (SHOW_CODE=1 prints it)`}`);
    phase = 'code-shown';
    log(`Watching for ${WAIT_SECONDS}s (the web client's polling for the phone)…`);
    const until = Date.now() + WAIT_SECONDS * 1000;
    while (Date.now() < until) {
      await page.waitForTimeout(5000);
      if (!(await codeOnScreen())) { log(`  [${((Date.now() - t0) / 1000).toFixed(1)}s] the code left the screen`); phase = 'after-code'; await screen('after-code'); break; }
    }
    await screen('end');
  }
} catch (err) {
  log(`ERROR: ${err.message.split('\n')[0]}`);
  await screen('error');
} finally {
  log('\n=== requests to OverDrive/Libby hosts (method host path?querykeys) ===');
  for (const [key, e] of [...seen].sort((a, b) => Number(a[1].first) - Number(b[1].first))) {
    log(`${key}\n    first ${e.first}s, ×${e.count}, status ${[...e.statuses].join('/')}, phases ${[...e.phases].join(',')}${e.keys.size ? `\n    json keys: ${[...e.keys].join(',')}` : ''}${e.headers.size ? `\n    header names: ${[...e.headers].join(',')}` : ''}`);
  }
  await browser.close();
}
