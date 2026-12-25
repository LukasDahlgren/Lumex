# Independent Review: Lumex Main-Process Performance Audit

- **Reviewed report:** `perf-main-opus.md` (audited at `c2365f7`)
- **Reviewed worktree commit:** `a84e0aa` (macOS, Node 26.14.0, review-only: zero source changes, no windows opened, no cloud drive / TV / server / IMDb network access)
- **Line shifts from `c2365f7` to `a84e0aa`:** `app/src/main/sync-engine.ts` (`enqueue` `161 -> 165`), `app/src/main/web-share-host.ts` (`watchlistMatches` `466 -> 467`), `server/app.py` (`overrides` query at `800`, `posters` query at `868`). All other cited files were untouched by `a84e0aa`.
- **Methodology:** Every claim was challenged against current source and independently re-measured using isolated temp data directories, blocked network, stubbed `electron`, load-independent operation/syscall/byte counts, and repeated runs (with other agents active on the host, so counts and bytes are primary and timings are reported as medians across repeated runs).

---

## Summary Verdicts

| # | Finding | Verdict | Real win at 500 / 2,000 titles | User notices? | Risk |
|---|---|---|---|---|---|
| 1 | Title matching rescans library | **CONFIRMED** | 37–333x fewer normalizations; 2.8–11x e2e (`More like this` / `Watchlist`), >200x `Discover` | Barely at 500; yes at 2,000 (180–260 ms hitch per movie page) | Low |
| 2 | IMDb re-downloads after 10 idle min | **PARTLY** | Only unseen titles or `browseOnly` (Discover/Search/More like this); saved library titles (up to 2,000) hit disk cache | Only on unseen/browsed titles >10 min apart (async star patch, no UI block) | Low |
| 3 | DLNA embedded subtitles read per line | **PARTLY** | Opt-in feature only, **but worse than Opus claimed**: no rclone VFS/handle cache exists, AND default embedded tracks beat sidecar `.srt` | Yes for DLNA users on cloud MKVs with embedded text subs (minutes wait / TV timeout) | Medium |
| 4 | Adding local folder saves per file | **CONFIRMED** | 500 -> 1 write (245x less I/O, ~21x faster); 2,000 -> 1 write (1,000x less I/O, ~124–390x faster) | Yes (0.7–0.9 s at 500; 8.8–28 s at 2,000; worse on Windows NTFS/AV) | Low |
| 5 | Bulk movie/episode edits save per item | **CONFIRMED** | 1,000 -> 2 writes at 500 (360x less I/O, ~180x faster); 4,000 -> 2 writes at 2,000 (1,430x less I/O, ~438x faster) | No for 1 season (10–25 eps); yes for whole shows (200+ eps) or 500–2,000 bulk select | Medium |
| 6 | Own edits echo back as full reload | **CONFIRMED** | Eliminates spurious full reload + double Watchlist match on Postgres heap-order change (`overrides`/`posters`, not `meta`) | Intermittent hitch after editing favorites/overrides | Low |
| 7 | Discover cache rewritten per entry | **CONFIRMED** | 40 writes (99–595 MB, 1.2–4.7 s) -> 1 write per Discover burst | Yes on Discover refresh or when cache nears 300 pages | Low |
| 8 | Unrated IMDb title sync `isSorted` freeze | **CONFIRMED** | 512–1,051 ms main-thread freeze -> **~19–23 ms** by dropping `isSorted` and calling C++ `Buffer.indexOf` directly | Yes (0.5–2 s freeze on first unrated title per session/idle reset) | Low |
| **Missed 1** | **Web Share `/api/library` sync `existsSync` storm** | **NEW (10x+)** | **4,500–18,000** `fs.existsSync` syscalls per request -> **2** `fs.readdirSync` calls (140–522 ms -> ~15–17 ms for poster/art lookup) | Yes for Browser/TV Share viewers (freezes main thread & playback proxy on every library load) | Low |
| **Missed 2** | `getLocalLibraryItemsWithStatus` sync `statSync` on hot IPCs + per-file `saveMetaCache` on local probe | **NEW (situational)** | 500–2,000 `fs.statSync` calls on every movie page / Watchlist / `getAppInfo` when library has local files | Mainly for large local libraries, Windows NTFS, or external/NAS drives | Low |

---

## Detailed Review of Ranked Findings

### 1. Title matching rescans and re-normalizes the library — **CONFIRMED**

- **Current `file:line` (`a84e0aa`):**
  - `app/src/main/recommendations.ts:165` (`normalizeCompactTitle`), `400` (`findMatchingLibraryMovie`)
  - Batch callers: `recommendations.ts:535` (`scoreRecommendations`), `729` (`rankSimilarMovies`), `816` (`matchWatchlistWithLibrary`)
  - Main-process entry points: `app/src/main/discover.ts:326` (`getDiscoverSuggestions`), `435` (`getSimilarMovies`), `509` (`getWatchlistWithStatus`); `app/src/main/web-share-host.ts:467` (`watchlistMatches`, called from `buildLibrary` at `623` and `setWatchlist` at `507`)
  - Renderer duplicate calls confirmed: `app/src/renderer/app.js:270` + `2145` (both call `LumexDiscoverWatchlist.onLibraryOrCloudChanged({ reload: true })` on every cloud reload; startup also calls `refreshWatchlist` in `discover-watchlist.js:904` and again via `loadLibrary`).
- **Caller frequency & caching check:**
  - `getSimilarMovies`: runs on every movie page open with a TMDB ID (`app/src/renderer/app/movie-page.js:305,601`). Results are NOT cached across opens (only preserved in `moviePageTrail` when navigating Back via `restore`).
  - `getWatchlistWithStatus`: runs on startup, every library load, twice per cloud reload, and on every watchlist mutation. No caching.
  - `web-share-host.ts:watchlistMatches`: runs on every `/api/library` request (and on watchlist removal). No caching.
  - `scoreRecommendations`: Discover is opt-in (off by default). Also note an extra waste Opus missed: `recommendations.ts:552` calls `isEligibleMovie(candidate)` (and thus `findMatchingLibraryMovie`) **before** checking `seenForSeed` or `accums.has(candidate.id)`, so candidates appearing in multiple seeds' lists are matched against the entire library multiple times.
- **Adversarial equivalence verification (24 cases):**
  - Constructed 24 adversarial cases covering: duplicate titles (same year / remake years 1984 vs 2021 / ±1 year boundary / ±2 miss), missing library year shadowing an exact-year match later in array, malformed years (`"1927-01-10"`, `"2021-10-22"`, `"0000"`), foreign & alternative titles (`title` vs `originalTitle` cross-matching where `originalTitle` matches an earlier library entry than `title`), diacritics (`Amélie`/`Amelie`), curly/straight apostrophes, `&` vs `and`, punctuation-only titles (`"!!!"`), `libraryPath` > `tmdbId` > title+year precedence, duplicate `tmdbId`, float/negative `tmdbId`, and an **unmatched `tmdbId` falling back to title+year** even when the library movie has a different `tmdbId`.
  - **Result:**
    - Opus's `discover.cjs` naive index failed **5/24 cases** (wrong `title` vs `originalTitle` tie-break order, malformed/zero years, missing `libraryPath`).
    - Opus's `e2e-match.cjs` `FIXED` index passed **24/24 cases**, **HOWEVER** its module-level `WeakMap` keyed by the `libraryMovies` array **failed our mutation test**: mutating an already-indexed `libraryMovies` array (`push` or setting `tmdbId` in place) silently returned stale `null` while original returned the match. (In `discover.ts:363-373`, `owned` is mutated right before `scoreRecommendations`; today it happens to precede matching, but any future caller or test reusing an array would silently misbehave.)
    - An explicit per-call `createLibraryMovieIndex(libraryMovies)` passed **24/24 cases** with zero stale-cache risk.
- **Corrected numbers at 500 and 2,000 titles (MEASURED, median of 11 runs, CPU ms + exact `normalizeComparableTitle` counts):**

| Workload | 500 titles: Now | 500 titles: Indexed | 2,000 titles: Now | 2,000 titles: Indexed |
|---|---|---|---|---|
| `getWatchlist` (50 items, e2e) | 32.5–37.4 ms (`40,570` norm calls) | **13.4 ms** (`1,100` calls, 37x fewer) | 87.9–142.8 ms (`160,570` norm calls) | **27.6 ms** (`4,100` calls, 39x fewer) |
| `getWatchlist` (20 items, e2e) | 20.0 ms | ~11 ms (inferred from 50-item floor) | 52.9 ms | ~25 ms |
| `getSimilarMovies` (100 cands, e2e) | 61.2–67.0 ms (`95,370` norm calls) | **7.7 ms** (`1,200` calls, 79x fewer) | 183.1–261.6 ms (`380,370` norm calls) | **22.8 ms** (`4,200` calls, 91x fewer) |
| `scoreRecommendations` (400 cands, pure) | 271.5–301.6 ms (`400,800` norm calls) | **~2–3 ms** (`1,800` calls fresh, 223x fewer) | 1,017–1,073 ms (`1,600,800` norm calls) | **~4–5 ms** (`4,800` calls fresh, 333x fewer) |

  *(Note: The remaining ~8–28 ms after indexing in `getSimilarMovies`/`getWatchlist` is `buildLibrarySignals()`, which rebuilds display titles and reads caches for all `N` movies on every call.)*
- **Would a user notice?** At 500 titles, mostly invisible (~30–65 ms, except ~300 ms if opt-in Discover is enabled). At 2,000 titles, yes: opening any movie page stalls the main process for ~180–260 ms (and ~1 s on Discover), briefly stalling IPC, playback proxy, and Web Share.
- **Smallest safe fix:** Add a pure `createLibraryMovieIndex(libraryMovies)` helper in `recommendations.ts` (three maps: `byPath`, `byTmdbId`, `byTitle -> Array<{ index, movie, year }>` in library order, preserving `/^\d{4}$/` year parsing and smallest-index tie-breaking across `title`/`originalTitle`) and construct it once at the start of `scoreRecommendations`, `rankSimilarMovies`, and `matchWatchlistWithLibrary`. Keep `findMatchingLibraryMovie` pure with no `WeakMap`. Also remove the redundant `onLibraryOrCloudChanged` call in `app.js:270` when `loadLibrary` already fires it at `app.js:2145`.
- **Windows/macOS breakage risks:** Pure JS string/Map logic — identical on both OSes. Only risk is subtle matching divergence if tie-breaking order (`libraryPath` -> `tmdbId` -> earliest library index matching `title` or `originalTitle` within ±1 year, treating non-4-digit/`"0000"` year as `0`) is broken.
- **Risk:** Low.
- **Headless test:** Extend `app/tests/discover-watchlist.cjs` with the 24 adversarial equivalence cases (comparing `findMatchingLibraryMovie` against `createLibraryMovieIndex` / batch callers) plus a mutated-array check. Run `node --test tests/discover-watchlist.cjs`.

---

### 2. IMDb rating downloads the full dataset again after 10 idle minutes — **PARTLY**

- **Current `file:line` (`a84e0aa`):** `app/src/main/imdb-ratings.ts:62-71` (`touchRatings`), `73-89` (`refreshRatings`), `213-231` (`getImdbRating`).
- **Verification of mechanism & git intent:**
  - **Confirmed:** There is NO disk copy of `title.ratings.tsv.gz`, NO `ETag` / `If-Modified-Since` conditional fetch, and Node's `fetch` has no HTTP disk cache.
  - **Confirmed:** Commit `b64723e` deliberately added the 10-minute idle release (`RELEASE_AFTER_MS = 10 * 60 * 1000`) to drop the ~30 MB decompressed `Buffer` from RAM, and cleared `refreshAfter = 0` so a future cache miss could re-fetch.
- **Why PARTLY (real-world impact is narrower than Opus implies):**
  - `imdb-ratings.json` (`imdb-ratings.ts:28,31-51`) already persists up to **`MAX_SAVED = 2,000`** looked-up library titles on disk for **`MAX_SAVED_AGE_MS = 30 days`** (`STALE_MS = 1 day`).
  - When a user opens ANY library movie that has been opened once in the last 30 days, `getImdbRating` (`imdb-ratings.ts:217-220`) returns the saved rating immediately (`0` bytes, `<1 ms`) without waiting on any download. After 1 day, one background download refreshes ALL saved titles in one pass (`refreshSaved`).
  - Therefore, at **500 titles** (fits comfortably in the 2,000 cap) and up to **2,000 titles** (exact cap), repeated visits to library movies **do NOT re-download after 10 idle minutes**.
  - Re-downloads after 10 idle minutes occur **only** for:
    1. Never-before-opened library movies opened >10 minutes apart; or
    2. Non-library movies opened from Discover, More like this, or TMDB search (`movie-page.js:624` passes `browseOnly = true` -> `persist = false`), which are never saved to `imdb-ratings.json` (so re-opening even the *same* Discover/Similar movie after watching a film re-downloads the whole ~8–11 MB `.tsv.gz`).
  - Also, `getImdbRating` runs asynchronously *after* `getMovieDescription` returns (`movie-page.js:624`), patching only the star rating in place (`patchMoviePageImdb`); it never delays page open or blocks playback.
- **Corrected numbers at 500 and 2,000 titles:**
  - **Saved library titles (≤2,000):** **0 downloads, 0 bytes, <1 ms** (now and after).
  - **Unseen or `browseOnly` title after >10 idle min (MEASURED / INFERRED):**
    - Now: **1 full download** per lookup (~10.7 MB compressed for 1.6M synthetic lines; real file INFERRED ~8–11 MB compressed / ~26–30 MB unpacked → INFERRED ~1.5–4.5 s at 20–50 Mbps + TLS/TTFB).
    - With 24h on-disk `.tsv.gz` cache: **0 downloads, 0 network bytes**; MEASURED disk read + async `zlib.gunzip` of 10.7 MB file = **91.6 ms median (73.7–165.5 ms, 7 runs)**; idle RAM stays identical (0 MB after 10 min).
  - **Size & staleness trade-offs:** Keeping one `title.ratings.tsv.gz` on disk uses ~8–11 MB of disk space (negligible next to posters/backups/10–100 GB host cache) and has the **exact same 24h staleness** as the existing `DAY_MS` `refreshAfter` / `STALE_MS`. (Note: Lumex already persists IMDb ratings in `imdb-ratings.json` with IMDb's required attribution in `movie-page.js:285`; verify personal/non-commercial dataset terms before caching the raw `.tsv.gz` file on disk.)
- **Would a user notice?** Rarely on their own library once titles are visited; mildly noticeable (1–4 s delay before the IMDb star appears) when browsing Discover / More like this / Search across sessions or after watching a movie.
- **Smallest safe fix:** Cache the downloaded compressed `.tsv.gz` atomically in `getDataDir()` (e.g. `imdb-ratings.tsv.gz`, mode `0o600`) with a 24h TTL (`mtime` check, plus optional `ETag`/`If-Modified-Since` on refresh). After the 10-minute RAM release, `refreshRatings()` reads and async-`gunzip`s the fresh disk file instead of hitting the network, and still enforces `MAX_COMPRESSED_BYTES` / `MAX_DATASET_BYTES` / header check (treating a corrupt file as a miss).
- **Windows/macOS breakage risks:** Atomic temp-file + `renameSync` on Windows can briefly contend if two refreshes race (prevented because `startRefresh()` already deduplicates via `refresh` promise); ensure temp file uses PID/unique suffix and falls back cleanly on `EPERM`/`EBUSY`. Delete/replace corrupt files cleanly on both OSes.
- **Risk:** Low.
- **Headless test:** Extend `app/tests/imdb-ratings.cjs` with a test that triggers the idle release timer and verifies a second unseen/`persist=false` lookup reads from the cached `.tsv.gz` with `fetchCount === 1`, falls back to network if the disk file is corrupt or >24h old, and respects size caps. Run `node --test tests/imdb-ratings.cjs`.

---

### 3. TV Sharing (DLNA) reads embedded subtitles one line at a time — **PARTLY**

- **Current `file:line` (`a84e0aa`):**
  - `app/src/main/dlna-proxy.ts:820-855` (`serveSubtitleTrack`), `831` (`extractMatroskaSubtitle` call — no `window`, no `AbortSignal`, no `blockCache`)
  - `app/src/main/matroska-subtitles.ts:109` (`MERGE_GAP_BYTES = 128 KiB`), `118` (`READ_CONCURRENCY = 4`), `659` (`extractMatroskaSubtitle`)
  - `app/src/main/dlna-didl.ts:97-105` (`chooseDlnaCaption`)
  - `app/src/main/dlna.ts:238` (`buildVfsPlaybackArgs()`), `496` (deletes legacy `dlna-cache`), `529` (`RCLONE_VFS_HANDLE_CACHING: "0"`)
  - `app/src/main/config.ts:55-64` (`buildVfsPlaybackArgs`: `--vfs-cache-mode off`, `--vfs-read-ahead 0`)
- **Critical corrections to Opus's report (worse in two ways, narrower in scope):**
  1. **No caching or coalescing layer exists below `dlna-proxy.ts:831`:** Opus speculated "rclone's own caching may lower this." **Disproved:** `dlna.ts` spawns its own `rclone serve dlna` with `--vfs-cache-mode off` on **both** macOS and Windows (note: `docs/development/playback.md:75` is stale in saying Windows TV Sharing still uses a VFS disk cache — `dlna.ts:496` deletes it) AND explicitly sets `RCLONE_VFS_HANDLE_CACHING: "0"`. It does NOT go through the playback proxy or `DirectDrive`. Therefore, **every single range read** on a Google Drive `crypt` remote triggers **2 sequential Drive API calls** (32-byte crypt header + encrypted block).
  2. **Sidecar `.srt` does NOT avoid this path when a default embedded text track exists:** Opus stated this only hits files with "no `.srt` beside it." **Disproved:** `chooseDlnaCaption` (`dlna-didl.ts:100-101`, confirmed by unit test and our script) returns `{ kind: "embedded", ordinal }` **ahead** of `sidecarUrls[0]` whenever an indexed embedded text track has `default && !forced` (and Matroska `FlagDefault` defaults to `true`!).
  3. **No abort on TV disconnect:** `dlna-proxy.ts:831` passes no `AbortSignal`, so if a TV times out after 15–30 s and closes the connection, extraction continues issuing all 1,500+ range reads (3,000+ Drive requests) in the background.
  4. **Why PARTLY (scope):** TV Sharing (DLNA) is strictly **opt-in and off by default**. Desktop playback (`mpv`), Web Share browser playback (paged 30 s windows in `web-share-hls.ts:1570-1585`), local files (not served by `rclone serve dlna`), MP4/M4V files, and PGS-only Blu-ray remuxes (burned in via FFmpeg) do **not** hit this path. Only cloud `.mkv`/`.webm` files with Cues-indexed embedded text tracks streamed over DLNA hit it.
- **Corrected numbers (MEASURED range/Drive request counts, independent of library size 500 vs 2,000):**
  - Uniform 1,500 lines (2 h movie) @ 2, 8, 20 Mbps: **1,500 range reads** = **3,000 Drive API calls** on crypt (`6.2 MB`, peak concurrency `4`).
  - **Bursty dialogue** (1,500 lines in 5-line conversations 1.5 s apart, 24 s cadence) @ 2, 8, 20, 60 Mbps: STILL **1,500 range reads** = **3,000 Drive API calls** (`6.2 MB`, `0` merges — 1.5 s even at 2 Mbps is 375 KiB > 128 KiB `MERGE_GAP_BYTES`).
  - Only unrealistically tight 0.4 s spacing at 2 Mbps merged (`300` reads), and that **ballooned bytes read from 6.2 MB to 121.2 MB**; at 8+ Mbps even 0.4 s spacing did not merge (`1,500` reads).
  - **INFERRED wall time** (at 4 concurrent, ~1.1 s per crypt range from `playback.md`): `375 batches × 1.1 s ≈ 413 s` (~7 minutes; ~150 s even at 0.4 s/read). Most TVs time out long before SRT delivery completes.
- **Would a user notice?** Default desktop / Web Share users: **never**. DLNA users playing cloud MKVs with embedded text subs: **severe** — subtitles effectively fail to load (multi-minute stall or TV HTTP timeout).
- **Smallest safe fix:**
  - **Do NOT** pre-extract at DLNA `Browse` time (that would fan out thousands of Drive calls per folder!).
  - Instead: (1) route DLNA subtitle range reads through `DirectDrive` / the playback proxy's `openMovieRange` (immediately cuts Drive requests in half: 3,000 -> 1,500, and ~1.1 s -> ~0.5 s per range), (2) raise extraction concurrency modestly (e.g., 8–12 with Drive 429 backoff), (3) start extraction when playback of that movie actually begins (`GET /r/...`) or when `singleMoviePath` is shared, and (4) if caching finished SRTs on disk across restarts, **encrypt them at rest** using the same key derivation as `web-share-host-cache.ts` (do not write plaintext SRTs of encrypted Drive movies to disk) and key by `(relPath, size, modTime, ordinal)`. Also consider whether a user-supplied sidecar `.srt` should take precedence over embedded text tracks in `chooseDlnaCaption`.
- **Windows/macOS breakage risks:** Same JS/rclone code on both OSes. Raising concurrency without Drive 429 handling risks hitting Google Drive rate limits and triggering playback backoff; storing unencrypted SRTs on disk would leak encrypted library content on both OSes.
- **Risk:** Medium.
- **Headless test:** Extend `app/tests/sharing-subtitles.cjs` and `app/tests/matroska-subtitles.cjs` to assert range-read counts, concurrency bounds, cache hit on second play (0 upstream reads), and cancellation/abort behavior. Run `node --test tests/matroska-subtitles.cjs tests/sharing-subtitles.cjs`.

---

### 4. Adding a local folder rewrites `local-library.json` once per file — **CONFIRMED**

- **Current `file:line` (`a84e0aa`):** `app/src/main/ipc/library.ts:542-597` (`lumex:addLocalMovies`, loop at `566-590`), `app/src/main/store.ts:729-767` (`upsertLocalLibraryItem`, linear `find` at `747`, `saveLocalLibrary()` at `754` and `765`), `app/src/main/json-file.ts:5-22` (`writeJsonAtomic` with `JSON.stringify(data, null, 2)`).
- **Crash safety, progress display, and ordering audit:**
  - **Progress display:** **None.** The loop is synchronous inside a single IPC handler with no `await` and no progress event sent to the renderer. Per-file saving makes UX strictly *worse* by freezing the entire main process for seconds.
  - **Ordering:** `upsertLocalLibraryItem` updates existing entries in place and appends new entries in `videoFiles` traversal order. A single batched `upsertLocalLibraryItems(diskPaths)` using a `Map<string, LocalLibraryItem>` keyed by `canonicalDiskKey` preserves **identical** order (including deduplication if the same path appears twice in input).
  - **Crash safety:** Local files are untouched on disk; `local-library.json` is only a path index. A single atomic write in ~33–72 ms has a ~20–125x smaller crash window than 500–2,000 writes over 0.7–9 s, and avoids leaving a half-imported folder. Even more importantly, **`writeJsonAtomic` (`json-file.ts:13-21`) silently swallows all errors**: on Windows, 500–2,000 back-to-back `fs.renameSync` calls on the same filename routinely hit Defender/Indexer `EPERM`/`EBUSY` locks and silently drop saves!
- **Corrected numbers at 500 and 2,000 files (MEASURED, including full `buildLibraryFilePayload` in the batched "after", not just Opus's stripped floor):**

| Files | Now: Add | Now: Rescan same folder | Batched e2e (incl. payloads) | Reduction |
|---|---|---|---|---|
| 500 | **691 ms**, `500` writes, `500` renames, **46.6 MB** written | **903 ms**, `500` writes, **93.0 MB** written | **33.2 ms** (27–124 ms), **1 write**, **0.19 MB** | **~21x faster** add (~27x rescan), **245–489x less I/O** |
| 2,000 | **8,840 ms**, `2,000` writes, `2,000` renames, **753.0 MB** written | **27,970 ms**, `2,000` writes, **1,504.1 MB** written | **71.5 ms** (65–83 ms), **1 write**, **0.75 MB** | **~124x faster** add (~391x rescan), **1,004–2,005x less I/O** |

- **Would a user notice?** Yes, immediately when adding or re-scanning a local folder of 500+ videos (~0.7–0.9 s freeze at 500; ~9–28 s freeze at 2,000; likely several times slower on Windows NTFS + Defender). Below ~100 files, barely noticeable.
- **Smallest safe fix:** Add `upsertLocalLibraryItems(diskPaths: string[])` in `store.ts` that builds a `Map<string, LocalLibraryItem>` of `localLibrary.files` once, updates/appends all valid files in order, and calls `saveLocalLibrary()` **once** at the end (only if at least one entry was added or changed). Keep `upsertLocalLibraryItem` delegating to it for single-file callers (`ipc/library.ts:204`, `ipc/playback.ts:215`).
- **Windows/macOS breakage risks:** Must keep `canonicalDiskKey` case-insensitive on `win32` (`resolved.toLowerCase()`) and case-sensitive on macOS so duplicate detection behaves identically. On Windows, collapsing 2,000 renames to 1 strictly *reduces* `EPERM`/`EBUSY` antivirus lock failures.
- **Risk:** Low.
- **Headless test:** Extend `app/tests/local-library.cjs` to add a folder of 100+ files and re-add it, asserting write count === 1 (via `fs.writeFileSync` spy or mtime/count check), exact ordering, duplicate handling, and unchanged stats on rescan. Run `node --test tests/local-library.cjs`.

---

### 5. Bulk movie/episode edits save everything per item — **CONFIRMED**

- **Current `file:line` (`a84e0aa`):** `app/src/main/ipc/library.ts:263-293` (`lumex:setMediaClassification`, loop at `276`), `app/src/main/store.ts:537` (`updateOverride`), `645` (`setMediaClassification`), `app/src/main/sync-engine.ts:165` (`SyncEngine.enqueue`, shifted from `161` in `a84e0aa`).
- **Durability & ordering audit:**
  - Today, every call to `setMediaClassification` calls `queueSync("/api/overrides", patch)` -> `SyncEngine.enqueue` (which synchronously `writeAtomic`s the entire `sync-outbox-*.json` AND fires `this.options.changed?.()` IPC to the renderer!) **before** mutating `overrides[cleanPath]` and calling `saveOverrides()` (`writeJsonAtomic` of `media-overrides.json`).
  - **Durability guarantee:** Every edit MUST be durably persisted in `sync-outbox-*.json` before `lumex:setMediaClassification` returns (and if outbox persistence fails or `disabledError` is set, local `overrides` must not diverge).
  - **Ordering guarantee:** Operations must reach `this.pending` in input order; `SyncEngine.exchange()` (`sync-engine.ts:214`) slices FIFO (`slice(0, 100)`) and on acknowledgement removes only `sentIds` (`sync-engine.ts:264`), so a synchronous `enqueueMany` cannot race with an in-flight HTTP exchange or reorder operations.
  - **Bonus correctness win:** Today, despite the comment at `ipc/library.ts:275` ("Validate everything first so a bad entry never leaves a half-applied bulk edit"), if disk write fails on item #50 of 500, items #1–49 are already committed! Staging all override changes first, calling `enqueueMany(ops)` once (rolling back `this.pending.length = prevLen` on persist error), and then committing `overrides` + single `saveOverrides()` makes bulk edits truly all-or-nothing.
  - **Edge case:** Duplicate paths inside `entries` must compute each subsequent item's `before` state against the staged override from the earlier entry in the same batch.
- **Corrected numbers at 25, 200, 500, and 2,000 items (MEASURED):**

| Items | Now (no sync) | Now (with sync) | Batched e2e (with sync) | Reduction (with sync) |
|---|---|---|---|---|
| 25 (1 season) | 173 ms, `25` writes, 0.06 MB | 89 ms, `50` writes, 0.19 MB, `26` `changed` cbs | ~3 ms, **2 writes** | ~30x fewer writes (not user-noticeable) |
| 200 (1 full show) | 220 ms, `200` writes, 3.75 MB | **843 ms**, `400` writes, **12.1 MB**, `201` cbs | ~6 ms, **2 writes** | **200x fewer writes** |
| 500 | 642 ms, `500` writes, 23.5 MB | **2,185 ms**, `1,000` writes, **75.6 MB**, `501` cbs | **12.0 ms**, **2 writes**, **0.21 MB**, `1` cb | **~182x faster**, **360x less I/O** |
| 2,000 (IPC cap) | 4,789 ms, `2,000` writes, 379 MB | **18,178 ms**, `4,000` writes, **1,219 MB**, `2,001` cbs | **41.5 ms**, **2 writes**, **0.85 MB**, `1` cb | **~438x faster**, **1,434x less I/O** |

- **Would a user notice?** Not for a 10–25 episode season; **yes** when reclassifying a multi-season TV show (200+ episodes: ~0.8 s) or a large multi-select (500–2,000 files: 2–18 s freeze, worse on Windows NTFS/AV).
- **Smallest safe fix:** Add `enqueueMany(ops, immediate = false)` on `SyncEngine` (`sync-engine.ts`) + `queueSyncBatch(ops)` in `sync-events.ts` + `setMediaClassifications(entries)` in `store.ts`. Stage all `(cleanPath, nextOverride, patch)` entries first; persist all shared patches in one atomic `enqueueMany` call (rolling back `this.pending` on throw); then apply staged entries to `overrides` and call `saveOverrides()` once.
- **Windows/macOS breakage risks:** Same logic on both OSes; reduces Windows antivirus rename contention from 2N -> 2. Must preserve `sync-events.ts` local-path filtering (`isSharedPath`) so `@local/` items never enter the outbox, and must preserve `disabledError` throwing when cloud sync failed to initialize (`cloud-sync.ts:384`).
- **Risk:** Medium (touches sync outbox durability path; easy to verify with unit tests).
- **Headless test:** Extend `app/tests/cloud-sync.cjs` with tests for `enqueueMany` durability, rollback on persist failure, FIFO ordering across an in-flight `exchange()`, `@local/` exclusion, duplicate paths in one batch, and write count === 2 for a 50-item bulk classification. Run `node --test tests/cloud-sync.cjs`.

---

### 6. Own edits can come back as a full library reload — **CONFIRMED**

- **Current `file:line` (`a84e0aa`):** `app/src/main/store.ts:596-640` (`applySharedState`), `server/app.py:800` (`SELECT ... FROM overrides`, no `ORDER BY`) and `868` (`SELECT ... FROM posters`, no `ORDER BY`).
- **Verification:** Confirmed on `a84e0aa`: moving a single key in `overrides` or `posters` makes `applySharedState` return `changed = true` and rewrite the JSON file, which sets `sharedDataChanged = true` (`cloud-sync.ts:342`) and triggers a full library reload + double Watchlist refresh in the renderer. Also verified `meta` (`server/app.py:828`) is **NOT** affected (`changed = false`) because `store.ts:615-626` preserves local `metaCache` key insertion order during merge.
- **Corrected numbers at 500 and 2,000 titles:** Avoids 1 full library reload + 1 JSON file rewrite + 2 Watchlist matches (~65 ms at 500, ~285 ms at 2,000 before Finding 1 fix) whenever Postgres MVCC moves an updated row's heap position. Frequency is INFERRED (depends on Postgres heap layout/VACUUM).
- **Would a user notice?** Mildly, as an occasional flicker/hitch right after toggling a favorite or editing an override.
- **Smallest safe fix:** Add `ORDER BY path` at `server/app.py:800` and `ORDER BY poster_key` at `server/app.py:868` (plus canonical key-order comparison in `applySharedState` so older servers also stop triggering false reloads).
- **Windows/macOS breakage risks:** None (pure SQL ordering / JS key comparison).
- **Risk:** Low.
- **Headless test:** Extend `app/tests/cloud-sync.cjs` (and `server/test_sync.py`) to verify `applySharedState` returns `false` when `overrides` or `posters` arrive with identical entries in different key order.

---

### 7. Discover cache is rewritten in full for each entry — **CONFIRMED**

- **Current `file:line` (`a84e0aa`):** `app/src/main/discover-cache.ts:148-162` (`persist()`), called from `restoreDiscoverList` (`188`), `writeCachedRecommendations` (`207`), `writeCachedSimilar` (`241`), and `writeCachedTmdbId` (`269`).
- **Corrected numbers (MEASURED, 40-entry first-Discover burst: 20 `tmdbId` + 20 `recommendations`):**
  - 50 cached movie pages: `40` writes, **99.3 MB** written (`2.48 MB`/write), **1,159 ms** blocked.
  - 150 cached movie pages: `40` writes, **301.7 MB** written (`7.54 MB`/write), **4,387 ms** blocked.
  - 300 cached movie pages (cap `MAX_REC_ENTRIES = 300`): `40` writes, **595.4 MB** written (`14.88 MB`/write), **4,726 ms** blocked.
  - Independent of library size (depends on how many movie pages the user has visited, up to cap 300; at 500–2,000 titles users will readily accumulate 50–300 pages over time).
- **Would a user notice?** Yes during a Discover load/refresh (1–5 s of staggered main-thread freezes) and as a 15–64 ms hiccup when opening new movie pages once the cache is large.
- **Smallest safe fix:** Debounce `persist()` by ~1,000 ms (coalescing bursts into 1 write, 40x less I/O) and export `flushDiscoverCache()` to call synchronously during `cleanupBeforeQuit()` in `app/src/main/index.ts`.
- **Windows/macOS breakage risks:** Same on both OSes; ensure `flushDiscoverCache()` runs on `session-end` (Windows) and `before-quit` (macOS/Windows), and remember `resetDiscoverCacheMemory()` (used in tests) must cancel any pending timer so tests don't leak timers across temp dirs.
- **Risk:** Low (cache only; worst case on hard crash is refetching from TMDB).
- **Headless test:** Extend `app/tests/discover-watchlist.cjs` to verify a burst of 20 writes triggers 1 disk write after debounce/flush and `resetDiscoverCacheMemory()` cancels pending timers cleanly.

---

### 8. Unrated title triggers a full synchronous `isSorted` check — **CONFIRMED (better fix available)**

- **Current `file:line` (`a84e0aa`):** `app/src/main/imdb-ratings.ts:148-161` (`isSorted`), called from `readRating` (`182`).
- **Corrected numbers (MEASURED on synthetic 1.6M-line / 30.5 MB dataset; independent of library size 500 vs 2,000):**
  - Current `isSorted` on first unrated title per decompressed `Buffer`: **511.8 ms** (Run 1) and **1,050.9 ms median (808.1–2,012.3 ms across 5 runs, Run 2)** — synchronous main-thread freeze allocating ~1.6M `Buffer.subarray` objects.
  - **Better fix than Opus's:** Opus proposed slicing `isSorted` with `setImmediate` (which still burns ~1 s of main-thread CPU and 1.6M allocations). Instead, **delete `isSorted` and `sortedDatasets` entirely** and fall back directly to `dataset.indexOf(\`\n${titleId}\t\`)` when `findLine` returns `-1`. Node's native C++ `Buffer.indexOf` scans the entire 30.5 MB buffer in **19.1 ms (Run 1) / 22.6 ms (Run 2) median** (**~25–50x faster** than `isSorted`!) and handles both sorted misses and unsorted hits identically with zero extra memory!
- **Would a user notice?** Yes: opening any unrated/unreleased movie (or obscure title absent from `title.ratings.tsv.gz`) freezes the entire app + playback proxy for 0.5–2 s once per downloaded/reloaded dataset.
- **Smallest safe fix:** In `imdb-ratings.ts:180-189`, remove `isSorted`/`sortedDatasets` and change `if (lineStart < 0 && !isSorted(dataset))` to `if (lineStart < 0)` (falling back directly to `dataset.indexOf(\`\n${titleId}\t\`)`).
- **Windows/macOS breakage risks:** None — `Buffer.indexOf` is Node core C++ on both platforms; behavior is identical for both sorted and unsorted inputs.
- **Risk:** Low.
- **Headless test:** Existing `app/tests/imdb-ratings.cjs` already tests missing and out-of-order datasets; add a regression check asserting a miss on a large synthetic buffer completes well under 100 ms. Run `node --test tests/imdb-ratings.cjs`.

---

## Bigger Wins Opus Missed

### Missed Win #1 (10x+ syscall win): Web Share `/api/library` synchronous `fs.existsSync` storm

- **Current `file:line` (`a84e0aa`):**
  - `app/src/main/web-share-host.ts:618-689` (`buildLibrary`), `631` (`findCachedPosterFile`), `637` (`resolveRichMovieMeta`), and `706,712` (`buildViewerCatalog`)
  - `app/src/main/web-share-host-posters.ts:99-112` (`findCachedPosterFile` — up to 3 `fs.existsSync` calls per movie)
  - `app/src/main/web-share-tmdb.ts:210-219` (`findCachedArtFile` — up to 3 `fs.existsSync` calls per art URL) and `228-270` (`resolveRichMovieMeta` — checks up to 5 backdrops + fallback backdrop + card-backdrop + logo = up to **24 `fs.existsSync` calls per movie** with a cached description!)
- **Why Opus missed it:** `e2e-match.cjs` left `posterCache` and `description-cache` empty, so both functions returned `null` on their first line with **0 syscalls**. Notice `web-share-tmdb.ts:224-226` explicitly skipped checking cast photos because *"checking a dozen files per movie would slow every library request"*, while doing up to 27 `fs.existsSync` calls per movie for posters, 5 backdrops, card-backdrop, and logo!
- **Measured at 500 and 2,000 titles (realistic `posterCache` for all N movies + `description-cache` at its 500-entry cap):**

| Library size | Cache state | Now (`cat.library()`) | `fs.existsSync` count | 2x `readdirSync` + `Set` lookup (all posters + art) |
|---|---|---|---|---|
| 500 titles (500 descs) | Cold disk art/poster cache | **521.9 ms wall** (142.6 ms CPU) | **13,500** syscalls | **14.5 ms** (`2` syscalls, **6,750x fewer**) |
| 500 titles (500 descs) | Fully warmed disk cache | **199.9 ms wall** (92.2 ms CPU) | **4,500** syscalls | **14.5 ms** (`2` syscalls, **2,250x fewer**) |
| 2,000 titles (500 descs) | Cold disk art/poster cache | **405.0 ms wall** (278.7 ms CPU) | **18,000** syscalls | **17.1 ms** (`2` syscalls, **9,000x fewer**) |
| 2,000 titles (500 descs) | Fully warmed disk cache | **357.6 ms wall** (253.8 ms CPU) | **6,000** syscalls | **17.1 ms** (`2` syscalls, **3,000x fewer**) |

  *(Note: `warmPosterDiskCache` caps at 200 posters/session and `warmArtDiskCache` caps at 450 art files/session, so real 500–2,000-title libraries are routinely partially cold, hitting 10,000–18,000 syscalls per `/api/library` request. Additionally, `buildLibrary` calls `resolveMovieMetadata`/`resolveDisplay`/`readCachedDescription` 3–4 times per movie.)*
- **Would a user notice?** Yes whenever Browser Access / TV app / Remote Host fetches `/api/library`: blocks the host's main thread (and any concurrent HLS / playback proxy traffic) for 200–520 ms on macOS, and **INFERRED 1–3+ seconds on Windows NTFS** where `fs.existsSync` (`GetFileAttributesExW` + Defender hooks) is much slower than APFS.
- **Smallest safe fix:** At the start of `buildLibrary` and `buildViewerCatalog`, read `web-share-posters` and `web-share-art` once with `new Set(fs.readdirSync(dir))` (handling `ENOENT` as empty `Set`) and pass those sets into `findCachedPosterFile` / `resolveRichMovieMeta` (optional parameter, keeping existing single-file behavior for `/api/poster` and `/api/art`). Also reuse the `ResolvedMovieMetadata` computed during `watchlistMatches` instead of resolving every movie 3–4 times.
- **Windows/macOS breakage risks:** Filenames in `web-share-posters` and `web-share-art` are lowercase hex SHA-256 stems + `.jpg`/`.png`/`.webp`, so `Set.has()` is case-exact on both macOS and Windows. Must handle missing cache directory (`ENOENT`) cleanly.
- **Risk:** Low.
- **Headless test:** Extend `app/tests/web-share-host.cjs` (and `tests/web-share-pages.cjs`) to verify `buildLibrary` with populated poster/art caches returns identical poster/backdrop/cardBackdrop/logo URLs while making `<= 2` directory reads and `0` per-movie `fs.existsSync` calls.

### Missed Win #2 (Situational): Synchronous `fs.statSync` storm in `getLocalLibraryItemsWithStatus` + per-file `saveMetaCache` on local probing

- **Current `file:line` (`a84e0aa`):**
  - `app/src/main/store.ts:698-727` (`getLocalLibraryItemsWithStatus`): runs `fs.statSync` synchronously on every local file, called from `ipc/library.ts:105,282`, `discover.ts:147` (every movie page open & every Watchlist check!), `ipc/app.ts:34` (`getLocalLibraryItemsWithStatus().length` stats every local file on disk just to return a count!), `up-next.ts:290`, `web-share-host.ts:289`, `playback-prefetch.ts:502`. Measured: `2,000` `statSync` calls in `getLibrary` took **818.5 ms** at 2,000 local files.
  - `app/src/main/media-probe.ts:539` (`scheduleLocalProbe`): unlike slow remote probes, local `ffprobe` completes rapidly at concurrency 5 and calls `setMetaEntry(..., persist=true)` -> `saveMetaCache()` (`JSON.stringify(metaCache, null, 2)` + atomic rename) for every single file (500–2,000 full rewrites of `media-cache.json` after adding a local folder).
- **Smallest safe fix:** Add a read-only `getLocalLibraryCount()` / `getLocalLibraryItems()` for callers that don't need live disk status (`discover.ts`, `ipc/app.ts`, `ipc/library.ts:282`), and debounce `saveMetaCache()` during probe bursts (flushing on quit).
- **Risk:** Low.

---

## Check of Rejected Hypotheses (Startup, Time to First Frame, Seeking)

Audited `app/src/main/index.ts`, `windows-private-paths.ts`, `player.ts`, `native-mac-player.ts`, `windows-player.ts`, `rclone/direct-drive.ts`, `rclone/prefetch.ts`, `rclone/proxy.ts`, `rclone/stream-server.ts`, `playback-range-cache.ts`, and `matroska.ts`. **Opus's dismissals here are sound:**

- **Startup:** `index.ts` immediately shows `startup.html`, runs Windows ACL checks in parallel off-thread (`protectWindowsStartupPaths`), loads compact JSON caches (`loadAllCaches()`), and defers Windows player prewarm (5 s), shader warmup (12 s), and host cache fill (15 s). No 10x win unless a user has thousands of local files hitting `getLocalLibraryItemsWithStatus` during initial `getLibrary`.
- **Time to first frame & seeking:** Already heavily optimized — prewarmed sandboxed players on macOS and Windows, stable loopback proxy port, 64 MiB prefetch + continuation parking, `DirectDrive` 1-request jump bypass (`xsalsa20poly1305` decrypts 32 MiB in ~146 ms interleaved with network I/O, nowhere near a 10x bottleneck), `WeakMap`-cached Matroska Cues binary search, `skip-join.h`, subtitle slot retention, and Windows shader warmup. Remaining latency is dominated by Google Drive network RTT (2–3x headroom at most, not 10x).
- **Matroska upload indexer / `getLibrary` (Drive-only) / polling timers:** Confirmed bounded and linear; no 10x win.

---

## Recommended Ship Order

1. **Finding 1 (`recommendations.ts` explicit batch index + remove duplicate `app.js:270` reload trigger):** Affects every movie page open, every library load, Watchlist, Discover, and Web Share; very low risk, high frequency, clean pure code.
2. **Missed Win #1 (Web Share `/api/library` 2x `readdirSync` `Set` lookup):** Eliminates 4,500–18,000 synchronous `fs.existsSync` syscalls per Browser/TV/Remote-Host library load; tiny, low-risk diff with huge Windows NTFS payoff.
3. **Finding 4 (`upsertLocalLibraryItems` single-write batch):** 100x+ speedup and 1,000x less disk I/O when adding/re-scanning local folders; eliminates Windows Defender rename-storm risk; low risk.
4. **Finding 8 (delete `isSorted`, fall back directly to C++ `Buffer.indexOf`):** ~10-line deletion that removes a 0.5–2 s main-thread freeze on unrated IMDb lookups; near-zero risk.
5. **Finding 7 (debounce `discover-cache.ts` `persist()` + quit flush) & Finding 6 (`ORDER BY` on `overrides`/`posters` + order-independent diff):** Small, low-risk fixes that cut hundreds of MB of redundant sync JSON writes and spurious library reloads.
6. **Finding 5 (`SyncEngine.enqueueMany` + batched `setMediaClassifications`):** High payoff for large multi-season show/bulk edits, medium risk (sync outbox durability path — ship with thorough `cloud-sync.cjs` tests).
7. **Finding 3 (DLNA embedded subtitles via `DirectDrive` / abort / encrypted SRT cache) & Finding 2 (IMDb `.tsv.gz` 24h disk cache):** Ship last — Finding 3 is opt-in DLNA with rate-limit/encryption design considerations, and Finding 2 only affects unseen/`browseOnly` titles >10 min apart and needs an IMDb terms check.
