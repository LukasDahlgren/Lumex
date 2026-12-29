# macOS single-app player (window ownership in `Lumex.app`)

Move playback window and native HUD ownership into `Lumex.app` while keeping `libmpv` decoding, demuxing, and GPU video rendering isolated inside the Seatbelt-sandboxed `Lumex Player` worker via `CAContext` / `CALayerHost`.

Status: Planned (2026-12-29). Designed to be executed in an isolated worktree on an Apple Silicon Mac.

## Goals

1. **One `Lumex` app on macOS.** No second `Lumex Player` icon in the Dock or `Cmd+Tab` while a movie is playing.
2. **Native menu-bar & top-bar behavior.** Clicking the video player from Safari (or any other app) switches the top-left menu bar to `Lumex`, and dragging the pointer into the top bar never pops Safari or the Lumex library window in front of the movie.
3. **Stronger sandbox.** Fulfill the `launchservicesd` item in [security-roadmap.md](security-roadmap.md): because the media worker no longer owns an `NSWindow`, drop `com.apple.coreservices.launchservicesd` and `com.apple.windowmanager.server` from `buildPlayerSandboxProfile`.
4. **Zero playback regressions.** Keep `vo=gpu-next`, Vulkan/MoltenVK (`macvk`), 4K HDR10 + EDR headroom, all Dolby Vision profiles, 120 Hz ProMotion pacing, Liquid Glass HUD, startup hold & subtitle warm-up, aspect-locked live resize, borderless fullscreen, and helper prewarming.

## Why the current two-app compromise exists

Today, `Lumex Player.app` is a separate Seatbelt-sandboxed process that owns the playback `NSWindow` and `NativeHUD`. macOS only allows `NSApplicationActivationPolicyRegular` processes to own the top-left menu bar, and every `Regular` process appears in the Dock and `Cmd+Tab`.

- With `Accessory` (`LSUIElement`), there is no second Dock icon, but Safari or the Electron `Lumex` library keeps owning the top-left menu bar and pops forward when the pointer hits the top edge.
- With `Regular` (commit `924df943`), top-left focus and top-bar hover work properly, at the cost of a temporary second `Lumex Player` app in the Dock and `Cmd+Tab` while a movie is open.

Moving `NSWindow` + `NativeHUD` ownership into `Lumex.app` makes the player a second window of the single `Lumex` app—eliminating both trade-offs while tightening the sandbox.

## Target architecture

```mermaid
flowchart LR
  subgraph LumexApp["Lumex.app (Regular macOS app — single Dock icon & menu bar)"]
    Main["Electron Main (player.ts, native-mac-player.ts)"]
    LibWin["Library BrowserWindow"]
    HostAddon["lumex-mac-player-host.node (frozen N-API addon)"]
    PlayerWin["Player NSWindow (borderless FS + windowed aspect resize)"]
    LayerHost["CALayerHost (contextId)"]
    HUD["NativeHUD (Liquid Glass controls, popovers, Up Next, cursor)"]

    Main <-->|"N-API calls / TSFN events"| HostAddon
    HostAddon --> PlayerWin
    PlayerWin --> LayerHost
    PlayerWin --> HUD
  end

  subgraph Worker["Lumex Player worker (Seatbelt + LSBackgroundOnly + Prohibited policy)"]
    RPC["JSON-RPC 2.0 loop (0700 Unix socket)"]
    MPV["libmpv (gpu-next / macvk / MoltenVK / VideoToolbox)"]
    Metal["CAMetalLayer"]
    CACtx["CAContext (exports uint32 contextId)"]

    RPC <--> MPV
    MPV --> Metal
    Metal --> CACtx
  end

  Main <-->|"0700 Unix socket (JSON-RPC 2.0)"| RPC
  CACtx -.->|"WindowServer / CARenderServer (contextId)"| LayerHost
```

### Process responsibilities

| Concern | Owner after migration |
|---|---|
| `NSWindow`, borderless fullscreen, `NSApp.presentationOptions`, aspect-locked live resize, `Cmd+W` / `Cmd+~` | `Lumex.app` (`lumex-mac-player-host.node`) |
| `NativeHUD`, `CinemaControls`, track menus, track rename, quality popover, Playback info, Skip pill, Up Next row, cursor hiding | `Lumex.app` (`lumex-mac-player-host.node`) |
| Display EDR headroom, `NSScreen` changes, backing scale factor, resize dimensions | Read in `Lumex.app` host addon, pushed to worker over Unix socket |
| Media demuxing, decoding, subtitles, buffering, startup hold, subtitle slots, `skip-join.h`, render warmup glyph, `vo-passes` render sync, audio (`audiohald`) | Sandboxed `Lumex Player` worker |
| Video frame rendering (`gpu-next` + MoltenVK `CAMetalLayer`) | Sandboxed `Lumex Player` worker → exported via `CAContext` → composited in `Lumex.app` via `CALayerHost` |

### Addon build pattern

`lumex-mac-player-host.node` follows the exact same zero-`node-gyp` pattern already proven in [`app/native/mac-menu/`](../../app/native/mac-menu/) and [`app/scripts/build-mac-menu.mjs`](../../app/scripts/build-mac-menu.mjs):
- Frozen N-API v8 declarations in `bridge.c`, linked with `-undefined dynamic_lookup` and `-install_name @loader_path/lumex-mac-player-host.node`.
- Compiled with macOS Command Line Tools (`xcrun clang`), signed with `--options runtime`, and unpacked via `asarUnpack: assets/**/*` into `assets/mac-player-host/lumex-mac-player-host.node`.
- Loaded lazily by `app/src/main/native-mac-player-host.ts`.

---

## Phase 0 — Feasibility spike on macOS (Go / No-Go gate)

**Do not refactor `main.m` or move the HUD until Phase 0 passes on real Apple Silicon hardware.**

### What the spike must prove

Build a minimal throwaway prototype (two small Objective-C executables in a scratch folder or `app/scripts/spike-mac-calayerhost/`, ~200 lines total) linking the worker against the installed app's pinned `libmpv.2.dylib`:

1. **Worker (`spike-worker`):**
   - Sets `[NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited]` (no Dock icon, no menu bar).
   - Starts `libmpv` with `vo=gpu-next`, `gpu-api=vulkan`, `gpu-context=macvk`, `target-colorspace-hint=yes`, `hwdec=auto-safe`.
   - Exports mpv's `CAMetalLayer` via private `CAContext` (`+[CAContext remoteContextWithOptions:@{ kCAContextCIFilterBehavior: ... }]`, `context.layer = metalLayer`) and prints `context.contextId` to stdout.
   - **Test two layer-attachment strategies** (prefer Strategy A if it works cleanly without patching `libmpv`; fall back to Strategy B if `macvk` needs a clean headless hook):
     - **Strategy A (unmodified `libmpv`):** Let `macvk` initialize its offscreen/ordered-out `NSWindow` (or zero-alpha offscreen window at `(-10000, -10000)` / `orderOut:`), locate mpv's `CAMetalLayer` on its video view, and attach/mirror it into `CAContext` while updating the window/layer `bounds` and `contentsScale` from host resize messages.
     - **Strategy B (minimal patch in [`app/scripts/build-mac-libmpv.sh`](../../app/scripts/build-mac-libmpv.sh)):** Add a small macOS patch to mpv's `video/out/mac/` (`macvk` / `common.swift`) so a headless option (e.g. `--macos-render-to-cacontext` or passing a `CALayer*` / `CAContext` callback) creates the `CAMetalLayer` directly inside a `CAContext` with **no `NSWindow` at all**, and accepts externally supplied `{ width, height, scale, edrHeadroom, potentialEdrHeadroom }` updates. (Strategy B is cleaner long-term and avoids offscreen-window side effects with `windowmanager.server`.)
2. **Host (`spike-host`):**
   - Regular macOS app (`NSApplicationActivationPolicyRegular`) with an `NSWindow` (windowed + borderless fullscreen).
   - Adds a `CALayerHost` sublayer with `layerHost.contextId = workerContextId` and `layerHost.geometryFlipped` / `contentsScale` matched to the window.
   - Places a translucent `NSGlassEffectView` / `NSVisualEffectView` test pill over the `CALayerHost`.
   - Wraps `spike-worker` in Seatbelt via `lumex-sandbox` **without** `com.apple.coreservices.launchservicesd` and **without** `com.apple.windowmanager.server`.

### Explicit Go / No-Go criteria

Every item below must pass before starting Phase 1:

- [ ] **Real 4K HDR10 + Dolby Vision EDR boost:** On a MacBook XDR/HDR display, highlights visibly exceed SDR white (`NSScreen.maximumExtendedDynamicRangeColorComponentValue > 1.0` activates) and match current `Lumex Player` output side-by-side—no washed-out PQ, clipped highlights, or color shift.
- [ ] **Dynamic brightness & display switching:** Changing MacBook brightness keys or dragging the window between an HDR built-in display and an SDR external monitor updates tone-mapping without freezing or corrupting colors.
- [ ] **Liquid Glass compositing:** Native glass/material overlays and popovers draw cleanly above `CALayerHost` with no black backdrop boxes, z-order bugs, or HDR washout.
- [ ] **Resize & borderless fullscreen:** Live dragging window edges and toggling borderless fullscreen produce no Vulkan swapchain deadlocks, stuck black frames, or stretched aspect ratios.
- [ ] **Tighter Seatbelt profile:** `spike-worker` renders cleanly under Seatbelt with `com.apple.coreservices.launchservicesd` and `com.apple.windowmanager.server` **denied**, and `log show` shows no unexpected denials.
- [ ] **Smooth frame pacing:** 4K 24fps / 60fps playback shows zero dropped frames and comparable GPU/CPU/power draw to current `Lumex Player`.

### If the spike fails

Stop the worktree and record the exact macOS/CoreAnimation/mpv limitation in `docs/plans/security-roadmap.md`. Do not ship degraded HDR or stuttery resizing just to hide the temporary Dock icon.

---

## Phase 1 — Headless `Lumex Player` worker

Once Phase 0 passes, strip all window/HUD/AppKit-activation code out of [`app/native/mac/main.m`](../../app/native/mac/main.m) so `Lumex Player` becomes a pure sandboxed playback & surface-export worker.

### Changes

1. **Worker entrypoint (`app/native/mac/main.m`):**
   - Run with `NSApplicationActivationPolicyProhibited` (no Dock icon, no `Cmd+Tab`, no `NSApp.mainMenu`, no `applicationShouldHandleReopen:`, no `styleWindow:`).
   - Remove `#import "playback-window.h"`, `#import "cinema-controls.h"`, `#import "native-hud.h"`, and `track-labels.h` from the worker (moved to Phase 2's host addon).
   - Keep all libmpv playback state & logic intact:
     - `startup-buffer.h` + startup hold (`advanceStartupHold`, `endStartupHold`, `rearmStartupHold`)
     - Subtitle warm-up overlay (`WarmupOverlayId`) and `vo-passes` render sync (`startRenderSync`, `renderSyncReplied:`)
     - Dual-slot hot subtitle switching (`hotSubtitles`, `syncSubtitles`, `selectSubtitle:`)
     - `../skip-join.h` rapid-skip coalescing
     - `requestStats` / `parseVoPassesNode:` / frame-health reporting
     - `parseTrackListNode:` / `parseChapterListNode:`
     - `--verify-sandbox-deny` security test hook and `--snapshot` smoke test hook
   - Export the `CAContext` `contextId` via a new JSON-RPC notification:
     - `surface-ready`: `{ contextId: uint32, width: number, height: number, scale: number }`
   - Add JSON-RPC methods from Electron main to drive the headless surface:
     - `setSurfaceGeometry`: `{ width, height, scale, fullscreen }` (replaces window resize/fullscreen observers; updates layer bounds/scale and triggers `fsExitAwaitingRender` / `lastResizeAt` render-sync logic)
     - `setDisplayMetrics`: `{ edrHeadroom, potentialEdrHeadroom, displayId }` (if Strategy B / needed by Phase 0)
     - `keypress`: `{ key }` (for forwarded mpv default bindings from the host window)
     - `setVolume`: `{ volume }` and `toggleMute` (or reuse `command` allowlist for HUD actions)
   - Remove HUD-only RPCs from the worker (`setSkipPrompt`, `setUpNext`, `setUpNextPoster`, `setRemoteQuality`, `setRemoteConnection`, `setTrackNames`, `focus`, `getWindowState`, `setFullscreen` window manipulation)—those now live directly inside `Lumex.app`.
2. **Helper bundle plist ([`app/scripts/build-mac-player.mjs`](../../app/scripts/build-mac-player.mjs)):**
   - Change `Lumex Player.app`'s background key from `LSUIElement` to `LSBackgroundOnly` so LaunchServices treats it strictly as a non-UI background worker.
3. **Optional pinned `libmpv` patch ([`app/scripts/build-mac-libmpv.sh`](../../app/scripts/build-mac-libmpv.sh)):**
   - If Phase 0 selected Strategy B, store the minimal patch in `app/scripts/patches/mpv-macos-cacontext.patch`, apply it deterministically during `build-mac-libmpv.sh`, record the patch hash in `MPV-PROVENANCE.txt`, and rebuild `resources-libmpv-mac`.

---

## Phase 2 — In-process macOS player host addon (`Lumex.app`)

Create `app/native/mac-player-host/` modeled directly after [`app/native/mac-menu/`](../../app/native/mac-menu/).

### New files

- `app/native/mac-player-host/bridge.c` — Frozen N-API v8 bridge (no `node-gyp`), exposing:
  - `openWindow(optionsJson, onEvent)` / `closeWindow()`
  - `attachSurface(contextId, width, height, scale)` / `detachSurface()`
  - `focusWindow()` / `setFullscreen(bool)` / `getWindowState()`
  - `updateStatus(statusJson)` (position, duration, paused, buffering, starting, volume, mute, seekable, mediaTitle, tracks, audioTrack, subtitleTrack, subScale, subPos, subBrightness, subYellow, subBackground)
  - `updateStats(statsJson)`
  - `setTrackNames(namesJson)`
  - `setSkipPrompt(kind, label)`
  - `setUpNext(payloadJson)` / `setUpNextPoster(id, buffer)` (raw binary buffer—no base64 JSON limit needed!)
  - `setRemoteQuality(enabled, quality)` / `setRemoteConnection(stateJson)`
  - `destroy()`
- `app/native/mac-player-host/PlayerHostWindow.m` — Manages the `NSWindow` owned by `Lumex.app`:
  - **Window setup:** Dark Aqua appearance, transparent hidden titlebar, `NSWindowStyleMaskFullSizeContentView`, aspect-locked live resize (reuses `playback-window.h`).
  - **Video layer:** Hosts `CALayerHost` with `contextId` pinned to `contentView.bounds`, synced `contentsScale`, and black `videoCover` layer on top during movie switches.
  - **Borderless fullscreen inside `Lumex.app`:**
    - Moves the player `NSWindow` to `screen.frame` (borderless, no macOS Space switch so Liquid Glass HUD stays in the same window above HDR video).
    - Sets `NSApp.presentationOptions = NSApplicationPresentationAutoHideMenuBar | NSApplicationPresentationAutoHideDock` **only while the player `NSWindow` is key and fullscreen**.
    - On `NSWindowDidResignKeyNotification` (e.g. user switches to the `Lumex` library window via `Cmd+~`, or switches to Safari) or on exiting fullscreen, immediately resets `NSApp.presentationOptions = NSApplicationPresentationDefault` so the library window keeps a normal menu bar and Dock.
    - On `NSWindowDidBecomeKeyNotification` while fullscreen, re-applies `AutoHideMenuBar | AutoHideDock`.
  - **Native HUD:** Embeds `NativeHUD` (`cinema-controls.h`, `native-hud.h`, `track-labels.h`) as a subview above the `CALayerHost` layer; forwards user interactions (`play`, `pause`, `seek`, `volume`, `mute`, `selectAudio`, `selectSubtitle`, `setSubtitleAppearance`, `setSubScale`, `setSubPos`, `setSubBrightness`, `renameTrack`, `skip`, `mark`, `upNextSelect`, `upNextDismiss`, `upNextClose`, `selectQuality`, `requestStats`, `close`, `geometryChanged`, `displayMetricsChanged`) back to Electron main via the N-API TSFN callback.
  - **Keyboard & shortcuts:**
    - Local key monitor scoped strictly to `event.window == self.playerWindow` (never intercepts keys meant for the Electron library `BrowserWindow` or `mac-menu` popover!).
    - `Cmd+W` closes only the player window (does not touch the library window).
    - `Cmd+Q` passes through to `Lumex.app`'s standard Electron menu (`before-quit` confirmation).
    - `Cmd+~` passes through to AppKit so users can cycle between the player window and the library window naturally.
  - **Live resize & display tracking:**
    - Observes `NSWindowDidResizeNotification`, `NSWindowWillStartLiveResizeNotification`, `NSWindowDidEndLiveResizeNotification`, `NSWindowDidChangeScreenNotification`, `NSWindowDidChangeBackingPropertiesNotification`, and `NSApplicationDidChangeScreenParametersNotification`.
    - Reports updated `{ width, height, scale, fullscreen, edrHeadroom, potentialEdrHeadroom, displayId }` to Electron main to forward to the worker.
- `app/src/main/native-mac-player-host.ts` — Typed loader and handle (same resolution order as `native-mac-menu.ts`: `app.asar.unpacked/assets/mac-player-host/lumex-mac-player-host.node`, dev `assets/mac-player-host/...`).
- `app/scripts/build-mac-player-host.mjs` — Compiles `lumex-mac-player-host.node` with `xcrun clang`, `-fobjc-arc -fblocks`, `-Wall -Wextra`, `-undefined dynamic_lookup`, `--options runtime` signature, and `.build-hash` incremental caching.

---

## Phase 3 — Electron main integration & cleanup

1. **[`app/src/main/native-mac-player.ts`](../../app/src/main/native-mac-player.ts):**
   - Validate `surface-ready` notification from the untrusted worker (`contextId` must be a safe positive 32-bit integer `1 <= id <= 0xffffffff`).
   - Pair `NativePlayerSession` with `NativeMacPlayerHost`:
     - On `load`: open/show the host `NSWindow` immediately (covered with black + loading spinner, zero wait for worker window creation), send `setSurfaceGeometry` + `load` to worker.
     - On `surface-ready`: attach `contextId` to `CALayerHost` inside the host `NSWindow`.
     - On worker `status` / `stats`: push directly to `NativeMacPlayerHost` (and existing `observer` callbacks).
     - On HUD action from `NativeMacPlayerHost`: route mpv commands to the worker RPC, or library callbacks (`skip`, `mark`, `upNext*`, `renameTrack`, `selectQuality`) directly to `player.ts` observer.
     - On worker crash/exit: detach `CALayerHost`, close the host `NSWindow`, save final progress, and keep `Lumex.app` healthy.
     - On EOF without Up Next: hide/close the host `NSWindow`, keep worker idle/prewarmed (or recycle).
   - Keep `getActiveNativeWindowState()` reading from `NativeMacPlayerHost.getWindowState()` (merging worker state where needed for `native-mac-integration.cjs`).
2. **[`app/src/main/player.ts`](../../app/src/main/player.ts) & [`app/src/main/index.ts`](../../app/src/main/index.ts):**
   - `app.on("activate")` → `restoreActivePlayerWindows()` → calls `host.focusWindow()` directly in-process (instant, no `osascript` JXA process!).
   - Verify `window-all-closed` ignores the native `NSWindow` (Electron only tracks `BrowserWindow` instances, so closing the player `NSWindow` never closes `Lumex.app`, and closing the library `BrowserWindow` on macOS still hides it as before).
3. **[`app/src/main/player-focus.ts`](../../app/src/main/player-focus.ts):**
   - Remove the macOS `/usr/bin/osascript` JXA activation branch once the player window lives inside `Lumex.app` (keep the Windows PowerShell `AppActivate` path untouched).
   - Update [`app/tests/player-focus.cjs`](../../app/tests/player-focus.cjs) accordingly.

---

## Phase 4 — Seatbelt sandbox tightening

1. **[`app/src/main/sandbox.ts`](../../app/src/main/sandbox.ts):**
   - Remove `"com.apple.coreservices.launchservicesd"` and `"com.apple.windowmanager.server"` from `allowedMachGlobalNames` in `buildPlayerSandboxProfile`.
   - Test with `(with report)` on macOS whether `"com.apple.windowserver.active"` can also be removed (keeping `"com.apple.CARenderServer"` for `CAContext`), and prune any AppKit-only sysctls/metadata literals that the headless worker no longer touches.
2. **[`app/tests/process-isolation.cjs`](../../app/tests/process-isolation.cjs):**
   - Add `"com.apple.coreservices.launchservicesd"` and `"com.apple.windowmanager.server"` to the `denied` Mach services assertion list for `buildPlayerSandboxProfile`.
3. **Security docs:**
   - Update [`docs/plans/security-roadmap.md`](security-roadmap.md) (mark the `launchservicesd` item done!) and [`docs/reference/media-safety.md`](../reference/media-safety.md).

---

## Phase 5 — Packaging, signatures, and `--patch` updates

1. **[`app/scripts/copy-renderer.mjs`](../../app/scripts/copy-renderer.mjs):**
   - Call `buildMacPlayerHost({ reuse: true })` on `darwin` (right next to `buildMacMenu({ reuse: true })`).
2. **[`app/scripts/quick-package.mjs`](../../app/scripts/quick-package.mjs):**
   - Add `native/mac-player-host` and `scripts/build-mac-player-host.mjs` to `macInputs` in `bundleFingerprint()`.
   - Because `update:mac -- --patch` runs `npm run build` (which runs `copy-renderer.mjs` → `buildMacPlayerHost`) and `rebuildMacPlayerInBundle`, Raycast **Update Lumex** (`update-app lumex --on air`) will automatically rebuild `app.asar`, `lumex-mac-menu.node`, `lumex-mac-player-host.node`, and the headless `Lumex Player` worker together!
3. **[`app/scripts/verify-native-player.cjs`](../../app/scripts/verify-native-player.cjs) & [`app/scripts/verify-mac-signature.cjs`](../../app/scripts/verify-mac-signature.cjs):**
   - Verify `assets/mac-player-host/lumex-mac-player-host.node` exists, is `arm64`, and is signed with `--options runtime` and zero unexpected entitlements.
   - Keep verifying `Lumex Player.app` and `lumex-sandbox` signatures and no-media-capture entitlements.
4. **[`app/package.json`](../../app/package.json):**
   - Add `"build:mac-player-host": "node scripts/build-mac-player-host.mjs"`.

---

## Phase 6 — Verification

### Automated tests
- **Headless (Windows + macOS):**
  - `npm run typecheck`
  - `npm run build`
  - `npm run test:player` (update `tests/native-mac-session.cjs`, `tests/player-focus.cjs`, `tests/player-launch.cjs`, `tests/playback-library-window.cjs`)
  - `npm run test:safety` (including updated `tests/process-isolation.cjs` asserting `launchservicesd` and `windowmanager.server` are denied)
  - `npm run test:stream`
- **Native macOS Obj-C unit tests:**
  - Update `app/tests/native-mac-hud.m`, `app/tests/native-mac-stats.m`, and `app/tests/native-track-labels.m` to compile against the split host/worker headers and run via `npm run test:mac-player`.
- **macOS windowed integration (`npm run test:mac-player` / `app/tests/native-mac-integration.cjs`):**
  - Assert the player window belongs to `Lumex.app` (single regular app), the sandboxed worker runs under a separate PID with `NSApplicationActivationPolicyProhibited`, `CALayerHost` attaches non-zero `contextId`, frames render, startup hold releases, HUD + cursor auto-hide, fullscreen/windowed toggle works, HTTP loopback sandbox & helper reuse work, and error/crash recovery leaves `Lumex.app` intact.

### Manual checks on Mac (`docs/development/platform-verification.md`)
- [ ] **Single app UX:** While a movie plays (fullscreen and windowed), only **one** `Lumex` icon appears in the Dock and `Cmd+Tab`.
- [ ] **Safari / Library top-bar focus:** With Safari focused, click the video player → top-left menu bar switches to `Lumex`; drag the pointer to the top bar → `Lumex` menu bar appears without bringing Safari or the Lumex library window forward.
- [ ] **Window cycling:** `Cmd+~` switches cleanly between the player window and the library window; leaving fullscreen or switching to the library restores the normal menu bar and Dock.
- [ ] **4K HDR10 & Dolby Vision:** Play a real 4K HDR10 movie and a Dolby Vision movie on the MacBook XDR display; confirm EDR brightness boost, brightness-key headroom adaptation, and Liquid Glass HUD + subtitle HDR brightness slider work with no flicker or frame drops.
- [ ] **Sandbox audit & crash isolation:** Run `log show --last 10m --predicate 'eventMessage CONTAINS "Lumex Player" AND eventMessage CONTAINS "deny"'` (expect zero new denials). Run `kill -9 <worker_pid>` mid-playback → player window closes cleanly without crashing `Lumex.app`, and pressing Play again recovers immediately.

---

## Worktree execution checklist (for running on a Mac)

1. Create a fresh worktree from `main` (e.g., branch `mac-single-app-player`) and run `npm run setup:worktree` in `app/`.
2. **Execute Phase 0 first** as a standalone spike and test against a real HDR10 + Dolby Vision movie on the Mac display. Stop and review results before touching production code.
3. Commit each phase cleanly so regressions are easy to bisect:
   - Commit 1: `build-mac-libmpv.sh` patch (only if Phase 0 chose Strategy B)
   - Commit 2: `app/native/mac-player-host/` + `build-mac-player-host.mjs` + `native-mac-player-host.ts`
   - Commit 3: Headless `app/native/mac/main.m` worker + `native-mac-player.ts` wiring + `player-focus.ts` cleanup
   - Commit 4: `sandbox.ts` tightening + `process-isolation.cjs` + `quick-package.mjs` / `verify-native-player.cjs`
   - Commit 5: `native-mac-integration.cjs` + `native-mac-hud.m` + docs (`security-roadmap.md`, `media-safety.md`, `platform-verification.md`)
4. Run `npm run typecheck`, `npm run build`, `npm run test:player`, `npm run test:safety`, and `npm run test:mac-player` on the Mac, then run the manual verification pass above before merging to `main`.
