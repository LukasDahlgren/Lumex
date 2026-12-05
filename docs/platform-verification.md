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

- **Player architecture.** Windows plays through the native Win32 player (`LumexPlayerPrototype.exe` with `libmpv-2.dll`) in AppContainer. Installers bundle both in `resources/bin`; packaging builds the player and fails if either file is missing. macOS uses the bundled native `LumexPlayerHelper` (`libmpv`) in Seatbelt.
- **Worker containment.** Windows uses Job Objects (kernel-enforced memory and CPU-rate caps). macOS uses Seatbelt, a parent RSS and reactive `SIGSTOP`/`SIGCONT` CPU-rate watchdog (768 MiB / 25% probe, 2 GiB / 50% remux, 4 GiB / 75% player), and `ulimit` file-size/CPU-time limits for bounded remuxes; RSS and CPU-rate limits are sampled in userspace rather than kernel-enforced. See [future security upgrades](future-security-upgrades.md#1-macos-worker-memory--cpu-rate-containment).
- **Playback VFS disk cache.** Off on both platforms; playback buffers in memory only.

## Remaining optional checks

- **Library title bar.** The Windows source build passed. An isolated Electron window at 1600 px and 108% zoom confirmed the toolbar begins at the top and Add clears the native caption buttons. The minimum-width smoke could not load its second window. On Windows, check that the toolbar wraps and stays clickable at minimum width. On Apple Silicon macOS, launch the library and confirm the toolbar and traffic lights keep their previous spacing.

- **Movie card resolution labels.** Windows source build passed. Visual checks are pending. On Windows and Apple Silicon macOS, confirm 4K HDR and 1080p movies show blue 4K and white HD beside their titles. Check that a long title still scrolls on hover and Edit movie still shows HDR.

- **Library poster titles.** Windows source build passed. Visual behavior is pending on both platforms. On Apple Silicon macOS, hover or Tab to a poster with a long title and check that the title scrolls to the end and back. Enable Reduce Motion and verify the title stays still.

| Area | Status | Next check |
| --- | --- | --- |
| Windows playback start-up | Windows 11 Pro: broker unit tests, the Windows AppContainer playback test, and a real-player MKV benchmark passed. A remote file's header is now checked by the Windows media broker on the first bytes mpv reads (no separate header request), and the first 4 MiB plus the range stream that continues them stay in memory, so returning to the start after reading an MKV index makes no new request. macOS still checks the header with a separate request before launch. | On Windows, run `npm run dev -- --trace-playback` and play an MKV from Drive from the beginning. Confirm `broker resumed the parked range` appears and only two `broker range` lines come before `playback started`. Rename a non-video file to `.mkv` in Drive and confirm Play shows **Playback blocked**. On macOS arm64, confirm Drive playback still logs `remote header check`. |
| Development data migration | Windows verified all 19 checkout files by hash after migration. An isolated Windows smoke test also covered repeat launches, preserving both files on a name collision, and packaged path selection. | On macOS arm64, start a writable source checkout with legacy watch history and a diagnostics log in the root. Confirm **Data folder** opens `.lumex-dev/`, the history still appears, and the log moved into its diagnostics directory. |
| Streaming remux upload ETA | Windows build and all 10 streaming regression tests passed. Live upload ETA is pending on both platforms. | On Windows and macOS arm64, upload a local fixture with Clean container enabled. Confirm the job shows a `~` ETA once upload speed is available and the Source size stays visible while output size is unknown. |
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

From `app/`, run `npm run dev:win-player` with the x64 Windows mpv development runtime in `resources-libmpv/` (`libmpv-2.dll` and `include/mpv/client.h`). This builds and opens Lumex with the native player for the normal **Play** action on local and Drive movies; installed builds include the same player. It uses the existing AppContainer and read-only media broker. Use `npm run dev` for the external mpv player. The native controls cover playback, seeking and fullscreen.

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


## Concurrent cleaning/remux and upload (2026-12-04)

- URL ingest, local uploads, cloud imports, and Clean/Deep Clean now pipe sandboxed FFmpeg output directly into authenticated `rclone rcat`. Download, local processing, encryption, and upload overlap with bounded buffering. There is no full local output staging file. Hidden cloud objects are published only after both workers succeed and the decrypted remote size matches the bytes streamed; cancellation and errors retain existing cleanup/recovery behavior.
- Windows host: TypeScript build; six streaming lifecycle regressions (upload before source EOF, upload rejection, byte ceiling, cancellation, incomplete consumption, hardware-to-software retry); real authenticated rclone progress; local-upload identity/move regression; metadata-cache tests; native encrypted-local-remote ingest and on-demand Deep Clean passed. Native AppContainer HDR fixture passed for both local and streamed inputs/outputs, including video/audio packet hashes, subtitle timing/languages, metadata stripping, duration, and seeking. `npm run test:stream` passed all 10 checks with real rclone. Installed application and its active job were left running; these source changes have not been activated there.
- The streaming MKV duration is a bounded numeric hint from sandboxed input probing. No seekable-file Cues/index rewrite occurs. Short-fixture seek passed; real Drive multipart upload, long HDR-movie late seeking/resume and network interruption remain unverified. A source without readable duration fails before upload; test local upload when a direct link has metadata at the end.
- macOS pending: run `npm run build:ts`, `node --test tests/remux-stream.cjs`, and the native strict remux / encrypted-remote ingest tests on Apple Silicon and Intel. Verify Seatbelt permits only inherited pipes, hardware failure stops the first upload before software retry, and cancellation/pause releases both workers. Then ingest the same small Drive fixture and confirm simultaneous download/upload, bounded RAM with no growing local movie file, and duration/late seek/resume in the native player. The native CI matrix now runs the lifecycle regressions and expanded streamed-output HDR checks; no hosted result has been observed for this change.

English/Swedish track filtering (2026-12-04). Windows native build passed. An isolated native HUD harness verified language aliases and regional tags, unknown-language visibility, independent audio/subtitle toggles, filtered-row selection, unchanged active track, and rendered menu layout. Streaming regression tests passed (8 passed; direct rclone integration skipped because rclone was unavailable). A real local multi-track playback smoke remains pending: open English/Swedish/French audio and subtitles, toggle Show all tracks in each menu, select French, then restore the filter and confirm playback stays selected. macOS implementation is unchanged; on macOS, play the same fixture and confirm existing unfiltered AppKit track menus still select each language.

macOS English/Swedish track filtering (2026-12-04). Implemented in the native AppKit popovers with the existing borderless row style, glass card, bounded scroll area, and subtitle sliders. Reviewed on Windows; macOS compilation, automated native HUD checks, and visual playback smoke are pending. On a Mac, run `npm run test:track-labels` and `npm run test:mac-player` from `app/`, then play a local fixture with English, Swedish, French, and unknown-language audio/subtitles. Verify default filtering, Show all tracks and Show English / Swedish in each menu, selecting French, independent toggles, unchanged playback when filtering, and the existing glass appearance and subtitle sliders at narrow/windowed and fullscreen sizes.


## Optional cleaning and preview generation (2026-12-04, historical)

The preview generation and playback thumbnail checks in this entry predate their removal.

- Transfer Options now default to Original mode for URL, local, and cloud-source uploads. Independent Clean container and Generate preview thumbnails checkboxes are unchecked; Deep Clean implies container processing. Original transfers preserve bytes/extensions, retain header and size verification plus atomic publication, require no FFmpeg/ffprobe, and receive no Cleaned marker.
- Opted-in sprite generation starts after foreground transfers drain, runs one job at a time, and reads the published movie through the internal stream broker. Its sandboxed FFmpeg worker uses one decoding/filter/encoding thread and bounded JPEG output, allocation, and time limits. It is independent of upload completion and is cancelled on quit. This extra cloud read may use the configured playback disk cache; sequential preview generation may fail for Original MP4/MOV with tail metadata without affecting the uploaded movie.
- Windows host: build, IPC request/default handling, renderer option dependency/default assertions, visual inspection of the isolated Electron Options panel, metadata regression, original local-upload identity/move tests with missing FFmpeg tools, native encrypted-remote ingest/cleaning, and sandboxed sprite generation passed. The sprite fixture verified the complete 200-tile sheet and rejected non-loopback source URLs. The installed app and its active jobs were not updated or restarted.
- macOS pending: run build, folders UI, IPC/metadata checks, and native encrypted-remote/sprite tests on Apple Silicon and Intel. In the actual app, verify both options start unchecked in all three transfer modes, Deep Clean locks container cleaning, Original MP4 keeps its extension and exact contents without a Cleaned badge, and opted-in previews appear after publication with only one Seatbelt worker. Verify quitting during preview generation stops the worker. Real Drive background reads, long-movie preview runtime, CPU/RAM measurements, and Mac UI appearance remain unverified.


## Windows RTX 3070 Deep Clean investigation (2026-12-04)

- Machine: Intel Core i5-10400F and NVIDIA GeForce RTX 3070, installed FFmpeg 9.1. Production LPAC NVENC probe initializes the NVIDIA API then exits with 0xC0000005; Direct3D GPU-device creation returns DXGI_ERROR_UNSUPPORTED (0x887a0004). A disposable 4 GiB launcher retaining LPAC did not fix GPU initialization. Isolated LPAC media-capability and registry-read-capability comparisons also failed; neither capability was added to production.
- Disposable standard AppContainer comparisons (synthetic input only) successfully initialized the RTX 3070. A 4K 10-bit encode initially exhausted the unchanged 2 GiB job budget with default NVIDIA buffering. Bounding NVENC to eight surfaces, zero lookahead and no B frames completed a 10-second synthetic 3840x2160/24 fps clip in 5.13 seconds. The production LPAC policy has NOT been relaxed, and this result does not establish production GPU support or real-movie timing.
- The original four-frame-thread x265 fallback also exhausted the production 2 GiB job budget. Windows source now bounds 10-bit software fallback to one frame/encoding thread, five lookahead frames, two B frames and two references. The 10-second synthetic clip completed in 65.94 seconds under the unchanged LPAC/memory limits. These settings trade compression efficiency/throughput for bounded memory; HDR pixel format and color mapping remain unchanged. Eight-bit x264 and macOS encoder parameters retain their previous settings. Windows NVENC arguments now also bound surface buffering for machines where the GPU passes the existing sandbox probe.
- Verification: TypeScript build, codec-argument regression and six streaming cancellation/fallback/output-limit tests passed. Final verification also passed: a three-second 4K 10-bit clip through the unmodified production LPAC launcher completed in 27.09 seconds including encoder detection/probing; five native HDR/Deep Clean checks passed (Mac VideoToolbox-only check skipped on Windows), and `npm run test:stream` passed all 10 checks. Synthetic samples do not establish full-movie throughput. All altered-policy launchers were disposable diagnostics under `.tmp`; no installed app, running job or production native sandbox binary was replaced.
- Pending: a production GPU design must explicitly address NVIDIA driver access while preserving strict isolation for untrusted movie parsing. Do not silently disable LPAC or grant broad registry/device access after a failed hardware probe. A separate raw-frame GPU encoder broker is a possible follow-up; it has not been implemented or verified. macOS check: rerun native Deep Clean/HDR fixtures and assert existing VideoToolbox selection and previous software codec arguments; Windows tuning is guarded by platform.


## Header-based URL download filenames (2026-12-04)

- URL downloads now inspect the initial 4 KiB before deciding the container extension. Extensionless endpoint/server/custom names receive the detected extension, mismatched supported video extensions are corrected, and an absent name falls back to `download` plus the detected extension. Compatible existing extensions are preserved. Existing strict filename/header checks for local files and playback are unchanged.
- Windows: TypeScript build and 18 focused URL/header safety tests passed, including extensionless URLs/custom names/server names, MKV/MP4/WebM detection, misleading extensions, byte-for-byte replay from the same response, unsupported HTML rejection, redirects, SSRF protections, and header timeout. `npm run test:stream` also passed all 10 checks. No installed app or running transfer was restarted.
- macOS pending: run `npm run build:ts` and `node --test tests/url-pipe.cjs tests/media-safety.cjs`, then add the same small extensionless MKV fixture URL and confirm the detected `.mkv` name appears in the job. The changed logic is shared TypeScript; no native platform behavior was modified.

## Windows isolated raw-frame GPU encoding (2026-12-04)

- Supersedes the production-GPU limitation in the investigation above. Compressed movies and final muxing remain in strict LPAC workers. A separate capability-free standard AppContainer encodes only parent-validated raw frames with NVENC; the decoder forwards audio/subtitles separately to the strict muxer. No production movie parser received broader driver permissions. Pipelines serialize GPU work and retain bounded buffering, output limits, cancellation, and software retry with fresh staging.
- Windows i5-10400F / RTX 3070: the actual three-worker pipeline processed a synthetic ten-second 3840x2160/24 fps 10-bit clip in 12.13 seconds, including startup/probing. This differs from the earlier 5.13-second direct-encoder diagnostic and does not establish full-movie throughput or zero additional upload time. The earlier bounded CPU comparison took 65.94 seconds. Each worker has a 2 GiB memory cap; aggregate memory can exceed the single-worker path.
- Verification passed: two GPU/frame-boundary tests, including actual NVENC for local and streamed sources, HDR signaling, both audio tracks, subtitle language/text, metadata stripping, duration, seeking, output limits, cancellation, and forced encoder failure followed by software retry. Nine native isolation/Deep Clean checks passed (one Mac-only skip); 26 ingest/authentication/metadata checks passed; all ten streaming regressions passed. The raw encoder also passed AppContainer denial checks for network, child processes, private files and writes. Installed app and active transfers were left running.
- Pending: real direct-link movie upload, long-file frame/timestamp behavior, Drive publication/playback, sustained CPU/RAM/GPU measurements, and late seeking. macOS: build and run the native HDR/Deep Clean fixtures on Apple Silicon and Intel, confirming unchanged VideoToolbox selection and fallback parameters; the raw-frame GPU path is Windows-only.


## Deep Clean output header startup timeout (2026-12-04)

- CPU/remux and GPU muxer output header inspection now allow up to 120 seconds for encoder startup instead of reusing the 15-second incoming-file check. Download validation retains its 15-second deadline. Errors identify Download, Deep Clean output, Remux output, or GPU Deep Clean output. Container signatures, byte replay, output ceilings, abort handling, worker sandboxing and the separate three-minute stall watchdog are unchanged.
- Windows: TypeScript build and 27 focused media-safety/download/stream-consumer checks passed. New timer-controlled regressions cover valid output arriving after 30 seconds, cancellation at the finite encoder deadline, and rejection of invalid output even with the longer startup allowance. `npm run test:stream` passed all 10 checks. Both GPU broker tests passed, including the native HDR/audio/subtitle streaming fixture. The installed app and its jobs were not restarted or updated.
- macOS pending: run build plus media-safety, url-pipe and remux-stream tests; deep-clean the local fixture through the software/VideoToolbox paths and confirm delayed valid output succeeds while cancellation still stops the worker. The GPU broker call-site change applies only to Windows; the shared encoder-output check also covers macOS.

## GPU Deep Clean sparse-track pipe deadlock (2026-12-04)

- Reproduced the reported 120-second output-header timeout using the supplied approximately 69.7 GB direct-link movie. Original video decoding/GPU encoding stopped after roughly 58 frames while the final muxer waited for the audio/subtitle input to initialize. A buffer-only change got past startup but reproduced a second stall after roughly 19 seconds of video. Neither is evidence of slow GPU encoding.
- The Windows broker now bounds the encoded-video startup queue to 16 MiB and makes the final LPAC muxer retain presentation timestamps while deriving decode timestamps for its own no-B-frame HEVC/AAC/SRT intermediates (`+igndts+nofillin`). Finite sidecar/final interleave delays prevent sparse-track buffering from growing indefinitely. Original-input parsing and AppContainer permissions are unchanged. Header timeout diagnostics now report per-stage byte counts.
- Actual source smoke: verified output exceeded 1 MiB in 14.73 seconds and 16 MiB in 21.18 seconds, with continued video/audio output past both original stall points. The diagnostic deliberately aborted at that byte limit; it did not download the entire movie or publish a cloud copy. This does not establish full-movie completion, final upload speed or playback. Installed app and other transfers were not restarted or updated.
- Windows validation: TypeScript build; actual NVENC HDR/audio/subtitle, cancellation, size-limit and forced software-retry checks; delayed-subtitle fixture; and all ten streaming regressions passed. Additional delayed-audio timing and complete-frame-count assertions are included in the GPU fixture. macOS pending: run native Deep Clean/HDR fixtures and confirm unchanged VideoToolbox/software settings; these GPU pipe changes are Windows-only.

## Streaming transfer source size (2026-12-04)

- Transfer jobs retain the known input byte count independently from rclone output statistics for URL, local, cloud import and after-upload cleaning. The header Content-Length was not lost; remux/re-encode output totals are unknown until completion. Cards now show a separate Source size line during startup and streaming instead of treating input size as an exact output denominator.
- Windows: TypeScript build and all ten streaming regressions passed. Renderer regressions check the source size before telemetry and alongside unknown-total streamed bytes without inventing a percentage; the encrypted-remote ingest regression checks URL source size survives publication. Installed app and active transfers were left running.
- macOS pending: run build, folders UI and encrypted-remote ingest tests, then start a small URL remux and confirm Source size stays visible before/after upload telemetry begins while output progress remains indeterminate. Shared renderer/TypeScript changed; no native paths or codec settings changed.

### Edit movie overview
- Windows: source build and Electron fixture passed. The fixture checks that clicking the poster, title, and year directly focuses the corresponding editor. It also checks draft and reset states, narrow-window scrolling with reachable save controls, and Clean routing. The fixture uses mocked movie data and operations.
- macOS pending: open Edit movie at 92% app zoom with a local fixture, click the poster, title, and year to check editor focus, then save a title change using the visible footer in a short window.

### Seeker thumbnail removal

- Windows verified with a rebuilt native helper, the sandboxed local/HTTP playback and seek integration, all 10 streaming tests, and the player and transfer UI suites. The installed app was left running.
- macOS pending. Build the AppKit helper, open a local movie, and drag the timeline to a later timestamp. Confirm playback resumes there and that transfer Options and Edit movie no longer expose a thumbnail action.

### Playback priority during imports

- Windows: TypeScript build and all 10 streaming regression tests passed. Live Drive contention is pending. Play a Drive movie while importing a remote video on a constrained connection and confirm the import yields as the buffer drops, resumes as it refills, and can be canceled while waiting.
- macOS pending: rebuild the native helper and repeat the Drive contention check. Also seek outside the buffered range, then pause or close playback and confirm import reads resume.

### Upload metadata and manual probing

- Windows passed the app build and streaming regression suite. Live Drive verification is pending.
- macOS pending. Upload a small movie with Clean container enabled and confirm the media badges appear automatically. Open Edit movie, trigger a manual probe, and confirm Analyzing clears even if another transfer completes while the dialog is open.

## Library toolbar after format filter removal

- Windows — the app build and renderer syntax check passed.
- macOS — pending. At minimum library width, verify Sort and the view control fit on the toolbar and the sidebar still switches library views.

## Sidebar branding

- Windows passed the app build after moving the branding into the titlebar row. An earlier Electron fixture check confirmed the 24px icon and matching navigation text size. Verify the updated row aligns with the toolbar and can drag the native window.
- macOS pending. Open the library and confirm the logo and name sit below the traffic lights, above the first navigation row, with room to drag the window.

## Sidebar search

- Windows passed the app build. Live layout and keyboard checks are pending.
- macOS pending. At minimum window size, confirm Search fits between the branding and library buttons, accepts keyboard input after pressing /, and clears with Escape.

## Movie page

- Windows passed the Electron movie-page and folder UI suite, local-library and renderer IPC tests, native mpv playback checks, and streaming regressions. Inspected the backdrop layout with fixture metadata. Verified live IMDb fallback and authenticated TMDB metadata for Arrival and Dune. Live Drive playback from the page is pending.
- Windows also loaded Dune's live backdrop in an isolated Electron window with the key set only in Windows user environment settings. The compiled main process found it without inheriting it from the launcher.
- Windows verified the sidebar Back layout at 800 × 600 and tested returning to the same poster with a click, a simulated mouse side-button event, and the navigation IPC message. A physical mouse check is pending.
- Windows reproduced browser history returning to the startup logo before the fix. In an isolated source app with a local fixture, the fixed build handled a simulated native Back command and browser history could no longer reopen the startup document.
- Windows verified that sidebar Back restores the exact scroll position at the bottom of a multi-row library, and that simulated mouse Back restores an offset above the bottom.
- Windows verified live TMDB artwork for “Star Wars Revenge of the Sith” with and without a release year. The metadata tests cover abbreviated titles, conflicting episode numbers and years, ambiguous titles, and IMDb title ID fallback.
- Windows verified that movie metadata resolves all seven previously unmatched titles in the cached cloud library after adding article normalization and artwork-based matching. The audit used cached titles and posters without syncing Drive.
- Windows verified the movie page at 1050 × 760 with a local media fixture and live backdrop artwork. The artwork touches the top and both edges of the main pane, the library toolbar is hidden, and the renderer tests confirm it returns on Back.
- Windows inspected the revised movie page with a local fixture and live Sherlock Holmes artwork at 1440 × 900 and 860 × 620. Cast sits beside the summary at the wider size and below it at the narrower size. The renderer suite verified expanding and collapsing a long synopsis.
- Windows inspected the compact metadata row with a local fixture and live Dune artwork. The renderer suite verified that the summary shows Dolby Vision while File details retains the full HDR, audio, and codec labels. The summary omits the watched badge during a rewatch.
- Windows verified the movie page format labels render as one plain text line with dot separators. The renderer suite checked the exact text and the detailed codec labels in File details.
- Windows verified Favorites beside Play in both states. The renderer suite checked action order, the gray outline, the selected yellow fill, and the absence of a duplicate under Manage movie.
- Windows inspected the inline File details section at 1250 × 920 and 860 × 620 with a local fixture. Renderer tests checked the displayed fields, opening Edit movie, and jumping to the section from the library context menu.
- Windows verified the movie page footer places Archive immediately left of Delete, and that Delete opens the existing confirmation dialog.
- Windows verified the top-right movie options menu opens under its trigger, closes on Escape, and routes copying, folder management, and watched actions. File details now follows the backdrop directly.
- Windows verified that Share to TV opens the setup dialog for the selected cloud movie from the main action row. The visual check also confirmed the action is absent on a local-only fixture.
- macOS pending. At minimum window width, open a local movie from its poster with Enter. Verify Play or Resume and the management buttons remain reachable, the native player opens only after Play, and Escape from the movie page returns focus to the poster.
- macOS pending for Back. Confirm the button sits below the traffic lights, opens the previous library view on click or mouse Back, and leaves room to drag the titlebar. Try mouse Back immediately after a cold launch to confirm the startup logo cannot reappear.
- macOS pending for scroll restoration. Scroll to the bottom of a multi-row library, open a visible movie, then return using Back and confirm the same row stays in view.
- macOS pending for the edge-to-edge backdrop. Open a movie with artwork and confirm the image starts at the top beside the sidebar, the native titlebar remains draggable, and Back restores the library toolbar.
- macOS pending for the revised movie summary. Open a movie with a long synopsis at default zoom, expand and collapse it, then narrow the window and confirm cast moves below the playback controls.
- macOS pending for the compact metadata row. Open a watched Dolby Vision movie at default zoom and confirm the summary labels are readable and File details still shows the codec and audio format.
- macOS pending for the movie page actions. At minimum window width, open a cloud movie, toggle Favorites, and verify Play, Favorites, and Share to TV remain reachable when the row wraps. Confirm Share to TV opens the setup dialog for that movie.
- macOS pending for inline File details. At minimum window width, open a local movie with a long path, confirm the columns wrap and Edit movie opens, then close it and verify focus returns to Edit movie.
- macOS pending for movie options. Open the three-dot menu at minimum window width and confirm it clears the titlebar, stays aligned with its trigger, and returns focus to the trigger on Escape.
- Windows verified the roomier sidebar spacing in the folders UI snapshot: the brand row clears the window top, Back lines up with the row icons, and the folders UI suite passes.
- macOS pending for sidebar spacing. Confirm the brand row still sits below the traffic lights without overlap and the Library and Folders sections fit without scrolling at minimum window height.
- Windows verified the collapsible sidebar in the folders UI suite at 880px: the sidebar becomes inert and hidden, the rail toggle opens it as an overlay with focus inside, Escape and the scrim close it, `/` opens it to search, and widening the window restores it. Screenshots confirmed the collapsed and overlay layouts.
- macOS pending for the collapsible sidebar. Narrow the window below 960px and confirm the rail toggle sits to the right of the traffic lights without overlap, the header content clears it, the overlay sidebar slides in under the traffic lights, and the titlebar stays draggable when the sidebar is closed.

## Windows worker sandbox hardening (2026-12-05)

Windows-only change in `app/native/windows/media-sandbox.cpp`: per-launch AppContainer profiles with stale-profile cleanup, the child-process mitigation (workers now start `DETACHED_PROCESS`), extension-point and Low-label image-load mitigations, and `JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION`. macOS code is unchanged.

- **Windows 11 Pro (this machine, FFmpeg 9.1 Gyan full build, RTX 3070):** `test:win-sandbox` 6/6 (player, probe, remux, and raw-encoder modes; new mitigation, crash-termination, and per-launch-profile assertions), `test:player` 43/43 (1 skip), `test:stream` 10/10, and a sandboxed raw NVENC capability check passed. A killed launcher left its profile, and the next launch removed it.
- **Pending on Windows:** Drive playback smoke and a full GPU Deep Clean with `npm run dev`. Confirm that `%LOCALAPPDATA%\Packages` has no `lumex.sandbox.*` folders left after closing the player and starting another playback. The old `lumex.media*.v1` / `lumex.rawvideoencoder.v1` profiles are not removed automatically, because installed older builds still use them.
- **macOS:** no check needed; the Seatbelt path does not use this launcher.

Windows Fluent playback chrome (2026-12-05): the native Windows player HUD, caption and inspector were rebuilt as a single rounded control bar with a shared fade, hover/press/active animations, accent-coloured sliders, tooltips, a scrub-time bubble, scaling track menus, a fading inspector card and a smooth loading ring. Fixes: reversed skip-arrow heads, the hard line across the picture at the start of the bottom gradient, the title/gradient popping while the transport faded, and the transport leaving a seek bar and gradient stuck on screen when idle. Tested on Windows 11 (RTX 3070, 240 Hz display) with the 60 s fixture, windowed 1920×1080 and fullscreen 3840×2160. Captured and checked: the fade-out (about 0.3 s, fully clears; the old build left a seek bar and gradient on screen), fullscreen title and bar, hover plate, tooltip, scrub-time bubble, Audio card with its active indicator, Info card, skip-arrow direction, and the loading ring; partial repaints cost about 3.4 ms at 4K. NOT verified yet: the Subtitles card and its sliders, Audio to Subtitles to Info switching, dismissal by outside click or Escape, the Shift+I card, Show all tracks height change, Windows animations off (Reduce Motion), and DPI changes between monitors. Pending Windows check: run those with 
pm run dev:win-player. macOS: AppKit HUD is unchanged; on a Mac, play the local fixture and confirm the native glass HUD still behaves as before (no shared code was touched).

## Background Deep Clean queue (2026-12-05)

Deep Clean no longer runs inside URL download, local upload or cloud import. Those transfers run Clean container (fail-closed), mark the movie Cleaned and add it to a persistent, one-at-a-time Deep Clean queue (`deep-clean-queue.json` in the data folder) that reuses the on-demand cloud cleaner and its recoverable swap. Shared TypeScript plus a one-line decoder thread change in `gpu-encode.ts` (Windows-only path).

- **Windows 11 Pro (this machine, RTX 3070, 12 logical processors, FFmpeg 9.1 Gyan full build), 20 s 3840x2160/24 fps 10-bit HEVC at 43 Mbit/s with 5.1 AAC, local source piped through the production sandbox:** Clean container 49–58 MB/s before and 57–59 MB/s after (unchanged, as expected). Deep Clean (three-worker GPU pipeline) 16.7–18.6 fps (3.8–4.2 MB/s) before and 22.5–25.5 fps (5.1–5.7 MB/s) after giving only the decoder `-threads 0`. A sweep of decoder threads (1, 2, 4, 6, 8, auto) gave 13.5, 18, 18–22, 22–24, 22–23 and 23–24 fps; the pipe, not the decoder, is the limit past about six threads. Decoder peak commit measured outside the sandbox with the same arguments: 0.42 GB (1 thread), 0.46 GB (2), 0.98 GB (auto = 12), 1.11 GB (16), 1.84 GB (an explicit 32, which FFmpeg's automatic mode does not select), against the 2 GiB job cap. The workers are not visible to a normal-integrity process, so the in-sandbox peak was not read directly.
- **Windows tests:** `test:safety` includes the new `tests/deep-clean-queue.cjs` (12 checks: persistence across restart, one at a time, retry/reorder/cancel, idle gate, orphan staging, an untrusted staging name in the queue file is never deleted, inline container clean marking Cleaned and queueing, swap on success, failure leaves the original, cancel removes staging, quit then resume with no quit prompt); `test:stream` 10/10, `test:player` 45 passed (1 skip), `test:win-sandbox` 6/6.
- **Not verified:** a real Drive movie through the queue (the cloud, rclone and sandbox remux are faked in the tests), the queue UI during real playback, and the idle-only setting against a live player. Verify on Windows with `npm run dev`: queue one small cloud movie from **Clean movie (for TV/DLNA)** with Deep clean, confirm it shows `Deep cleaning` with a percentage and speed in Transfers, quit Lumex mid-run, relaunch, and confirm it returns to `Queued`, finishes, shows the Deep Cleaned badge, and leaves no `.lumex-clean-*.stage.mkv` or `.backup` object in the cloud folder.
- **macOS check (one concrete check):** On a Mac, upload the 60 s fixture (`npm run fixture:video`) with **Deep clean** selected. Confirm the transfer finishes with a **Cleaned** badge at remux speed, a `Deep Clean` row appears in Transfers and runs with VideoToolbox (the job log reads `Deep-cleaning with GPU`), then the badge becomes **Deep Cleaned**. While it runs, `ps -o rss=,pcpu= -p <ffmpeg pid>` should stay under 2 GiB RSS and below the 50% CPU watchdog budget. Quit with Cmd+Q mid-run and relaunch: the entry must return to `Queued` and no `.lumex-clean-*.stage.mkv` may remain in the cloud folder. The macOS encoder arguments (`-threads 4`, `hevc_videotoolbox`, Seatbelt profile and RSS/CPU watchdogs) were not changed; the decoder thread change applies only to the Windows raw-frame GPU path.

## Windows worker ASLR and heap mitigations (2026-12-05)

`LumexMediaSandbox.exe` now also starts every worker (ffprobe, remux, strict decoder, GPU encoder, muxer and mpv) with forced image relocation, bottom-up and high-entropy ASLR, and termination on heap corruption. Windows-only native change; macOS workers are unaffected.

- **Windows 11 Pro (this machine, RTX 3070, Gyan FFmpeg 9.1 full build):** `test:win-sandbox` 6/6, and its `process mitigations` check now also reads the three ASLR flags back inside the worker (heap termination cannot be queried; the workers starting with it set is the signal). Sandboxed Deep Clean on NVENC ran a 20 s 4K 10-bit clip at 22–23 fps and Clean container at 56 MB/s, unchanged. `test:player` 45 passed (1 skip), `test:stream` 10/10, `test:safety` 95 passed (9 skipped).
- **Manual check (user, same machine):** a Drive-streamed HDR movie with subtitles plays normally in the app under the new mitigations.
- **macOS check:** none needed; `app/native/windows/media-sandbox.cpp` is not built or used on macOS. Confirm `npm run test:safety` still passes on a Mac.
