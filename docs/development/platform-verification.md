# Windows and macOS verification

Use this page to hand off platform checks for Windows-first and macOS-first work, including small desktop changes. Record the affected behavior, the evidence available, and the smallest check that can close the gap. macOS support is Apple Silicon (`arm64`) only; Intel Macs are unsupported.

## Confirmed platform differences

- **Player architecture.** Windows plays through the native Win32 player (`LumexPlayerPrototype.exe` with `libmpv-2.dll`) in LPAC (`lpacCom`, `lpacMedia`, `registryRead`) with read-only staged bundled fonts (`Inter.ttf`). Installers bundle the player, `libmpv-2.dll`, `LumexMediaSandbox.exe`, `LumexMpvStream.dll`, and pinned minimal static `ffmpeg.exe`/`ffprobe.exe` in `resources/bin`. macOS uses the bundled native **Lumex Player** (`libmpv` + Vulkan/Metal) in Seatbelt.
- **Worker containment.** Windows uses per-launch LPAC AppContainer profiles on every worker (no `ALL APPLICATION PACKAGES` access), Job Objects (kernel-enforced memory and CPU-rate caps), CFG + CET shadow stacks, and ACG (`PROHIBIT_DYNAMIC_CODE`) + `WIN32K_SYSTEM_CALL_DISABLE` + strict CFG/CET on strict non-GUI workers (`ffprobe`, remux, Deep Clean decoder/muxer); the player runs in LPAC `{lpacCom, lpacMedia, registryRead}` and the raw-frame GPU encoder runs in LPAC `{registryRead}` (both with CFG + CET compat mode). macOS uses Seatbelt, a parent RSS and reactive `SIGSTOP`/`SIGCONT` CPU-rate watchdog (768 MiB / 25% probe, 2 GiB / 50% remux, 4 GiB / 75% player), and `ulimit` file-size/CPU-time limits for bounded remuxes. See [security roadmap](security-roadmap.md).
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

### Windows CFG, CET shadow stacks, legacy profile cleanup, media provenance, and Clean-container-always uploads (2026-12-06)

- **CFG & CET shadow stacks:** `app/scripts/build-windows-ffmpeg.sh` / `.ps1`, `app/scripts/build-windows-sandbox.ps1`, `.github/workflows/ci.yml`, and `.github/workflows/release.yml` switched to MSYS2 CLANG64 (`clang` + `lld`, with MSVC `/guard:cf /GUARD:CF /CETCOMPAT` support in `build-windows-sandbox.ps1`), compiling minimal static FFmpeg 9.1 (`ffmpeg.exe`/`ffprobe.exe`, ~36 MiB each, zero forbidden DLL imports) and all native Windows binaries (`LumexMediaSandbox.exe`, `LumexMpvStream.dll`, `LumexPlayerPrototype.exe`, `LumexSandboxCheck.exe`) with `IMAGE_DLL_CHARACTERISTICS_GUARD_CF` and `IMAGE_DLL_CHARACTERISTICS_EX_CET_COMPAT`. `app/native/windows/media-sandbox.cpp` passes a 2-element `DWORD64[2]` mitigation policy: `CONTROL_FLOW_GUARD_ALWAYS_ON` + `CET_USER_SHADOW_STACKS_ALWAYS_ON` on every worker, plus `STRICT_CONTROL_FLOW_GUARD_ALWAYS_ON`, `CET_USER_SHADOW_STACKS_STRICT_MODE`, and `BLOCK_NON_CET_BINARIES_ALWAYS_ON` on strict non-GUI workers (`probe`, `remux`, `--remux-pipe`). `app/native/windows/sandbox-check.cpp` and `app/tests/process-isolation.cjs` assert PE metadata and runtime CFG/CET policies.
- **GPU encoder LPAC:** Moved `--encode-raw` from standard AppContainer into LPAC with only `{registryRead}` (minimal capability confirmed on RTX 3070 `WinSta0\Default`: `lpac (no caps)` exited `0xC0000005`, `lpac (registryRead)` exited `0`). All four Windows worker roles now enforce `PROCESS_CREATION_ALL_APPLICATION_PACKAGES_OPT_OUT`.
- **Legacy `v1` AppContainer cleanup:** `removeStaleProfiles()` in `app/native/windows/media-sandbox.cpp` sweeps legacy fixed `v1` profiles (`Lumex.*.v1`, `GWatch.*.v1`) alongside stale per-launch profiles. Verified on this host: all 7 legacy `lumex.*.v1` / `gwatch.*.v1` entries were removed from `HKCU\...\AppContainer\Mappings` and `%LOCALAPPDATA%\Packages`.
- **Media binary provenance & scheduled update checks:** Added `app/scripts/media-provenance.mjs`, `app/tests/media-provenance.cjs`, and `.github/workflows/check-media-binaries.yml`, wired `.github/workflows/release.yml` to append `## Bundled Windows media binaries` to GitHub release notes, and bumped pinned Windows `libmpv` to `shinchiro/mpv-winbuild-cmake` `20261204` (`97f1d50712`, SHA-256 verified).
- **Clean-container-always uploads:** Removed the dead Original-mode ingest branch from `app/src/main/jobs.ts`, forwarded `uploadDeepCleanCheck` on drag-and-drop uploads in `app/src/renderer/app.js`, and aligned `app/tests/rclone-rc-auth.cjs`, `app/tests/ipc-renderer-security.cjs`, `app/tests/local-library.cjs`, `design.md`, and `docs/media-safety.md`.
- **Windows 11 Pro (this machine, i5-10400F non-CET CPU, RTX 3070, `WinSta0\Default`):** `npm run build:win-ffmpeg`, `npm run build:win-sandbox -- -WithTest -PlayerPrototype`, full `npm run test:win-sandbox` (native player on `libmpv` `20261204` + AppContainer/LPAC on all 4 roles + CFG/CET + PE headers + ffprobe + strict remux), `LUMEX_REQUIRE_GPU=1 node --test tests/gpu-encode.cjs` (2/2 passed in 4.5 s with `--encode-raw` in LPAC `{registryRead}` + CFG/CET compat), `npm run test:headless:built` (47/47), `release-assets.cjs` + `mac-signature.cjs` + `ship.cjs` + `media-provenance.cjs`, `npm run test:stream` (10/10), `npm run test:player` (49 passed, 1 macOS skip), and `npm run test:safety:built` (`LUMEX_REQUIRE_NATIVE_REMUX=1`, `LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1`) all passed. Also confirmed strict mode actively rejects pre-CFG/CET `ffmpeg.exe` (`0x679`), and verified packaged Windows in-app auto-update (`v2.0.6` → `v2.0.7`, plus follow-up fix disabling private-GitHub differential `.blockmap` downloads in `app/src/main/updater.ts`).
- **Windows pending (CET-capable CPU):** On an 11th-gen+ Intel or AMD Zen 3+ CPU, run `npm run test:win-sandbox` to confirm `EnableUserShadowStack=1` and `EnableUserShadowStackStrictMode=1`.
- **macOS pending:** `app/src/main/jobs.ts`, `app/src/renderer/app.js`, and shared tests (`rclone-rc-auth.cjs`, `ipc-renderer-security.cjs`, `local-library.cjs`) are cross-platform; on Apple Silicon macOS, run `npm run test:headless:built` and `npm run test:safety`.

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

## Remaining open platform checks

| Area | Platform | Next check |
| --- | --- | --- |
| Playback priority during imports | Windows & macOS | Play a Drive movie while importing a remote video on a constrained connection; confirm the import yields as the buffer drops and resumes when it refills or playback closes. |
| Packaged DMG install & update check | macOS | On `v2.0.7` (or next published release), verify fresh arm64 DMG install and update check on macOS. |
| macOS HDR display prompt & playback | macOS | On an HDR-capable Mac display, verify the Displays settings prompt, cancel/continue flow, HDR output, and subtitle readability. |
| macOS English/Swedish track filtering | macOS | Run `npm run test:track-labels` and `npm run test:mac-player`, then test English/Swedish/French/unknown tracks with Show all tracks toggle in windowed and fullscreen modes. |
| macOS collapsible sidebar & movie page | macOS | Narrow window below 960px, verify rail toggle clears traffic lights, overlay sidebar slides under traffic lights, and Back / scroll restoration work on the movie page. |
