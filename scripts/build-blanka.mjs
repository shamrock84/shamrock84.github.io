// Writes melbostads.com/blanka, Blanka's design portfolio, from
// scripts/blanka/projects.json. Run it after any change there and commit the
// result; test-blanka.mjs fails when the committed pages are out of date.
//
//   node scripts/build-blanka.mjs
//
// Pages are generated and committed, rather than rendered in the browser, so
// each project has its own address, title and link preview: these links get
// sent to clients.
//
// To add a project: put its pictures in images/blanka/<slug>/ as NAME.webp
// (about 1400-1600px on the long side), plus NAME-sm.webp (800px) for any over
// 900px, then add an entry to projects.json. Array order is display order.
//   tile.cover            one picture filling the main-page tile, or
//   tile.at               which part of that picture to keep (e.g. "top")
//   tile.bg + tile.spread a color with three pictures fanned out on it (the
//                         middle one in front)
//   images                [name, alt text] pairs, in page order
//   sections              in place of images, for a series: { title, images }
//                         groups, each one full-width row under its heading.
//                         A group can add text under the heading, and an image
//                         a caption: [name, alt text, caption]. `link` is
//                         [slug, label], a link to another project
//   style: "blocks"       color-block layout, matching the London Calling page
//                         (see scripts/blanka/presentation-guide.md). A section
//                         with a title opens a full-width block: bg, ink ("dark"
//                         for dark text), label, lead (one large sentence), text,
//                         and its images beside the words, on a light panel when
//                         `panel` is set, next to each other when `side` is set
//                         (else stacked), cropped to `fit` when given. Sections
//                         without a title sit below it: label, text, images and
//                         colors ([name, hex, relative width])
//                         `titleLogo` shows a client's logo as the title.
//                         The top can carry `services` (a list) and `facts`
//                         ([heading, text]) in place of the intro.
//   body                  a hand-written page body in scripts/blanka/, used in
//                         place of intro + images. {{img:NAME|alt}} is a picture.
//
// The Stripology book's inside pages are 270px wide on purpose: they hold
// patterns GE Designs sells, so they show the layout with the fine print hard to follow.
//
// Pictures live in images/, not blanka/, because Vercel's upload and every
// sparse checkout already leave images/ out.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const SITE = 'https://melbostads.com/blanka/';
const NAME = 'Blanka Melbostad';

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Width and height from a WebP header, so pages reserve space before pictures
// load. Pillow writes plain lossy files (VP8); the other two are for pictures
// exported by other tools.
export function webpSize(b) {
  const kind = b.toString('latin1', 12, 16);
  if (kind === 'VP8 ') return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  if (kind === 'VP8X') return [b.readUIntLE(24, 3) + 1, b.readUIntLE(27, 3) + 1];
  if (kind === 'VP8L') { const n = b.readUInt32LE(21); return [(n & 0x3fff) + 1, ((n >>> 14) & 0x3fff) + 1]; }
  throw new Error(`not a WebP file (${kind})`);
}

function picture(slug, name) {
  const dir = new URL(`images/blanka/${slug}/`, root);
  const [w, h] = webpSize(readFileSync(new URL(`${name}.webp`, dir)));
  const small = existsSync(new URL(`${name}-sm.webp`, dir));
  const smallW = small ? webpSize(readFileSync(new URL(`${name}-sm.webp`, dir)))[0] : 0;
  return { w, h, small, smallW, path: `images/blanka/${slug}/${name}` };
}

// `up` is the relative path to the repository root, so the pages also work from
// a local server or another domain.
function img(p, alt, up, sizes, eager) {
  const srcset = p.small ? ` srcset="${up}${p.path}-sm.webp ${p.smallW}w, ${up}${p.path}.webp ${p.w}w" sizes="${sizes}"` : '';
  return `<img src="${up}${p.path}.webp"${srcset} width="${p.w}" height="${p.h}" alt="${esc(alt)}"${eager ? '' : ' loading="lazy"'}>`;
}

// A picture that opens full size (site.js turns the link into a viewer).
const zoom = (p, alt, up, sizes, eager) =>
  `<a class="zoom" href="${up}${p.path}.webp" style="--ar:${(p.w / p.h).toFixed(3)}${p.w < 300 ? `;max-width:${p.w}px` : ''}">${img(p, alt, up, sizes, eager)}</a>`;

// Rows of equal height: take pictures until their shapes add up to a full row.
function gallery(project, up) {
  const pics = project.images.map(([name, alt]) => ({ ...picture(project.slug, name), alt }));
  const rows = [];
  let row = [], sum = 0;
  for (const p of pics) {
    row.push(p);
    sum += p.w / p.h;
    if (sum >= 1.9) { rows.push(row); row = []; sum = 0; }
  }
  if (row.length) rows.push(row);
  return rows.map((r, i) => {
    const ar = r.reduce((n, p) => n + p.w / p.h, 0);
    // A short last row keeps the usual height instead of stretching.
    const cap = ar < 1.9 ? ` style="max-width:${Math.round((ar / 1.9) * 100)}%"` : '';
    return `<div class="row"${cap}>${r.map((p) => zoom(p, p.alt, up, `(max-width: 640px) 100vw, ${Math.round((p.w / p.h / Math.max(ar, 1.9)) * 100)}vw`, i === 0)).join('\n')}</div>`;
  }).join('\n');
}

// Dark text on light swatches, white on dark ones.
function swatch([name, hex, grow]) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const light = r * 0.299 + g * 0.587 + b * 0.114 > 150;
  return `<div class="${light ? 'light' : 'dark'}" style="flex-grow:${grow};background:${hex}"><b>${esc(name)}</b>${hex}</div>`;
}

const seeLink = (s) => (s.link ? `<p class="see"><a href="../${s.link[0]}/">${esc(s.link[1])}</a></p>` : '');

function figures(project, s, up, sizes, eager) {
  return (s.images || []).map(([name, alt, caption]) => {
    const p = picture(project.slug, name);
    const pic = zoom(p, alt, up, sizes(p), eager);
    return `<figure style="--ar:${(p.w / p.h).toFixed(3)}">${pic}${caption ? `<figcaption>${esc(caption)}</figcaption>` : ''}</figure>`;
  }).join('\n');
}

// Color blocks: the logo beside its words on its own color, then light sections.
function blocks(project, up) {
  let light = 0;
  return project.sections.map((s, i) => {
    if (s.title) {
      const pics = figures(project, s, up, () => '(max-width: 960px) 100vw, 620px', i === 0);
      const style = `background:${s.bg}${s.fit ? `;--fit:${s.fit}` : ''}`;
      return `<section class="hero${s.ink === 'dark' ? ' ink' : ''}${s.fit ? ' fit' : ''}" style="${style}"><div class="in"><div class="words">${s.label ? `<p class="kinds">${esc(s.label)}</p>` : ''}<h2>${esc(s.title)}</h2>${s.lead ? `<p class="lead">${esc(s.lead)}</p>` : ''}<p>${esc(s.text)}</p>${seeLink(s)}</div><div class="screen${s.panel ? ' panel' : ''}${s.side ? ' side' : ''}">${pics}</div></div></section>`;
    }
    const pics = figures(project, s, up, () => '(max-width: 640px) 100vw, 50vw');
    const colors = s.colors ? `<div class="colors">${s.colors.map(swatch).join('')}</div>` : '';
    return `<section${light++ % 2 ? '' : ' class="white"'}><div class="in">${s.label ? `<h3>${esc(s.label)}</h3>` : ''}${s.text ? `<p>${esc(s.text)}</p>` : ''}${colors}${pics ? `<div class="pics${s.images.length === 1 ? ' one' : ''}">${pics}</div>` : ''}${seeLink(s)}</div></section>`;
  }).join('\n');
}

// A series: one row per section, however many pictures it holds.
function series(project, up) {
  return project.sections.map((s, i) => {
    const pics = s.images.map(([name, alt, caption]) => ({ ...picture(project.slug, name), alt, caption }));
    const ar = pics.reduce((n, p) => n + p.w / p.h, 0);
    const row = pics.map((p) => {
      const pic = zoom(p, p.alt, up, `(max-width: 640px) 50vw, ${Math.round((p.w / p.h / ar) * 100)}vw`, i === 0);
      return p.caption ? `<figure style="--ar:${(p.w / p.h).toFixed(3)}">${pic}<figcaption>${esc(p.caption)}</figcaption></figure>` : pic;
    }).join('\n');
    return `<section>${s.title ? `<h2>${esc(s.title)}</h2>` : ''}${s.text ? `<p class="text">${esc(s.text)}</p>` : ''}<div class="row">${row}</div>${seeLink(s)}</section>`;
  }).join('\n');
}

// `small` is the strip of other projects at the foot of a project page.
function tile(project, up, eager, small) {
  const t = project.tile;
  const art = t.cover
    ? img(picture(project.slug, t.cover), '', up, small ? '(max-width: 640px) 45vw, 16vw' : '(max-width: 640px) 100vw, 50vw', eager)
    : t.spread.map((n) => img(picture(project.slug, n), '', up, small ? '(max-width: 640px) 20vw, 7vw' : '(max-width: 640px) 40vw, 22vw', eager)).join('');
  const bg = t.bg ? ` style="background:${t.bg}"` : t.at ? ` style="--at:${t.at}"` : '';
  const href = up === '../' ? `${project.slug}/` : `../${project.slug}/`;
  return `<a class="tile" href="${href}"><div class="art ${t.cover ? 'cover' : 'spread'}"${bg}>${art}</div><div class="cap">${small ? `<span class="name">${esc(project.title.split(': ')[0])}</span>` : `<span class="name">${esc(project.title)}</span><span class="cat">${esc(project.category)}</span>`}</div></a>`;
}

function page({ title, description, url, here, css, body }) {
  return `<!doctype html>
<!-- Generated by scripts/build-blanka.mjs. Edit scripts/blanka/, not this file. -->
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${url}">
<meta property="og:type" content="website">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(description)}">
<meta property="og:url" content="${url}">
<meta property="og:image" content="https://melbostads.com/images/blanka/og.jpg">
<meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="${css}favicon.svg" type="image/svg+xml">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Libre+Bodoni:wght@400;700&family=Montserrat:wght@400;500;600&display=swap">
<link rel="stylesheet" href="${css}style.css">
<script src="${css}site.js" defer></script>
</head>
<body>
<header class="site"><a class="brand" href="${here}">${NAME}</a><span class="job">Graphic Designer</span></header>
${body}
<footer class="site">© ${NAME}</footer>
</body>
</html>
`;
}

// Every generated file as { path: text }, so the test can compare without writing.
export function build() {
  const projects = JSON.parse(readFileSync(new URL('scripts/blanka/projects.json', root), 'utf8'));
  const out = {};
  out['blanka/index.html'] = page({
    title: `${NAME} · Graphic Designer`,
    description: 'Branding, packaging, illustration, books and campaigns by graphic designer Blanka Melbostad.',
    url: SITE, here: './', css: './',
    body: `<main class="grid">\n${projects.map((p, i) => tile(p, '../', i < 4)).join('\n')}\n</main>`,
  });
  projects.forEach((p, i) => {
    const up = '../../';
    // The six projects that follow this one, wrapping round to the start.
    const others = [1, 2, 3, 4, 5, 6].map((n) => projects[(i + n) % projects.length]);
    const main = p.body
      ? readFileSync(new URL(`scripts/blanka/${p.body}`, root), 'utf8')
          .replace(/\{\{img:([\w-]+)\|([^}]*)\}\}/g, (_, n, alt) => zoom(picture(p.slug, n), alt, up, '(max-width: 640px) 100vw, 60vw'))
          .trim()
      : p.style === 'blocks'
      ? `<main class="lc blocks">
<section class="top"><div class="in"><div><h1${p.titleLogo ? ' class="logo"' : ''}>${p.titleLogo ? img(picture(p.slug, p.titleLogo), p.title, up, '(max-width: 640px) 100vw, 540px', true) : esc(p.title)}</h1><p class="cat">${esc(p.category)}</p>${p.services ? `<ul class="services">${p.services.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}</div>${p.facts ? `<div class="facts">${p.facts.map(([h, t]) => `<h2>${esc(h)}</h2><p>${esc(t)}</p>`).join('')}</div>` : `<p>${esc(p.intro)}</p>`}</div></section>
${blocks(p, up)}
</main>`
      : `<main class="project">
<div class="intro"><div><h1>${esc(p.title).replace(': ', ':<br>')}</h1><p class="cat">${esc(p.category)}</p></div>${p.intro ? `<div>${p.introTitle ? `<h2>${esc(p.introTitle)}</h2>` : ''}<p>${esc(p.intro)}</p></div>` : ''}</div>
${p.sections ? series(p, up) : gallery(p, up)}
</main>`;
    out[`blanka/${p.slug}/index.html`] = page({
      title: `${p.title} · ${NAME}`,
      description: p.description || p.intro || `${p.title}: ${p.category} by ${NAME}.`,
      url: `${SITE}${p.slug}/`, here: '../', css: '../',
      body: `${main}
<nav class="more" aria-labelledby="more">
<div class="head"><h2 id="more">More projects</h2><a href="../">See all projects</a></div>
<div class="strip">${others.map((o) => tile(o, up, false, true)).join('\n')}</div>
</nav>`,
    });
  });
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = build();
  for (const [path, text] of Object.entries(out)) {
    const url = new URL(path, root);
    mkdirSync(new URL('./', url), { recursive: true });
    writeFileSync(url, text);
  }
  console.log(`wrote ${Object.keys(out).length} pages`);
}
