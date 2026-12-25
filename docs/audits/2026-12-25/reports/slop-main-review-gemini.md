# Adversarial Review of `slop-main-opus.md` (against commit `a84e0aa`)

**Reviewed report:** `slop-main-opus.md` (audited against `c2365f7`)  
**Verified against:** `a84e0aa` ("Rename audio and subtitle tracks from the player")  
**Unpatched baseline copy:** `<scratch>/lumex-baseline-a84e0aa`  
**Patched scratch copy:** `<scratch>/lumex-scratch-gemini`  
**Verified low-risk patch:** `slop-main.patch` (`50 files changed, +169 / -916` lines; net `-747` total, **`-656` production lines**, `-91` test lines)  
**Worktree status:** untouched (review only; no commits, no pushes, no windows opened, no Windows C++ compiled).

---

## Executive Summary & Confirmed Totals

| Category | Opus Estimate | Reviewed Total (Production Lines) | Notes |
| --- | ---: | ---: | --- |
| **Low risk** | ~1,460 | **~1,015** | **656 net production lines** verified & compiled in `slop-main.patch`; ~222 Windows-native (Groups 4, 20-Win) need a Windows build; ~137 remaining low-risk (Groups 15, 17 test migration, 23). |
| **Medium risk** | ~2,290 | **~1,333** | Excludes Group 1 (`OWNER DECISION`, ~590 lines) and Group 8 (bug decision, ~20 lines). |
| **High risk** | ~230 | **0** | Groups 33 and 34 **REJECTED** (high regression risk on untrusted parsers / hot playback path without clear complexity win). |
| **Total confirmed/partly removable** | ~3,980 | **~2,348** | Excludes Group 1 (`OWNER DECISION`, ~590) and Group 8 (~20). |

### Key catches from adversarial verification & scratch-copy testing
1. **Group 2 (Picture adjustments) has a live macOS keybinding trap:** `app/native/mac/main.m:2237` enables `input-default-bindings=yes` and `main.m:2193–2196` forwards unhandled keystrokes to mpv via `keypress`. Pressing `1`–`8` on macOS still mutates contrast/brightness/gamma/saturation in mpv; removing `applyPicture` / `setPicture` without also blocking `1`–`8` in `main.m` would let accidental keypresses stick across movies in the reused helper.
2. **Group 18 false positives & cascading dead code:** `LibraryPresence` (`setup-wizard.ts:318`) and `ChapterKind` (`skip-markers.ts:19`) ARE used inside their files (only their `export` keyword is unused). Conversely, deleting `knownTracks` (Group 5) and `setWebShareProfilingForTest` (Group 18) exposed two additional dead declarations via `tsc`: `private tracks` in `native-mac-player.ts` and `stopTicker()` in `web-share-profile.ts`.
3. **Group 12 (`-DryRun`) & Group 16 (`--fast`) are live user interfaces:** `deploy/windows/web-share/README.md:99` documents `-DryRun` in the production DNS runbook; `app/scripts/update.mjs` forwards CLI flags across OSes so `update-mac.mjs` must keep `--fast` for `npm run update -- --fast` parity.
4. **Group 21 isolated test loader catch:** switching `windows-hdr.ts` to `windowsPowerShell()` broke 2 tests in `app/tests/hdr-playback.cjs` (`vm.runInNewContext` custom `require` didn't resolve `./windows-tools`). Fixed in `slop-main.patch` (+2 lines in `hdr-playback.cjs`) and verified green.
5. **Group 30 (`hevc_nvenc` / `softwareEncoderFallback`) is NOT dead:** `usesNvdec()` and `hlsRateArgs()` are live production callers (`web-share-hls.ts:1058, 1347, 2315, 2556`), and `softwareEncoderFallback` is required by 5 headless tests to exercise Deep Clean on GPU-less Ubuntu CI runners.
6. **Group 17 missed production callers:** `normalizeCustomDomain` (`web-share.ts`), `isRfc1918Ipv4` (`web-share-mdns.ts`), `streamQuery` (`web-share-hls.ts`), and ~20 symbols in `media.ts` have real production importers.

---

## Side-by-Side Scratch Verification (Unpatched `a84e0aa` vs Patched `slop-main.patch`)

Both copies were cloned fresh from `a84e0aa` outside the worktree and initialized with `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund`.

- **macOS native player compilation:** **COMPILED** in both copies during `npm run build` (`buildMacPlayer()` compiled `app/native/mac/main.m` with `xcrun clang` against `/opt/homebrew` libmpv and produced/codesigned `assets/mac-native/Lumex Player.app/Contents/MacOS/Lumex Player`). In addition, `app/tests/native-mac-hud.m` and `app/tests/native-mac-stats.m` both compiled cleanly with `xcrun clang` against the patched `main.m` (not executed, no window opened).
- **Windows native C++:** **NOT compiled** here (macOS host); therefore **zero files under `app/native/windows/` are modified in `slop-main.patch`**.
- **`resources-bin/ffmpeg`:** **MISSING** (`app/resources-bin/` is empty in both copies; `/opt/homebrew/bin/ffmpeg` is on PATH). Exact skip counts are reported below.

| Suite / Check | Unpatched (`a84e0aa`) | Patched (`slop-main.patch`) | Delta / Notes |
| --- | --- | --- | --- |
| `npm run typecheck` | **PASS** | **PASS** | Identical. |
| `npm run build` (incl. headless `buildMacPlayer()`) | **PASS** (`arm64 Lumex Player` compiled) | **PASS** (`arm64 Lumex Player` compiled) | Mac native changes (`main.m`, `cinema-controls.h`) compiled cleanly. |
| `npm run test:headless:built` | 277 pass / 0 fail / 0 skipped | 277 pass / 0 fail / 0 skipped | Identical. |
| `npm run test:safety:built` | 672 pass / 1 fail / 16 skipped | 670 pass / 1 fail / 16 skipped | Same 1 pre-existing fail (`movie-copies.cjs:76` Homebrew FFmpeg `mov_text` cue end-time mismatch; `platform-verification.md` notes pinned FFmpeg is required). Same 16 skips. `-2` tests = removed `WebShareViewerLists` unit tests in `web-share-viewer.cjs`. |
| `npm run test:sharing:built` (app) | 501 pass / 0 fail / 3 skipped | 499 pass / 0 fail / 3 skipped | Same 3 skips (no `resources-bin/ffmpeg` / Windows-only). `-2` tests = removed `WebShareViewerLists` tests in `web-share-viewer.cjs`. |
| `npm run test:sharing:built` (gateway) | 60 pass / 0 fail / 0 skipped | 60 pass / 0 fail / 0 skipped | Identical. |
| `npm run test:player` | 122 pass / 0 fail / 2 skipped | 122 pass / 0 fail / 2 skipped | Same 2 Windows-only skips. |
| `npm run test:sync` | 95 pass / 0 fail / 0 skipped | 95 pass / 0 fail / 0 skipped | Identical. |
| `npm run test:track-labels` *(bonus)* | **PASS** | **PASS** | Identical. |
| `validate-offline.mjs` *(bonus, real Caddy)* | 6 pass / 0 fail / 0 skipped | 6 pass / 0 fail / 0 skipped | Identical. |

### Patch Scope Audit (`slop-main.patch`: 50 files, `+169 / -916`, net `-747`)

- **Confirmed excluded:**
  - **Group 1 (Web Share transfer administrator — OWNER DECISION):** zero changes to `web-share-transfer-admin.ts`, `web-share.ts` transfer-admin exports (`parseUploadUrlRequest`, `sanitizeTransfers` kept untouched), transfer routes, or `canUpload` scrub.
  - **All REJECTED groups & sub-parts:** Groups 10, 14, 30, 33, 34; `-DryRun` (Group 12); `--fast` & `electron-fuses.cjs` (Group 16); `WEB_SHARE_BROWSER_DEFAULTS` & `BrowserPlaybackAdmission`/`acquire`/`meters()` (Group 18); Linux CI branches & `tagline` (Group 22); `InitCommonControlsEx` (Group 20); DLNA `/res` URLs (Group 31).
  - **All Windows C++ code (`app/native/windows/*`):** excluded because it cannot be compiled on macOS.
- **Explanation of inserted lines (`+141` production, `+28` tests):**
  - `app/src/main/index.ts` (`+43 / -109`): 41 inserted lines are pure **de-indentation** of `saveWindowState`, `protectWindowsStartupPaths`, `createTray`, `initAutoUpdater`, `loadFile`, and `startBrowserShareInBackground` after removing the `if (!SMOKE_SCREENSHOT_PATH)` wrappers; the other **2 lines are the Bug 1 fix** (`showMainWindow();` in both `Check for Updates...` handlers).
  - `app/scripts/copy-renderer.mjs` (`+23 / -29`): **100% de-indentation** of the existing copy calls after removing the 3 `if (existsSync(...))` guards around required source folders (`src/renderer`, `src/web-share`, `src/web-share/app-ui`), plus dropping unused `existsSync` from the `node:fs` import. (Note: if a required source folder is ever missing, the build now fails immediately instead of silently producing an empty build, matching Opus Group 16.)
  - `app/src/main/web-share-host.ts` (`+28` total across Groups 6, 17, 22, 24): 27 lines from simplifying `buildViewerCatalog` after removing dead `history ?` ternary/spread branches, plus 1 import line moving `isRfc1918Ipv4` directly to `./lan-network`.
  - `app/src/main/web-share-viewer.ts` (`+17 / -46`): simplified signatures/comments and `LIST_PERMISSION` map after removing the `lists?: WebShareViewerLists` / `profile?` branch.
  - `app/native/mac/main.m` (`+8 / -115`): 4 lines moving the misplaced `setSubtitleYellow` comment, 1 line removing a trailing comma in `currentWindowStateDictionary`, and **3 lines fixing the duplicate `sub-hdr-peak` command** in `setSubBrightness`.
  - Remaining `+22` production lines across 19 files: comment relocations (`update-win.mjs` +6, `web-share-hls.ts` +5, `cloud-sync.ts` +1, `web-share-viewer-policy.ts` +1, `media-provenance.mjs` +1, `cinema-controls.h` +1, `Emergency-Shutdown.ps1` +1), Group 21 helper import/call replacements (`discover.ts`, `dlna.ts`, `config.ts`, `jobs.ts`, `rclone/stream-server.ts`, `recommendations.ts`, `transfer-process.ts`, `windows-hdr.ts`, `windows-profile.ts`), `sandbox.ts` de-indentation (+3), and dropping unused `export` keywords (`setup-wizard.ts`, `skip-markers.ts`).
  - Test edits (`+28 / -119`): updating `web-share-viewer.cjs`, `web-share-integration.mjs`, `web-share-browser.types.ts` (Group 6), `playback-library-window.cjs`, `windows-security.cjs` (Group 19), and adding `./windows-tools` resolution to `hdr-playback.cjs` (+2, Group 21).
- **Bug fixes included in `slop-main.patch` (listed separately from pure removals):**
  1. **Real Bug 1 (`app/src/main/index.ts:628, 681`):** Removing `SMOKE_SCREENSHOT_PATH` restores unconditional `showMainWindow()` in both **Check for Updates…** menu handlers.
  2. **Real Bug 5 (`app/scripts/build-store.ps1:19–28`):** Removing the unused `mpv v0.42.0` download prevents spurious `npm run dist:store` failures.
  3. **Group 20 macOS duplicate-command fix (`app/native/mac/main.m:1628–1635`):** `setSubBrightness` previously sent `set sub-hdr-peak` twice (once via `[self command:...]` inside a bare block and again via `mpv_command_async`); now sends `sub-hdr-peak` and `image-subs-hdr-peak` once each via `mpv_command_async`.

---

## Group-by-Group Review (Groups 1–34)

### Group 1 — Web Share transfer administrator ("unreachable in v1")
- **Verdict:** **OWNER DECISION** *(excluded from confirmed removable totals per `docs/plans/web-share.md`: "Transfer code stays dormant. The transfer views and handlers remain behind an administrator permission that no session can get.")*
- **Corrected line count:** ~590 production lines (0 counted in totals; excluded from `slop-main.patch`).
- **Exact `a84e0aa` locations (if owner ever decides to drop):**
  - `app/src/main/web-share-transfer-admin.ts` (334 lines)
  - `app/src/main/web-share.ts`: lines 63, 83, 160–170, 434–436, 448, 479, 704–705, 725–739, 1275–1290, 1380–1388, 1407–1419, 1879–1890 (`setWebShareDeviceUpload`)
  - `app/src/main/web-share-host.ts`: lines 1466–1596, 1625–1627, 1758–1760
  - `app/src/main/web-share-pairing.ts`: lines 95–96, 416, 593, 622, 626–632, 642 (**MUST KEEP** legacy `canUpload` scrub on load at lines 53, 253–275)
  - `app/src/main/web-share-viewer-policy.ts`: lines 37–44 (`webShareRoleFor`, `isWebShareAdminAvailable`)
  - `app/src/shared/web-share-browser.ts`: lines 12–24; `app/src/shared/web-share-protocol.ts`: lines 45, 49–51, 104, 406–436, 445
- **Tests that change:** `app/tests/web-share-upload.cjs`, `app/tests/web-share-viewer.cjs:23, 309–315`, `app/tests/web-share-browser.cjs:14–19`, `app/tests/web-share-browser.types.ts`.
- **What could break on each OS / peer:** Removing `canUpload` scrub on load would leave legacy `canUpload: true` grants in existing Windows/macOS trust files. Removing transfer routes must keep returning plain 403/404 for older clients. Browser UI (`app/src/web-share/app-ui/app.js`, `bridge.js`, `assets/api.js`) also references `canUpload` (other audit scope).
- **Risk:** Medium (security-sensitive authorization boundary; explicitly kept dormant by owner policy).

### Group 2 — Picture adjustments (brightness, contrast, gamma, saturation)
- **Verdict:** **PARTLY** *(HUD popups/sliders/buttons/IPC/persistence are dead on both platforms, **BUT on macOS mpv's `1`–`8` default equalizer keys are STILL REACHABLE** via `main.m:2237` `input-default-bindings=yes` + `main.m:2194` `keypress` forwarding! Do NOT remove `applyPicture` / `setPicture` / observer on macOS without also blocking keys `1`–`8` in `main.m`'s key monitor.)*
- **Corrected line count:** ~315 production lines (net, after adding a ~3-line guard in `main.m` ignoring `"1"`–`"8"`).
- **Reachability & saved data audit:**
  - **Windows:** 100% unreachable (`lumex-player.cpp:2522` sets `input-default-bindings=no`, `shortcuts[]` lines 163–175 have no equalizer keys, `player-hud.h:1375` sets `picBtnRect = {}`, `video-debug-options.ts` does not allow equalizer keys).
  - **macOS:** HUD popover (`showPicturePopover:`) is 100% unreachable, **but keys `1`–`8` still reach mpv**, mutate the equalizer, persist via `player.ts:899–906`, and rely on `applyPicture(NEUTRAL_PICTURE)` on the next play to reset a reused helper. Blocking `"1"`–`"8"` in `main.m:2140` closes that last path.
  - **Saved user data:** `picture` is NOT synced (`cloud-sync.ts`, `sync-engine.ts`, `server/app.py` never reference `picture`). In local `movie-playback-settings.json`, `validMovieSettings()` (`movie-playback-settings.ts:116–139`) copies only known validated fields into a fresh object, so existing saved `picture` fields are harmlessly ignored on read and dropped on next save without error.
- **Exact `a84e0aa` locations safe to delete (once `main.m` blocks `1`–`8`):**
  - `app/native/windows/player-hud.h`: lines 317, 336, 660–667, 990–996, 1028, 1165, 1262–1267, 1292, 1305, 1374–1375, 1461–1462, 1512–1527, 1804–1820 (`drawPictureIcon`), `centred` branch of `drawSlider` (1858, 1878, 1896–1904), 2291–2295, 2335, 2533–2568, 2689–2696, 2733, 2766–2769, 2797–2804, 2922, 2927–2929, 2947, 3014–3017
  - `app/native/windows/lumex-player.cpp`: lines 1855–1858, 2496–2502, 2552–2554
  - `app/native/mac/native-hud.h`: lines 225–226, 1406–1482 (`showPicturePopover:`, `updatePictureLabels`, `pictureSlider:`, `resetPicture:`)
  - `app/native/mac/main.m`: lines 34–38, 237, 285–286, 668, 1538–1554 (`setPicture`), 1913–1921, 2293–2294, 2722–2724 — **PLUS add a guard in `main.m:2140` ignoring `"1"`–`"8"`**
  - `app/src/main/player.ts`: lines 89–90, 327–332, 355–374, 412, 645–646, 770, 782, 888–891, 899–907
  - `app/src/main/playback-ipc.ts`: lines 5, 102–105, 192–194
  - `app/src/main/video-picture.ts`: lines 5–25 (KEEP `HIGH_QUALITY_OPTIONS`, `readHighQualityVideo`, `saveHighQualityVideo`)
  - `app/src/main/movie-playback-settings.ts`: lines 8, 63–64, 133–134
  - `app/src/main/native-mac-player.ts`: lines 11, 128–131, 295, 1045–1047
- **Tests that change:** `app/tests/movie-playback-settings.cjs:29–35` (replace `picture` round-trip assertions with a check that legacy `picture` fields are harmlessly ignored).
- **What could break on each OS:** macOS: if `1`–`8` aren't blocked, accidental keypresses leave shifted brightness/contrast across movies in the reused helper; requires user-run `npm run test:mac-player`. Windows: needs native C++ rebuild (`lumex-player.cpp` / `player-hud.h`) and visual check of bottom HUD bar/popups.
- **Risk:** Medium (native code on both platforms; excluded from `slop-main.patch`).

### Group 3 — macOS player's standalone "Prototype" mode and self-test
- **Verdict:** **PARTLY** *(Self-test & nil `self.window` paths are genuinely dead, plus `PlaybackWindow` and `PlaybackInput` in `playback-window.h`, **BUT** several live parts of `Prototype` MUST STAY: the class name `Prototype` (subclassed by `tests/native-mac-hud.m` & `tests/native-mac-stats.m`), `--snapshot` + `colorfulFrames`/`moving`/`captured`/`frameQueryPending`/`snapshotPending` (used by `tests/native-mac-integration.cjs`), `fullscreenTransition` (live in `setFullscreen` RPC & `native-hud.h`), `videoReady` (live in startup hold), `pause:` (called by `NativeHUD`), and `windowedFrameForScreen:` (called at `main.m:2620`).)*
- **Corrected line count:** ~275 production lines.
- **Exact `a84e0aa` locations safe to delete:**
  - `app/native/mac/main.m`:
    - `NSWindowDelegate, PlaybackInput` conformances at line 132 (keep `NSApplicationDelegate` and class name `Prototype`)
    - Dead properties: `failureCode` (133, 1077, 1723, 1856, 2810), `window` / `surface` (never assigned), `testing`, `results`, `reportPath`, `phase`, `testReady`, `checkpointFrames`, `pausePosition`, `started`, `enteredFullscreen`, `leftFullscreen`, `audioReady`, `desiredFullscreen` (only read by dead `applyFullscreen`)
    - Dead helpers & menus: `testPointerAt:` / `testPlayPoint` / `openFile:` / `windowDidChangeScreen:` / `applyFullscreen` (1962–1988, 2022–2025; keep `pause:`, `windowedFrameForScreen:`, `updateVideoAspect:`), `fullscreen:` (only called by Prototype menu & self-test), `--self-test`/`--report`/`--title`/`--start`/`--url`/`sdr-fixture` parsing (2053–2067; keep `--snapshot`, `--ipc-socket`, `--resources`), Prototype menu branch (2085–2097), `else if (!self.hosted)` (2307), `application:openFile:` (2364–2368), all `NSWindowDelegate` methods (2370–2394, 2936–2938 — `self` is never assigned as a window delegate), nil `self.window` touches (709, 1148, 1197, 2960–2963), self-test state machine (2854–2935)
    - Keep `tests/native-mac-hud.m` & `tests/native-mac-stats.m` working when `self.hosted` is default `NO`.
  - `app/native/mac/playback-window.h`:
    - `PlaybackWindow` (97–102), `PlaybackInput` (104–107), and `VideoView`'s view/input/tracking/drag methods (110–113, 123–193) — `self.video` is never added to a view hierarchy; replace with plain snapshot-state fields on `Prototype` or a tiny `NSObject`.
- **Tests that change:** None if `Prototype` class name, `--snapshot`, and `colorfulFrames`/`captured` are preserved.
- **What could break on each OS:** macOS only. Removing `fullscreenTransition`, `videoReady`, `pause:`, or `windowedFrameForScreen:` would break fullscreen exit, startup hold, or play/pause button. Requires user-run `npm run test:mac-player`.
- **Risk:** Medium (excluded from `slop-main.patch`).

### Group 4 — Windows leftovers from the external `mpv.exe` player
- **Verdict:** **CONFIRMED**
- **Corrected line count:** ~195 production lines.
- **Exact `a84e0aa` locations safe to delete:**
  - `app/native/windows/mpv-stream.cpp`: window hook / aspect-ratio locking / `applyWindowIcon` / `installWindowHook` (~lines 60–192), `LUMEX_GPU_OVERLAY` / `user-data/lumex-client-window` observer/setter & event loop (~lines 283–340). **Keep** `SetCurrentProcessExplicitAppUserModelID`, stream callbacks, and a plain wait-until-shutdown loop.
  - `app/native/windows/media-sandbox.cpp`: `controls` / `hasControls` Lua staging (`lumex-controls.lua`) at lines 513–514, 523+, and 707. **Keep** `--player-stream` mode unless `app/tests/process-isolation.cjs:286` is also migrated to `--native-player-stream`.
- **Tests that change:** None if `--player-stream` is kept (`tests/process-isolation.cjs:286` passes an empty controls path `""`).
- **What could break on each OS:** Windows only. Cannot be compiled on macOS, so **excluded from `slop-main.patch`**. Needs Windows build (`npm run build:win-sandbox`, `npm run test:win-sandbox`) and a short Windows playback check.
- **Risk:** Low (once built and verified on Windows).

### Group 5 — macOS helper calls and status fields nobody uses
- **Verdict:** **CONFIRMED** *(applied & compiled in `slop-main.patch`, plus cascading dead `private tracks` caught by `tsc`)*
- **Corrected line count:** **151 net production lines removed** (`-109` in `main.m`, `-42` in `native-mac-player.ts`).
- **Exact `a84e0aa` locations deleted (in patch):**
  - `app/native/mac/main.m`: unused window-state keys `nativeWindowButtons`, `nativeToolbar`, `x`, `y`, `width`, `height`, `screenX`, `screenY`, `screenWidth`, `screenHeight` (lines 730–754; kept `boundsX/Y/Width/Height` and all keys checked by `native-mac-integration.cjs`), and 7 unused RPC handlers `setVolume`, `setMute`, `toggleMute`, `seekRelative`, `setCursorHidden`, `minimize`, `moveWindow` (lines 1480–1536, 1649–1686).
  - `app/src/main/native-mac-player.ts`: `toggle-stats` event handling (lines 102, 160, 427, 761–762), 7 wrapper methods (lines 1013–1027, 1055–1070), `knownTracks` getter (line 1170), and cascading write-only `private tracks` field (lines 527–528, 813, 1135).
- **Tests that change:** None (`test:player`, `native-mac-hud.m`, `native-mac-stats.m`, and `buildMacPlayer()` all pass/compile cleanly).
- **What could break on each OS:** macOS only. Worth running user-run `npm run test:mac-player` before shipping; `setFullscreen` and `getWindowState` were preserved.
- **Risk:** Low.

### Group 6 — Per-profile viewer lists
- **Verdict:** **CONFIRMED** *(applied & verified in `slop-main.patch`)*
- **Corrected line count:** **221 net production lines removed** (`-147` `web-share-viewer-lists.ts`, `-38` `web-share-host.ts`, `-29` `web-share-viewer.ts`, `-7` `web-share-browser.ts`; plus `-92` test lines).
- **Exact `a84e0aa` locations deleted (in patch):**
  - Delete `app/src/main/web-share-viewer-lists.ts` (whole file, 147 lines)
  - `app/src/main/web-share-host.ts`: import at line 95, `getWebShareViewerListsPath`, `writeViewerListsFile`, `createWebShareViewerLists` (lines 1089–1118)
  - `app/src/main/web-share-viewer.ts`: import at line 26, optional `profile` param in `projectBrowserLibrary` (106–127), `lists` option/field/branches in `WebShareViewerService` (225, 236–247, 275–281, 336–348)
  - `app/src/shared/web-share-browser.ts`: `BrowserProfile` interface (lines 27–32)
  - *(Also drops `lists?` automatically from `web-share-viewer-server.ts` which extends `WebShareViewerServiceOptions`.)*
- **Tests that change:** `app/tests/web-share-viewer.cjs` (-2 tests for `WebShareViewerLists`), `app/tests/web-share-integration.mjs` (switch `lists: new WebShareViewerLists()` to `setFavorite`/`setWatchlist` matching production), `app/tests/web-share-browser.types.ts` (remove `BrowserProfile` assertion).
- **What could break on each OS:** None (`docs/plans/web-share.md` commits to one shared profile; `WEB_SHARE_PROFILE_ID = "shared"` and gateway profile-id validation stay intact).
- **Risk:** Low.

### Group 7 — `FragmentFilter`
- **Verdict:** **CONFIRMED** *(applied & verified in `slop-main.patch`)*
- **Corrected line count:** **52 net production lines removed** (`-51` in `web-share-hls-fmp4.ts` incl. unused `Transform`/`TransformCallback` imports, `-1` in `web-share-hls.ts`).
- **Exact `a84e0aa` locations deleted (in patch):** `app/src/main/web-share-hls-fmp4.ts:2, 90–143`; `app/src/main/web-share-hls.ts:158`.
- **Tests that change:** None.
- **What could break on each OS:** Nothing; zero callers anywhere in the repository.
- **Risk:** Low.

### Group 8 — Remote prefetch request that is always refused
- **Verdict:** **PARTLY / BUG DECISION** *(see Real Bug 2; do not count in removable totals until owner chooses whether to delete the broken `POST /api/prefetch` calls or wire `/api/prefetch` through Caddy + gateway + viewer policy. Keep `/api/movie/:id` warm-up at `remote-host.ts:1680–1682` which works!)*
- **Corrected line count:** ~20 lines if deleted (0 counted).
- **Exact `a84e0aa` locations (if deleting instead of fixing):** `app/src/main/remote-host.ts:1679, 1685–1691, 3099–3100`; `app/src/main/ipc/playback.ts:456, 463` (keep `prefetchRemoteMovie` at 424 for `/api/movie/:id` warm-up on `"page"`).
- **Tests that change:** `app/tests/remote-host.cjs:144, 349–351, 665–680`.
- **What could break on each OS:** Deleting stops dead 404 requests from desktop remote-host browsing (no behavioral regression vs today); fixing requires updating Caddy + gateway + host viewer policy + `web-share-viewer-server.ts`.
- **Risk:** Medium (product decision: fix vs delete).

### Group 9 — `mock-gateway.mjs` re-implements the repo's own gateway
- **Verdict:** **PARTLY** *(Drift is 100% real, and Opus's counterargument that the mock avoids gateway npm dependencies is **FALSE** — `gateway/package.json` has zero dependencies. HOWEVER, `validate-offline.mjs` directly inspects `gateway.receivedRequests` to assert Caddy header-stripping & edge-blocking counts at lines 486–645, and pairs with `mock-host-backend.mjs` which expects the mock's legacy header names rather than real HMAC proofs.)*
- **Corrected line count:** ~220 net lines removable (deleting 316-line `mock-gateway.mjs` minus ~95 lines for a thin request-recording tap around `startGateway()` + updating `mock-host-backend.mjs` or swapping to `listenViewer`).
- **Exact `a84e0aa` locations:** `deploy/windows/web-share/validation/mock-gateway.mjs` (316 lines), `deploy/windows/web-share/validation/validate-offline.mjs` (23, 457–474, 486–645, 700–865), `deploy/windows/web-share/validation/mock-host-backend.mjs`, `deploy/windows/web-share/README.md:62`.
- **Coverage change if replaced with real gateway:**
  - **Gained:** exercises real Caddy against real gateway `/health` & `/revoke-all` on management port 47103 (instead of fictitious `/healthz` and `/_internal/revoke-all` on 47101), real `Origin` checks, real Argon2 login/CSRF challenge, real `gateway/src/routes.mjs` allowlist, and real HMAC proof headers (`X-Lumex-Gateway-*`).
  - **Must preserve:** wrap the real gateway's `publicServer` request listener (or a tiny transparent loopback tap) to keep the `receivedRequests` header-stripping & edge-blocking assertions (Suite 3 steps 6 & 7).
- **Tests that change:** `deploy/windows/web-share/validation/validate-offline.mjs` (runs with real Caddy).
- **What could break on each OS:** Offline validation suite only (`npm run test:web-share`). No runtime app/gateway impact.
- **Risk:** Medium.

### Group 10 — Settings in `service-layout.json` that no script reads
- **Verdict:** **REJECTED**
- **Corrected line count:** 0 (keep `service-layout.json` intact).
- **Why rejected:** `deploy/windows/web-share/README.md:52` defines `service-layout.json` as the declarative contract for ports, restricted SIDs, ACL layout, DNS policy, and firewall rules, and `validate-offline.mjs:158–183` machine-checks those security invariants. Deleting `sidType`, `proxied`, `publishAAAA`, `allowedReaders`, `explicitlyExcluded`, `defaultStartType`, `defaultEnabled`, etc. would weaken regression checks for zero runtime gain. *(Better improvement: wire `Check-Health.ps1:121` to use `$layout.ports.managementLoopback` instead of hardcoding `47103`.)*
- **Risk:** N/A (rejected).

### Group 11 — Update manifest "merge" with one input
- **Verdict:** **PARTLY**
- **Corrected line count:** ~35 production lines.
- **Exact `a84e0aa` locations safe to delete:** `app/scripts/prepare-release-assets.mjs`: `formatYamlScalar` & `formatUpdateManifest` (lines 85–112), and replace lines 192–196 (`const mergedMac = arm64Manifest; ... writeFileSync(...)`) with copying `latest-mac.yml` from `macArm64Dir` into `outDir` (like `latest.yml` in `winAssets`), then verifying it once. **Keep** `parseUpdateManifest` and `verifyManifestAgainstDir` (still verify both `latest.yml` and `latest-mac.yml` hashes/sizes!).
- **Tests that change:** `app/tests/release-assets.cjs` (keeps passing as-is).
- **What could break on each OS:** GitHub Release workflow (`.github/workflows/release.yml:284`). Copying the untouched `electron-builder`-generated `latest-mac.yml` is strictly safer than re-serializing with a hand-rolled YAML writer. Intel macOS is explicitly unsupported (`platform-verification.md`, `tests/release-assets.cjs:96`).
- **Risk:** Medium (release pipeline).

### Group 12 — DNS and gateway updater extras
- **Verdict:** **PARTLY**
- **Corrected line count:** ~18 lines (DNS mock switches only; **REJECT** removing `-DryRun`; step 2b pending host check).
- **Details:**
  - **REJECT removing `-DryRun`:** `deploy/windows/web-share/README.md:99` explicitly documents `.\deploy\windows\web-share\scripts\Update-CloudflareDns.ps1 -Action Update -CreateIfMissing -DryRun` in the production runbook.
  - **CONFIRMED removable (~18 lines):** `-AllowNonPublicIp`, `-ApiBaseUrl`, `$isMock` in `deploy/windows/web-share/scripts/Update-CloudflareDns.ps1` (lines 53–59, 107–112, 211–221) — no loopback Cloudflare mock exists in the repo.
  - **HOLD (owner check):** `app/scripts/update-gateway.ps1` step 2b (lines 95–111, WinSW `roll-by-size-time` migration, 17 lines) is idempotent; drop only once the owner confirms every installed Windows host is already on `roll-by-size`.
- **Tests that change:** None.
- **What could break on each OS:** Windows hosting deploy scripts only.
- **Risk:** Medium.

### Group 13 — Store build downloads mpv and never uses it
- **Verdict:** **CONFIRMED** *(applied in `slop-main.patch`; also Real Bug 5)*
- **Corrected line count:** **11 lines removed** (in patch).
- **Exact `a84e0aa` locations deleted (in patch):** `app/scripts/build-store.ps1:19–29` (`$archive`, `$mpvUrl`, `curl.exe`, SHA-256 check, `Expand-Archive` into unused `$mpv`).
- **Tests that change:** None.
- **What could break on each OS:** Windows Store MSIX packaging (`npm run dist:store`) only; removes a live external-download failure hazard.
- **Risk:** Low.

### Group 14 — Benchmarks nothing mentions
- **Verdict:** **REJECTED**
- **Corrected line count:** 0.
- **Why rejected:** `app/scripts/bench-web-share-hls.mjs` (214 lines) is a self-contained headless CPU profiler for the Web Share HLS pipeline (`--drive`, `--sandbox`), and `app/scripts/benchmark-similar.cjs` (60 lines) is an editorial TMDB similarity eval suite. Both are working developer tools; deleting them because they aren't linked in a doc is taste, not dead code.
- **Risk:** N/A (rejected).

### Group 15 — `media-provenance.mjs` accepts inputs only tests send
- **Verdict:** **PARTLY**
- **Corrected line count:** ~30 lines (optional low-risk cleanup; not included in `slop-main.patch`).
- **Details:**
  - **CONFIRMED test-only branches (~30 lines):** `normalizeLatestFfmpeg` (lines 596–621, string/array forms) and `normalizeLatestLibmpv` (lines 623–655, string/raw-release forms) in `app/scripts/media-provenance.mjs` are only called by `app/tests/media-provenance.cjs:195–226`; `checkUpstreamMediaVersions` always passes `select*` results.
  - **REJECT removing CLI flags (`--fail-on-outdated`, `--release-workflow`, `--repo-root`):** tiny (6 lines), clean CLI ergonomics.
- **Tests that change:** `app/tests/media-provenance.cjs:195–226` if normalizers are simplified.
- **What could break on each OS:** GitHub Actions `check-media-binaries.yml` and `release.yml` (Ubuntu).
- **Risk:** Low.

### Group 16 — Updater flags that do nothing, and small script leftovers
- **Verdict:** **PARTLY** *(confirmed pure-removal parts applied & verified in `slop-main.patch`)*
- **Corrected line count:** **8 net lines removed** (in patch; `electron-fuses.cjs` left untouched to avoid a non-removal behavior change on unsupported platforms).
- **Details:**
  - **REJECT removing `--fast` in `update-mac.mjs:30–32`:** `app/scripts/update.mjs` forwards CLI flags across OSes, so `--fast` provides cross-platform parity for `npm run update -- --fast`.
  - **KEEP `--skip-typecheck` in `update-win.mjs:31` & `update-mac.mjs:32` (or owner call):** documented legacy alias (1 string per allowlist).
  - **CONFIRMED & deleted in patch:**
    - Duplicate case-only `Programs\lumex\Lumex.exe` next to `Programs\Lumex\Lumex.exe` in `deploy/windows/web-share/scripts/Configure-AutoHost.ps1:76` and `app/scripts/start-browser-share.mjs:25` (-2 lines).
    - Pointless `if (existsSync(...))` guards around required source folders (`srcRenderer`, `srcWebShare`, `webShareAppUi`) in `app/scripts/copy-renderer.mjs:2, 13–42` (-6 net lines).
  - **Excluded from patch:** `mas`/default cases in `app/scripts/electron-fuses.cjs:30–37` (saves 1 line but changes default return to `throw`, so left out of the pure-removal patch).
- **Tests that change:** None.
- **What could break on each OS:** Windows (`Configure-AutoHost.ps1`, `start-browser-share.mjs`), macOS & Windows builds (`copy-renderer.mjs`).
- **Risk:** Low.

### Group 17 — Re-exports kept for tests
- **Verdict:** **PARTLY** *(Opus missed several production importers; zero-caller non-transfer-admin re-exports applied & verified in `slop-main.patch`)*
- **Corrected line count:** **~84 lines total** (**35 lines** with zero callers anywhere removed in `slop-main.patch`; ~49 more lines removable by migrating test imports in `web-share-*.cjs`, `windows-media-broker.cjs`, `gpu-encode.cjs`, `sharing-subtitles.cjs`, `discover-watchlist.cjs`).
- **Exact production-caller corrections (MUST STAY unless production callers are updated):**
  - `app/src/main/web-share.ts`: `normalizeCustomDomain` IS imported by `web-share-host.ts`! (`parseUploadUrlRequest` also kept untouched as part of Group 1 OWNER DECISION.)
  - `app/src/main/web-share-mdns.ts`: `isRfc1918Ipv4` WAS imported by `web-share-host.ts:93` (updated `web-share-host.ts` in patch to import from `./lan-network`; `tests/web-share-security.cjs:1061` still checks `web-share-mdns.isRfc1918Ipv4`).
  - `app/src/main/web-share-hls.ts`: `streamQuery` IS imported by `app/scripts/bench-web-share-hls.mjs`.
  - `app/src/main/media.ts`: ~20 of 31 re-exports ARE imported in production by `ipc/library.ts`, `ipc/playback.ts`, `jobs.ts`, `discover.ts`, `dlna.ts`, `player.ts`, `up-next.ts`, `web-share-host.ts`, `web-share-tmdb.ts`, `live-transcode.ts`. Only 7 (`ParsedTitle`, `ResolvedDisplay`, `episodeDisplayTitle`, `parseTitle`, `normalizeMovieTitle`, `lookupBestPoster`, `isProbeInflight`) had zero callers (deleted in patch).
- **Exact `a84e0aa` locations deleted in patch (zero callers anywhere):**
  - `app/src/main/web-share.ts`: `ByteRange`, `WEB_SHARE_CSP`, `sanitizeMovieInfo` (lines 67–81)
  - `app/src/main/web-share-hls.ts`: `BlockSlicerOptions`, `CuePoint`, `HlsRequest`, `HlsSegment`, `MasterVariant`, `SegmentPlanInput`, `StreamChoice`, `VariantKey`, `extractInitSegment`, `videoCodecString`, `SegmentArgsInput`, `SegmentTranscodeOptions`, `buildProbeArgs`, `WorkerLaunch` (lines 130–175; plus `FragmentFilter` in Group 7)
  - `app/src/main/web-share-host.ts`: `MAX_POSTER_BYTES`, `getWebSharePosterCacheDir` (lines 123–129)
  - `app/src/main/web-share-mdns.ts`: `parseIpv4Octets` (line 26)
  - `app/src/main/media.ts`: `ParsedTitle`, `ResolvedDisplay`, `episodeDisplayTitle`, `parseTitle`, `normalizeMovieTitle`, `lookupBestPoster`, `isProbeInflight` (lines 28–71)
- **Tests that change:** None for the 35 zero-caller lines in patch; migrating the remaining ~49 test-only re-exports requires updating `web-share-security.cjs`, `web-share-hls.cjs`, `web-share-host.cjs`, `web-share-app-ui.cjs`, `web-share-upload.cjs`, `windows-media-broker.cjs`, `gpu-encode.cjs`, `sharing-subtitles.cjs`, `discover-watchlist.cjs` (watching for `Module._load` / isolated-require mocks per `docs/plans/cleanup-roadmap.md`).
- **What could break on each OS:** None (pure TypeScript module graph).
- **Risk:** Low.

### Group 18 — Exports and members with no production use
- **Verdict:** **PARTLY** *(Every symbol verified individually; truly unused items applied & verified in `slop-main.patch`, plus cascading dead `stopTicker()` caught by `tsc`)*
- **Corrected line count:** **54 net production lines removed** (in patch).
- **Confirmed & deleted in patch (zero callers anywhere):**
  - `app/src/main/transfer-sync.ts:527–529`: `getTransferSyncDeviceInfo()`
  - `app/src/main/web-share-profile.ts:45–50, 93–98`: `setWebShareProfilingForTest()` + cascading dead `stopTicker()` (caught by `tsc`)
  - `app/src/main/web-share-host-cache.ts:95`: `limitBytes` getter
  - `app/src/main/dlna-proxy.ts:250–252`: `getPort()`
  - `app/src/main/web-share-pairing.ts:705–714`: `WebSharePairing.revokeAll()` (note `ipc/sharing.ts:246` calls `management.revokeAll()`, not pairing)
  - `app/src/main/recommendations.ts:21`: `WEIGHT_SEEN_NEUTRAL`
  - `app/src/main/setup-wizard.ts:318`: dropped unused `export` on `LibraryPresence` (**kept the interface**, used by `getSetupState` at line 329)
  - `app/src/main/skip-markers.ts:19`: dropped unused `export` on `ChapterKind` (**kept the type**, used internally at line 104)
  - `app/src/main/web-share-media-info.ts:248–249, 304, 330–334, 558`: `SubtitlePlan.unavailableReason` (written, never read)
  - `app/src/main/web-share-hls-session.ts:229–231, 241–243` & `app/src/main/web-share-hls.ts:872–873, 884–885`: unread telemetry fields `segmentIndex`, `totalSegments`, `isPrewarm` from `getTelemetry()`/`getClientTelemetry()` (kept `session.isPrewarm` getter which IS live)
  - `app/src/main/browser-share-lifecycle.ts:35, 49, 61, 72`: `QuitConfirmContent.heading` (written, never read by `index.ts:476–487`)
- **Rejected / Kept:**
  - `app/src/shared/web-share-browser.ts` (`WEB_SHARE_BROWSER_DEFAULTS` fields): **KEEP** — documented as the limits contract in `docs/plans/web-share.md` and pinned by `tests/web-share-browser.cjs` + `tests/web-share-browser.types.ts`.
  - `app/src/main/web-share-playback-admission.ts` (`acquire`, `PlaybackAdmissionError`, `meters()`): **KEEP** — `WebSharePlaybackAdmission implements BrowserPlaybackAdmission` (`web-share-browser.ts:119`), tested in `tests/web-share-playback.cjs`.
  - `web-share-playback-stream.ts` (`PlaybackWorkLimiter.run`/`size`), `matroska-subtitles.ts` (`MatroskaSubtitleBlockCache.size`/`bytes`), `qr-code.ts` (`forceMask`): **KEEP** — small test/diagnostic hooks actively asserted by `web-share-playback.cjs`, `matroska-subtitles.cjs`, `web-share-connect.cjs`.
- **Tests that change:** None for the patch subset.
- **What could break on each OS:** None (pure TypeScript).
- **Risk:** Low.

### Group 19 — `--smoke-screenshot` mode
- **Verdict:** **CONFIRMED** *(applied & verified in `slop-main.patch`; also fixes **Real Bug 1**)*
- **Corrected line count:** **68 net production lines removed** (`app/src/main/index.ts`, `+43 / -111` due to de-indenting blocks).
- **Exact `a84e0aa` locations deleted (in patch):** `app/src/main/index.ts`: `parseSmokeScreenshotArg` (119–132), `SMOKE_SCREENSHOT_PATH` (134), `setupSmokeScreenshot` (764–797), and all 15 `SMOKE_SCREENSHOT_PATH` conditionals (135, 139, 628, 681, 974, 978, 1053–1056, 1077, 1119, 1124, 1129, 1142, 1230, 1246, 1277, 1289, 1329) — restoring unconditional `showMainWindow()` in both "Check for Updates..." menu handlers (lines 628 and 681).
- **Tests that change:** `app/tests/playback-library-window.cjs:140–148` and `app/tests/windows-security.cjs:353` (both updated in patch and passing).
- **What could break on each OS:** Both Windows and macOS startup paths — verified via `test:player` and `test:safety`. Fixes Real Bug 1 on macOS and Windows.
- **Risk:** Low.

### Group 20 — Native members and helpers never read
- **Verdict:** **PARTLY** *(macOS item confirmed & fixed in `slop-main.patch` and compiled; Windows dead fields confirmed by source read but NOT in patch; **REJECT** removing `InitCommonControlsEx` without Windows verification)*
- **Corrected line count:** ~30 lines total (**3 lines** macOS in patch + ~27 lines Windows).
- **Exact `a84e0aa` locations:**
  - **macOS (in patch, -3 net lines, compiled cleanly):** `app/native/mac/main.m:1628–1635` — removed leftover bare block that sent `sub-hdr-peak` twice; now sends `sub-hdr-peak` and `image-subs-hdr-peak` once each via `mpv_command_async` with error checking.
  - **Windows (CONFIRMED by read, needs Windows build, NOT in patch, ~27 lines):**
    - `app/native/windows/lumex-player.cpp`: `lastTick` (365), `dragging` (369), `dragOffset` (371), `displayedSecond` (399, 1750), `status` (403, 1933), `renderSyncStartedAt` (441, 1047), unused `id` arg of `child` (~2391).
    - `app/native/windows/player-caption.h`: `controls` (17, 95).
    - `app/native/windows/player-hud.h`: `TrackItem::tooltip` (22, plus `lumex-player.cpp:1347` and `tests/windows-track-menu.cpp` aggregate initializers), `footerH = 0` (1469, 1472, 1477).
    - `app/native/windows/player-glass.h`: `easeOutBack` (33), `lerp` (38), `everPresented` (113).
  - **REJECTED (do NOT remove without Windows verification):** `InitCommonControlsEx` (`lumex-player.cpp:2342`). `player-hud.h` creates a Win32 `EDIT` control (`renameEdit`) for inline track renaming (`a84e0aa`), and ComCtl32 v6 visual styling/manifest behavior should not be risked for 2 lines.
- **Tests that change:** Removing `TrackItem::tooltip` requires updating `app/tests/windows-track-menu.cpp:32–49` and `lumex-player.cpp:1347`.
- **What could break on each OS:** macOS: `setSubBrightness` RPC (verified compiling `main.m` + `native-mac-stats.m`). Windows: cannot compile here; must build `LumexPlayer.exe` and `tests/windows-track-menu.cpp` on Windows.
- **Risk:** Low (macOS verified; Windows low once built on Windows).

### Group 21 — Exact copies of an existing helper
- **Verdict:** **CONFIRMED** *(applied & verified in `slop-main.patch`)*
- **Corrected line count:** **51 net production lines removed** (in patch; includes bonus duplicate `tmdbRecords` in `discover.ts`).
- **Exact `a84e0aa` locations consolidated (in patch):**
  - `app/src/main/discover.ts`: deleted duplicate `AsyncSemaphore` (lines 59–78) and duplicate `tmdbRecords` (lines 82–86); imported from `./async-semaphore` and `./tmdb-client` (-25 net lines).
  - `app/src/main/dlna.ts`: deleted `getEphemeralLoopbackPort` (lines 105–115) & unused `node:net` import; called `findFreePort()` from `./config` (-13 net lines).
  - `app/src/main/config.ts:466–478` (+ callers `rclone/stream-server.ts:288, 292` and `jobs.ts:803, 1335`): dropped unused `preferred` parameter/branch from `findFreePort` (-6 net lines).
  - `app/src/main/recommendations.ts:154–164`: delegated `normalizeComparableTitle` to `normalizeMovieTitle` from `./tmdb-client` (-7 net lines).
  - `app/src/main/transfer-process.ts:65–67`, `app/src/main/windows-hdr.ts:200`, `app/src/main/windows-profile.ts:150`: replaced hand-built PowerShell paths with `windowsPowerShell()` from `./windows-tools` (-4 net lines).
- **Tests that change:** `app/tests/hdr-playback.cjs:409, 454` — added `./windows-tools` resolution to the two `vm.runInNewContext` custom `require` loaders (+2 lines in patch; all 122 `test:player` tests pass).
- **What could break on each OS:** Windows PowerShell path (`windows-tools.ts` uses `path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")`, identical on Windows and cleaner on non-Windows unit tests).
- **Risk:** Low.

### Group 22 — Impossible branches
- **Verdict:** **PARTLY** *(truly impossible branches applied & verified in `slop-main.patch`; Linux CI & `tagline` parts rejected)*
- **Corrected line count:** **18 net production lines removed** (in patch).
- **Confirmed & deleted (in patch):**
  - `app/src/main/web-share-host.ts:701–745`: inside `buildViewerCatalog`, `if (history) return buildLibrary(hls);` already returns when `history` is truthy, making `history ? getProgress(...) : null`, `resumeSec`, `progress?.watched`, and `history ? buildContinueWatchingIds(entries) : []` dead (-15 net lines).
  - `app/src/main/sandbox.ts:60–75`: removed win32 branch inside `createShortSocketDir` (only called on macOS by `player.ts:385`, -3 net lines).
- **Rejected / Kept:**
  - `app/src/main/lan-mac.ts:57` (Linux ARP), `app/src/main/sandbox.ts:131–135` (Linux env vars), `app/src/main/tray.ts:65–67` (Linux tray resize): GitHub CI (`ci.yml`, `check-media-binaries.yml`, `release.yml`) runs on `ubuntu-latest` and `tests/lan-mac.cjs` explicitly tests Linux ARP parsing.
  - `tagline` across `web-share-protocol.ts`, `web-share-browser.ts`, `web-share-viewer.ts`, `web-share-sanitize.ts`: read by `tv/tizen/js/app.js:1153` and `app/src/web-share/app-ui/bridge.js:151` and asserted by `tests/web-share-app-ui.cjs:338` and `tests/web-share-viewer.cjs:400`.
- **Tests that change:** None for the patch subset.
- **What could break on each OS:** None (verified across `test:sharing` and `test:safety`).
- **Risk:** Low.

### Group 23 — One-time move of development data
- **Verdict:** **CONFIRMED** *(not applied in `slop-main.patch` — confirm no dev checkout is still unmigrated since 2026-12-05 before deleting)*
- **Corrected line count:** ~26 production lines.
- **Exact `a84e0aa` locations safe to delete:** `app/src/main/config.ts:135–156` (`migrateDevelopmentData`) and its call at line 169.
- **Tests that change:** None.
- **What could break on each OS:** Never runs in packaged builds (`electronApp?.isPackaged` bypasses it). Only affects an old source checkout not run since 2026-12-05.
- **Risk:** Low.

### Group 24 — Junk files and misplaced comments
- **Verdict:** **CONFIRMED** *(all non-Windows items applied & verified in `slop-main.patch`)*
- **Corrected line count:** **2 deleted junk files + ~15 net lines** (in patch; +1 comment in Windows `player-hud.h:1858` left for a Windows build).
- **Exact `a84e0aa` locations fixed/deleted:**
  - Deleted empty junk files: `app/tsc`, `app/lumex@2.0.12` (in patch).
  - Fixed misplaced/stale comments (in patch): `app/src/main/cloud-sync.ts:64–66`, `app/src/main/web-share-hls.ts:834–857`, `app/src/main/web-share-host.ts:1044–1049`, `app/src/main/web-share-viewer-policy.ts:367–387`, `app/scripts/update-win.mjs:59–88`, `app/scripts/media-provenance.mjs:573`, `app/native/mac/main.m:108–112, 1922–1929`, `app/native/mac/cinema-controls.h:2`, `deploy/windows/web-share/scripts/Emergency-Shutdown.ps1:61`, `app/src/main/web-share.ts:343, 1714`, `app/src/main/web-share-viewer.ts:2`.
  - Deferred to Windows build (NOT in patch): `app/native/windows/player-hud.h:1858`.
- **Tests that change:** None.
- **What could break on each OS:** Nothing.
- **Risk:** Low.

### Group 25 — Five copies of the upstream request in `remote-host.ts`
- **Verdict:** **PARTLY**
- **Corrected line count:** ~140 production lines (realistic net reduction after keeping stream-specific handling distinct).
- **Exact `a84e0aa` locations:** `app/src/main/remote-host.ts`: `startHeadWarmup` (~2396–2541), `startTailWarmup` (~2550–2634), `pipeUpstreamContinuation` (~2651–2735), plus the two live streaming request helpers (~2847–2949, ~2963–3063).
- **Assessment:** Genuine boilerplate duplication (URL/agent/headers/timeout/401-retry), but the 5 call sites differ materially in buffering vs piping, `Content-Range` parsing, abort teardown, and fallback behavior. Extract a narrow `openUpstreamRange` helper rather than merging all 5 response handlers.
- **Tests that change:** Cover with `tests/remote-host.cjs` and `tests/remote-host-status.cjs`.
- **What could break on each OS:** Remote-host playback & seeking on both Windows and macOS.
- **Risk:** Medium.

### Group 26 — Atomic JSON write (~10 versions)
- **Verdict:** **PARTLY**
- **Corrected line count:** ~45 production lines.
- **Exact `a84e0aa` locations:** `description-cache.ts:126–137`, `discover-cache.ts:148–163`, `deep-clean-queue.ts:184–191`, `index.ts:~282`, `playback-volume.ts:20–29`, `episode-titles.ts:43–50`, `setup-wizard.ts:120–124`, `subtitle-appearance.ts:60–63`, `video-picture.ts:54–60`, `movie-playback-settings.ts:276–281`, `remote-host.ts:693–698` -> consolidate onto `app/src/main/json-file.ts` (`writeJsonAtomic`) after adding optional `{ mode, indent }` parameters. **Keep** `jobs-clean-recovery.ts` and `sync-engine.ts:writeAtomic` separate.
- **Tests that change:** Check isolated-require tests (`movie-playback-settings.cjs`, `deep-clean-queue.cjs`, `setup-wizard.cjs`, `remote-host.cjs`, `discover-watchlist.cjs`) for `./json-file` resolution.
- **What could break on each OS:** Windows `renameSync` over AV-locked files and `0o600` private-file modes (`remote-host.ts`).
- **Risk:** Medium (user settings & cache persistence).

### Group 27 — Poster and artwork cache written twice
- **Verdict:** **CONFIRMED**
- **Corrected line count:** ~55 production lines.
- **Exact `a84e0aa` locations:** `app/src/main/web-share-host-posters.ts:22–114` and `app/src/main/web-share-tmdb.ts:56, 128–136, 210–220, 396–430`.
- **Tests that change:** `app/tests/web-share-host.cjs`.
- **What could break on each OS:** `realpath` confinement / Windows drive-letter casing on `/api/poster/:id` and `/api/art/:id/*`.
- **Risk:** Medium.

### Group 28 — Validators and semaphores repeated in Web Share
- **Verdict:** **PARTLY**
- **Corrected line count:** ~45 production lines.
- **Keep separate (REJECT merging):** `app/src/main/web-share-viewer-policy.ts` (`MOVIE_ID_RE`, `HLS_PATH_RE`, `ART_KIND_RE`, quality validation) is intentionally an independent security allowlist; also keep `PrioritySemaphore` (`web-share-hls.ts:352–403`) separate from `Semaphore` (`web-share-hls-workers.ts:26–72`).
- **Confirmed removable (~45 lines):** share `MOVIE_ID_RE` / `parseQuality` in `remote-host.ts:48, 59, 155–163` and `web-share-tmdb.ts:441` (importing from `web-share-sanitize.ts` / `web-share-hls-playlist.ts`), and reuse `cleanLabel` in `web-share-viewer.ts:99–104` (`TEXT_SAFE`).
- **Tests that change:** Check isolated loaders in `tests/remote-host.cjs` / `tests/web-share-viewer.cjs`.
- **What could break on each OS:** Browser/TV/remote-host URL validation if patterns diverge.
- **Risk:** Medium.

### Group 29 — Shims for incomplete test doubles
- **Verdict:** **PARTLY**
- **Corrected line count:** ~65 production lines (plus simpler direct calls).
- **Exact `a84e0aa` locations:** `app/src/main/rclone/reset.ts` (20 lines) + `rclone.ts:1`; `app/src/main/rclone/process.ts:13–32` (`safeRcloneEnv` fallback); `app/src/main/playback-range-cache.ts:74–76, 133–138, 1258–1266, 1360`; `app/src/main/playback-prefetch.ts:92–100`; ~51 `?.()` calls on static imports in `ipc/playback.ts` and `ipc/library.ts`; `typeof fn === "function"` checks in `ipc/cloud.ts:32`, `ipc/sharing.ts:74, 259`, `sharing-dashboard.ts:88`.
- **Tests that change:** Heavy test churn across 8–12 test files (`ipc-renderer-security.cjs`, `hdr-playback.cjs`, `deep-clean-queue.cjs`, `direct-stream.cjs`, `rclone-rc-auth.cjs`, `sharing-activity.cjs`, etc.) whose partial mocks must be completed first.
- **What could break on each OS:** Incomplete mocks fail tests until completed; no OS-specific runtime difference.
- **Risk:** Medium (test churn).

### Group 30 — NVENC in one process, and the software retry
- **Verdict:** **REJECTED**
- **Corrected line count:** 0.
- **Why rejected:**
  1. `usesNvdec()` (`web-share-hls-ffmpeg-args.ts:246`) and `hlsRateArgs()` (`web-share-hls-ffmpeg-args.ts:251`) ARE **live production code** called by `web-share-hls.ts:1058, 1347, 2315, 2556` (including for split GPU workers).
  2. `softwareEncoderFallback` (`remux.ts:53, 476, 496–500`) is required by `tests/process-isolation.cjs:1002, 1127, 1158`, `tests/remux-stream.cjs:110`, and `tests/gpu-encode.cjs:142` to test Deep Clean on GPU-less Ubuntu CI runners.
  3. Single-process `hevc_nvenc` branches in `web-share-hls-ffmpeg-args.ts` and `live-transcode.ts` are asserted by `gpu-encode.cjs`, `dlna-security.cjs`, and `sharing-subtitles.cjs`. *(Only trivial note: `dlna-proxy.ts:1241` computes `args` before checking `if (gpuVideo)`.)*
- **Risk:** N/A (rejected).

### Group 31 — DLNA settings and old URL forms
- **Verdict:** **PARTLY**
- **Corrected line count:** ~45 production lines (`store-dlna-settings.ts` only; **REJECT** removing `/res` URL forms).
- **Details:**
  - **CONFIRMED (~45 lines):** `app/src/main/store-dlna-settings.ts` duplicates allowed/blocked device entry sanitization (lines 24–28 vs 166–170, 94–148 vs 201–246).
  - **REJECT removing `/res` URL forms in `dlna-access.ts:116–122`:** only 7 lines, protects Samsung/DLNA TVs that remember older `/res` URLs, and `tests/dlna-security.cjs` extensively tests `/res?path=...`.
- **Tests that change:** None if `store-dlna-settings.ts` behavior stays identical.
- **What could break on each OS:** DLNA TV approval/block persistence on Windows and macOS.
- **Risk:** Medium.

### Group 32 — Repeated rclone calls
- **Verdict:** **PARTLY**
- **Corrected line count:** ~75 production lines.
- **Exact `a84e0aa` locations:** `app/src/main/setup-wizard.ts:39–73` (`runRclone` duplicates `rclone/process.ts:runProcess`, ~35 lines) and `app/src/main/rclone/remote.ts` (`lsjson --stat` at lines 131–193, 434–456, 602–654, ~40 lines shareable via a discriminated union preserving "missing" vs "error" before deletes).
- **Tests that change:** Check `app/tests/setup-wizard.cjs`.
- **What could break on each OS:** Cloud delete safety if "missing" vs "transport error" is conflated; Windows `windowsHide: true` and sanitized env must be preserved.
- **Risk:** Medium (cloud delete path).

### Group 33 — Four Matroska readers (high risk)
- **Verdict:** **REJECTED**
- **Corrected line count:** 0.
- **Why rejected:** All four modules (`matroska.ts`, `matroska-index.ts`, `matroska-subtitles.ts`, `web-share-hls-matroska.ts`) parse untrusted binary media under different memory/I/O models (prefix buffer vs random-access Cues vs paged subtitle blocks with LRU cache vs streaming fMP4 block slicer). Merging them couples disparate bounds/OOM limits and risks regressions on adversarial MKVs without clearly reducing complexity.
- **Risk:** High (rejected).

### Group 34 — Three fill loops in the range cache (high risk)
- **Verdict:** **REJECTED**
- **Corrected line count:** 0.
- **Why rejected:** Opus itself rated confidence "low". The three fill loops in `app/src/main/playback-range-cache.ts` (lines 603–690, 782–926, 968–1080) encode distinct back-pressure, continuation-parking, cold-seek abort, and EOF invariants in the most timing-sensitive playback module. Leave untouched until the file is split per `docs/plans/cleanup-roadmap.md`.
- **Risk:** High (rejected).

---

## Real Bugs Verification

### Bug 1 — "Check for Updates…" can show nothing
- **Verdict:** **CONFIRMED** *(fixed by Group 19 in `slop-main.patch`)*
- **Location (`a84e0aa`):** `app/src/main/index.ts:628–630` (macOS App menu) and `app/src/main/index.ts:681–683` (Windows File menu).
- **Concrete failure scenario:** On macOS (closing the library window hides it) or Windows (minimized/hidden to tray), click **Lumex → Check for Updates…** or **File → Check for Updates…**. In packaged builds `SMOKE_SCREENSHOT_PATH` is always `null`, so `if (SMOKE_SCREENSHOT_PATH) { showMainWindow(); }` never runs. `updater.ts` sends status only to the library window via `lumex:update-state` with no native dialog fallback, so nothing appears.
- **Fix:** Call `showMainWindow()` unconditionally.
- **Must redeploy/release:** **Desktop app release (Windows + macOS)**.

### Bug 2 — Prefetching a movie from a remote host never works
- **Verdict:** **CONFIRMED**
- **Location (`a84e0aa`):** `app/src/main/remote-host.ts:1679, 1690` (`POST /api/prefetch`) vs `gateway/src/routes.mjs:18–36` (route absent), `deploy/windows/web-share/caddy/lumex-boundary.caddy` (route absent), and `app/src/main/web-share-viewer-policy.ts` (`tests/web-share-viewer.cjs:111` asserts `POST /api/prefetch` is denied).
- **Concrete failure scenario:** In desktop Remote Host mode, hover Play or open a remote movie page. `prefetchRemoteMovie()` sends `POST /api/prefetch` to the remote host's public HTTPS domain; Caddy/gateway rejects it with `404`, `.catch(() => undefined)` swallows it, and Play starts cold. (`tests/remote-host.cjs:349` masks this by returning `200` in its mock.) Note: `/api/movie/:id` warm-up at `remote-host.ts:1680–1682` DOES work and must stay.
- **Must redeploy/release:** **Desktop app release (Windows + macOS)** if deleted; **Caddy boundary (`update:gateway`) + Web Share gateway (`update:gateway`) + Host Desktop app release (Windows + macOS)** if wired through to work.

### Bug 3 — "Browser access is unavailable" page has a broken title (``)
- **Verdict:** **CONFIRMED**
- **Location (`a84e0aa`):** `deploy/windows/web-share/caddy/lumex-boundary.caddy:51` — verified raw bytes: `b'\t  <title>Lumex \xb7 Browser access unavailable</title>'` (single Latin-1 byte `0xB7`, invalid UTF-8 on a UTF-8 page).
- **Concrete failure scenario:** Stop `LumexWebShareGateway` (or `Lumex.exe`) and open `https://<host>/`. Caddy serves the 503 HTML page and the browser tab displays `Lumex  Browser access unavailable`.
- **Fix:** Replace raw `0xB7` with UTF-8 `·` (`0xC2 0xB7`) or `&middot;`.
- **Must redeploy/release:** **Windows hosting Caddy boundary config** (`npm run update:gateway` on the Windows host).

### Bug 4 — Garbled text (`â€¦`) in Transfers
- **Verdict:** **CONFIRMED**
- **Location (`a84e0aa`):** `app/src/main/jobs-external.ts:57` — verified raw bytes: `b'      tail = segs.length > 1 ? `/\xc3\xa2\xe2\x82\xac\xc2\xa6/${last}` : `/${last}`;'` (UTF-8 mojibake for `…`).
- **Concrete failure scenario:** Run an external `rclone copyurl` transfer for a URL with 2+ path segments; Transfers shows `host/â€¦/file` instead of `host/…/file`.
- **Fix:** Replace `â€¦` with `…` (`\u2026`).
- **Must redeploy/release:** **Desktop app release (Windows + macOS)**.

### Bug 5 — Windows Store build can fail for no reason
- **Verdict:** **CONFIRMED** *(fixed by Group 13 in `slop-main.patch`)*
- **Location (`a84e0aa`):** `app/scripts/build-store.ps1:19–28`.
- **Concrete failure scenario:** Run `npm run dist:store` on Windows when GitHub's `mpv-player/mpv` v0.42.0 archive URL fails, rate-limits, or changes hash; the build aborts even though `$mpv` is never packaged (lines 36–39 package `LumexPlayer.exe` and `resources-libmpv/libmpv-2.dll`).
- **Fix:** Delete lines 19–28 of `app/scripts/build-store.ps1`.
- **Must redeploy/release:** **Repo/build script only** (no live host or client redeploy needed).

### Bug 6 — `AsyncSemaphore` can briefly exceed its concurrency limit
- **Verdict:** **CONFIRMED**
- **Location (`a84e0aa`):** `app/src/main/async-semaphore.ts:8–21` (and its duplicate in `app/src/main/discover.ts:65–78`, removed by Group 21).
- **Concrete failure scenario:** At `active === maxConcurrency` with waiter `T5` queued, `T1` finishes, decrements `active` to `maxConcurrency - 1`, and resolves `T5`'s promise (queued as a microtask). A synchronous caller `T6` enters `run()` before `T5`'s microtask executes, sees `active < maxConcurrency`, increments `active` back to `maxConcurrency`, and starts. Next microtask, `T5` resumes, unconditionally executes `this.active += 1`, and `maxConcurrency + 1` tasks run concurrently.
- **Fix:** Transfer the slot directly on wakeup (don't decrement `active` when handing off to a waiter) or replace `if (this.active >= this.maxConcurrency)` with `while (this.active >= this.maxConcurrency)`.
- **Must redeploy/release:** **Desktop app release (Windows + macOS)**.

### Unconfirmed Opus Note — `.wmv` in `ORIGINAL_TYPES` vs `ORIGINAL_CONTENT_TYPES`
- **Verdict:** **CONFIRMED MISMATCH (latent bug)**
- **Location (`a84e0aa`):** `app/src/main/web-share-host.ts:147` maps `".wmv": "video/x-ms-wmv"` in `ORIGINAL_TYPES`, while `app/src/main/web-share.ts:279–288` (`ORIGINAL_CONTENT_TYPES`) omits `"video/x-ms-wmv"`. If a TV or Desktop Remote Host requests `/s/:token/file/:id` for a `.wmv`, `web-share.ts` rejects it.
- **Must redeploy/release:** **Desktop app release (host)** — either add `"video/x-ms-wmv"` to `ORIGINAL_CONTENT_TYPES` or drop `".wmv"` from `ORIGINAL_TYPES`.

---

## Recommended Shipping Order

1. **PR 1 — Verified low-risk patch + quick bug fixes (`slop-main.patch` + Bugs 3, 4, 6 + Group 23):**
   - Apply `slop-main.patch` (Groups **5, 6, 7, 13/Bug 5, 16-partly, 17-zero-caller, 18-unused, 19 + Bug 1, 20-macOS, 21, 22-partly, 24-non-Win** — `-656` net production lines, verified headlessly on macOS including `arm64 Lumex Player` compilation).
   - Add 1-line fixes for **Bug 3** (`lumex-boundary.caddy:51`), **Bug 4** (`jobs-external.ts:57`), **Bug 6** (`async-semaphore.ts`), and Group **23** (`migrateDevelopmentData`, once dev checkouts are confirmed migrated).
   - Follow-up checks: user-run `npm run test:mac-player` (for Group 5 / `main.m`), `npm run update:gateway` on Windows host (for Bug 3).
2. **PR 2 — Windows native low-risk cleanup (on Windows):**
   - Groups **4** (`mpv-stream.cpp` + `media-sandbox.cpp` Lua staging) and **20-Windows** (dead fields in `lumex-player.cpp`, `player-hud.h`, `player-caption.h`, `player-glass.h`, keeping `InitCommonControlsEx`, plus `player-hud.h:1858` misplaced comment). Verify with `npm run test:win-sandbox`, `tests/windows-track-menu.cpp`, and a Windows playback check.
3. **PR 3 — Remaining low-risk test/script cleanups:**
   - Group **17** remaining test-only re-exports (migrate test imports), Group **15** (`media-provenance.mjs` normalizers), Group **11** (`prepare-release-assets.mjs` direct copy of `latest-mac.yml`), Group **12-partly** (`Update-CloudflareDns.ps1` mock switches only; keep `-DryRun`).
4. **PR 4 — Native player dead-feature removals (do BEFORE splitting large native files per `cleanup-roadmap.md`):**
   - Group **3** (macOS standalone Prototype/self-test removal; verify with `npm run test:mac-player`).
   - Group **2** (Picture adjustments removal on both platforms **with the macOS `1`–`8` keybinding guard in `main.m`**; verify on macOS and Windows).
5. **PR 5 — Medium-risk main-process consolidations (one focused PR per area):**
   - Bug **2** / Group **8** (owner decision: delete dead `POST /api/prefetch` vs wire through Caddy/gateway/host).
   - Groups **27**, **31-partly** (`store-dlna-settings.ts`), **26**, **28-partly**, **32-partly**, **25**, **29**, and **9** (replace `mock-gateway.mjs` with wrapped real gateway + real HMAC proofs).
6. **Do not ship:** Groups **1** (`OWNER DECISION`), **10**, **14**, **30**, **33**, **34** (`REJECTED`).
