# Windows and macOS verification

Open platform checks for work verified on only one OS. When a change can only be tested on one platform, add a row naming the area and date, with one concrete check for the other platform. Delete the row once both platforms pass; git keeps the history. macOS support is Apple Silicon (`arm64`) only. How to run the native test suites: [Native platform checks](development.md#native-platform-checks).

## Confirmed platform differences

- **Player.** Windows: native Win32 `LumexPlayer.exe` + `libmpv-2.dll` in LPAC (`lpacCom`, `lpacMedia`, `registryRead`) with staged read-only bundled fonts. Installers ship the player, `libmpv-2.dll`, `LumexMediaSandbox.exe`, `LumexMpvStream.dll` and pinned minimal static `ffmpeg.exe`/`ffprobe.exe` in `resources/bin`. macOS: native **Lumex Player** (pinned `libmpv` with static playback-only FFmpeg and subtitle/font libraries, Vulkan/Metal) in Seatbelt; packaged builds ship pinned minimal static `ffmpeg`/`ffprobe` in `Contents/Resources/bin` (`npm run build:mac-ffmpeg`).
- **Worker containment.** Windows: per-launch LPAC profiles on every worker (no `ALL APPLICATION PACKAGES`), Job Objects (memory and CPU-rate caps), CFG + CET. Strict non-GUI workers (`ffprobe`, remux, Deep Clean decoder/muxer) add ACG, `WIN32K_SYSTEM_CALL_DISABLE` and strict CFG/CET. The player (`{lpacCom, lpacMedia, registryRead}`) and raw-frame GPU encoder (`{registryRead}`) use CFG + CET compat mode. The NVDEC decoder (`--nvdec`, `{registryRead}`) keeps ACG and strict CET but drops strict CFG, non-CET binary blocking and win32k lockdown for the NVIDIA driver, and gets only stdio media. macOS: Seatbelt via the bundled `lumex-sandbox` launcher, a jetsam memory cap at 2× each budget, a parent RSS and `SIGSTOP`/`SIGCONT` CPU-rate watchdog (768 MiB / 25% probe, 2 GiB / 50% remux, 4 GiB / 75% player), and `ulimit` file-size/CPU-time limits for bounded remuxes. See [security roadmap](../plans/security-roadmap.md).
- **Playback disk cache.** Off on both platforms; playback buffers in memory only.
- **Dolby Vision.** Windows plays profiles 7 and 8 as their HDR10 base layer (per-shot metadata made highlights flicker under gpu-next/D3D11); profile 5 keeps its metadata. macOS keeps metadata for all profiles.

## Needs a macOS check

| Area (date) | Check |
| --- | --- |
| Profiled HDR subtitle adjustment (2026-12-19) | On Apple Silicon the headless libmpv test passed with null video output. With HDR enabled on the display, play a local SDR clip using `npm run dev -- --profile-mac`. Drag subtitle HDR brightness to 500, down to 10 and back up. Confirm motion, stats and controls continue, also with the inspector open. Repeat on HDR video. |
| Native player build (2026-12-14 – 12-16) | Unbuilt `main.m`/`native-hud.h` changes: Up Next row, Skip Intro/Credits, subtitle position and settings, subtitle font, startup/fullscreen-exit holds, native-player-only playback. Run `node scripts/build-mac-player.mjs` and `npm run test:mac-player`, then play `Chapters Test.mkv` and confirm the Up Next row appears at the credits. |
| Native-player-only playback | Without Homebrew `mpv` on `PATH`, play the fixture in `npm run dev`: HUD controls, resume and remembered audio/subtitle tracks work, no overlay window appears, footer reads "mpv ready". |
| Startup and fullscreen-exit holds | With `npm run dev -- --trace-playback`, play a Drive movie with a remembered subtitle: expect `player hold: startup released (ready)`, no `frames dropped=` jump at the first subtitle, and `player hold: fullscreen exit released (drawn)` on Esc. |
| In-player subtitle position and settings (2026-12-16) | In the Subtitles popover, drag Position, Size, color, Dark background and HDR brightness: subtitles change live, choices persist per movie / globally, the track list still fits, and the glass resizes in place between views. |
| Subtitle font (2026-12-16) | Subtitles use `LumexSubtitles.ttf` (bold, soft shadow, no black outline). If thin or plain, check `sub-fonts-dir` in `--resources` contains it. |
| Encrypted Deep Clean fixture (2026-12-17) | From `app/`, run `LUMEX_REQUIRE_NATIVE_REMUX=1 node --test tests/rclone-rc-auth.cjs`; recovery must retire both temporary journals and add nothing to the repo's `.lumex-clean-recovery/`. |
| Drive playback backend (2026-12-17) | Run `npm run test:stream`; the encrypted fixture must reopen after restart. |
| GPU/NVDEC cleanup (2026-12-17) | Share an HDR movie to the TV; the transcode still selects VideoToolbox and keeps playing after a seek. |
| Worker SIGKILL diagnostics (2026-12-16) | Stop or seek a dev playback session; routine worker cleanup prints no containment warnings. |
| Encrypted Railway preloads | With `--trace-playback --trace-drive-requests`, play a title whose window the PC stored: `shared cache: hit start` must not be followed by `prefetching start window`. |
| Playback priority during imports | Play a Drive movie while importing a remote video on a constrained connection; the import yields as the buffer drops and resumes after. |
| rclone restart during playback | During a Drive play, kill only the dev instance's `rclone serve http` child; playback resumes within seconds and the log shows `rclone stream restarted`. |
| Resume rewind and crash flush | Resume a fixture at 0:40 (starts ~0:30), close within 5 s (point stays 0:40); then `kill -9` the helper mid-play and confirm the last position saved. |
| Sharing sleep prevention | While sharing, `pmset -g assertions` shows a Lumex `PreventUserIdleSystemSleep` assertion, cleared on Stop Sharing. |
| rclone SSDP on loopback | Start TV Sharing, approve a second Mac, and confirm VLC → Universal Plug'n'Play lists Lumex and plays. |
| Web Sharing DNS switch (2026-12-17) | Unit tests on Windows only. On the Mac add `"cloudflareTokenFile": "<path to Caddy's Cloudflare token>"` to `web-share-settings.json`, start sharing, and confirm `Resolve-DnsName`/`dig @1.1.1.1 <customDomain>` returns the Mac's LAN IP and the diagnostic log shows `[WebShare DNS] ... updated`. |
| Web Sharing streaming pipeline | Open the share from a browser on another device, pair as Player, play a 4K MKV uncapped and with a TV Sharing cap, seek mid-film, and confirm no `ffmpeg`/sandbox processes remain after stopping. |
| TV Sharing DTS/TrueHD → AC3 (2026-12-14) | Rerun `tests/dlna-security.cjs` with bundled FFmpeg; with caps off, check TV startup, sound and seeking for DTS/TrueHD, direct playback for AAC/E-AC3, and that only the remux worker runs. |
| Rebuilt macOS FFmpeg (2026-12-14) | Rebuild bundled FFmpeg, run `tests/web-share-hls.cjs`, `test:stream` and `test:safety`. Check H.264/SDR tone-mapping fallback (SDR Safari gets H.264 automatically; Original HEVC still plays) and that VideoToolbox with CPU PGS burn-in keeps up at 1080p and on a 4K HDR source. |

## Needs a Windows check

| Area (date) | Check |
| --- | --- |
| Movie page, windowed playback & warm resume (2026-12-19) | Verified on macOS arm64 (headless suites + live `--profile-mac --trace-playback`). On Windows, open a movie page, resume a Drive MKV with indexed subtitles, and test windowed playback: confirm IMDb rating / More like this / bandwidth warning appear without hero flicker, backdrop rotation pauses during playback and resumes on stop, live card bars/mini-player stay stationary, and resume hits RAM without a cold `-10s` subtitle preroll seek. |
| Poster shimmer (2026-12-19) | On macOS arm64, profiled Home and checked vertical and horizontal clipping, image load and failure, and reduced motion in headless Chromium. On Windows, run `npm run test:folders-ui` and scroll a shelf with pending posters. Confirm only visible placeholders shimmer and completed posters fade in. |
| Stationary desktop glow (2026-12-19) | On macOS arm64, reloaded Home and verified fixed positions and artwork tint changes in headless Chromium. On Windows, drag and resize the acrylic window on Home and on a movie page. Check for color trails and confirm the glow stays still when idle. |
| macOS profiler (2026-12-19) | Headless macOS arm64 sampling and simulated Windows flag handling passed. On Windows, launch with `npm run dev -- --profile-mac` and confirm no profiler banner or new `mac-profile.log` appears during local playback. |
| Lighter Web Sharing host (2026-12-16) | **Start Sharing** without `rclone serve dlna`; resume mid-movie on an under-cap MKV with TrueHD/DTS and PGS: `-c:v copy` (no GPU encoder), synced subtitles, bounded rclone connections. Over-cap MKV still GPU-transcodes; toggle DLNA and Stop Sharing cleanly. |
| Web Sharing always-transcode (2026-12-16) | Set Max stream bitrate above a test MKV's bitrate and to Original (0); in browser and Tizen it transcodes (NVENC `-cq 23 -b:v 0` uncapped, VBR `min(cap, source)` below cap; `libx265` on QSV/AMF uncapped). |
| Web Sharing custom domain (2026-12-15) | Set `customDomain`, start sharing, accept the Defender prompt, and confirm both `https://<customDomain>/` and `http://<lanIp>:47100/` connect. |
| Web Sharing mDNS | From another PC, open `http://lumex.local:47100/`; no conflict with `dnscache`; if 5353 can't bind, sharing falls back to the IP URL. |
| Subtitle Appearance (2026-12-16) | In **Settings → Playback** choose 150%, yellow, dark background; play two SRT fixtures and compare to the preview; turn background off and confirm outline on the next movie. |
| In-player subtitle position and settings (2026-12-16) | In `npm run dev`, Subtitles → Settings / Position: SRT and PGS move live in both slots, double-click resets, choices persist per movie and after restart and show in Lumex Settings. |
| Subtitle font vs TV (2026-12-16) | Play an SRT fixture and compare with the TV page, with and without **Dark background**, at a few window sizes. |
| Worker SIGKILL diagnostics (2026-12-16) | `npm run build:ts` then `node --test tests/process-isolation.cjs`: macOS watcher checks skip, Job Object containment passes. |
| Windows playback hardening (2026-12-11) | First launch with missing credentials succeeds; an ACL failure on an existing test credential shows an error and exits. Check prewarmed local/Drive playback, sidecars, switching and seeking. |
| libmpv 20261207 / player lifetime | In `npm run dev`, play a Drive movie with sidecars, switch to a second movie with sidecars, and seek. |
| Custom movie downloads (2026-12-12) | Complete a Drive download with a 1080p cap: dialog bitrate drag/decimal/resolution/speed toggle reset on reopen, **Transfers** shows time left through conversion, the MKV seeks offline. 1080p scaler stays in the strict decoder; P2 preset only in the raw-frame encoder. |
| First-run setup wizard | On a PC without rclone the wizard shows the WinGet command; after `winget install --id Rclone.Rclone -e`, **Check again** finds rclone without restart. Confirm the `%APPDATA%\rclone\rclone.conf` hint and a real crypt connection test in a packaged build. |
| Tizen deployment (2026-12-17) | Deploy twice with `npm run tv:package -- --profile <profile> --tv <ip>`: `sdb.exe` found, second deploy closes and reopens Lumex and keeps pairing. |

## Needs real hardware or a release

| Area (date) | Check |
| --- | --- |
| Both desktops: renderer split (2026-12-14) | Run `test:folders-ui` and `test:window-controls`, then check library, movie page/playback, card menu, Add Movie tabs and Cloud Storage with no startup `ReferenceError`. |
| Both desktops: large-file splits (2026-12-14) | `test:safety` + `test:stream`; an external `rclone copy` shows and stops in Transfers; local movie metadata appears; Web Sharing MKV plays and seeks; TV Sharing browses and plays. |
| Both desktops: Similar Movies (2026-12-15) | Packaged build contains `dist/main/plot-vectors.json`; Pulp Fiction shows Reservoir Dogs near the front online and offline. |
| Both desktops: lossless FLAC audio (2026-12-14) | Rebuild FFmpeg; the "TrueHD 5.1 24-bit sent as lossless FLAC" test passes, not skips. Share a TrueHD/DTS-HD MA movie at Quality → Original: Info reads `→ FLAC`, sound and seek stay in sync in Chrome/Firefox; Safari/iPhone either play or reload once to AAC (report which). 1080p drops `sound=flac`. |
| Both desktops: TV MAC-bound approval (2026-12-14) | TV MAC matches ARP in pending and remembered approvals; old approvals learn it silently; a different device on the same IP prompts. No flashing console on Windows. |
| Both desktops: Web Sharing tokens (2026-12-14) | Pair a phone remote and browser player, restart sharing, reopen both without re-pairing; play direct and HLS, switch audio/quality/subtitle, pause 15 min and resume; Retry recovers across a restart. Safari and Chrome/Firefox. |
| Both desktops + phones: phone pairing QR (2026-12-14) | **Get code** QR pairs iPhone and Android as Remote (no `#pair` left); **Connect phone** from a Player pairs once and refuses reuse; screen stays awake 10 min; lock-screen controls work; desktop media keys and OS overlay work. |
| Both desktops + phone: Web Sharing over Tailscale (2026-12-17) | Tests only (headless, Windows). With the sharing machine advertising its LAN IP as a `/32` subnet route, open `https://<customDomain>/` from the phone on cellular with Tailscale on: it pairs and plays (no 403 `forbidden`); then on home Wi-Fi with Tailscale off it still connects directly. |
| Both desktops + phones: Web Sharing HDR→SDR (2026-12-14) | Play 4K HDR10 from Firefox on another PC: SDR colors, real-time and seeking. |
| Samsung TV: NVENC 65 Mbps ceiling (2026-12-16) | From Windows, play an NVENC transcode at 65 Mbps (also with Lumex minimized), seek, and watch throughput and buffering for a minute; NVENC keeps rate limits after a seek. |
| Samsung TV: zero-copy NVDEC+NVENC (2026-12-16) | From Windows, play a capped 4K HDR movie (e.g. 66 Mbps): sustained real-time speed and clean seeks on the 3-worker `cuda → hevc_nvenc` path. |
| Samsung TV: Playback Info bitrate (2026-12-16) | From Windows, play a capped stream >30 s; compare Live bitrate with Online now during bursts and pauses. |
| Samsung TV: MPEG-TS and HLS fallback (2026-12-16) | From both hosts, play a capped 4K HDR movie at 35 Mbps: Info shows MPEG-TS, sound survives past the dropout, resume and audio switch keep sync. |
| Samsung TV: subtitles and PGS (2026-12-16) | From both hosts, select an indexed text track and seek (sync); switch to PGS on capped 4K HDR (audio, speed) and Off. On Windows PGS uses CPU decode + NVENC and Off restores NVDEC. On macOS replay the 4K PGS scene with VideoToolbox copy-back. Also check SRT/ASS and sidecar sync after seeking. |
| Samsung TV: automatic PGS burn-in | Play a never-browsed PGS remux, then browse and replay: captions visible; a sidecar or the setting off gives direct playback. |
| Samsung TV: Subtitle Appearance (2026-12-16) | Restart the TV app after editing **Settings → Subtitle Appearance**; check the preview and a text SDH track. Also iPhone Safari inline and fullscreen. |
| Samsung TV: app (2026-12-15) | Per `docs/setup/tv-app.md` on a Tizen 3.0 and a 2018+ TV: same layout, direct-play HDR10 with E-AC-3, hold-Right scrub seeks once, TrueHD/DTS switches stream, position syncs to Continue Watching, Up next counts down, phone QR pairs. Both hosts pass port 47100 through the firewall and stream `/s/:token/file/` without stalls. |
| Samsung TV: Tizen redeploy (macOS) | After a stale/offline SDB state, `npm run tv:package -- --profile LumexTizen --tv 192.168.1.213` reconnects or reports the state cleanly; pairing retention after redeploy. |
| TV: Dolby Vision / NVDEC caps | 4K DV profile 8 remux at 20 Mbps reports full duration and shows the HDR10 base layer; with a 1080p maximum and 20 Mbps cap, HDR, duration and a mid-film seek with `hevc_nvenc GPU workers, decode=nvdec`. |
| Non-NVIDIA PC | Deep Clean fails immediately and leaves the movie Cleaned; QSV/AMF PGS burn-in keeps real time. |
| 11th-gen+ Intel or Zen 3+ CPU | `npm run test:win-sandbox` confirms `EnableUserShadowStack=1` and `EnableUserShadowStackStrictMode=1`; repeat the NVDEC suite there. |
| Windows release (2026-12-17) | Release workflow installer and Store packages contain only `LumexPlayer.exe` as the player in `resources/bin`; a local fixture plays after upgrading. |
| Packaged fuses (2026-12-14) | Windows and macOS: `npx @electron/fuses read` shows RunAsNode, NodeOptions and Inspect disabled, asar integrity and OnlyLoadAppFromAsar enabled; `ELECTRON_RUN_AS_NODE=1 Lumex -e "console.log('node')"` prints nothing; a byte-modified `app.asar` copy refuses to start; normal launch, playback, sharing and update check work. macOS DMG passes `verify-mac-signature.cjs` and Gatekeeper. |
| macOS DMG release | Fresh arm64 DMG install and update check; the release log shows `Built arm64 Lumex Player with 7 bundled libraries`; the release still bundles and starts `Lumex Player.app`. |
| macOS DMG: FFmpeg and libraries | On a Mac without Homebrew FFmpeg, Deep Clean the fixture (VideoToolbox in the log) and cast over DLNA. Styled ASS with embedded fonts matches v2.0.10; on macOS 13/14 the player starts and CJK subtitles fall back. |
| macOS DMG: Seatbelt allowlists | On a Mac with Homebrew, play local ASS and Drive movies, switch audio devices, toggle fullscreen; `log show --last 10m --predicate 'eventMessage CONTAINS "Lumex Player" AND eventMessage CONTAINS "deny"'` shows no unexpected `file-read-metadata`, `sysctl-read`, `/Library/Preferences`, `/opt/homebrew` or `/usr/local` denials. |
| Packaged setup wizard (macOS) | With an empty data dir and no `movies-crypt:`, the wizard opens after the splash, the DMG reports "Bundled with Lumex (Lumex Drive)", Esc/Skip stays closed next launch. |
