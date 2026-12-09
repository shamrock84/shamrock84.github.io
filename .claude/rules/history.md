---
paths:
  - "scripts/fetch-rosters.mjs"
  - "scripts/lib/**"
  - "scripts/push-snapshot.sh"
  - "scripts/backfill-history.mjs"
  - "scripts/backfill-scoring.mjs"
  - "scripts/probe-*"
  - "myffl.html"
  - ".github/workflows/backfill-history.yml"
  - ".github/workflows/backfill-scoring.yml"
---

# History, placements and payouts

- **History is one Results and one Finances card across all leagues, and renders logged out.** Editing a guessed finish is login-only.
- **MFL final placement is derived from the brackets**, never standings (seeding) (`computeMflSeasonPlacements`, `test-history.mjs`). The parameter is **`BRACKET_ID`**. ESPN uses `rankCalculatedFinal` (**never `rankFinal`**, always zero).
- **Bracket names are classified by keyword** (`bracketFamily`). Unplaceable results fall back to regular-season order with `guessed: true`, rendered red.
- **Only `guessed: false` retires a year; guesses are re-read at most weekly** (`GUESSED_RETRY_DAYS`, `historyLookupIsDue`, `test-history-retry-throttle.mjs`). The sync's backfill doesn't sleep through a 429 and abandons on one (`mflRateLimited`); `backfill-history.mjs` re-reads everything.
- **The backfill is budgeted across syncs** (`HISTORY_MFL_PER_LEAGUE_BUDGET`) and shares the `rosters-data-write` concurrency group with the sync.
- **`historyLeagueIds` overrides `history.league[]` outright.**
- **`draftonly` leagues rank by points through week 17** (`computeMflSeasonPlacementsByPoints`), never a guess, with their own budget.
- **Payouts: weekly highs cover weeks 1–18, season totals weeks 1–17** — the manager's cutoffs. `leagueStandings.pf` is no shortcut. Points are rounded to two decimals; **never round `salaryAdjustments`**.
- **A franchise without a matchup is a flat entry under `weeklyResults.franchise`** (`test-weekly-scores.mjs`); reading only `.matchup` drops it.
- **`startYear` is a floor; `isBeforeStartYear` is the authoritative gate.** The Results card averages `rank`, never the raw fraction.
