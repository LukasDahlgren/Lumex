# Lumex audits, 2026-12-25

Tracker for the audits started from Theo's prompt thread (https://x.com/theo/status/2136193752117252340).
Full reports are in `reports/`. Benchmark scripts are not in the repo; they stay in `~/code/Lumex-audits/2026-12-25/reports/` on Lukas's Mac.
Tick items off here as they ship, and delete this folder when nothing is left.

Seven audits ran on commit `c2365f7`. Each is then cross-checked by a second model on `a84e0aa`.
All audits and cross-checks are done. The bug list is mostly fixed and the speed work (step 3) is done except bulk edits; the rest is open.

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
2. **Cleanup.** `cleanup-combined.patch`: 91 files, 1,503 lines removed, 215 added. Regenerated on top of the bug fixes, then checked with the build, gateway, sync, sharing and TV tests it touches; run every suite before shipping it. The original version was tested with every headless suite; only `movie-copies.cjs` fails, because of the old FFmpeg.
3. **Speed you can notice.** Title matching, returning to Home and title sorting, adding a local folder, the IMDb freeze, Discover cache and own-edit reloads, Web Share file checks. Bulk edits last (medium risk).
4. **Sync server.** Reply compression, no access log, lighter shared cache cleanup. Deploy together with the Spotlight fix.
5. **Agent workflow and tests.** Incremental TypeScript, `test:all`, worktree setup, FFmpeg check, flaky tests, sync and server tests in `ship`.
6. **Later.** About 1,700 more lines of cleanup, listed in `slop-main-review-gemini.md`. It needs a Windows build or a playback check.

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
- [ ] *From the cost cross-check:* cache seeding makes about 762 pointless lookups per queue rebuild once the bucket is 80% full; refreshing storage usage resends the whole library to every device.

## Findings

**Main process: cross-checked** (`perf-main-review-gemini.md`). In shipping order:
- [x] 1. Title matching: build one library index per call in `recommendations.ts`. Not the `WeakMap` cache from the first report, which can go stale. Also remove the duplicate refresh at `app/src/renderer/app.js:270` (confirmed: `loadLibrary()` already does the same at line 2145, except when loading fails)
- [x] 2. Web Share library request: read the poster and artwork folders once instead of thousands of file checks (`web-share-host.ts`, `web-share-host-posters.ts`, `web-share-tmdb.ts`). Found by three audits
- [x] 3. Adding a local folder: one save for the whole batch
- [x] 4. IMDb: drop the sort check that freezes the app when a title has no rating (`imdb-ratings.ts`)
- [x] 5. Discover cache: save once per burst and on quit. Own edits: stop them coming back as a full library reload (`ORDER BY` in `server/app.py`, order-independent compare in `store.ts`). The `ORDER BY` needs a server redeploy; the compare works without it
- [ ] 6. Bulk edits: two saves in total. Medium risk, needs durability and ordering tests
- [ ] 7. DLNA embedded subtitles: join reads and stop on disconnect. Opt-in feature only
- [ ] IMDb dataset kept on disk for 24 h. Only affects titles outside the library; check IMDb's terms first
- Both models agree there is no 10x win left in startup, first frame or seeking. That is from reading, not measurement

**Renderer, Web Share, TV: cross-checked** (`perf-clients-review-opus.md`). No 10x win you would notice. In shipping order:
- [x] 1. Home rows: read all layout first, then write, in `syncHomeRowScrollButtons` and the web client's `syncRowArrows`. Returning to Home: 75 to 34 ms with 500 titles, 256 to 123 ms with 2,000
- [x] 2. One shared `Intl.Collator` for title sorting. With fix 1, Home drops to 86 ms and arrow keys go from 56 to 27 ms, both with 2,000 titles
- [ ] 3. Read the Matroska index in one request: saves up to about 1 s on a cold MKV from Drive (inferred)
- [ ] 4. ETags for `/assets/*`, so a second Play in the browser skips the downloads: 722 to 534 ms on a simulated 10 Mbps link. `no-store` is the documented rule, so **Lukas decides**
- [ ] Caddy compression: same item as server 7. Limit it to `/assets/*` and `/api/library`; the server review says to leave login and session replies uncompressed
- The duplicate TV wake listener is in the bug list above. The Web Share file checks are main process item 2, worth about 2x and requested rarely
- **Lukas decides:** cache Home posters for remote viewers. Every page reload downloads all 77 again, but caching leaves images on shared computers after sign-out
- **Do not ship:** a cached library reply (could go stale or mix up what different viewers may see), standby player on all browsers (loses fullscreen), or the arrow-key class toggle as written (stale selection)
- Rejected as wins: home shelves, playback indicators, TV search, TV lazy images

**Server and gateway: cross-checked** (`cost-review-opus.md`, measured on real Postgres). In shipping order:
- [ ] 1. Gzip level 6 on the sync server: 106 to 9.8 MiB per hour of viewing with 500 movies and two desktops open. Saves under $1 a month, but replies are also quicker on slow links
- [ ] 2. `--no-access-log`, same deploy. Also keeps movie paths out of the logs
- [ ] 3. `/reserve` deletes only what it needs, hourly sweep in small batches, same deploy
- [x] 4. Fix the drive-activity timer and post at most once a minute (desktop release)
- [ ] 5. Cache seeding checks for room first; existence checks stop counting as use (server before desktop)
- [ ] 6. No lock on the three single-query read endpoints; skip identical storage updates
- [ ] 7. Caddy compression for `/assets/*` and `/api/library` only (**Lukas decides**)
- [ ] Table cleanup: small, about 23 MiB a year. Deletes data, so **Lukas decides**
- **Do not ship:** the 60 s polling backoff (resume points up to a minute old on the TV and in browsers) or removing the lock from sync exchange (mismatched data in 677 of 1,500 test reads)
- Rejected: gateway connections, indexes and triggers

**Cleanup of UI, Web Share, TV and server: cross-checked** (`slop-clients-review-opus.md`)

566 of 1,664 claimed lines are safe. They are in `cleanup-combined.patch`, tested against `a84e0aa`, which leaves out group 8.
- [ ] Server, one redeploy: Spotlight bug, group 7, and the unused route from group 11
- [ ] Desktop: groups 2, 4 and 12
- [ ] Web Share: group 3 and the unused command from group 11
- [ ] TV package: TV bugs and group 5
- [ ] Group 8, TV merges, 101 lines: write its test first, then check on the TV
- [ ] Group 6: one config line, with the next gateway change
- Rejected: group 9, and the rest of group 6
- **Lukas decides:** group 1 (800 lines of transfer UI, kept dormant by `docs/plans/web-share.md`), and group 10 (53 lines that move old favorites; removable if every computer that ran v2.0.7 has since opened v2.0.10 or later)

**Cleanup of main process, native and scripts: cross-checked** (`slop-main-review-gemini.md`)
- [ ] About 656 lines of app code are in the tested patch
- [ ] About 1,700 more were confirmed by reading only: Windows leftovers (needs a Windows build), Mac self-test mode, picture adjustments (number keys 1 to 8 still change the picture on Mac), `mock-gateway.mjs`, smaller merges
- Rejected: `service-layout.json` keys, benchmarks, NVENC fallback, Matroska readers, range-cache loops
- Transfer administrator (590 lines) is the same dormant feature as group 1 above, so **Lukas decides** on both together

**Tests: cross-checked** (`tests-review-gemini.md`)
- [x] Stale backend test since `2abe26d` (`server/test_sync.py:909`): compare with `BASE_SYNC_DOMAINS`
- [ ] Run the sync, player and backend tests in CI or `ship`; today none of them run there
- [ ] FFmpeg tests skip or pass silently when `resources-bin/` has no FFmpeg; `ship` should warn or fail (also `matroska-subtitles.cjs:113,126`, `sharing-subtitles.cjs:248`)
- [ ] Flaky fixed waits and timing checks: `home-shelves.cjs:290`, `windows-media-broker.cjs:165`, `matroska-index.cjs:731`, `sharing-subtitles.cjs:270`, `remote-host.cjs:609,671,677`
- [ ] `media-cache.cjs:289` sets an undeclared global, so forced reprobe in dev mode is never tested
- [ ] Two dead tests: `sharing-subtitles.cjs:159,284`
- [ ] Cache the fixture in `matroska-index.cjs:104`, about 10 s faster (claimed)
- [ ] Remove about 85 lines, not 437. Most other cuts were rejected: breaking the code on purpose showed those tests catch real faults
- [ ] `local-library.cjs` calls IMDb and TMDB for real when it runs

**Agent workflow** (`agent-history-opus.md`; the first two were remeasured by hand)
- [ ] 1. Incremental TypeScript builds: 3.1 to 0.8 s when nothing changed. Keep the build-info file inside `dist/`, and exclude it in `electron-builder.yml`, which packages `dist/**/*`
- [ ] 2. One `test:all` with a single build. 22 of 23 `test:sharing` files also run in `test:safety`; only `web-share-host-cache.cjs` doesn't
- [ ] 3. One command that sets up a new worktree, including `resources-bin`. Without it `test:sharing` runs 503 tests instead of 526 and still passes
- [ ] 4. AGENTS.md: quote globs in zsh, and save suite output to a log file before searching it
- [ ] 5. Shorten the HDR-to-SDR test clip from 10 to 7 s
- [ ] 6. Skip the native Mac player build when its inputs are unchanged

## For Lukas

- [ ] **Rebuild the Mac FFmpeg, then the Mac app.** `app/resources-bin/ffmpeg` and the installed `/Applications/Lumex.app` have the 16 December build. Smaller movie copies (`993595f`, 22 December) need the `mov_text` encoder and a subtitle length fix that it lacks. `npm run build:mac-ffmpeg`, then `npm run update:mac`. Check the Windows FFmpeg's date too.

- [ ] **GitHub billing.** Native Smoke Tests has failed since 2026-12-09; the latest run says payments failed or the spending limit was reached. The CI and release workflows are also turned off.
- [ ] **Redeploy the sync server.** Track names (`a84e0aa`) don't sync until then. The test audit ran the server tests from `a84e0aa` on a throwaway Postgres 16: all 49 pass once one outdated test is corrected.
- [ ] **Build the Windows player.** The C++ changes in `a84e0aa` have not been compiled.
- [ ] **Try renaming a track** in the Mac player (right-click a row), and on Windows as described in `platform-verification.md`.

## Done

- Claude Code keeps history for 180 days (`cleanupPeriodDays` in `~/.claude/settings.json`; it was the 30-day default).
- Track renaming committed and pushed as `a84e0aa`.

## Prompts skipped on purpose

- PR and issue cleanup: none were open.
- Evals from agent failures: a lot of setup for a one-person repo.
- CI speedup: CI isn't running, so billing comes first.
