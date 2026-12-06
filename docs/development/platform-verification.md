# Windows and macOS verification

Use this page to hand off platform checks for Windows-first and macOS-first work, including small desktop changes. Record the affected behavior, the evidence available, and the smallest check that can close the gap. macOS support is Apple Silicon (`arm64`) only; Intel Macs are unsupported.

## Confirmed platform differences

- **Player architecture.** Windows plays through the native Win32 player (`LumexPlayerPrototype.exe` with `libmpv-2.dll`) in LPAC (`lpacCom`, `lpacMedia`, `registryRead`) with read-only staged bundled fonts (`Inter.ttf`). Installers bundle the player, `libmpv-2.dll`, `LumexMediaSandbox.exe`, `LumexMpvStream.dll`, and pinned minimal static `ffmpeg.exe`/`ffprobe.exe` in `resources/bin`. macOS uses the bundled native **Lumex Player** (`libmpv` + Vulkan/Metal) in Seatbelt.
- **Worker containment.** Windows uses per-launch AppContainer/LPAC profiles, Job Objects (kernel-enforced memory and CPU-rate caps), and ACG (`PROHIBIT_DYNAMIC_CODE`) + `WIN32K_SYSTEM_CALL_DISABLE` on strict non-GUI workers (`ffprobe`, remux, Deep Clean decoder/muxer); only the raw-frame GPU encoder runs in a standard AppContainer without ACG/win32k lockdown. macOS uses Seatbelt, a parent RSS and reactive `SIGSTOP`/`SIGCONT` CPU-rate watchdog (768 MiB / 25% probe, 2 GiB / 50% remux, 4 GiB / 75% player), and `ulimit` file-size/CPU-time limits for bounded remuxes. See [security roadmap](security-roadmap.md).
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
| Windows per-launch profile cleanup | Windows | After a normal `npm run dev` session, confirm no `lumex.sandbox.*` folders remain under `%LOCALAPPDATA%\Packages`. |
| Playback priority during imports | Windows & macOS | Play a Drive movie while importing a remote video on a constrained connection; confirm the import yields as the buffer drops and resumes when it refills or playback closes. |
| Packaged DMG install & auto-update | Windows & macOS | On the next published release, verify in-app auto-update on both platforms and fresh arm64 DMG install on macOS. |
| macOS HDR display prompt & playback | macOS | On an HDR-capable Mac display, verify the Displays settings prompt, cancel/continue flow, HDR output, and subtitle readability. |
| macOS English/Swedish track filtering | macOS | Run `npm run test:track-labels` and `npm run test:mac-player`, then test English/Swedish/French/unknown tracks with Show all tracks toggle in windowed and fullscreen modes. |
| macOS collapsible sidebar & movie page | macOS | Narrow window below 960px, verify rail toggle clears traffic lights, overlay sidebar slides under traffic lights, and Back / scroll restoration work on the movie page. |
