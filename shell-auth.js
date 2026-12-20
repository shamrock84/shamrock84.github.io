// Keeps the login, and the rest of the page's localStorage (tabs, card
// views, collapsed cards, myFFL's plans), when a site is opened through its
// per-app host shell (shells/<key>.html, framing melbostads.com/<page> on
// <key>.melbostads.com). Loaded by all eight sites from <head>, before any
// page script; does nothing unless framed.
//
// Why: framed under ffl.melbostads.com, the page's storage is not the storage
// it has at melbostads.com, and on iOS Safari it did not survive to the next
// visit: the login went first (December 2026), then every remembered tab and
// card. The shells had assumed WebKit would give a same-site frame
// melbostads.com's own storage; never confirmed on iOS. The shell is the
// top-level page, so its own localStorage keeps like any site's; it holds a
// copy and hands it back to the frame.
//
// The exchange (the shell's half is the script at the bottom of each shell):
//  - framed, this asks the parent ({ type: 'melbostads-auth-get' });
//  - the shell answers { type: 'melbostads-auth', token, state } to
//    melbostads.com only: the token, and `state`, every other key it was last
//    sent (null if none);
//  - an answer is taken only from the parent window, from an https
//    *.melbostads.com origin (SHELL_ORIGIN);
//  - the token: one this page lacks is written and the page reloads, since
//    every page reads its token when its script starts. A page that logs in
//    or out calls window.shellAuth.save(token | null), which the shell
//    stores or clears; a page holding a token the shell lacks sends it;
//  - the rest: restored only if this page's storage was EMPTY when this
//    script ran (before any page script), i.e. a visit Safari started with
//    nothing; then every key is written and the page reloads with them.
//    Storage that kept its keys (other browsers) is never overwritten from
//    the copy, so a stale copy can't undo anything. After that answer, every
//    write is sent back ('melbostads-state-set', debounced, and on pagehide),
//    so the copy follows the page; nothing is sent before the answer, or an
//    empty visit would overwrite the copy it is about to restore.
// Nothing is sent before the parent's origin is known: the request carries
// nothing, and save() waits for a valid origin (location's ancestorOrigins
// where the browser has it, else the first answer).
// test-shell-auth.mjs pins the exchange, the script tag on every page, a
// save() beside every write of the token, and the shell's listener.

(function () {
	'use strict';

	var KEY = 'mflAuthToken';
	var SHELL_ORIGIN = /^https:\/\/[a-z0-9-]+\.melbostads\.com$/;
	var RELOADED = 'shellAuthReloaded'; // when this tab last reloaded for the copy
	var RELOAD_GAP_MS = 15000;
	var PUSH_DELAY_MS = 300;

	var api = { SHELL_ORIGIN: SHELL_ORIGIN, save: function () {} };
	if (typeof window === 'undefined') return;
	window.shellAuth = api;
	var framed = false;
	try { framed = window.top !== window.self; } catch (e) { framed = true; }
	if (!framed || !window.parent || !window.parent.postMessage) return;

	var store = null;
	try { store = window.localStorage; } catch (e) { /* blocked: the token path still answers */ }
	var startedEmpty = false;
	try { startedEmpty = !!store && store.length === 0; } catch (e) { /* treat as kept */ }

	var shellOrigin = null;
	try {
		var a = window.location.ancestorOrigins;
		if (a && a.length && SHELL_ORIGIN.test(a[0])) shellOrigin = a[0];
	} catch (e) { /* learnt from the answer instead */ }
	var pending; // a save() made before the origin was known; undefined = none
	var answered = false; // state is sent back only after the shell's answer
	var pushTimer = null;

	function read() {
		try { return store.getItem(KEY) || null; } catch (e) { return null; }
	}
	function send(token) {
		window.parent.postMessage({ type: 'melbostads-auth-set', token: token || null }, shellOrigin);
	}
	// Every key but the token, which has its own path (so a logout is never
	// undone by a copy of the state).
	function snapshot() {
		var out = {};
		try {
			for (var i = 0; i < store.length; i++) {
				var k = store.key(i);
				if (k !== null && k !== KEY) out[k] = store.getItem(k);
			}
		} catch (e) { /* send what was read */ }
		return out;
	}
	function pushState() {
		clearTimeout(pushTimer);
		pushTimer = null;
		if (!answered || !shellOrigin || !store) return;
		window.parent.postMessage({ type: 'melbostads-state-set', state: snapshot() }, shellOrigin);
	}
	function schedulePush() {
		if (!answered) return;
		clearTimeout(pushTimer);
		pushTimer = setTimeout(pushState, PUSH_DELAY_MS);
	}
	// Reload once the copy is written, unless this tab did so moments ago
	// (RELOAD_GAP_MS), so storage that drops writes across a reload can't loop.
	// Not "once a session": Safari keeps a tab's sessionStorage when it
	// restores the tab, and a once-a-session guard left a second restore in
	// the same tab logged out until a manual refresh (myTV, December 2026).
	function reloadFor() {
		var last = 0;
		try { last = Number(window.sessionStorage.getItem(RELOADED)) || 0; } catch (err) { /* the read-back still guards */ }
		var now = Date.now();
		if (now - last < RELOAD_GAP_MS) return false;
		try { window.sessionStorage.setItem(RELOADED, String(now)); } catch (err) { /* reload anyway */ }
		window.location.reload();
		return true;
	}

	api.save = function (token) {
		if (shellOrigin) send(token);
		else pending = token || null;
	};

	// Every write to this page's localStorage, by any script, is sent on.
	// Patched on the prototype: assigning to localStorage.setItem would store
	// a key called "setItem" instead.
	if (store && window.Storage && window.Storage.prototype) {
		var proto = window.Storage.prototype;
		['setItem', 'removeItem', 'clear'].forEach(function (name) {
			var orig = proto[name];
			if (typeof orig !== 'function') return;
			proto[name] = function () {
				var out = orig.apply(this, arguments);
				if (this === store) schedulePush();
				return out;
			};
		});
	}
	window.addEventListener('pagehide', function () { if (pushTimer) pushState(); });
	window.addEventListener('visibilitychange', function () {
		if (pushTimer && window.document && window.document.visibilityState === 'hidden') pushState();
	});

	window.addEventListener('message', function (e) {
		if (e.source !== window.parent || !SHELL_ORIGIN.test(e.origin)) return;
		var d = e.data;
		if (!d || d.type !== 'melbostads-auth' || answered) return;
		shellOrigin = e.origin;
		var mine = read();
		var theirs = typeof d.token === 'string' && d.token ? d.token : null;
		if (pending !== undefined) {
			// A login or logout made before the answer stands over the shell's.
			send(pending);
			theirs = pending;
			pending = undefined;
		}
		var state = d.state && typeof d.state === 'object' ? d.state : null;
		var restore = startedEmpty && state ? Object.keys(state).filter(function (k) { return k !== KEY && typeof state[k] === 'string'; }) : [];
		var wrote = false;
		try {
			restore.forEach(function (k) { store.setItem(k, state[k]); });
			if (restore.length) wrote = store.getItem(restore[0]) === state[restore[0]];
			if (theirs && !mine) {
				store.setItem(KEY, theirs);
				if (read() === theirs) wrote = true;
			}
		} catch (err) { wrote = false; }
		answered = true;
		if (wrote && reloadFor()) return;
		if (mine && mine !== theirs) send(mine);
		pushState();
	});
	window.parent.postMessage({ type: 'melbostads-auth-get' }, '*');
})();
