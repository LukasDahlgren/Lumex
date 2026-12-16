# Codebase Cleanup Roadmap

Lumex has evolved through several approaches across streaming, TV playback, sharing, and desktop playback. This guide breaks down how to safely audit and trim leftover code, fallbacks, and docs **by subsystem**, without accidentally breaking cross-boundary clients (Tizen, Web Share browsers, sync server) or the other desktop OS.

## Ground rules for every cleanup pass

1. **Decide the target architecture before deleting.** Static tools only catch zero-caller code; old approaches usually survive as wired fallback branches or server endpoints.
2. **Audit without tests first.** Old features often look "used" only because their unit tests still import them. Check production callers separately from `app/tests/`.
3. **Untangle shared helpers before removing a feature.** Several non-DLNA modules import utilities from `dlna*.ts`; extract shared code first.
4. **Verify headlessly and record OS gaps.** Run `npx tsc -p tsconfig.json --noEmit --noUnusedLocals`, `npm run build`, `test:stream`, `test:player`, `test:local`, `test:safety`, and `test:tv` from `app/`. For platform-sensitive removals, update [platform-verification.md](platform-verification.md).

---

## 1. Web Sharing & Tizen TV

Most recent experiments happened here (direct files vs. HLS fMP4 vs. continuous MPEG-TS, burned-in PGS vs. `.pgs` bitmap overlays, mDNS vs. custom HTTPS domain). Because clients are plain JS outside TypeScript's module graph, audit **server routes ↔ client callers** side by side.

### What to inspect
- **Delivery routes in `web-share.ts` and `tv/tizen/js/player.js`:**
  - `/live/:id.ts` — continuous MPEG-TS (current capped/transcoded Tizen path).
  - `/hls/:id/...` — segmented fMP4 HLS (browser player + Tizen fallback).
  - `/file/:id` — direct original file ranges (Tizen uncapped direct play).
  - `/media/:id` — direct browser media ranges.
  - `/subs/:id/:track.{vtt,pgs}` — text WebVTT and bitmap PGS subtitles.
- **Tizen mode selection (`tv/tizen/js/player.js`):**
  - Confirm which modes Tizen still genuinely needs (`live`, `direct`, `media`, `hls` fallback) and whether the older HLS fallback or burned-in PGS path (`&subtitle=` burn-in vs. `.pgs` overlay) can be simplified once hardware testing is complete.
- **Web Sharing transcode & HLS modules (`web-share-hls*.ts`):**
  - Review whether any segmented-HLS-only branches or legacy quality-cap fallbacks became redundant after the move to always-transcode / live MPEG-TS.
- **Browser UI & phone remote (`app/src/web-share/`):**
  - Check whether `/remote`, `/player?embed=1&standby=1`, and mDNS (`web-share-mdns.ts`) are all actively used alongside custom-domain HTTPS (`LUMEX_WEB_SHARE_DOMAIN`).

### Verification
- `npm run test:tv` and `npm run test:safety` (covers `web-share-host.cjs`, `web-share-hls.cjs`, `web-share-security.cjs`, `web-share-pages.cjs`, `web-share-app-ui.cjs`, `web-share-connect.cjs`, `tv-app.cjs`).

---

## 2. DLNA (TV Sharing)

DLNA is already opt-in and separated from Web Sharing, so it is a clear candidate to either simplify or retire if the Tizen app + Web Sharing covers all TV use cases.

### Watch out: hidden coupling to non-DLNA code
Do **not** delete `dlna*.ts` files directly — active features import helpers from them:
- **LAN / IP helpers** imported by `web-share.ts`, `web-share-host.ts`, `web-share-http.ts`:
  - `selectPrivateLanAddress` from `dlna.ts`
  - `isRfc1918Ipv4` from `dlna-access.ts`
  - `normalizeClientIp` from `dlna-proxy.ts`
- **FFmpeg transcode helpers** imported by `web-share-hls.ts`, `web-share-hls-ffmpeg-args.ts`, `gpu-live.ts`, and `remux.ts`:
  - `detectDlnaVideoEncoder`, `buildDlnaTranscodeArgs`, `buildDlnaRemuxSeekArgs`, `cappedDlnaVideoSize`, `DLNA_IMAGE_SUBTITLE_DECODERS`, `dlnaBurnInCodecs`, `DlnaVideoEncoder`, `DlnaMediaProbe` from `dlna-transcode.ts`

### Recommended order
1. Extract the shared LAN/IP utilities into a neutral module (e.g. `lan-network.ts`) and shared encoder/transcode helpers into a neutral module (e.g. `live-transcode.ts`).
2. Decide whether to keep `rclone serve dlna` + UPnP/SSDP/DIDL (`dlna.ts`, `dlna-access.ts`, `dlna-didl.ts`, `dlna-proxy.ts`, `dlna-ssdp.ts`, `lan-mac.ts`, `store-dlna-settings.ts`, `tv-settings.js` DLNA section).
3. Remove or archive `tests/dlna-security.cjs` and DLNA-specific assertions in `tests/sharing-subtitles.cjs` only after step 2.

---

## 3. OS-Specific & Native Code (Windows & macOS)

OS-specific code is the easiest place to break the platform you are not currently sitting on.

### Windows (`app/native/windows/`, `windows-*.ts`, `nvdec.ts`, `gpu-*.ts`)
- **Naming cleanup:** `player-prototype.cpp`, `LumexPlayerPrototype.exe`, and `run-windows-player-prototype.ps1` still carry "prototype" names even though this is the shipped Windows player. Rename in its own isolated PR (touches `build-windows-sandbox.ps1`, `windows-player.ts`, `electron-builder`, `verify-windows-pe.cjs`, and tests).
- **FFmpeg build scripts:** Verify whether both `scripts/build-windows-ffmpeg.ps1` and `scripts/build-windows-ffmpeg.sh` are still used (`.ps1` is in `package.json`; check if `.ps1` calls `.sh` internally before touching `.sh`).
- **GPU / NVDEC fallbacks:** Review `nvdec.ts`, `gpu-encode.ts`, and `gpu-live.ts` for any dead trial or software-fallback paths no longer needed after the FFmpeg 9.1 / NVDEC stabilization.

### macOS (`app/native/mac/`, `native-mac-player.ts`, `mac-*.ts`, `tv-encode-stats.ts`)
- **Diagnostics:** Check whether `tv-encode-stats.ts` (dev-only VideoToolbox stats logging) is still useful or was a one-off tuning aid for Samsung bitrates.
- **Unbuilt macOS edits:** Several recent `app/native/mac/` changes are tracked in [platform-verification.md](platform-verification.md) — finish verifying those on Apple Silicon before refactoring `main.m` or headers.

### Verification
- Run `npm run test:safety` and `npm run test:stream` on the current OS, and log a concrete check for the other OS in [platform-verification.md](platform-verification.md).

---

## 4. Desktop App (Electron, Playback, IPC, Discover, Sync)

### Playback & rclone modes
- **`--direct-playback` (`rcd --rc-serve`) vs. packaged `rclone serve http`:** Check `config.ts` and `rclone/` if you still want the `--direct-playback` path maintained alongside `rclone serve http`.
- **Debug / trace helpers:** Review `video-debug-options.ts`, `--trace-drive`, `--trace-drive-requests`, `--trace-playback`, and `LUMEX_STRICT_LOCAL_STREAMS` — keep the ones you actually use for debugging, trim any abandoned experiments.

### Preload & IPC handlers with no renderer callers
These channels currently exist in `ipc/` + `preload/index.ts` and are covered by `tests/ipc-renderer-security.cjs`, but have **no callers in `app/src/renderer/`**:
- `lumex:getPreferences` (`getPreferences`)
- `lumex:updateWatchlistNote` (`updateWatchlistNote`)
- `lumex:showInFolder` (`showInFolder`)
- `lumex:quitApp` (`quitApp`)

For each one, decide: wire it into the UI or remove the handler, preload method, `LumexBridge` type, and security-test assertion together.

### Legacy project names & env vars
Old `gmovie` / `gwatch` env var fallbacks still exist in `app/src/main/config.ts`, `cloud-sync.ts`, `rclone/remote.ts`, and `server/app.py`:
- `GMOVIE_REMOTE`, `GMOVIE_DRIVE_REMOTE`
- `GWATCH_SYNC_URL`, `GWATCH_SYNC_TOKEN`, `GWATCH_GH_TOKEN`

Remove them once you are sure your local shell profiles and Railway service use `LUMEX_*` exclusively.

### Discover & Recommendations
- `scoreSingleSeedRecommendations` in `app/src/main/recommendations.ts` is now only called by `app/tests/discover-watchlist.cjs` (its unused `getCreditsSuggestionsForMovie` caller was removed). Delete both the function and its unit test if per-movie credits suggestions are permanently replaced by the in-player Up Next row.

### Sync server (`server/app.py`)
- Review `LEGACY_SYNC_DOMAINS` and legacy non-exchange endpoints in `server/app.py`. Once all desktop installs run the modern sync exchange, those legacy endpoints and compatibility branches can be dropped (and `server/test_sync.py` updated alongside).

---

## 5. Docs, Tests & Ongoing Hygiene

- **Superseded docs to archive or trim:**
  - [docs/dlna-phone-remote.md](../dlna-phone-remote.md) and `docs/dlna-phone-remote.html` — original pre-implementation design proposal; now largely superseded by the shipped Web Sharing and Tizen TV implementations.
  - [docs/development/checkups.md](checkups.md) — point-in-time Dec 11 release checklist.
  - [docs/development/platform-verification.md](platform-verification.md) — periodically remove rows that have already been verified on both Windows and macOS.
- **Orphaned tests to wire in (or drop):**
  - `app/tests/hdr-dialog.cjs` and `app/tests/movie-playback-settings.cjs` are valid tests not currently listed in `app/package.json`'s `test:headless:built` or `test:safety:built`. Add them to a suite so they don't silently bitrot.
- **Prevent dead code from accumulating again:**
  - Keep `npx tsc -p tsconfig.json --noEmit --noUnusedLocals` green (it now passes with 0 errors), and consider turning `noUnusedLocals: true` on in `app/tsconfig.json`.
  - When replacing an approach in a PR, delete the old path in the same PR (or immediately after the hardware check passes) instead of keeping it behind an unused helper.
