# Lumex Slop Audit — Clients, Gateway & Sync Server

- **Commit audited:** `c2365f7` (worktree `../../../../`)
- **Scope:** `app/src/renderer`, `app/src/web-share`, `tv/tizen`, `gateway`, `server`
- **Main checkout drift:** `the main checkout` has 29 files with newer/uncommitted changes relative to `c2365f7`, including four files in this scope: `app/src/web-share/assets/player.js`, `server/app.py`, `server/test_sync.py`, and `tv/tizen/js/player.js`. Every finding touching those files is marked **`recheck after commit`**.
- **Settled exclusions honored:** Nothing from `docs/plans/cleanup-roadmap.md`'s **Keep** list (DLNA, `.gwatch-sync.json`, `gwatch.media*.v1`, trace flags, CPU/NVDEC fallbacks) is proposed for removal, and existing **Possible removals** (Tizen HLS fallback, `&subtitle=` burn-in, `LEGACY_SYNC_DOMAINS`) are not re-reported as new.

---

## Executive Summary

| Risk level | Groups | Removable lines |
| --- | --- | ---: |
| **Low** | G1, G2, G3, G4, G5, G6, G7, G12 | **1,344** |
| **Medium** | G8, G9, G10, G11 | **320** |
| **High** | — | **0** |
| **Total** | **12 groups** | **1,664** |

In addition to removable slop, this audit identified **5 real bugs** (listed separately below with concrete failure scenarios).

---

## Pattern Catalog (What We Looked For)

1. **Unreachable / speculative features** — UI, routes, state, and CSS for roles or capabilities disabled by design (`role === "admin"` in Web Share v1).
2. **Removed-UI residue** — State variables that are never set to truthy values (`expandedPath`), removed view modes (`.movie-row`, `.btn-play`, `.chip`), removed sidebar filters (`cloud`, `watched`, `history`), removed buttons (`#videoFillBtn`, Continue Watching info button), and orphaned action handlers (`toggle-tv-pick`, `recordDiscoverFeedback`).
3. **Dead / test-only exports & helpers** — Functions, prototype methods, icons, and reference verifiers with zero production callers (`renderActiveCues`, `createFilmIcon`, `recentlyAdded`, `verifyContext`/`verifyRevoke`, `VideoEngine.prototype.audioTrackIndexes`).
4. **Duplicated subsystems & utilities** — Copy-pasted prefetch pipelines, backdrop crossfaders, HLS preload/prefetch utilities, and formatting/escaping helpers across plain-JS modules.
5. **Dead, overridden, or duplicated CSS** — Unused selectors, unused custom properties, duplicate `.sr-only` / `prefers-reduced-motion` / `[hidden]` / `.player-body` rules, and broken selectors.
6. **Stale server/protocol residue** — Unused GET routes (`GET /api/drive-activity`), discarded REST return payloads on internal batched-exchange handlers, write-only fields, and unreachable validation entries (`COMMON` passwords shorter than `MIN_PASSWORD_CHARS`).

---

## Real Bugs (Separate From Slop)

### BUG-1 — Sync server drops `"spotlight"` from `homeShelves`, corrupting hidden state and shelf order *(recheck after commit)*

- **Location:** [`server/app.py:1374-1396`](../../../../server/app.py#L1374-L1396) vs [`app/src/renderer/home-shelves.js:26,53`](../../../../app/src/renderer/home-shelves.js#L26) and [`app/src/main/cloud-sync.ts:145-147`](../../../../app/src/main/cloud-sync.ts#L145-L147)
- **Failure scenario:** The desktop app renamed the `"premium"` Home shelf to `"spotlight"` (`HOME_SHELF_IDS` in `cloud-sync.ts` and `SHELVES` in `home-shelves.js`), but `server/app.py:1374` still defines `_HOME_SHELF_IDS = ("because", "tonight", "premium", "recent", "rated", "rewatch", "forgotten", "random")`. When a user hides `"spotlight"` or moves it near the top in Settings → Home, the desktop client syncs `homeShelves: { order: ["spotlight", ...], hidden: ["spotlight"] }`. `_clean_home_shelves()` silently drops `"spotlight"` from both `order` and `hidden` (not in `_HOME_SHELF_IDS`), then appends `"premium"` to the end of `order`. On the next sync pull, the client maps `"premium" -> "spotlight"` via `RENAMED_HOME_SHELVES`, which **un-hides Spotlight and forces it to the bottom of Home**.
- **Verification:** `rg -n 'homeShelves|spotlight|premium' app/src/main/ app/src/renderer/home-shelves.js server/app.py`.

### BUG-2 — Embedded Web Share player drops `originalLanguage`, hiding original-language audio & subtitle tracks *(recheck after commit for `player.js`)*

- **Location:** [`app/src/web-share/app-ui/app.js:1420-1428`](../../../../app/src/web-share/app-ui/app.js#L1420-L1428) + [`app/src/web-share/assets/player.js:3270,3830-3845`](../../../../app/src/web-share/assets/player.js#L3830-L3845)
- **Failure scenario:** `bridge.js:138` populates `item.originalLanguage` from `/api/library`, but `openEmbeddedPlayer()` builds the `movie` object passed via `frame.lumexInitialMovie` without copying `originalLanguage`. In `player.js:beginPlayback()`, when `hostFrame?.lumexInitialMovie?.id === initialMovieId`, `getLibrary()` is skipped and only `initialMovie` is placed into `state.moviesById`. As a result, `state.moviesById.get(state.movieId)?.originalLanguage` at line 3270 is always `""`. When playing any non-English/non-Swedish movie (e.g., Japanese, Korean, French) from the Web Share Home page, `filterVisibleTracks()` hides the film's original-language audio and subtitle tracks behind "Show all tracks" (whereas opening `/player?movieId=...` directly shows them).
- **Verification:** Read `app-ui/bridge.js:138`, `app-ui/app.js:1420-1435`, and `assets/player.js:3161-3277,3830-3845`.

### BUG-3 — Duplicate `visibilitychange` listener and `applyReducedMotion` call on Tizen TV startup

- **Location:** [`tv/tizen/js/app.js:2337-2361`](../../../../tv/tizen/js/app.js#L2337-L2361)
- **Failure scenario:** `bind()` registers `document.addEventListener("visibilitychange", ...)` and calls `applyReducedMotion(...)` unconditionally at lines 2337–2346, and then registers the exact same `visibilitychange` listener and `applyReducedMotion(...)` call a second time inside `api.restoreSettings().then(...)` at lines 2349–2358 (with visibly broken indentation from a copy-paste edit). Every time the Samsung TV wakes or returns to Lumex from standby/another app, `visibilitychange` fires twice, triggering two concurrent `refreshSyncedLibrary()` network calls and duplicate Home/detail re-renders plus duplicate backdrop rotation schedules.
- **Verification:** Inspected `tv/tizen/js/app.js:2335-2365` in full.

### BUG-4 — Impossible CSS selector `body.is-playing html` on Tizen TV

- **Location:** [`tv/tizen/css/tv.css:92-94`](../../../../tv/tizen/css/tv.css#L92-L94)
- **Failure scenario:** `body.is-playing html { background: transparent; }` can never match because `html` is an ancestor of `body`, never a descendant. While `body.is-playing` clears `body`'s background, `html` keeps `background: var(--bg)` (`#000000` from lines 41–47). On Tizen AVPlay, video renders on a hardware plane behind the WebView; toggling `is-playing` on `document.documentElement` (or keeping `html { background: transparent; }` while putting `var(--bg)` on `body`) is required for `html` to become transparent during playback.
- **Verification:** `rg -n 'is-playing' tv/tizen/`.

### BUG-5 — Undefined CSS token `var(--text-dim)` in DLNA approval banner & stale Settings path in Setup Wizard

- **Locations:**
  - [`app/src/renderer/styles.css:1790,1828`](../../../../app/src/renderer/styles.css#L1790)
  - [`app/src/renderer/setup-wizard.js:110`](../../../../app/src/renderer/setup-wizard.js#L110)
- **Failure scenarios:**
  1. `.dlna-approval-title span` and `.dlna-pending-ua` set `color: var(--text-dim);` with no fallback, but `--text-dim` is never defined anywhere in `styles.css` or JS (`--text-2` / `--muted` are the defined tokens). Both elements silently fall back to full-brightness inherited `--text` (`#f3f3f3`) instead of muted secondary text.
  2. The Welcome step of the Setup Assistant instructs users: `"You can reopen this from Settings → Playback at any time."` However, `#settingsSetupBtn` actually resides in **Settings → Cloud storage** (`settingsPaneCloud`, `app/src/renderer/index.html:637-649`), not Playback.
- **Verification:** Python undefined-variable scan across all renderer CSS/JS; read `index.html:597-649` and `setup-wizard.js:103-112`.

---

## Slop Findings (Grouped by Root Cause)

### Group 1 — Unreachable "Future Admin" URL Upload & Live Transfers UI in Web Share

- **Pattern:** Unreachable speculative feature (UI, bridge methods, view builders, SSE handler, CSS) for an admin role disabled in production v1.
- **Removable lines:** **800**
- **Risk:** Low | **Confidence:** High
- **Locations:**
  - [`app/src/web-share/app.html:69-88,153,183-224`](../../../../app/src/web-share/app.html#L69-L88) — `#addMovieBtn`, `#transfersWrap`/`#transfersPopover`, `#meBadge`, `#uploadDialog` (**63 lines**)
  - [`app/src/web-share/app-ui/bridge.js:20-22,168-193,338-415`](../../../../app/src/web-share/app-ui/bridge.js#L168-L193) — `toTransferItem`, `getTransfers`, `uploadUrl`, `cancelTransfer` (**107 lines**)
  - [`app/src/web-share/app-ui/view.js:869-982`](../../../../app/src/web-share/app-ui/view.js#L869-L982) — `TRANSFER_STATUS_LABELS`, `formatSpeed`, `formatEta`, `transferMetaText`, `buildTransferRow`, `buildTransfersEmpty` (**114 lines**)
  - [`app/src/web-share/app-ui/app.js:206,554-725,829-845,866,1781,1874,1884,1893,1970,2039,2057,2065,2070,2088-2093`](../../../../app/src/web-share/app-ui/app.js#L554-L725) — `syncUploadUi`, `setTransfersOpen`, `renderTransfers`, `revokeTransferCapabilities`, `loadTransfers`, `describeUploadError`, `showUploadError`, `openUploadDialog`, `submitUpload`, `bindUploadUi`, `cancelTransferFrom`, mobile Me transfers block (**206 lines**)
  - [`app/src/web-share/app-ui/app.css:591-594,2142-2418,2500-2516,2735-2737`](../../../../app/src/web-share/app-ui/app.css#L2142-L2418) — `.transfers-wrap`, `.transfers-badge`, `.transfers-popover`, `.transfer-row*`, `.upload-*`, `.tab-bar-badge`, `.me-transfers` (**301 lines**)
  - [`app/src/web-share/assets/api.js:67,88-101,639-641`](../../../../app/src/web-share/assets/api.js#L88-L101) — `isAdmin` / `canViewTransfers` / `canUpload` / `canCancelTransfer` capability flags and SSE `transfers` listener (**9 lines**)
- **Evidence it is unneeded:**
  - `app/src/shared/web-share-browser.ts:152` hardcodes `adminEnabled: false`.
  - `app/src/main/web-share-viewer-policy.ts:34-43` and `app/src/main/web-share.ts:160-161` explicitly state that no production switch, pairing grant, or network path can issue `role: "admin"` in v1.
  - `gateway/src/sessions.mjs` only creates `role: "viewer"`, `gateway/src/proof.mjs:56` rejects `role !== "viewer"`, and `gateway/src/routes.mjs` returns 404 for `/api/transfers*`.
  - Searches run: `rg -n '/api/transfers|transfers/url|transfers/cancel|onTransfers|admin' app/src/main/web-share*.ts app/src/shared/web-share*.ts gateway/src/`; `rg -n 'formatSpeed' app/src/web-share/` (confirmed `formatSpeed` in `view.js` is used solely by `transferMetaText`).
  - Only tests (`app/tests/web-share-upload.cjs`, `app/tests/web-share-viewer-ui.cjs`) exercise this UI by injecting a synthetic `role: "admin"` session.
- **Strongest argument for keeping it:** If an admin authentication flow is planned soon, keeping the pre-built UI avoids rebuilding it later (though `git` preserves the implementation cleanly without shipping 800 dead lines to every browser viewer).

---

### Group 2 — Dead Card Details Overlay (`expandedPath`) & Removed List View Residue in Desktop Renderer

- **Pattern:** Removed-UI residue (`expandedPath` permanently `null`, dead `.movie-row` / `.btn-play` / `.chip` / `.url-row` / `.card-details-overlay` / `.movie-specs` / `.dw-head-actions` CSS and dead click branches).
- **Removable lines:** **136**
- **Risk:** Low | **Confidence:** High
- **Locations:**
  - [`app/src/renderer/app.js:57,1376,1387-1400,1408,1419,1431,1438,1990-1991,2234,2251-2252,2310-2311,2606-2611,2798-2800`](../../../../app/src/renderer/app.js#L1376-L1400) — `expandedPath` declaration/getters/clearers, unreachable `detailsOverlay` markup, unreachable `data-action="open-page"` branch for removed Continue Watching info button (**34 lines**; plus inline `.movie-row` / `.movie-details` selector clauses at lines 1545, 1861, 1932, 2616–2617, 2870)
  - [`app/src/renderer/app/delete-modal.js:98`](../../../../app/src/renderer/app/delete-modal.js#L98), [`edit-modal.js:258`](../../../../app/src/renderer/app/edit-modal.js#L258), [`storage-page.js:496`](../../../../app/src/renderer/app/storage-page.js#L496) — clearing/updating dead `host.expandedPath` (**3 lines**)
  - Inline `.movie-row` / `.btn-play` selector clauses (0 standalone lines, inline cleanup): `app/src/renderer/app/movie-actions.js:257,266,349,490,500,508,537`, `app/src/renderer/app/movie-page.js:437`, `app/src/renderer/app/playback.js:156,163`, `app/src/renderer/styles.css:7256`
  - [`app/src/renderer/styles.css:2848-2853,3826,3998-4027,4034,4559-4560,4624-4637,4910-4917,5008-5036,5064-5065`](../../../../app/src/renderer/styles.css#L4624-L4637) — dead `.url-row` (7), `.chip`/`.chip:hover`/`.chip.active`/`.chip.active .chip-count` (31; `.chip-count` itself at 4028–4032 is still used and kept), `.movie-menu-item.is-on`/`.is-watched` (2), `.card-details-overlay` (14), `.movie-specs` (8), `.btn-play` including duplicate `:hover` rule (31) (**93 lines**; note `.card-details-head`, `.card-details-field`, `.details-k`, `.details-v` are still reused by `.movie-clean-dialog` and kept)
  - [`app/src/renderer/discover-watchlist.css:36-41`](../../../../app/src/renderer/discover-watchlist.css#L36-L41) — unused `.dw-head-actions` (**6 lines**)
- **Evidence it is unneeded:**
  - `rg -n 'expandedPath' app/src/ app/tests/` confirms `expandedPath` is initialized to `null` and NEVER assigned a non-null movie path anywhere; `data-action="details"` in `movie-actions.js:304` now opens the Movie Page and expands File Details instead.
  - `rg -n 'movie-row' app/src/renderer/ app/tests/` confirms zero elements with class `movie-row` are ever constructed; list layout was removed.
  - `rg -n 'open-page' app/src/renderer/` confirms `open-page` is only emitted as a context-menu action (`movie-actions.js:371-372`), never as `data-action="open-page"` on cards (`app.js:2606`).
  - `rg -n 'class="[^"]*\b(btn-play|chip|movie-specs|url-row|movie-details|dw-head-actions|card-details-overlay)\b' app/src/renderer/` confirms zero live emitters.
- **Strongest argument for keeping it:** None — none of these code paths or CSS rules can match any live DOM element.

---

### Group 3 — Dead Web Share Player/UI Code, Unused Exports & Redundant CSS *(recheck after commit for `player.js`)*

- **Pattern:** Uncalled functions, orphaned DOM listeners for removed buttons, write-only fields, unused exports, duplicate listeners, and dead/duplicated CSS across Web Share.
- **Removable lines:** **178**
- **Risk:** Low | **Confidence:** High
- **Locations:**
  - [`app/src/web-share/assets/player.js:610-611,620-629,688,691-695,2697-2715,3798`](../../../../app/src/web-share/assets/player.js#L2697-L2715) *(recheck after commit)*:
    - `renderActiveCues` (lines 2697–2715, **19 lines**): 0 callers anywhere in repo or tests.
    - `#videoFillBtn` / `#videoFillPath` / `FILL_EXPAND_PATH` / `FILL_FIT_PATH` (lines 610–611, 620–629, 691–695, **17 lines**): button was removed from `player.html` (comment at `player.html:112`: *"Fill screen is a pinch on the picture"*).
    - `stage.classList.add("ios-controls")` (line 688, **1 line**): `.ios-controls` is not referenced in `player.css` or JS.
    - `notifyHost("lumex-player-standby")` (line 3798, **1 line**): `app-ui/app.js`'s `message` listener never handles `"lumex-player-standby"`.
    - (Inline cleanup: `typeof redirectToPairing === "function"` at line 3841 checks a local function declaration defined at line 333.)
  - [`app/src/web-share/assets/api.js:801-806`](../../../../app/src/web-share/assets/api.js#L801-L806) — unused export `createFilmIcon()` (**6 lines**, 0 callers in prod or tests).
  - [`app/src/web-share/app-ui/view.js:139-145`](../../../../app/src/web-share/app-ui/view.js#L139-L145) — `recentlyAdded()` (**7 lines**, 0 prod callers; only tested in `app/tests/web-share-app-ui.cjs:481`).
  - [`app/src/web-share/app-ui/bridge.js:106-117,164`](../../../../app/src/web-share/app-ui/bridge.js#L106-L117) — `facets` object on `toLibraryItem()` (**13 lines**; comment claims it is consumed by `home-shelves.js`, which Web Share never loads — the host computes `homeShelves` server-side in `web-share-host.ts:690`).
  - [`app/src/web-share/assets/detail-preload.js:746,765,805`](../../../../app/src/web-share/assets/detail-preload.js#L746) — write-only `reservedBytes` field (**3 lines**; never read in `detail-preload.js` or tests).
  - [`app/src/web-share/app-ui/app.js:1964-1986`](../../../../app/src/web-share/app-ui/app.js#L1964-L1986) — two back-to-back `document.addEventListener("visibilitychange", ...)` registrations performing duplicate `document.visibilityState`/`state.session`/`detailId` checks (**7 lines** saved by merging).
  - [`app/src/web-share/assets/player.css:11-14,251-253,468-474,607-609,622-624,663-665,708-710`](../../../../app/src/web-share/assets/player.css#L11-L14) — duplicate `.player-body { background: #000000; }` immediately after lines 3–8 (4), dead `.timeline-times` (7), and five redundant `[hidden] { display: none; }` rules already enforced globally by `tokens.css:87` (`[hidden] { display: none !important; }`) (15) (**26 lines**).
  - [`app/src/web-share/assets/tokens.css:29,179-191,334-365`](../../../../app/src/web-share/assets/tokens.css#L334-L365) — unused `--accent-text` (1), unused `.link-btn` (13), unused `.pill` / `.pill.is-online` / `.pill.is-warn` / `.pill.is-error` (32) (**46 lines**).
  - [`app/src/web-share/app-ui/app.css:38-48,2123-2126,2860-2869`](../../../../app/src/web-share/app-ui/app.css#L38-L48) — duplicate `.sr-only` from `tokens.css:522` (11), dead `.subtitle-settings input[type="range"]` (4 — no range input exists in `#subtitleSettings`), duplicate `prefers-reduced-motion: reduce` from `tokens.css:534` (10) (**25 lines**).
  - [`app/src/web-share/assets/login.css:173-179`](../../../../app/src/web-share/assets/login.css#L173-L179) — duplicate `prefers-reduced-motion: reduce` from `tokens.css:534` (loaded alongside `login.css` in `login.html:10-11`) (**7 lines**).
- **Evidence it is unneeded:**
  - Automated ES-export and CSS audits across all `app/src/web-share/` files + `gateway/src/login-page.mjs` + `app/tests/`.
  - `rg -n 'createFilmIcon|recentlyAdded|lumex-player-standby|ios-controls|videoFill|renderActiveCues|\bfacets\b|timeline-times|link-btn|\b\.pill\b' app/src/web-share/ app/tests/`.
  - Verified `app/tests/web-share-app-ui.cjs:953` matches the *first* `.player-body` rule at `player.css:3-8`, so removing the duplicate block at lines 11–14 passes all contract tests.
- **Strongest argument for keeping it:** `app/tests/web-share-app-ui.cjs:481` directly unit-tests `recentlyAdded()` (needs that one test case removed alongside the helper).

---

### Group 4 — Dead Feature Remnants & Unused Locals in Desktop Renderer

- **Pattern:** Orphaned action handlers, unused icons, dead filter branches, unreachable branch inside `toggleMovieWatched`, and unused local variables/stale property writes.
- **Removable lines:** **79**
- **Risk:** Low | **Confidence:** High
- **Locations:**
  - **Dead `toggle-tv-pick` / `toggleTvPickMovie`:** [`app/src/renderer/tv-settings.js:506-527,1402`](../../../../app/src/renderer/tv-settings.js#L506-L527) (22 lines), [`app/src/renderer/app/movie-actions.js:290`](../../../../app/src/renderer/app/movie-actions.js#L290) (1 line), [`app/src/renderer/app.js:1368`](../../../../app/src/renderer/app.js#L1368) (1 line) — **24 lines**. No button, context-menu item, or page option emits `toggle-tv-pick` anymore (TV picks are edited only via checkboxes in Settings → TV Sharing).
  - **Dead `recordDiscoverFeedback` & 4 unused SVG icons:** [`app/src/renderer/discover-watchlist.js:15-19,226-260,954`](../../../../app/src/renderer/discover-watchlist.js#L226-L260) — **40 lines**. Discover cards were simplified to clean poster buttons with no Seen / Liked / Dismiss buttons; `recordDiscoverFeedback` and `SVG.eye`, `SVG.thumbsUp`, `SVG.close`, `SVG.refresh` have zero callers anywhere in the codebase. *(Note: `openFeedbackDialog` / `#discoverFeedbackDialog` is kept because users with previously saved feedback can still clear it from Settings → Discover.)*
  - **Dead `inContextMenu` branch in `toggleMovieWatched`:** [`app/src/renderer/app/movie-actions.js:176-185`](../../../../app/src/renderer/app/movie-actions.js#L176-L185) — **9 lines**. Inside `openMovieContextMenu` (line 436), `toggleMovieWatched(currentMovie)` is called *without* passing `btn`, so `inContextMenu` (`Boolean(btn && movieContextMenu?.contains(btn))`) is always `false`. The context menu's own `syncToggles()` and `holdContextMenu` already handle in-place updates and keeping the menu open.
  - **Removed sidebar filters (`"cloud"`, `"watched"`, `"history"`):** [`app/src/renderer/app.js:900,903-904,927`](../../../../app/src/renderer/app.js#L900-L904) (**3 lines**; plus inline clauses in `app.js:927` and `shows.js:173`). `renderFolders()` and `validateLibrarySelection()` never allow `activeFilter` to become `"cloud"`, `"watched"`, or `"history"`.
  - **Unused locals & stale property write:**
    - [`app/src/renderer/app/playback.js:26`](../../../../app/src/renderer/app/playback.js#L26) — `let playbackSeeking = false;` (never read or written) (**1 line**)
    - [`app/src/renderer/app/download-dialog.js:278`](../../../../app/src/renderer/app/download-dialog.js#L278) — `const moviePath = movie.path;` (unused) (**1 line**)
    - [`app/src/renderer/app/transfers.js:108`](../../../../app/src/renderer/app/transfers.js#L108) — `page.markup = "";` (stale field; `movie-page.js` caches renders by `page.baseKey`, never `page.markup`) (**1 line**)
    - [`app/src/renderer/app/add-movie.js:15`](../../../../app/src/renderer/app/add-movie.js#L15) — unused destructured `syncSelectDropdown` (inline)
- **Evidence it is unneeded:**
  - `rg -n 'toggle-tv-pick|toggleTvPickMovie' app/`
  - `rg -n 'recordDiscoverFeedback' app/`
  - `rg -n 'activeFilter\s*=' app/src/renderer/`
  - Automated host-destructure and icon audits across `app/src/renderer/`.
- **Strongest argument for keeping it:** `recordDiscoverFeedback` could be re-wired if Seen/Dismiss buttons are ever re-added to Discover cards or the Discover movie page; however, `lumex.setDiscoverFeedback` IPC remains intact if needed later.

---

### Group 5 — Dead Code & Dead/Overridden CSS in Tizen TV *(recheck after commit for `tv/tizen/js/player.js`)*

- **Pattern:** Uncalled prototype method, write-only state, unstyled JS class toggle, duplicate startup listener, unused CSS variables, overridden rules, and dead selectors from retired layouts.
- **Removable lines:** **65**
- **Risk:** Low | **Confidence:** High
- **Locations:**
  - [`tv/tizen/js/app.js:2349-2358`](../../../../tv/tizen/js/app.js#L2349-L2358) — duplicated `visibilitychange` listener & `applyReducedMotion` inside `restoreSettings().then(...)` (**10 lines**, also **BUG-3**)
  - [`tv/tizen/js/app.js:738`](../../../../tv/tizen/js/app.js#L738) — `$("home").classList.toggle("is-home-tab", ...)` (`.is-home-tab` never referenced in `tv.css` or JS) (**1 line**)
  - [`tv/tizen/js/engine.js:672-674`](../../../../tv/tizen/js/engine.js#L672-L674) — `VideoEngine.prototype.audioTrackIndexes` (never called externally; only `AvplayEngine.prototype.audioTrackIndexes` is called internally by `AvplayEngine.prototype.setAudioTrack`) (**3 lines**)
  - [`tv/tizen/js/player.js:1582`](../../../../tv/tizen/js/player.js#L1582) *(recheck after commit)* — `s.wasPaused = s.paused;` (write-only; line 1398 uses a local `var wasPaused`) (**1 line**)
  - [`tv/tizen/css/tv.css:16,24,92-94,540-550,609-640,1425-1427`](../../../../tv/tizen/css/tv.css#L609-L640) — unused `--surface-hover` & `--accent-hover` (2), broken `body.is-playing html` (3, also **BUG-4**), immediately overridden `.tab-icon:first-of-type` / `.tab-icon + .tab-icon` / `.tabs .tab-icon` (11 — overridden by `.tabs [data-action="phone"]` on line 552), dead `.meta`, `.meta > *`, `.badge`, `.badge-ok`, `.spot-overview` (31 — replaced by `.detail-meta`, `.detail-badge-*`, `.detail-overview`), redundant `.offline-banner[hidden]` (3 — `tv.css:55` already sets `[hidden] { display: none !important; }`) (**50 lines**)
- **Evidence it is unneeded:**
  - Automated Tizen CSS and JS audits + `rg -n 'audioTrackIndexes|wasPaused|is-home-tab|\bmeta\b|\bbadge\b|badge-ok|spot-overview|tab-icon' tv/tizen/ app/tests/tv*`.
  - Verified none of these are Tizen 3.0 / Chromium 47 polyfills or compatibility workarounds.
- **Strongest argument for keeping it:** `VideoEngine.prototype.audioTrackIndexes` mirrors `AvplayEngine.prototype.audioTrackIndexes` on the engine interface, though no caller outside `AvplayEngine` invokes it.

---

### Group 6 — Uncalled Reference Verifiers, Unused Config Limit & Unreachable Password Entries in Gateway

- **Pattern:** Host-side reference implementations left in `gateway/src/`, unused config limit key, and dictionary entries shorter than the minimum password length.
- **Removable lines:** **38**
- **Risk:** Low | **Confidence:** High
- **Locations:**
  - [`gateway/src/proof.mjs:45-66,76-89`](../../../../gateway/src/proof.mjs#L45-L89) — `verifyContext()` and `verifyRevoke()` (**37 lines**). Zero callers in `gateway/src/` or `app/src/main/` (`app/src/main/web-share-viewer-server.ts` has its own TypeScript verifier); only imported by `gateway/test/` to round-trip test `signContext`/`signRevoke`.
  - [`gateway/src/config.mjs:47`](../../../../gateway/src/config.mjs#L47) — `proofMaxSkewMs: 30_000` in `DEFAULT_LIMITS` (**1 line**). Never read anywhere in `gateway/src/` or `gateway/test/`.
  - [`gateway/src/password.mjs:68`](../../../../gateway/src/password.mjs#L68) — `"password"`, `"password1"`, `"password123"`, `"passw0rd"` in `COMMON` (inline cleanup). All four are 8–11 characters long and are strictly unreachable because `checkPasswordPolicy()` rejects passwords shorter than `MIN_PASSWORD_CHARS` (12) on line 79 before checking `COMMON` on line 83.
- **Evidence it is unneeded:**
  - `rg -n 'verifyContext|verifyRevoke|proofMaxSkewMs' app/src/ gateway/ deploy/`.
  - Inspected `gateway/src/password.mjs:67-86`.
- **Strongest argument for keeping it:** `gateway/README.md:145` references `verifyRevoke()` as a reference implementation and `gateway/test/units.test.mjs` / `gateway.test.mjs` import `verifyContext`/`verifyRevoke` to validate wire format (if removed from `src/`, move them to `gateway/test/helpers.mjs` or keep only as test helpers).

---

### Group 7 — Discarded REST Return Payloads & Thin Wrappers in Sync Server *(recheck after commit)*

- **Pattern:** Leftover FastAPI return dicts on internal exchange-only handlers and single-line pass-through wrappers.
- **Removable lines:** **24**
- **Risk:** Low | **Confidence:** High
- **Locations:**
  - [`server/app.py:1108,1118,1187,1302,1316,1339,1371,1418,1597,1605,1614,1629,1733,1752,1779,1811,1901,1917`](../../../../server/app.py#L1108) — 18 `return {"ok": True, ...}` statements on functions only ever dispatched via `routes[op["endpoint"]](op["payload"])` at line 2016, which discards the return value (**18 lines**).
  - [`server/app.py:1421-1426`](../../../../server/app.py#L1421-L1426) — `patch_preferences` and `seed_preferences` single-line wrappers around `_preferences(payload, seed=...)` (**6 lines**).
  - (Also note inline unused parameter `history_limit: int = 200` on `_read_state` at `server/app.py:734`, never called with a non-default value.)
- **Evidence it is unneeded:**
  - Checked all callers in `server/app.py` and `server/test_sync.py`: none of these 18 functions are decorated as FastAPI routes or called directly for their return value.
- **Strongest argument for keeping it:** Negligible runtime cost, and some developers like handlers returning structured dicts if ever called directly in a REPL.

---

### Group 8 — Duplicated Prefetch, Backdrop, Clock & Subtitle Helpers in Tizen TV *(recheck after commit for `tv/tizen/js/player.js`)*

- **Pattern:** Copy-pasted multi-step pipelines and UI helpers within `tv/tizen/js/app.js` and between `app.js` and `player.js`.
- **Removable lines:** **135**
- **Risk:** Medium | **Confidence:** High
- **Locations:**
  - [`tv/tizen/js/app.js:837-984`](../../../../tv/tizen/js/app.js#L837-L984) — `scheduleDetailPrefetch` (82 lines) and `scheduleFocusPrefetch` (65 lines) duplicate the same info/token/HLS-prewarm/AVPlay-preprepare orchestration (**~55 lines** removable via a shared helper).
  - [`tv/tizen/js/app.js:611-642,1013-1042`](../../../../tv/tizen/js/app.js#L611-L642) — `setBackdrop` and `setDetailBackdropImage` duplicate the same two-layer crossfade image loader (**~25 lines** removable).
  - [`tv/tizen/js/app.js:132-136,1544-1550`](../../../../tv/tizen/js/app.js#L1544-L1550) vs [`tv/tizen/js/player.js:88-92,718-728`](../../../../tv/tizen/js/player.js#L718-L728) — duplicated `clockText`/`clock` and `subtitleSizes`/`subtitleSizeLabels`/`subtitleSizeIndex` (**~15 lines** removable).
  - [`tv/tizen/js/player.js:1664-1721`](../../../../tv/tizen/js/player.js#L1664-L1721) *(recheck after commit)* — `liveParams()` and `preprepareSpec()` duplicate `chooseMode`/`pickAudio`/`pickSubtitle`/`sourceUrl` track-selection and stream-URL assembly logic already present in `open()`/`load()` (**~40 lines** removable).
- **Evidence it is unneeded:** Direct full-file read of `tv/tizen/js/app.js` and `tv/tizen/js/player.js`.
- **Strongest argument for keeping it:** `scheduleDetailPrefetch` and `scheduleFocusPrefetch` differ slightly in cancellation/guard conditions and dwell timers; refactoring requires careful regression testing against `app/tests/tv-app.cjs` and on real Tizen 3.0 hardware.

---

### Group 9 — Duplicated HLS Preload / Segment-Prefetch Infrastructure in Web Share

- **Pattern:** Copy-pasted low-level utilities and HLS custom-loader scaffolding across two sibling ES modules.
- **Removable lines:** **110**
- **Risk:** Medium | **Confidence:** High
- **Locations:**
  - [`app/src/web-share/assets/detail-preload.js:25-70,224-237,391-455`](../../../../app/src/web-share/assets/detail-preload.js#L25-L70)
  - [`app/src/web-share/assets/segment-prefetch.js:17-58,68-118,625-690`](../../../../app/src/web-share/assets/segment-prefetch.js#L68-L118)
- **Evidence it is unneeded:**
  - `rg -n 'concatChunks|createLoadStats|isSameOriginUrl' app/src/web-share/assets/` shows near-identical implementations of `isSameOriginUrl`, `concatChunks`, `createLoadStats`, device-memory/mobile budget policy selection, and HLS `BaseLoader` stats/abort delegation in both files.
- **Strongest argument for keeping it:** Both modules are loaded directly by browser pages over HTTP (no bundler); extracting a shared module adds one more small `.js` asset request and requires updating the asset allowlists/tests.

---

### Group 10 — Legacy `localStorage` Favorites Migration in Desktop Renderer

- **Pattern:** One-time migration code for pre-override `localStorage` key `"lumex.favorites"`, executed on every `loadLibrary()` call.
- **Removable lines:** **51**
- **Risk:** Medium | **Confidence:** Medium
- **Locations:**
  - [`app/src/renderer/app.js:174-223,2146`](../../../../app/src/renderer/app.js#L174-L223) — `migrateLegacyFavorites()` (**51 lines**)
- **Evidence it is unneeded:**
  - `git log -S 'lumex.favorites' --oneline` shows `"lumex.favorites"` was replaced by server/override-backed favorites in `30c05d2` (early in the project's 4-week history).
  - `rg -n 'lumex\.favorites' app/` confirms nothing writes to `"lumex.favorites"` anywhere.
- **Strongest argument for keeping it:** An existing desktop install that has never been upgraded since before `30c05d2` would lose local-only favorites if this migration is removed. Safe to delete once no pre-`30c05d2` installs remain.

---

### Group 11 — Unused `GET /api/drive-activity` Route & Unused `subtitleStyle` Remote Command *(recheck after commit)*

- **Pattern:** Server route and player command handler with zero production callers across all clients.
- **Removable lines:** **24**
- **Risk:** Medium | **Confidence:** High
- **Locations:**
  - [`server/app.py:433-444`](../../../../server/app.py#L433-L444) *(recheck after commit)* — `GET /api/drive-activity` (**12 lines**). `app/src/main/drive-activity.ts:264` only ever calls `POST /api/drive-activity/sync` (which returns the merged totals directly). Unlike `GET /api/diagnostics/playback` (which IS documented in `docs/setup/cloud-sync.md:63` and therefore kept), `GET /api/drive-activity` has zero references in `app/src/`, `docs/`, or `deploy/`.
  - [`app/src/web-share/assets/player.js:2103-2114`](../../../../app/src/web-share/assets/player.js#L2103-L2114) *(recheck after commit)* — `case "subtitleStyle":` remote command handler (**12 lines**). `remote.js` never sends `subtitleStyle` (subtitle appearance is edited locally on the player/settings). Note: `app/src/shared/web-share-protocol.ts:382` and `app/src/main/web-share-sanitize.ts:57` (outside this audit's scope) still define it, so coordinate removal with the main-process audit.
- **Evidence it is unneeded:**
  - `rg -n '/api/drive-activity' app/src/ docs/ deploy/` (only `/api/drive-activity/sync` in `drive-activity.ts:264`).
  - `rg -n 'subtitleStyle' app/src/web-share/ tv/tizen/ app/tests/` (only receiver `player.js:2103` and unit tests; zero senders).
- **Strongest argument for keeping it:** An operator might manually `curl /api/drive-activity` to inspect Drive counters, and an older/custom remote client could theoretically emit `subtitleStyle`.

---

### Group 12 — Duplicated Formatting/Escaping Helpers & Unused `isShown` Export in Desktop Renderer

- **Pattern:** Standalone renderer scripts reimplementing `escapeHtml` / `safeImageUrl` already provided by `window.LumexFormat` (`app/src/renderer/app/format.js`), plus an unused returned method.
- **Removable lines:** **24**
- **Risk:** Low | **Confidence:** High
- **Locations:**
  - [`app/src/renderer/discover-watchlist.js:52-70`](../../../../app/src/renderer/discover-watchlist.js#L52-L70) — local `escapeHtml` and `safeUrl` duplicating `LumexFormat.escapeHtml` / `LumexFormat.safeImageUrl` (**19 lines**)
  - [`app/src/renderer/setup-wizard.js:41-43`](../../../../app/src/renderer/setup-wizard.js#L41-L43) — local `escapeHtml` duplicating `LumexFormat.escapeHtml` (**3 lines**)
  - [`app/src/renderer/sharing-page.js:118,1360`](../../../../app/src/renderer/sharing-page.js#L1360) — `isShown: () => shown` (0 callers anywhere in `app/src/renderer/` or `app/tests/`) (**2 lines**)
- **Evidence it is unneeded:**
  - Checked `<script defer>` tags in `app/src/renderer/index.html:14-44`: moving `./app/format.js` (line 28) above line 18 guarantees `window.LumexFormat` is initialized before all renderer modules.
  - `rg -n '\bisShown\b' app/src/renderer/ app/tests/` confirms zero callers of `sharingPage.isShown()`.
- **Strongest argument for keeping it:** `discover-watchlist.js` and `setup-wizard.js` stay marginally more self-contained if loaded in isolation in a unit test without `format.js`.

---

## Items Investigated and Intentionally Dropped (Verified Needed)

To document the adversarial check, the following candidates were investigated and **kept**:
- **`server/shared_cache.py` `/reserve` & `/complete/{id}`**: Called dynamically via `this.post("reserve", ...)` and `this.post("complete/" + id, ...)` in `app/src/main/shared-cache.ts:398,408`.
- **`server/app.py` `GET /api/diagnostics/playback`**: Documented operator diagnostics endpoint (`docs/setup/cloud-sync.md:63`).
- **`server/app.py` `GET /api/transfers`**: Called by `app/src/main/transfer-sync.ts:431`.
- **`server/app.py` `layout: ("list", "grid")`**: Older installed desktop clients may still send `"layout": "list"` on preference sync/migration; rejecting `"list"` with HTTP 400 would break sync for un-upgraded clients.
- **`server/app.py` `progressPolling` & `partial` in `/api/sync/exchange`**: Actively consumed by `app/src/main/sync-engine.ts:246-315`.
- **`gateway/src/login-page.mjs` built-in login page & `gateway/src/gateway.mjs` `supportsVideoReason`**: Both are documented contract features in `gateway/README.md` (`LUMEX_GATEWAY_LOGIN_DIR` is optional; `supportsVideoReason` is checked by `app-ui/app.js:135`, `hls-choice.js:193`, and `player.js:1049`).
- **`app/src/web-share/assets/player.css` `--host-safe-*` vars**: Set dynamically by `player.js:594` via `--host-safe-${side}` for iOS iframe safe areas.
- **`app/src/renderer/styles.css` `.card-details-head`, `.card-details-field`, `.details-k`, `.details-v`**: Reused by the Clean movie confirm dialog (`app.js:1082-1084`).
- **`app/src/renderer/styles.css` `.show-season-tabs` / `.show-season-tab`**: Reused by `#searchTypeFilter` (`index.html:262-265`).
- **`app/src/web-share/app-ui/view.js` `/api/download/`**: Handled by regex route in `app/src/main/web-share-viewer.ts` and allowed in `gateway/src/routes.mjs:30`.

---

## Coverage & Gaps

- **Production source files read in full:** **100%** of all 93 production source files across `app/src/renderer` (38 files), `app/src/web-share` (33 files), `tv/tizen` (8 files), `gateway/src` + `gateway/package.json` + `gateway/README.md` (16 files), and `server` (`app.py`, `shared_cache.py`, `Dockerfile`, `requirements.txt`).
- **Not read in full (out of production scope or binary/generated):**
  - Test files inside `gateway/test/*.mjs` and `server/test_sync.py` (covered by the test audit agent; searched via `rg` only to distinguish test-only callers from production callers).
  - Binary assets (`*.png`, `*.ttf`, `*.svg`, `gateway/package-lock.json`, `app/src/renderer/format-logos/hdr-LICENSE.txt`).
  - Files outside this agent's scope (`app/src/main`, `app/src/preload`, `app/src/shared`, `app/native`, `deploy/`, `scripts/`) were read/searched only for cross-boundary caller verification.
- **Uncommitted main checkout gap:** As noted at the top, 4 files in scope (`app/src/web-share/assets/player.js`, `server/app.py`, `server/test_sync.py`, `tv/tizen/js/player.js`) have newer changes in `the main checkout` beyond `c2365f7`; findings in those files are marked `recheck after commit`.
