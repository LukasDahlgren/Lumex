# Development and releases

The desktop app lives in [`app/`](../../app/), with test suites and their runners in [`app/tests/`](../../app/tests/), and the optional self-hosted sync backend is in [`server/`](../../server/).

## Run from source

Use Node.js 22 to match the release workflow. Install `rclone` for Drive or the streaming regression suite. On Windows, use MSYS2 CLANG64 with clang++ and lld. Run `npm run build:win-sandbox` for the native sandbox and stream plugin, then `npm run build:win-ffmpeg` for the pinned minimal `ffmpeg.exe` and `ffprobe.exe`. The sandbox and player can also build with Visual Studio Build Tools and the Desktop development with C++ workload. Extract the x64 `libmpv` development archive into `app/resources-libmpv/` and run `npm run build:win-sandbox -- -Player` to build the native player. On macOS, run `npm run build:mac-ffmpeg` (needs Xcode command line tools, `cmake` and `python3`; about five minutes) to build the pinned minimal `ffmpeg`/`ffprobe` that packaged builds ship. Once `app/resources-bin/ffmpeg` exists, source builds use it instead of a Homebrew install. Homebrew `ffmpeg` is still needed for some local fixture scripts that use `lavfi`. For the player, `brew install libplacebo vulkan-loader vulkan-headers molten-vk little-cms2 zimg` and run `npm run build:mac-libmpv` (about two minutes) to build the pinned libmpv with its playback-only FFmpeg and pinned subtitle stack (libass, FreeType, HarfBuzz, FriBidi, libunibreak, uchardet) into `app/resources-libmpv-mac/`. Without it, `npm run build` warns and links Homebrew's `mpv` instead, and packaging refuses that player.

```bash
cd app
npm ci
npm run dev
```

Use a small local video for routine player and UI checks. For streaming tests, Drive smoke tests, and playback traces, see [Development playback](playback.md).

A source launch from a writable checkout keeps its state, sync configuration, outboxes, and diagnostics in the ignored `.lumex-dev/` directory. **Data folder** opens it. Installed builds continue to use their platform app-data directory.

### Local development video

[`app/fixtures/development-60s.mp4`](../../app/fixtures/development-60s.mp4) is a reusable 60-second synthetic clip with a moving test pattern and a quiet 440 Hz tone (640×360, 30 fps, H.264/AAC). In the app, use **Add → Keep Local** to select it, or drag the file into the library. Play and seek through it to check local playback without Drive access.

The clip is included in the repository. To regenerate it, install `ffmpeg` with the `libx264` encoder and run `npm run fixture:video` from `app/`. This replaces only the development clip. Keep the fixture in place so the app's local library entry continues to work across restarts.

## Package and publish

Run these commands from `app/`. Packaging cleans the previous build output in `app/release/`.

| Command | Output |
| --- | --- |
| `npm run pack` | Unpacked app for the build platform |
| `npm run dist:win` | Windows x64 installer and portable executable |
| `npm run dist:store` | Windows x64 Microsoft Store MSIX under `app/release/store/` |
| `npm run dist:mac` | macOS Apple Silicon (arm64) DMG and ZIP bundles |

The release command `npm run ship -- patch` builds the app, bumps the version, commits release files, tags the commit, and pushes to GitHub. The [release workflow](../../.github/workflows/release.yml) publishes the Windows and macOS assets. Tests and packaging run as separate jobs so a release waits on the slower of the two. Windows installers use 7z compression level 1. Verify the downloads and update feeds on the release after the workflow finishes.

### Private Microsoft Store release

Register as an individual through the [Microsoft Store developer portal](https://storedeveloper.microsoft.com/), reserve `Lumex` in Partner Center, and copy these fields from **Product identity**. Run the build on Windows from `app/` with the same C++ toolchain used for the Windows installer.

```powershell
$env:LUMEX_STORE_IDENTITY_NAME = '<Package/Identity/Name>'
$env:LUMEX_STORE_PUBLISHER = '<Package/Identity/Publisher>'
$env:LUMEX_STORE_PUBLISHER_DISPLAY_NAME = '<Publisher display name>'
npm run dist:store
```

Upload the unsigned `.msix` in `app/release/store/` to the Partner Center submission. Microsoft signs the package after certification. Under **Pricing and availability → Visibility → Audience**, select **Private audience** on the first submission, then create a known user group containing the personal Microsoft accounts allowed to install the app. Leave scheduled public publication disabled while testing. [Microsoft Store visibility options](https://learn.microsoft.com/windows/apps/publish/publish-your-app/msix/visibility-options).

Install the certified package through the Store with an invited account and keep Smart App Control enabled. Play and seek the local development fixture and check Windows Code Integrity events for mpv and the stream plugin if playback fails. The Windows playback sandbox stages these binaries in a temporary directory. Store package signing covers the package contents, so playback must be verified after Store installation. Then test the Drive route with the same small fixture and an existing rclone setup. The Store manages updates for this build.

### macOS signing

Release builds (`npm run dist:mac`) use a free ad-hoc signature to seal the entire app and its nested helpers. The `afterSign` hook runs `codesign --verify --deep --strict` before creating installers, so a broken bundle signature fails the build.

Local installs and patches (`npm run update:mac` and `npm run update:mac:remote`) automatically create and reuse a per-machine self-signed Code Signing certificate in `~/.config/lumex/signing/` to sign the outer `Lumex.app` bundle. Because the certificate identity stays identical across rebuilds, macOS Keychain keeps **"Always Allow"** for `"Lumex Safe Storage"` across updates without re-prompting for your login password, and signing works unattended over SSH. Set `LUMEX_MAC_SIGN_IDENTITY=-` to force ad-hoc signing, or set `LUMEX_MAC_SIGN_IDENTITY` (and optionally `LUMEX_MAC_SIGN_KEYCHAIN`) to use another signing identity.

Run `node --test tests/mac-signature.cjs` from `app/` on a Mac to check that the hook accepts a signed fixture, rejects tampered resources, and preserves the Designated Requirement across local re-signs.

These builds are not Apple-notarized. macOS can still block a fresh browser download and require a security override; ad-hoc signing does not guarantee approval carries over to future versions. A download that opens without a Gatekeeper override requires Developer ID signing and notarization. To enable that later, replace the ad-hoc identity and `notarize: false` settings with Developer ID signing and notarization credentials in the release workflow.

### Media binary updates

`.github/workflows/check-media-binaries.yml` runs weekly. It compares the pins below with upstream and opens or updates one issue, "[Security] Media binary updates available", that says what to change. The job fails if an upstream can't be reached. Bump the pins when the issue appears.

`.github/workflows/warm-media-caches.yml` keeps the pinned FFmpeg, macOS libmpv, Electron, and electron-builder caches on `main`. A release tag can restore caches from `main`, and cannot restore caches saved on another branch or an earlier tag. The workflow runs when those build scripts or `package-lock.json` change, weekly, and by hand.

| Pinned | Where |
| --- | --- |
| FFmpeg, for Windows and both macOS builds (the workers and the player) | `app/scripts/build-windows-ffmpeg.sh` |
| Windows libmpv (`shinchiro/mpv-winbuild-cmake`) | `.github/actions/prepare-release/action.yml` |
| macOS mpv, libass, FreeType, HarfBuzz, FriBidi, libunibreak, uchardet | `app/scripts/build-mac-libmpv.sh` |
| dav1d for macOS (the workers and the player) | `app/scripts/build-mac-ffmpeg.sh` |
| `hls.js` in the Web Share player | `app/package.json` |
| Caddy, Go and Node.js for hosting a domain from a Mac (not checked weekly) | [`gateway/mac-host`](../../gateway/mac-host/README.md#updating-the-pinned-programs) |

The player's rendering libraries still come from Homebrew and are not checked ([security roadmap](../plans/security-roadmap.md#3-player-libraries-still-from-homebrew)). Their versions are part of the release cache key and are recorded in `MPV-PROVENANCE.txt`. Release notes list only the Windows binaries; the macOS `FFMPEG-PROVENANCE.txt` and `MPV-PROVENANCE.txt` ship inside the app.

## Test sync

From the repository root, run `npm --prefix app run test:sync` for desktop sync tests. To run the backend integration suite, install `server/requirements.txt`, set `LUMEX_TEST_DATABASE_URL` to a test PostgreSQL database, and run `python -m unittest discover -s server -p test_sync.py -v`. The suite creates a disposable schema.

## Native platform checks

Open cross-platform checks live in [platform verification](platform-verification.md).

From `app/` (after `npm run build:ts`, and `npm run build:win-sandbox -- -WithTest` + `npm run build:win-ffmpeg` on Windows):

```sh
# Converted downloads (add LUMEX_TEST_VIDEOTOOLBOX=1 on Apple Silicon for hardware encode)
node --test --test-name-pattern="converted download|buildRemuxArgs" tests/process-isolation.cjs

# Native strict remux & macOS resource limits
LUMEX_REQUIRE_NATIVE_REMUX=1 node --test --test-name-pattern="strict remux retains|macOS remux worker" tests/process-isolation.cjs

# Native encrypted-remote ingest & on-demand Clean
LUMEX_REQUIRE_NATIVE_REMUX=1 node --test --test-name-pattern="Native ingest and on-demand Clean" tests/rclone-rc-auth.cjs
```

On Windows PowerShell, set the env var with `$env:LUMEX_REQUIRE_NATIVE_REMUX = "1"`. AppContainer tests that launch `LumexPlayer.exe` or `hevc_nvenc` (`tests/gpu-encode.cjs`) must run from a normal interactive desktop (`WinSta0\Default`).

### Windows NVDEC test on the RTX 3070

Use a regular Windows desktop session with the NVIDIA driver and the project's MSYS2 CLANG64 build dependencies installed. From `app/` in PowerShell, rebuild the bundled tools first.

```powershell
npm run build:win-ffmpeg
npm run test:win-sandbox
npm run test:win-nvdec
```

The last command uses the checked-in local clip. No Drive access, movie download or app window is needed. It generates two eight-second inputs, runs a CPU decoding control and a streamed download for each, and deletes the temporary files.

1. Both tests must pass. Look for `control | cpu + NVENC` and `stream | nvdec + NVENC` for both 4K HEVC Main10 HDR at 30 Mbps and 4K H.264 converted to 1080p at 6 Mbps. Both use speed priority. Save the four timing lines, GPU model and driver version. The reported fps and playback multiples include startup and are only a short comparison.
2. The tests check resolution, HEVC output, audio, text subtitles, HDR tags for Main10, duration, the seek index and a near-end seek. A valid output with `cpu-fallback` **fails the NVDEC check**. If that happens, save the test output. Keep the sandbox and driver protections enabled.
3. For an app check, build and launch the updated app. Download a small 4K cloud fixture with **Custom bitrate**, **Keep resolution** and **Prioritize encoding speed**. In **Transfers**, check for **NVDEC decoding · NVENC encoding**. In Task Manager under Performance → GPU, select the Video Decode and Video Encode graphs. Repeat with **Up to 1080p**, seek offline, and check cancellation removes the partial file. **CPU fallback decoding** means the one-frame test failed. **CPU decoding** means the input was ineligible.

## Playback startup diagnostics

Playback timing logs are off by default. In PowerShell, start Electron with:

```powershell
$env:LUMEX_TRACE_PLAYBACK = "1"
npm --prefix app run build
npm --prefix app start
```

You can also pass `--trace-playback` when launching a development instance. Keep installed instances and active transfers running during source verification. Look for UTC timestamps under `[playback-trace]` in the launching terminal. They cover the Play action, confirmation, the first stream bytes, handoff to mpv, file load, and playback restart. Disable tracing for future launches with `Remove-Item Env:LUMEX_TRACE_PLAYBACK`.

### Default macOS playback

macOS uses an out-of-process native libmpv helper with AppKit controls and a Vulkan/Metal video surface. Windows uses its own out-of-process native Win32 libmpv player (`LumexPlayer.exe`) inside LPAC. Resume history, playback observation, local/HTTP playback and the playback card are preserved on both platforms.

`npm run build` compiles the native helper and bundles its non-system libraries into unpacked `assets/mac-native/`; normal launches need neither Homebrew nor the mpv executable. Building requires Apple command-line tools and libmpv: the pinned build in `app/resources-libmpv-mac/`, else Homebrew's (`MPV_PREFIX` overrides both). macOS packaging checks that the native helper matches the requested architecture; Intel macOS builds are unsupported. Use native arm64 Node.js and dependencies on Apple Silicon.

Run `npm run test:mac-player` to exercise the real native host inside an isolated Electron process using the reusable local fixture. It checks rendered pixels, resume, pause, seek, restoring paused playback, local-to-HTTP core reuse, stale session IDs, progress persistence and closing playback without closing the library. It does not restart installed apps or scan Drive. Run `npm run test:player` and `npm run test:stream` for the surrounding regression coverage.

The native helper owns HDR output and its AppKit HUD. Lumex plays only through its built-in players (Lumex Player on macOS, `LumexPlayer.exe` on Windows): there is no external mpv, Electron overlay, or Lua control path, and a native-player startup failure is reported directly.

The native Mac player enters fullscreen when each movie loads, including when reusing the core for another title. Exiting fullscreen restores a centered 16:9 window fitted within 75% of the current display’s usable width and height; moving the window to another display recalculates that size. The native integration test checks fullscreen startup, restored bounds and fullscreen on title changes.
