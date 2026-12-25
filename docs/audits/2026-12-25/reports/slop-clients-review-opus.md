# Review of the slop audit: clients, gateway and sync server

Reviews `slop-clients-gemini.md`. All line numbers below are for **a84e0aa**. Review only: the worktree is unchanged.

## Result

The audit claims 1,664 removable lines. **566 are confirmed and tested** (616 deleted, 50 added, test edits included).
Another **101** can come from two real merges in the TV app (G8), which need a new test and a check on the TV.
About 850 lines (G1, G10) are the owner's decision. The rest should not be done.

| Group | Claimed | Verdict | Confirmed net lines | Risk |
|---|---:|---|---:|---|
| G1 Web Share transfer/upload UI | 800 | **OWNER DECISION**: the plan says to keep it | 0 | High if done from the report's ranges |
| G2 `expandedPath`, list-view leftovers | 136 | CONFIRMED | 144 | Low |
| G3 Dead Web Share code and CSS | 178 | PARTLY | 186 | Low; one listed range would break links and icons |
| G4 Desktop renderer leftovers | 79 | CONFIRMED | 83 | Low |
| G5 Dead TV code and CSS | 65 | PARTLY | 65 | Low; two traps |
| G6 Gateway reference verifiers | 38 | REJECTED, except 1 line | 1 | Low |
| G7 Server return values, wrappers | 24 | CONFIRMED | 26 | Low |
| G8 TV duplicate helpers | 135 | PARTLY | 101 (counted separately) | Medium |
| G9 Shared HLS preload module | 110 | REJECTED | 0 | Medium, playback path |
| G10 Favorites migration | 51 | **OWNER DECISION** (saved user data) | 0 (about 53 if approved) | Low to Medium |
| G11 Unused route, unused command | 24 | CONFIRMED, with a corrected range | 40 | Low |
| G12 Duplicate helpers, `isShown` | 24 | CONFIRMED, needs a script-order change | 21 | Low |
| **Total** | **1,664** | | **566, or 667 with G8** | |

## How it was tested

Removals were applied in a scratch copy (`since deleted`, `git diff 14f0ed5 HEAD` is the exact tested patch), one commit per group, and the built suites were run there and on an unmodified copy.

| Suite | Unmodified | With all 566 lines removed |
|---|---|---|
| headless | 276 of 277 pass | 276 of 277 pass, same failure |
| safety | 672 of 689 pass, 1 fails | same counts, same failure |
| sharing | 501 of 504 pass, 0 fail | same |
| gateway | 60 of 60 | 60 of 60 |
| server | 49 run, OK, 31 skipped | same |

- The two failures exist without the changes: "thousands of items build quickly..." (a timing limit) and "fragmented MP4 becomes an ordinary one...".
- With G8 also applied, `tv-app.cjs` passes 63 of 63. An old-versus-new comparison of the TV prefetch code gave the same calls in all 4,096 simulated scenarios.

**Not tested:**
- No window, browser or TV was opened. CSS removals rest on selector searches of HTML, JS-built markup and state classes.
- The 31 skipped server tests need PostgreSQL, so G7 and G11a have not run against a database.

## Groups

Ranges may include the blank line after a block. Where a range and the tested patch differ, use the patch.

### G1: OWNER DECISION, 0 lines counted
The code is unreachable today: `web-share-browser.ts:152` sets `adminEnabled:false`, `webShareRoleFor()` always returns "viewer", the gateway only issues viewer sessions, and the routes return 404. Neither the TV nor the remote-host client uses it.

It is nevertheless kept on purpose. `docs/plans/web-share.md:8`, under "Decisions to keep" (42fbcb1, 2026-12-23): "**Transfer code stays dormant.** The transfer views and handlers remain behind an administrator permission that no session can get. Adding an administrator needs its own sign-in." The audit does not mention this.

If the owner reverses that decision:
- **Client locations** (`app/src/web-share/app-ui/`): app.html 69-88, 153, 183-212; bridge.js 20-22, 28-31, 168-199, 337-397; view.js 345-356, 869-876, 890-982; app.js 206, 251-252, 261, 548-725, 828-866, 1781, 1869-1893, 1970, 2039, 2065-2070, 2088-2092; app.css 591-593, 2142-2418, 2500-2516, 2735-2737. Also `assets/api.js` 67-101, 123-130, 637-641.
- **Do not delete view.js 869-982 whole**, as the report lists. It contains `formatBytes`/`BYTE_UNITS`, used by the download dialog (view.js:849).
- `me-section-*` styles are shared and must stay. The report also misses the `buildMePage` block (view.js 345-356).
- **Remove the host half too**, or it is left orphaned: `web-share-transfer-admin.ts` (334 lines), `web-share.ts` 704, 728, 1278-1290, 1382-1419, the protocol types and the `BRIDGE_METHODS` stubs.
- **Tests:** web-share-upload.cjs, web-share-viewer-ui.cjs (about 650-692, 741-809, 862-867), web-share-app-ui.cjs 24-26, web-share-viewer.cjs. Update the plan document as well.

These ranges were read, not removed in the scratch copy.

### G2: CONFIRMED, 144 net, Low
`expandedPath` is only ever set to null, so the overlay cannot appear.

- **renderer/app.js:** 57, 1376, 1378, 1387-1400, 1419, 1438, 1990-1991, 2234, 2251-2252, 2310-2311, 2606-2611, 2798-2800; clauses in 1408, 1431, 1545, 1861, 1932, 2616-2617, 2870
- **renderer/app/:** delete-modal.js 98, edit-modal.js 258, storage-page.js 496
- **`.movie-row` / `.btn-play` clauses:** movie-actions.js 257, 266, 349, 490, 500, 508, 537; movie-page.js 437; playback.js 156, 163
- **styles.css:** 2848-2853, 3821, 3998-4026, 4034, 4558-4560, 4624-4637, 4910-4917, 5008-5036, 5064-5065; clauses in 6247-6248, 7256
- **discover-watchlist.css:** 36-41

**Must stay:**
- app.js 1377 (`isSelected`) and 1379 (`posterUrl`), which sit between dead lines. Deleting them makes every poster card throw; `library-commit.cjs` catches it.
- `open-page` in the context menu (movie-actions.js 448), `.chip-count`, `.filter-chip`, `.card-play-btn` (shows.js 471), `.card-details-head/field`, `.details-k/v`.

**Tests to change:** none. Worth running by the user: `test:folders-ui`.

### G3: PARTLY, 186 net, Low
**Safe to delete:**
- **assets/player.js:** 609-611, 617-628 (the `fillBtn` parts), 688, 691-695, 2697-2716, 3802, and the redundant `typeof` in 3845
- **assets/api.js:** 801-806
- **assets/detail-preload.js:** 746, 765, 805
- **assets/player.css:** 11-15, 251-253, 468-474, 607-609, 622-624, 663-665, 708-710
- **assets/tokens.css:** 29, 334-365, 522-533 (`.sr-only`, not in the audit), and `.link-btn` in the selector at 178-179
- **assets/login.css:** 172-180
- **app-ui/view.js:** 138-145
- **app-ui/bridge.js:** 111-119, 164
- **app-ui/app.css:** 38-48, 2123-2126, 2860-2868

**Wrong or rejected:**
- **tokens.css 179-191 is not an unused `.link-btn` rule.** 178-179 is the shared selector `a[href], .link-btn {`, and 185 onwards styles `svg` and `.icon`. Remove only `.link-btn` from the selector list.
- **The `visibilitychange` merge in app.js 1964-1986:** saves about 7 lines, is a matter of taste, and web-share-app-ui.cjs:819 checks the exact line.

**Tests to change:**
- web-share-app-ui.cjs 481-482 (drop `recentlyAdded`) and 178 (read tokens.css)
- web-share-viewer-ui.cjs 459 (read tokens.css)
- web-share-pages.cjs, the `"getCueAsHTML"` needle at about 184: only the dead `renderActiveCues` contains it

### G4: CONFIRMED, 83 net, Low
- **renderer/tv-settings.js:** 506-529, name in 1402
- **renderer/app/movie-actions.js:** 176-183 (the `inContextMenu` branch) and 290; 185 becomes `renderMovies()`. Keep 184, `validateLibrarySelection()`.
- **renderer/app.js:** 900, 903, 904, clause in 927, 1368, name in 2918. No code can set the "cloud", "watched" or "history" filters; line 817 resets unknown ones to "all".
- **discover-watchlist.js:** 16-18, 20, 226-263, 954
- **One-line leftovers:** playback.js 26, download-dialog.js 267, transfers.js 114, add-movie.js 15
- **shows.js:** 173, the "history" and "cloud" entries

**Must stay:** the "Manage hidden & seen movies..." button (index.html 761) and its IPC; `sortBy === "watched"`.

**Test to change:** shows-renderer.cjs 124 and 130 name "history". Or leave shows.js 173 alone; it saves no lines.

### G5: PARTLY, 65 net, Low, needs a new TV package
- **tv/tizen/js/app.js:** 738, 2349-2356 (the duplicate listener, BUG-3)
- **js/engine.js:** 672-677
- **js/player.js:** 1582
- **css/tv.css:** 16, 24, 540-550, 609-621, 626-639, 1425-1428; the dead selector only in 91-92 and 640

**Must stay:**
- `.dot` (tv.css 622-624) is inside the report's 609-640 range and is used at app.js 1121.
- The `.detail-overview` rule body, which shares line 640 with `.spot-overview`.
- **The second `applyReducedMotion(...)` inside `restoreSettings().then`.** It applies preferences recovered from IndexedDB when localStorage was lost. The report calls it a duplicate; it is not.

**Tests to change:** none.

### G6: REJECTED, except 1 line
- **Keep `verifyContext` and `verifyRevoke`.** The gateway tests' fake host uses them (test/helpers.mjs, units.test.mjs 351-359) and gateway/README.md 141 names them as the reference. They rely on private string builders, so moving them to the tests only relocates about 37 lines.
- **Safe:** config.mjs 47 `proofMaxSkewMs` (1 line), and the four entries in password.mjs 68 that are too short to pass the length check (same line, 0 net).
- No redeploy is needed for this alone.

### G7: CONFIRMED, 26 net, Low, takes effect with a server redeploy
- **Unused returns in server/app.py:** 1128, 1138, 1207, 1326, 1341, 1364, 1396, 1443, 1622, 1630, 1639, 1654, 1758, 1777, 1804, 1836, 1926, 1949, 1965
- **Wrappers:** 1446-1451, replaced by `_preferences` and one lambda for seeding (used at 2034)
- **`history_limit` parameter:** 746, 890

**Must stay:** the return values of `health` (743) and `upsert_description` (993); both are HTTP routes.

**Tests to change:** none. Run the PostgreSQL tests before deploying.

### G8: PARTLY, 101 net, Medium, needs a new TV package and a TV check
**Real merges in tv/tizen/js/app.js:**
- `scheduleDetailPrefetch` and `scheduleFocusPrefetch` (837-984) into one `warmForPlay(movie, reason, current)`: **78 net**
- `setBackdrop` (611-642) and `setDetailBackdropImage` (1013-1042) into one `crossfade(idA, idB)`: **23 net**. `startDetailBackdrops` (1080-1083) must then reset through `setDetailBackdropImage(null)`; it currently clears the variable directly.

**Rejected:**
- `liveParams`/`preprepareSpec` with `sourceUrl`/`open`/`start`: this is stateful playback start code, and both sides must produce exactly the same URL.
- The clock and subtitle-size helpers: they only move a few lines behind new exports.

**Tests:** none cover the prefetch order today. Add one first; it will offset part of the 101 lines. On the TV, check focus prefetch, starting a film from its page, and backdrop fades.

### G9: REJECTED
- Only `concatChunks` (12 lines) and `createLoadStats` (13 lines) are identical.
- `isSameOriginUrl` **behaves differently**: with an empty base origin, detail-preload returns false and segment-prefetch returns true.
- The policies have different budgets, and the loaders differ in precedence, demand counters and buffer handling.
- A shared file needs another request, a `VIEWER_STATIC_ASSETS` entry and test changes. The realistic saving is 20-35 lines on the playback path.

### G10: OWNER DECISION, about 53 lines
**Location:** renderer/app.js 172-226 and the call at 2146.

- v2.0.7 is the only tagged release that writes `lumex.favorites`. The migration is in v2.0.10, v2.0.11 and v2.0.12.
- Any computer that has opened v2.0.10 or later with its library loaded has already migrated, unless saving a favorite failed.
- Removing it loses favorites only for someone who goes straight from v2.0.7 (or an untagged build from those days) to the new version.

**Question for the owner:** has every computer that ran v2.0.7 since opened v2.0.10 or later? If yes, delete it. No tests need changing.

### G11: CONFIRMED with a corrected range, 40 net, Low
- **`GET /api/drive-activity`, 20 net:** server/app.py 445-458 and test_sync.py 122, 984-988. No client has called it in any version. The POST route stays. The 24-hour totals lose their test, and anyone calling the route by hand loses it. Takes effect with a server redeploy.
- **`subtitleStyle` command, 20 net:** player.js 2103-2105 (3 lines, not 12), web-share-sanitize.ts 57-68, web-share-protocol.ts 384. remote.js has never sent it.
- **Tests to change:** web-share-hls.cjs 534-545, web-share-pages.cjs 183.

### G12: CONFIRMED, 21 net, Low
- **`isShown`:** sharing-page.js 118, 1361
- **Duplicate `escapeHtml`/`safeUrl`:** discover-watchlist.js 54-72, setup-wizard.js 42-44, using `window.LumexFormat` instead

**Condition:** move `./app/format.js` (index.html 28) before both scripts (18 and 20). Without that, both files fail at load.

**Tests to change:** none.

## Bugs

### BUG-1: CONFIRMED and reproduced. Server redeploy needed
**Cause:** the server still uses the old shelf id "premium" (server/app.py 1399, 1402-1420), while the app sends "spotlight" (cloud-sync.ts 147-149, home-shelves.js 26, 53).

**Failure:** put Spotlight first and hide it. The real `_clean_home_shelves` returns it last, with an empty hidden list. After the next sync Spotlight is visible at the bottom. Saving any shelf change triggers this.

**Fix:** use "spotlight" in the server list and map incoming "premium" to it. No tagged release sends this setting, so older versions are unaffected. An order already lost must be set again by the user. No desktop or TV change is needed.

### BUG-2: CONFIRMED. Desktop app update; no server or TV change
**Cause:** app-ui/app.js 1420-1428 builds the film object without `originalLanguage`. Both embedded paths use it (1452, 1556), and player.js 3834 then skips loading the library that has the value.

**Failure:** play a Japanese film from Web Share Home. Its Japanese tracks, other than the selected one, are hidden behind "Show all tracks". Opening `/player?movieId=` directly shows them.

**Fix:** one line. The current test (web-share-viewer-ui.cjs 2281) adds the value by hand and so hides the bug; make it use the object the app builds.

### BUG-3: CONFIRMED for the listener only. New TV package needed
**Failure:** tizen app.js 2337-2344 and 2349-2356 register the same handler, so each return to the app refreshes the library twice (unless a film is playing or the host is offline).

**Fix:** delete 2349-2356. Keep the second `applyReducedMotion` call (see G5). The line saving is already in G5.

### BUG-4: PARTLY. New TV package if changed
`body.is-playing html` can never match, because `html` is not inside `body`. The claimed effect, hidden video, is not shown: direct playback is reported working on the owner's TV. Delete the dead selector (counted in G5). Do not make `html` transparent without a TV check.

### BUG-5: CONFIRMED, both parts. Desktop release only
- **`--text-dim` is not defined** (styles.css 1790, 1828), so secondary text in the TV approval banner shows at full brightness. Use `--text-2` or `--muted`.
- **setup-wizard.js 120 says Settings > Playback**, but the button is under Cloud storage (index.html 637-648).

## Shipping order

1. **Server, one redeploy:** BUG-1, G7, G11 route. Run the PostgreSQL tests first.
2. **Desktop fixes:** BUG-2, BUG-5.
3. **Desktop renderer cleanup:** G2, G4, G12.
4. **Web Share cleanup:** G3, G11 command, with their test edits.
5. **TV package:** BUG-3, BUG-4 selector, G5.
6. **TV merges, separately:** G8, after adding the prefetch test, then the TV check.
7. **With the next gateway change:** G6, one line.
8. **Waiting for the owner:** G1, G10. **Do not do:** G9.
