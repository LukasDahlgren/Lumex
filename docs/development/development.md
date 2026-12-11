# Development and releases

The desktop app lives in [`app/`](../../app/), with test suites and their runners in [`app/tests/`](../../app/tests/), and the optional self-hosted sync backend is in [`server/`](../../server/).

## Run from source

Use Node.js 22 to match the release workflow. Install `rclone` for Drive or the streaming regression suite. On Windows, use MSYS2 CLANG64 with clang++ and lld. Run `npm run build:win-sandbox` for the native sandbox and stream plugin, then `npm run build:win-ffmpeg` for the pinned minimal `ffmpeg.exe` and `ffprobe.exe`. The sandbox and player can also build with Visual Studio Build Tools and the Desktop development with C++ workload. Extract the x64 `libmpv` development archive into `app/resources-libmpv/` and run `npm run build:win-sandbox -- -PlayerPrototype` to build the native player. On macOS, install `mpv` and `ffmpeg` via Homebrew, and run `npm run build:mac-ffmpeg` (needs Xcode command line tools, `cmake` and `python3`; about five minutes) to build the pinned minimal `ffmpeg`/`ffprobe` that packaged builds ship. Once `app/resources-bin/ffmpeg` exists, source builds use it instead of Homebrew's. For the player, `brew install libplacebo vulkan-loader vulkan-headers molten-vk little-cms2 zimg` and run `npm run build:mac-libmpv` (about two minutes) to build the pinned libmpv with its playback-only FFmpeg and pinned subtitle stack (libass, FreeType, HarfBuzz, FriBidi, libunibreak, uchardet) into `app/resources-libmpv-mac/`. Without it, `npm run build` warns and links Homebrew's `mpv` instead, and packaging refuses that player. Homebrew's full `ffmpeg` is still needed for test fixtures that use `lavfi`.

```bash
cd app
npm ci
npm run dev
```

Use a small local video for routine player and UI checks. For streaming tests, Drive smoke tests, and playback traces, see [Development playback](playback.md).

On the next source launch from a writable checkout, Lumex moves existing local state, sync configuration, outboxes, and diagnostics into the ignored `.lumex-dev/` directory. **Data folder** opens that directory. If a name already exists there, Lumex uses that copy and leaves the original in the root. Installed builds continue to use their platform app-data directory.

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

The release command `npm run ship -- patch` builds the app, bumps the version, commits release files, tags the commit, and pushes to GitHub. The [release workflow](../../.github/workflows/release.yml) publishes the Windows and macOS assets. Verify the downloads and update feeds on the release after the workflow finishes.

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

Mac builds use a free ad-hoc signature to seal the entire app and its nested helpers. The `afterSign` hook runs `codesign --verify --deep --strict` before creating installers, so a broken bundle signature fails the build.

Run `node --test tests/mac-signature.cjs` from `app/` on a Mac to check that the hook accepts a signed fixture and rejects tampered resources.

These builds are not Apple-notarized. macOS can still block a fresh browser download and require a security override; ad-hoc signing does not guarantee approval carries over to future versions. A download that opens without a Gatekeeper override requires Developer ID signing and notarization. To enable that later, replace the ad-hoc identity and `notarize: false` settings with Developer ID signing and notarization credentials in the release workflow.

## Test sync

From the repository root, run `npm --prefix app run test:sync` for desktop sync tests. To run the backend integration suite, install `server/requirements.txt`, set `LUMEX_TEST_DATABASE_URL` to a test PostgreSQL database, and run `python -m unittest discover -s server -p test_sync.py -v`. The suite creates a disposable schema.

## Playback startup diagnostics

Playback timing logs are off by default. In PowerShell, start Electron with:

```powershell
$env:LUMEX_TRACE_PLAYBACK = "1"
npm --prefix app run build
npm --prefix app start
```

You can also pass `--trace-playback` when launching a development instance. Keep installed instances and active transfers running during source verification. Look for UTC timestamps under `[playback-trace]` in the launching terminal. They cover the Play action, confirmation, the first stream bytes, handoff to mpv, file load, and playback restart. Disable tracing for future launches with `Remove-Item Env:LUMEX_TRACE_PLAYBACK`.

### Default macOS playback

macOS uses an out-of-process native libmpv helper with AppKit controls and a Vulkan/Metal video surface. Windows uses its own out-of-process native Win32 libmpv player (`LumexPlayerPrototype.exe`) inside LPAC. Resume history, playback observation, local/HTTP playback and the playback card are preserved on both platforms.

`npm run build` compiles the native helper and bundles its non-system libraries into unpacked `assets/mac-native/`; normal launches need neither Homebrew nor the mpv executable. Building requires Apple command-line tools and libmpv: the pinned build in `app/resources-libmpv-mac/`, else Homebrew's (`MPV_PREFIX` overrides both). macOS packaging checks that the native helper matches the requested architecture; Intel macOS builds are unsupported. Use native arm64 Node.js and dependencies on Apple Silicon.

Run `npm run test:mac-player` to exercise the real native host inside an isolated Electron process using the reusable local fixture. It checks rendered pixels, resume, pause, seek, restoring paused playback, local-to-HTTP core reuse, stale session IDs, progress persistence and closing playback without closing the library. It does not restart installed apps or scan Drive. Run `npm run test:player` and `npm run test:stream` for the surrounding regression coverage.

The native helper owns HDR output and its AppKit HUD. Lumex plays only through its built-in players (Lumex Player on macOS, `LumexPlayerPrototype.exe` on Windows): there is no external mpv, Electron overlay, or Lua control path, and a native-player startup failure is reported directly.

The native Mac player enters fullscreen when each movie loads, including when reusing the core for another title. Exiting fullscreen restores a centered 16:9 window fitted within 75% of the current display’s usable width and height; moving the window to another display recalculates that size. The native integration test checks fullscreen startup, restored bounds and fullscreen on title changes.
