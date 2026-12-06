# Security roadmap

What is left to harden after the Windows worker sandbox work of December 2026, and what still needs investigating on macOS. The threat model throughout is a malicious movie file: downloaded, uploaded to the cloud, then probed, cleaned, played, or shared to a TV. For what is already in place, see [media-safety.md](../media-safety.md).

Status as of 2026-12-06.

## Already done on Windows

For context, these are finished and verified (see [platform-verification.md](platform-verification.md)):

- Every media worker runs in its own per-launch AppContainer profile, deleted on exit, with stale per-launch profiles and legacy fixed `v1` profiles (`Lumex.*.v1`, `GWatch.*.v1`) automatically swept on the next launch.
- Every media worker runs in LPAC (no `ALL APPLICATION PACKAGES` access): probe, remux, and the strict Deep Clean decoder and muxer run capability-free (`{}`) with dynamic-code prohibition (ACG) and `WIN32K_SYSTEM_CALL_DISABLE`; the player runs with `{lpacCom, lpacMedia, registryRead}` and read-only staged bundled fonts (`Inter.ttf`); the raw-frame GPU encoder (`--encode-raw`) runs in LPAC with only `{registryRead}` (without ACG/win32k lockdown because `nvEncodeAPI64.dll` imports `ole32`/`user32`, and it never receives the movie file).
- Windows bundles a pinned, minimal static FFmpeg 9.1 (`ffmpeg.exe`/`ffprobe.exe`, GPL-3.0-only, built reproducibly with MSYS2 CLANG64 via `app/scripts/build-windows-ffmpeg.ps1` / `.sh` and cached in CI/release) with only the allowed containers, codecs, filters, `hevc_nvenc`, and `file`/`pipe`/`fd` protocols (zero network, device, or GUI DLL imports). Packaged Windows builds use only the bundled binaries and ignore `PATH` and `LUMEX_FFMPEG_BIN`/`LUMEX_FFPROBE_BIN`.
- **Control Flow Guard (CFG) and CET shadow stacks:** Minimal static Windows FFmpeg (`ffmpeg.exe`/`ffprobe.exe`) and all native Windows binaries (`LumexMediaSandbox.exe`, `LumexMpvStream.dll`, `LumexPlayerPrototype.exe`, `LumexSandboxCheck.exe`) are compiled with MSYS2 CLANG64 (`-mguard=cf`, `-fcf-protection=full`, `-Wl,--guard-cf`, `-Wl,-Xlink=-cetcompat`; MSVC builds use `/guard:cf`, `/GUARD:CF`, `/CETCOMPAT`). Every worker runs with `CONTROL_FLOW_GUARD_ALWAYS_ON` and `CET_USER_SHADOW_STACKS_ALWAYS_ON` (compatibility mode for `player` and `rawEncoder` so third-party `libmpv-2.dll` and `nvEncodeAPI64.dll` continue to load). Strict non-GUI workers (`probe`, `remux`, `--remux-pipe`) additionally enforce `STRICT_CONTROL_FLOW_GUARD_ALWAYS_ON`, `CET_USER_SHADOW_STACKS_STRICT_MODE`, and `BLOCK_NON_CET_BINARIES_ALWAYS_ON`.
- **Media binary provenance & scheduled update checks:** `app/scripts/media-provenance.mjs` formats `FFMPEG-PROVENANCE.txt` and pinned `libmpv` versions into a `## Bundled Windows media binaries` section on every GitHub release (`.github/workflows/release.yml`), and `.github/workflows/check-media-binaries.yml` runs weekly to compare pinned FFmpeg and `shinchiro/mpv-winbuild-cmake` versions against upstream and open or update a tracking issue when updates are available.
- **Clean container always on:** All new cloud uploads unconditionally run **Clean container** inline (sandboxed lossless remux to `.mkv` at network speed, fail-closed, stripping attachments, embedded fonts, styled subtitles, chapters, and untrusted metadata), with optional background Deep Clean.
- Job Objects: one process, memory and CPU-rate caps, UI limits, kill on close, die on unhandled exception.
- Mitigations on every worker: child-process blocking (workers run without a console), strict handle checks, no remote or Low-labeled DLLs, prefer System32, no extension points, forced image relocation, bottom-up and high-entropy ASLR, and termination on heap corruption.
- Deep Clean moved to a background queue; transfers run the sandboxed Clean container inline.

## Windows: what is left

Only ongoing maintenance and hardware/interactive-desktop verification remain on Windows:

### 1. Routine media binary updates

`.github/workflows/check-media-binaries.yml` checks upstream FFmpeg and `shinchiro/mpv-winbuild-cmake` weekly. Keep pinned versions updated as new upstream releases arrive (as of 2026-12-06: both FFmpeg `9.1` and `shinchiro/mpv-winbuild-cmake` `20261204` are current).

### 2. Pending manual and hardware verification

- **CET-capable CPU check:** PE `GUARD_CF` + `CET_COMPAT` metadata, strict CFG (`StrictMode=1`), non-CET binary blocking, `npm run test:win-sandbox`, and `LUMEX_REQUIRE_GPU=1 node --test tests/gpu-encode.cjs` (with `--encode-raw` in LPAC `{registryRead}`) are all verified on Windows 11 (`WinSta0\Default`, i5-10400F non-CET CPU, RTX 3070). Confirm `EnableUserShadowStack=1` and `EnableUserShadowStackStrictMode=1` on an 11th-gen+ Intel or AMD Zen 3+ machine.
- **Background Deep Clean queue:** Run a real Drive movie through the background Deep Clean queue, including quitting mid-run and relaunching, and verify the "Only start when nothing is playing" setting with a movie playing.

## macOS: what to investigate

macOS uses Seatbelt profiles (`sandbox-exec`) built in `app/src/main/sandbox.ts`, plus sampled memory and CPU limits in `app/src/main/mac-worker-limits.ts`. Nothing in the December Windows work changed macOS, and none of the following has been tested on a Mac yet. These are observations from reading the profiles, not confirmed vulnerabilities.

### 1. The player profile grants broad kernel and system-service access (partially done)

Done on 2026-12-06 (verified on Apple Silicon `macOS 27.3` with HDR10 VideoToolbox, CoreAudio, ASS subtitles, fullscreen, focus, and loopback HTTP streaming):

- **`iokit-open` restricted:** narrowed from unrestricted `(allow iokit-open)` to `IOSurfaceRootUserClient` and `AGXDeviceUserClient` only. CoreAudio routes through `com.apple.audio.audiohald` and needs no direct IOKit access.
- **`ipc-posix-shm-*` removed:** removed unrestricted POSIX shared memory read/write/create entirely; playback works with zero SHM grants.
- **`mach-lookup` trimmed:** removed all 4 wildcard prefixes (`com.apple.videotoolbox.`, `com.apple.audio.`, `com.apple.CoreDisplay.`, `com.apple.windowserver.`) and 20 unused or non-essential services (including `CoreServices.coreservicesd`, `dock.server`, `dock.fullscreen`, `cfprefsd.*`, `distributed_notifications@Uv3`, and `PowerManagement.control`). Display sleep prevention on macOS moved to Electron Main via `powerSaveBlocker`.

**Remaining:** `com.apple.coreservices.launchservicesd` is still required for `NSApplication` foreground activation/focus at launch. High-level app and URL launching (`NSWorkspace`, `LSOpenCFURLRef`, `/usr/bin/open`) fails inside the sandbox because `com.apple.lsd.modifydb`, `com.apple.lsd.mapdb`, and `com.apple.coreservices.quarantine-resolver` remain denied, but the raw Mach/XPC surface of `launchservicesd` is still reachable. Removing it would require moving window ownership to the parent process (e.g. `CALayerHost`/`IOSurface`).

### 2. All profiles allow `process-exec*` for any binary

Every profile has `(allow process-exec*)`. Forks are denied, but `exec` replaces the worker with any readable binary (`/bin/sh`, `/usr/bin/curl`, and so on). The replacement inherits the same sandbox, so network and file limits still hold. Even so, there is no reason to allow it. Restrict it to the worker's own binary: `(allow process-exec (literal "<canonical binary path>"))`. Check that `sandbox-exec` itself, and any wrapper, still start.

### 3. Metadata and system reads

- `(allow file-read-metadata)` is unrestricted, so a compromised worker can test whether any path exists and read its size and dates, including file names in the user's home folder. Data cannot be read or sent out, because network and reads are denied, but it is an information leak. Check whether it can be limited to the paths that are already readable.
- `(allow sysctl-read)` is unrestricted. Limit it to the names libraries actually query, if practical.
- `/Library/Preferences`, `/usr/local` and `/opt/homebrew` are readable in full by the player. Check whether anything sensitive can live there on a typical Mac.

### 4. Memory and CPU limits are sampled, not enforced

`watchMacWorkerMemory` polls `ps` every 500 ms and kills or pauses with SIGSTOP/SIGCONT. Unlike a Windows Job Object, a worker can allocate far beyond its budget between samples. Investigate:

- Whether `RLIMIT_AS` or `RLIMIT_DATA` limits are honored on current macOS (historically they are not, for most allocations).
- Whether a smaller dedicated worker process with a kernel memory limit is available (for example through `launchd` or `posix_spawnattr_setjetsam*` private APIs, which are probably not suitable for shipping).
- Whether a shorter polling interval is an acceptable fallback.

### 5. Code signing, hardened runtime and where FFmpeg comes from

- The mac build is ad-hoc signed (`identity: "-"`), not notarized, and does not enable the hardened runtime. Without it, library validation and the runtime's protections against code injection do not apply to Lumex or `Lumex Player`. Check what the hardened runtime and library validation would break (libmpv and its dependencies would have to be signed with the same identity), and whether a Developer ID certificate is planned.
- Find out where macOS `ffmpeg`/`ffprobe` come from in practice: probably Homebrew under `/opt/homebrew`, which the profiles allow reading in full. As on Windows, bundling a pinned minimal build would fix the version and shrink the attack surface.

### 6. `sandbox-exec` is deprecated

Apple has marked `sandbox-exec` and SBPL profiles as deprecated for years, although they still work and many browsers rely on the same mechanism. Investigate:

- Whether current and upcoming macOS releases still honor every rule Lumex uses.
- Whether the in-process `sandbox_init_with_parameters` route (used by Chromium) is a better long-term choice.
- Whether App Sandbox entitlements for an embedded helper are an option.

### 7. TCC attribution

Sandboxed workers are children of Lumex, so macOS may attribute privacy permissions (camera, microphone, screen recording, protected folders such as Downloads) to Lumex as the responsible process. Seatbelt already blocks the relevant file reads and services, so this is probably not exploitable. Confirm it with a test worker that tries to read a protected folder Lumex has been granted access to.

### 8. Pending macOS verification from earlier work

From [platform-verification.md](platform-verification.md):

- **Deep Clean queue:** upload the fixture with Deep clean, confirm Cleaned then Deep Cleaned, VideoToolbox in the job log, RSS and CPU within budget, and Cmd+Q mid-run returning the entry to Queued.
- **Test suite:** confirm `npm run test:safety` passes on a Mac.
