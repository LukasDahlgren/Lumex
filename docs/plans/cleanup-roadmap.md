# Code cleanup backlog

Open cleanup and refactoring work. Finished work is in git history.

## Rules

1. **Check production callers, not tests.** Old features look used because their tests still import them. The TV and browser clients are plain JS outside TypeScript's module graph, so compare server routes with `tv/tizen/js/` and `app/src/web-share/` by hand.
2. **Move shared helpers out before deleting a feature.**
3. **Delete the old path in the same PR** that replaces it, or right after its hardware check passes.
4. **Verify headlessly:** `typecheck`, `build`, `test:stream`, `test:player`, `test:local`, `test:safety`, `test:sharing` and `test:tv`.

## Possible removals

- **Tizen HLS fallback** in `tv/tizen/js/player.js`. Needs a check on the TV. The server's HLS stays, because browsers use it.
- **`&subtitle=` burn-in** (Tizen player, `web-share.ts`, `web-share-hls.ts`). It also serves DVD and DVB subtitles, so a passing PGS test alone does not retire it.
- **Older sync servers.** `sync-engine.ts` still accepts servers without the newer domains (`LEGACY_SYNC_DOMAINS`). Drop that once the current server is deployed on Railway.
- **Leftovers of smaller copies and Deep Clean** in the native builds: the `mov_text` encoder in `build-windows-ffmpeg.sh` and `build-mac-ffmpeg.sh`, and a comment in `media-sandbox.cpp`. Remove them the next time those are rebuilt anyway.
- **`retired-queue.ts`** deletes files that versions before 2027 left behind. Remove it a few releases later.

## Keep

- **DLNA** stays as an opt-in feature. If that changes: Web Share reads its quality cap from the DLNA settings store, so move that first, then remove `dlna*.ts`, `lan-mac.ts`, `store-dlna-settings.ts` and the DLNA part of `tv-settings.js`.
- **`.gwatch-sync.json` fallback** in `cloud-sync.ts`, which holds existing user data, and the `gwatch.media*.v1` sandbox identifiers, which are a native ABI.
- **Trace flags** (`--trace-drive`, `--trace-drive-requests`, `--trace-playback`), documented in [playback](../development/playback.md).
- **CPU and NVDEC fallbacks.** They protect machines without that hardware.

## Files to split when next touched

| File | Lines (2026-12-23) | Where to cut |
| --- | --- | --- |
| `app/src/renderer/styles.css` | 7,870 | Page and component files, like `discover-watchlist.css`. Keep the cascade order. `tests/window-controls.cjs` links the file directly. |
| `app/src/web-share/assets/player.js` | 3,860 | Loaded by script tag, so the page changes too. |
| `app/native/mac/main.m`, `app/native/windows/player-hud.h`, `lumex-player.cpp` | 2,500–2,930 each | One platform at a time, with a player check on it. |
| `app/src/main/web-share-hls.ts` | 2,620 | Split once already (from 2,975 to 1,078) and has grown back. |
| `app/src/main/web-share.ts` | 2,050 | Route handlers in groups: pairing, library, media. |
| `server/app.py` | 2,030 | Routes, sync storage, auth and config. |
| `app/src/main/web-share-host.ts`, `jobs.ts` | 1,870 each | `jobs.ts`: move the shared job state to `jobs-state.ts` first, then the runners. |
| `app/src/main/playback-range-cache.ts`, `player.ts`, `dlna-proxy.ts` | 1,670–1,760 each | Mostly one class each. Cut along its internal parts. |

Leave `shared/types.ts`, `main/index.ts` and the large test files as they are.

### How to split

- Move whole declarations unchanged into a module named after the parent, and re-export them from the parent. Avoid import cycles.
- Some tests load a module with mocked requires (`loadIsolatedModule`, `Module._load`, `mod.require`). Moved code loses those mocks, so load the new module with them too. See `app/tests/transfer-clean.cjs`.
- Re-exports compile to read-only getters. If a test replaces an export (`store.getDlnaSettings = ...`), keep it a plain `export const` in the parent.
- Compare `Object.keys(require("dist/main/<file>.js"))` before and after.
- Renderer modules in `app/src/renderer/app/` are scripts that set `window.Lumex<Name> = { init(host) }` and load before `app.js`. Shared state goes through `host` getters. Pass helpers that initialize later as getters or arrow wrappers, or startup throws a ReferenceError.
