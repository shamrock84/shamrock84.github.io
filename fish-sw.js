// Keeps fish.html on the phone so it reopens with no signal, which is where My
// Catch is used: a phone drops a background page when it needs the memory, and
// without this, coming back to it on the ice is a blank "no connection" page.
// The fish themselves are safe either way (a queue in localStorage).
//
// Registered by fish.html with scope /fish, so no other page is affected. The
// network always goes first and the kept copy is only a fallback (or when one
// bar of signal hangs past TIMEOUT_MS), so a deploy is never held back by it.
// Only the page and the scripts and images it needs are handled; API calls go to
// Vercel, another origin, and pass straight through. In the fish.melbostads.com
// shell the outer page isn't covered, so offline use means melbostads.com/fish.

const CACHE = 'myfish-1';
const PAGE = '/fish.html';
const FILES = [PAGE, '/site-switcher.js', '/shell-auth.js', '/task-attachments.js', '/images/fishlogo.png', '/images/walleye-vs-sauger.png'];
const TIMEOUT_MS = 5000;

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('myfish-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  const isPage = e.request.mode === 'navigate' && /^\/fish(\.html)?$/.test(url.pathname);
  const file = isPage ? PAGE : url.pathname;
  if (!isPage && !FILES.includes(file)) return;
  const opened = caches.open(CACHE);
  let copy = null; // taken before the page can start reading the answer
  const network = fetch(e.request).then((res) => { if (res.ok) copy = res.clone(); return res; });
  // Refreshes the kept copy, even when the answer came too late to be used.
  e.waitUntil(network.then(async () => {
    if (copy) await (await opened).put(file, copy);
  }).catch(() => { /* offline: keep what we have */ }));
  e.respondWith((async () => {
    const kept = await (await opened).match(file);
    if (!kept) return network;
    const slow = new Promise((resolve) => { setTimeout(() => resolve(kept), TIMEOUT_MS); });
    return Promise.race([network.catch(() => kept), slow]);
  })());
});
