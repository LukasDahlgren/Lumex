# Codebase Cleanup Roadmap

Lumex has evolved through several approaches across streaming, TV playback, sharing, and desktop playback. This guide breaks down how to safely audit and trim leftover code, fallbacks, and docs **by subsystem**, without accidentally breaking cross-boundary clients (Tizen, Web Share browsers, sync server) or the other desktop OS.

Status legend: **Done**, **Kept** (reviewed, still needed), **Pending** (waiting on a decision or hardware test).

## Ground rules for every cleanup pass

1. **Decide the target architecture before deleting.** Static tools only catch zero-caller code; old approaches usually survive as wired fallback branches or server endpoints.
2. **Audit without tests first.** Old features often look "used" only because their unit tests still import them. Check production callers separately from `app/tests/`.
3. **Untangle shared helpers before removing a feature.** Extract shared code out of a feature's modules before deleting the feature.
4. **Verify headlessly and record OS gaps.** Run `npx tsc -p tsconfig.json --noEmit` (`noUnusedLocals` is on), `npm run build`, `test:stream`, `test:player`, `test:local`, `test:safety`, and `test:tv` from `app/`. For platform-sensitive removals, update [platform-verification.md](../development/platform-verification.md).

---

## 1. Web Sharing & Tizen TV

Clients are plain JS outside TypeScript's module graph, so audit **server routes ↔ client callers** side by side (`web-share*.ts` vs. `tv/tizen/js/` and `app/src/web-share/`).

### Route audit (Dec 2026)
All delivery routes are live: `/live/:id.ts` (Tizen capped/transcoded), `/hls/:id/...` (browser player; Tizen fallback), `/file/:id` (Tizen direct), `/media/:id` (Tizen + browser direct), `/subs/:id/:track.{vtt,pgs}`. `/remote`, `/player?standby=1`, `/s/:token/*`, `/i/:token/*` and every `/api/*` route have production callers. mDNS (`web-share-mdns.ts`) is still used in LAN mode; it is skipped only when a custom domain (`LUMEX_WEB_SHARE_DOMAIN`) is configured. Segmented HLS, FLAC/H.264 compatibility variants and the stream-copy/under-cap branches are all still reachable; always-transcode is not universal.

- **Done:** removed the unused `/app` alias, the `embed=1` query parameter (standby URL is now `/player?standby=1`), the unused `hostOpts` overrides on `startWebShareHost`, the `gpuWorkers` override in `web-share-hls.ts`, and the `revokeTrusted` network-change flag.
- **Pending (Tizen hardware testing):**
  - Tizen HLS fallback in `tv/tizen/js/player.js` (mode selection, audio-switch and live-startup fallbacks). The server HLS stays regardless, because the browser player needs it.
  - The `&subtitle=` burn-in path (Tizen player, `web-share.ts`, `web-share-hls.ts`). The same mechanism also serves DVD/DVB bitmap subtitles (`live-transcode.ts`), so a passing PGS overlay test alone does not retire it.
- **Optional:** test-only exports and injection points remain (`invalidateSharedEntriesCache`, `isValidHlsSubPath`/`isValidTrackId` re-exports, HLS worker/encoder detection overrides, mDNS socket/timer injection). They exist for tests; remove them only together with those tests.

### Verification
- `npm run test:tv` and `npm run test:safety` (covers `web-share-host.cjs`, `web-share-hls.cjs`, `web-share-security.cjs`, `web-share-pages.cjs`, `web-share-app-ui.cjs`, `web-share-connect.cjs`, `tv-app.cjs`).

---

## 2. DLNA (TV Sharing)

**Kept (decision Dec 2026):** DLNA stays as an opt-in feature alongside the Tizen app and Web Sharing.

### Shared code extracted
Non-DLNA code no longer imports `dlna*` helpers. The only remaining imports are the feature entry points `getDlnaState` / `stopDlnaServer` in `index.ts`, `ipc.ts`, `ipc/sharing.ts` and `sharing-dashboard.ts`:
- `lan-network.ts`: `isRfc1918Ipv4` (single strict implementation: rejects leading-zero octets, accepts `::ffff:`-mapped addresses; `web-share-mdns.ts` re-exports it), `normalizeClientIp`, `selectPrivateLanAddress`.
- `media-path.ts`: `sanitizeMediaRelPath` (used by `web-share-host.ts`).
- `live-transcode.ts`: encoder detection, probing, transcode/remux argument builders, audio and burn-in helpers, now with neutral `Live*`/`live*` names and a `[LiveTranscode]` log prefix. `dlna-transcode.ts` holds only the DLNA-specific `parseDlnaTimeSeekSeconds`, `shouldTranscodeForBitrate` and `dlnaPassthroughReason`.

### If DLNA is ever removed
- Remove `dlna.ts`, `dlna-access.ts`, `dlna-didl.ts`, `dlna-proxy.ts`, `dlna-ssdp.ts`, `dlna-transcode.ts`, `lan-mac.ts`, `store-dlna-settings.ts` and the `tv-settings.js` DLNA section. Then archive `tests/dlna-security.cjs` and the DLNA assertions in `tests/sharing-subtitles.cjs`.
- Re-check whether `probeLiveMedia`, `selectLiveTranscodeEncoder`, `liveAudioNeedsConversion` and `canDecodeLiveWithVideoToolbox` still have callers.
- The Web Share host reads its quality cap from the DLNA settings store (`web-share-host.ts`); move that setting first.
- Single-process NVDEC handling in the DLNA and Web Sharing transcode paths looks redundant under normal Windows worker selection (GPU review, Dec 2026). Revisit it together with any DLNA change.

---

## 3. OS-Specific & Native Code (Windows & macOS)

OS-specific code is the easiest place to break the platform you are not currently sitting on.

### Windows (`app/native/windows/`, `windows-*.ts`, `nvdec.ts`, `gpu-*.ts`)
- **Done: naming cleanup.** The shipped Windows player is now `lumex-player.cpp` / `LumexPlayer.exe`, built with `build-windows-sandbox.ps1 -Player` and run via `scripts/run-windows-player.ps1` (`npm run dev:win-player`). Needs a packaged-installer run and a release-workflow run to confirm (see [platform-verification.md](../development/platform-verification.md)).
- **Kept: FFmpeg build scripts.** Both are live. `build-windows-ffmpeg.ps1` (`npm run build:win-ffmpeg`) runs `build-windows-ffmpeg.sh` under MSYS2, and the macOS FFmpeg/libmpv build scripts read the FFmpeg version pin from `build-windows-ffmpeg.sh`.
- **Done: GPU / NVDEC review.** Removed the test-only `rawFrameGate` (its regression checks now target the production frame validator), consolidated duplicate NVENC output arguments, and dropped unused exports. Both NVDEC trials, the CPU fallback, hardware start-up recovery and VideoToolbox handling are kept; each has production callers or protects machines without that hardware.

### macOS (`app/native/mac/`, `native-mac-player.ts`, `mac-*.ts`)
- **Done:** removed `tv-encode-stats.ts`, the dev-only VideoToolbox/NVENC encode-stats logger, together with its `-stats_enc_post` args and watchers. Bitrate pacing (`networkOnly`, `pacedCeiling`) and the other dev-playback logs are unchanged.
- **Unbuilt macOS edits:** several recent `app/native/mac/` changes are tracked in [platform-verification.md](../development/platform-verification.md). Finish verifying those on Apple Silicon before refactoring `main.m` or headers.

### Verification
- Run `npm run test:safety` and `npm run test:stream` on the current OS, and log a concrete check for the other OS in [platform-verification.md](../development/platform-verification.md).

---

## 4. Desktop App (Electron, Playback, IPC, Discover, Sync)

### Playback & rclone modes
- **Done:** removed `--direct-playback` (the `rclone rcd --rc-serve` streaming route). All playback uses `rclone serve http`. `rcd` remains for the RC API (transfers, ingest, Deep Clean, auth).
- **Debug / trace helpers:** **Kept.** An audit (Dec 2026) found that `--trace-drive`, `--trace-drive-requests` and `--trace-playback` (each with a `LUMEX_TRACE_*` env var), `LUMEX_STRICT_LOCAL_STREAMS` and the Windows `mpv-debug-options.txt` (`video-debug-options.ts`) all still change behaviour or produce output, and none was a no-op. All are now documented in [playback.md](../development/playback.md). Remove any you stop using.

### Preload & IPC handlers with no renderer callers
- **Done:** `lumex:getPreferences`, `lumex:updateWatchlistNote`, `lumex:showInFolder` and `lumex:quitApp` were removed, and `updateWatchlistNote` was then deleted from `watchlist-store.ts`.

### Legacy project names & env vars
- **Done:** removed the `GWATCH_SYNC_URL`, `GWATCH_SYNC_TOKEN` and `GWATCH_GH_TOKEN` fallbacks in the app and server. `GMOVIE_REMOTE` / `GMOVIE_DRIVE_REMOTE` had no `LUMEX_*` equivalent, so they were renamed to `LUMEX_REMOTE` / `LUMEX_DRIVE_REMOTE` (documented in `docs/setup/rclone-setup.md`).
- **Kept:**
  - The legacy `.gwatch-sync.json` config-file fallback in `cloud-sync.ts`, because it holds existing user data.
  - The `gwatch.media*.v1` sandbox identifiers in `media-sandbox.cpp`; renaming them is a native ABI change.

### Discover & Recommendations
- **Done:** deleted `scoreSingleSeedRecommendations` and its unit test (the in-player Up Next row replaces per-movie credits suggestions).

### Sync server (`server/app.py`)
- **Done:** removed `LEGACY_SYNC_DOMAINS`, revisionless exchanges and 23 standalone legacy routes. The desktop app talks only to `/api/sync/exchange`, plus the metadata, description, diagnostics, Drive-activity and shared-cache endpoints, which stay. The DB schema and migrations are unchanged. The sync server on Railway needs a redeploy for this to take effect.
- **Optional:** `sync-engine.ts` still tolerates older servers that lack the folders/watchlist/discover domains (its own `LEGACY_SYNC_DOMAINS`). Drop that once the server above is deployed.

---

## 5. Docs, Tests & Ongoing Hygiene

- **Ongoing:** periodically remove [platform-verification.md](../development/platform-verification.md) rows that are verified on both Windows and macOS. As of Dec 2026 every row still has an open check.
- Finished point-in-time docs are deleted (git history keeps them); fold any still-useful facts into the living docs first.
- **Done:** `noUnusedLocals: true` is on in `app/tsconfig.json`, so `npx tsc --noEmit` catches unused locals.
- **Done (behaviour change):** on Windows, switching movies in a reused player and seeking now allow the same 10 s first-frame timeout as track restore (`player.ts`). A slow `stop` during shader compilation used to discard a healthy player and launch a new one, which showed up as a `process-isolation.cjs` failure under parallel test load.
- **Done:** fixed the `rclone-rc-auth.cjs` Deep Clean test. Its module loader let the extracted recovery module bypass the fixture's mocked config, remote and store.
- When replacing an approach in a PR, delete the old path in the same PR (or immediately after the hardware check passes) instead of keeping it behind an unused helper.
