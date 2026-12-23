---
paths:
  - "blanka/**"
  - "scripts/build-blanka.mjs"
  - "scripts/blanka/**"
---

# Blanka's portfolio (`/blanka`)

- **The pages are generated: edit `scripts/blanka/` and run `node scripts/build-blanka.mjs`, never `blanka/**/index.html`.** The script's header says how to add a project. `style.css`, `site.js` and `favicon.svg` are hand-written. `test-blanka.mjs` fails on a stale page, a missing picture or an unused one.
- **It is a professional site, separate from the rest of melbostads.com**: no `site-switcher.js`, no links to the family apps, and no contact details or client claims Blanka hasn't supplied.
- **Pictures live in `images/blanka/`**, which Vercel skips. Every one rides each Pages deploy (every 4 hours), so compress before adding.
