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

## Native macOS playback HUD (2026-12-03)

The helper now attaches AppKit controls to the video window's content view, with synchronous autoresizing and a Core Animation display link requesting up to 144 Hz on macOS 14+. Older systems use the existing status timer. Actual refresh rate is limited by the display and macOS compositor.

macOS source build and sandboxed local-fixture integration exercise HUD attachment and matching content bounds, fullscreen, pause, seek, reuse, and loopback playback. Manual checks remain: HDR display at 144 Hz, live resize/move, titlebar dragging, cursor wake/2.5-second hiding, popover track selection, preview orientation, and VoiceOver/keyboard navigation.

Windows check pending: launch a local fixture on Windows and confirm Electron transport, seek previews, Audio/Subtitles panels and fullscreen still work. The native HUD is macOS-only; Windows overlay selection is unchanged. `LUMEX_ELECTRON_OVERLAY=1` opts macOS back into Electron; `LUMEX_LEGACY_OSD=1` retains Lua controls.

Native HUD Lua styling follow-up: floating center transport (36pt play, 24pt skip), top-left volume, bottom title/track icons, edge-aligned elapsed/remaining timestamps, neutral thin sliders and a bottom cinema fade now follow `lumex-controls.lua`. Windows files are untouched by this styling pass. Manual Windows check: play the fixture and confirm its existing overlay still appears. Manual macOS checks: narrow-window title truncation, seek thumbnail position, and popover anchoring over HDR playback.

Native HUD slider fix (2026-12-03): restore target/action after installing custom slider cells, protect active mouse tracking from observer updates, and allow a short feedback settling interval after input. The HUD fullscreen button is removed; native window fullscreen controls remain. The macOS HUD regression test exercises AppKit action dispatch for seek/volume and stale-feedback protection. Windows overlay code is unchanged; pending Windows check: drag seek and volume during fixture playback and confirm values persist.

Native HUD Apple TV scale follow-up (2026-12-03): replace the Lua one-sixth-width insets with narrow screen margins, widen the timeline, move volume to the top right, and space circular transport targets apart. Viewport scale is bounded at 0.75–1.25; the regression harness checks 640×360 and 1600×900 layout bounds and timestamp separation. Windows overlay remains unchanged. Manual checks pending: compare native fullscreen against the supplied Apple TV screenshot on the Mac; on Windows, confirm fixture playback retains its current overlay geometry.

Track popover follow-up (2026-12-03): bounded audio/subtitle lists with independent scrolling and custom neutral subtitle sliders. macOS AppKit regression covers 40-track audio/subtitle menu height, overflow, and subtitle slider dispatch; local fixture helper integration is also run. Manual macOS check pending: scroll to the final track and drag both settings in a small player window. Windows check pending: open long audio/subtitle lists and adjust subtitle settings during fixture playback; this change touches only the macOS helper.

## Library visibility during macOS playback (2026-12-03)

The library now hides after playback loads on macOS, matching Windows, and restores when playback closes. Explicitly reopening it cancels automatic restoration. This prevents a menu-bar activation from raising the existing library window over the accessory player.

Verified on macOS arm64: TypeScript build and six mocked window-lifecycle checks covering macOS and Windows hide/restore, explicit reopen, and an already hidden library. Actual top-edge menu-bar reveal remains unverified. Next Mac check: restart source app, play the local fixture, reveal the fullscreen top bar repeatedly, reopen the library from the tray, and close the player. Windows check: play a local fixture and confirm the library still hides and restores, including explicit tray reopening.

Native Liquid Glass HUD (2026-12-03): macOS 26+ uses `NSGlassEffectView` with clear glass for volume, timeline, and track controls, plus `NSBezelStyleGlass` circular transport buttons. macOS 27 enables interactive glass feedback. Older macOS uses within-window `NSVisualEffectView` materials and native buttons. Flat painted circles/pills were removed. Regression checks verify native glass types and content-view parenting along with slider action dispatch. Manual check pending: on the Mac, play the local fixture and confirm glass responds over the Metal video surface, then check HDR playback and Reduce Transparency; Windows check: confirm its unchanged Electron overlay still works.

Titlebar backdrop cleanup now stops at the window content view, preserving the HUD's native materials. Build, native material/slider checks, and sandboxed playback integration passed on the Mac; the first integration attempts failed the window-restoration width assertion before this correction. The actual compositor glass appearance over HDR video remains a manual check.

Subtitle settings glass follow-up (2026-12-03): size and HDR brightness sliders now sit inside the same native material panels as volume. Popover height budgeting includes the glass surfaces. macOS regression checks cover both panels, slider action dispatch, `sub-scale`, and both `sub-hdr-peak` / `image-subs-hdr-peak` brightness commands. Manual Mac check pending: open Subtitles during fixture playback and compare both surfaces with the volume glass. Windows code is unchanged; pending Windows check: confirm its subtitle settings still render and adjust normally.

Track menu spacing follow-up (2026-12-03): explicit 12pt content insets, bounded long track labels with full-name tooltips, and 16pt horizontal/4pt vertical slider padding. AppKit regression covers long audio/subtitle titles, insets, tooltip retention and slider action dispatch on macOS. Manual macOS check: inspect long selected/unselected names and hover tooltips over a local fixture. Windows check pending: confirm long track labels and subtitle settings remain usable in the Electron overlay; this implementation only changes AppKit.

Track selection glass follow-up (2026-12-03): Audio/Subtitles triggers now show a circular selected glass bezel while their menu is open, clear on dismissal, switch exclusively, and toggle closed on a repeated click. Native material panels now use regular rather than clear Liquid Glass, including the popover card. macOS regression checks cover open/close/switch selection and the regular material. Manual Mac check pending: compare the active icon and menu glass with the supplied Apple TV reference over fixture video. Windows overlay remains unchanged; pending Windows check: open/dismiss both existing track menus.

Native player top strip removal (2026-12-03): removed the empty AppKit toolbar while retaining transparent titlebar chrome, native traffic lights, and window dragging. macOS arm64 build and sandboxed local-fixture integration passed, including absence of a toolbar after fullscreen exit. The broader HUD suite stopped at `Closed picker must clear its trigger highlight`; visual appearance remains a manual check. Windows check pending: play a local fixture and confirm existing window controls/fullscreen; this change only touches the macOS helper.

Clear glass and dismissal animation (2026-12-03): all material panels, including transport surfaces and track cards, now use clear glass rather than the frosted regular style. Transport surfaces host borderless controls and have 16pt scaled overflow space with clipping disabled for press feedback. Track selection uses a separate non-intercepting native glass highlight; its 160ms fade/contraction starts in `popoverWillClose`, with a Reduce Motion fallback. Regression coverage checks clear materials, input parenting, start-of-dismissal selection reset and transport overflow. Manual Mac check pending: compare translucency over HDR video and press/close animations with the supplied screenshots. Windows overlay remains unchanged; pending Windows check: play the fixture and confirm transport/menu controls retain their existing behavior.

Native HUD untouched startup (2026-12-03): a stationary pointer over transport no longer pins the initial HUD open. Hover retention starts after pointer activity and ignores hidden controls. macOS arm64 build and AppKit regression checks passed for startup timeout, real hover retention, leaving controls, and wake. Manual no-click cursor appearance remains to be checked in the installed app. Windows check pending: open a local fixture without clicking and confirm existing overlay and cursor auto-hide after inactivity; this fix only changes the native macOS HUD.

Track trigger geometry follow-up (2026-12-03): square 30pt Audio/Subtitles targets, fixed selection circle geometry with opacity-only dismissal, and disabled native interaction expansion on their enclosing glass pill. macOS regression checks repeated selection/dismissal preserves bounds. Manual macOS check pending: rapidly toggle each actual picker and switch between them during local fixture playback. Windows check pending: repeat picker toggles in the Electron overlay and confirm stable geometry; AppKit-only change.

### Native macOS HDR subtitle slider — 2026-12-03

- Reproduced on this Mac with mpv 0.42.0: fractional `sub-hdr-peak` strings fail, while integer strings succeed. Native HUD now rounds slider input to integer nits for text and bitmap subtitles. Regression exercises fractional input → minimum → fractional input.
- Windows uses the existing Lua/Electron route, unchanged. Concrete pending check: play the local HDR subtitle fixture on Windows and drag brightness to minimum and back up, confirming brightness recovers.
- Actual HDR display appearance remains a manual check; command acceptance alone does not verify luminance.
- Verification: native AppKit HUD regression passed and helper rebuilt. Full native integration failed the pause-position assertion at `native-mac-integration.cjs:85`, also seen before this fix. Streaming suite reported two direct-stream failures and then stalled; stopped the test runner. Visible HDR recovery still needs playback verification.
