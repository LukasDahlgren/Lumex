# Security roadmap

Open hardening work only. The threat model is a malicious movie file: downloaded, uploaded to the cloud, then probed, cleaned, played, or shared to a TV. For what is already in place, see [media-safety.md](../reference/media-safety.md); for how it was verified, see [platform-verification.md](../development/platform-verification.md) and git history.

Status as of 2026-12-21.

## Windows

### 1. Routine media binary updates

`.github/workflows/check-media-binaries.yml` checks upstream FFmpeg, `shinchiro/mpv-winbuild-cmake`, and the macOS player's source pins (mpv, libass, FreeType, HarfBuzz, FriBidi, libunibreak and uchardet in `app/scripts/build-mac-libmpv.sh`, dav1d in `app/scripts/build-mac-ffmpeg.sh`) weekly, along with the Web Share player's `hls.js`, and opens a tracking issue. The job fails if a library's upstream can't be reached, so a dead endpoint doesn't pass silently. Bump the pins when it does. The FFmpeg pin in `app/scripts/build-windows-ffmpeg.sh` also drives both macOS builds (the `ffmpeg`/`ffprobe` workers and the FFmpeg linked into libmpv). Release notes list only the Windows binaries; the macOS `FFMPEG-PROVENANCE.txt` and `MPV-PROVENANCE.txt` ship inside the app.

### 2. Windows player mitigations

- The pinned `libmpv-2.dll` passes the x64, DEP and high-entropy ASLR checks in `app/scripts/verify-windows-pe.cjs`. It lacks `GUARD_CF` and `CET_COMPAT`. Before enabling strict CFG and CET for the player, replace the DLL with an instrumented build and verify playback with GPU and audio drivers on CET-capable hardware.
- Test dynamic code prohibition (ACG) separately. Check hardware decoding, D3D11/WARP software rendering, HDR, subtitles and seeking with ACG enabled before changing the player policy.

### 3. NVDEC worker (`--nvdec`)

The strict capability-free worker cannot load `nvcuda.dll`, so NVDEC decoding has its own sandbox mode (`--nvdec` in `app/native/windows/media-sandbox.cpp`, `launchNvdecTool` in `app/src/main/remux-input.ts`). It is the strict worker plus only the LPAC `registryRead` capability. Job limits (2 GiB, 50% CPU), no network, no child processes, a read-only temp directory, stdio-only media, ACG and strict CET shadow-stack mode stay on. With driver 621.47 on the RTX 3070, `nvcuda.dll` has neither `GUARD_CF` nor `CETCOMPAT`: strict CFG and non-CET binary blocking stop it from loading, and the win32k lockdown makes `cuInit` fail. This mode therefore drops only those three: it runs with non-strict CFG, no non-CET binary blocking and no win32k lockdown. Custom downloads, TV Sharing and Web Sharing keep movie parsing strict: a strict demuxer copies only the video stream into Matroska for the `--nvdec` decoder and writes the audio/subtitle sidecar itself, and the parent still validates raw frames before NVENC, except in zero-copy Sharing, where one `--nvdec` worker decodes and encodes. Open items:

- **Driver updates:** recheck whether a newer NVIDIA driver ships `nvcuda.dll` with CFG/CETCOMPAT or runs `cuInit` without win32k calls. If it does, restore that mitigation for `--nvdec` (one switch in `media-sandbox.cpp`; `tests/process-isolation.cjs` checks the current set).
- **Main-process raw-frame relay:** TV and Web Sharing on Windows now use the same split as downloads (see [media-safety.md](../reference/media-safety.md)): encoder detection probes NVENC only in the raw-frame worker, and the movie container and audio are parsed only in strict workers. Raw frames pass through the Electron main process (about 600 MB/s per direction for 4K 10-bit), which limits uncapped 4K 10-bit to about 24–28 fps and keeps the main event loop busy while a 4K stream runs. A broker helper process (or a shared-memory ring validated by the parent) would take that load off the main process.
- **CET hardware:** strict CET mode with the NVIDIA driver has only run on a non-CET CPU, where it is not enforced. Run `npm run test:win-nvdec` on a CET-capable machine. A failure there makes the one-frame trials fail and downloads and Sharing fall back to CPU decoding; the fix would be CET compatibility mode for `--nvdec` only.

### 4. Hardware and manual verification

- **CET-capable CPU:** everything else was verified on a non-CET CPU. Confirm `EnableUserShadowStack=1` and `EnableUserShadowStackStrictMode=1` on an 11th-gen+ Intel or AMD Zen 3+ machine.
- **Background Deep Clean queue:** run a real Drive movie through it, quit mid-run and relaunch, and check "Only start when nothing is playing" with a movie playing.

### 5. Player access to the desktop

A compromised player could copy the screen, because its window needs the user's desktop (see [media-safety.md](../reference/media-safety.md#windows-workers-with-win32k-access)). It has no network access. Closing this means moving window ownership to the parent process and decoding in a worker on a private desktop, as the GPU workers now do.

## Browser player

- **Strip optional NAL units from copied video:** the bundled FFmpeg has no `filter_units` bitstream filter. Adding it to both FFmpeg builds would let copied H.264/HEVC lose unneeded SEI and reserved NAL units without re-encoding. HDR10, HDR10+ and Dolby Vision data must be kept; compare HDR output in Safari, Edge and Chrome before enabling it.
- **Separate movie scope:** "Cleaned only" and "Deep Cleaned only" are shared with TV Sharing. Browser sharing could have its own switch.

## macOS

Seatbelt profiles are built in `app/src/main/sandbox.ts`. Every worker starts through `lumex-sandbox` (`app/native/mac/sandbox-launcher.c`), which applies the profile with `sandbox_init` and adds a kernel memory cap; `app/src/main/mac-worker-limits.ts` adds a sampled RSS/CPU watchdog. `sandbox_init` and SBPL are deprecated but still work (browsers rely on them too); like other dependencies, recheck them on each major macOS release by running `npm run test:safety` and `npm run test:mac-player`.

### 1. Player profile: remaining system access

`sysctl-read` and `file-read-metadata` are now allowlists (see [platform verification](../development/platform-verification.md), 2026-12-07). What remains:

- **Microphone (Seatbelt cannot block it):** `(deny default)` denies `device-microphone`, and coreaudiod checks it, but only when a client opens input first. A sandboxed probe that starts an output queue (as the player always does) and then an input queue received live microphone samples. `apply-message-filter` on `com.apple.audio.audiohald`, which could separate input from output messages, makes `sandbox_init` fail with `EPERM` for unprivileged processes. Allowing `com.apple.audio.SandboxHelper` does not restore the check. What blocks recording today is TCC: it attributes the request to Lumex.app, which is hardened and has no `com.apple.security.device.audio-input` entitlement, so `tccd` refuses without a prompt ("Policy disallows prompt"). `scripts/verify-mac-signature.cjs` now fails packaging if Lumex.app loses the hardened runtime or any bundle in it gains a microphone or camera entitlement. Source runs (`npm run dev`, `npm run test:mac-player`) are attributed to the terminal app and inherit its microphone grant. Next: take `audiohald` away from the process that parses movies. Have the player send decoded PCM over its socket to the parent (or to a small output-only helper) for playback, so a compromised decoder has no CoreAudio connection at all.
- **`launchservicesd`:** still needed for `NSApplication` foreground activation and focus. App and URL launching already fail (`lsd.modifydb`, `lsd.mapdb` and `quarantine-resolver` are denied), but the raw Mach/XPC surface is reachable. Removing it means moving window ownership to the parent process (e.g. `CALayerHost`/`IOSurface`).
- **Packaged check for the new allowlists:** the `(with report)` captures ran from the source tree and from a packaged-like layout in a temporary folder, not from `/Applications`. From a CI DMG, play a local movie and a Drive movie with subtitles, switch audio output devices, toggle fullscreen and confirm the sandbox log shows no new player `file-read-metadata` or `sysctl-read` denials beyond those listed in platform verification.

### 2. Memory watchdog resolution

The kernel cap (2× each budget) stops runaway allocation, but the normal limit is still a `ps` poll every 2 s, shared by all workers (about 1 ms per call), so an over-budget worker can run for up to about 2 s. A persistent `proc_pid_rusage` helper (about 10 µs per sample) would allow a 50–100 ms interval against `max(phys_footprint, rss)`; `phys_footprint` also counts compressed and IOSurface memory that `ps -o rss=` misses. Also confirm the 8 GiB player cap on a real 4K HDR remux playing from Drive.

### 3. Player libraries still from Homebrew

Lumex Player's libmpv, the FFmpeg inside it and everything that parses movie-supplied data are now pinned, built from source and linked into `libmpv.2.dylib` (`app/scripts/build-mac-libmpv.sh`): libass, FreeType, HarfBuzz, FriBidi, libunibreak and uchardet. Still copied from whatever Homebrew has at release time: libplacebo (with shaderc), vulkan-loader, MoltenVK, little-cms2 and zimg. They render and scale decoded frames and do not read the container, subtitles or fonts. Next: pin them too. libplacebo needs shaderc/glslang and the Vulkan headers built from source, and lcms2 has to move with it because libplacebo links it as well; zimg needs autotools. The release cache key includes their Homebrew versions, and `MPV-PROVENANCE.txt` records them.

### 4. Manual verification

- **TCC from a packaged app:** the test runs from the terminal, so the responsible process is the terminal host. With Lumex granted Downloads access, confirm a worker cannot read another file there.
- **Deep Clean queue:** upload the fixture with Deep clean, confirm Cleaned then Deep Cleaned, VideoToolbox in the job log, RSS and CPU within budget, and Cmd+Q mid-run returning the entry to Queued.
- **Packaged build without Homebrew FFmpeg:** install the CI DMG, Deep Clean the fixture and cast a movie over DLNA.
- **AV1 from Drive in a packaged build:** the pinned libmpv passed the other packaged checks on v2.0.10 (see [platform verification](../development/platform-verification.md)). AV1 was tested only with generated fixtures. Play a real AV1 movie when one is in the library; on M1/M2 it decodes in software. A movie that fails with "decoder not found" or "Protocol not found" means the allowlist in `build-mac-libmpv.sh` needs that component.
- **Player reads with Homebrew installed:** the player no longer reads Homebrew, `/usr/local` or most of `/Library/Preferences` (verified from source, see [platform verification](../development/platform-verification.md)). From a packaged DMG, play a movie with subtitles, switch audio devices, and confirm the sandbox log shows no player denials in those folders.
