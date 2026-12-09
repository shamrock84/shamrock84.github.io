// Prints the parts of libbyapp.com's own (public) web client that handle
// the setup-code pairing, so myBooks' Holds pairing (api/_lib/libby.mjs)
// can do what Libby's site does after chip/clone/code answers
// `result: 'fulfilled'` with a `blessing` (seen in Vercel logs, 2026-12-09,
// once the phone entered the site's code). The client is the JavaScript
// every visitor's browser downloads; this reads it and prints the text
// around each match. No account, nothing sent but plain GETs.
// Run 1 (2026-12-09) found the pairing: after `fulfilled`, the web client
// POSTs chip/clone { blessing }, then forgetIdentity() and a fresh sync.
// Run 2 reads how its sentry module sends a POST and what forgetIdentity does.
// Run 3: how the sentry module encodes a POST body (_requestOptions, post).
const TERMS = (process.env.TERMS || '_requestOptions=function,s.post=function,s.get=function,_defaultRequestHeaders=function').split(',');
const SPAN = Number(process.env.SPAN) || 900;
const MAX = Number(process.env.MAX) || 12;

const html = await (await fetch('https://libbyapp.com/')).text();
// Any .js the page names (quoted any way), plus the build's main.js, which
// the capture saw loaded as /dewey-<version>/src/main.js.
const named = [...html.matchAll(/["'`]([^"'`\s]+\.js)["'`]/g)].map((m) => m[1]);
const build = html.match(/dewey-[\d.]+/)?.[0] || 'dewey-22.3.0';
const scripts = [...new Set([...named, `/${build}/src/main.js`])].map((p) => new URL(p, 'https://libbyapp.com/').href);
console.log('page html head:', html.slice(0, 600).replace(/\s+/g, ' '));
console.log('scripts:', scripts.join(' '));
const seen = new Set();
const queue = [...scripts];
while (queue.length) {
  const url = queue.shift();
  if (seen.has(url) || seen.size > 40) continue;
  seen.add(url);
  const res = await fetch(url);
  const text = await res.text();
  console.log(`\n##### ${url} (${res.status}, ${text.length} chars)`);
  // Follow other scripts it loads from the same build folder.
  for (const m of text.matchAll(/["'`]([^"'`\s]*?\/[\w./-]+\.js)["'`]/g)) {
    if (/^(https?:)?\/\//.test(m[1]) && !m[1].includes('libbyapp.com')) continue;
    try { const u = new URL(m[1], url).href; if (u.includes('libbyapp.com') && !seen.has(u)) queue.push(u); } catch {}
  }
  for (const term of TERMS) {
    let i = -1;
    let n = 0;
    while ((i = text.indexOf(term, i + 1)) !== -1 && n < MAX) {
      n++;
      console.log(`\n--- "${term}" #${n} at ${i} ---\n${text.slice(Math.max(0, i - SPAN), i + SPAN)}`);
      i += SPAN; // skip overlapping matches
    }
    if (!n) console.log(`(no "${term}")`);
  }
}
