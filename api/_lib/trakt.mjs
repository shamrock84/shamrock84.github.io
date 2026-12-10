// myTV's link to Trakt (mytv.html, through api/fam.js `resource=tvtrakt`).
//
// Trakt is myTV's backend: it keeps the watch history and works out progress,
// next episodes and what is airing. This file holds the account link and a
// read-only pass-through; what the page builds from the answers lives there.
//
// Sign-in is Trakt's device flow with PKCE, so there is NO client secret:
// Trakt deprecated it for new apps (developer.trakt.tv/docs/pkce) and the
// app only has a Client ID (Vercel's TRAKT_CLIENT_ID). The flow:
//   1. start: POST /oauth/device/code with the S256 challenge of a fresh
//      random verifier. The verifier and device_code are kept in the store
//      (PENDING_KEY, expiring with the code), never sent to the page; the
//      page gets only the user_code and the URL to type it into.
//   2. poll: POST /oauth/device/token with device_code and the verifier,
//      at Trakt's `interval`. 400 = not entered yet; 200 = tokens.
//   3. The tokens go to TOKENS_KEY and stay server-side for good.
// The device flow carrying PKCE comes from a third-party write-up, not
// Trakt's own docs, so a refused `start` is the first thing to suspect; the
// documented alternative is the authorization-code flow with PKCE.
//
// Refresh tokens are SINGLE-USE: every refresh returns a new pair and kills
// the old refresh token at once, so the new pair must be written before
// anything else happens. Two refreshes racing would leave one caller with a
// dead token; with one user this is rare, and the loser's next call re-reads
// the store. Access-token lifetime is unsettled (docs: 7 days; a Trakt PR:
// 24 hours), so the expiry is taken from each answer, never assumed.
//
// Every Trakt call sends trakt-api-version 2, trakt-api-key (the Client ID)
// and a User-Agent (Trakt sits behind Cloudflare, which may refuse a request
// without one).

import { createHash, randomBytes } from 'node:crypto';

export const TRAKT_API = 'https://api.trakt.tv';
export const PENDING_KEY = 'tv:trakt:pending';
export const TOKENS_KEY = 'tv:trakt:tokens';
// Refresh this long before the access token's own expiry.
const REFRESH_MARGIN_MS = 60 * 60 * 1000;

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

// RFC 7636: verifier 43-128 chars of [A-Za-z0-9-._~]; challenge = BASE64URL(SHA256(verifier)).
export function pkceChallenge(verifier) {
  return b64url(createHash('sha256').update(verifier).digest());
}
export function pkcePair() {
  const verifier = b64url(randomBytes(48));
  return { verifier, challenge: pkceChallenge(verifier) };
}

function traktError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

async function traktFetch(fetchFn, clientId, path, { method = 'GET', body, accessToken } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'trakt-api-version': '2',
    'trakt-api-key': clientId,
    'User-Agent': 'myTV/1.0 (melbostads.com)',
  };
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  const res = await fetchFn(`${TRAKT_API}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(9000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON (Cloudflare page): keep the status */ }
  return { status: res.status, json, headers: res.headers };
}

// The token record as stored: Trakt's answer plus an absolute expiry.
export function tokenRecord(answer, now) {
  const created = Number(answer.created_at) ? Number(answer.created_at) * 1000 : now;
  return {
    access_token: answer.access_token,
    refresh_token: answer.refresh_token,
    expires_at: created + (Number(answer.expires_in) || 0) * 1000,
    scope: answer.scope || null,
  };
}

export async function startLink({ kv, fetchFn, clientId }) {
  const { verifier, challenge } = pkcePair();
  const r = await traktFetch(fetchFn, clientId, '/oauth/device/code', {
    method: 'POST',
    body: { client_id: clientId, code_challenge: challenge, code_challenge_method: 'S256' },
  });
  if (r.status !== 200 || !r.json || !r.json.device_code) {
    throw traktError(502, `Trakt refused to start the link (HTTP ${r.status}${r.json && r.json.error_description ? `: ${r.json.error_description}` : ''}).`);
  }
  const { device_code, user_code, verification_url, expires_in, interval } = r.json;
  await kv.set(PENDING_KEY, { device_code, verifier }, Math.max(60, Number(expires_in) || 600));
  return { userCode: user_code, verificationUrl: verification_url, expiresIn: expires_in, interval: interval || 5 };
}

// What one poll found: 'linked' | 'pending' | 'slow_down' | 'expired' |
// 'denied' | 'none' (no link in progress). Trakt's status codes per its docs.
export async function pollLink({ kv, fetchFn, clientId, now = Date.now() }) {
  const pending = await kv.get(PENDING_KEY);
  if (!pending) return { state: 'none' };
  const r = await traktFetch(fetchFn, clientId, '/oauth/device/token', {
    method: 'POST',
    body: { code: pending.device_code, client_id: clientId, code_verifier: pending.verifier },
  });
  if (r.status === 200 && r.json && r.json.access_token) {
    await kv.set(TOKENS_KEY, tokenRecord(r.json, now));
    await kv.del(PENDING_KEY);
    return { state: 'linked' };
  }
  if (r.status === 400) return { state: 'pending' };
  if (r.status === 429) return { state: 'slow_down' };
  if (r.status === 418) { await kv.del(PENDING_KEY); return { state: 'denied' }; }
  if (r.status === 404 || r.status === 409 || r.status === 410) { await kv.del(PENDING_KEY); return { state: 'expired' }; }
  throw traktError(502, `Trakt answered the link check with HTTP ${r.status}.`);
}

// A usable access token, refreshing first when it is close to expiry.
// Throws 409 when no account is linked (or the refresh token is dead).
export async function accessToken({ kv, fetchFn, clientId, now = Date.now() }) {
  const tokens = await kv.get(TOKENS_KEY);
  if (!tokens || !tokens.access_token) throw traktError(409, 'Trakt is not connected. Connect it on the Admin tab.');
  if (tokens.expires_at - REFRESH_MARGIN_MS > now) return tokens.access_token;
  const r = await traktFetch(fetchFn, clientId, '/oauth/token', {
    method: 'POST',
    body: { refresh_token: tokens.refresh_token, client_id: clientId, grant_type: 'refresh_token', redirect_uri: 'urn:ietf:wg:oauth:2.0:oob' },
  });
  if (r.status === 200 && r.json && r.json.access_token) {
    // Written before anything else: the old refresh token is already dead.
    await kv.set(TOKENS_KEY, tokenRecord(r.json, now));
    return r.json.access_token;
  }
  if (r.status === 400 || r.status === 401) {
    // Revoked, or lost a refresh race. Re-read once: a winner may have saved a new pair.
    const again = await kv.get(TOKENS_KEY);
    if (again && again.refresh_token !== tokens.refresh_token && again.expires_at - REFRESH_MARGIN_MS > now) return again.access_token;
    throw traktError(409, 'Trakt no longer accepts the saved login. Connect it again on the Admin tab.');
  }
  throw traktError(502, `Trakt refused the token refresh (HTTP ${r.status}).`);
}

// Read-only pass-through, for the probe and (later) the page. Only GETs, and
// only under these prefixes: the account's own data, catalogue and calendars.
const READ_PREFIXES = ['/users/', '/sync/', '/shows/', '/calendars/', '/search/', '/seasons/', '/episodes/'];
export function validReadPath(path) {
  if (typeof path !== 'string' || path.length > 300 || !path.startsWith('/')) return false;
  if (/\.\.|\/\/|[\s#\\]/.test(path)) return false;
  return READ_PREFIXES.some((p) => path.startsWith(p));
}

export async function traktGet({ kv, fetchFn, clientId, path, now = Date.now() }) {
  if (!validReadPath(path)) throw traktError(400, `Not a readable Trakt path: ${String(path).slice(0, 80)}`);
  const token = await accessToken({ kv, fetchFn, clientId, now });
  const r = await traktFetch(fetchFn, clientId, path, { accessToken: token });
  const pick = (h) => (r.headers && r.headers.get ? r.headers.get(h) : null);
  return {
    status: r.status,
    body: r.json,
    // Pagination and limits, for the probe's notes.
    headers: Object.fromEntries(['x-pagination-page', 'x-pagination-page-count', 'x-pagination-item-count', 'x-ratelimit', 'x-account-limit'].map((h) => [h, pick(h)]).filter(([, v]) => v != null)),
  };
}

export async function linkStatus({ kv, fetchFn, clientId, now = Date.now() }) {
  const tokens = await kv.get(TOKENS_KEY);
  if (!tokens) return { connected: false, pending: !!(await kv.get(PENDING_KEY)) };
  const r = await traktGet({ kv, fetchFn, clientId, path: '/users/settings', now });
  if (r.status !== 200) return { connected: true, username: null, error: `HTTP ${r.status}` };
  const user = (r.body && r.body.user) || {};
  return { connected: true, username: user.username || null, vip: !!user.vip, expiresAt: (await kv.get(TOKENS_KEY)).expires_at };
}

export async function unlink({ kv, fetchFn, clientId }) {
  const tokens = await kv.get(TOKENS_KEY);
  await kv.del(TOKENS_KEY);
  await kv.del(PENDING_KEY);
  // Best effort: the saved login is gone either way.
  if (tokens && tokens.access_token) {
    await traktFetch(fetchFn, clientId, '/oauth/revoke', { method: 'POST', body: { token: tokens.access_token, client_id: clientId } }).catch(() => {});
  }
}
