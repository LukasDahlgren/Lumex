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

macOS uses Seatbelt profiles (`sandbox-exec`) built in `app/src/main/sandbox.ts`, plus sampled memory and CPU limits in `app/src/main/mac-worker-limits.ts`. Nothing in the December Windows work changed macOS. Items 1–4 have results from an Apple Silicon M3 running `macOS 27.3` (2026-12-06). Items 5–7 are still observations from reading the code, not confirmed vulnerabilities.

### 1. The player profile grants broad kernel and system-service access (partially done)

Done on 2026-12-06 (verified on Apple Silicon `macOS 27.3` with HDR10 VideoToolbox, CoreAudio, ASS subtitles, fullscreen, focus, and loopback HTTP streaming):

- **`iokit-open` restricted:** narrowed from unrestricted `(allow iokit-open)` to `IOSurfaceRootUserClient` and `AGXDeviceUserClient` only. CoreAudio routes through `com.apple.audio.audiohald` and needs no direct IOKit access.
- **`ipc-posix-shm-*` removed:** removed unrestricted POSIX shared memory read/write/create entirely; playback works with zero SHM grants.
- **`mach-lookup` trimmed:** removed all 4 wildcard prefixes (`com.apple.videotoolbox.`, `com.apple.audio.`, `com.apple.CoreDisplay.`, `com.apple.windowserver.`) and 20 unused or non-essential services (including `CoreServices.coreservicesd`, `dock.server`, `dock.fullscreen`, `cfprefsd.*`, `distributed_notifications@Uv3`, and `PowerManagement.control`). Display sleep prevention on macOS moved to Electron Main via `powerSaveBlocker`. `com.apple.windowmanager.server` was restored on 2026-12-06: without it the player window is ordered in but never shown (audio plays, no window). The other 19 stay removed.

**Remaining:** `com.apple.coreservices.launchservicesd` is still required for `NSApplication` foreground activation/focus at launch. High-level app and URL launching (`NSWorkspace`, `LSOpenCFURLRef`, `/usr/bin/open`) fails inside the sandbox because `com.apple.lsd.modifydb`, `com.apple.lsd.mapdb`, and `com.apple.coreservices.quarantine-resolver` remain denied, but the raw Mach/XPC surface of `launchservicesd` is still reachable. Removing it would require moving window ownership to the parent process (e.g. `CALayerHost`/`IOSurface`).

### 2. ~~All profiles allow `process-exec*` for any binary~~ (done)

Done on 2026-12-06 (verified on Apple Silicon M3, `macOS 27.3`). Every profile used to have `(allow process-exec*)`, so a compromised worker could `exec` any readable binary (`/bin/sh`, `/usr/bin/curl`, and so on) inside the same sandbox. `buildPlayerSandboxProfile` (new required `executable` option) and `buildFfprobeSandboxProfile` (`executable`, defaulting to `ffprobeBin`) now emit exactly one `(allow process-exec (literal "<canonical binary path>"))` for the worker that `sandbox-exec` starts. Seatbelt matches the resolved path, so Homebrew symlinks such as `/opt/homebrew/bin/ffprobe` still start; relative or missing paths get no exec rule and fail closed. The remux `/bin/sh` `ulimit` wrapper runs outside the sandbox and is unaffected. `assertExecPinned` in `app/tests/process-isolation.cjs` checks the rule and that `/usr/bin/true` and `/usr/bin/curl` fail with "Operation not permitted".

### 3. Metadata and system reads (partially done)

- **FFmpeg profile, done 2026-12-06:** `buildFfprobeSandboxProfile` (probe, remux, Deep Clean, DLNA transcode) now allows `file-read-metadata` only on its readable subpaths and literals and their ancestor directories (`metadataRule` in `app/src/main/sandbox.ts`). The FFmpeg Seatbelt test asserts that `stat` succeeds on the target and fails with `EPERM` on a sibling file and on `~/Library`. Verified on M3 `macOS 27.3` with `test:safety` (native remux, native Deep Clean and VideoToolbox required) and `test:stream`.
- **Player profile, still open:** `(allow file-read-metadata)` is still unrestricted for Lumex Player and mpv, so a compromised player can test whether any path exists and read its size and dates, including file names in the user's home folder. Data cannot be read or sent out, but it is an information leak. Applying the same `metadataRule` made `npm run test:mac-player` fail on focus. So did a `(subpath "/")` allowance (pixels, HTTP reuse) and the unrestricted rule on one rerun, so the GUI integration test was flaky on a Mac in active use and the run was inconclusive. Seatbelt denials did not show up in `log show`. Next: retry on an idle Mac (or in CI) with `(with report)` on the deny rule to list the paths AppKit, LaunchServices and Metal actually `stat`, and check whether any lookups are by volume or file ID rather than path, which subpath filters cannot express.
- `(allow sysctl-read)` is unrestricted. Limit it to the names libraries actually query, if practical.
- `/Library/Preferences`, `/usr/local` and `/opt/homebrew` are readable in full by the player. Check whether anything sensitive can live there on a typical Mac.

### 4. Memory and CPU limits are sampled, not enforced (kernel cap done)

`watchMacWorkerMemory` polls `ps` every 500 ms and kills or pauses with SIGSTOP/SIGCONT. Unlike a Windows Job Object, a worker can allocate far beyond its budget between samples: a test loop touched 512 MiB in 33 ms.

Measured on 2026-12-06 by a delegated research agent (M3, `macOS 27.3`, ad-hoc signed throwaway C programs, no repo changes):

| Mechanism | Result |
| --- | --- |
| `RLIMIT_AS` / `RLIMIT_DATA` (`ulimit -v` / `-d`) | Any value below the ~466 GiB VA that arm64 libmalloc reserves at startup fails with `EINVAL`. Set at baseline + 64 MiB, it stops large `malloc` and `mmap`, but `malloc` of 1 MiB or less bypasses it. Not usable. |
| `task_set_phys_footprint_limit`, `memorystatus_control` | `KERN_NO_ACCESS` / `EPERM` without entitlements or root. |
| `launchd` `HardResourceLimits` / `MemoryLimit` / `JetsamProperties` (user agent) | Ignored: the job showed unlimited jetsam limits and allocated past them. |
| `posix_spawnattr_setjetsam_ext` (private SPI, `*_MEMLIMIT_*_FATAL`) | Hard kernel cap: the worker is SIGKILLed just past the budget for small and large `malloc` and `mmap`. **Reset by `exec`**, so it has no effect when spawning `/usr/bin/sandbox-exec`. |
| `sandbox_init` + `posix_spawn(POSIX_SPAWN_SETEXEC)` + `setjetsam_ext` in one trampoline | Works: same PID, Seatbelt denies `/etc/passwd`, `RLIMIT_FSIZE`/`RLIMIT_CPU` are kept, and the worker is killed past the cap. |
| `ps` poll vs persistent `proc_pid_rusage` helper | 1.05 ms per `ps` call vs about 10 µs over a pipe. `ri_phys_footprint` also counts compressed and IOSurface memory, which `ps -o rss=` misses. |

**Done on 2026-12-06 (M3, `macOS 27.3`): `lumex-sandbox` kernel cap.** Every macOS media worker now starts through `lumex-sandbox` (`app/native/mac/sandbox-launcher.c`). The launcher is built by `app/scripts/build-mac-player.mjs` into `Lumex Player.app/Contents/MacOS/` and sealed by the same signature. It works in four steps:

1. Sets `RLIMIT_CPU`/`RLIMIT_FSIZE`.
2. Applies the Seatbelt profile with `sandbox_init`.
3. Replaces itself with the worker through `posix_spawn(POSIX_SPAWN_SETEXEC)`, keeping the same PID, so `watchMacWorkerMemory` is unchanged.
4. Attaches a fatal jetsam footprint cap through the private `posix_spawnattr_setjetsam_ext`, resolved with `dlsym`.

- **Caps:** `MAC_WORKER_KERNEL_MEMORY_MIB` sets them at 2× the sampled RSS budgets: probe 1536 MiB, remux 4096 MiB, player 8192 MiB.
  - Measured peaks: probe 5 MiB; 4K remux 12 MiB; 4K HDR Deep Clean 620 MiB with VideoToolbox, 1.2 GiB with libx264 (8-bit) and 2.7 GiB with libx265 (10-bit); 4K HDR mpv playback 0.6 GiB plus up to 704 MiB of demuxer buffer. Lumex Player in a `npm run dev` session was at 513 MB.
  - **Resolved (2026-12-06):** the 10-bit software Deep Clean fallback (2.7 GiB) was above the 2048 MiB remux RSS watchdog. With leaner settings it fit (1.6 GiB) but took about 10 hours per 2-hour 4K movie. Deep Clean is now hardware-only on both platforms (VideoToolbox about 1.5 hours at 80 Mbps and 0.5 GiB). No hardware encoder, or a hardware failure, fails the Deep Clean and leaves the movie Cleaned. The budgets are unchanged.
  - The sampled watchdog stays the normal limit. The kernel cap stops bursts between samples.
- **CPU and file-size limits:**
  - The player never gets a CPU-time cap.
  - Remuxes keep `RLIMIT_CPU` and `RLIMIT_FSIZE` only when bounded (`outputLimit`), so DLNA live transcodes get neither.
  - Metadata probes (`media.ts`, `remux-input.ts`) now get `RLIMIT_CPU` = 120 s.
  - `lumex-sandbox` replaces the old `/bin/sh` `ulimit` wrapper.
- **Failure behaviour:**
  - If the SPI is missing or refused, the launcher logs it and the worker still starts sandboxed under the watchdog.
  - A profile that fails to compile, or a relative or denied worker path, exits 71 or 64 without starting the worker.
  - Packaged builds refuse to start a worker if the launcher is missing, and `verify-native-player.cjs` fails the build without it.
  - Source builds fall back to `sandbox-exec`, with the `/bin/sh` `ulimit` wrapper and no memory cap.
- **Diagnostics:** a SIGKILL the watchdog did not send is logged.

**Still open:** a cheaper, finer poller. One persistent `proc_pid_rusage` helper process (about 10 µs per sample) would let the interval drop to 50–100 ms against `max(phys_footprint, rss)`. Also open: confirm the player cap on a real 4K HDR remux playing from Drive.

### 5. Code signing, hardened runtime and where FFmpeg comes from

- The mac build is ad-hoc signed (`identity: "-"`), not notarized, and does not enable the hardened runtime. Without it, library validation and the runtime's protections against code injection do not apply to Lumex or `Lumex Player`. Check what the hardened runtime and library validation would break (libmpv and its dependencies would have to be signed with the same identity), and whether a Developer ID certificate is planned.
- Find out where macOS `ffmpeg`/`ffprobe` come from in practice: probably Homebrew under `/opt/homebrew`, which the profiles allow reading in full. As on Windows, bundling a pinned minimal build would fix the version and shrink the attack surface.

### 6. `sandbox-exec` is deprecated

Apple has marked `sandbox-exec` and SBPL profiles as deprecated for years, although they still work and many browsers rely on the same mechanism. Investigate:

- Whether current and upcoming macOS releases still honor every rule Lumex uses.
- ~~Whether the in-process route is a better long-term choice.~~ Since 2026-12-06, packaged workers apply their profile in-process with `sandbox_init` through `lumex-sandbox` (item 4); `/usr/bin/sandbox-exec` is only a source-build fallback. `sandbox_init` is deprecated too, so the remaining question is the same one Chromium faces: whether a future macOS removes SBPL support.
- Whether App Sandbox entitlements for an embedded helper are an option.

### 7. TCC attribution

Sandboxed workers are children of Lumex, so macOS may attribute privacy permissions (camera, microphone, screen recording, protected folders such as Downloads) to Lumex as the responsible process. Seatbelt already blocks the relevant file reads and services, so this is probably not exploitable. Confirm it with a test worker that tries to read a protected folder Lumex has been granted access to.

### 8. Pending macOS verification from earlier work

From [platform-verification.md](platform-verification.md):

- **Deep Clean queue:** upload the fixture with Deep clean, confirm Cleaned then Deep Cleaned, VideoToolbox in the job log, RSS and CPU within budget, and Cmd+Q mid-run returning the entry to Queued.
- ~~**Test suite:** confirm `npm run test:safety` passes on a Mac.~~ Passed on 2026-12-06 (M3, `macOS 27.3`, with `LUMEX_TEST_VIDEOTOOLBOX=1 LUMEX_REQUIRE_NATIVE_REMUX=1 LUMEX_REQUIRE_NATIVE_DEEP_CLEAN=1`: 98 passed, 8 Windows-only skips), along with `npm run test:headless:built` (48/48) and `npm run test:player` (48 passed, 2 skipped).
