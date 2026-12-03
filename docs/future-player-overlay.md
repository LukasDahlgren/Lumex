# Future Player UI: GPU-Composited Overlay

This document tracks the long-term plan to move Lumex's playback controls from `mpv`'s CPU-rasterized ASS OSD (`app/src/mpv/lumex-controls.lua`) to a GPU-composited transparent overlay window.

---

## Why Move Off the ASS OSD

- **CPU rasterization:** `mpv`'s `ass-events` overlay is rasterized on the CPU by `libass` and re-uploaded to the GPU on every animation frame.
- **24 fps movie pacing:** During playback, `mpv` paces presentation to the video's frame rate (typically 23.976 / 24 fps), which makes 60–120 Hz spring animations feel slightly sluggish on heavy or 4K HDR frames.
- **Limited styling primitives:** Hand-coded ASS vector paths cannot use native glass blur (`backdrop-filter`), real shadows, standard SVG icons, or the shared design tokens in `design.md`.

---

## Target Architecture

### 1. Transparent GPU-Composited Overlay Window
- **Files (planned):** `app/src/main/player.ts`, `app/src/main/windows-player.ts`, `app/src/main/native-mac-player.ts`, `app/src/main/playback-ipc.ts`, `app/src/renderer/player-overlay.html` (new)
- **Design:**
  - Render playback controls in a frameless, transparent Electron `BrowserWindow` (or native AppKit/SwiftUI view on macOS) floating directly above the `mpv` video window.
  - Drive all interactive animations (seeker & volume track/knob expansion, button press shrink & spring bounce-back, Apple-style popovers growing from their trigger button, fade-in/out) using GPU-composited CSS `transform` and `opacity` at the display's native refresh rate (60–144 Hz), completely decoupled from 24 fps video decode.
  - Reuse the color, typography, and radius tokens from `design.md`.

### 2. IPC State & Control Sync
- **Design:**
  - Reuse Lumex's existing `mpv` JSON IPC channel (`playback-ipc.ts`) to push throttled playback state (`playback-time`, `duration`, `pause`, `volume`, `mute`, `track-list`, `aid`, `sid`, `seekable`, `fullscreen`, `media-title`) to the overlay renderer.
  - Forward user actions (seek, play/pause, skip ±10s, volume/mute, audio/subtitle track selection, subtitle brightness/size, fullscreen/close) back to `mpv` over IPC.
  - Keep `lumex-controls.lua` minimal (or disabled) when the GPU overlay is active, retaining only what `mpv` needs internally (e.g. HDR subtitle headroom compensation).

### 3. Window Tracking & Click-Through
- **Design:**
  - Keep the overlay window synchronized with the `mpv` window's bounds, z-order, minimize/restore state, and fullscreen transitions on both Windows and macOS.
  - Use click-through (`setIgnoreMouseEvents(true, { forward: true })`) when controls are hidden or over empty video space so native double-click fullscreen, window dragging, and cursor auto-hide continue to work seamlessly.

### 4. HDR & Sandbox Preservation
- **Constraints:**
  - Keep `mpv` in borderless fullscreen (not exclusive fullscreen) so DWM (Windows) and WindowServer (macOS) composite the transparent overlay cleanly without disrupting HDR swapchains or causing display mode flicker.
  - Keep the `mpv` worker process strictly sandboxed; the overlay communicates only through the existing main-process IPC bridge and never weakens media process isolation.
