---
paths:
  - "myffl.html"
  - "api/login.js"
  - "api/plans.js"
  - "api/_lib/auth.mjs"
  - "api/_lib/cors.mjs"
---

# Auth, plans and writes

- **Auth is stateless**: `SITE_PASSWORD` buys an HMAC-signed 30-day Bearer token (`api/_lib/auth.mjs`); MFL credentials never reach the browser. **Login rate limits fail open if the store is down — don't make them fail closed** (`test-api-rate-limits.mjs`).
- **Plans sync through `api/plans.js`** (Upstash REST via plain `fetch`, not the `redis://` store). **Strategy about other people's leagues goes to Upstash, never the repo — that is the whole privacy model.**
- **A merge is a union and can't express a deletion.** A device merges once, then plain-GETs (`syncPlansOnReturn`); `''` tombstones carry deletions. Two-device behaviour is only visible in `test-plan-sync.mjs`.
- **The login gate is intended — gate any new card reading roster, ranking, finance or lineup data.** It only deters a league mate; the same data is public in the repo, so don't file that as a bug or rely on the gate for anything sensitive. History is deliberately ungated.
- **Favorites ride the plans document** (`favorites.nflTeams`, `test-nfl-favorites.mjs`); only replace carries an un-favorite, and an unpushed local list wins (`myfflFavoritesPending`). Match through `favoriteTeamKey`. Highlighting is purple, never gold; favorites sort first only where order is free.
