// Keeps the login when a site is opened through its per-app host shell
// (shells/<key>.html, framing melbostads.com/<page> on <key>.melbostads.com).
// Loaded by all eight sites from <head>; does nothing unless framed.
//
// Why: the login is a token in localStorage (mflAuthToken). Framed under
// ffl.melbostads.com, the page's storage is not the storage it has at
// melbostads.com, and on iOS Safari a login made in the frame did not survive
// to the next visit (December 2026; the shells had assumed WebKit would give
// a same-site frame melbostads.com's own storage, never confirmed on iOS).
// The shell is the top-level page, so its own localStorage keeps like any
// site's; it holds a copy of the token and hands it to the frame.
//
// The exchange (the shell's half is the script at the bottom of each shell):
//  - framed, this asks the parent for its token ({ type: 'melbostads-auth-get' });
//  - the shell answers { type: 'melbostads-auth', token } to melbostads.com only;
//  - an answer is taken only from the parent window, from an https
//    *.melbostads.com origin (SHELL_ORIGIN). A token this page lacks is
//    written to localStorage and the page reloads, since every page
//    reads its token when its script starts;
//  - a page that logs in or out calls window.shellAuth.save(token | null),
//    which the shell stores or clears. A page that has a token the shell
//    lacks (a login before this existed) sends it on the first answer.
// Nothing secret is sent before the parent's origin is known: the request
// carries no token, and save() waits for a valid origin (location's
// ancestorOrigins where the browser has it, else the first answer).
// test-shell-auth.mjs pins the exchange, the script tag on every page, a
// save() beside every write of the token, and the shell's listener.

(function () {
	'use strict';

	var KEY = 'mflAuthToken';
	var SHELL_ORIGIN = /^https:\/\/[a-z0-9-]+\.melbostads\.com$/;
	var RELOADED = 'shellAuthReloaded'; // when this tab last reloaded for a token
	var RELOAD_GAP_MS = 15000;

	var api = { SHELL_ORIGIN: SHELL_ORIGIN, save: function () {} };
	if (typeof window === 'undefined') return;
	window.shellAuth = api;
	var framed = false;
	try { framed = window.top !== window.self; } catch (e) { framed = true; }
	if (!framed || !window.parent || !window.parent.postMessage) return;

	var shellOrigin = null;
	try {
		var a = window.location.ancestorOrigins;
		if (a && a.length && SHELL_ORIGIN.test(a[0])) shellOrigin = a[0];
	} catch (e) { /* learnt from the answer instead */ }
	var pending; // a save() made before the origin was known; undefined = none

	function read() {
		try { return window.localStorage.getItem(KEY) || null; } catch (e) { return null; }
	}
	function send(token) {
		window.parent.postMessage({ type: 'melbostads-auth-set', token: token || null }, shellOrigin);
	}

	api.save = function (token) {
		if (shellOrigin) send(token);
		else pending = token || null;
	};

	window.addEventListener('message', function (e) {
		if (e.source !== window.parent || !SHELL_ORIGIN.test(e.origin)) return;
		var d = e.data;
		if (!d || d.type !== 'melbostads-auth') return;
		shellOrigin = e.origin;
		if (pending !== undefined) { send(pending); pending = undefined; return; }
		var mine = read();
		var theirs = typeof d.token === 'string' && d.token ? d.token : null;
		if (theirs && !mine) {
			// Reload only if the write stuck, and not again within
			// RELOAD_GAP_MS, so storage that drops writes across a reload can't
			// loop. Not "once a session": Safari keeps a tab's sessionStorage
			// when it restores the tab, so a second restore in the same tab
			// wrote the token and skipped the reload, leaving the page logged
			// out until a manual refresh (myTV, December 2026).
			var last = 0;
			try { last = Number(window.sessionStorage.getItem(RELOADED)) || 0; } catch (err) { /* the read-back below still guards */ }
			var now = Date.now();
			try { window.localStorage.setItem(KEY, theirs); } catch (err) { return; }
			if (read() !== theirs || now - last < RELOAD_GAP_MS) return;
			try { window.sessionStorage.setItem(RELOADED, String(now)); } catch (err) { /* reload anyway */ }
			window.location.reload();
		} else if (mine && mine !== theirs) {
			send(mine);
		}
	});
	window.parent.postMessage({ type: 'melbostads-auth-get' }, '*');
})();
