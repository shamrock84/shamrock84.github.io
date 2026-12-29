// The header site switcher shared by myFFL, myVST, myBangers, myFAM (the
// melbostads.com home page, index.html), myFish, myBooks, myTV and myGames.
//
// Each page loads this from <head> with a plain (non-deferred) script tag and
// says which site it is: <script src="/site-switcher.js" data-site="ffl">.
// On DOMContentLoaded it lifts the page's own `header .site-title` h1 (the
// "my" + logo markup, so the existing .site-logo dark-mode rules still apply)
// into a strip, flanked by the previous and next site's logo, faded, each with
// an arrow. A click on an arrow or neighbour, or a horizontal swipe on the
// strip, navigates there. Eight sites cycle: the last one's "next" is the
// first. It behaves the same logged in or out; it only links to public pages.
//
// Why it is a plain script in <head> and not deferred: the slide transition
// below needs its `pagereveal` listener registered before the new page's first
// render, and its CSS rule present in both the page being left and the one
// being entered.
//
// Failure modes, all deliberate:
//  - If this file doesn't load (the Vercel copy of myffl.html doesn't serve
//    it), the page's own h1 stays exactly as it was. Nothing is hidden until
//    the strip is built.
//  - The links are real hrefs, so open-in-new-tab and no-JS clicks work; the
//    click handler only intercepts a plain left click, to add the slide.
//  - Adding a site is one entry in SITES. Order is display order; the page's
//    own data-site must match a `key`. test-site-switcher.mjs pins that each
//    page's logo is the SITES entry's logo.
//  - The swipe is on the strip only, never the page: myFFL has horizontally
//    scrolling tables, and `touch-action: pan-y` hands vertical scrolling back
//    to the browser while keeping horizontal drags for us.
//
// On a phone the strip is capped at 430px and shows one neighbour each side.
// On a desktop (min-width: 900px) it widens to 75% of the viewport and shows a
// second neighbour each side, fainter, so five of the sites are in view.
// Widening without the extra pair would only spread three logos further
// apart. The outer pair is in the DOM everywhere and hidden by CSS below the
// breakpoint, so resizing needs no JS. With fewer than five sites the outer
// pair would repeat the inner one (or the page itself), so it is left out.
//
// Badges: logged in, each logo carries its site's count of open tasks (myFFL's
// adds its Problems Digest rows); none at zero, none logged out. The counts
// come in one call (`resource=sitebadges`, api/fam.js) on load and on coming
// back to the page, with this tab's last answer (sessionStorage) painted first
// so a switch doesn't blink. The site being viewed knows better than the
// server, so its page calls SiteSwitcher.report() whenever its own count is
// drawn (updateAdminTabBadge) and that number wins; report() is also how a
// login or logout gets here. The digest exists only in myffl.html, so myFFL's
// report is posted for the other sites to show: elsewhere it is as old as the
// last time myFFL was open. A failed call leaves what is shown, or nothing.
// The badges sit in a layer over the track, placed from each logo's measured
// box, because inside it the track's edge fade and the neighbours' opacity
// would wash them out.
//
// Opened as a Home Screen web app, the strip holds only this site's logo and
// badge: no neighbours, arrows or swipe, since an app icon is for one site.
// webApp() decides, and a browser tab is never affected. The strip is still
// built, so the header's height and the badge are the same either way.
//
// Not done on purpose: no prefetch of the neighbours (myffl.html is ~1MB and
// a visit to myVST would pay for it every time), and no ← → keyboard shortcut
// (it fights text fields and the tables' own scrolling).

(function () {
	'use strict';

	// href and img are root-relative; see base() for the Vercel copy.
	var SITES = [
		// The home page. Its logo is a black-on-transparent SVG, so the pages' dark-mode invert filter works on it like the PNGs.
		{ key: 'fam', name: 'myFAM', href: '/', img: '/images/famlogo.svg', alt: 'FAM — Melbostads' },
		{ key: 'vst', name: 'myVST', href: '/vikings.html', img: '/images/seasonticketlogo.png', alt: 'VST — Vikings Season Tickets' },
		{ key: 'ffl', name: 'myFFL', href: '/myffl.html', img: '/images/ffl_black.gif', alt: 'FFL' },
		// Black on transparent, like the others, so the dark-mode invert filter works on it.
		{ key: 'fish', name: 'myFish', href: '/fish.html', img: '/images/fishlogo.png', alt: 'Fish — Ice Fishing' },
		{ key: 'books', name: 'myBooks', href: '/mybooks.html', img: '/images/mybookslogo.png', alt: 'Books' },
		// Black on transparent SVG, like myFAM's.
		{ key: 'tv', name: 'myTV', href: '/mytv.html', img: '/images/mytvlogo.svg', alt: 'TV' },
		// Black on transparent SVG, like myTV's.
		{ key: 'games', name: 'myGames', href: '/mygames.html', img: '/images/mygameslogo.svg', alt: 'Games' },
		{ key: 'bangers', name: 'myBangers', href: '/bangers.html', img: '/images/bangerslogo.png', alt: 'Certified Banger' },
	];

	// The sites either side of `key`, wrapping. Pure, so the test can run it.
	function neighbours(order, key) {
		var n = order.length;
		var i = -1;
		for (var j = 0; j < n; j++) if (order[j].key === key) i = j;
		if (i < 0) return null;
		return {
			current: order[i], prev: order[(i + n - 1) % n], next: order[(i + 1) % n],
			// The outer pair, shown on desktop; null when it would repeat a site.
			prev2: n >= 5 ? order[(i + n - 2) % n] : null,
			next2: n >= 5 ? order[(i + 2) % n] : null,
		};
	}

	// A site's badge from its { tasks, problems } entry: the number, and the words
	// for a screen reader or tooltip. null when there is nothing to show.
	function badgeFor(entry) {
		var tasks = (entry && entry.tasks) || 0, problems = (entry && entry.problems) || 0;
		var total = tasks + problems;
		if (!total) return null;
		var words = [];
		if (tasks) words.push(tasks + ' open task' + (tasks === 1 ? '' : 's'));
		if (problems) words.push(problems + ' problem' + (problems === 1 ? '' : 's'));
		return { text: total > 99 ? '99+' : String(total), label: words.join(', ') };
	}

	// Whether `win` was opened as a Home Screen web app. navigator.standalone is
	// iOS's own flag. Framed by a host shell, the display mode isn't dependable,
	// so the shell checks and adds webapp=1 to the frame's address; the marker
	// counts only when framed, so a copied link can't hide the switcher in a tab.
	function webApp(win) {
		if (win.matchMedia && win.matchMedia('(display-mode: standalone)').matches) return true;
		if (win.navigator && win.navigator.standalone === true) return true;
		return win.top !== win.self && /[?&]webapp=1(&|$)/.test(win.location.search);
	}

	var api = { SITES: SITES, neighbours: neighbours, badgeFor: badgeFor, webApp: webApp, report: function () {} };
	if (typeof globalThis !== 'undefined') globalThis.SiteSwitcher = api;

	var script = typeof document !== 'undefined' ? document.currentScript : null;
	if (!script) return; // not in a browser page (the test loads this in a vm)
	var siteKey = script.getAttribute('data-site');
	var around = neighbours(SITES, siteKey);
	if (!around) return;

	var SWIPE_PX = 40;
	var SLIDE_KEY = 'siteSwitchDir';
	var root = document.documentElement;

	// The Vercel copy of myffl.html can't serve the sibling pages or images, so
	// it points at the real site.
	function base() {
		return /\.vercel\.app$/.test(location.hostname) ? 'https://melbostads.com' : '';
	}

	// ---- styles ---------------------------------------------------------------
	// Neighbour logos reuse the page's own .site-logo / .site-logo-prefix, so
	// size, font and dark-mode inversion come from each page, not from here.
	var css = [
		'@view-transition { navigation: auto; }',
		'@keyframes sw-out-next { to { transform: translateX(-28%); opacity: 0; } }',
		'@keyframes sw-in-next { from { transform: translateX(28%); opacity: 0; } }',
		'@keyframes sw-out-prev { to { transform: translateX(28%); opacity: 0; } }',
		'@keyframes sw-in-prev { from { transform: translateX(-28%); opacity: 0; } }',
		'html[data-sw-dir="next"]::view-transition-old(root) { animation: .26s ease-in both sw-out-next; }',
		'html[data-sw-dir="next"]::view-transition-new(root) { animation: .26s ease-out both sw-in-next; }',
		'html[data-sw-dir="prev"]::view-transition-old(root) { animation: .26s ease-in both sw-out-prev; }',
		'html[data-sw-dir="prev"]::view-transition-new(root) { animation: .26s ease-out both sw-in-prev; }',
		'.sw-host { align-self: stretch; width: 100%; }',
		'.site-switcher { position: relative; width: 100%; max-width: 430px; margin: 0 auto; height: 88px; overflow: hidden; touch-action: pan-y; user-select: none; -webkit-user-select: none; }',
		'.sw-track { position: absolute; inset: 0;',
		'  -webkit-mask-image: linear-gradient(to right, transparent 7%, #000 34%, #000 66%, transparent 93%);',
		'  mask-image: linear-gradient(to right, transparent 7%, #000 34%, #000 66%, transparent 93%); }',
		'.sw-item { position: absolute; top: 50%; left: calc(50% + var(--sw-x, 0) * min(32%, 250px));',
		'  transform: translate(-50%, -50%); margin: 0; display: flex; align-items: center; justify-content: center;',
		'  white-space: nowrap; text-decoration: none; color: inherit; }',
		'.sw-item.sw-side { opacity: .5; transform: translate(-50%, -50%) scale(.82); }',
		'.sw-arrow { position: absolute; top: 50%; transform: translateY(-50%); z-index: 2; width: 22px; height: 60px;',
		'  padding: 0; display: grid; place-items: center; cursor: pointer; border: 0; background: none;',
		'  color: var(--accent, #4F2683); opacity: .85; }',
		'.sw-arrow:hover { opacity: 1; }',
		'.sw-arrow.sw-l { left: 0; } .sw-arrow.sw-r { right: 0; }',
		'.sw-arrow svg { width: 11px; height: 40px; }',
		'.sw-item.sw-outer { display: none; }',
		'.sw-badges { position: absolute; inset: 0; z-index: 1; pointer-events: none; }',
		'.sw-badge { position: absolute; transform: translate(-50%, -50%); box-sizing: border-box; min-width: 18px; height: 18px;',
		'  padding: 0 5px; border-radius: 999px; background: var(--accent, #4F2683); color: #fff;',
		'  font: 700 11px/18px system-ui, -apple-system, sans-serif; text-align: center; }',
		// The dark theme's accent is light, so white on it would be hard to read.
		'@media (prefers-color-scheme: dark) { .sw-badge { color: #140f1e; } }',
		'@media (min-width: 900px) {',
		// Breaks out of the page's own container (index.html and vikings.html cap
		// theirs narrower), centred on it, so the strip is the same width on
		// every site and doesn't jump as you swipe between them.
		'  .site-switcher { width: 75vw; max-width: none; margin-left: calc(50% - 37.5vw); }',
		'  .sw-track { -webkit-mask-image: linear-gradient(to right, transparent 1%, #000 24%, #000 76%, transparent 99%);',
		'    mask-image: linear-gradient(to right, transparent 1%, #000 24%, #000 76%, transparent 99%); }',
		'  .sw-item { left: calc(50% + var(--sw-x, 0) * 20%); }',
		'  .sw-item.sw-outer { display: flex; opacity: .45; transform: translate(-50%, -50%) scale(.7); }',
		'}',
		'@media (prefers-reduced-motion: reduce) { .sw-item { transition: none; } }',
	].join('\n');
	var style = document.createElement('style');
	style.textContent = css;
	document.head.appendChild(style);

	// ---- navigation -------------------------------------------------------------
	var navigating = false;
	function go(site, dir) {
		if (navigating) return;
		navigating = true;
		try {
			sessionStorage.setItem(SLIDE_KEY, JSON.stringify({ d: dir, t: Date.now() }));
		} catch (e) { /* private mode: navigate without the slide */ }
		var url = base() + site.href;
		// A cross-origin Location allows setting href (or replace()), not
		// assign(), which would throw on the top window.
		if (framed()) window.top.location.href = url;
		else location.assign(url);
	}

	// Framed by a per-app host shell (shells/tv.html on tv.melbostads.com), a
	// switch must leave the shell, not load the next site inside its frame. The
	// shell is same-site, and a swipe or click is a user gesture, so WebKit lets
	// the frame navigate the top window.
	function framed() {
		return window.top !== window.self;
	}

	// Only a navigation this switcher started gets the slide; a reload, a back
	// button or a link from elsewhere keeps the browser's default (none).
	window.addEventListener('pagereveal', function (e) {
		if (!e.viewTransition) return;
		var d = 0;
		try {
			var saved = JSON.parse(sessionStorage.getItem(SLIDE_KEY));
			sessionStorage.removeItem(SLIDE_KEY);
			if (saved && Date.now() - saved.t < 5000) d = saved.d;
		} catch (err) { /* treated as no slide */ }
		var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
		if (!d || reduced) { e.viewTransition.skipTransition(); return; }
		root.setAttribute('data-sw-dir', d > 0 ? 'next' : 'prev');
		e.viewTransition.finished.then(function () { root.removeAttribute('data-sw-dir'); },
			function () { root.removeAttribute('data-sw-dir'); });
	});

	// ---- badges -----------------------------------------------------------------
	var BADGES_URL = 'https://shamrock84-github-io.vercel.app/api/fam';
	var TOKEN_KEY = 'mflAuthToken';
	var COUNTS_KEY = 'siteSwitchCounts';
	var REFRESH_GAP_MS = 60000;
	var POST_DELAY_MS = 3000; // myFFL re-renders in bursts as its plans and games arrive
	var logos = []; // { key, name, item, img, link?, badge }
	var strip = null, layer = null;
	var counts = {};
	var own = {}; // what this page reported about itself
	var token = null, loadedAt = 0;
	var postedProblems = null, postTimer = null;

	function readToken() {
		try { return localStorage.getItem(TOKEN_KEY) || null; } catch (e) { return null; }
	}

	function entryFor(key) {
		var e = counts[key] || {};
		if (key !== siteKey) return e;
		return {
			tasks: own.tasks === undefined ? e.tasks : own.tasks,
			problems: own.problems === undefined ? e.problems : own.problems,
		};
	}

	function paint() {
		if (!layer) return;
		logos.forEach(function (l) {
			var b = token ? badgeFor(entryFor(l.key)) : null;
			if (l.link) {
				l.link.setAttribute('aria-label', l.name + (b ? ', ' + b.label : ''));
				if (b) l.link.title = b.label; else l.link.removeAttribute('title');
			}
			if (!b) {
				if (l.badge) { l.badge.remove(); l.badge = null; }
				return;
			}
			if (!l.badge) {
				l.badge = document.createElement('span');
				l.badge.className = 'sw-badge';
				layer.appendChild(l.badge);
			}
			l.badge.textContent = b.text;
			// The link says it for a neighbour; the page's own h1 has no label.
			if (l.link) l.badge.setAttribute('aria-hidden', 'true');
			else { l.badge.setAttribute('role', 'img'); l.badge.setAttribute('aria-label', b.label); }
		});
		place();
	}

	// On each logo's top right corner. A logo with no box (the outer pair on a
	// phone, or an image still loading) hides its badge.
	function place() {
		if (!strip) return;
		var s = strip.getBoundingClientRect();
		logos.forEach(function (l) {
			if (!l.badge) return;
			var r = l.img.getBoundingClientRect();
			l.badge.style.display = r.width ? '' : 'none';
			// Kept clear of the arrow: a phone's right-hand logo ends beneath it.
			l.badge.style.left = Math.min(r.right - s.left, s.width - 26 - l.badge.offsetWidth / 2) + 'px';
			l.badge.style.top = Math.max(10, r.top - s.top + 4) + 'px';
		});
	}

	function saveCounts() {
		counts[siteKey] = entryFor(siteKey);
		try { sessionStorage.setItem(COUNTS_KEY, JSON.stringify(counts)); } catch (e) { /* no head start next time */ }
	}

	function loadCounts() {
		var asked = token;
		if (!asked) return;
		loadedAt = Date.now();
		fetch(BADGES_URL + '?resource=sitebadges', { headers: { Authorization: 'Bearer ' + asked }, cache: 'no-store' })
			.then(function (res) {
				if (res.status === 401) return { counts: {} };
				if (!res.ok) throw new Error('HTTP ' + res.status);
				return res.json();
			})
			.then(function (body) {
				if (asked !== token) return; // logged out, or in again, meanwhile
				counts = body.counts || {};
				saveCounts();
				paint();
			})
			.catch(function () { /* keep what is shown */ });
	}

	function setToken(next) {
		if (next === token) return;
		token = next;
		if (token) { loadCounts(); return; }
		counts = {};
		own = {};
		postedProblems = null;
		clearTimeout(postTimer);
		postTimer = null;
		try { sessionStorage.removeItem(COUNTS_KEY); } catch (e) { /* nothing kept */ }
	}

	function postProblems() {
		clearTimeout(postTimer);
		postTimer = null;
		var n = own.problems;
		if (!token || n === undefined || n === postedProblems) return;
		postedProblems = n;
		fetch(BADGES_URL, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
			body: JSON.stringify({ resource: 'sitebadges', problems: n }),
			keepalive: true, // it may be sent as the page is left
		}).then(function (res) { if (!res.ok) postedProblems = null; }, function () { postedProblems = null; });
	}

	// The page's own state: { loggedIn, tasks, problems }. A count it doesn't
	// know yet is null or left out, and the last known one stands.
	api.report = function (state) {
		setToken(state.loggedIn ? readToken() : null);
		if (token) {
			if (typeof state.tasks === 'number') own.tasks = state.tasks;
			if (typeof state.problems === 'number') {
				own.problems = state.problems;
				if (own.problems !== postedProblems) {
					clearTimeout(postTimer);
					postTimer = setTimeout(postProblems, POST_DELAY_MS);
				}
			}
			saveCounts();
		}
		paint();
	};

	function startBadges() {
		layer = document.createElement('div');
		layer.className = 'sw-badges';
		strip.appendChild(layer);
		if (window.ResizeObserver) {
			// The items too: the "my" font arriving moves a logo without resizing it.
			var ro = new ResizeObserver(place);
			ro.observe(strip);
			logos.forEach(function (l) { ro.observe(l.item); ro.observe(l.img); });
		} else window.addEventListener('resize', place);
		try { counts = JSON.parse(sessionStorage.getItem(COUNTS_KEY)) || {}; } catch (e) { counts = {}; }
		setToken(readToken());
		paint();
		var again = function () {
			if (document.visibilityState === 'hidden') { if (postTimer) postProblems(); return; }
			if (Date.now() - loadedAt > REFRESH_GAP_MS) loadCounts();
		};
		document.addEventListener('visibilitychange', again);
		window.addEventListener('pageshow', function (e) { if (e.persisted) { loadedAt = 0; again(); } });
		window.addEventListener('pagehide', function () { if (postTimer) postProblems(); });
	}

	// ---- the strip --------------------------------------------------------------
	function arrowSvg(dir) {
		var ns = 'http://www.w3.org/2000/svg';
		var svg = document.createElementNS(ns, 'svg');
		svg.setAttribute('viewBox', '0 0 11 40');
		svg.setAttribute('fill', 'none');
		svg.setAttribute('stroke', 'currentColor');
		svg.setAttribute('stroke-width', '2.4');
		svg.setAttribute('stroke-linecap', 'round');
		svg.setAttribute('stroke-linejoin', 'round');
		var line = document.createElementNS(ns, 'polyline');
		line.setAttribute('points', dir < 0 ? '9 3 2 20 9 37' : '2 3 9 20 2 37');
		svg.appendChild(line);
		return svg;
	}

	function neighbourLink(site, x, dir) {
		var a = document.createElement('a');
		a.className = 'sw-item sw-side' + (Math.abs(x) > 1 ? ' sw-outer' : '');
		a.href = base() + site.href;
		if (framed()) a.target = '_top';
		a.setAttribute('aria-label', site.name);
		a.style.setProperty('--sw-x', String(x));
		var pre = document.createElement('span');
		pre.className = 'site-logo-prefix';
		pre.textContent = 'my';
		var img = document.createElement('img');
		img.className = 'site-logo';
		img.src = base() + site.img;
		img.alt = '';
		a.appendChild(pre);
		a.appendChild(img);
		logos.push({ key: site.key, name: site.name, item: a, img: img, link: a, badge: null });
		a.addEventListener('click', function (e) {
			if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
			e.preventDefault();
			go(site, dir);
		});
		return a;
	}

	function arrowButton(site, dir) {
		var b = document.createElement('button');
		b.type = 'button';
		b.className = 'sw-arrow ' + (dir < 0 ? 'sw-l' : 'sw-r');
		b.setAttribute('aria-label', dir < 0 ? 'Previous site: ' + site.name : 'Next site: ' + site.name);
		b.appendChild(arrowSvg(dir));
		b.addEventListener('click', function () { go(site, dir); });
		return b;
	}

	function build() {
		var title = document.querySelector('header .site-title');
		if (!title || document.querySelector('.site-switcher')) return;

		var alone = webApp(window);
		strip = document.createElement('div');
		strip.className = 'site-switcher';
		if (!alone) {
			strip.setAttribute('role', 'navigation');
			strip.setAttribute('aria-label', 'Switch site');
		}
		var track = document.createElement('div');
		track.className = 'sw-track';

		// The page's own h1 becomes the centre item. Parents that aren't the
		// header (myVST wraps it in a div) must be told to span the width.
		var parent = title.parentNode;
		if (parent.tagName !== 'HEADER') parent.classList.add('sw-host');
		parent.insertBefore(strip, title);
		title.classList.add('sw-item');
		title.style.setProperty('--sw-x', '0');

		if (!alone && around.prev2) track.appendChild(neighbourLink(around.prev2, -2, -1));
		if (!alone) track.appendChild(neighbourLink(around.prev, -1, -1));
		track.appendChild(title);
		if (!alone) track.appendChild(neighbourLink(around.next, 1, 1));
		if (!alone && around.next2) track.appendChild(neighbourLink(around.next2, 2, 1));
		strip.appendChild(track);
		if (!alone) {
			strip.appendChild(arrowButton(around.prev, -1));
			strip.appendChild(arrowButton(around.next, 1));
		}
		var logo = title.querySelector('.site-logo');
		if (logo) logos.push({ key: siteKey, name: around.current.name, item: title, img: logo, link: null, badge: null });
		startBadges();
		if (alone) return;

		// Swipe: a mostly-horizontal drag of SWIPE_PX or more on the strip.
		// Left (negative dx) reveals the next site, like turning a page.
		var x0 = null, y0 = 0;
		strip.addEventListener('pointerdown', function (e) {
			if (e.target.closest && e.target.closest('.sw-arrow')) return;
			x0 = e.clientX;
			y0 = e.clientY;
		});
		strip.addEventListener('pointercancel', function () { x0 = null; });
		window.addEventListener('pointerup', function (e) {
			if (x0 === null) return;
			var dx = e.clientX - x0, dy = e.clientY - y0;
			x0 = null;
			if (Math.abs(dx) >= SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) {
				if (dx < 0) go(around.next, 1); else go(around.prev, -1);
			}
		});
	}

	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', build);
	else build();
})();
