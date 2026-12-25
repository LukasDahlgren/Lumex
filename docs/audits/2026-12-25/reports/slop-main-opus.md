# Slop audit: main process, shared, native, scripts, deploy, .github

Report only. Nothing in the repo was changed, committed or pushed.

**Base:** line numbers refer to commit `c2365f7`. While I worked, the 29 uncommitted files in the main checkout were committed as `a84e0aa` ("Rename audio and subtitle tracks from the player"). I searched `a84e0aa` for the main symbols in groups 1–6 and they are all still there, but line numbers have moved in the files marked **[recheck]**: `native/mac/main.m`, `native-hud.h`, `native/windows/lumex-player.cpp`, `player-hud.h`, and in `src/main`: `cloud-sync`, `ipc/playback`, `movie-playback-settings`, `native-mac-player`, `playback-ipc`, `player`, `sync-engine`, `sync-events`, `web-share-host`, `web-share-track-memory`, `web-share-viewer`, `web-share`; also `shared/web-share-protocol.ts`.

**Paths:** `main/` is `app/src/main/`, `shared/` is `app/src/shared/`, `native/` is `app/native/`, `scripts/` is `app/scripts/`, `deploy/` is `deploy/windows/web-share/`.

**Line counts are estimates** from reading. No deletion was tried, so none has been compiled or tested. They exclude test code that would go too.

## Totals

| Risk | Removable lines | Groups |
| --- | --- | --- |
| Low | about 1,460 | 4–7, 10, 13–24 |
| Medium | about 2,290 | 1–3, 8, 9, 11, 12, 25–32 |
| High | about 230 | 33, 34 |

The scope is about 90,000 lines, so this is roughly 4%. Most of the rest is dense but used.

## Patterns looked for

1. Features removed from the UI whose plumbing stayed behind.
2. Features built for a later version that production cannot reach.
3. Earlier architectures left inside their replacement (prototype app, external mpv.exe, Lua controls).
4. Code that only tests reach: exports, options, re-exports, shims for mocks.
5. Helpers written again instead of imported.
6. Parameters, flags, config keys and environment variables nobody sets.
7. State, fields and return values that are written but never read.
8. Checks for states that cannot happen (`?.()` and `typeof x === "function"` on static imports).
9. Compatibility for formats, versions or platforms that never shipped.
10. Comments that are stale, misplaced or left over from an edit.
11. Fakes that copy the real thing and drift from it.
12. Swallowed errors that hide a broken path.

## How each finding was checked

- **Static passes over all tracked TS/JS:** exports with no importer, exports used only by tests, optional parameters that are always omitted or always the same, optional calls on static imports, and `tsc --noUnusedParameters --allowUnreachableCode false`.
- **String-keyed links matched by hand:** preload and main IPC channels, macOS JSON-RPC methods and keys, gateway routes, viewer routes, package scripts, workflow flags.
- **IPC result:** every `lumex:*` channel has both ends and a renderer caller. There are no dead IPC channels.
- **History:** `git log -S` where the question was "did this ever ship".

---

# A. Dead features

## 1. Web Share transfer administrator ("unreachable in v1")

- **Pattern:** built for a future version.
- **Locations:**
  - `main/web-share-transfer-admin.ts` (whole file, 334)
  - `main/web-share.ts` **[recheck]** 63, 83, 158–168, 434–436, 448, 479, 704–705, 723–737, 1275–1288, 1380–1388, 1407–1419, 1875–1886
  - `main/web-share-host.ts` **[recheck]** 1464–1594, 1623–1625, 1756–1758
  - `main/web-share-pairing.ts` 95–96, 416, 593, 622, 626–632, 642
  - `main/web-share-viewer-policy.ts` 30–44
  - `shared/web-share-browser.ts` 12–24; `shared/web-share-protocol.ts` **[recheck]** 45, 49–51, 103–104, 404–434, 443
- **Removable:** about 590
- **Evidence:** `webShareRoleFor()` ignores its argument and returns `"viewer"`. `roleCan("viewer", …)` is false for every transfer permission, so each route throws 403 first. `isWebShareAdminAvailable`, `setDeviceCanUpload` and `setWebShareDeviceUpload` have no caller outside tests. The code's own comments say "Unreachable in v1".
- **Strongest argument for keeping:** the owner reserved it for an authenticated administrator. It also documents the intended denial.
- **Must stay:** the `canUpload` clean-up on load (`web-share-pairing.ts` 48–53, 249–275), because pairing files from older versions carry the field. `ACTIVE_JOB_STATUSES` and `handleHostJobsChanged` also stay: they refresh the library when a transfer finishes. A plain 403 or 404 for the old routes is enough.
- **Risk:** medium (large, security-sensitive files). **Confidence:** high that it is unreachable. Removing it is the owner's decision. The client half is in the other agent's scope.

## 2. Picture adjustments (brightness, contrast, gamma, saturation) [recheck]

- **Pattern:** UI removed, plumbing left on both platforms.
- **Locations:**
  - `native/windows/player-hud.h` 295, 308, 332–334, 357, 654–661, 810, 918–941, 973, 1044, 1141–1146, 1171, 1184, 1253–1254, 1340–1341, 1391–1406, 1683–1698, 2170–2174, 2214, 2405–2440, 2561–2569, 2605, 2638–2641, 2669–2677, 2788–2794, 2880–2882, and the `centred` option of `drawSlider` (1757–1781)
  - `native/windows/lumex-player.cpp` 1815, 2447–2453, 2503–2505
  - `native/mac/native-hud.h` 209–210, 1388–1465
  - `native/mac/main.m` 34–38, 237, 282–283, 656, 1503–1522, 1878–1884, 2244–2245, 2673–2675
  - `main/player.ts` 88–89, 321–326, 349–368, 406, 640, 743, 755, 861–864, 872–880; `main/playback-ipc.ts` 100–103, 184–186; `main/video-picture.ts` 5–25; `main/movie-playback-settings.ts` 7, 85–86; `main/native-mac-player.ts` 11, 1036–1039
- **Removable:** about 320
- **Evidence:**
  - macOS: `showPicturePopover:` occurs once in the repo, its definition. Its button went in `65b7796`.
  - Windows: `picBtnRect` is only ever assigned `{}` (line 1254, comment "No Picture button: … adjustments were removed"). The button is never drawn or hit, so the popup cannot open.
  - `player.ts` 321–326 says the same and applies only neutral values.
- **Strongest argument for keeping:** `applyPicture` resets mpv to neutral. On macOS `input-default-bindings=yes` (`main.m` 2188), so an mpv default key might still change the picture. Saved per-movie `picture` values may also exist in sync data.
- **Suggested edge:** drop the popup and the setters. Ignore a stored `picture` field instead of rejecting it. Check mpv's default keys on macOS first.
- **Risk:** medium (native, both platforms). **Confidence:** high. `tests/movie-playback-settings.cjs` 29–31 pins the stored field.

## 3. macOS player's standalone "Prototype" mode and self-test [recheck]

- **Pattern:** the prototype app still lives inside the shipped helper.
- **Locations, `native/mac/main.m`:**
  - self-test state machine 2805–2885; `testPointerAt`/`testPlayPoint` 1927–1936; its properties 150–157, 165, 170–171
  - `--self-test`, `--report`, `--title`, `--start`, `--url` parsing 2009–2023, including the `sdr-fixture` fallback
  - "Prototype" menu 2042–2053; `openFile:` 1937–1943; `application:openFile:` 2315–2319; `else if (!self.hosted)` 2258
  - code acting on `self.window`, which is always nil: 1136, 1182, 1949–1952, 1987–1990, 2320–2344 (window-delegate methods), 2447–2448, 2550–2556, 2887–2889, 2911–2914
  - `failureCode` (133, 1065, 1688, 1821, 2761): set, never read
- **Locations, `native/mac/playback-window.h`:** `VideoView` input, tracking and drag handling 111–113, 134–192. Only its snapshot fields are used.
- **Removable:** about 250
- **Evidence:**
  - `native-mac-player.ts` 575–580 is the only launcher and always passes `--ipc-socket`, so `self.hosted` is always true.
  - `git grep` finds `--self-test`, `--report` and `sdr-fixture` only in `main.m`. No script, test, workflow or doc mentions them.
  - `self.window =` and `self.surface =` do not occur. `git log -S'self.window = '` shows it added in `83ef8df` and removed in `d8234b8`. mpv now owns the window, and the code uses `activeWindow`.
  - No `delegate =` assigns the object to a window, so the window-delegate methods never fire.
  - `self.video` is never added to a view, so it never receives events. `VideoView.input` is never set.
- **Strongest argument for keeping:** a self-test inside the helper could be useful. As written it cannot pass its fullscreen and resize steps, because it drives the nil window.
- **Must stay:** `--snapshot` and `colorfulFrames` (used by the windowed integration test), and the class name `Prototype` unless `tests/native-mac-hud.m` and `native-mac-stats.m` change too. Neither test uses the self-test helpers.
- **Risk:** medium (needs `test:mac-player` on a Mac, run by the user). **Confidence:** high.

## 4. Windows leftovers from the external mpv.exe player

- **Pattern:** the replaced architecture is still in the plugin and launcher.
- **Locations:**
  - `native/windows/mpv-stream.cpp`: the window hook, aspect-ratio locking and icon code (about 60–192), the `ObserveProperty`/`SetProperty` types and reply ids, and most of the event loop (283–340)
  - `native/windows/media-sandbox.cpp` 513–514 and the `hasControls` block after 523: staging `lumex-controls.lua`
- **Removable:** about 195
- **Evidence:**
  - `mpv_open_cplugin` sets `observe` to null when `libmpv-2.dll` is loaded. Production launches only `LumexPlayer.exe --native-player-stream` (`windows-player.ts` 48, 127), which always loads it. So `installWindowHook` never runs.
  - The bounds publisher needs `LUMEX_GPU_OVERLAY`. That name and `user-data/lumex-client-window` occur only in this file.
  - `7fd1a90` "remove mpv.exe fallback" (2026-12-04) dropped the last user.
  - `applyWindowIcon` duplicates `lumex-player.cpp` 2275–2285.
- **Strongest argument for keeping:** `tests/process-isolation.cjs` 286 starts the sandbox check with `--player-stream`. Keep that mode, or move the test to the native mode. It passes an empty controls path, so the Lua staging is unused even there.
- **Must stay:** `SetCurrentProcessExplicitAppUserModelID`, the stream callbacks, and a plain wait loop until shutdown.
- **Risk:** low, but it needs a Windows build. **Confidence:** high.

## 5. macOS helper calls and status fields nobody uses [recheck]

- **Pattern:** a complete remote-control API where production uses part of it.
- **Locations:**
  - `native/mac/main.m` handlers `setVolume` 1445, `setMute` 1461, `toggleMute` 1473, `seekRelative` 1481, `setCursorHidden` 1614, `minimize` 1626, `moveWindow` 1633 (96 lines)
  - matching methods in `main/native-mac-player.ts` 1003–1017, 1045–1047, 1054–1060
  - `toggle-stats` event, `native-mac-player.ts` 102, 160, 419, 753–754; `knownTracks` 1155
  - window-state keys `nativeWindowButtons`, `nativeToolbar`, `x`, `y`, `width`, `height`, `screenX`, `screenY`, `screenWidth`, `screenHeight` (`main.m` 719–740)
- **Removable:** about 135
- **Evidence:** a search for `.method(` in `src/main` and `tests` finds no caller for any of the seven. `main.m` never sends `toggle-stats` and nothing listens for it. No TS or test file reads the listed keys. `x`/`y`/`width`/`height` repeat `bounds*`.
- **Strongest argument for keeping:** a symmetric API is handy for later remote control. The TV and browser remotes do not use it today.
- **Must stay:** `setFullscreen` and `getWindowState` (windowed integration test).
- **Risk:** low. **Confidence:** high.

## 6. Per-profile viewer lists

- **Pattern:** a feature only tests construct.
- **Locations:** `main/web-share-viewer-lists.ts` (whole file, 147); `main/web-share-host.ts` **[recheck]** 94, 1088–1115; `main/web-share-viewer.ts` **[recheck]** 27, 106–127, 227–228, 239–242, 250, 258, 279–283, 342–351; `BrowserProfile` in `shared/web-share-browser.ts` 27–32
- **Removable:** about 210
- **Evidence:** `createWebShareViewerLists` occurs only at its definition and in a comment. No production code passes `lists:`. Only `tests/web-share-viewer.cjs` and `web-share-integration.mjs` do. Production favorites and watchlist use the desktop account.
- **Strongest argument for keeping:** separate viewer profiles may come. The profile id check in the gateway contract must stay either way.
- **Risk:** low. **Confidence:** high.

## 7. `FragmentFilter`

- **Location:** `main/web-share-hls-fmp4.ts` 90–139, re-exported at `web-share-hls.ts` 158
- **Removable:** 51
- **Evidence:** the name occurs only in those two files, not even in tests.
- **Argument for keeping:** none found. **Risk:** low. **Confidence:** high.

## 8. Remote prefetch request that is always refused

- **Locations:** `main/remote-host.ts` 1679, 1685–1691, 3099–3100; `main/ipc/playback.ts` **[recheck]** 422, 454, 461
- **Removable:** about 20, if deleted instead of fixed (not in the totals)
- **Evidence and decision:** see real bug 2. The `/api/movie/:id` warm-up at 1680–1682 works and should stay.
- **Risk:** medium. **Confidence:** high.

---

# B. Duplicate and unused code in scripts and deploy

## 9. `mock-gateway.mjs` re-implements the repo's own gateway

- **Pattern:** a fake that has drifted from the real thing.
- **Location:** `deploy/validation/mock-gateway.mjs` (316), used only by `validate-offline.mjs` 23
- **Removable:** about 300
- **Evidence:** the mock serves `/healthz` and `/_internal/revoke-all`, and `validate-offline.mjs` 458 and 856 test them. The real gateway has neither: it uses `/health` and `/revoke-all` on its management port (`gateway/src/management.mjs`). The Caddy rules are therefore checked against behavior production does not have. `gateway/test/helpers.mjs` already starts the real gateway in-process with a temporary folder and a fake host.
- **Strongest argument for keeping:** the mock needs no gateway dependencies and can force odd responses to test Caddy itself.
- **Risk:** medium. **Confidence:** medium. I did not try the swap.

## 10. Settings in `service-layout.json` that no script reads

- **Locations:** `deploy/config/service-layout.json` (`schemaVersion`, `defaultHostname`, `sharedAuth.backendServiceKeyFile`, `dnsUpdater.allowedPrincipals`, `firewall.defaultProfile`, every `directories` map, and values read only by the validator such as `sidType`, `defaultStartType`, `allowedReaders`, `proxied`); `validate-offline.mjs` 158–183
- **Removable:** about 65
- **Evidence:** I compared every key with the PowerShell scripts. They rebuild the same paths from `baseDir`. The validator asserts that the file contains its own constants. `Check-Health.ps1` reads `managementLoopback` for the listener check (89) but hard-codes 47103 in the health URL (121).
- **Strongest argument for keeping:** the file documents the security layout. If so, the scripts should read it.
- **Risk:** low. **Confidence:** high.

## 11. Update manifest "merge" with one input

- **Location:** `scripts/prepare-release-assets.mjs` 85–112, 171–196
- **Removable:** about 45
- **Evidence:** `const mergedMac = arm64Manifest;`. The file is parsed and written again with a hand-made YAML writer, then checked as "merged latest-mac.yml". Copying the verified `latest-mac.yml` gives the same data. The two asset lists repeat `expectedReleaseAssets()`.
- **Strongest argument for keeping:** an Intel Mac build would need a merge again.
- **Risk:** medium (release path). **Confidence:** high.

## 12. DNS and gateway updater extras

- **Locations:** `deploy/scripts/Update-CloudflareDns.ps1` 56–59, 107–112, 211 (`-AllowNonPublicIp`, `-ApiBaseUrl`, `$isMock`) and `-DryRun`, which repeats `-WhatIf` in three places; `scripts/update-gateway.ps1` step "2b", a one-time move of LumexGateway logs
- **Removable:** about 42
- **Evidence:** `git grep` finds the mock switches only in that script and no loopback Cloudflare mock in the repo.
- **Strongest argument for keeping:** they allow a safe manual rehearsal. Step 2b must run once on each installed host before it goes.
- **Risk:** medium. **Confidence:** medium.

## 13. Store build downloads mpv and never uses it

- **Location:** `scripts/build-store.ps1` 19–28
- **Removable:** 10
- **Evidence:** `$mpv` is assigned at line 27 and never read. Packaging takes `resources-libmpv` and `release-native`. `7fd1a90` changed the packaging but left the download.
- **Argument for keeping:** none. The download can also fail the build. **Risk:** low. **Confidence:** high.

## 14. Benchmarks nothing mentions

- **Locations:** `scripts/bench-web-share-hls.mjs` (214), `scripts/benchmark-similar.cjs` (60)
- **Removable:** 274
- **Evidence:** no package script, doc, workflow or other file names them. `bench-seek*` and `bench-web-share-start.mjs` are documented in `docs/development/playback.md`, so they stay.
- **Strongest argument for keeping:** a developer runs them by hand. A line in the docs would settle it.
- **Risk:** low. **Confidence:** medium.

## 15. `media-provenance.mjs` accepts inputs only tests send

- **Location:** `scripts/media-provenance.mjs` 596–655
- **Removable:** about 40
- **Evidence:** `checkUpdates` (906–950) always passes the result of `select*`. The string, array and raw-release forms come only from `tests/media-provenance.cjs` 195–226. The flags `--fail-on-outdated`, `--release-workflow` and `--repo-root` appear in no workflow or package script.
- **Strongest argument for keeping:** shorter test inputs.
- **Risk:** low. **Confidence:** high.

## 16. Updater flags that do nothing, and small script leftovers

- **Locations:** `--skip-typecheck` in `scripts/update-win.mjs` 31 and `update-mac.mjs` 32; `--fast` in `update-mac.mjs` 30–32; `Programs\lumex` next to `Programs\Lumex` in `deploy/scripts/Configure-AutoHost.ps1` 75–76 and `start-browser-share.mjs` (the same path on Windows); `existsSync` checks in `copy-renderer.mjs` for folders that always exist (a missing one would build an app without UI instead of failing); `mas`/`linux` cases in `electron-fuses.cjs`
- **Removable:** about 22
- **Strongest argument for keeping:** old habits and shell aliases may still pass the flags.
- **Risk:** low. **Confidence:** high.

---

# C. Test-only code in production

## 17. Re-exports kept for tests

- **Locations:** `main/web-share.ts` **[recheck]** 66–83, `main/web-share-hls.ts` 128–175, `main/web-share-host.ts` **[recheck]** 122–134, `main/windows-media-broker.ts` 12, `main/web-share-mdns.ts` 26, parts of `main/media.ts` 27–71
- **Removable:** about 95
- **Evidence:** I matched each name with its importers. In `web-share-hls.ts`, 15 of 35 names have no importer through that file and 20 only tests. In `web-share.ts`, 4 and 8 of 13. In `web-share-host.ts`, 2 and 6 of 8. `rclone.ts` is a real entry point and stays.
- **Strongest argument for keeping:** the roadmap's split recipe asks for these re-exports so that tests keep working. They are meant to be temporary; this is the follow-up.
- **Risk:** low (test imports change). **Confidence:** high.

## 18. Exports and members with no production use

- **Unused everywhere:** `transfer-sync.ts` 527, `web-share-profile.ts` 45–49, `web-share-host-cache.ts` 95, `dlna-proxy.ts` 250, `web-share-pairing.ts` 705–714 (`revokeAll`), `recommendations.ts` `WEIGHT_SEEN_NEUTRAL`, unused types at `setup-wizard.ts` 318 and `skip-markers.ts` 19
- **Tests only:** `web-share-playback-admission.ts` `acquire`, `PlaybackAdmissionError`, `meters()`; `web-share-playback-stream.ts` 157–169; `matroska-subtitles.ts` 517, 521; `qr-code.ts` `forceMask`; `web-share-browser.ts` settings no code reads (`publicAccessEnabled`, `historyEnabled`, idle, remember and login limits; the gateway has its own copy in `gateway/src/config.mjs`)
- **Fields written, never read:** `SubtitlePlan.unavailableReason` (`web-share-media-info.ts` 246–247, 329–333, 558), HLS telemetry `segmentIndex`, `totalSegments`, `isPrewarm`, and `QuitConfirmContent.heading`
- **Removable:** about 110
- **Strongest argument for keeping:** the browser defaults document the public limits, and `tests/web-share-browser.cjs` 24–39 pins them.
- **Risk:** low. **Confidence:** high for unused, medium for tests-only. The export lists come from an earlier automated pass. Search each name again before deleting.

## 19. `--smoke-screenshot` mode

- **Location:** `main/index.ts` 119–135, 764 onward (`setupSmokeScreenshot`), and about 15 `SMOKE_SCREENSHOT_PATH` conditions
- **Removable:** about 85
- **Evidence:** no script, workflow or doc passes the flag, and it is disabled in packaged builds. Tests only match the source text (`windows-security.cjs` 353, `playback-library-window.cjs` 140–147). It also caused real bug 1.
- **Strongest argument for keeping:** a developer may use it for screenshots.
- **Risk:** low. **Confidence:** high that nothing in the repo uses it.

---

# D. Small low-risk items

## 20. Native members and helpers never read

- **Locations:** `lumex-player.cpp` **[recheck]** `lastTick` 362, `dragging` 366, `dragOffset` 368, `displayedSecond` 396, `status` 400/1891, `renderSyncStartedAt` 438/1043, unused `id` argument of `child` 2344, `InitCommonControlsEx` 2295–2296 (no common control is created); `player-caption.h` `controls`; `player-hud.h` **[recheck]** `TrackItem::tooltip` 21, `footerH = 0` 1348; `player-glass.h` `easeOutBack`, `lerp`, `everPresented`; `main.m` `setSubBrightness` sends `sub-hdr-peak` twice inside a leftover bare block (about 1592–1597)
- **Removable:** about 30
- **Evidence:** a script listed identifiers with no read across all player sources.
- **Strongest argument for keeping:** the Windows application manifest may expect comctl32 to be loaded. Check once with a build.
- **Risk:** low. **Confidence:** high.

## 21. Exact copies of an existing helper

- **Locations:** `discover.ts` 59–78 (copy of `async-semaphore.ts`), `dlna.ts` 105–115 (copy of `config.findFreePort`), unused `preferred` branch in `config.ts` 466–472, `recommendations.ts` 154 (copy of `tmdb-client.ts` 65), PowerShell path built by hand in `transfer-process.ts` 65, `windows-hdr.ts` 200 and `windows-profile.ts` 150 (`windows-tools.windowsPowerShell()` exists)
- **Removable:** about 45. **Risk:** low. **Confidence:** high.
- **Argument for keeping:** none beyond avoiding an import.

## 22. Impossible branches

- **Locations:** `web-share-host.ts` **[recheck]** 698–741 (`history ? …` after `if (history) return`), always-empty `tagline` in `web-share-tmdb.ts` 95, 252–253, 279 and its sanitizer, Linux branches in `tray.ts` 65–67, `sandbox.ts` 131–135, `lan-mac.ts` 57, and the win32 branch of `createShortSocketDir` (called only on macOS)
- **Removable:** about 30
- **Strongest argument for keeping:** Linux CI may run some modules. Lumex ships only for Windows and macOS. `tagline` also has readers in the TV and web clients.
- **Risk:** low. **Confidence:** high.

## 23. One-time move of development data

- **Location:** `main/config.ts` 135–156 and its call
- **Removable:** 28
- **Evidence:** added in `0652236` (2026-12-05). It moves a developer's files from the repo root to the development data folder and never applies to installed apps.
- **Strongest argument for keeping:** a checkout not started since then still needs it. **Risk:** low. **Confidence:** medium.

## 24. Junk files and misplaced comments

- **Junk:** `app/tsc` and `app/lumex@2.0.12` are empty files committed by accident in `b64723e`.
- **Doc comment sits on the wrong function:** `cloud-sync.ts` 62 **[recheck]**; `web-share-hls.ts` 834–845 (describes `cancelClient`, stands above `handOffClient`); `web-share-host.ts` 1044–1049 **[recheck]** (also stale); `web-share-viewer-policy.ts` about 364; `update-win.mjs` above `cleanPowerShellEnv`; `media-provenance.mjs` above `selectHlsJsRelease`; `main.m` about 108–112 and 1886–1890 **[recheck]**; `player-hud.h` 1737 **[recheck]** (describes the slider, stands above `drawTextButton`)
- **Empty or leftover:** section headers in `web-share.ts` 343 and 1714; "Phase 2" in `web-share-viewer.ts`; "pass 1/pass 2" in `web-share-protocol.ts`; "Lua" wording in `cinema-controls.h`; "not implemented yet" in `Emergency-Shutdown.ps1`
- **Removable:** about 35. **Risk:** low. **Confidence:** high.

---

# E. Consolidation, medium and high risk

## 25. Five copies of the upstream request in `remote-host.ts`

- **Locations:** 2396–2541, 2550–2634, 2651–2735, 2847–2949, 2963–3063
- **Removable:** about 190
- **Evidence:** each builds the same URL, agent, headers and timeout, handles 401 with session renewal and one retry, and wires abort. A fix to one must be made five times.
- **Strongest argument for keeping:** they differ in streaming, fallback and header handling, and this is the remote playback path.
- **Risk:** medium. **Confidence:** medium.

## 26. Atomic JSON write, about ten versions

- **Locations:** `description-cache.ts` 126–137, `discover-cache.ts` 148–163, `deep-clean-queue.ts` 184–191, `index.ts` about 282, `playback-volume.ts` 20–29, `episode-titles.ts` 43–50, `setup-wizard.ts` 120–124, `subtitle-appearance.ts` 60–63, `video-picture.ts` 54–60, `movie-playback-settings.ts` 181–186 **[recheck]**, `remote-host.ts` 693–698, compared with `json-file.writeJsonAtomic`
- **Removable:** about 60
- **Strongest argument for keeping:** some set file mode, flush or indentation differently. `jobs-clean-recovery.ts` and `sync-engine.writeAtomic` have reasons and stay.
- **Risk:** medium (user data). **Confidence:** medium.

## 27. Poster and artwork cache written twice

- **Locations:** `web-share-host-posters.ts` 22–114 and `web-share-tmdb.ts` 56, 128–136, 210–220, 396–430
- **Removable:** about 60
- **Evidence:** same type sniffing, safe file name, size limit and real-path check.
- **Strongest argument for keeping:** the folders and size limits differ, so the shared helper needs parameters. **Risk:** medium. **Confidence:** high.

## 28. Validators and semaphores repeated in Web Share

- **Locations:** quality parser in `web-share-viewer-policy.ts` 172–180, `web-share-hls-playlist.ts` 159–176 and `remote-host.ts` 59, 155–163; HLS path pattern in policy 162 and playlist 13; `cleanLabel` (sanitize 220–224) and `TEXT_SAFE` (`web-share-viewer.ts` 100–104); movie, track and art-kind patterns in four places each; semaphores in `web-share-hls-workers.ts` 26–72 and `web-share-hls.ts` 352–403
- **Removable:** about 90
- **Strongest argument for keeping:** the viewer policy is a separate allowlist on purpose, so a change to the player cannot widen it. Share only patterns that must stay equal. The HLS semaphores have priority and cancellation, so only their common part can merge.
- **Not proposed:** `projectBrowserLibrary`. It repeats an allowlist, but as a documented security boundary.
- **Risk:** medium. **Confidence:** medium.

## 29. Shims for incomplete test doubles

- **Locations:** `rclone/reset.ts` (20) and `rclone.ts` 1; `rclone/process.ts` 13–32; `playback-range-cache.ts` 74–76, 133–138, 1258–1266, 1360; `playback-prefetch.ts` 92–100; 51 optional calls on static imports, mostly `ipc/playback.ts` **[recheck]** (31) and `ipc/library.ts` (11); `typeof importedFn === "function"` in `ipc/cloud.ts` 32, `ipc/sharing.ts` 74 and 259, `sharing-dashboard.ts` 88
- **Removable:** about 70, plus simpler calls
- **Evidence:** the imports are plain functions, so the checks can fail only when a test mocks half a module. Comments say so ("older test doubles"). A renamed export would silently do nothing instead of failing.
- **Strongest argument for keeping:** many tests use partial mocks and would need completing first.
- **Risk:** medium (test churn). **Confidence:** high.

## 30. NVENC in one process, and the software retry

- **Locations:** `web-share-hls-ffmpeg-args.ts` 166–178, 245–249; `live-transcode.ts` 552–554, 567, 575, 604–616; `remux.ts` `softwareEncoderFallback` 53, 476, 496–500 and its retry path
- **Removable:** about 85
- **Evidence:**
  - On Windows, Web Share uses `hevc_nvenc` only with the split GPU workers, otherwise `libx265` (`web-share-hls.ts` 2003–2007). `gpuWorkers()` is false only when a test injects `launch`.
  - DLNA does the same (`dlna-proxy.ts` 1213–1222). It still builds the NVENC arguments, then discards them. Macs have no NVENC.
  - `tests/process-isolation.cjs` 1028 says "Production never sets softwareEncoderFallback".
- **Strongest argument for keeping:** the settled Keep list protects CPU and NVDEC fallbacks. **This does not touch them:** choosing `libx265` and the CPU decoder stays. CI uses the software retry to test cleaning on machines without a GPU.
- **Risk:** medium. **Confidence:** medium.

## 31. DLNA settings and old URL forms

- **Locations:** `store-dlna-settings.ts` 24–28 with 166–170, 94–148, 201–246; `dlna-access.ts` 115–122 (`/res` forms)
- **Removable:** about 65
- **Evidence:** allowed and blocked devices use two copies of the same sanitizer, and update repeats load. No production code creates `/res` URLs.
- **Strongest argument for keeping:** a TV could remember an old `/res` URL. DLNA itself stays.
- **Risk:** medium. **Confidence:** medium.

## 32. Repeated rclone calls

- **Locations:** `rclone/remote.ts` 45–65 with 77–91, and three `lsjson --stat` versions at 131–193, 434–456, 602–654; `setup-wizard.ts` 39–73 (copy of `runProcess`)
- **Removable:** about 125
- **Strongest argument for keeping:** the callers treat "missing" and "error" differently, and that matters before a delete.
- **Risk:** medium. **Confidence:** medium.

## 33. Four Matroska readers (high risk)

- **Locations:** `matroska.ts` 4, 24–68, 91, 365; `matroska-index.ts` 42, 64, 71; `matroska-subtitles.ts` 133, 153, 164, 172; `web-share-hls-matroska.ts` 20–75, 411–426; with separate ID tables
- **Removable:** about 130
- **Strongest argument for keeping:** the input is untrusted and each reader has its own limits (memory, file or stream). A shared reader must keep the strictest behavior.
- **Risk:** high. **Confidence:** medium.

## 34. Three fill loops in the range cache (high risk)

- **Location:** `playback-range-cache.ts` 603–690, 782–926, 968–1080
- **Removable:** about 100
- **Strongest argument for keeping:** this is the most sensitive playback code, and the loops differ in back-pressure and end conditions. I would leave it until the file is split anyway.
- **Risk:** high. **Confidence:** low.

---

# Evidence for existing roadmap entries

- **`&subtitle=` burn-in:** used in `web-share-hls.ts` 1143 and 1260 and shares `liveBurnInCodecs` with DLNA burn-in, so removing the query option does not remove the filter code.
- **Older separately updated peers:** `web-share-management.ts` 181 and 436–438, and `remote-host.ts` 1014–1017 and 1463–1470, support older gateways and hosts, the same case as `LEGACY_SYNC_DOMAINS`. Remove only when every host is updated.
- **File splitting:** groups 2 and 3 remove about 380 lines from the three native player files. Do them before splitting.
- **Legacy sandbox names:** `media-sandbox.cpp` lists the `gwatch.media*.v1` names only to delete old profiles, which fits the Keep entry.

---

# Real bugs

1. **"Check for Updates…" can show nothing.** `main/index.ts` 628 and 681.
   - **Cause:** `6b4c280` (v2.0.2) replaced `showMainWindow()` with `if (SMOKE_SCREENSHOT_PATH) { showMainWindow(); }`, a bad mechanical edit.
   - **Scenario:** on macOS, close the library window so it hides, then choose Lumex > Check for Updates…. The result goes only to the library window through `lumex:update-state`, and `updater.ts` has no dialog, so nothing appears.
   - **Fix:** call `showMainWindow()` always. **Confidence:** high from code, not run.
2. **Prefetching a movie from a remote host never works.** `main/remote-host.ts` 1679, 1690.
   - **Cause:** the desktop app posts to `/api/prefetch`. The remote host's gateway has no such route (`gateway/src/routes.mjs` 18–36) and the viewer policy denies it too (`tests/web-share-viewer.cjs` 111 asserts this).
   - **Scenario:** hover or open a movie on a remote host. The request gets 404, `.catch(() => undefined)` hides it, and Play starts cold.
   - **Why tests pass:** the fake host in `tests/remote-host.cjs` 349 answers 200.
   - **Fix:** allow the route through Caddy, gateway and viewer policy, or delete the request. **Confidence:** high.
3. **The "Browser access is unavailable" page has a broken title.** `deploy/caddy/lumex-boundary.caddy` 51.
   - **Cause:** the middle dot is the single byte `0xB7`, not UTF-8, while the page declares UTF-8.
   - **Scenario:** stop the gateway and open the site. The tab reads "Lumex � Browser access unavailable".
   - **Confidence:** high (checked with `xxd`). Cosmetic.
4. **Garbled text in Transfers.** `main/jobs-external.ts` 57 contains `â€¦` instead of `…`.
   - **Scenario:** an rclone `copyurl` started outside Lumex shows as `host/â€¦/file`. **Confidence:** high. Cosmetic.
5. **The Store build can fail for no reason.** Group 13: if the unused mpv download is unavailable or changes, `build-store.ps1` stops. **Confidence:** high.
6. **`AsyncSemaphore` can briefly exceed its limit.** `async-semaphore.ts` and the copy in `discover.ts`.
   - **Scenario:** one task finishes and wakes a waiter. A new caller that runs before the waiter resumes sees a free slot, so both start and one more task than allowed runs.
   - **Confidence:** high from code. Impact is small (an extra TMDB request).

**Not confirmed:** `.wmv` is in `web-share-host.ts` 138–146 but not in the accepted types at `web-share.ts` 280–288. If a `.wmv` were ever offered as an original file it would be refused. I did not find a client path that does this.

---

# Checked and dropped

- **Library bootstrap from `media-cache.json`** (`store.ts` 167–216): it still runs when the library cache is missing or belongs to another remote.
- **FFmpeg capability probes** (`flac-support.ts`, `liveBurnInCodecs`, `detectToneMapSupport`): packaged builds use a pinned FFmpeg, but source builds may use one from `PATH` or `LUMEX_FFMPEG_BIN`.
- **`hevc_qsv` and `hevc_amf`:** reachable through `detectLiveVideoEncoder`.
- **`/api/prefetch` and `/media/` in `web-share.ts`:** the TV app uses them.
- **Optional parameters for clocks, platforms and file systems:** about 60 are never set in production, but they are ordinary test hooks.
- **`sandbox-check.cpp`, `verify-*` scripts and FFmpeg build scripts:** long, but every check has a purpose. No slop worth reporting.
- **Hand-written base64 decoder and memory stream in `player-hud.h`:** the comment explains why (no extra DLLs in the sandboxed player).

---

# Coverage

**Read in full:** all of `app/src/main` and `app/src/shared`; the four workflows; `package.json`, `tsconfig`, `electron-builder.yml`; most packaging, update, Tizen and release scripts; all deploy PowerShell scripts, config and Caddy files; `mock-gateway.mjs`; `native/windows/lumex-player.cpp`, `sandbox-check.cpp` and `mpv-stream.cpp`.

**Read in part:**
- `native/mac/main.m`: nearly all; short gaps around 640–690, 1340–1400 and 2070–2105
- `native/mac/native-hud.h`: about 85%; gaps around 820–900 and in the tail from 1500
- `native/windows/player-hud.h`: about 90%; the last part of the mouse and key handling was only searched
- `native/windows/player-caption.h`: the final painting and message handling were not read
- `native/windows/media-sandbox.cpp`: about 75%; the launch code after line 620 was not read in full
- `cinema-controls.h`, `playback-window.h`: most
- `mock-host-backend.mjs`, `verify-mac-signature.cjs`, `build-mac-libmpv.sh`: most

**Only searched or skimmed:** `sandbox-launcher.c`, `startup-buffer.h`, `verify-native-player.cjs`, `verify-windows-pe.cjs`, `build-windows-ffmpeg.sh`, `generate-*`, `build-subtitle-font.py`, the `bench-*` bodies, and `validate-offline.mjs` (its list of assertions).

**Not done:** no deletion was tried, no Windows code was compiled, and no windowed test was run. I stopped a final repeat of the export search because it was too slow; group 18 relies on the earlier run plus a few spot checks.

**Tests to run after changes:** `typecheck`, `test:stream`, `test:player`, `test:local`, `test:safety`, `test:sharing`. For groups 2, 3 and 5, the user should also run `test:mac-player`. Groups 2, 4 and 20 need a Windows build and a short playback check.
