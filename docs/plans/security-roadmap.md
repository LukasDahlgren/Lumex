# Security roadmap

Open hardening work only. The threat model is a malicious movie file: downloaded, uploaded to the cloud, then probed, cleaned, played, or shared to a TV. For what is already in place, see [media-safety.md](../reference/media-safety.md); for manual checks still to do, see [platform-verification.md](../development/platform-verification.md).

## Windows

### 1. Windows player mitigations

Test dynamic code prohibition (ACG). Check hardware decoding, D3D11/WARP software rendering, HDR, subtitles and seeking with ACG enabled before changing the player policy.

### 2. NVDEC worker (`--nvdec`)

This worker runs with non-strict CFG, no non-CET binary blocking and no win32k lockdown, because the NVIDIA driver does not work with them. What was measured, and what stays on, is in [media-safety.md](../reference/media-safety.md#windows-workers-with-win32k-access).

- **Driver updates:** recheck whether a newer NVIDIA driver ships `nvcuda.dll` with CFG/CETCOMPAT or runs `cuInit` without win32k calls. If it does, restore that mitigation for `--nvdec` (one switch in `app/native/windows/media-sandbox.cpp`; `app/tests/process-isolation.cjs` checks the current set).
- **Main-process raw-frame relay:** outside zero-copy Sharing, raw frames pass through the Electron main process (about 600 MB/s per direction for 4K 10-bit). That limits uncapped 4K 10-bit to about 24–28 fps and keeps the main event loop busy while a 4K stream runs. A broker helper process, or a shared-memory ring validated by the parent, would take that load off the main process.

### 3. Player access to the desktop

A compromised player could copy the screen, because its window needs the user's desktop (see [media-safety.md](../reference/media-safety.md#windows-workers-with-win32k-access)). It has no network access. Closing this means moving window ownership to the parent process and decoding in a worker on a private desktop, as the GPU workers now do.

### Waiting for a CET-capable processor

- **Conversion:** run `npm run test:win-nvdec` there, since strict CET with the NVIDIA driver has only run where it is not enforced. If it fails, conversion falls back to the CPU; use CET compatibility mode for `--nvdec` only.
- **Player:** the pinned `libmpv-2.dll` lacks `GUARD_CF` and `CET_COMPAT`. Strict CFG and CET need an instrumented build, checked there with GPU and audio drivers.

## Browser player

- **Strip optional NAL units from copied video:** both FFmpeg builds now include the `filter_units` bitstream filter, but the app does not use it yet. It would let copied H.264/HEVC lose unneeded SEI and reserved NAL units without re-encoding. HDR10, HDR10+ and Dolby Vision data must be kept; compare HDR output in Safari, Edge and Chrome before enabling it. The filter does not touch SEI in the codec header of an MKV; running `hevc_mp4toannexb` first does reach it.

## macOS

`sandbox_init` and SBPL, which the Seatbelt profiles in `app/src/main/sandbox.ts` use, are deprecated but still work (browsers rely on them too). Recheck them on each major macOS release by running `npm run test:safety` and `npm run test:mac-player`.

### 1. Microphone access

Seatbelt cannot block microphone input for a process that also plays audio. Today only macOS's permission system (TCC) stops the player from recording; [media-safety.md](../reference/media-safety.md#microphone-access-on-macos) has the tests and the mitigations that do not work. Next: take `com.apple.audio.audiohald` away from the process that parses movies. Have the player send decoded PCM over its socket to the parent (or to a small output-only helper) for playback, so a compromised decoder has no CoreAudio connection at all.

### 2. Memory watchdog resolution

The kernel cap (2× each budget, `app/src/main/mac-worker-limits.ts`) stops runaway allocation, but the normal limit is still a `ps` poll every 2 s, shared by all workers (about 1 ms per call), so an over-budget worker can run for up to about 2 s. A persistent `proc_pid_rusage` helper (about 10 µs per sample) would allow a 50–100 ms interval against `max(phys_footprint, rss)`; `phys_footprint` also counts compressed and IOSurface memory that `ps -o rss=` misses. Also confirm the 8 GiB player cap on a real 4K HDR remux playing from Drive.

### 3. Player libraries still from Homebrew

libplacebo (with shaderc), vulkan-loader, MoltenVK, little-cms2 and zimg are copied from whatever Homebrew has at release time. They render and scale decoded frames and do not read the container, subtitles or fonts. Next: pin them in `app/scripts/build-mac-libmpv.sh` like the rest of the player. libplacebo needs shaderc/glslang and the Vulkan headers built from source, and lcms2 has to move with it because libplacebo links it as well; zimg needs autotools.
