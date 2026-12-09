---
paths:
  - "scripts/fetch-rosters.mjs"
  - "scripts/lib/**"
  - "scripts/push-snapshot.sh"
  - "scripts/backfill-history.mjs"
  - "scripts/backfill-scoring.mjs"
  - "scripts/probe-*"
  - "myffl.html"
  - "api/waivers.js"
---

# The Analytics and Waivers cards

These fail silently, which is why most are pinned by tests that run the page's script in a `vm`.

- **Top Available reads the rankings, not our rosters** (`rankingPools` + per-league `available`; `test-top-available.mjs`). K/DST leave the pool before truncation, never in `buildRankingIndex`.
- **`available: null` is "couldn't tell", `[]` is "nothing free"; only `[]` belongs in a denominator.**
- **A redrafting league still on last season is hidden on the page, not the sync** (`awaitingRollover`).
- **Top Available must never median across Redraft and Dynasty** (FantasyPros lists that disagree by a hundred places): one card per `TOP_AVAILABLE_GROUP`, none for Draft Only. Elsewhere Dynasty and Salary Cap are separate pills (`SUBTAB_GROUP`).
- **The merged cards** (Bye Weeks, the exposure cards, Power Rankings, Team Needs) carry no `data-league-type`, so present groups come from `analyticsPresentGroups(leagues)`, never rendered cards. `searchAwareRefreshers` entries are pruned when their card leaves the DOM, or toggles leak closures.
- **Exposure page sizes are paired** (`PLAYER_EXPOSURE_PAGE_SIZE`, `ANALYTICS_PAGE_SIZE`) so side-by-side cards come out level; change row height, change both.
- **Injury vs Loss Exposure split one vocabulary by `INJURY_SETTLED`; never re-rank `INJURY_SEVERITY`**, which also picks the winner when providers disagree. Injury detail and NFL team are sub-lines/suffixes, never columns. **Don't go back to Sleeper for injury news** (`probe-injury-detail.yml`).
- **The Waivers tab is live-only, login-gated, and never enters `data/rosters.json` or Actions logs** (`api/waivers.js`, `test-waivers.mjs`). Re-run `probe-waivers-auctions.yml` before changing a parser. **ESPN's `PENDING` claims have processed twins** to drop. A failed read never renders as "nothing pending". An auction's end is derived (`foldMflAuctions`), and it also closes on any later add of the player.
