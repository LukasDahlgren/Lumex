# Windows and macOS verification

Use this page to hand off platform checks for Windows-first and macOS-first work, including small desktop changes. Record the affected behavior, the evidence available, and the smallest check that can close the gap. macOS support is Apple Silicon (`arm64`) only; Intel Macs are unsupported.

## Confirmed platform differences

- **Player architecture.** Windows plays through the native Win32 player (`LumexPlayerPrototype.exe` with `libmpv-2.dll`) in LPAC (`lpacCom`, `lpacMedia`, `registryRead`) with read-only staged bundled fonts (`Inter.ttf`). Installers bundle the player, `libmpv-2.dll`, `LumexMediaSandbox.exe`, `LumexMpvStream.dll`, and pinned minimal static `ffmpeg.exe`/`ffprobe.exe` in `resources/bin`. macOS uses the bundled native **Lumex Player** (`libmpv` + Vulkan/Metal) in Seatbelt.
- **Worker containment.** Windows uses per-launch LPAC AppContainer profiles on every worker (no `ALL APPLICATION PACKAGES` access), Job Objects (kernel-enforced memory and CPU-rate caps), CFG + CET shadow stacks, and ACG (`PROHIBIT_DYNAMIC_CODE`) + `WIN32K_SYSTEM_CALL_DISABLE` + strict CFG/CET on strict non-GUI workers (`ffprobe`, remux, Deep Clean decoder/muxer); the player runs in LPAC `{lpacCom, lpacMedia, registryRead}` and the raw-frame GPU encoder runs in LPAC `{registryRead}` (both with CFG + CET compat mode). macOS uses Seatbelt applied by the bundled `lumex-sandbox` launcher with a kernel (jetsam) memory cap at 2× each budget, a parent RSS and reactive `SIGSTOP`/`SIGCONT` CPU-rate watchdog (768 MiB / 25% probe, 2 GiB / 50% remux, 4 GiB / 75% player), and `ulimit` file-size/CPU-time limits for bounded remuxes. See [security roadmap](security-roadmap.md).
- **Playback VFS disk cache.** Off on both platforms; playback buffers in memory only.

## Running native checks locally

From `app/` (after `npm run build:ts`, and `npm run build:win-sandbox -- -WithTest` + `npm run build:win-ffmpeg` on Windows):

```sh
# Native Deep Clean (add LUMEX_TEST_VIDEOTOOLBOX=1 on Apple Silicon for hardware encode)
LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1 node --test --test-name-pattern="Deep Clean|buildRemuxArgs" tests/process-isolation.cjs

# Native strict remux & macOS resource limits
LUMEX_REQUIRE_NATIVE_REMUX=1 node --test --test-name-pattern="strict remux retains|macOS remux worker" tests/process-isolation.cjs

# Native encrypted-remote ingest & on-demand Deep Clean
LUMEX_REQUIRE_NATIVE_REMUX=1 node --test --test-name-pattern="Native ingest and on-demand Deep Clean" tests/rclone-rc-auth.cjs
```

On Windows PowerShell, set the env vars with `$env:LUMEX_REQUIRE_NATIVE_DEEP_CLEAN = "1"` / `$env:LUMEX_REQUIRE_NATIVE_REMUX = "1"`. AppContainer tests that launch `mpv.exe`, `LumexPlayerPrototype.exe`, or `hevc_nvenc` (`tests/gpu-encode.cjs`) must run from a normal interactive desktop (`WinSta0\Default`).

## Recent verification (2026-12-05 – 2026-12-06)

### Collapsed sidebar expand/close button alignment and clickability (2026-12-06)

- **Change:** `app/src/renderer/styles.css` aligns `.sidebar-rail` (`top: 13px; left: 92px`) and the collapsed macOS header (`padding-top: 2px; margin-left: 102px`) with the native macOS traffic lights, sets `-webkit-app-region: no-drag` directly on `.sidebar-rail-btn`, shifts `.window-titlebar` and the collapsed `<header>` (`margin-left: 102px` on macOS, `left: 48px` on Windows) past `.sidebar-rail` (and `#railBackBtn` on the movie page) when closed, and restores `.window-titlebar` to `left: var(--sidebar-width)` with `header { -webkit-app-region: no-drag }` while `sidebar-open` so no `drag` layer overlaps `#sidebarOpenBtn`, `#railBackBtn`, `#sidebarCloseBtn`, or `#sidebarHomeBtn` on either platform.
- **macOS (`Apple Silicon`, this machine):** `npm run build:renderer` and `npm run test:window-controls` passed. Verified in Electron (`0.92` zoom, `hiddenInset`) that `#sidebarOpenBtn`, `#railBackBtn`, `#sidebarCloseBtn`, and `#sidebarHomeBtn` have zero non-ancestor `drag` overlap in both library and movie views (overlay closed and open) for `platform-darwin` and `platform-win32`, that `#sidebarOpenBtn` aligns vertically (`cy: 28px`) with the traffic lights and collapsed header (`cy: 28.5px`), and that a real mouse click at `#sidebarOpenBtn` fires its click handler.
- **Windows check:** Resize the window below `960px` on Windows 11, click the top-left expand-sidebar button in both the library view and a movie page (plus the Back button on the movie page), then click the sidebar's close-overlay button (`#sidebarCloseBtn`) to confirm both open and close work instead of starting a window drag, and confirm dragging the empty titlebar space between stats and `Sync` still moves the window.

### Download movie from the details menu (2026-12-06)

- **Change:** `app/src/main/ipc.ts` (`lumex:downloadMovie`) shows a native `dialog.showSaveDialog` parented to the main window, defaulting to `app.getPath("downloads")` plus the movie's original filename, then `app/src/main/jobs.ts` (`enqueueDownloadJob`, `runDownloadJob`) runs `rclone copyto <remote>:<path> <chosen file>` with an args array (no shell), so the crypt remote decrypts straight into the chosen file with no staging copy. The job appears in the sidebar as "Download" with progress, ETA, pause, and stop; URL imports are now labelled "Import".
- **Windows (`Windows 11`, this machine):** `npm run typecheck`, `npm run build`, `npm run test:folders-ui`, and `tests/ipc-renderer-security.cjs` pass. No real Drive transfer or dialog was run.
- **macOS check:** On macOS, open a cloud movie, choose `...` then `Download`, and confirm the Save sheet attaches to the Lumex window, opens in `~/Downloads` with the original filename and extension, and that saving a small fixture file produces a playable copy at that path (Stop mid-transfer must not leave the app hung).

### Sidebar brand Lumex logo and text Home link (2026-12-06)

- **Change:** `app/src/renderer/index.html`, `app/src/renderer/styles.css`, and `app/src/renderer/app.js` wrap the sidebar Lumex icon and wordmark in a `no-drag` button (`#sidebarHomeBtn`) that navigates to Home (closing any open movie page or overlay sidebar, clearing search/folder/filter, and resetting pane scroll to the top).
- **macOS (`macOS`, this machine):** Verified in Electron that `#sidebarHomeBtn` has `appRegion: "no-drag"`, clicking either the logo image or the `Lumex` text navigates back to Home from filtered/searched and movie-page views, and scroll resets to `0`.
- **Windows check:** Launch Lumex on Windows, verify clicking the Lumex logo or text navigates to Home from a movie page or folder, and confirm dragging the empty space to the right of `Lumex` in the sidebar brand row still moves the window.

### Windows library header in topbar caption strip (2026-12-06)

- **Change:** `app/src/renderer/styles.css` (`body.platform-win32 .container > header`) moves the library header (version/update pill, stats bar, drive activity toggle, TV Sharing status pill, and `Sync` button) into the `36px` Windows `titleBarOverlay` caption strip above `.main-pane`, keeping it single-row (`nowrap`) and clearing both the caption buttons (`env(titlebar-area-width)`) and the collapsed `.sidebar-rail`. `design.md` updated to match.
- **macOS (`macOS 27.3`, this machine):** `npm run build` passed. CSS rules are scoped to `body.platform-win32`; macOS layout is unchanged.
- **Windows check:** Run `npm run start` (or `npm run dev`) on Windows 11 and verify in the library view: (1) `v2.0.7`, library stats, and `Sync` sit vertically centered in the 36px topbar without overlapping the minimize/maximize/close buttons, (2) dragging the empty space between stats and `Sync` moves the window, (3) collapsing the sidebar below `960px` slides the header clear of the sidebar toggle button, and (4) opening a movie page hides the topbar header cleanly.

### Playback proxy head cache and Matroska Cues prefetch (2026-12-06)

- **Change:** `app/src/main/playback-range-cache.ts`, used by `handlePlaybackProxyRequest` in `rclone.ts`. After `playMovie` confirms a play (`allowPlaybackPrefetch`), the loopback proxy keeps the first 4 MiB of the two most recent targets in memory, holds the upstream stream that continues it, and requests a Matroska file's Cues as soon as the SeekHead names them. `matroskaCuesOffset` moved to `matroska.ts` and is shared with the Windows broker. Memory only, no disk cache. Metadata probes and Copy URL still stream straight from the backend.
- **Apple Silicon M3, `macOS 27.3` (this machine):** `npm run test:stream` (12/12) passed, including the ranged 403 and quota-abort paths through the cache and a new test that replays mpv's open sequence (`0-4095`, `0-`, Cues, `335622-`) against a fake backend. It checks the bytes and that the first play opens only `bytes=0-` plus the Cues range. `tests/windows-media-broker.cjs` and `tests/media-safety.cjs` passed. Not yet measured on Drive.
- **macOS check still open:** run `npm run dev -- --trace-playback`, play a Drive MKV, and confirm `stream cache: reused the held range` for the Cues and for the return near the start, with no `stream GET` line for those requests.
- **Stream server prewarm:** `lumex:prewarmStream` starts rclone, and on macOS the prewarmed player helper, when a Drive movie's page opens or its Play button is hovered or focused. Covered by `tests/ipc-renderer-security.cjs`. macOS check: open a Drive movie's page, wait 2 s, press Play, and confirm the trace shows `stream server already running`. Windows check: the same, and confirm no extra hidden player starts before Play.
- **Windows check:** the broker reads through the same proxy. Play a Drive MKV with `--trace-playback` and confirm the `broker prefetch range` and the broker range back near the start are answered in well under a second, the header check still rejects a non-video file, and no extra `stream cache GET` opens appear beyond `bytes=0-`, the Cues, and at most one at 4 MiB.

### Hardware-only Deep Clean (2026-12-06)

- **Change:** `app/src/main/remux.ts` no longer falls back to `libx264`/`libx265` for Deep Clean. With no hardware encoder (`DEEP_CLEAN_NEEDS_HARDWARE`) it fails before starting a worker. When VideoToolbox or NVENC fails for a movie, including the Windows raw-frame `GpuEncodeError` path, it fails (`DEEP_CLEAN_HARDWARE_FAILED`) without a software retry or a second download. The software path remains only behind the test-only `softwareEncoderFallback` option, which the native Deep Clean tests use on CI runners without a GPU.
- **Why:** on an Apple Silicon M3 (`macOS 27.3`) a 2-hour 4K HDR movie takes about 1.5 hours with VideoToolbox at 80 Mbps (2.8 hours at an extreme 360 Mbps, 0.5 GiB). Software takes about 6 hours at 2.5 GiB, which is above the remux budget and killed, or about 10 hours at 1.6 GiB with Windows' lean x265 settings.
- **Apple Silicon M3, `macOS 27.3`:** `npm run test:safety` with `LUMEX_TEST_VIDEOTOOLBOX=1 LUMEX_REQUIRE_NATIVE_REMUX=1 LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1` passed (101 passed, 8 Windows-only skips). That includes the new "Deep Clean refuses to start without a hardware encoder" test, the production no-retry checks in "Deep Clean retries from byte zero" and `remux-stream.cjs`, and the real VideoToolbox Deep Clean. `npm run test:headless:built` passed (49/49).
  - **`npm run test:player`:** 47 passed and one failed: "Drive playback checks HDR". That test loads `ipc.js`, which had unrelated uncommitted playback changes at the time. `remux.ts` is not involved.
- **Windows check:** on the RTX 3070 PC, run `LUMEX_REQUIRE_GPU=1 node --test tests/gpu-encode.cjs`. It now also asserts that a failed `--encode-raw` without `softwareEncoderFallback` rejects with "stays Cleaned", selects only `hevc_nvenc`, and leaves no output. On a PC without an NVIDIA GPU, queue a Deep Clean and confirm it fails at once with "Deep Clean needs a hardware video encoder" and the movie stays Cleaned.

### macOS `lumex-sandbox` launcher with kernel memory caps (2026-12-06)

- **Change:**
  - New `app/native/mac/sandbox-launcher.c`, built into `Lumex Player.app/Contents/MacOS/lumex-sandbox` by `app/scripts/build-mac-player.mjs` and checked by `verify-native-player.cjs`.
  - `wrapMacSandbox` in `app/src/main/sandbox.ts` now starts workers through it. Kernel caps come from `MAC_WORKER_KERNEL_MEMORY_MIB` (probe 1536, remux 4096, player 8192 MiB), probes get a 120 s CPU-time limit, and bounded remuxes keep their file-size and CPU limits.
  - Packaged builds fail closed without the launcher.
- **Apple Silicon M3, `macOS 27.3` (this machine):**
  - **Measured peak footprints:** probe 5 MiB; 4K HDR remux 12 MiB; 4K HDR Deep Clean 620 MiB with VideoToolbox, 1.2 GiB with libx264 and 2.7 GiB with libx265 10-bit (above the 2 GiB remux RSS watchdog, a pre-existing issue); Homebrew mpv rendering 4K HDR10 HEVC with VideoToolbox 0.6 GiB. A live `npm run dev` Lumex Player started through `lumex-sandbox` (parent Electron, no `sandbox-exec`) was at 513 MB.
  - **New launcher test:** same PID, Seatbelt active after exec, a 768 MiB burst under a 256 MiB cap is SIGKILLed, other binaries are denied, and a malformed profile or relative path is refused.
  - **Suites:** `npm run test:safety` (99 passed, 8 Windows-only skips, with `LUMEX_TEST_VIDEOTOOLBOX=1 LUMEX_REQUIRE_NATIVE_REMUX=1 LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1`) passed. It covers the launcher test, the real Lumex Player through the launcher (EPERM on `rclone.conf`), bounded-remux `SIGXFSZ`/CPU limits, and the VideoToolbox Deep Clean. `npm run test:player` (48 passed, 2 skipped, with real mpv through the launcher), `npm run test:headless:built` (48/48), `npm run test:stream` (11/11) and `tests/native-mac-session.cjs` (4/4) also passed.
  - **`npm run test:mac-player`:** inconclusive. With the launcher it failed on focus. The original code from before today's changes also failed on this machine around the same time, at a later step ("HTTP playback after core reuse failed"), while the desktop was in use and a `npm run dev` session was rebuilding the helper. The automated GUI test has not yet passed through the launcher.
- **Still to check:**
  - On an idle Mac, `npm run test:mac-player`.
  - A packaged DMG install: play a local and a Drive movie, run a Drive ffprobe and an upload's Clean container, and check that `ps` shows workers parented to Lumex with no `sandbox-exec`.
- **Windows:** `wrapMacSandbox` returns the bare command on `win32`, and no Windows code changed. Run `npm run test:win-sandbox`.

### macOS Seatbelt exec pinning (2026-12-06)

- **Change:** `app/src/main/sandbox.ts` replaced `(allow process-exec*)` in the player and FFmpeg profiles with a single `process-exec` literal for the canonicalized worker binary. The FFmpeg profile also limits `file-read-metadata` to its readable paths and their ancestors. The player profile keeps unrestricted metadata (see roadmap item 3). `app/src/main/player.ts` and `app/src/main/native-mac-player.ts` pass it as `executable`, and FFmpeg tools reuse `ffprobeBin`.
- **Apple Silicon M3, `macOS 27.3` (this machine):** `npm run test:safety` with `LUMEX_TEST_VIDEOTOOLBOX=1 LUMEX_REQUIRE_NATIVE_REMUX=1 LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1` (98 passed, 8 Windows-only skips, including the new `assertExecPinned` checks for Lumex Player and `ffprobe`), `LUMEX_TEST_VIDEOTOOLBOX=1` Deep Clean (`hevc_videotoolbox` through `launchRemuxTool`), the `ulimit` remux limits test, `npm run test:mac-player` (sandboxed Lumex Player playback, loopback HTTP, fullscreen, seek; on the final player profile it passed once and failed once on focus while the Mac was in use. No clean baseline of the original code was run, so a regression is not ruled out. Rerun it once on an idle Mac), Homebrew `mpv` playing the fixture under the pinned player profile, `npm run test:player` (48 passed, 2 skipped), and `npm run test:headless:built` (48/48) all passed. This also closes the earlier "macOS pending" note to run `test:headless:built` and `test:safety` on a Mac.
- **Not yet checked:** `npm run test:mac-player` on an idle Mac (above), and a packaged `/Applications/Lumex.app` build, where the helper path contains a space and lives inside the app bundle. Install a DMG built from this change, play a movie, and run a Drive ffprobe.
- **Windows:** `wrapMacSandbox` does nothing on `win32`, and no Windows code changed. Run `npm run test:win-sandbox` to confirm nothing else moved.

### Windows CFG, CET shadow stacks, legacy profile cleanup, media provenance, and Clean-container-always uploads (2026-12-06)

- **CFG & CET shadow stacks:** `app/scripts/build-windows-ffmpeg.sh` / `.ps1`, `app/scripts/build-windows-sandbox.ps1`, `.github/workflows/ci.yml`, and `.github/workflows/release.yml` switched to MSYS2 CLANG64 (`clang` + `lld`, with MSVC `/guard:cf /GUARD:CF /CETCOMPAT` support in `build-windows-sandbox.ps1`), compiling minimal static FFmpeg 9.1 (`ffmpeg.exe`/`ffprobe.exe`, ~36 MiB each, zero forbidden DLL imports) and all native Windows binaries (`LumexMediaSandbox.exe`, `LumexMpvStream.dll`, `LumexPlayerPrototype.exe`, `LumexSandboxCheck.exe`) with `IMAGE_DLL_CHARACTERISTICS_GUARD_CF` and `IMAGE_DLL_CHARACTERISTICS_EX_CET_COMPAT`. `app/native/windows/media-sandbox.cpp` passes a 2-element `DWORD64[2]` mitigation policy: `CONTROL_FLOW_GUARD_ALWAYS_ON` + `CET_USER_SHADOW_STACKS_ALWAYS_ON` on every worker, plus `STRICT_CONTROL_FLOW_GUARD_ALWAYS_ON`, `CET_USER_SHADOW_STACKS_STRICT_MODE`, and `BLOCK_NON_CET_BINARIES_ALWAYS_ON` on strict non-GUI workers (`probe`, `remux`, `--remux-pipe`). `app/native/windows/sandbox-check.cpp` and `app/tests/process-isolation.cjs` assert PE metadata and runtime CFG/CET policies.
- **GPU encoder LPAC:** Moved `--encode-raw` from standard AppContainer into LPAC with only `{registryRead}` (minimal capability confirmed on RTX 3070 `WinSta0\Default`: `lpac (no caps)` exited `0xC0000005`, `lpac (registryRead)` exited `0`). All four Windows worker roles now enforce `PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT`.
- **Legacy `v1` AppContainer cleanup:** `removeStaleProfiles()` in `app/native/windows/media-sandbox.cpp` sweeps legacy fixed `v1` profiles (`Lumex.*.v1`, `GWatch.*.v1`) alongside stale per-launch profiles. Verified on this host: all 7 legacy `lumex.*.v1` / `gwatch.*.v1` entries were removed from `HKCU\...\AppContainer\Mappings` and `%LOCALAPPDATA%\Packages`.
- **Media binary provenance & scheduled update checks:** Added `app/scripts/media-provenance.mjs`, `app/tests/media-provenance.cjs`, and `.github/workflows/check-media-binaries.yml`, wired `.github/workflows/release.yml` to append `## Bundled Windows media binaries` to GitHub release notes, and bumped pinned Windows `libmpv` to `shinchiro/mpv-winbuild-cmake` `20261204` (`97f1d50712`, SHA-256 verified).
- **Clean-container-always uploads:** Removed the dead Original-mode ingest branch from `app/src/main/jobs.ts`, forwarded `uploadDeepCleanCheck` on drag-and-drop uploads in `app/src/renderer/app.js`, and aligned `app/tests/rclone-rc-auth.cjs`, `app/tests/ipc-renderer-security.cjs`, `app/tests/local-library.cjs`, `design.md`, and `docs/media-safety.md`.
- **Windows 11 Pro (this machine, i5-10400F non-CET CPU, RTX 3070, `WinSta0\Default`):** `npm run build:win-ffmpeg`, `npm run build:win-sandbox -- -WithTest -PlayerPrototype`, full `npm run test:win-sandbox` (native player on `libmpv` `20261204` + AppContainer/LPAC on all 4 roles + CFG/CET + PE headers + ffprobe + strict remux), `LUMEX_REQUIRE_GPU=1 node --test tests/gpu-encode.cjs` (2/2 passed in 4.5 s with `--encode-raw` in LPAC `{registryRead}` + CFG/CET compat), `npm run test:headless:built` (47/47), `release-assets.cjs` + `mac-signature.cjs` + `ship.cjs` + `media-provenance.cjs`, `npm run test:stream` (10/10), `npm run test:player` (49 passed, 1 macOS skip), and `npm run test:safety:built` (`LUMEX_REQUIRE_NATIVE_REMUX=1`, `LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1`) all passed. Also confirmed strict mode actively rejects pre-CFG/CET `ffmpeg.exe` (`0x679`), and verified packaged Windows in-app auto-update (`v2.0.6` → `v2.0.7`, plus follow-up fix disabling private-GitHub differential `.blockmap` downloads in `app/src/main/updater.ts`).
- **Windows pending (CET-capable CPU):** On an 11th-gen+ Intel or AMD Zen 3+ CPU, run `npm run test:win-sandbox` to confirm `EnableUserShadowStack=1` and `EnableUserShadowStackStrictMode=1`.
- **macOS:** `app/src/main/jobs.ts`, `app/src/renderer/app.js`, and shared tests (`rclone-rc-auth.cjs`, `ipc-renderer-security.cjs`, `local-library.cjs`) are cross-platform. `npm run test:headless:built` (48/48) and `npm run test:safety` passed on Apple Silicon M3, `macOS 27.3`, on 2026-12-06.

### Windows player Fluent HUD (2026-12-06)

- Windows-only Fluent HUD typography and windowed caption polish in `app/native/windows/player-caption.h`, `app/native/windows/player-glass.h`, `app/native/windows/player-hud.h`, and `app/native/windows/player-prototype.cpp` (increased windowed top-left title to 16 DIP, upgraded Regular HUD/inspector labels to Semibold and headings/selected items to Bold, and switched layered text rendering to `TextRenderingHintAntiAliasGridFit`).
- **Windows 11 Pro (this machine):** `npm run build:win-sandbox -- -PlayerPrototype`, `npm run test:player` (49 passed, 1 macOS skip), and interactive Fluent HUD verification via `npm run dev:win-player` passed.
- **macOS check:** none needed (Windows-only).

### Windows bundled minimal FFmpeg, ACG, and win32k lockdown (2026-12-06)

- Reproducible Windows build (`app/scripts/build-windows-ffmpeg.ps1` + `.sh`, wired into `.github/workflows/ci.yml`, `.github/workflows/release.yml`, and `app/scripts/verify-native-player.cjs`) produces static GPL-3.0-only FFmpeg 9.1 `ffmpeg.exe` and `ffprobe.exe` (~39 MiB each, SHA-256 verified tarball) with only the allowed demuxers/muxers/decoders/encoders/parsers/BSFs/filters, `hevc_nvenc`, and `file`/`pipe`/`fd` protocols. Disables `HAVE_COMMANDLINETOARGVW`/`-lshell32`, all devices, and all network protocols; import audit confirms only `KERNEL32.dll`, `ADVAPI32.dll`, `bcrypt.dll`, and UCRT API sets.
- `app/native/windows/media-sandbox.cpp` enables `PROHIBIT_DYNAMIC_CODE_ALWAYS_ON` (ACG) and `WIN32K_SYSTEM_CALL_DISABLE_ALWAYS_ON` on all strict non-GUI workers (`probe`, `remux`, `--remux-pipe`). `app/src/main/config.ts` locks packaged Windows builds to `resources/bin/{ffmpeg,ffprobe}.exe` only, ignoring `PATH` and `LUMEX_FFMPEG_BIN`/`LUMEX_FFPROBE_BIN`. `app/src/main/dlna-transcode.ts` replaces `lavfi` in `canRunEncoder` with a piped `rawvideo` frame.
- **Windows 11 Pro (this machine, RTX 3070, `WinSta0\Default`):** `npm run build:win-ffmpeg`, `npm run build:win-sandbox -- -WithTest`, full `npm run test:win-sandbox` (ACG + blocked RWX `VirtualAlloc` + win32k lockdown verified in `probe` and `remux`), `node --test tests/gpu-encode.cjs`, `dlna-security.cjs`, `test:stream` (10/10), and `test:player` (49 passed, 1 macOS skip) all passed.
- **macOS pending:** `canRunEncoder` in `app/src/main/dlna-transcode.ts` and test fixtures in `app/tests/` are shared across OSes; on Apple Silicon macOS, run `npm run test:safety` and confirm `detectDlnaVideoEncoder` still selects `hevc_videotoolbox` and native remux/Deep Clean tests pass.

### Windows player LPAC (2026-12-06)

- Windows-only change in `app/native/windows/media-sandbox.cpp`, `app/src/main/windows-player.ts`, and `app/native/windows/sandbox-check.cpp`: runs the Windows player in LPAC by default (`PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT`) with `{lpacCom, lpacMedia, registryRead}`, and stages bundled subtitle fonts (`assets/fonts/*.ttf|otf|ttc`) read-only into `workspace\fonts`.
- **Windows 11 Pro (this machine, RTX 3070, 240 Hz HDR display):** `npm run test:win-sandbox` passed on `WinSta0\Default` (all 4 roles including `ALL APPLICATION PACKAGES` denial, exact LPAC capabilities, WASAPI `IAudioClient::Initialize`, DirectWrite font face loading, read-only staged `Inter.ttf`, and inherited pipes). Manual 4K 10-bit HEVC HDR (`bt.2020`/`pq`, 1100 nits, 44.6 Mbps) played with `current-vo=gpu-next`, `pixelformat=d3d11`, `hwdec-current=d3d11va`, TrueHD 7.1 WASAPI (`0.000 s` A/V sync), 50.1 s buffer, and 0 dropped/decoder frames.
- **macOS check:** none needed (Windows-only).

### Background Deep Clean queue (2026-12-05)

- Deep Clean runs in a persistent, one-at-a-time background queue (`deep-clean-queue.json`) after inline Clean container upload. Strict decoder uses `-threads 0` on Windows (22.5–25.5 fps at 4K 10-bit HEVC on RTX 3070).
- **Windows pending:** verify a real Drive movie through the background Deep Clean queue (including quitting mid-run and relaunching) and the "Only start when nothing is playing" setting during live playback.
- **macOS pending:** upload the 60 s fixture with **Deep clean** selected; confirm Cleaned → Deep Cleaned, VideoToolbox in job log, RSS < 2 GiB / CPU < 50%, and Cmd+Q mid-run returning the entry to Queued with no orphan `.lumex-clean-*.stage.mkv`.

### Default playback audio, Movie page, and Add Movie dialog (2026-12-06)

- **Windows:** verified default English audio selection over French container default, backdrop shuffle/loading, and Add Movie dialog smoke checks.
- **macOS pending:**
  - Play a bilingual movie with French original-language metadata in the native player, switch to an English-original movie while reusing the player, and confirm Audio selection follows metadata.
  - Open a movie with multiple backdrops, return to the library, reopen, and verify the opening backdrop shuffles and carousel arrows work.
  - Open Add Movie below sidebar search and with `N`, switch all four sources, open the local picker, confirm `Escape` returns focus, and check scrolling in a short window.

### Original-language tracks in audio/subtitle menus (2026-12-06)

- The native track menus show English, Swedish, untagged tracks, and the title's original language (mpv `alang`, from TMDB) by default. The toggle reads "Show English / Swedish / <Language>" when the original language is something else.
- **Windows (this machine):** compiled the new `preferredTrackLanguage`/`visibleTracks` checks from `app/tests/windows-track-menu.cpp` and they passed (`fra`/`fre` match `fr`, `jpn` matches `ja`, toggle label). `player-prototype.cpp` passes `-fsyntax-only`. Note that the rest of `windows-track-menu.cpp` is stale: it calls `layout(bool,bool)`, `popupAlpha`, and `paintBitmap`, which no longer exist.
- **macOS pending:** run `npm run test:track-labels`, then play a French-original movie with English/French/German audio and subtitles in the native player. Confirm French shows without "Show all tracks", German stays hidden, and an English-original movie reusing the player hides French again.

### Inset main pane card (2026-12-06)

- **Change:** `app/src/renderer/styles.css` puts the sidebar on an opaque base layer and turns `.main-pane` into an inset, rounded, self-scrolling card. `app.js` reads and restores the library scroll position on the pane instead of the window. The titlebar fades moved to a `::before` on the card's top edge.
- **Windows (this machine):** `npm run test:folders-ui` passes the updated layout, scroll restoration, and dialog scroll-lock checks. It then stops on the existing `activeElement.dataset.idx` focus assertion, which also failed before this change. Screenshots of the library and the movie page checked.
- **Windows caption strip:** on Windows the card starts below the native caption buttons (`--pane-top: env(titlebar-area-height, 36px)`) so they sit on the base layer. Windows check: the buttons don't overlap the card's corner in windowed or maximized mode, at 100% and 150% display scale.
- **Translucent blurred base layer:** `app/src/main/index.ts` uses `backgroundColor: "#00000000"` with `vibrancy: "under-window"` (`visualEffectState: "followWindow"`) on macOS and `backgroundMaterial: "acrylic"` on Windows, tinted by `--base: rgba(0, 0, 0, 0.6)` on macOS and `rgba(0, 0, 0, 0.85)` on Windows (`#000000` with `prefers-reduced-transparency: reduce`) so Windows DWM acrylic matches macOS luminance and stays at or below `--pane-bg`. `html` stays transparent so `html` and `body` don't double-composite.
- **Windows check (translucent base, pending after `0.85` tint update; edited on macOS):** on Windows 11, open Lumex over a bright window and over the desktop, in windowed and maximized mode, and confirm the sidebar and caption strip match macOS darkness (at or darker than the `#0e0e0e` main pane card) while still showing subtle acrylic blur, readable sidebar text, no flash on resize, crisp native caption buttons, and that expanding `More` shows `Archived` directly on the translucent sidebar with no opaque dark backing and translucent hover highlights.
- **macOS check:** with the sidebar docked, confirm the traffic lights sit on the subtly blurred dark base layer, the card's lit top border is crisp all the way across with no dark titlebar fade over it, and dragging the 10px strip above the card moves the window. Below 960px, confirm the traffic lights and the rail sit cleanly over the card's top-left corner and the overlay sidebar blurs cleanly.

### Navigation and loading motion (2026-12-06)

- **Change:** `app/src/renderer/app.js` and `styles.css` add a movie-page exit (a cloned snapshot drops out of the pane in a fixed, clipped overlay), library view fade-ins, first-load poster/backdrop fades with shimmer, a description skeleton, dialog entry/exit via `@starting-style` and `allow-discrete`, and menu scale-ins. All are gated on `prefers-reduced-motion`.
- **Windows (this machine):** `npm run build` passes. In the current shared working tree, `npm run test:folders-ui` reaches the folder plus-icon alignment assertion and fails there with or without the motion CSS; HEAD stops earlier, on the `activeElement.dataset.idx` focus assertion, which stays intermittent. Offscreen captures checked: the Back snapshot is clipped to the card, the fixed caption header holds its place, the backdrop fades up from black, and Settings fades in.
- **macOS check (done, 2026-12-06):** over the vibrancy base, open a movie and press Back. Confirm that the snapshot stays clipped inside the card's rounded corners, with no flash of the translucent base around it, and that the library fades in underneath. Then open and close Settings, and confirm the backdrop blur fades in and out. Finally, turn on Reduce Motion and confirm that every transition is instant.
- **Status:** done on Windows and macOS (2026-12-06).

### Movie page File details scroll (2026-12-06)

- **Change:** `app/src/renderer/app.js` makes **File details** smoothly scroll only `.main-pane` (instant under Reduce Motion) instead of using `scrollIntoView`. That call also scrolled the clipped document and pushed the hero controls under the native window controls.
- **Windows (this machine):** `npm run test:folders-ui` now waits for the details section and asserts that the document scroll stays at 0. With the old code, it fails on that assertion. The suite still stops later at the existing folder plus-icon alignment check.
- **macOS check:** open a movie, choose ⋯ → File details, and confirm that the page glides down to the details. Then scroll back up and confirm that the backdrop arrows and ⋯ button sit in their usual place, clear of the traffic lights.

### Windows pane height and collapsible File details (2026-12-06)

- **Change:** `app/src/renderer/styles.css` recomputes `--pane-height` in `body.platform-win32`. The `:root` value was already resolved with the default 10px `--pane-top`, so on Windows the pane ran past the bottom of the window by the caption-strip difference, hiding its bottom inset and rounded corners. **File details** on the movie page is now a collapsed summary row that expands into a spec sheet.
- **Windows (this machine):** in an Electron probe with Lumex's window options and 1.08 zoom, the pane bottom moved from 664px (window height 650px) to 640px. `npm run test:folders-ui` passes the new collapsed File details assertions and still stops at the existing folder plus-icon alignment check.
- **macOS check:** macOS never overrides `--pane-top`, so the pane should be unchanged. Confirm it still has a 10px inset and rounded corners at the bottom, and that File details expands from both its row and ⋯ → File details.

### Sidebar jobs (2026-12-06)

- **Change:** `app/src/renderer/index.html`, `app.js` and `styles.css` move transfers and the Deep Clean queue out of the main pane into a jobs area at the bottom of the sidebar (one full card for the selected job, then compact rows that scroll after three), widen the sidebar from 240px to 264px, and move **Only start when nothing is playing** into Settings.
- **Windows (this machine):** `npm run build`, `node --test tests/ipc-renderer-security.cjs` and `npm run test:folders-ui` pass. The folders UI test drives fixture jobs (running upload, paused download, queued upload, queued and failed Deep Cleans) and checks that the running job is selected first, that rows past three scroll, that selecting a row swaps the card, and that the pick survives a poll. An offscreen capture showed the card, bar and rows fitting the 264px sidebar. Not checked against a real rclone transfer.
- **macOS check:** with a real upload running, confirm the brand row still clears the traffic lights at 264px, the jobs card sits above `More` without crowding the navigation on a short window, the poster loads, and Pause, Stop and row selection work. Below 960px, confirm the overlay sidebar shows the same jobs area.

### Seek index for streamed uploads (2026-12-06)

- **Change:** FFmpeg cannot seek back in the upload pipe, so streamed Matroska had no Cues and an unknown-size Segment. mpv then seeks by reading every cluster up to the target. A resume 12 minutes into a 69.5 GB movie never loaded. `app/src/main/matroska-index.ts` now follows the stream during upload and appends Cues plus a trailing SeekHead after the last cluster. When a confirmed play's header has no Cues entry, `PlaybackRangeCache` reads the last 16 KiB and rewrites the SeekHead (in its Void padding) and the Segment size in memory, before the player gets any bytes. A file without the trailer is reported, and a resume into it is stopped with an explanation.
- **Windows (this machine):** `node --test tests/matroska-index.cjs` checks that the appended Cues match FFmpeg's own seekable-file Cues and that the proxy patches the header. Through the real range cache with the bundled mpv 0.42 (`--start=540` on a 10-minute 160 MB clip), the patched file read 20 MiB, the same as an FFmpeg seekable file. The unindexed file read 154 MiB. Not yet checked: a real Drive upload and resume, and DLNA (which reads files without this proxy).
- **macOS check:** upload a short local clip with Clean, then play it from Drive in the native Mac player and resume or seek to 90%. The trace should show `stream cache: pointed the header at the Cues appended by the streaming upload`, and the seek should open one range near the target, not read through the file.

### Standard seek index for streamed uploads (2026-12-06)

- **Change:** `app/src/main/matroska-index.ts` (`reserveMatroskaIndex`) and `remux.ts` (`reservedCuesOffset`). A lossless streamed remux with a known source size now points the header's SeekHead at a reserved Cues position before any byte is uploaded, then fills up to it with a Void and writes the Cues there, so the uploaded MKV is standard. Deep Clean, unknown-size URLs and overruns keep the appended Cues. The Segment size stays unknown. Lab notes: the remux output is byte-deterministic apart from random UIDs; FFmpeg and mpv ignored the old appended Cues.
- **Windows (this machine):** `node --test tests/matroska-index.cjs` (11/11) and `tests/process-isolation.cjs` pass. Eight mock movies (H.264/HEVC 10-bit, AAC, AC3, E-AC3, TrueHD laced and unlaced, DTS, FLAC, PCM, SRT/ASS, a 20 MB font, chapters; MKV, MP4, MPEG-TS) went through the real `remuxToStream`; all got the reserved index, with filler of 1.3–5.9 MB, plus 21 MB for the dropped font. On a 30-minute 2.8 GB result served over HTTP, a seek to 25:00 read 13 MB in FFmpeg and 16 MB in the bundled mpv, against about 2,330 MB for the appended layout. Not yet checked: a real Drive upload and DLNA.
- **macOS check:** upload a short local clip with Clean, download it decrypted with `rclone copy`, and run `ffprobe -v debug` on it: the Cues should be read from the header's SeekHead. Then seek to 90% in the native Mac player and in IINA or VLC, and confirm each jump opens one range near the target.

### Ambient base-layer glow (2026-12-06)

- **Change:** `app/src/renderer/index.html`, `styles.css`, and `app.js` add `.ambient-glow`, three slowly drifting radial color fields on the base layer behind the sidebar. Library views use faint blue/violet/rose; a movie page samples three colors from the visible TMDB backdrop (a w300 copy drawn into a 24×14 canvas, which needs TMDB's `Access-Control-Allow-Origin: *`) and crossfades as the hero rotates.
- **Windows (this machine):** `npm run build` and `npm run test:folders-ui` pass. Offscreen captures show the glow only on the base around the card (the pane stays opaque), and sampling a TMDB image returns the expected hues. The glow sits above the DWM acrylic tint, so it is not dimmed by the 85% base tint.
- **Window drag trails:** on Windows acrylic, the drifting glow left colored trails while the window was dragged. The main process now sends `lumex:window-moving` (from `will-move`/`move`/`will-resize`/`resize`, cleared 300ms after the last event) and the renderer pauses the drift. Needs a manual drag check on Windows; if trails remain with the drift paused, hide the glow during the drag instead.
- **macOS check:** over vibrancy, confirm that the glow stays subtle (13% on library views, 20% on movie pages), that the fields slowly travel around the window (sidebar, top bar under the traffic lights, right and bottom gaps) without ever looking busy, and doesn't wash out the sidebar labels, and that it shifts color when a movie's backdrop rotates. Then turn on Reduce Motion and confirm the fields stop drifting.

### Faster startup and library art (2026-12-06)

- **Change:** `app/src/main/index.ts` drops the 500 ms minimum splash; `index.html` keeps showing the same splash until the library loads. `windows-private-paths.ts` (`protectWindowsStartupPaths`) now protects the startup paths with async `execFile` calls, each directory before the files in it, and the data and rclone chains in parallel. Before, up to six blocking `spawnSync` calls ran at about 22 ms each. The library payload carries cached TMDB card art (`cardArt`), so Home cards paint without one description IPC call per card. Sync exchanges that change nothing no longer reload the library. IMDb ratings are kept in `imdb-ratings.json` (id → rating), so a new session doesn't download the 8.8 MB ratings dataset again. After a day the dataset is fetched again in the background and the saved titles are refreshed one at a time (≤10 ms per lookup in the 30 MB dataset), yielding between titles. Identical TMDB requests share one response for 10 minutes.
- **Windows (this machine):** `tests/process-isolation.cjs` "Windows private ACLs…" passes with the async version. `movie-description.cjs`, `imdb-ratings.cjs`, the sync suites, and `test:folders-ui` (HEAD plus only these changes) pass. Not yet checked: the packaged app's end-to-end startup time, measured with the installed build closed. Also not checked: whether the splash now flashes. Init is fast enough that `startup.html` may be replaced before it paints, so launch the packaged app and confirm the window never shows a blank frame before the icon.
- **macOS check:** `protectWindowsStartupPaths` returns at once on macOS. Launch the packaged app and confirm the startup splash hands off to the library with no blank frame between `startup.html` and `index.html`, and that Home cards show their backdrops and logos on first paint.

### Mouse Back through sidebar views (2026-12-06)

- **Change:** `app/src/renderer/app.js` keeps a `viewHistory` stack of sidebar views (filters and folders) visited since Home. Mouse Back (DOM `auxclick` button 3, the native `browser-backward` app-command, or the `BrowserBack` key) closes an open movie page first, then retraces the sidebar route one view at a time and stops at Home. Clicking Home clears the route. Because Windows delivers one mouse Back press both as an `auxclick` and as an app-command, a press from a different source within 150 ms of the last one is dropped.
- **Windows (this machine):** `npm run build` and `npm run test:folders-ui` pass, including synthetic auxclick/IPC back presses through Recent → Favorites → Home. Not yet checked: a physical mouse Back press in the running app (confirm one press steps back exactly one view).
- **macOS check:** macOS has no app-command, so a mouse's Back button should arrive only as `auxclick` button 3. With a multi-button mouse, go Home → Favorites → a folder and press Back twice; confirm it returns to Favorites, then Home. Then repeat the route with a two-finger swipe right (System Settings → Trackpad → Swipe between pages set to two fingers) and with the three-finger setting, which arrives as the main-process `swipe` event (`left` = Back). Confirm one swipe steps back exactly one view, momentum doesn't trigger a second step, and a swipe over a Home row that is scrolled sideways scrolls the row instead.
- **Touchpad swipe (added later):** `app.js` treats a two-finger swipe right (wheel gesture with at least 150 px of negative `deltaX`, mostly horizontal, Ctrl/Shift excluded) as Back. A gesture ends after 220 ms without wheel events, and each gesture can step back only once. If the gesture starts over an element that can still scroll left (Home row strips), it is ignored. `npm run test:folders-ui` covers synthetic wheel swipes on Windows. Not yet checked: a real Windows precision touchpad.

## Remaining open platform checks

| Area | Platform | Next check |
| --- | --- | --- |
| Playback priority during imports | Windows & macOS | Play a Drive movie while importing a remote video on a constrained connection; confirm the import yields as the buffer drops and resumes when it refills or playback closes. |
| Packaged DMG install & update check | macOS | On `v2.0.7` (or next published release), verify fresh arm64 DMG install and update check on macOS. |
| macOS HDR display prompt & playback | macOS | On an HDR-capable Mac display, verify the Displays settings prompt, cancel/continue flow, HDR output, and subtitle readability. |
| macOS English/Swedish track filtering | macOS | Run `npm run test:track-labels` and `npm run test:mac-player`, then test English/Swedish/French/unknown tracks with Show all tracks toggle in windowed and fullscreen modes. |
| macOS collapsible sidebar & movie page | macOS | Narrow window below 960px, verify rail toggle clears traffic lights, overlay sidebar slides under traffic lights, and Back / scroll restoration work on the movie page. |
| Ambient base glow | macOS | Over vibrancy, confirm the glow stays subtle behind the sidebar labels and follows backdrop rotation on the movie page. |
| Mouse Back & touchpad swipe through sidebar views | Windows & macOS | With a physical mouse Back button and a two-finger touchpad swipe right (plus macOS three-finger), confirm each press or swipe steps back exactly one view and ends at Home. |
