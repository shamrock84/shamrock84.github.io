// Pins the header site switcher (site-switcher.js), shared by myFFL, myVST,
// myBangers, myFAM, myFish, myBooks, myTV and myGames. What can drift silently:
//  - the cycle: four sites wrap, so the first's "prev" is the last;
//  - a page's data-site not matching a SITES key (the strip then never builds
//    and nobody notices, because the page's own h1 stays);
//  - a page's own logo differing from the SITES entry, so the neighbour's
//    thumbnail on the other pages shows a different image than the page itself;
//  - a shell that stops telling its frame it is a Home Screen app, which would
//    bring the switcher back there;
//  - every site's page loading the script, since the slide transition needs
//    both the page being left and the one entered to carry its CSS rule.
// There is no DOM: the script is evaluated in a vm (it returns early without
// document.currentScript) and its pure helper is called directly.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { BADGE_TASK_KEYS } from '../api/fam.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source = fs.readFileSync(path.join(root, 'site-switcher.js'), 'utf8');
const context = vm.createContext({ console });
vm.runInContext(source, context);
const { SITES, neighbours, badgeFor, webApp } = context.SiteSwitcher;

// The cycle.
const keys = [...SITES].map((s) => s.key);
assert.deepEqual(keys, ['fam', 'vst', 'ffl', 'fish', 'books', 'tv', 'games', 'bangers']);
const at = (k) => { const n = neighbours(SITES, k); return [n.prev.key, n.current.key, n.next.key]; };
assert.deepEqual(at('fam'), ['bangers', 'fam', 'vst']);
assert.deepEqual(at('vst'), ['fam', 'vst', 'ffl']);
assert.deepEqual(at('ffl'), ['vst', 'ffl', 'fish']);
assert.deepEqual(at('fish'), ['ffl', 'fish', 'books']);
assert.deepEqual(at('books'), ['fish', 'books', 'tv']);
assert.deepEqual(at('tv'), ['books', 'tv', 'games']);
assert.deepEqual(at('games'), ['tv', 'games', 'bangers']);
assert.deepEqual(at('bangers'), ['games', 'bangers', 'fam']);
assert.equal(neighbours(SITES, 'nope'), null);
// The desktop outer pair wraps too.
assert.equal(neighbours(SITES, 'fam').prev2.key, 'games');
assert.equal(neighbours(SITES, 'fam').next2.key, 'ffl');
assert.equal(neighbours(SITES, 'bangers').next2.key, 'vst');
// Below five sites it would repeat a site, so it is omitted.
assert.equal(neighbours(SITES.slice(0, 4), 'fam').prev2, null);
assert.equal(neighbours(SITES.slice(0, 4), 'fam').next2, null);
// Two sites still work (prev and next are the same page).
const two = SITES.slice(0, 2);
assert.equal(neighbours(two, 'fam').prev.key, 'vst');
assert.equal(neighbours(two, 'fam').next.key, 'vst');

// Every page loads the script and declares itself, and its own logo is the one
// the switcher draws for it elsewhere.
const pages = { ffl: 'myffl.html', vst: 'vikings.html', bangers: 'bangers.html', fam: 'index.html', fish: 'fish.html', books: 'mybooks.html', tv: 'mytv.html', games: 'mygames.html' };
for (const site of SITES) {
	const html = fs.readFileSync(path.join(root, pages[site.key]), 'utf8');
	assert.ok(
		html.includes(`<script src="/site-switcher.js" data-site="${site.key}"></script>`),
		`${pages[site.key]} must load site-switcher.js with data-site="${site.key}"`,
	);
	assert.equal(html.split('<script src="/site-switcher.js"').length - 1, 1, `${pages[site.key]} loads it once`);
	const logo = html.match(/<h1[^>]*class="site-title"[^>]*>[\s\S]*?<img src="([^"]+)"/);
	assert.ok(logo, `${pages[site.key]} has a site-title h1 with a logo`);
	assert.equal('/' + logo[1], site.img, `${pages[site.key]}'s own logo matches SITES`);
	// (images/ isn't checked out in CI's sparse checkout, so file existence can't be asserted for logos.)
	// The home page's href is '/', which is index.html.
	assert.ok(fs.existsSync(path.join(root, site.href === '/' ? 'index.html' : site.href.slice(1))), `${site.href} exists`);
}

// The logo badges: nothing at zero or unknown, myFFL's problems added in.
assert.equal(badgeFor(undefined), null);
assert.equal(badgeFor({ tasks: 0, problems: 0 }), null);
assert.deepEqual({ ...badgeFor({ tasks: 1 }) }, { text: '1', label: '1 open task' });
assert.deepEqual({ ...badgeFor({ tasks: 2, problems: 1 }) }, { text: '3', label: '2 open tasks, 1 problem' });
assert.equal(badgeFor({ tasks: 0, problems: 4 }).text, '4');
assert.equal(badgeFor({ tasks: 120 }).text, '99+');
// The server counts every site in the cycle, each from its own key, and every
// page reports its own count.
assert.deepEqual(Object.keys(BADGE_TASK_KEYS).sort(), [...keys].sort());
assert.equal(new Set(Object.values(BADGE_TASK_KEYS)).size, keys.length);
for (const [key, file] of Object.entries(pages)) {
	assert.ok(fs.readFileSync(path.join(root, file), 'utf8').includes('window.SiteSwitcher.report({'), `${key} reports its count`);
}

// Home Screen web app: the switcher is hidden there, and only there.
const win = ({ mode = false, ios, framed = false, search = '' } = {}) => {
	const w = { matchMedia: () => ({ matches: mode }), navigator: { standalone: ios }, location: { search } };
	w.self = w;
	w.top = framed ? {} : w;
	return w;
};
assert.equal(webApp(win()), false, 'a browser tab');
assert.equal(webApp(win({ ios: false, framed: true })), false, 'a shell in a browser tab');
assert.equal(webApp(win({ mode: true })), true, 'display-mode standalone');
assert.equal(webApp(win({ ios: true })), true, 'the iOS flag');
assert.equal(webApp(win({ framed: true, search: '?webapp=1' })), true, 'the shell says so');
assert.equal(webApp(win({ framed: true, search: '?a=b&webapp=1' })), true);
assert.equal(webApp(win({ framed: true, search: '?webapp=10' })), false);
assert.equal(webApp(win({ search: '?webapp=1' })), false, 'a copied link in a tab keeps the switcher');

// Every shell passes the marker as an app, and only then.
for (const [key, page] of Object.entries(pages)) {
	const html = fs.readFileSync(path.join(root, `shells/${key}.html`), 'utf8');
	const script = html.slice(html.lastIndexOf('<script>') + 8, html.lastIndexOf('</script>'));
	const src = (opts, search) => {
		const frame = {};
		const w = { ...win(opts), addEventListener() {} };
		vm.runInContext(script, vm.createContext({ window: w, document: { getElementById: () => frame }, location: { search, hash: '#tab' } }));
		return frame.src;
	};
	const at = `https://melbostads.com/${page}`;
	assert.equal(src({}, ''), `${at}#tab`, `shells/${key}.html in a browser tab`);
	assert.equal(src({}, '?a=b'), `${at}?a=b#tab`);
	assert.equal(src({ ios: true }, ''), `${at}?webapp=1#tab`, `shells/${key}.html as an iOS app`);
	assert.equal(src({ mode: true }, '?a=b'), `${at}?a=b&webapp=1#tab`, `shells/${key}.html as an app, keeping the query`);
}

console.log('site switcher ok');
