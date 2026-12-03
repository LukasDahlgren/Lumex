# Future Security Upgrades

This document tracks plausible remaining hardening upgrades after the Windows/macOS sandboxing, strict remux resource limits, stream allowlists, DLNA sandboxing, and optional Deep Clean (re-encode) work.

All items below assume no unknown zero-day vulnerabilities in upstream dependencies (FFmpeg, `mpv`, `rclone`, Electron, or the OS).

---

## Priority Upgrades

### 1. Deep Clean: Primary Video Track Only + Automatic Software Fallback
- **Implemented** in `app/src/main/remux.ts` and `app/src/main/jobs.ts`.
- Deep Clean maps the first validated video track, skipping attached artwork and additional video tracks.
- A nonzero hardware encode exit triggers one retry with thread-capped `libx264` for 8-bit SDR or `libx265` for 10-bit/HDR. The retry starts with fresh staging output and reopens the input from the beginning. Cancellation, timeout, stall, and output-size failures end the job.
- See [platform verification](platform-verification.md) for Windows evidence and pending macOS checks.

### 2. On-Demand Deep Clean for Existing Cloud Movies
- **Implemented.** The **Clean movie** confirmation offers **Deep clean (re-encode)**, with a Drive quota reminder and the possible loss of Dolby Vision or Atmos.
- Standard remuxing is the default for uncleaned movies. Previously remuxed movies can be upgraded to Deep Clean from the context menu or movie details.
- Deep Clean uses the existing sandboxed encode and software retry, then verifies and publishes the staged replacement through the existing recovery journal. Successful publication records `sanitized.mode = "reencode"`.

### 3. DLNA "Deep Cleaned Only" Mode
- **Files:** `app/src/shared/types.ts`, `app/src/main/store.ts`, `app/src/main/dlna.ts`, `app/src/renderer/app.js`, `app/src/renderer/index.html`
- **Current gap:**
  - TV Sharing's `cleanedOnly` restriction allows any movie with `meta.sanitized.cleanedAt` (both `mode: "remux"` and `mode: "reencode"`). Because smart TVs lack Lumex's desktop sandbox, users who want TVs to receive only fully re-encoded bitstreams cannot enforce that policy.
- **Upgrade:**
  - Extend `cleanedOnly` (or add a `deepCleanedOnly` setting) so TV Sharing can optionally restrict playback to movies with `sanitized.mode === "reencode"`, enforced across library sharing, selected-movie sharing, and single-movie sharing.
  - Consider bumping `sanitized.version` (e.g., `version: 2`) when policy requirements tighten, so older pre-allowlist remuxes can be distinguished if desired.

### 4. macOS Worker Memory & CPU-Rate Containment
- **Files:** `app/src/main/remux-input.ts`, `app/src/main/sandbox.ts`, `app/src/main/media.ts`
- **Current gap:**
  - Windows enforces hard Win32 Job Object memory caps (768 MiB probe / 2 GiB remux / 4 GiB player) and CPU hard caps (25% / 50% / 75%).
  - macOS currently relies on Seatbelt (`sandbox-exec`) plus `ulimit -f` (output file size) and `ulimit -t` (total CPU time), with no hard RSS memory cap or instantaneous CPU-rate throttle. A crafted MKV on macOS can still spike host RAM until macOS intervenes.
- **Upgrade:**
  - Add a lightweight RSS watchdog in the parent Node process (sampling child RSS periodically via `ps` / native helper) that kills sandboxed `ffprobe` / `ffmpeg` / `LumexPlayerHelper` children if they exceed the platform memory budgets, and/or apply `setrlimit` / `jetsam` memory limits in the native macOS helper.

### 5. Optional Stream Allowlist Check for Local-Only Library Movies
- **Implemented:** opt-in strict playback using `LUMEX_STRICT_LOCAL_STREAMS=1` in the environment that launches Lumex (PowerShell: `$env:LUMEX_STRICT_LOCAL_STREAMS = "1"`). Unset it to restore default playback.
- Before opening or switching to a local file, Lumex runs its sandboxed, bounded ffprobe and applies `validateRemuxStreams`. Unsupported streams, failed probes, and missing ffprobe block playback with an error. Each launch probes afresh, including files with cached library metadata. Cloud playback is unchanged.
- This check restricts stream metadata; it does not validate encoded packets or replace player sandboxing.

---

## Structural Boundaries (Outside App Scope)

These are inherent system boundaries rather than Lumex bugs, kept here for reference:
- **Pre-Lumex parsing:** Browser downloads, Windows Explorer / macOS Finder thumbnailers, and OS indexers parse raw MKV files outside Lumex's sandbox.
- **Plaintext LAN DLNA:** The DLNA protocol itself is unauthenticated plaintext HTTP on the local network; Lumex's LAN device approval and scoped sharing restrict *who* and *what* can be served, not the transport protocol.
- **Unrelated disk writers:** Remux disk-space reservations coordinate concurrent Lumex workers, but cannot reserve free space against unrelated applications writing to the same volume.
