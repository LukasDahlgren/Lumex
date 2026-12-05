# Security roadmap

What is left to harden after the Windows worker sandbox work of December 2026, and what still needs investigating on macOS. The threat model throughout is a malicious movie file: downloaded, uploaded to the cloud, then probed, cleaned, played, or shared to a TV. For what is already in place, see [media-safety.md](media-safety.md).

Status as of 2026-12-05.

## Already done on Windows

For context, these are finished and verified (see [platform-verification.md](platform-verification.md)):

- Every media worker runs in its own per-launch AppContainer profile, deleted on exit, with stale profiles swept on the next launch.
- Probe, remux and the strict Deep Clean decoder and muxer run in LPAC (no `ALL APPLICATION PACKAGES` access). The player and GPU encoder run in standard AppContainers.
- Job Objects: one process, memory and CPU-rate caps, UI limits, kill on close, die on unhandled exception.
- Mitigations on every worker: child-process blocking (workers run without a console), strict handle checks, no remote or Low-labeled DLLs, prefer System32, no extension points, forced image relocation, bottom-up and high-entropy ASLR, and termination on heap corruption.
- Deep Clean moved to a background queue; transfers run the sandboxed Clean container inline.

## Windows: what is left

In priority order.

### 1. Run the player in LPAC

**Why:** this is the largest remaining gap. When a movie is *played*, mpv parses it with its full set of demuxers, decoders, subtitle renderer (libass) and GPU path. It runs in a standard AppContainer, so a successful exploit can read anything granted to `ALL APPLICATION PACKAGES`, which is much more of the system than LPAC exposes. Uploading is already covered, because cleaning parses only in LPAC; playback is not.

**Plan:** add the LPAC opt-out for the player role in `app/native/windows/media-sandbox.cpp` behind a setting or environment flag, then add whatever capabilities playback turns out to need.

**Investigate:**
- Whether D3D11 rendering, hardware decoding (D3D11VA) and HDR output work in LPAC, and which capabilities they need, if any (for example `lpacCom`, `lpacMedia`, or device capabilities).
- Whether WASAPI audio works in LPAC.
- Whether DirectWrite and the system fonts libass uses for subtitles are readable.
- That the media broker's pipe and loopback stream still connect.

**Verify by hand before making it the default:** local HDR with subtitles, a Drive movie with seeking, audio passthrough or multichannel, and fullscreen. Keep `test:win-sandbox` and `test:player` green.

### 2. Bundle a pinned, minimal FFmpeg

**Why:** the Windows package ships `mpv`, `libmpv-2.dll` and the sandbox launcher, but not `ffmpeg.exe` or `ffprobe.exe` (`app/electron-builder.yml`). `findFfmpegTool` in `app/src/main/config.ts` falls back to the data folder and then `PATH`, so in practice it uses whatever the user installed (on this machine, Gyan's full build from WinGet). That means:

- **Unmanaged versions:** the version is out of Lumex's control, so known decoder bugs stay unpatched until the user updates.
- **Two strong mitigations are off:** the full build imports `USER32`/`GDI32` and fails under dynamic-code prohibition (ACG) and win32k lockdown.
- **Large attack surface:** the full build carries hundreds of demuxers and decoders Lumex never uses. Today they are limited only by runtime whitelists.

**Plan:** build and bundle a minimal `ffprobe.exe`/`ffmpeg.exe` with only the formats Lumex accepts (Matroska/WebM, MP4/QuickTime, AVI, ASF, MPEG-TS), only the codecs it accepts, and NVENC. Disable devices, network protocols, SDL and anything that links `USER32`/`GDI32`. Then enable `PROHIBIT_DYNAMIC_CODE` and `WIN32K_SYSTEM_CALL_DISABLE` for the probe, remux and strict decoder workers. Packaged builds should use only the bundled binaries and ignore `PATH` and the `LUMEX_FFMPEG_BIN`/`LUMEX_FFPROBE_BIN` overrides.

**Investigate:**
- Licensing: an LGPL build without GPL components, or a GPL build and what that means for distribution.
- A reproducible build pipeline in CI.
- Whether the NVENC encoder worker can also run without win32k (it probably cannot, so it may keep its current mitigations).

### 3. Keep media binaries patched

Most real attacks of this kind use known bugs in FFmpeg, libmpv or libass. Track their versions, record them in the release notes, and update them on a schedule. This depends on item 2 for FFmpeg; `libmpv-2.dll` is already bundled and needs the same tracking.

### 4. Investigate CET shadow stacks and CFG

If the bundled binaries are built with CET compatibility (`/CETCOMPAT`) and Control Flow Guard, enable user-mode shadow stacks in strict mode and strict CFG for the workers (`PROCESS_CREATION_MITIGATION_POLICY2_*`). These block common return-oriented exploits. They are only worth doing once Lumex builds its own binaries (item 2).

### 5. Small items

- **Legacy profiles:** the old fixed `v1` AppContainer profiles remain registered on machines that ran earlier builds. They are harmless, but a one-time cleanup would tidy them.
- **GPU encoder:** it runs in a standard AppContainer but only ever receives fixed-size raw frames, never the movie file. Moving it to LPAC is low priority; check it once item 1 shows which GPU capabilities LPAC needs.
- **Default upload mode:** Original mode (the default) stores the raw bytes in the cloud. The bytes are later parsed only by sandboxed workers, so this is a product decision rather than a gap. Making Clean container the default would strip attachments, fonts and styled subtitles from new uploads at network speed.

### 6. Pending manual verification

- A real Drive movie through the background Deep Clean queue, including quitting mid-run and relaunching.
- The "Only start when nothing is playing" setting with a movie playing.
- After a normal `npm run dev` session, confirm no `lumex.sandbox.*` folders remain under `%LOCALAPPDATA%\Packages`.

## macOS: what to investigate

macOS uses Seatbelt profiles (`sandbox-exec`) built in `app/src/main/sandbox.ts`, plus sampled memory and CPU limits in `app/src/main/mac-worker-limits.ts`. Nothing in the December Windows work changed macOS, and none of the following has been tested on a Mac yet. These are observations from reading the profiles, not confirmed vulnerabilities.

### 1. The player profile grants broad kernel and system-service access

`buildPlayerSandboxProfile` allows:

- **`(allow iokit-open)` with no restriction.** Any IOKit user client is reachable, which is a large kernel attack surface. The encoder profile already shows the narrow form (`iokit-user-client-class "IOSurfaceRootUserClient"`). Find the minimal set of classes that Metal/OpenGL rendering, VideoToolbox decoding and audio need (for example `IOSurfaceRootUserClient`, `AGXDeviceUserClient` on Apple silicon, `IOAudioEngineUserClient`).
- **A long `mach-lookup` list**, including `com.apple.coreservices.launchservicesd`, `com.apple.CoreServices.coreservicesd`, `com.apple.dock.server`, `com.apple.PowerManagement.control`, `com.apple.cfprefsd.daemon` and `com.apple.distributed_notifications@Uv3`, plus wildcard prefixes (`com.apple.windowserver.`, `com.apple.audio.`). LaunchServices access is the main concern, because opening apps or URLs through it is a known way out of a Seatbelt sandbox. Test whether the sandboxed player can open an app or URL; remove each service the player does not actually need.
- **Unrestricted POSIX shared memory** (`ipc-posix-shm-read-data`, `-write-data`, `-write-create`). Check whether it can be limited to the names that CoreAudio and the window server use.

**How to investigate:** run playback with the profile switched to log violations instead of blocking (`(deny default (with report))`) and watch `log stream --predicate 'subsystem == "com.apple.sandbox"'`. Remove grants one by one while playing HDR, subtitles, a Drive movie and fullscreen.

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

- The mac build is ad-hoc signed (`identity: "-"`), not notarized, and does not enable the hardened runtime. Without it, library validation and the runtime's protections against code injection do not apply to Lumex or `LumexPlayerHelper`. Check what the hardened runtime and library validation would break (libmpv and its dependencies would have to be signed with the same identity), and whether a Developer ID certificate is planned.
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
