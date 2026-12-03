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

- **Player architecture.** Windows ships with external `mpv.exe` in AppContainer and has an opt-in Win32 development player using `libmpv` in the same AppContainer. macOS uses the bundled native `LumexPlayerHelper` (`libmpv`) in Seatbelt.
- **Worker containment.** Windows uses Job Objects (kernel-enforced memory and CPU-rate caps). macOS uses Seatbelt, a parent RSS and reactive `SIGSTOP`/`SIGCONT` CPU-rate watchdog (768 MiB / 25% probe, 2 GiB / 50% remux, 4 GiB / 75% player), and `ulimit` file-size/CPU-time limits for bounded remuxes; RSS and CPU-rate limits are sampled in userspace rather than kernel-enforced. See [future security upgrades](future-security-upgrades.md#1-macos-worker-memory--cpu-rate-containment).
- **Playback VFS disk cache default.** Defaults to 10 GiB on Windows and 0 GiB on macOS; both platforms can change and persist the setting in Settings.

## Remaining optional checks

| Area | Status | Next check |
| --- | --- | --- |
| Recently Added sidebar | Windows Electron fixture passed `npm run test:folders-ui`. The sidebar count matched the movies dated within five days, newest first. | On macOS arm64, run `npm run test:folders-ui` from `app/` and confirm the Recently Added count and order checks pass. |
| Folders plus button | Windows Electron fixture passed `npm run test:folders-ui`, including alignment with a single-digit folder count and folder creation. | On macOS arm64 at the default app zoom, confirm the plus icon lines up with the single-digit folder counts below it. |
| Favorites | Windows Electron fixture passed `npm run test:folders-ui`. The context-menu star, poster marker, sidebar count, removal, and persistence across a renderer reload passed. | On macOS arm64, right-click a poster and star it. Confirm the marker and sidebar count appear, then quit and reopen Lumex and remove the favorite. |
| macOS HDR display prompt & playback | Windows BT.2020/PQ playback observed previously; Mac HDR display not yet checked. | On an HDR-capable Mac display, verify the Displays settings prompt, cancel/continue flow, HDR output, and subtitle readability. |
| Main-window scale | Windows 11 at 150% display scaling passed an isolated Electron smoke check. The window opened at 108% app zoom, View → Actual Size restored 108%, and the library fit at 860 and 1380 DIP widths with the Add button below the native caption area. | On macOS arm64, open the library, zoom in, then press Cmd+0. Verify the 92% default returns and the traffic lights sit clear of the sidebar controls. |
| Packaged DMG install & in-app auto-update | Release assets and updater logic are tested; live published update flow not yet observed end-to-end. | On the next published release, install the arm64 DMG in a fresh Mac account and verify in-app auto-update on both Windows and macOS. |
| `LUMEX_STRICT_LOCAL_STREAMS=1` | Build and streaming tests pass; manual strict-mode smoke pending on both OSes. | Launch with `LUMEX_STRICT_LOCAL_STREAMS=1` and confirm a small H.264 fixture plays while an unsupported-codec fixture or missing `ffprobe` is blocked before switching sources. |
| Streamed MP4 / DLNA edge cases | MKV remux, Deep Clean, and DLNA conversion are verified on both OSes. | Verify streamed MP4 with end-of-file metadata on macOS, DLNA stop-sharing terminating an active conversion worker, and manual picked-movie DLNA scope. |
| GPU-composited player overlay (`player-overlay.ts`) | Verified on macOS arm64 (`build`, `test:mac-player`, `test:player`, `hdr-playback`, `native-mac-session`, `ipc-renderer-security`). | On Windows 11 x64 with HDR enabled, play a local HDR fixture in `mpv.exe` (AppContainer) and verify: (1) DWM composites the transparent Electron overlay cleanly above HDR borderless fullscreen without SDR clipping or exclusive-FS flicker, (2) click-through and hover/scrub/popover/Shift+I stats work without stealing AppContainer isolation, and (3) `LUMEX_LEGACY_OSD=1` cleanly falls back to the Lua ASS OSD. |
| Windows in-video window controls and overlay bounds | Windows 11 x64 at 150% scaling passed with a local SDR fixture through AppContainer mpv. Verified title-bar-free playback, fullscreen exit and reentry, overlay alignment on resize, and the minimize, maximize, restore, and close actions. | On macOS arm64, play a local fixture and exit and reenter borderless fullscreen. Verify the native traffic lights in windowed mode and that the playback controls follow the video. |
| `mpv` on-disk sliding demuxer cache (`--cache-on-disk=yes`) | Verified on macOS arm64 (`npm run build`, `node tests/player-launch.cjs`). | On Windows 11 x64, play a video in sandboxed `mpv.exe` (AppContainer) and confirm playback buffers cleanly into the sandbox `tmp` directory (`--demuxer-readahead-secs=120`, `1GiB` forward / `512MiB` back) and removes the cache file on exit. |

## Windows player prototype

From `app/`, run `npm run dev:win-player` with the x64 Windows mpv development runtime in `resources-libmpv/` (`libmpv-2.dll` and `include/mpv/client.h`). This builds and opens Lumex with the native player for the normal **Play** action on local and Drive movies. It uses the existing AppContainer and read-only media broker. Use `npm run dev` for the external mpv player. The native controls cover playback, seeking and fullscreen.

Windows 11 x64 at 150% scaling passed sandboxed play, pause, seek while paused, resume, tab order, fullscreen and restore. Desktop captures verified visible SDR fixture pixels at 960×600 windowed, 3840×2160 fullscreen, and 960×600 after restoring. The playback integration test passed local-to-HTTP-to-local switching in one AppContainer process, a nonzero HTTP range seek, revocation of the previous source, and shutdown. It passed with both player variants. Live Drive playback and HDR output for the native helper remain unverified.

macOS counterpart check pending. On macOS arm64, play the same local fixture in the native helper, pause and seek, and verify that the video remains visible entering and exiting borderless fullscreen.

Seek precision follow-up. On Windows 11 x64 at 150% scaling, verified that a track click moved to the selected point, the thumb followed a drag and kept its release position, the right arrow advanced 0.5 seconds, and playback resumed from the selected position. On macOS arm64, check a track click and a short thumb drag while paused with the same fixture, then resume playback from the selected timestamp. Switch to a second local movie and confirm the macOS helper reuses its window and updates the controls.

Keyboard and inspector follow-up. On Windows 11 x64 at 150% scaling, tested Space and F with the Fullscreen or Play button focused, all four arrows for seeking, and Shift+I toggle over a sandboxed synthetic fixture. Also sent input directly to the embedded mpv window to check the video path and inspected the rendered SDR overlay for live values. On macOS arm64, verify F, Space, arrows, and Shift+I from the existing AppKit player with the local fixture.

Fullscreen launch and taskbar follow-up. On Windows 11 x64 at 150% scaling, verified video pixels on the first fullscreen presentation without a click, F restoring windowed mode and re-entering fullscreen, taskbar-excluded window style in both modes, and the same PID activation call used when Lumex brings the movie forward. On macOS arm64, play the local fixture and confirm startup is fullscreen and the helper has no separate Dock icon.

Controls and cursor autohide follow-up. On Windows 11 x64 at 150% scaling, verified the 1.5-second idle hide with the sandboxed fixture, a stationary pointer over the transport at startup, hover and drag retention, keyboard and pointer wake, the inspector remaining open, and cursor restoration when leaving the window. Verified the hide in fullscreen and windowed mode. On macOS arm64, play the same local fixture and check the existing idle fade, pointer wake, and cursor restoration when switching away.

Library and taskbar follow-up. On Windows 11 x64, verified the library stays shown and unminimized through a fullscreen fixture launch, and a real Windows taskbar click foregrounds the existing player. Automated window lifecycle checks cover direct library clicks and the existing external-player and macOS hide/restore paths. On macOS arm64, play the local fixture and confirm that the library hides during playback, a Dock click activates the movie, and closing the player restores the library.

Loading screen follow-up. On Windows 11 x64 at 150% scaling, delayed a local HTTP fixture in AppContainer playback and verified black desktop pixels outside the spinner, animation at the center, and video visible after the loading screen dismissed. Passed for both the initial fullscreen launch and a second movie in the same window. On macOS arm64, start and switch the local fixture to check that the existing loading spinner clears when playback begins.

Windowed placement follow-up. On Windows 11 x64, verified fullscreen launch on a 3840 × 2160 display at 150% scaling, a 1920 × 1200 window centered in the work area after pressing F, and preservation of a manually changed size and position across another fullscreen round trip. A smaller work area still needs a desktop check. On macOS arm64, play the local fixture and check that exiting and re-entering fullscreen preserves the existing AppKit window placement.

Windowed caption follow-up. On Windows 11 x64 at 150% scaling, compared desktop captures with the transport shown and hidden. Verified that the gradient blends with the SDR fixture, only the caption icons remain after pointer exit, and dragging, edge resizing, minimize, maximize, restore, close, and fullscreen transitions work. On macOS arm64, exit fullscreen and check the existing titlebar drag region and traffic-light controls with the same fixture.

Caption glyph follow-up. On Windows 11 x64 at 150% scaling, compared the rendered player glyphs with the supplied Lumex crop. The buttons use 15-pixel symbols at this scale, with a white stroke, rounded maximize and restore corners, and no outline. Rechecked the rendered states over black and bright video as well as button actions, dragging, and edge resizing. The AppKit traffic-light appearance check above still needs a macOS run.

Window corner follow-up. The Windows build requests the standard rounded corner radius in windowed mode and square corners in fullscreen. Visual checks are pending. On macOS arm64, verify the existing AppKit corners after exiting fullscreen with the local fixture.

Controls gradient follow-up. The Windows build strengthens both gradients, extends the bottom gradient behind the transport, and uses Segoe UI Semibold for the title. Visual checks are pending. On macOS arm64, verify the existing bottom gradient follows the transport with the local fixture.

Aspect-ratio resize follow-up. The Windows build fits the window to the video's aspect ratio on the first fullscreen exit, constrains resizing to that ratio, anchors edge drags at the opposite edge's center, and hides the UI during resize. Visual checks are pending. On macOS arm64, resize the existing player with a non-16:9 local fixture and check the AppKit window's behavior.

Maximize follow-up. The Windows build routes Maximize through the F fullscreen action. Visual checks are pending. On macOS arm64, use the existing window fullscreen control with the local fixture and confirm that it enters and exits fullscreen.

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

Windows check pending: launch a local fixture on Windows and confirm Electron transport, seek previews, Audio/Subtitles panels and fullscreen still work. The native HUD is macOS-only; Windows overlay selection is unchanged. The macOS Electron/Lua overrides were subsequently removed; Windows retains its existing overlay and Lua fallback.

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

### Bundled Inter subtitle font — 2026-12-03

- External mpv and the native macOS helper now select Inter and load bundled fonts from unpacked app assets. Font and OFL license are copied during builds; existing size/brightness and authored ASS styling remain intact.
- macOS arm64: app/helper build and five player-launch tests passed. Local MKV/SRT render regression passed with libass trace confirming Inter-Regular selection and visible subtitle pixels; inspected the rendered fixture. Installed app and hosted native helper appearance were not tested.
- Windows pending: build/package, play the local SRT fixture with no Inter installed, and confirm bundled Inter renders through the sandbox; check size and brightness controls still work. Bitmap subtitles retain their original lettering.

### Retired macOS playback implementations — 2026-12-03

- macOS now always selects the native helper. Removed external-player and Electron-overlay overrides, the Lua host adapter, and macOS-only Lua controls/tests. Windows/Linux retain shared external playback and controls.
- macOS arm64: native helper build, AppKit HUD regression, and sandboxed local-fixture integration passed (pixels, fullscreen, pause, seek, resume, loopback HTTP, reuse, and recovery).
- Windows pending: play the local fixture and verify Electron transport, fullscreen, Audio/Subtitles and seek; repeat with `LUMEX_LEGACY_OSD=1` to exercise the retained Lua fallback.
- Regression checks: `test:player` passed (41 passed, one native external-mpv test skipped); Lua bytecode compilation and diff checks passed. `test:stream` reported failures in provider-media-denial and rclone direct-stream tests, then stalled; stopped its test processes. Streaming verification remains unresolved.

Native topbar correction (2026-12-03): toolbar removal remained present in e21bc26; mpv also owns a direct `NSVisualEffectView` titlebar inside contentView, which the previous cleanup skipped. Detach that view without descending into HUD glass controls. macOS arm64 `npm run test:mac-player` passed (AppKit titlebar regression and sandboxed local-fixture playback/fullscreen/restore). Manual appearance check pending after restarting playback. Windows check pending: play a local fixture and exercise fullscreen/window controls; Windows implementation is unchanged.

Native HUD fade/cursor follow-up (2026-12-03): synchronized 250ms smooth opacity fade (Reduce Motion respected); replaced `setHiddenUntilMouseMoves` with owned, balanced `NSCursor hide`/`unhide`, restored on activity, focus loss, pointer exit, or HUD detachment. Opening playback requests a one-time activation/key-window handoff after its fullscreen transition; subsequent fullscreen toggles only restore key status if the helper is active. Window-state diagnostics now distinguish key window/application activation and report HUD cursor ownership. macOS arm64 build and AppKit startup/opacity regression passed. The first fixture integration attempt passed no-click startup focus assertions but failed the existing paused-position tolerance check after window restoration; a subsequent run exposed missing key-window focus at fullscreen completion, prompting the one-time handoff fix. Installed-app poster-only cursor/fade appearance remains a manual check. Windows check pending: open a local fixture without further input and verify existing overlay/cursor timeout; implementation changes are confined to AppKit.

### Native track labels — 2026-12-03

- macOS arm64: language-first audio/subtitle labels, bounded title-token fallbacks, codec/channels, Forced/SDH/commentary/audio-description flags, and original-title tooltips. Native label tests and actual AppKit audio/subtitle popover regression passed. The screenshot movie and installed application have not been retested.
- Windows pending: use a local multitrack fixture with release filenames as titles; check audio/subtitle selection and existing menu labels. This change is confined to the native macOS helper; Windows formatting remains unchanged.
- `npm run test:stream` again failed provider-media-denial and rclone direct-stream checks (also recorded above); streaming verification remains unresolved.

Default subtitle ordering (2026-12-03): native macOS picker places container-default subtitles directly below Off, preserving the remaining order and audio ordering. AppKit regression covers these positions. Windows pending: open a local multitrack fixture and verify existing subtitle selection/order; Windows implementation is unchanged.

Native no-click focus follow-up (2026-12-03): opening fullscreen now triggers a single PID-targeted activation from the library process, using the existing macOS focus helper outside Seatbelt, followed by the native focus RPC. Initial loads and reused-session loads both arm this handoff; hidden/windowed/transitioning states do not trigger it. Removed the ineffective handoff in the unused native window-delegate path (libmpv owns the playback window). Targeted session/focus tests passed (6/6), including one-shot focus gating, and a sandboxed fixture integration run confirmed active/key startup without a movie click. Earlier focus runs failed; installed-app cursor appearance still needs manual confirmation. Windows check pending: launch a fixture and confirm normal focus and idle cursor hiding; native-session handoff is macOS-only and the shared Windows focus implementation is unchanged.
Final untouched-fixture rerun passed, including explicit waits for key/active playback and then both `hudHidden` and `cursorHiddenByHUD` before any playback control input. This verifies helper cursor-hide ownership, not a visual observation of the system pointer.

## Initial playback buffer gate (2026-12-03)

- macOS helper now holds each movie paused before load, keeps its existing spinner visible, and requires at least 4 seconds after file-loaded plus 3 seconds of buffered media and ready fullscreen video output. Reader EOF allows short clips/resumes near the end. Missing cache telemetry no longer releases playback. A 30-second startup-buffer timeout reports failure instead of forcing playback; end-file cancels the gate.
- Verified on this Apple Silicon Mac: build, compiled startup-buffer boundary checks, AppKit HUD check (including spinner visibility after idle), and `npm run test:player` (42 passed, 1 optional external-mpv skip).
- Full native integration is not green: runs intermittently timed out waiting for loaded/controllable playback; traced runs played the local fixture but failed the same-helper HTTP movie-switch assertion after a load timeout. Do not treat smooth cold Drive playback, throttled streaming, or movie reuse as verified.
- `npm run test:stream` encountered `Cannot access 'activeProbesChecker' before initialization` in the rclone/media/player import cycle; the hanging run was interrupted after reporting two failures. This change does not touch those modules.
- Windows continues to use its existing external mpv startup path; this native Mac gate does not apply there. Concrete Windows check: open the same cold local/loopback fixture, switch titles, and verify pause/resume and first-frame behavior. A matching Windows loading gate remains follow-up work.

- Minimum loading time increased to 5 seconds at user request; tests were not run for this adjustment.

- Minimum loading time increased from 5 to 10 seconds at user request after stutter was reported immediately after the pause; tests were not run for this adjustment.

- Minimum loading time reduced from 10 to 4 seconds at user request; tests were not run for this adjustment.

## Per-movie playback preferences (2026-12-03)

- Audio/subtitle track (including Off), subtitle scale and brightness are stored in `movie-playback-settings.json`, keyed by library path. Volume stays global. Defaults are restored for a movie with no saved settings so reused players do not inherit another movie's choices.
- macOS source verification: TypeScript build, movie settings persistence/isolation test and player-launch tests passed. Live native playback restoration has not been verified.
- Windows follow-up: with a local multi-track fixture, select a different audio/subtitle track and subtitle size/brightness, close and reopen the app, and verify restoration. Open a second movie and verify defaults and independent saved choices. Repeat on native macOS playback.

## Left navigation sidebar (2026-12-03)

- Added a fixed 220px left sidebar (`Search`, `All Movies`, `Library` quick filters, `Folders` list with `+` create trigger, and `Settings` footer) and moved header actions (`TV Sharing`, `Sync`, `Add`) into `<header>`. Updated `.window-titlebar` to offset by `--sidebar-width` and moved `platform-win32` `header` back into normal flow below the 36px `titleBarOverlay`.
- Verified on macOS arm64: `npm run build`, `npm run test:folders-ui`, `npm run test:window-controls`, and visual screenshot inspection of the rendered Electron window.
- Windows check pending: launch the app on Windows 11 at minimum width (`860px`) and verify the 36px `titleBarOverlay` caption buttons do not overlap `<header>` actions, dragging works from both `.sidebar-titlebar` and `.window-titlebar`, and sidebar scrolling/focus states behave normally.
