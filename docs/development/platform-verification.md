# Windows and macOS verification

Use this page to hand off platform checks for Windows-first and macOS-first work, including small desktop changes. Record the affected behavior, the evidence available, and the smallest check that can close the gap. macOS support is Apple Silicon (`arm64`) only; Intel Macs are unsupported.

## Confirmed platform differences

- **Player architecture.** Windows plays through the native Win32 player (`LumexPlayerPrototype.exe` with `libmpv-2.dll`) in LPAC (`lpacCom`, `lpacMedia`, `registryRead`) with read-only staged bundled fonts (`Inter.ttf`). Installers bundle the player, `libmpv-2.dll`, `LumexMediaSandbox.exe`, `LumexMpvStream.dll`, and pinned minimal static `ffmpeg.exe`/`ffprobe.exe` in `resources/bin`. macOS uses the bundled native **Lumex Player** (pinned `libmpv` with statically linked playback-only FFmpeg and subtitle/font libraries + Vulkan/Metal) in Seatbelt, and packaged builds ship a pinned minimal static `ffmpeg`/`ffprobe` in `Contents/Resources/bin` (`npm run build:mac-ffmpeg`).
- **Worker containment.** Windows uses per-launch LPAC AppContainer profiles on every worker (no `ALL APPLICATION PACKAGES` access), Job Objects (kernel-enforced memory and CPU-rate caps), CFG + CET shadow stacks, and ACG (`PROHIBIT_DYNAMIC_CODE`) + `WIN32K_SYSTEM_CALL_DISABLE` + strict CFG/CET on strict non-GUI workers (`ffprobe`, remux, Deep Clean decoder/muxer); the player runs in LPAC `{lpacCom, lpacMedia, registryRead}` and the raw-frame GPU encoder runs in LPAC `{registryRead}` (both with CFG + CET compat mode). macOS uses Seatbelt applied by the bundled `lumex-sandbox` launcher with a kernel (jetsam) memory cap at 2× each budget, a parent RSS and reactive `SIGSTOP`/`SIGCONT` CPU-rate watchdog (768 MiB / 25% probe, 2 GiB / 50% remux, 4 GiB / 75% player), and `ulimit` file-size/CPU-time limits for bounded remuxes. See [security roadmap](security-roadmap.md).
- **Playback VFS disk cache.** Off on both platforms; playback buffers in memory only.
- **Dolby Vision on Windows.** Windows plays Dolby Vision profiles 7 and 8 as their HDR10 base layer, because the per-shot metadata made bright highlights flicker under gpu-next/D3D11. Profile 5 keeps its metadata so its colours stay correct. macOS keeps the metadata for all profiles and is steady. Verified on Windows (profiles 5, 7, 8) and macOS.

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

On Windows PowerShell, set the env vars with `$env:LUMEX_REQUIRE_NATIVE_DEEP_CLEAN = "1"` / `$env:LUMEX_REQUIRE_NATIVE_REMUX = "1"`. AppContainer tests that launch `LumexPlayerPrototype.exe` or `hevc_nvenc` (`tests/gpu-encode.cjs`) must run from a normal interactive desktop (`WinSta0\Default`).

## Remaining open platform checks

| Area | Platform | Next check |
| --- | --- | --- |
| Playback priority during imports | Windows & macOS | Play a Drive movie while importing a remote video on a constrained connection; confirm the import yields as the buffer drops and resumes when it refills or playback closes. |
| Bundled minimal FFmpeg in a packaged build | macOS | On a Mac without Homebrew FFmpeg, install the CI DMG, then Deep Clean the fixture (VideoToolbox in the log) and cast a movie over DLNA. |
| Packaged DMG install & update check | macOS | On the next published release, verify fresh arm64 DMG install, update check, and that the release run logs `Built arm64 Lumex Player with 7 bundled libraries`. |
| Pinned subtitle & font libraries | macOS | Play a movie with styled ASS subtitles and embedded fonts from the packaged DMG and compare with v2.0.10. On macOS 13 or 14 (no `libhvf`), confirm the player starts and CJK subtitles fall back without crashing. |
| Seatbelt allowlists in packaged DMG | macOS | From a CI DMG on a Mac with Homebrew installed, play a local movie with ASS subtitles and a Drive movie, switch audio output devices, toggle fullscreen, and confirm `log show --last 10m --predicate 'eventMessage CONTAINS "Lumex Player" AND eventMessage CONTAINS "deny"'` shows no unexpected `file-read-metadata`, `sysctl-read`, `/Library/Preferences`, `/opt/homebrew`, or `/usr/local` denials. |
| Windows playback proxy extra range | Windows | Run `node --test --test-name-pattern="prefetches the Matroska Cues" tests/direct-stream.cjs` and log `dropOnClose` in `playback-range-cache.ts` to see why `bytes=4194304-` reopens on Windows; if the held response emits `close` while paused, keep the continuation until its timer expires. |
| Sidecar subtitles & track memory | macOS | Put `Movie.en.srt` and `Movie.sv.forced.srt` next to a Drive movie, rescan, and play it; confirm both appear in Subtitles, select the Swedish track and a non-default audio track, quit, and replay to confirm both stay selected. |
| Windows startup & fullscreen holds | macOS | Confirmed on Windows with High quality on (user check, 2026-12-08; RTX 3070 at 4K/240 Hz). macOS: Lumex now skips switching to a remembered audio track that is already selected, so replay a movie with a remembered non-default audio track and confirm that track still comes back. |
| English/Swedish subtitle slots | macOS | Windows: the logic was checked with headless mpv 0.42 over a throttled local HTTP server (English, Swedish, and Off switched with 0 s stall and the buffer intact; another language stalled about 2 s; the slots reset on the next `loadfile`), and the native player builds. macOS: the `main.m` mirror is unbuilt. Build it, play a Drive movie with embedded English and Swedish subtitles, switch English, Swedish, Off, and English mid-play, and confirm there is no stall and that Swedish is drawn at the bottom, in the same size and style as English. Also try a PGS movie, then quit and replay to confirm the remembered subtitle comes back. |
| macOS startup, fullscreen-exit & subtitle holds | Windows | Written and unit-tested on Windows only; `main.m` not compiled. On a Mac, run `npm run test:mac-player`, then with `npm run dev -- --trace-playback` play a Drive movie with a remembered subtitle track and confirm `player hold: startup released (ready)` (not `timeout` or `settings still pending`), no `frames dropped=` increase when the first subtitle appears, and `player hold: fullscreen exit released (drawn)` on Esc; the helper's stderr should show no `Video frame delayed due to waiting on subtitles` after the release. |
| Windows CET shadow stacks | Windows | On an 11th-gen+ Intel or AMD Zen 3+ CPU, run `npm run test:win-sandbox` to confirm `EnableUserShadowStack=1` and `EnableUserShadowStackStrictMode=1`. |
| Hardware-only Deep Clean & background queue | Windows | On the RTX 3070 PC, run `LUMEX_REQUIRE_GPU=1 node --test tests/gpu-encode.cjs` and verify a real Drive Deep Clean (including quitting mid-run and "Only start when nothing is playing"). On a PC without an NVIDIA GPU, confirm Deep Clean fails immediately and leaves the movie Cleaned. |
| macOS HDR display prompt & playback | macOS | On an HDR-capable Mac display, verify the Displays settings prompt, cancel/continue flow, HDR output, and subtitle readability. |
| Touchpad swipe back through sidebar views | Windows | Test a two-finger precision touchpad swipe right and confirm it steps back exactly one view and ends at Home. |
| rclone restart during playback | Windows & macOS | During a Drive play, end only the dev instance's `rclone serve http` child. Confirm playback resumes within a few seconds and the diagnostics log shows `rclone stream restarted`. |
| Resume rewind & crash/logoff flush | Windows & macOS | Resume a fixture at 0:40, confirm it starts at ~0:30, close within 5 s and confirm the point stays 0:40. On macOS, `kill -9` the helper mid-play; on Windows, sign out with the player open. Confirm the last position was saved. |
| Up/Down arrow volume in the native player | Windows (build only) | On macOS, run `npm run build:mac-sandbox`, play the fixture, press Up/Down and confirm volume moves in steps of 5, stops at 0 and 100, the HUD slider follows, and playback position does not jump. |
| Sidebar Now Playing card | Windows & macOS | With the sidebar visible and with it collapsed (window under 960px), play the fixture; confirm Show player, Pause/Resume and Stop on the card respond to clicks under the `hiddenInset` titlebar, and the green dot shows on the collapsed sidebar button. |
| Native-player-only playback (external mpv, Electron overlay and Lua controls removed) | Windows | Verified on Windows: `test:player`, `test:sync` and the real sandboxed player test in `process-isolation.cjs` pass. On macOS, play the fixture with `npm run dev`; confirm the HUD controls, resume, remembered audio/subtitle tracks and the sidebar Now Playing card work, no overlay window appears, and the footer status reads "mpv ready" without Homebrew `mpv` on `PATH`. |
