// Prints the parts of libbyapp.com's own (public) web client that match
// TERMS, with the text around each. The client is the JavaScript every
// visitor's browser downloads; no account, nothing sent but plain GETs.
// Written for the removed myBooks Holds pairing; the outcome is in
// probe-libby-web.mjs's header. What it found (2026-12-09, build 22.3.0):
//   Run 1 (blessing, fulfilled, clone/code, pointer): chip-code-output polls
//     chip/clone/code {code, role} every 3s; "fulfilled" hands e.blessing to
//     interview-authenticate-transfer, which POSTs chip/clone {blessing},
//     then forgetIdentity() and a patron sync.
//   Run 2 (forgetIdentity, "chip"): forgetIdentity only clears the cached
//     identity; acquireChip POSTs chip?c=d:<version>&s=0&v=<chip prefix>
//     with Bearer the stored identity.
//   Run 3 (_requestOptions, s.post): sentry POST bodies are JSON
//     (_requestBody: Content-Type application/json); requests send
//     credentials (cookies) and Accept: application/json.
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
