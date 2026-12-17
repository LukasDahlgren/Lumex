# Large-file refactoring backlog

Tracks large source files and how they were split. The first pass covered `ipc.ts`, `main.m` and `rclone.ts`; `app.js` was split on 2026-12-14. Split the files listed under "Split when next touched" when you next make substantive changes in each area.

## How the splits are done

- Move whole top-level declarations into a new module named after the parent (`web-share-hls-session.ts`, `store-dlna-settings.ts`). Leave the code unchanged.
- The parent module re-exports everything it exported before, so callers and tests keep importing from the same place.
- Avoid import cycles. Move a constant or helper together with the code that uses it, or pass state in as an argument (for example `mergeOverrideMedia(remote, features, localOverrides)`). Type-only imports back into the parent are fine, because they are removed when compiled.
- Watch the tests that load a module in isolation with mocked requires (`loadIsolatedModule`, `Module._load` checks on `parent.filename`, or `mod.require` overrides). Code moved out of that module no longer gets the mocks. Load the new module with the same mocks (see `tests/deep-clean-queue.cjs`), or point the parent check at the new file (see `tests/media-cache.cjs` and `tests/media-safety.cjs`).
- Re-exports compile to read-only getters. When a test replaces an export on the module object (`store.getDlnaSettings = ...`), keep that name a plain `export const` in the parent (see `store.ts`).
- After each split, run `npm run typecheck` and the headless suites (`test:stream`, `test:local`, `test:safety`, `test:sync`, `test:updater`, `test:player`). Also compare `Object.keys(require("dist/main/<file>.js"))` before and after.

## How the renderer (app.js) is split

`app.js` is one closure loaded as a plain `<script>`, so its modules follow the pattern `shows.js` and `tv-settings.js` already used:

- Each module in `app/src/renderer/app/` is an IIFE that sets `window.Lumex<Name> = { init(host) }`. `index.html` loads them before `app.js`. The moved code keeps its body; it destructures its helpers from `host` at the top of `init`.
- `app.js` calls `init` at the spot where the code used to run, so event listeners are registered in the same order. Shared state that `app.js` owns (`allMovies`, `moviePage`, `activeFolder`, ...) goes through `host` getters and setters and is read as `host.allMovies` in the module. State only the module uses moves into the module; `app.js` reads it through a getter on the returned object (`storage.page`, `playback.activePlayback`, `editModal.editingMovie`).
- `const` bindings are not hoisted. When a module needs a helper from a module that initializes later, pass it as a getter (`get playback() { return playback; }`) and call it as `host.playback`, or pass an arrow wrapper (`pollJobs: () => pollJobs()`). A function passed directly to an earlier `init` fails at startup with a ReferenceError.
- Tests that evaluate the renderer load the modules with `tests/helpers/renderer-app.cjs` (`loadAppModules`, `appSource`, `moduleSource`). Tests that slice one function out of a module read it with `moduleSource("<file>.js")` and give it a `host` object.
- The windowed suites (`test:folders-ui`, `test:window-controls`) also exercise the renderer. Run one when you next change renderer wiring.

## Done

Split on 2026-12-14 with no behavior change. Line counts are from before and after the split.

| File | Before | After | New modules |
| --- | --- | --- | --- |
| `app/src/main/web-share-hls.ts` | 2,975 | 1,078 | `web-share-hls-matroska.ts` (EBML, Cues, BlockSlicer), `-fmp4.ts`, `-playlist.ts`, `-ffmpeg-args.ts`, `-workers.ts`, `-session.ts` (ContinuousHlsSession) |
| `app/src/main/media.ts` | 1,872 | 281 | `media-probe.ts` (ffprobe and the probe queue), `media-title.ts`, `tmdb-client.ts`, `poster-search.ts`, `media-descriptions.ts`, `async-semaphore.ts` |
| `app/src/main/dlna-proxy.ts` | 2,180 | 1,672 | `dlna-access.ts` (client and path checks), `dlna-didl.ts` (DIDL-Lite rewrite, captions), `dlna-ssdp.ts` |
| `app/src/main/jobs.ts` | 1,964 | 1,441 | `jobs-external.ts` (rclone transfers started outside Lumex), `jobs-clean-recovery.ts` (Clean swap journals and recovery) |
| `app/src/main/web-share.ts` | 1,745 | 1,335 | `web-share-http.ts` (host checks, ranges, cookies, responses), `web-share-sanitize.ts` |
| `app/src/main/store.ts` | 1,209 | 826 | `store-dlna-settings.ts`, `store-shared-state.ts` (sync merge rules), `json-file.ts` |
| `app/src/main/web-share-host.ts` | 1,105 | 849 | `web-share-host-posters.ts` (poster disk cache), `web-share-host-media.ts` (loopback reads, header checks) |
| `app/src/renderer/app.js` | 7,645 | 2,689 | 18 plain scripts in `app/src/renderer/app/`: `icons.js`, `format.js` (pure helpers), `custom-select.js`, `card-art.js`, `ambient.js` (backdrop rotation, glow), `movie-page.js`, `movie-actions.js` (page clicks, card menu), `folder-dialogs.js`, `folder-pickers.js`, `add-movie.js` (Add Movie drawer), `edit-modal.js`, `delete-modal.js`, `storage-page.js`, `playback.js` (mini player, prefetch), `transfers.js` (sidebar jobs, Deep Clean queue), `download-dialog.js`, `discover-search.js`, `lifecycle.js` (updates, quit prompt) |

## Split when next touched

- **`app/src/main/dlna-proxy.ts`** (~1,670 lines): almost all of it is the `DlnaProxy` class. `serveFfmpegMedia` (~330 lines) and `forwardToUpstream` (~220 lines) could become functions in their own modules that take a small context object. This changes the class's internals, so do it together with TV Sharing work and a TV check.
- **`app/src/main/jobs.ts`** (~1,440 lines): the run functions (`runCleanJob`, `runDownloadJob`, `runIngestJob`) share the job maps and the worker count. Move that state into a `jobs-state.ts` first, then move the runners. `tests/deep-clean-queue.cjs`, `tests/rclone-rc-auth.cjs` and `tests/media-cache.cjs` load `jobs.js` with mocks, so they need the same change.
- **`app/src/main/player.ts`** (~1,350 lines): the rendering sync (`syncVideoQuality` to `applyPicture`) and the Windows pre-started player are natural modules. `tests/player-launch.cjs`, `tests/playback-state.cjs`, `tests/process-isolation.cjs` and `tests/native-mac-integration.cjs` load `player.js` with mocked `./native-mac-player` and `./windows-player`, and the rendering code uses `instanceof NativePlayerSession`. Update those mocks together with the split.
- **`app/src/main/playback-range-cache.ts`** (~1,610 lines) and **`app/src/main/native-mac-player.ts`** (~1,155 lines): each is mostly one class. Split along the class's internal parts (for example Cues caching or window prefetch) when next changing playback.
- **`app/src/main/web-share.ts`** (~1,335 lines): what remains is the `WebShareServer` class and its module state. Route handlers could move out in groups (pairing, library, media).
- **`app/src/renderer/styles.css`** (~7,550 lines)
  - Split along page and component boundaries, following the `app/src/renderer/discover-watchlist.css` pattern (for example modals, the cloud storage page, the add/upload panel, the movie list and grid cards, custom controls).
  - Keep the cascade order. Either link the parts in the original order in `index.html` and `startup.html`, or keep `styles.css` as a list of `@import`s. `tests/window-controls.cjs` links `styles.css` directly. Do a visual pass afterwards, and coordinate with any open renderer work.
- **`app/src/web-share/assets/player.js`** (~1,900 lines) and **`app/src/renderer/tv-settings.js`** (~1,300 lines): browser scripts loaded by `<script>` tags, so a split also changes the pages that load them.
- **`app/native/windows/player-hud.h`** (~2,600 lines) & **`app/native/windows/lumex-player.cpp`** (~2,070 lines)
  - Already partly split into `player-glass.h` and `player-caption.h`.
  - Split further on the next Windows player pass, and record the cross-platform check in [platform-verification.md](../development/platform-verification.md).
- **`server/app.py`** (~1,950 lines)
  - Split routes, the sync state and storage layer, and the auth and config helpers into modules when next extending the sync server.

## Leave alone for now

- **`app/src/shared/types.ts`** (~1,050 lines): the shared IPC and domain contract. Keeping the types in one place avoids import churn.
- **`app/src/main/index.ts`** (~1,040 lines): app startup and window wiring. It reads top to bottom as the startup sequence.
- **Large test files** (`app/tests/process-isolation.cjs`, `app/tests/folders-ui.cjs`, `app/tests/ipc-renderer-security.cjs`, `app/tests/dlna-security.cjs`, `app/tests/direct-stream.cjs`): fine as long as each file stays scoped to one test suite.
