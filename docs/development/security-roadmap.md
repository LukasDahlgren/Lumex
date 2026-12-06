# Security roadmap

What is left to harden after the Windows worker sandbox work of December 2026, and what still needs investigating on macOS. The threat model throughout is a malicious movie file: downloaded, uploaded to the cloud, then probed, cleaned, played, or shared to a TV. For what is already in place, see [media-safety.md](../media-safety.md).

Status as of 2026-12-06.

## Already done on Windows

For context, these are finished and verified (see [platform-verification.md](platform-verification.md)):

- Every media worker runs in its own per-launch AppContainer profile, deleted on exit, with stale profiles swept on the next launch.
- Probe, remux and the strict Deep Clean decoder and muxer run in capability-free LPAC (no `ALL APPLICATION PACKAGES` access) with dynamic-code prohibition (ACG) and `WIN32K_SYSTEM_CALL_DISABLE`. The player runs in LPAC by default with only `{lpacCom, lpacMedia, registryRead}` and read-only staged bundled fonts (`Inter.ttf`). Only the raw-frame GPU encoder stays in a standard AppContainer without ACG/win32k lockdown (because `nvEncodeAPI64.dll` imports `ole32`/`user32`, and it never receives the movie file).
- Windows bundles a pinned, minimal static FFmpeg 9.1 (`ffmpeg.exe`/`ffprobe.exe`, GPL-3.0-only, built reproducibly via `app/scripts/build-windows-ffmpeg.ps1` / `.sh` and cached in CI/release) with only the allowed containers, codecs, filters, `hevc_nvenc`, and `file`/`pipe`/`fd` protocols (zero network, device, or GUI DLL imports). Packaged Windows builds use only the bundled binaries and ignore `PATH` and `LUMEX_FFMPEG_BIN`/`LUMEX_FFPROBE_BIN`.
- Job Objects: one process, memory and CPU-rate caps, UI limits, kill on close, die on unhandled exception.
- Mitigations on every worker: child-process blocking (workers run without a console), strict handle checks, no remote or Low-labeled DLLs, prefer System32, no extension points, forced image relocation, bottom-up and high-entropy ASLR, and termination on heap corruption.
- Deep Clean moved to a background queue; transfers run the sandboxed Clean container inline.

## Windows: what is left

In priority order.

### 1. Keep media binaries patched

Most real attacks of this kind use known bugs in FFmpeg, libmpv or libass. Track their versions (`app/resources-bin/FFMPEG-PROVENANCE.txt`, `app/resources-libmpv/PROVENANCE.txt`), record them in the release notes, and update them on a schedule.

### 2. Investigate CET shadow stacks and CFG

Now that Lumex builds its own minimal Windows FFmpeg binaries, investigate building them (and `LumexMediaSandbox.exe` / `LumexPlayerPrototype.exe`) with CET compatibility (`/CETCOMPAT` or `-fcf-protection=full` + `-Wl,--cetcompat`) and Control Flow Guard, then enabling user-mode shadow stacks in strict mode and strict CFG for the workers (`PROCESS_CREATION_MITIGATION_POLICY2_*`). These block common return-oriented exploits.

### 3. Small items

- **Legacy profiles:** the old fixed `v1` AppContainer profiles (and the pre-rename `gwatch.*.v1` ones) remain registered on machines that ran earlier builds. They are harmless. `DeleteAppContainerProfile` reports success but does not remove them; delete the matching keys under `HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppContainer\Mappings` and the folders under `%LOCALAPPDATA%\Packages` by hand.
- **GPU encoder:** it runs in a standard AppContainer but only ever receives fixed-size raw frames, never the movie file. Moving it to LPAC is low priority; check whether NVENC works under the player's LPAC capability set (`lpacCom`, `lpacMedia`, `registryRead`).
- **Default upload mode:** Original mode (the default) stores the raw bytes in the cloud. The bytes are later parsed only by sandboxed workers, so this is a product decision rather than a gap. Making Clean container the default would strip attachments, fonts and styled subtitles from new uploads at network speed.

### 4. Pending manual verification

- A real Drive movie through the background Deep Clean queue, including quitting mid-run and relaunching.
- The "Only start when nothing is playing" setting with a movie playing.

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
