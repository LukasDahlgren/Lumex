# Development and releases

The desktop app lives in [`app/`](../app/), with test suites and their runners in [`app/tests/`](../app/tests/). The optional browser UI is in [`ui/`](../ui/), its command-line tools are in [`macos/`](../macos/) and [`windows/`](../windows/), and the Railway sync backend is in [`server/`](../server/). Playback proposals live under [`docs/design/`](design/).

## Run from source

Use Node.js 22 to match the release workflow. Install mpv for playback and rclone for Drive or the streaming regression suite. Optional `ffprobe` enables automatic media format probing.

```bash
cd app
npm ci
npm run dev
```

Use a small local video for routine player and UI checks. Run `npm run test:stream` from `app/` to check authenticated streaming, byte ranges, and cache reuse against a local encrypted fixture. For a Drive smoke test, reuse the same small file and cache directory across restarts. [Development playback and cache settings](rclone-setup.md#development-playback).

## Package and publish

Run these commands from `app/`. Packaging cleans the previous build output in `app/release/`.

| Command | Output |
| --- | --- |
| `npm run pack` | Unpacked app for the build platform |
| `npm run dist:win` | Windows x64 installer and portable executable |
| `npm run dist:mac` | macOS Apple silicon and Intel DMG and ZIP bundles |

The release command `npm run ship -- patch` builds the app, bumps the version, commits release files, tags the commit, and pushes to GitHub. The [release workflow](../.github/workflows/release.yml) publishes the Windows and macOS assets. Verify the downloads and update feeds on the release after the workflow finishes.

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
