# Lumex test audit

Commit c2365f7, 25 December 2026, on macOS (arm64) with Node 26.14. GitHub CI uses Node 22. Report only: no tracked file was changed.

## Short version

- The tests are mostly worth keeping. They run compiled code against fake servers, clocks and processes. I propose deleting 11 tests (about 137 lines) and trimming about 300 lines, 0.9% of 49,759. That makes the suites clearer but not measurably faster.
- **`tests/ship.cjs` is broken, and both the CI and release workflows run it.** The next push or release should stop there.
- **One backend sync test fails and no workflow runs that suite.** The test went stale on 20 December.
- **The sync tests run in no workflow and not in `ship`.** That includes the tests that guard against data loss.
- **The real-FFmpeg Web Sharing tests skip silently** when `resources-bin/` is empty. With FFmpeg present they pass, and they take 50 s.
- Two tests are flaky under load. One of them runs in CI, `ship` and release.

## 1. Baseline

I ran every headless suite 9 times against one build. Runs 7 to 9 overlapped with my own FFmpeg runs and had a load average of about 15 to 23, so use the runs 1 to 6 column. Other agents were active throughout (load about 4 to 10).

| Suite | Runs 1-6, range (s) | Runs 7-9, range (s) | Test entries / skipped | Result |
|---|---|---|---|---|
| `test:headless:built` | 15.3-18.8 | 15.2-26.0 | 275 / 0 | passed in 7 of 9 runs (flake) |
| `test:sharing:built`, app part | 3.9-4.5 | 4.9-9.2 | 536 / 3 or more | passed, but see the FFmpeg note |
| gateway tests | 2.7-3.8 | 6.1-9.9 | 60 / 0 | passed |
| `test:safety:built` | 20.2-25.0 | 30.5-41.0 | 721 / 16 | 1 constant failure |
| `test:stream` files | 15.0-18.7 | 19.7-21.6 | 129 / 0 | passed |
| `test:player` files | 4.0-4.5 | 5.0-8.0 | 123 / 2 | passed in 8 of 9 runs (flake) |
| `test:sync` files | 0.4-0.7 | 0.9-1.6 | 94 / 0 | passed |
| release and signing files (4) | 1.9-3.0 | 4.0-8.0 | 14 / 0 | 3 constant failures |
| Windows GPU files (2) | 0.2-0.3 | 0.6-0.8 | 5 / 5 | all skipped on a Mac |
| **Total, one after another** | **65-74, median 71.5** | 94-111 | | |

Separate runs:

| Suite | Time | Result |
|---|---|---|
| `server/test_sync.py`, 5 runs on a throwaway local PostgreSQL 16 | 1.8-6.5 s | 46 of 47 pass; the same test fails each time |
| `web-share-hls.cjs` with the bundled Mac FFmpeg, 4 runs | 50 s, then 66-86 s under load | 105 tests, all pass |

**FFmpeg note.** This worktree has no `resources-bin/ffmpeg`, so 24 real-FFmpeg Web Sharing tests were skipped in the baseline. Where FFmpeg is present, `test:sharing` and `test:safety` each gain most of that 50 s. This fits CLAUDE.md's "about 40 s" for sharing.

**Not run:** every window-opening suite, `web-share-integration.mjs`, the Windows deploy validator, `test:track-labels`, and all Windows-only tests.

## 2. Failures and flakes

### Constant failures (each also fails alone)

| Test | Verdict | Cause |
|---|---|---|
| `ship.cjs:20`, both tests | **Broken test** | `ship.mjs` has called `test:sharing:built` since c92aaa2 (21 December). The test's fake `package.json` lacks that script. Adding it in a scratch copy makes both pass. |
| `server/test_sync.py`, `test_conditional_exchange_skips_idle_and_unchanged_library_then_tracks_other_device_writes` | **Stale test** | It expects every sync domain. Since 2abe26d (20 December) the server sends `playbackSettings` only when asked. Still failing on main at a84e0aa. Comparing against `BASE_SYNC_DOMAINS` in a scratch copy makes all 49 pass. |
| `movie-copies.cjs:49` | **Possible real bug** | With Homebrew FFmpeg 9.1, the first subtitle stays up until the next one starts (7.07 s instead of 2.5 s). FFmpeg's piped output already has the wrong time, before Lumex's own MP4 step touches it. An ordinary MP4 from the same FFmpeg is correct. I could not check Lumex's own build: the Mac copy from 16 December lacks the needed encoder and must be rebuilt. |
| `release-assets.cjs:96` | Environment | My local player was built with Homebrew libmpv, and the test correctly rejects that. |

### Flaky tests: 2

| Test | Rate | Cause | Fix |
|---|---|---|---|
| `home-shelves.cjs:290` | 2 of 9 suite runs and 2 of 10 alone, all at load above 15; 0 of 7 otherwise | Requires a build under 500 ms of real time; took 548, 628 and 892 ms | Drop the two timing checks; keep the `computeCount` check |
| `windows-media-broker.cjs:165` | 1 of 9 suite runs, 0 of 10 alone | Waits a fixed 50 ms for a request | Poll until the request arrives |

`home-shelves` runs in CI, `ship` and release, so it can block a release on a busy machine.

`web-share-hls.cjs` with FFmpeg passed 4 of 4 times, even at load above 15.

## 3. Slowest 15 files

Each file run alone, best of two. The machine was loaded (9 to 16), so read these as a ranking.

| File | Seconds | Main cost |
|---|---|---|
| `web-share-hls.cjs` with FFmpeg | 50 | One H.264 tone-mapping test (line 1727) takes 23 s or more |
| `direct-stream.cjs` | 20.7 | Retry budget 5.6 s; fixed waits of 4 s and 1 s |
| `process-isolation.cjs` | 18.8 | Real sandboxes and memory watchdogs |
| `rclone-rc-auth.cjs` | 13.1 | One encrypted-remote Deep Clean test, about 12 s |
| `matroska-index.cjs` | 11.9 | Many small tests; the longest is 1.5 s |
| `direct-drive.cjs` | 4.9 | Timeout fallback |
| `ship.cjs` | 4.0 | Real git repositories (failing) |
| `player-launch.cjs` | 4.0 | Three fixed waits of 1.2 s |
| `remote-host.cjs` | 3.6 | One fixed wait of 2.1 s |
| `dlna-security.cjs` | 2.5 | Real sandboxed FFmpeg |
| `release-assets.cjs` | 2.4 | Native build check |
| `gateway.test.mjs` | 2.3 | Password hashing |
| `management.test.mjs` | 2.2 | Password hashing and CLI starts |
| `web-share-playback.cjs` | 2.1 | Real bandwidth timing |
| `mac-profile.cjs` | 2.0 | Compiles a C test |

`web-share-pages.cjs` (1.8 s) is next. It starts a new Node process for each script it checks.

Files run in parallel, so a suite takes about as long as its slowest file. Shortening `direct-stream.cjs` is the only change likely to speed up `test:headless`. Replacing its two fixed waits with a fake clock would save up to 5 s of that file.

## 4. Duplicate runs and coverage by script

**Run by more than one script.** Running every script repeats 32 files, about 54 s of file time, plus most of 50 s for `web-share-hls` with FFmpeg.

- Headless and stream: `direct-stream`, `matroska-index`, `matroska-subtitles`, `matroska-dolby-vision`, `shared-cache`, `playback-prefetch`, `stream-errors`, `drive-request-trace`, `drive-throughput`.
- Headless and sync: `local-library`, `episodes`, `discover-watchlist`.
- Sharing and safety: every sharing app file except `web-share-host-cache`.
- Headless and a small shortcut script: `test:local`, `test:shelves` and `test:updater` files. `tv-app` is also in `test:tv`.
- `electron-fuses` runs in safety, `ship` and release.

No single workflow or `ship` run repeats these groups, so this costs time only when someone runs several scripts by hand. The shortcut scripts are fine as they are.

**Run by no workflow and not by `ship`:**

- Everything that is only in `test:sync`: `cloud-sync`, `explicit-sync`, `transfer-sync`, `media-cache`, `folders`.
- Everything in `test:player` (16 files), and `direct-drive`.
- `server/test_sync.py`, `web-share-integration.mjs`, `gpu-sharing`, `windows-nvdec`.
- `web-share-host-cache` runs in `ship` but in no workflow.
- The other sharing files run in `ship` and in the Windows release job, but not in the CI that runs on each push.

**In no npm script:** `native-mac-integration.cjs` (opens a window; I found no reference to it) and `windows-track-menu.cpp` (compiled by hand). The other native files are run through a `.cjs` file or script.

**Windows only:** `gpu-sharing`, `windows-nvdec`, `gpu-encode:50`, `movie-copies:173`, `rclone-rc-auth:255`, `windows-profile:139`, `windows-media-broker:313`, and `process-isolation` lines 42, 160, 239, 351, 384, 414, 693.
**macOS only:** `mac-signature`, `mac-profile:111,146`, `web-share-hls:819,1790`, `sharing-subtitles:328`, most Seatbelt and watchdog tests in `process-isolation`.
**Not on Windows:** `native-mac-session:51,282`, `player-launch:204,258,398`.
**Opt-in only** (`LUMEX_TEST_VIDEOTOOLBOX=1`): `download-quality:397`, `process-isolation:1179`.

## 5. Tests to DELETE: 11 tests, about 137 lines

None comes from a bug-fix commit. Together they take well under a second.

| Test | Lines | What would go unnoticed | What else catches it | Risk |
|---|---|---|---|---|
| `movie-page-perf.cjs:61` CSS removes ambient gradient, blur and live animations | 14 | Costly animations returning | Nothing automatic; visual or profiling pass | Low |
| `movie-page-perf.cjs:76` CSS keeps the crossfade on the compositor | 13 | The backdrop fade getting slower | Same | Low |
| `web-share-app-ui.cjs:493` app glue wires toggles, guests and resume | 8 | A renamed function; it reads source text only | `web-share-viewer-ui.cjs:1068` runs the real `app.js` | Low |
| `web-share-app-ui.cjs:616` inline fullscreen only on iPhone-like browsers | 11 | Nothing: it tests a copy of the logic written inside the test | Manual iPhone check, as today | None |
| `web-share-app-ui.cjs:687` movie-page dwell | 6 | A changed constant | The dwell tests from line 694 | None |
| `web-share-app-ui.cjs:809` app glue warms on the detail sheet | 17 | `app.js` no longer calling the prefetcher | The prefetcher is tested; the call is not | Medium: replace with one `app.js` test |
| `web-share-app-ui.cjs:1129` Continue Watching warms its first movie | 13 | The Home warm-up not starting | Nothing automatic; slower first start | Medium: same replacement |
| `web-share-app-ui.cjs:1143` spinner from first paint | 11 | The spinner or start-up timing disappearing | Visual pass | Low |
| `web-share-pages.cjs:414` copy script copies the folder | 7 | The build no longer copying the pages | `ship` or a packaged build shows it at once | Low |
| `web-share-host.cjs:321` private address check | 8 | Nothing | `web-share-security.cjs:1054` tests the same function. First move over `169.254.1.1`, `100.64.0.1`, `::1`, `fe80::1` | None |
| `web-share-hls.cjs:2728` Windows zero-copy choice | 32, move 3 | Nothing, once the "no boundaries left" case is moved | `gpu-encode.cjs` checks the same three paths on the real worker arguments. That file is in `test:safety`, not in `ship` | Low |

`tv-app.cjs:1206` (9 lines) is under TRIM because one of its checks is useful.

## 6. Tests to TRIM: about 300 lines

| Test | Remove | Keep | Risk |
|---|---|---|---|
| `web-share-app-ui.cjs:502` Play opens a fullscreen frame | 13 lines of source matching | Nothing | Medium |
| `web-share-app-ui.cjs:516` iPhone Play hands over the tap | 24 | Nothing | **High until replaced** |
| `web-share-app-ui.cjs:541` iPhone fullscreen | 51 | Nothing | **High until replaced** |
| `web-share-app-ui.cjs:1079` page and player share helpers | 19 | Nothing; line 1099 compares the real requests | Low |
| `web-share-app-ui.cjs:932` pane scrolls | 11 | Nothing | Low |
| `web-share-app-ui.cjs:944` glow | about 14 | The `ambientTone` calculation | Low |
| `web-share-pages.cjs:117` protocol routes | 31 | Nothing; `web-share-viewer.cjs:158` checks real queries and assets | Low |
| `web-share-pages.cjs:169` HLS delivery only | 58 | Nothing; `web-share-viewer-ui`, `player-buffer` and `segment-prefetch` run the real `player.js` | Low to medium |
| `web-share-pages.cjs:228` quality menu | about 24 | The ban on inline styles | Low |
| `web-share-pages.cjs:149,255,289,359` | about 23 lines of source matching | The function checks; use `import()` instead of starting Node | Low |
| `ipc-renderer-security.cjs:1134` | 5 source-string checks | The real IPC checks above them | Low |
| `ipc-renderer-security.cjs:1059` | about 10 lines of ID and text checks | The `innerHTML` scan | Low |
| `home-shelves.cjs:290` | about 8 lines of timing | Shelf count and `computeCount` | None; also fixes the flake |
| `tv-app.cjs:1206` | 6 of 9 lines (ID list) | The fallback check, or rely on lines 1121 and 1902 | Low |
| `tv-app.cjs:1407` | Merge 3 lines into the test at 553 | The privilege check | None |

**Do not trim the two iPhone tests first.** They match source text, but nothing else covers that behaviour. `web-share-player-buffer.cjs` already runs `player.js` as an iPhone, so replace them there.

`tv-app.cjs` changed on main in a84e0aa. The new tests go in after line 478, so later line numbers move down by 21. The findings still apply.

### Optional clean-ups, not in the totals

- **Shared player harness.** `web-share-player-buffer.cjs` and `web-share-segment-prefetch.cjs` contain large copied blocks (116 matching 8-line windows). Moving them to `tests/helpers` would remove roughly 120 lines.
- **Needs your decision: browser transfers.** `web-share-transfer-admin.ts` (334 lines) says it is "retained but unreachable in v1". About 280 lines of tests cover it with a pretend administrator: `web-share-upload.cjs:349,459,503,557` and `web-share-viewer-ui.cjs:1347`. If the feature is not coming back, remove code and tests together. Keep `web-share-upload.cjs:181` and `:223`, which prove browsers are denied.

## 7. Verdict per file

"Fix" counts tests from commits whose title mentions a fix; keep those. Commit bcd673b was a bulk import, so counts in the `web-share-*` files are weak evidence. "Read" is how closely I read the file: `full`, `part`, or `titles`. For `titles` I also ran a scan for source matching, missing asserts and fixed waits, and KEEP is the default verdict.

| File | Lines | Fix | Alone (s) | Suites | Verdict | Read |
|---|---|---|---|---|---|---|
| browser-share-lifecycle.cjs | 247 |  | 0.6 | sharing, safety | KEEP | part |
| clean-swap.cjs | 108 |  | 0.3 | safety | KEEP | titles |
| cloud-sync.cjs | 839 |  | 0.5 | sync | KEEP | titles |
| contract.test.mjs | 61 | 2 | 0.3 | gateway | KEEP | full |
| deep-clean-queue.cjs | 661 |  | 0.9 | safety | KEEP | titles |
| direct-drive.cjs | 272 |  | 4.9 | stream | KEEP | titles |
| direct-stream.cjs | 1169 |  | 20.7 | headless, stream | KEEP | part |
| discover-watchlist.cjs | 739 |  | 0.4 | headless, sync | KEEP | full |
| dlna-security.cjs | 1566 | 2 | 2.5 | safety | KEEP | part |
| download-quality.cjs | 507 |  | 1.1 | safety | KEEP | titles |
| drive-request-trace.cjs | 80 |  | 0.3 | headless, stream | KEEP | full |
| drive-throughput.cjs | 53 |  | 0.3 | headless, stream | KEEP | full |
| electron-fuses.cjs | 64 |  | 0.3 | safety | KEEP | full |
| episodes.cjs | 160 |  | 0.3 | headless, sync | KEEP | full |
| explicit-sync.cjs | 126 |  | 0.4 | sync | KEEP | full |
| folders.cjs | 155 |  | 0.3 | sync | KEEP | full |
| gateway.test.mjs | 611 | 25 | 2.3 | gateway | KEEP | titles |
| gpu-encode.cjs | 501 |  | 0.4 | safety | KEEP | part |
| gpu-sharing.cjs | 385 |  | 0.3 | win-nvdec only | KEEP | titles |
| hdr-dialog.cjs | 122 |  | 0.3 | headless | KEEP | full |
| hdr-playback.cjs | 569 |  | 0.4 | player | KEEP | part |
| home-shelves.cjs | 310 |  | 0.7 | headless | KEEP; TRIM 1 (flaky) | full |
| imdb-ratings.cjs | 51 |  | 0.4 | headless | KEEP | full |
| ipc-renderer-security.cjs | 1262 |  | 1.8 | safety | KEEP; TRIM source-string asserts | part |
| lan-mac.cjs | 158 |  | 0.3 | safety | KEEP | part |
| library-commit.cjs | 306 |  | 0.4 | headless | KEEP | full |
| local-library.cjs | 283 |  | 0.5 | headless, sync | KEEP; stub network and data dir | full |
| mac-profile.cjs | 158 |  | 2.0 | player | KEEP | full |
| mac-signature.cjs | 80 |  | 1.5 | release | KEEP | titles |
| management.test.mjs | 177 | 5 | 2.2 | gateway | KEEP | part |
| matroska-dolby-vision.cjs | 41 |  | 0.3 | headless, stream | KEEP | full |
| matroska-index.cjs | 857 |  | 11.9 | headless, stream | KEEP | titles |
| matroska-subtitles.cjs | 388 | 8 | 1.8 | headless, stream | KEEP | titles |
| media-cache.cjs | 379 | 1 | 0.5 | sync | KEEP | titles |
| media-provenance.cjs | 502 |  | 0.8 | release | KEEP | part |
| media-safety.cjs | 201 |  | 0.4 | safety | KEEP | titles |
| mini-player.cjs | 54 |  | 0.3 | player | KEEP | full |
| movie-copies.cjs | 230 |  | 1.1 | safety | KEEP; 1 failing here | part |
| movie-description.cjs | 474 |  | 0.5 | headless | KEEP | full |
| movie-page-back.cjs | 116 |  | 0.3 | headless | KEEP | full |
| movie-page-perf.cjs | 482 |  | 0.3 | headless | KEEP; DELETE 2 tests | full |
| movie-playback-settings.cjs | 94 |  | 0.5 | headless | KEEP | full |
| native-mac-session.cjs | 364 |  | 0.4 | player | KEEP | full |
| playback-library-window.cjs | 149 | 1 | 0.2 | player | KEEP | full |
| playback-prefetch.cjs | 656 |  | 0.6 | headless, stream | KEEP | part |
| playback-state.cjs | 297 | 1 | 0.3 | player | KEEP | titles |
| player-focus.cjs | 36 |  | 0.3 | player | KEEP | full |
| player-launch.cjs | 426 | 2 | 4.0 | player | KEEP | part |
| player-shader-cache.cjs | 127 |  | 0.5 | player | KEEP | part |
| process-isolation.cjs | 2515 | 1 | 18.8 | safety | KEEP | part |
| rclone-rc-auth.cjs | 955 |  | 13.1 | safety | KEEP | titles |
| release-assets.cjs | 106 |  | 2.4 | release | KEEP; 1 failing here (environment) | part |
| remote-connection.cjs | 86 |  | 0.6 | player | KEEP | part |
| remote-host-status.cjs | 53 |  | 0.2 | sharing, safety | KEEP | full |
| remote-host.cjs | 1132 |  | 3.6 | sharing, safety | KEEP | titles |
| remux-stream.cjs | 126 |  | 0.8 | safety | KEEP | titles |
| renderer-format.cjs | 33 |  | 0.4 | headless | KEEP | full |
| setup-wizard.cjs | 232 |  | 0.5 | headless | KEEP | part |
| shared-cache.cjs | 295 |  | 0.7 | headless, stream | KEEP | part |
| sharing-activity.cjs | 173 |  | 0.2 | sharing, safety | KEEP | part |
| sharing-subtitles.cjs | 361 | 12 | 0.4 | sharing, safety | KEEP | titles |
| ship.cjs | 59 |  | 4.0 | release | KEEP; BROKEN, fix fixture | full |
| shows-renderer.cjs | 495 |  | 0.4 | headless | KEEP | full |
| sidecar-subtitles.cjs | 119 |  | 0.4 | player | KEEP | full |
| skip-join.cjs | 18 |  | 0.5 | player | KEEP | full |
| skip-markers.cjs | 207 |  | 0.6 | player | KEEP | part |
| stream-errors.cjs | 48 | 2 | 0.3 | headless, stream | KEEP | part |
| transfer-sync.cjs | 303 |  | 0.2 | sync | KEEP | part |
| tv-app.cjs | 3078 |  | 1.3 | sharing, safety | KEEP; DELETE 1, TRIM 1 | part |
| units.test.mjs | 394 | 13 | 0.4 | gateway | KEEP | titles |
| up-next.cjs | 157 |  | 0.3 | player | KEEP | part |
| updater.cjs | 255 |  | 0.4 | headless | KEEP | full |
| url-pipe.cjs | 557 |  | 0.2 | safety | KEEP | titles |
| web-share-app-ui.cjs | 1164 |  | 0.2 | sharing, safety | KEEP; DELETE 6, TRIM 6 | full |
| web-share-append-slicer.cjs | 175 |  | 0.2 | sharing, safety | KEEP | titles |
| web-share-browser.cjs | 40 | 2 | 0.2 | sharing, safety | KEEP | full |
| web-share-connect.cjs | 399 |  | 0.4 | sharing, safety | KEEP | titles |
| web-share-detail-preload.cjs | 869 |  | 0.2 | sharing, safety | KEEP | part |
| web-share-hls.cjs | 3299 | 1 | 0.8 | sharing, safety | KEEP; DELETE 1 near-duplicate | part |
| web-share-host-cache.cjs | 526 |  | 1.9 | sharing | KEEP | part |
| web-share-host.cjs | 1178 |  | 0.6 | sharing, safety | KEEP; DELETE 1 duplicate | part |
| web-share-management.cjs | 1005 | 7 | 0.2 | sharing, safety | KEEP | part |
| web-share-pages.cjs | 483 |  | 1.8 | sharing, safety | KEEP; DELETE 1, TRIM 7 | full |
| web-share-playback.cjs | 739 | 30 | 2.1 | sharing, safety | KEEP | titles |
| web-share-player-buffer.cjs | 1007 |  | 0.3 | sharing, safety | KEEP; share harness | part |
| web-share-security.cjs | 1398 | 1 | 0.4 | sharing, safety | KEEP | part |
| web-share-segment-prefetch.cjs | 1493 |  | 0.2 | sharing, safety | KEEP; share harness | part |
| web-share-upload.cjs | 619 | 4 | 0.5 | sharing, safety | KEEP; owner decision on 4 | full |
| web-share-viewer-ui.cjs | 2338 | 14 | 1.5 | sharing, safety | KEEP; owner decision on 1 | part |
| web-share-viewer.cjs | 660 | 11 | 0.5 | sharing, safety | KEEP | part |
| windows-media-broker.cjs | 572 |  | 0.8 | player | KEEP; fix 1 flaky wait | part |
| windows-nvdec.cjs | 76 |  | 0.4 | win-nvdec only | KEEP | titles |
| windows-profile.cjs | 158 |  | 0.3 | player | KEEP | full |
| windows-security.cjs | 355 |  | 0.7 | safety | KEEP | part |
Not run here: `folders-ui`, `window-controls` and `native-mac-integration` open windows, and `web-share-integration.mjs` starts a full stack. KEEP all four by default, but add `native-mac-integration` to a script or remove it. `server/test_sync.py` (989 lines): KEEP, fix the stale test.

Some tests scan source on purpose and should stay: the TV app's Chromium 47 checks, `electron-fuses`, `windows-security:191,350`, the page security-policy and asset checks, the preload mirror checks, and the gateway contract test.

## 8. Coverage gaps

1. **Sync has no automatic gate.** The desktop sync files take about 0.6 s. They could join `test:headless` at almost no cost.
2. **The backend suite is manual.** Its stale failure went unnoticed for five days. A CI job with a PostgreSQL service would cover it. 17 of the 47 tests need no database.
3. **Skipped FFmpeg tests look like passes.** `ship` should fail, or at least warn, when `resources-bin/ffmpeg` is missing.
4. **The Mac FFmpeg in the main checkout is out of date.** It dates from 16 December. Tests for smaller copies fail with it and the image-subtitle test skips. `npm run build:mac-ffmpeg` fixes that.
5. **Player tests have no automatic gate** either (about 4 s).
6. **Tests touch real things.** `local-library.cjs` calls IMDb and TMDB on every run, and writes to `.lumex-dev/`, the development data folder. `web-share-management.cjs` and `browser-share-lifecycle.cjs` write `web-share-trust.json` to the repo root.
7. **iPhone playback** is covered mainly by source matching.
8. **No test names these modules directly**, though some are loaded by others: `storage-page.js`, `edit-modal.js`, `delete-modal.js`, `poster-search.ts`, `media-descriptions.ts`, `cuda-jit-cache.ts`, `remote-host-settings.js`. I did not measure coverage. The delete dialog is the one I would check first.

## 9. Not finished

- **Titles and scan only (23 files):** `clean-swap`, `cloud-sync`, `deep-clean-queue`, `direct-drive`, `download-quality`, `gateway.test`, `gpu-sharing`, `mac-signature`, `matroska-index`, `matroska-subtitles`, `media-cache`, `media-safety`, `playback-state`, `rclone-rc-auth`, `remote-host`, `remux-stream`, `sharing-subtitles`, `units.test`, `url-pipe`, `web-share-append-slicer`, `web-share-connect`, `web-share-playback`, `windows-nvdec`. Most are safety, sync or playback tests that default to KEEP.
- **Partly read:** the files marked `part`. The largest unread parts are in `process-isolation`, `web-share-hls`, `web-share-security`, `web-share-host` and `tv-app`.
- **Not opened:** the window-opening files. `server/test_sync.py` was run but only partly read.
- Windows behaviour was not tested at all.

## 10. Side effects of this audit

- Real network requests from the tests were blocked in the suite runs. I ran `local-library.cjs` at least once without the block, so a few requests went to IMDb and TMDB. Nothing contacted a TV, cloud drive or deployed server.
- I copied the Mac FFmpeg binaries from the main checkout to scratch and exported its `server/` folder at a84e0aa. The main checkout was only read.
- Left in this worktree, all ignored by git: `node_modules`, `dist` and small test output files.
- Raw results are in `scratchpad/tests-opus/`.
