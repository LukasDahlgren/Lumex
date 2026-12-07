# Security roadmap

Open hardening work only. The threat model is a malicious movie file: downloaded, uploaded to the cloud, then probed, cleaned, played, or shared to a TV. For what is already in place, see [media-safety.md](../media-safety.md); for how it was verified, see [platform-verification.md](platform-verification.md) and git history.

Status as of 2026-12-07.

## Windows

### 1. Routine media binary updates

`.github/workflows/check-media-binaries.yml` checks upstream FFmpeg, `shinchiro/mpv-winbuild-cmake` and mpv (the macOS player's source pin in `app/scripts/build-mac-libmpv.sh`) weekly and opens a tracking issue. Bump the pins when it does. The FFmpeg pin in `app/scripts/build-windows-ffmpeg.sh` also drives both macOS builds (the `ffmpeg`/`ffprobe` workers and the FFmpeg linked into libmpv). Release notes list only the Windows binaries; the macOS `FFMPEG-PROVENANCE.txt` and `MPV-PROVENANCE.txt` ship inside the app.

### 2. Hardware and manual verification

- **CET-capable CPU:** everything else was verified on a non-CET CPU. Confirm `EnableUserShadowStack=1` and `EnableUserShadowStackStrictMode=1` on an 11th-gen+ Intel or AMD Zen 3+ machine.
- **Background Deep Clean queue:** run a real Drive movie through it, quit mid-run and relaunch, and check "Only start when nothing is playing" with a movie playing.

## macOS

Seatbelt profiles are built in `app/src/main/sandbox.ts`. Every worker starts through `lumex-sandbox` (`app/native/mac/sandbox-launcher.c`), which applies the profile with `sandbox_init` and adds a kernel memory cap; `app/src/main/mac-worker-limits.ts` adds a sampled RSS/CPU watchdog. `sandbox_init` and SBPL are deprecated but still work (browsers rely on them too); like other dependencies, recheck them on each major macOS release by running `npm run test:safety` and `npm run test:mac-player`.

### 1. Player profile: remaining system access

- **`launchservicesd`:** still needed for `NSApplication` foreground activation and focus. App and URL launching already fail (`lsd.modifydb`, `lsd.mapdb` and `quarantine-resolver` are denied), but the raw Mach/XPC surface is reachable. Removing it means moving window ownership to the parent process (e.g. `CALayerHost`/`IOSurface`).
- **`file-read-metadata` is unrestricted:** a compromised player can test whether any path exists and read sizes and dates. The FFmpeg profile's `metadataRule` broke `npm run test:mac-player` on focus, but that test was flaky on a Mac in use, so the result is inconclusive. Next: retry on an idle Mac or in CI with `(with report)` to list the paths AppKit, LaunchServices and Metal `stat`, and check for lookups by volume or file ID, which subpath filters cannot express.
- **`sysctl-read` is unrestricted:** the FFmpeg profile is limited to `hw.*`; the player needs the GUI test to verify a narrower rule (AppKit, Metal and CoreAudio query more than `hw.*`).
- **Microphone:** the player keeps `com.apple.audio.audiohald` for output, and the same service handles input. TCC would attribute a request to Lumex, which has no microphone grant, so macOS would prompt. Confirm a sandboxed player cannot open an input stream without a prompt, or deny input in the profile if Seatbelt can express it.

### 2. Memory watchdog resolution

The kernel cap (2× each budget) stops runaway allocation, but the normal limit is still a `ps` poll every 500 ms (about 1 ms per call). A persistent `proc_pid_rusage` helper (about 10 µs per sample) would allow a 50–100 ms interval against `max(phys_footprint, rss)`; `phys_footprint` also counts compressed and IOSurface memory that `ps -o rss=` misses. Also confirm the 8 GiB player cap on a real 4K HDR remux playing from Drive.

### 3. Player libraries still from Homebrew

Lumex Player's libmpv, the FFmpeg inside it and everything that parses movie-supplied data are now pinned, built from source and linked into `libmpv.2.dylib` (`app/scripts/build-mac-libmpv.sh`): libass, FreeType, HarfBuzz, FriBidi, libunibreak and uchardet. Still copied from whatever Homebrew has at release time: libplacebo (with shaderc), vulkan-loader, MoltenVK, little-cms2 and zimg. They render and scale decoded frames and do not read the container, subtitles or fonts. Next: pin them too. libplacebo needs shaderc/glslang and the Vulkan headers built from source, and lcms2 has to move with it because libplacebo links it as well; zimg needs autotools. The release cache key includes their Homebrew versions, and `MPV-PROVENANCE.txt` records them. The weekly upstream check (`media-provenance.mjs`) covers mpv but not the new subtitle pins yet.

### 4. Manual verification

- **TCC from a packaged app:** the test runs from the terminal, so the responsible process is the terminal host. With Lumex granted Downloads access, confirm a worker cannot read another file there.
- **Deep Clean queue:** upload the fixture with Deep clean, confirm Cleaned then Deep Cleaned, VideoToolbox in the job log, RSS and CPU within budget, and Cmd+Q mid-run returning the entry to Queued.
- **Packaged build without Homebrew FFmpeg:** install the CI DMG, Deep Clean the fixture and cast a movie over DLNA.
- **Pinned libmpv in a packaged build:** from the CI DMG, play a 4K HDR HEVC remux and an AV1 file from Drive (the Info panel's Hardware decoder should read `videotoolbox`), a Blu-ray remux with PGS subtitles, and an interlaced DVD or TV recording (press `d` to deinterlace). The libmpv FFmpeg allowlist was checked with generated fixtures only; a movie that worked before but now fails with "decoder not found" or "Protocol not found" means the allowlist in `build-mac-libmpv.sh` needs that component.
- **Player reads with Homebrew installed:** the player no longer reads Homebrew, `/usr/local` or most of `/Library/Preferences` (verified from source, see [platform verification](platform-verification.md)). From a packaged DMG, play a movie with subtitles, switch audio devices, and confirm the sandbox log shows no player denials in those folders.
