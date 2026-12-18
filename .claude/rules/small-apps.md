---
paths:
  - "mybooks.html"
  - "mytv.html"
  - "mygames.html"
  - "scripts/probe-psn.mjs"
  - "scripts/probe-steam.mjs"
  - "api/_lib/igdb.mjs"
  - "api/_lib/gamelist.mjs"
  - "api/_lib/steamimport.mjs"
  - "scripts/probe-igdb.mjs"
  - "api/_lib/trakt.mjs"
  - "api/_lib/tvshows.mjs"
  - "scripts/probe-trakt.mjs"
  - "scripts/clear-watchlist-started.mjs"
  - "scripts/restore-watched-dropped.mjs"
  - "vikings.html"
  - "bangers.html"
  - "index.html"
  - "fish.html"
  - "api/_lib/fishtrips.mjs"
  - "api/_lib/fishlures.mjs"
  - "api/_lib/bookupdate.mjs"
  - "scripts/sync-goodreads.mjs"
  - "scripts/lib/goodreads.mjs"
  - "scripts/probe-goodreads.mjs"
  - "api/vikings.js"
  - "api/bangers.js"
  - "api/fam.js"
  - "api/_lib/sharedalbum.mjs"
  - "api/_lib/calendarfeed.mjs"
  - "data/bangers.json"
  - "data/vikings-history.json"
  - ".github/workflows/backfill-vikings-history.yml"
  - "scripts/backfill-vikings-history.mjs"
  - "scripts/fetch-books.mjs"
  - "scripts/lib/hardcover.mjs"
  - "data/books.json"
  - ".github/workflows/sync-books.yml"
---

# The small apps: myVST (`vikings.html`), myBangers (`bangers.html`), myFAM (`index.html`), myFish (`fish.html`), myBooks (`mybooks.html`), myTV (`mytv.html`), myGames (`mygames.html`)

## Shared across all seven

- **Tasks and Quick Links are the same cards on every site; keep them in step.** Each site has its own Upstash keys (`vikings:*`, `bangers:*`, `fam:*`, `fish:*`, `books:*`, `tv:*`, `games:*`; **never share keys**). Quick-links GET is public; tasks GET and every POST are login-gated. `BANGERS_TASKS=1` / `FAM_TASKS=1` / `FISH_TASKS=1` / `BOOKS_TASKS=1` / `TV_TASKS=1` / `GAMES_TASKS=1` point the task scripts at them (`test-fam.mjs`, `test-mytv.mjs`, `test-mygames.mjs`).
- **Every site's tabs take `#<tab>` links and the address follows the tab** (`tabFromHash`/`syncHash`; myFFL's `viewFromHash`). Keep the eight in step.
- **The "Dev" Quick Links group's source is myFFL's copy in `config/leagues.json`**; edit it there, then run `sync-dev-quicklinks.yml` (`test-sync-dev-quicklinks.mjs`) to rewrite the other seven.
- **New endpoints ride `api/fam.js`** (the 12-function cap): myFish, myBooks, myTV and myGames have none of their own.

## myVST (`api/vikings.js`, `test-vikings.mjs`)

- **GET is public and POST login-gated — the opposite of `plans.js`**; editing lives only in the Admin tab.
- **The schedule is home games only**: `nflSchedules.teams.MIN` plus `nflPreseason`, kept out of `nflSchedules` so myFFL's bye logic never sees it. Patches key on `${season}-${week}` (`-p` preseason, `-po1..3` playoffs). Earlier seasons are `data/vikings-history.json` (`backfill-vikings-history.yml`, yearly).
- **`SEAT_GROUPS` (the season tickets) are home games only; an away game shows just the seats added to it by hand** (`awaySeatGroups`). **Never renumber a seat in `SEAT_GROUPS` or rename a venue id in `VENUES` once data is saved.** Travel (`vikings:travel`) stores no derived venue or result (`venueFor`, `tripResult`).

## myBangers (`api/bangers.js`, `test-bangers.mjs`)

- **Admin's Save commits `data/bangers.json` straight to `main`**, so validation is the only guardrail; stale saves are refused by `baseSha`.
- **A vote is `HSETNX` on `bangers:votes:<yearId>`, so one name casts one vote under a race — never read-modify-write a document.** Vote and nominate need `BANGERS_VOTE_PASSWORD` (500 when unset, never open). Nobody votes for their own nomination (`isOwnNomination`). The public tally carries counts, never names.
- **Each year has one phase in `bangers:year-states`** (no entry = Complete). **The server sets a newly added year Pending in the same request, before the commit** (`markPending`); never move that to the page. **The server enforces the phase on every vote and nomination; the page's hiding is cosmetic** (nominations are public in the file). `nominate` re-checks its duplicate and limit rules inside the retry loop.

## myFAM (`index.html`) and myFish (`fish.html`)

- **myFAM Photos/Calendar read public iCloud feeds via `api/fam.js`** (links only in Vercel env). **Photos' cache follows Apple's signed-link expiry (`photoCacheMs`), never a fixed timer**, or served links are dead.
- **myFish's trip log is Upstash, replaced whole on Save** (`validateTrips`, `test-fish.mjs`). **A blank count is `null`, never 0**; counts-based stats use only `hasCounts` trips. Its Photos card copies myFAM's (keep in step). **A lure's photo is never in the list**: own key `fish:lurephoto:<id>` (≤80KB). Rename a fisherman with `rename-fish-name.yml`.

## myBooks (`test-hardcover-books.mjs`, `test-mybooks.mjs`)

- **Hardcover only** (`sync-books.yml` → `fetch-books.mjs`; `lib/hardcover.mjs`). Only `privacy_setting_id` 1 is written (the file is public); never `created_at`. **`popularity` is rounded** (`roundedPopularity`), or every sync rewrites the file. Unlike the rosters sync it **fails loudly**, keeping the old file. Read `probe-hardcover.mjs` before changing the query.
- **Writes go through `api/fam.js` `resource=bookupdate|bookadd`** (`_lib/bookupdate.mjs`, `test-books-write.mjs`, `probe-hardcover-writes` RUNs). **A rating, 100% or the last page marks a book Read**, so Save sends none. `bookadd` refuses a book already in the library (Hardcover's add moves it). **Never retry an unanswered mutation.**
- **Its sync button POSTs `api/trigger-sync.js?target=books`** (own cooldown), then reads the commit's file from GitHub, not Pages.
- **Goodreads write-back** (`sync-goodreads.mjs` after the books commit in `sync-books.yml`; `lib/goodreads.mjs`, `test-goodreads-sync.mjs`, `probe-goodreads.mjs` RUNs). **Replays only changes since its baseline** (`data/goodreads-sync.json`; first run writes nothing), shelf, rating and Reading progress, never removes. **Progress is a legacy-site post** (`POST /user_status.json` with the home page's csrf session; `postProgress`, its own `PROGRESS_POST_BUDGET`), **only when Goodreads has the book currently-reading at another position** (`/home/load_reading_sessions`, read once a run): each post is a feed update, so never retried in a run. **Goodreads shelves per edition: write only to the edition found shelved (`findEdition`) or remembered (`gr`)**; the first unshelved candidate only for a book new since the baseline (`onRecord`), or the manager gets duplicates (Piranesi, 2026-12-16). **At most `APPSYNC_CALL_BUDGET` API calls a run** (the WAF refuses the 7th without its challenge token; don't solve the challenge); reads are book pages, never the API.

## myTV (`test-mytv.mjs`)

- **Trakt is the backend** (`api/_lib/trakt.mjs` via `api/fam.js` `resource=tvtrakt`, POST): it keeps the history; the page reads and writes only through it. **myTV is public: only `shows` is answered logged out, and never by a Trakt sync: `publicShows` serves the cache or `tv:shows:last` (the last model built or patched, no expiry; Disconnect deletes it) (`TV_PUBLIC_ACTIONS`); **cron-job.org rebuilds it hourly** through `resource=tvrefresh` (`handleTvRefresh`: `GAMETIME_CHECK_SECRET` Bearer only, never a login token; rebuild only, no Trakt write); every other action stays login-gated**, and the page drops every control logged out. **The Shows tab is one `action: 'shows'` call** (`_lib/tvshows.mjs`, model cached 10 min in `tv:shows:cache`; a write patches it **keeping its first expiry** (`savePatched`), or a busy evening keeps one calendar alive past midnight; Disconnect deletes it). **Every date is Central Time, never the device's or UTC** (`TIME_ZONE` in both `mytv.html` and `tvshows.mjs`; `ctDay`): Airing soon's days and times, History's days and years (`tv:history` v2). The calendar is read from the UTC day before (16 days) and the page drops anything before today (CT). **Settle the token (`accessToken`) before parallel Trakt reads**, or each spends the single-use refresh token. Posters come from TMDB by the show's TMDB id (`addPosters`, optional Vercel `TMDB_API_TOKEN`), each looked up once and kept in `tv:posters`; never per load. The same TMDB answer gives the network logo beside each row's title (`tv:netlogos`, first network with a logo). `TV_TASKS=1` wins over every task flag but `GAMES_TASKS=1`.
- **Sign-in is the device flow with PKCE: no client secret, only Vercel's `TRAKT_CLIENT_ID`.** Tokens live in Upstash (`tv:trakt:*`) and never reach the page. **Refresh tokens are single-use: save the new pair before anything else.** Read Trakt's real answers with `probe-trakt.yml` (through the link, so only `SITE_PASSWORD`); `action: 'get'` is GET-only on allowlisted paths (`validReadPath`).
- **The only writes are `history-add`/`-remove`, `watchlist-add`/`-remove`, `drop`/`undrop` and `rating-add`/`-remove`**, validated and rebuilt (`validateHistoryAdd`, `validateHistoryIds`, `validateShowIds`); only the import's three are raw actions. **Restore** (Dropped card, `restoreShow`) un-drops and rebuilds; a never-watched show goes back on the watchlist. **Trakt serves `/users/hidden/dropped` stale for minutes after a change**, so every drop and restore is also kept in `tv:hidden:pending` and wins for an hour (`applyPendingHidden`); never trust a re-read right after the write. Watching's stop button moves a show to Did not finish (`drop-show`, `dropShow` patches the cache; no confirm (tried and removed), Restore undoes). **Want to watch's Start moves a show to Watching without a play** (`start-show`, `startShow`): Trakt has no such state, so it is ours in `tv:started` (`{ at, row }`, the row because the show leaves the Trakt watchlist); the model places it in Watching (never stalled) and hides it from Want to watch, and the stop button clears it. (A ✓ S01E01 Start was tried and removed, PR #774.) **A ✓ on a show on the watchlist takes it off** (`unlist`, decided by the page's Watchlist card; its ✗ relists); `clear-watchlist-started.yml` cleared the ones started before (dry run unless `apply`). `restore-watched-dropped.yml` un-drops every Did not finish show with every aired episode watched (Television Time's Archive held finished shows; dry run unless `apply`). **Ratings are Trakt's whole 1–10, shown as stars out of five** (`MyTV.stars`; `rate`, 0 clears, `rateShow` patches the cache on every card's row, which Review's Top rated view relies on: `MyTV.topRated` gathers rated rows from every card, highest first). The Watching card pages the model's `watching` then `stalled` together (`watchingRows`; its total counts both; both get progress reads, so a ✓, `MAX_PROGRESS` in all), with Caught up behind a toggle at its bottom. **Finished and Top rated are one Review card, and Anticipated and Popular one Discover card, each switched by a toggle** (`CARD_VIEWS`/`cardView`, each card's last view kept in localStorage; Review's rows are `reviewRows`, also its `RATE_HOME`; the Finished total switches it to Finished). Did not finish has a Recent / Rating toggle too (`CARD_VIEWS.dropped`, opens on Rating: best first, unrated last, `MyTV.byRating`); clicking the chosen button again reverses it (`orders`, `cardReverse`; unrated stay last). Stars show on Review's tiles and on the Watching card's and Did not finish rows, each card with its own bar (`RATE_HOME`). **Never retry an unanswered history write: Trakt records a second play** (the page locks that show until a reload). **Undo removes one play by its history id, never by episode** (that erases rewatches); the page has no raw remove (`watched`/`unwatched`, `markWatched` in `tvshows.mjs`, which patch the cache), and one write runs at a time. **Airing soon's ✓ watches an episode early**: only on a show's first episode there and not past an unwatched aired one (`earlyWatchable`); the server drops it from Airing soon and keeps it on the Recently watched entry for Undo, and a rebuild leaves out calendar episodes already in the history index. **Search** (`searchShows`, `/search/show`; dots encoded, since `validReadPath` refuses `..`) adds with `watchlist` (patches the cache) or ✓ S01E01, which is `watched` and rebuilds the model for a show it doesn't hold. The Television Time import (Admin, `MyTV.planImport` in the `mytv-logic` block) re-reads Trakt and skips what it has, so re-running it is the recovery. **Trakt pages its sync lists even unasked: read every page** (`hasMorePages`). **`/sync/watched/shows` has no seasons any more (probe RUN 3): episode counts, History and the import's skip-list come from `/sync/history/episodes`** (250 a page), indexed in `tv:history` (`syncHistoryIndex`: incremental by `start_at`, rebuilt when Trakt's total disagrees). The import stops before writing if that read comes back empty or short. Archive maps to Dropped. **Trakt's dates are a show's home broadcast only**, so a non-US show is flagged (`country`, `MyTV.abroad`) and can be held: `hold` stores `{ season, until }` in `tv:holds` (never Trakt; `setHold`), and until that CT day the season and later ones count as not aired (`holdProgress`, placed in Caught up, never Finished, out of Airing soon). **A weekly hold (`weekly: true`) is a US run one a week from its premiere** (`until`, may be past): episode n waits until `until` + 7(n−1), or + 7(n−k) after a k-episode premiere (`premiere`, stored only above 1; `usEpisodeDay`), Airing soon lists those US days (`usDay`), and the row drops the hold once every known episode is out (`placeHeld`, used at every placement). A held show always gets a progress read. **Anticipated and Popular are Trakt's public charts** (`/shows/anticipated`, `/shows/popular` top 100; not the account's); the page hides shows already on another card (`MyTV.chartRows`), + is `watchlist`, and − is ours, one list for both views, `tv:anticipated:ignored` (`ignoreAnticipated`; never Trakt); Trakt's `anime` genre is always left out (`ANTICIPATED_SKIP_GENRES`).

## myGames (`test-mygames.mjs`)

- **Mostly a skeleton**: myTV's cards, empty, plus the Admin tab (`?resource=gamestasks|gamesquicklinks`). **Add a game searches IGDB** (`resource=gamesearch`, POST, login-gated; `_lib/igdb.mjs`, Vercel `TWITCH_CLIENT_ID`/`TWITCH_CLIENT_SECRET`); **Want to play and Playing are ours** (`resource=gameslist`, `_lib/gamelist.mjs`): one Upstash hash `games:list`, a field per IGDB id, so each write is one HSET/HDEL, **never a read-modify-write of a document**; the game's details are the search hit's, validated (`validateGame`) and stored, never re-read from IGDB. GET public (the lists show logged out), POST login-gated, each answer the whole list. `added` survives moves; `since` orders. **The Twitch app token is kept** (`games:igdb:token`, a day short of its expiry), never fetched per search; a 401 renews it once. The search term is escaped into the Apicalypse query (`apicalypseString`). **Results are reworked after IGDB** (probe RUN 1): add-ons dropped by words in the `game_type` name ("Pack / Addon"; "Standalone" stays), never in `where`, so an unknown type drops nothing (`isAddon`); 50 searched plus 20 by name contains, most rated (`nameQuery`, fails soft: IGDB's search misses long names, RUN 2), then an exact name with ratings, then `total_rating_count` (`rankHits`); platforms named (`platformName`). Real answers: `probe-igdb.yml`. `GAMES_TASKS=1` wins over every other task flag.
- **PlayStation is unofficial** (no Sony API; the PlayStation App's endpoints as psn-api calls them). Read what it answers with `probe-psn.yml` (`PSN_NPSSO` secret, as good as the password; the log is public, so mask every token) before building on it. Keep calls few: heavy use can get the account banned. **Steam is official** (Valve's Web API, `STEAM_API_KEY`/`STEAM_ID` secrets; the profile's Game details must be Public): read it with `probe-steam.yml`, which also checks matching to IGDB by Steam app id (RUN 1: 350 of 352; source 1); match by id, never by name. **The Steam import** (`resource=gamesrefresh`, `_lib/steamimport.mjs`; cron-job.org with `GAMETIME_CHECK_SECRET`, or Admin's button logged in; `STEAM_API_KEY`/`STEAM_ID` in Vercel; one run at a time, `games:steam:lock`): Playing = matched games played in 30 days, else the last 3; Want to play = the wishlist. **It moves or removes only its own entries (`source: 'steam'`, shed by any hand change); a hand-made Want to play moves only on a play inside the window.** **× is remembered in `games:dismissed`** (a hand add clears it); the import never re-adds a dismissed game. **Steam and IGDB are read before the first list write, and an empty library is an error** (a private profile answers 200 with none), so a failed run changes no list. Matches kept in `games:steam:match` (misses retried weekly), play time in `games:steam:library`, outcome in `games:steam:status`.
