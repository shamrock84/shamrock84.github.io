---
paths:
  - "scripts/fetch-rosters.mjs"
  - "scripts/lib/**"
  - "scripts/push-snapshot.sh"
  - "scripts/backfill-history.mjs"
  - "scripts/backfill-scoring.mjs"
  - "scripts/probe-*"
  - "myffl.html"
---

# Rankings, projections and power

- **The automatic ranking set follows the calendar** (`automaticRankingType`, `test-season-phase.mjs`): `ROS` from kickoff through the Super Bowl, else `DYNASTY`/`DRAFT`. The FantasyPros year is not `YEAR` between New Year and the Super Bowl.
- **FantasyPros player URLs are read off the response, never built from a name** (`playerPageUrl`).
- **Five things are duplicated across the sync boundary, and each drift is silent:**
  - `normalizeName` (page) vs `normalizePlayerName` — `test-top-available.mjs`.
  - `POWER_POSITIONS` — identical in both.
  - The rollover comparison (`isPastWeeklyRolloverCutoff` vs `pastWeeklyRolloverCutoff`) — `test-problems-digest.mjs`; the setting lives only in `WEEKLY_ROLLOVER_CUTOFF`.
  - `POSITION_ORDER` — the page's is the sync's minus IDP (`test-shared-constants.mjs`).
  - `medianGameResult` (page vs `api/_lib/weeklyresults.mjs`) — `test-monday-night-mania.mjs`.
- **Power ranks are homegrown** (`computeLeaguePower`, `test-power-rank.mjs`). **A Sleeper id must never touch the MFL id join** — both are small numeric strings and a wrong join looks plausible. Scores compare only within a league.
- **The Win column joins the Avg; with no record it is left out, never counted as zero** (`powerRowAverage`).
- **Sleepers: the type is `SLEEPERS`, plural** — FantasyPros silently serves the Draft list for an unknown type (`test-sleepers.mjs`).
- **Team Needs calls `computeMyPowerRows` outright** so both cards agree (`test-team-needs.mjs`).
- **One power basis card-wide** (`powerDetailBasis`): projections, or ranking pools when projections are dark; a column never mixes the two.
- **In season, `fetchProjections` asks for `ros=true`, not `week=0`** (frozen); `powerUsesPreseasonProjections` guards it.
- **Roster-limit violations are computed** (`rosterLimitProblems`). At a limit is not over it; **`"0-0"` means unconfigured, not a cap of zero.**
