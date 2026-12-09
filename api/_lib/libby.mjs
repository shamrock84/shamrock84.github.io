// myBooks' Holds card: the manager's Libby holds, read live. Called by
// api/fam.js `POST resource=libbypair|libbyholds|libbyunpair`, all
// login-gated; the card itself shows only when logged in.
//
// Libby has no public API, and its official exports (Timeline, tags) are
// snapshots taken when exported, with no holds at all
// (probe-libby-want-sync.mjs RUN 4). What is used here is the interface
// Libby's own app uses, as third-party tools do (odmpy's libby.py, the
// libby-calibre-plugin), copied from odmpy, not measured by us yet:
//   1. POST {base}chip?client=dewey, no auth → { identity }: a new device's
//      token ("chip").
//   2. POST {base}chip/clone/code, Bearer identity, form `code=<8 digits>`:
//      the code Libby shows under Menu → Copy To Another Device. It copies
//      the manager's Libby (cards, loans, holds) onto that chip. Codes
//      expire within minutes, so pairing happens the moment it is pasted.
//   3. GET {base}chip/sync, Bearer identity → { result: 'synchronized',
//      cards, loans, holds }. odmpy keeps using the step 1 identity for
//      every later sync, with no refresh; so does this.
// Libby's phone app now runs the clone the other way round (seen on the
// manager's phone, 2026-12-09): Copy To Another Device ASKS for a code,
// "If the device where you are setting up Libby is displaying a code, enter
// it here to transfer your data to that device." So the site shows one, the
// way libbyapp.com's own "Display Setup Code" does. Recorded from that page
// (scripts/probe-libby-web.mjs, 2026-12-09):
//   1b. POST {base}chip?c=d:22.3.0&s=0, no auth → { chip, identity,
//       syncable: false, primary: true }. (`c` is the web client's version.)
//   2b. GET {base}chip/clone/code?role=pointer, Bearer identity →
//       { result: 'regenerated', code, expiry } (expiry: epoch, +60s).
//   3b. every 3s: GET chip/clone/code?code=<code>&role=pointer →
//       { result: 'retained', code, expiry } while nothing has happened; a
//       new code (result 'regenerated') once one expires, which the page
//       then shows instead.
//   4b. once the phone has entered it, the poll answers
//       { result: 'fulfilled', blessing } (Vercel logs, 2026-12-09). What the
//       web client then does, read from its own public main.js
//       (scripts/probe-libby-source.mjs; interview-authenticate-transfer,
//       Sentry#acquireChip):
//         POST chip/clone, JSON { blessing }, Bearer identity  (the copy);
//         forgetIdentity() and acquireChip: POST chip?c=d:22.3.0&s=0&v=<the
//           chip id's first dash-part>, Bearer the stored identity → the new
//           identity;
//         then a sync (chip/sync) with it, which shows the cards.
//       Without chip/clone the account never reaches this chip, which is why
//       every earlier version saw cards=0.
// Third-party tools (odmpy, the calibre plugin, libbydl, shelf) omit
// `role=pointer` and poll chip/sync instead; that was tried here three ways
// and the phone accepted the code but no card ever reached the site's chip
// (Vercel logs, 2026-12-09).
// UNDOCUMENTED and can change without notice. The pairing is as powerful
// as the manager's phone (it could borrow, return, cancel): this code only
// ever reads (chip/sync), and the identity lives in Upstash (`books:libby`),
// never in the repo, a log or an answer to the page.
//
// The hold fields read are the ones odmpy reads (holdListPosition,
// ownedCopies, estimatedWaitDays, placedDate, firstCreatorName, type.id);
// the rest (covers, isAvailable) are best guesses, so every field is
// optional and an answer also carries `holdFields`: the union of the raw
// holds' key NAMES (never values), to check the guesses against the real
// thing once paired.

// Libby's API host. odmpy and the calibre plugin still name
// sentry-read.svc.overdrive.com, but by 2026-12 that name served a
// certificate for *.odrsre.overdrive.com, so every TLS connection failed
// ("Hostname/IP does not match certificate's altnames"). sentry.libbyapp.com
// is the same API with a valid certificate (the host libbyapp.com's own
// client uses); paths are unchanged. Never turn off TLS checks instead.
export const LIBBY_BASE = 'https://sentry.libbyapp.com/';
export const LIBBY_TIMEOUT_MS = 10000;
// libbyapp.com's own chip request (probe-libby-web.mjs): its client version.
export const LIBBY_WEB_CHIP = 'chip?c=d%3A22.3.0&s=0';
// odmpy's own User-Agent (a Safari on macOS), sent as it is.
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 11_1) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0.2 Safari/605.1.15';

const fail = (status, message) => Object.assign(new Error(message), { status });

// One request. `form` is sent as application/x-www-form-urlencoded (as
// odmpy's `data=`). A 401/403 means the pairing is no longer accepted.
export async function libbyRequest(path, { token, method = 'GET', form, json, fetchImpl = fetch, timeoutMs = LIBBY_TIMEOUT_MS } = {}) {
  // Referer as libbyapp.com's own client sends it (and shelf, which pairs).
  const headers = { 'User-Agent': USER_AGENT, Accept: 'application/json', Referer: 'https://libbyapp.com/', 'Cache-Control': 'no-cache', Pragma: 'no-cache' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let body;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  if (json) {
    // libbyapp.com's sentry module sends every POST body as JSON
    // (_requestBody: Content-Type application/json, JSON.stringify).
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }
  let res;
  let text;
  try {
    res = await fetchImpl(LIBBY_BASE + path, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    text = await res.text();
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    console.warn(`[libby] ${method} ${path}: ${timedOut ? 'timed out' : `transport error (${err?.cause?.code || err?.name || 'Error'})`}`);
    throw fail(502, `Libby didn't answer (${timedOut ? `no answer within ${Math.round(timeoutMs / 1000)}s` : (err?.cause?.message || err?.message || 'connection failed')}). Try again in a moment.`);
  }
  if (res.status === 401 || res.status === 403) {
    console.warn(`[libby] ${method} ${path}: HTTP ${res.status}`);
    throw fail(409, 'Libby no longer accepts this pairing. Pair again in Admin with a new code.');
  }
  let answer;
  try { answer = JSON.parse(text); } catch { answer = null; }
  if (!res.ok || !answer) {
    console.warn(`[libby] ${method} ${path}: HTTP ${res.status}${answer ? (answer.result ? ` (${String(answer.result).slice(0, 40)})` : '') : ', not JSON'}`);
    throw fail(502, `Libby answered HTTP ${res.status}${answer?.result ? ` (${answer.result})` : ''}.`);
  }
  return answer;
}

// { code } → { value: { code } } or { error }. Spaces and dashes typed
// while copying the code are dropped.
export function validatePairCode(body) {
  const b = body && typeof body === 'object' ? body : {};
  const extra = Object.keys(b).filter((k) => !['resource', 'code'].includes(k));
  if (extra.length) return { error: `Unexpected field(s): ${extra.join(', ')}.` };
  const code = typeof b.code === 'string' ? b.code.replace(/[\s-]/g, '') : '';
  if (!/^\d{8}$/.test(code)) return { error: 'The Libby code is 8 digits: in Libby, Menu → Copy To Another Device.' };
  return { value: { code } };
}

// Steps 1-3. Returns { identity, cards } (cards: how many library cards the
// pairing sees). Nothing is retried: a code is good once, for minutes.
export async function pairLibby(code, fetchImpl = fetch) {
  const chip = await libbyRequest('chip?client=dewey', { method: 'POST', fetchImpl });
  const identity = typeof chip.identity === 'string' && chip.identity ? chip.identity : null;
  if (!identity) throw fail(502, 'Libby gave no device token, so nothing was paired.');
  await libbyRequest('chip/clone/code', { method: 'POST', token: identity, form: { code }, fetchImpl });
  const sync = await libbyRequest('chip/sync', { token: identity, fetchImpl });
  const cards = Array.isArray(sync.cards) ? sync.cards.length : 0;
  if (sync.result !== 'synchronized' || !cards) throw fail(400, "That code didn't pair: it may have expired (they last a few minutes), or Libby has no library card on it. Get a new code and try again.");
  return { identity, cards };
}

// 1b-2b: a fresh chip and the code Libby shows for it. Returns { identity,
// code, expiresAt? }; the identity is kept by the caller (pending), never
// sent to the page.
function codeAnswer(res) {
  const code = String(res.code ?? '').replace(/\D/g, '');
  const exp = Number(res.expiry ?? res.expires ?? res.expiresAt);
  const expiresAt = exp > 0 ? new Date(exp > 1e12 ? exp : exp * 1000).toISOString() : null;
  return { code: code.length >= 6 ? code : null, expiresAt, result: typeof res.result === 'string' ? res.result : null };
}
export async function startPairing(fetchImpl = fetch) {
  const chip = await libbyRequest(LIBBY_WEB_CHIP, { method: 'POST', fetchImpl });
  const identity = typeof chip.identity === 'string' && chip.identity ? chip.identity : null;
  if (!identity) throw fail(502, 'Libby gave no device token, so there is no code to show.');
  const chipId = typeof chip.chip === 'string' ? chip.chip : null;
  const res = await libbyRequest('chip/clone/code?role=pointer', { token: identity, fetchImpl });
  const { code, expiresAt } = codeAnswer(res);
  if (!code) {
    console.warn(`[libby] chip/clone/code answered keys: ${Object.keys(res).join(', ')}`);
    throw fail(502, 'Libby gave no code to show. Try again in a moment.');
  }
  return { identity, chip: chipId, code, ...(expiresAt ? { expiresAt } : {}) };
}

// Sentry#acquireChip: a fresh identity for this chip, asked with the one
// it has. `v` is the chip id's first dash-part, as the web client sends.
export async function acquireChip(identity, chip, fetchImpl = fetch) {
  const v = typeof chip === 'string' && chip ? `&v=${encodeURIComponent(chip.split('-')[0])}` : '';
  const res = await libbyRequest(`${LIBBY_WEB_CHIP}${v}`, { method: 'POST', token: identity, fetchImpl });
  if (typeof res.identity !== 'string' || !res.identity) throw fail(502, 'Libby gave no new device token.');
  return { identity: res.identity, chip: typeof res.chip === 'string' ? res.chip : chip };
}

// 3b/4b: has the phone entered the code yet? → { paired: false, code?,
// expiresAt? } (code: a NEW code to show, when Libby replaced an expired
// one) or { paired: true, identity, chip, cards }.
export async function checkPairing(identity, code, fetchImpl = fetch, chip = null) {
  const res = await libbyRequest(`chip/clone/code?code=${encodeURIComponent(code)}&role=pointer`, { token: identity, fetchImpl });
  const now = codeAnswer(res);
  if (now.result !== 'fulfilled') {
    if (now.result !== 'retained' && now.result !== 'regenerated') console.warn(`[libby] check: chip/clone/code result=${String(now.result).slice(0, 40)} keys=${Object.keys(res).join(',')}`);
    // Waiting. A changed code (the old one expired) goes to the page.
    if (now.code && now.code !== code) return now.expiresAt ? { paired: false, code: now.code, expiresAt: now.expiresAt } : { paired: false, code: now.code };
    return { paired: false };
  }
  // 4b, as libbyapp.com does it. The blessing is a credential: never logged.
  const blessing = res.blessing;
  if (!blessing || blessing === 'failure') throw Object.assign(fail(502, 'Libby matched the code but refused the transfer. Get a new code and try again.'), { final: true });
  const step = async (label, fn) => {
    try { return await fn(); } catch (err) {
      console.warn(`[libby] pairing: ${label} failed (${err.status || ''} ${String(err.message).slice(0, 80)})`);
      throw Object.assign(fail(502, `Libby matched the code, but ${label} failed. Get a new code and try again.`), { final: true });
    }
  };
  await step('copying your account', () => libbyRequest('chip/clone', { method: 'POST', json: { blessing }, token: identity, fetchImpl }));
  const fresh = await step('getting a new device token', () => acquireChip(identity, chip, fetchImpl));
  const sync = await step('reading your account', () => libbyRequest('chip/sync', { token: fresh.identity, fetchImpl }));
  const cards = sync.result === 'synchronized' && Array.isArray(sync.cards) ? sync.cards.length : 0;
  if (!cards) {
    console.warn(`[libby] pairing: after chip/clone the sync shows no card (result=${sync.result}, keys=${Object.keys(sync).join(',')})`);
    throw Object.assign(fail(502, 'Libby copied your account, but it shows no library card. Get a new code and try again.'), { final: true });
  }
  return { paired: true, identity: fresh.identity, chip: fresh.chip, cards };
}

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const day = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

// The largest cover a hold offers, from covers {cover150Wide: {href}, ...}.
function coverOf(covers) {
  if (!covers || typeof covers !== 'object') return null;
  const sized = Object.entries(covers)
    .map(([k, v]) => ({ width: Number(String(k).match(/(\d+)/)?.[1]) || 0, href: str(v?.href) }))
    .filter((c) => c.href && /^https:\/\//.test(c.href))
    .sort((a, b) => a.width - b.width);
  // The smallest at least 150 wide: the card's covers are thumbnails.
  return (sized.find((c) => c.width >= 150) || sized[sized.length - 1])?.href || null;
}

// One raw hold → what the page shows. null without a title. `library` is
// the card's name, filled in only when the pairing has several cards.
export function holdRecord(raw, libraryOf = () => null) {
  const h = raw && typeof raw === 'object' ? raw : {};
  const title = str(h.title);
  if (!title) return null;
  const out = {
    id: str(String(h.id ?? '')),
    title,
    author: str(h.firstCreatorName),
    cover: coverOf(h.covers),
    format: str(h.type?.id),
    position: int(h.holdListPosition),
    copies: int(h.ownedCopies),
    waitDays: int(h.estimatedWaitDays),
    placed: day(h.placedDate),
    ready: h.isAvailable === true,
    library: libraryOf(h.cardId),
  };
  for (const k of Object.keys(out)) if (out[k] === null) delete out[k];
  return out;
}

// GET chip/sync → { holds, cards, holdFields }.
export async function fetchHolds(identity, fetchImpl = fetch) {
  const sync = await libbyRequest('chip/sync', { token: identity, fetchImpl });
  const cards = Array.isArray(sync.cards) ? sync.cards : [];
  const names = new Map(cards.map((c) => [String(c?.cardId ?? ''), str(c?.library?.name) || str(c?.advantageKey) || str(c?.cardName)]));
  const libraryOf = names.size > 1 ? (id) => names.get(String(id ?? '')) || null : () => null;
  const raw = Array.isArray(sync.holds) ? sync.holds : [];
  const holdFields = [...new Set(raw.flatMap((h) => (h && typeof h === 'object' ? Object.keys(h) : [])))].sort();
  return { holds: raw.map((h) => holdRecord(h, libraryOf)).filter(Boolean), cards: cards.length, holdFields };
}
