# Windows and macOS verification

Use this page to hand off platform checks for Windows-first and macOS-first work, including small desktop changes. Record the affected behavior, the evidence available, and the smallest check that can close the gap. macOS support is Apple Silicon (`arm64`) only; Intel Macs are unsupported.

## Baseline at `40013c6`

| Check | Windows x64 | macOS arm64 |
| --- | --- | --- |
| GitHub Actions CI ([47103356508](https://github.com/LukasDahlgren/Lumex/actions/runs/47103356508)) | `Typecheck, Build & Test` (Ubuntu) and `Native smoke tests (windows-latest)` passed (MSVC `LumexMpvStream.dll`, AppContainer Deep Clean, strict HDR remux). | `Native smoke tests (macos-latest)` passed (Seatbelt Deep Clean, strict HDR remux, worker resource limits). |
| Automated suites | Verified locally at `40013c6` (Windows 11 Pro, Node 24.14.1, FFmpeg 9.1) and on `windows-latest` CI: `build`, `build:win-sandbox`, `test:stream` (10/10), `test:local` (9/9), `test:updater` (16/16), `test:sync` (45/45), `test:folders-ui`, `test:player` (33 passed, 1 macOS skip), `release-assets`, `ship`, `clean-swap`, `media-safety`, `url-pipe`, `ipc-renderer-security`, `dlna-security`, `rclone-rc-auth`, and AppContainer isolation checks. | Verified on Apple Silicon arm64 through `b2dff66` and `macos-latest` CI: `build` (arm64 `LumexPlayerHelper`), `test:stream` (11/11), `test:sync` (45/45), `local upload TOCTOU` (1/1), `test:folders-ui`, `test:player` (33 passed, 1 external-mpv skip), `test:mac-player`, `dlna-security` (13/13), `process-isolation` (including opt-in VideoToolbox, RSS watchdog, and `SIGSTOP`/`SIGCONT` CPU-rate throttle), `clean-swap`, and native encrypted-remote ingest/Deep Clean. |
| Packaged cold start and local fixture | Passed on Windows 11 Pro (2026-12-03): fresh `win-unpacked/Lumex.exe` and NSIS updater install opened library and played local fixture. | Passed in local Mac smoke (2026-12-03): Keep Local playback worked. |
| Drive playback, seeking, previews, and resume | Passed after `9343da2`, `827c13c`, and `4fe00f2`: Drive playback, rewatch/resume, cross-device handoff, and seek preview hover + movie switching. | Passed after `9343da2`, `827c13c`, and `4fe00f2`: Drive playback, rewatch/resume, live Windows → macOS resume handoff, and seek preview hover + movie switching. |

## Confirmed platform differences

- **Player architecture.** Windows uses external `mpv.exe` in AppContainer; macOS uses the bundled native `LumexPlayerHelper` (`libmpv`) in Seatbelt.
- **Worker containment.** Windows uses Job Objects (kernel-enforced memory and CPU-rate caps). macOS uses Seatbelt, a parent RSS and reactive `SIGSTOP`/`SIGCONT` CPU-rate watchdog (768 MiB / 25% probe, 2 GiB / 50% remux, 4 GiB / 75% player), and `ulimit` file-size/CPU-time limits for bounded remuxes; RSS and CPU-rate limits are sampled in userspace rather than kernel-enforced. See [future security upgrades](future-security-upgrades.md#1-macos-worker-memory--cpu-rate-containment).
- **Playback VFS disk cache default.** Defaults to 10 GiB on Windows and 0 GiB on macOS; both platforms can change and persist the setting in Settings.

## Remaining optional checks

| Area | Status | Next check |
| --- | --- | --- |
| macOS HDR display prompt & playback | Windows BT.2020/PQ playback observed previously; Mac HDR display not yet checked. | On an HDR-capable Mac display, verify the Displays settings prompt, cancel/continue flow, HDR output, and subtitle readability. |
| Packaged DMG install & in-app auto-update | Release assets and updater logic are tested; live published update flow not yet observed end-to-end. | On the next published release, install the arm64 DMG in a fresh Mac account and verify in-app auto-update on both Windows and macOS. |
| `LUMEX_STRICT_LOCAL_STREAMS=1` | Build and streaming tests pass; manual strict-mode smoke pending on both OSes. | Launch with `LUMEX_STRICT_LOCAL_STREAMS=1` and confirm a small H.264 fixture plays while an unsupported-codec fixture or missing `ffprobe` is blocked before switching sources. |
| Streamed MP4 / DLNA edge cases | MKV remux, Deep Clean, and DLNA conversion are verified on both OSes. | Verify streamed MP4 with end-of-file metadata on macOS, DLNA stop-sharing terminating an active conversion worker, and manual picked-movie DLNA scope. |
| GPU-composited player overlay (`player-overlay.ts`) | Verified on macOS arm64 (`build`, `test:mac-player`, `test:player`, `hdr-playback`, `native-mac-session`, `ipc-renderer-security`). | On Windows 11 x64 with HDR enabled, play a local HDR fixture in `mpv.exe` (AppContainer) and verify: (1) DWM composites the transparent Electron overlay cleanly above HDR borderless fullscreen without SDR clipping or exclusive-FS flicker, (2) click-through and hover/scrub/popover/Shift+I stats work without stealing AppContainer isolation, and (3) `LUMEX_LEGACY_OSD=1` cleanly falls back to the Lua ASS OSD. |
| Windows in-video window controls and overlay bounds | Windows 11 x64 at 150% scaling passed with a local SDR fixture through AppContainer mpv. Verified title-bar-free playback, fullscreen exit and reentry, overlay alignment on resize, and the minimize, maximize, restore, and close actions. | On macOS arm64, play a local fixture and exit and reenter borderless fullscreen. Verify the native traffic lights in windowed mode and that the playback controls follow the video. |

## Running native checks locally

From `app/` (after `npm run build:ts`, and `npm run build:win-sandbox` on Windows):

```sh
# Native Deep Clean (add LUMEX_TEST_VIDEOTOOLBOX=1 on Apple Silicon for hardware encode)
LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1 node --test --test-name-pattern="Deep Clean|buildRemuxArgs" tests/process-isolation.cjs

# Native strict remux & macOS resource limits
LUMEX_REQUIRE_NATIVE_REMUX=1 node --test --test-name-pattern="strict remux retains|macOS remux worker" tests/process-isolation.cjs

# Native encrypted-remote ingest & on-demand Deep Clean
LUMEX_REQUIRE_NATIVE_REMUX=1 node --test --test-name-pattern="Native ingest and on-demand Deep Clean" tests/rclone-rc-auth.cjs
```

On Windows PowerShell, set the env vars with `$env:LUMEX_REQUIRE_NATIVE_DEEP_CLEAN = "1"` / `$env:LUMEX_REQUIRE_NATIVE_REMUX = "1"`. AppContainer tests that launch `ffprobe.exe`, `ffmpeg.exe`, or `mpv.exe` must run from a normal interactive desktop (`WinSta0\Default`).
