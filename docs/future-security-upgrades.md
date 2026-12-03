# Future Security Upgrades

This document tracks remaining hardening ideas beyond the implemented Windows/macOS sandboxing, strict remux resource limits, on-demand Deep Clean (with primary-track selection, software fallback, and DLNA "Deep Cleaned only" policy), and opt-in `LUMEX_STRICT_LOCAL_STREAMS=1` local allowlist.

All items below assume no unknown zero-day vulnerabilities in upstream dependencies (FFmpeg, `mpv`, `rclone`, Electron, or the OS).

---

## Remaining Upgrades

### 1. macOS Worker Memory & CPU-Rate Containment
- **Current state:** `app/src/main/mac-worker-limits.ts` attaches a parent RSS and CPU-rate watchdog (`/bin/ps -o rss=,time=` sampled every 500 ms): `SIGKILL` above 768 MiB for probes, 2 GiB for remux/encode/DLNA, 4 GiB for playback, or after 3 consecutive failed samples, plus reactive `SIGSTOP`/`SIGCONT` duty-cycling when instantaneous CPU usage exceeds 25% (probe), 50% (remux/encode/DLNA), or 75% (playback) of total system CPU. Bounded remux/encode workers also enforce `ulimit` file-size and total CPU-time limits. Windows already has kernel-enforced Job Object memory and CPU-rate caps (25% / 50% / 75%).
- **Remaining gap:** Both RSS enforcement and CPU-rate duty-cycling are sampled in userspace rather than kernel-enforced (memory or CPU can spike briefly between 500 ms samples).

### 2. Streamed MP4 & Extended Cleaning Fixture Coverage
- **Current state:** Local and streamed HDR MKV strict remux, Deep Clean (multi-track odd-dimension software retry + VideoToolbox), and encrypted-remote replacement recovery are covered by native tests and CI on both Windows and macOS.
- **Remaining gap:** Streamed MP4 inputs with end-of-file metadata (`moov` atom at end) and compressed-MKV expansion coverage on macOS. Keep cleaning-content verification distinct from the **Deep Cleaned only** sharing filter (`sanitized.mode === "reencode"` establishes eligibility, not exploit-freeness).

---

## Structural Boundaries (Outside App Scope)

These are inherent system boundaries rather than Lumex bugs, kept here for reference:
- **Pre-Lumex parsing:** Browser downloads, Windows Explorer / macOS Finder thumbnailers, and OS indexers parse raw MKV files outside Lumex's sandbox.
- **Plaintext LAN DLNA:** The DLNA protocol itself is unauthenticated plaintext HTTP on the local network; Lumex's LAN device approval and scoped sharing restrict *who* and *what* can be served, not the transport protocol.
- **Unrelated disk writers:** Remux disk-space reservations coordinate concurrent Lumex workers, but cannot reserve free space against unrelated applications writing to the same volume.
