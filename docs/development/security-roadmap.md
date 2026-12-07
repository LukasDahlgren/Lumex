# Security roadmap

Open hardening work only. The threat model is a malicious movie file: downloaded, uploaded to the cloud, then probed, cleaned, played, or shared to a TV. For what is already in place, see [media-safety.md](../media-safety.md); for how it was verified, see [platform-verification.md](platform-verification.md) and git history.

Status as of 2026-12-07.

## Windows

### 1. Routine media binary updates

`.github/workflows/check-media-binaries.yml` checks upstream FFmpeg and `shinchiro/mpv-winbuild-cmake` weekly and opens a tracking issue. Bump the pins when it does. The FFmpeg pin in `app/scripts/build-windows-ffmpeg.sh` also drives the macOS build. Release notes list only the Windows binaries; the macOS `FFMPEG-PROVENANCE.txt` ships inside the app.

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

### 2. Readable system and Homebrew folders

Both profiles allow `(subpath "/usr")`, which includes `/usr/local`. The player also allows `/opt/homebrew` and `/Library/Preferences` (the FFmpeg profile allows `/opt/homebrew` only for a Homebrew FFmpeg in source builds). On a typical developer Mac these hold:

- Homebrew service data in `/opt/homebrew/var` (for example a user-owned MySQL data directory) and service configs in `/opt/homebrew/etc` that can carry passwords.
- World-readable network configuration in `/Library/Preferences`: VPN server addresses (`com.apple.networkextension.plist`), interfaces and Wi-Fi details under `SystemConfiguration/`, and the last login name (`com.apple.loginwindow.plist`).

The bundled libmpv reads Homebrew paths baked into it: `etc/fonts` and `var/cache/fontconfig`, `etc/mpv`, `etc/openssl@4`, Lua under `share`, and `Cellar` locale data.

Next: write exclusions into the allow itself, e.g. `(require-all (subpath "/usr") (require-not (subpath "/usr/local")))`, and in `metadataRule` too. Add back only the Homebrew paths above, and limit `/Library/Preferences` to the files AppKit reads. The player half needs the GUI test. Item 4 would remove most of the Homebrew need.

### 3. Memory watchdog resolution

The kernel cap (2× each budget) stops runaway allocation, but the normal limit is still a `ps` poll every 500 ms (about 1 ms per call). A persistent `proc_pid_rusage` helper (about 10 µs per sample) would allow a 50–100 ms interval against `max(phys_footprint, rss)`; `phys_footprint` also counts compressed and IOSurface memory that `ps -o rss=` misses. Also confirm the 8 GiB player cap on a real 4K HDR remux playing from Drive.

### 4. Playback still uses Homebrew's FFmpeg

The `ffmpeg`/`ffprobe` workers use the bundled minimal build (`app/scripts/build-mac-ffmpeg.sh`), but Lumex Player's libmpv and its dylibs are copied from Homebrew (`brew install mpv` in the release workflow). Playback parses the movie with Homebrew's full, unpinned libavcodec and libavformat, which is the largest parser surface. Building libmpv against a pinned minimal FFmpeg needs a decision.

### 5. Manual verification

- **TCC from a packaged app:** the test runs from the terminal, so the responsible process is the terminal host. With Lumex granted Downloads access, confirm a worker cannot read another file there.
- **Deep Clean queue:** upload the fixture with Deep clean, confirm Cleaned then Deep Cleaned, VideoToolbox in the job log, RSS and CPU within budget, and Cmd+Q mid-run returning the entry to Queued.
- **Packaged build without Homebrew FFmpeg:** install the CI DMG, Deep Clean the fixture and cast a movie over DLNA.
