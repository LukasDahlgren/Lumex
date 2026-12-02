# Development and releases

The desktop app lives in [`app/`](../app/), with test suites and their runners in [`app/tests/`](../app/tests/). The optional browser UI is in [`ui/`](../ui/), its command-line tools are in [`macos/`](../macos/) and [`windows/`](../windows/), and the Railway sync backend is in [`server/`](../server/). Playback proposals live under [`docs/design/`](design/).

## Run from source

Use Node.js 22 to match the release workflow. Install mpv for playback and rclone for Drive or the streaming regression suite. Optional `ffprobe` enables automatic media format probing.

```bash
cd app
npm ci
npm run dev
```

Use a small local video for routine player and UI checks. Run `npm run test:stream` from `app/` to check authenticated streaming, byte ranges, and cache behavior against a local encrypted fixture. For a Drive smoke test, reuse the same file. On Windows, reuse the same cache directory to test warm restarts. On macOS, repeated Drive starts can fetch the opening ranges again because playback uses no media disk cache. [Development playback and cache settings](rclone-setup.md#development-playback).

### Local development video

[`app/fixtures/development-60s.mp4`](../app/fixtures/development-60s.mp4) is a reusable 60-second synthetic clip with a moving test pattern and a quiet 440 Hz tone (640×360, 30 fps, H.264/AAC). In the app, use **Add → Keep Local** to select it, or drag the file into the library. Play and seek through it to check local playback without Drive access.

The clip is included in the repository. To regenerate it, install `ffmpeg` with the `libx264` encoder and run `npm run fixture:video` from `app/`. This replaces only the development clip. Keep the fixture in place so the app's local library entry continues to work across restarts.

## Package and publish

Run these commands from `app/`. Packaging cleans the previous build output in `app/release/`.

| Command | Output |
| --- | --- |
| `npm run pack` | Unpacked app for the build platform |
| `npm run dist:win` | Windows x64 installer and portable executable |
| `npm run dist:store` | Windows x64 Microsoft Store MSIX under `app/release/store/` |
| `npm run dist:mac` | macOS Apple silicon and Intel DMG and ZIP bundles |

The release command `npm run ship -- patch` builds the app, bumps the version, commits release files, tags the commit, and pushes to GitHub. The [release workflow](../.github/workflows/release.yml) publishes the Windows and macOS assets. Verify the downloads and update feeds on the release after the workflow finishes.

### Private Microsoft Store release

Register as an individual through the [Microsoft Store developer portal](https://storedeveloper.microsoft.com/), reserve `GWatch` in Partner Center, and copy these fields from **Product identity**. Run the build on Windows from `app/` with the same C++ toolchain used for the Windows installer.

```powershell
$env:GWATCH_STORE_IDENTITY_NAME = '<Package/Identity/Name>'
$env:GWATCH_STORE_PUBLISHER = '<Package/Identity/Publisher>'
$env:GWATCH_STORE_PUBLISHER_DISPLAY_NAME = '<Publisher display name>'
npm run dist:store
```

Upload the unsigned `.msix` in `app/release/store/` to the Partner Center submission. Microsoft signs the package after certification. Under **Pricing and availability → Visibility → Audience**, select **Private audience** on the first submission, then create a known user group containing the personal Microsoft accounts allowed to install the app. Leave scheduled public publication disabled while testing. [Microsoft Store visibility options](https://learn.microsoft.com/windows/apps/publish/publish-your-app/msix/visibility-options).

Install the certified package through the Store with an invited account and keep Smart App Control enabled. Play and seek the local development fixture and check Windows Code Integrity events for mpv and the stream plugin if playback fails. The Windows playback sandbox stages these binaries in a temporary directory. Store package signing covers the package contents, so playback must be verified after Store installation. Then test the Drive route with the same small fixture and an existing rclone setup. The Store manages updates for this build.

### macOS signing

Mac builds use a free ad-hoc signature to seal the entire app and its nested helpers. The `afterSign` hook runs `codesign --verify --deep --strict` before creating installers, so a broken bundle signature fails the build.

Run `node --test tests/mac-signature.cjs` from `app/` on a Mac to check that the hook accepts a signed fixture and rejects tampered resources.

These builds are not Apple-notarized. macOS can still block a fresh browser download and require a security override; ad-hoc signing does not guarantee approval carries over to future versions. A download that opens without a Gatekeeper override requires Developer ID signing and notarization. To enable that later, replace the ad-hoc identity and `notarize: false` settings with Developer ID signing and notarization credentials in the release workflow.

## Test sync

From the repository root, run `npm --prefix app run test:sync` for desktop sync tests and `python -B -m unittest discover -s ui -p test_cloud_reads.py -v` for browser read-policy tests. To run the backend integration suite, install `server/requirements.txt`, set `GWATCH_TEST_DATABASE_URL` to a test PostgreSQL database, and run `python -m unittest discover -s server -p test_sync.py -v`. The suite creates a disposable schema.

## Playback startup diagnostics

Playback timing logs are off by default. In PowerShell, start Electron with:

```powershell
$env:GWATCH_TRACE_PLAYBACK = "1"
npm --prefix app run build
npm --prefix app start
```

You can also pass `--trace-playback` when launching a development instance. Keep installed instances and active transfers running during source verification. Look for UTC timestamps under `[playback-trace]` in the launching terminal. They cover the Play action, confirmation, the first stream bytes, handoff to mpv, file load, and playback restart. Disable tracing for future launches with `Remove-Item Env:GWATCH_TRACE_PLAYBACK`.

### Default macOS playback

macOS Electron launches now use the native libmpv window in GWatch's main process. The library and video share the same application identity and Dock icon. The existing Lua controls, resume history, JSON IPC observation, local/HTTP playback and playback card are reused. Windows and Linux retain their external-player route.

`npm run build` compiles the Node-API host and bundles its non-system libraries into unpacked `assets/mac-native/`; normal launches need neither Homebrew nor the mpv executable. Building requires Apple command-line tools, Node-API headers and libmpv headers/libraries (`MPV_PREFIX` and `NODE_INCLUDE_DIR` can override discovery). macOS packaging checks that the native module matches the requested architecture; build x64 releases with x64 dependencies on an appropriate machine.

Run `npm run test:mac-player` to exercise the real native host inside an isolated Electron process using the reusable local fixture. It checks rendered pixels, resume, pause, seek, restoring paused playback, local-to-HTTP core reuse, stale session IDs, progress persistence and closing playback without closing the library. It does not restart installed apps or scan Drive. Run `npm run test:player` and `npm run test:stream` for the surrounding regression coverage.

The native render surface currently outputs SDR. HDR files are tone-mapped rather than output as native HDR/EDR, so this route skips prompts to enable display HDR. `GWATCH_EXTERNAL_PLAYER=1` explicitly selects the previous external mpv route when native HDR output or troubleshooting requires it. This is a startup override, not an automatic fallback that conceals a native-player failure.

The native Mac player enters fullscreen when each movie loads, including when reusing the core for another title. Exiting fullscreen restores a centered 16:9 window fitted within 75% of the current display’s usable width and height; moving the window to another display recalculates that size. The native integration test checks fullscreen startup, restored bounds and fullscreen on title changes.
