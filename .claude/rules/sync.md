---
paths:
  - "scripts/fetch-rosters.mjs"
  - "scripts/lib/**"
  - "scripts/push-snapshot.sh"
  - "scripts/check-snapshot.mjs"
  - "scripts/audit-providers.mjs"
  - "scripts/backfill-*"
  - "scripts/probe-*"
  - ".github/workflows/**"
  - "data/rosters.json"
  - "data/mfl-league-meta.json"
  - "data/depth-charts.json"
  - "api/live-scoring.js"
  - "api/trigger-sync.js"
---

# Sync, seasons and rate limits

- **The sync degrades, it never fails.** Each league falls back to its previous entry (`previousById`) with an `error` field; FantasyPros can't fail the run. **An unreachable host is skipped for the rest of the run** (`transport` errors only, not HTTP errors; `test-unreachable-host.mjs`).
- **Non-MFL fetches start at the top of `main()` via `startEarly`** so they run under the paced MFL passes. Keep MFL calls out of them.
- **The commit step is `scripts/push-snapshot.sh`**, which re-applies the data files if `main` moved (`test-push-snapshot.mjs`). Never `git pull --rebase`: the checkout is shallow.
- **MFL requests are paced per entry point; never make the gate global** (`paceMflRequest`, `test-mfl-request-pacing.mjs`). It chains request *starts* on a promise, because a time check lets `Promise.all` callers burst. Live scoring must fit `maxDuration: 30` and answers by `liveScoringDeadlineMs` (`test-live-scoring-deadline.mjs`). The intervals are guesses; move one only after a probe.
- **The login retries transient failures; a cookieless 200 does not** (`mflLogin`, `test-mfl-login-retry.mjs`); that is wrong credentials.
- **`TYPE=league` is read once per league per run and threaded as a local — never a field on the result**, which would ship to every visitor. Its slow half is cached in `data/mfl-league-meta.json` (`lib/league-meta.mjs`, `test-league-meta.mjs`), a separate file because the page downloads all of `rosters.json`.
- **Owner names come from the league's regional host** (`fetchMflOwnerNames`); the generic host mishandles the session (`probe-mfl-owner-name.mjs`). Render via `teamNameWithOwner`.
- **The season is per league, resolved by availability** (`resolveSeason`, `test-season-rollover.mjs`). Only a definitive absence moves a league — never a 429 or ESPN 401. **The default year (`YEAR`, `providers.mjs`) is the NFL season, never the calendar year** (`test-season-year.mjs`): the calendar breaks every league on January 1.
- **Scoring format is read from the league** (`detectScoringFormat`); a rate other than 1, 0.5 or 0 is `null`, never a rounded guess.
- **The availability pass runs last, once a day, and must not be folded into the roster fetch** — that cost enough rate limit to 429 what followed.
- **A finished `draftonly` league's roster is frozen** (`draftonlyRosterIsSettled`, `test-draftonly-freeze.mjs`); standings are still fetched every sync, and scoring is skipped by *type*. A roster growing after its draft means `draftInProgress` is still true.
- **`weekResult` is asked by week number and carried forward, never derived from `scoring`** (MFL zeroes it Tuesday; `api/_lib/weeklyresults.mjs`, `test-weekly-results.mjs`).
- **A league mid-draft is skipped and its `available` cleared** (`draftStatusFromResults`, `test-draft-status.mjs`); zero picks means "couldn't tell". **`TYPE=league`'s draft fields are settings, not state.**
- **Every checkout uses `filter: blob:none` plus the shared sparse-checkout block** (except `deploy-pages.yml`; `syntax-check.yml` adds `.claude` and `shells`). Copy it from `sync-fantasy-rosters.yml` into any new workflow.
- **`syntax-check.yml` runs every `scripts/test-*.mjs`; nothing to register** (except `test-set-lineup.mjs`, a real MFL write).
- **Probe and manual test workflows are `workflow_dispatch`-only — never add a `schedule`.** A new provider field starts with a probe.
- **Snapshot checks flag contradictions, not league state** (`lib/snapshot-checks.mjs`). Legality is the digest's job. Never a `test-*.mjs` over the real snapshot, which would fail unrelated PRs. **From week 15, playoff teams without a game make three checks warn instead of error** (`PLAYOFFS_START_WEEK`; the header says why), so a red `check-snapshot` job is real in any week.
- **The provider audit** (`audit-providers.mjs`, weekly, read-only): a settled week read back unscored is "couldn't tell", never a comparison.
