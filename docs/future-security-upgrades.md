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
- **Implemented.** TV Sharing Settings offers **Deep Cleaned only**, persisted locally and enforced alongside library, picked-movie, and single-movie scopes.
- Only current Drive metadata with a cleaning timestamp and `sanitized.mode === "reencode"` qualifies. Remuxed movies remain available under the existing cleaned-only option.
- The stricter filter takes precedence when both options are enabled. Empty selections stop sharing with an explanation; per-start options cannot weaken the saved restriction.
- See [platform verification](platform-verification.md) for verification status.

### 4. macOS Worker Memory & CPU-Rate Containment
- **Platform scope:** this upgrade is macOS-only. Windows already implements kernel-enforced Job Object memory limits and CPU-rate caps; no equivalent Windows implementation remains to be added.
- **RSS watchdog implemented** in `app/src/main/mac-worker-limits.ts`, attached to metadata/remux probes, remux/Deep Clean workers, DLNA conversion workers, external mpv, and the native player helper.
- The parent samples each worker PID with `/bin/ps` every 500 ms and sends `SIGKILL` above 768 MiB for probes, 2 GiB for remux/encode/DLNA, or 4 GiB for playback. Three consecutive failed samples also terminate the worker. Sampling is bounded, non-overlapping, and stops on child exit/error.
- **Remaining boundary:** sampled RSS is not a hard allocation cap; memory can spike between samples or while the parent event loop is delayed. macOS still has no instantaneous CPU-rate throttle. Existing output-size and total CPU-time limits remain in place for bounded remux/encode jobs. Windows retains its Job Object memory and CPU hard caps (25% / 50% / 75%).
- See [platform verification](platform-verification.md) for native test evidence and remaining checks.

### 5. Optional Stream Allowlist Check for Local-Only Library Movies
- **Implemented:** opt-in strict playback using `LUMEX_STRICT_LOCAL_STREAMS=1` in the environment that launches Lumex (PowerShell: `$env:LUMEX_STRICT_LOCAL_STREAMS = "1"`). Unset it to restore default playback.
- Before opening or switching to a local file, Lumex runs its sandboxed, bounded ffprobe and applies `validateRemuxStreams`. Unsupported streams, failed probes, and missing ffprobe block playback with an error. Each launch probes afresh, including files with cached library metadata. Cloud playback is unchanged.
- This check restricts stream metadata; it does not validate encoded packets or replace player sandboxing.

### 6. Cleaning Verification with Purpose-Built Media Fixtures
- **Planned.** Generate small, disposable fixtures with known extra video tracks, attached artwork, subtitles, metadata, and attachments. Use local or disposable encrypted remotes so verification does not require replacing large personal movies.
- Define expected output for standard remux and Deep Clean separately, based on the cleaning policy: explicitly list what must be removed, preserved, or re-encoded. Do not assume every subtitle or extra stream should disappear.
- Inspect outputs with ffprobe and decode them with FFmpeg. For standard remux, verify preservation of intended encoded video/audio packets and subtitle cues; for Deep Clean, verify one validated primary video track, exclusion of artwork/additional video tracks, the expected codec and dimensions, and successful decoding. Check metadata and attachment handling against the declared policy.
- Exercise the production sandboxed file and streamed-input paths on Windows and Apple Silicon macOS, including MP4 with end-of-file metadata and MKV. Record fixture characteristics, commands, results, and remaining gaps in [platform verification](platform-verification.md).
- Keep cleaning-content verification separate from the **Deep Cleaned only** sharing filter: a `sanitized.mode = "reencode"` marker establishes eligibility, not that unwanted content was removed or that a file is free of exploits.

---

## Structural Boundaries (Outside App Scope)

These are inherent system boundaries rather than Lumex bugs, kept here for reference:
- **Pre-Lumex parsing:** Browser downloads, Windows Explorer / macOS Finder thumbnailers, and OS indexers parse raw MKV files outside Lumex's sandbox.
- **Plaintext LAN DLNA:** The DLNA protocol itself is unauthenticated plaintext HTTP on the local network; Lumex's LAN device approval and scoped sharing restrict *who* and *what* can be served, not the transport protocol.
- **Unrelated disk writers:** Remux disk-space reservations coordinate concurrent Lumex workers, but cannot reserve free space against unrelated applications writing to the same volume.
