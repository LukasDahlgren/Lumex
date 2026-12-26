# Lumex audits, 2026-12-25

Tracker for the audits started from Theo's prompt thread (https://x.com/theo/status/2136193752117252340).
Full reports are in `reports/`. Benchmark scripts are not in the repo; they stay in `~/code/Lumex-audits/2026-12-25/reports/` on Lukas's Mac.
Tick items off here as they ship, and delete this folder when nothing is left.

Seven audits ran on commit `c2365f7`. Each is then cross-checked by a second model on `a84e0aa`.
All audits and cross-checks are done. Steps 1 to 5 were merged on 26 December and Lukas has answered every open question. Step 6 followed the same day. What is left: the list under "For Lukas".

## Status

| Audit | By | Report | Cross-check | Review report |
|---|---|---|---|---|
| Server and gateway cost | Gemini | done, `cost-gemini.md` | Opus, **done** | `cost-review-opus.md` |
| Renderer, Web Share and TV speed | Gemini | done, `perf-clients-gemini.md` | Opus, **done** | `perf-clients-review-opus.md` |
| UI, Web Share, TV, server cleanup | Gemini | done, `slop-clients-gemini.md` | Opus, **done** | `slop-clients-review-opus.md` |
| Main process and playback speed | Opus | done, `perf-main-opus.md` | Gemini, **done** | `perf-main-review-gemini.md` |
| Main process, native, scripts cleanup | Opus | done, `slop-main-opus.md` | Gemini, **done** | `slop-main-review-gemini.md` |
| Unit tests | Opus | done, `tests-opus.md` | Gemini, **done** | `tests-review-gemini.md` |
| Agent history: compute and tool calls | Opus | done, `agent-history-opus.md` | Main claims checked by hand, **done** | |

## Final order

Details for each item are further down.

1. **Bugs and broken tests.** The bug list below, `ship.cjs`, and the outdated server test.
2. **Cleanup.** Done: the combined patch is applied (91 files, about 1,500 lines removed) and its file is gone.
3. **Speed you can notice.** Title matching, returning to Home and title sorting, adding a local folder, the IMDb freeze, Discover cache and own-edit reloads, Web Share file checks. Bulk edits last (medium risk). Done.
4. **Sync server.** Reply compression, no access log, lighter shared cache cleanup. Done; the same redeploy turns on the Spotlight fix and track name sync.
5. **Agent workflow and tests.** Incremental TypeScript, `test:all`, worktree setup, FFmpeg check, flaky tests, sync and server tests in `ship`. Done.
6. **Later.** The rest of the cleanup in `slop-main-review-gemini.md`. Done, but not yet checked in a player window on either platform.

One commit or PR per fix. Lukas looks before anything is pushed or deployed.

## Bugs confirmed in the code (ticked = fixed)

- [x] **Spotlight shelf comes back after sync.** `server/app.py:1399` still lists `premium` instead of `spotlight`. Accept the new id and convert the old one, as `cloud-sync.ts` does. Needs a server redeploy.
- [x] **Original-language tracks hidden in the browser player.** `openEmbeddedPlayer()` in `app/src/web-share/app-ui/app.js:1420` leaves out `originalLanguage`.
- [x] **TV refreshes the library twice on wake.** Listener pasted twice in `f684aad`, `tv/tizen/js/app.js:2349`. Remove only the second listener: the second `applyReducedMotion` call is needed after settings are restored. Needs a new TV package.
- [x] **TV background rule never applies.** `body.is-playing html` in `tv/tizen/css/tv.css:92`. Dead selector, but nothing shows that video is hidden, so this is cleanup rather than a visible bug.
- [x] **Undefined color `--text-dim`** in `app/src/renderer/styles.css:1790` and `:1828` (DLNA approval banner).
- [x] **`ship.cjs` fails every time.** Its fake `package.json` lacks `test:sharing:built`, which `ship.mjs:44` now runs. Test-only fix.
- [x] **Setup assistant points to the wrong settings page.** `setup-wizard.js:110` says Playback; it should say Cloud storage.
- [x] **"Check for Updates…" can show nothing** when the library window is hidden. `6b4c280` put `showMainWindow()` behind the screenshot test flag, `app/src/main/index.ts:628` and `:681`. Desktop release.
- [x] **Garbled `â€¦` in some Transfers labels.** `app/src/main/jobs-external.ts:57`. Desktop release.
- [x] **Store build downloads an mpv archive it never uses** and fails if that download does. `app/scripts/build-store.ps1:19-28`.
- [x] **Remote host prefetch does nothing.** `remote-host.ts:1679` and `:1690` post to `/api/prefetch`, which the gateway refuses on purpose. Fixed by allowing it for the desktop app only; browsers still get 403. Needs `update:gateway` and a desktop release on the host.
- [x] **Invalid byte in the "Browser access unavailable" page title.** `deploy/windows/web-share/caddy/lumex-boundary.caddy:51`. Needs `update:gateway` on the PC.
- [x] **`AsyncSemaphore` can briefly run one task too many.** `app/src/main/async-semaphore.ts:18`: the slot is released before the next task takes it. Small effect. Desktop release.
- [x] **`.wmv` originals are refused.** Web Share offers them, but `web-share.ts:279` had no type for them.
- [x] **Drive activity never retries or polls while idle.** Now it does, and it posts at most once a minute while Drive is in use.
- [x] *From the cost cross-check:* cache seeding makes about 762 pointless lookups per queue rebuild once the bucket is 80% full; refreshing storage usage resends the whole library to every device.

## Findings

**Main process: cross-checked** (`perf-main-review-gemini.md`). In shipping order:
- [x] 1. Title matching: build one library index per call in `recommendations.ts`. Not the `WeakMap` cache from the first report, which can go stale. Also remove the duplicate refresh at `app/src/renderer/app.js:270` (confirmed: `loadLibrary()` already does the same at line 2145, except when loading fails)
- [x] 2. Web Share library request: read the poster and artwork folders once instead of thousands of file checks (`web-share-host.ts`, `web-share-host-posters.ts`, `web-share-tmdb.ts`). Found by three audits
- [x] 3. Adding a local folder: one save for the whole batch
- [x] 4. IMDb: drop the sort check that freezes the app when a title has no rating (`imdb-ratings.ts`)
- [x] 5. Discover cache: save once per burst and on quit. Own edits: stop them coming back as a full library reload (`ORDER BY` in `server/app.py`, order-independent compare in `store.ts`). The `ORDER BY` needs a server redeploy; the compare works without it
- [x] 6. Bulk edits: two saves in total, with durability and ordering tests
- [x] 7. DLNA embedded subtitles: reading stops when the TV leaves and continues if it asks again. Reads were not joined: subtitle lines in a large movie lie too far apart, and more parallel reads risk Drive's rate limit
- Decided: the IMDb dataset is not kept on disk. Only affects titles outside the library
- Both models agree there is no 10x win left in startup, first frame or seeking. That is from reading, not measurement

**Renderer, Web Share, TV: cross-checked** (`perf-clients-review-opus.md`). No 10x win you would notice. In shipping order:
- [x] 1. Home rows: read all layout first, then write, in `syncHomeRowScrollButtons` and the web client's `syncRowArrows`. Returning to Home: 75 to 34 ms with 500 titles, 256 to 123 ms with 2,000
- [x] 2. One shared `Intl.Collator` for title sorting. With fix 1, Home drops to 86 ms and arrow keys go from 56 to 27 ms, both with 2,000 titles
- [x] 3. Read the Matroska index in one request: saves up to about 1 s on a cold MKV from Drive (inferred)
- [x] 4. ETags for `/assets/*`, so a second Play in the browser skips the downloads: 722 to 534 ms on a simulated 10 Mbps link
- [x] Caddy compression: same item as server 7
- The duplicate TV wake listener is in the bug list above. The Web Share file checks are main process item 2, worth about 2x and requested rarely
- [x] Home posters are kept for an hour in remote browsers. Decided knowing that they stay on a shared computer after sign-out
- **Do not ship:** a cached library reply (could go stale or mix up what different viewers may see), standby player on all browsers (loses fullscreen), or the arrow-key class toggle as written (stale selection)
- Rejected as wins: home shelves, playback indicators, TV search, TV lazy images

**Server and gateway: cross-checked** (`cost-review-opus.md`, measured on real Postgres). In shipping order:
- [x] 1. Gzip level 6 on the sync server: 106 to 9.8 MiB per hour of viewing with 500 movies and two desktops open. Saves under $1 a month, but replies are also quicker on slow links
- [x] 2. `--no-access-log`, same deploy. Also keeps movie paths out of the logs
- [x] 3. `/reserve` deletes only what it needs, hourly sweep in small batches, same deploy
- [x] 4. Fix the drive-activity timer and post at most once a minute (desktop release)
- [x] 5. Cache seeding checks for room first; existence checks stop counting as use (server before desktop)
- [x] 6. No lock on the three single-query read endpoints; skip identical storage updates
- [x] 7. Caddy compression for `/assets/*` and `/api/library` only
- [x] Table cleanup: rows older than a year are deleted once a day. Resume points are never touched
- Decided: positions keep syncing every 10 seconds
- **Do not ship:** the 60 s polling backoff (resume points up to a minute old on the TV and in browsers) or removing the lock from sync exchange (mismatched data in 677 of 1,500 test reads)
- Rejected: gateway connections, indexes and triggers

**Cleanup of UI, Web Share, TV and server: cross-checked** (`slop-clients-review-opus.md`)

566 of 1,664 claimed lines were safe and are removed.
- [x] Server, one redeploy: Spotlight bug, group 7, and the unused route from group 11
- [x] Desktop: groups 2, 4 and 12
- [x] Web Share: group 3 and the unused command from group 11
- [x] TV package: TV bugs and group 5
- [x] Group 8, TV merges, with a test for the prefetch order. Still to check on the TV: a focused card and a movie page start quickly, and backdrops fade
- [x] Group 6: one config line
- Rejected: group 9, and the rest of group 6
- [x] Group 1 (the dormant transfer UI) and group 10 (the move of old favorites) are removed

**Cleanup of main process, native and scripts: cross-checked** (`slop-main-review-gemini.md`)
- [x] About 656 lines of app code from the tested patch, plus the release script leftovers
- [x] Number keys 1 to 8 no longer change the picture on the Mac
- [x] The rest that was confirmed by reading: Windows leftovers, picture adjustments on both platforms, the Mac player's self-test mode, `mock-gateway.mjs` (offline validation now runs against the real gateway), the old data folder migration, test-only exports, and the merges in groups 25 to 32
- Left on purpose: step 2b in `update-gateway.ps1`, and two JSON writers with their own rules (`jobs-clean-recovery.ts`, `sync-engine.ts`)
- Rejected: `service-layout.json` keys, benchmarks, NVENC fallback, Matroska readers, range-cache loops
- [x] Transfer administrator, the same dormant feature as group 1 above

**Tests: cross-checked** (`tests-review-gemini.md`)
- [x] Stale backend test since `2abe26d` (`server/test_sync.py:909`): compare with `BASE_SYNC_DOMAINS`
- [x] `ship` runs `test:all`: every headless suite, the gateway and the server
- [x] `test:all` stops when `resources-bin/` has no FFmpeg, and failed fixtures now fail the test
- [x] Flaky waits and timing checks replaced; `media-cache.cjs` tests forced reprobe for real; the PGS burn-in test runs on macOS
- [x] `matroska-index.cjs` encodes its fixture once; about 85 lines of duplicate tests removed; `local-library.cjs` stays offline
- [x] Found on the way: test runs wrote overrides, posters and sharing keys into the checkout. They now use a temporary folder

**Agent workflow** (`agent-history-opus.md`; the first two were remeasured by hand)
- [x] 1. Incremental TypeScript builds: 3.1 to 0.8 s when nothing changed. Keep the build-info file inside `dist/`, and exclude it in `electron-builder.yml`, which packages `dist/**/*`
- [x] 2. One `test:all` with a single build. 22 of 23 `test:sharing` files also run in `test:safety`; only `web-share-host-cache.cjs` doesn't
- [x] 3. One command that sets up a new worktree, including `resources-bin`. Without it `test:sharing` runs 503 tests instead of 526 and still passes
- [x] 4. AGENTS.md: quote globs in zsh, and save suite output to a log file before searching it
- [x] 5. Shorten the HDR-to-SDR test clip from 10 to 7 s
- [x] 6. Skip the native Mac player build when its inputs are unchanged

## For Lukas

- [x] **Rebuild the Mac FFmpeg, then the Mac app.** Done on 26 December; `movie-copies.cjs` passes. Still check the Windows FFmpeg's date.
- [ ] **GitHub billing.** Native Smoke Tests has failed since 2026-12-09; the latest run says payments failed or the spending limit was reached. The CI and release workflows are also turned off.
- [x] **Merge the branch, then redeploy the sync server** before the desktop release. Any later server deploy must include this merge.
- [x] **After the server:** desktop release, `npm run update:gateway` on the PC (then play a movie in a browser: compression and caching are new there), and a new TV package.
- [ ] **Run `npm run test:mac-player`** again: step 6 removed the picture adjustments and the self-test mode from the Mac player.
- [ ] **Play a movie on Windows** with a player built after step 6. It compiles, and the track menu and stream plugin checks pass on the PC, but no movie has been played in it.
- [x] **Try renaming a track** in the Mac player (right-click a row), and on Windows as described in `platform-verification.md`.

## Done

- Claude Code keeps history for 180 days (`cleanupPeriodDays` in `~/.claude/settings.json`; it was the 30-day default).
- Track renaming committed and pushed as `a84e0aa`.

## Prompts skipped on purpose

- PR and issue cleanup: none were open.
- Evals from agent failures: a lot of setup for a one-person repo.
- CI speedup: CI isn't running, so billing comes first.
