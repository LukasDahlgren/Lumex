# Lumex Performance Hunt — Desktop Renderer, Web Share (Host & Browser Client), and Samsung TV (Tizen 3.0)

**Date:** 2026-12-25  
**Worktree commit:** `c2365f7` (`../../../../`)  
**Scope:** `app/src/renderer/`, `app/src/web-share/`, `app/src/main/web-share-*.ts` (and direct helpers), `tv/tizen/`  
**Method:** Static hot-path mapping -> headless microbenchmarks & load-independent counters (syscalls, DOM queries, `getBoundingClientRect()` calls, `Date.parse()` / `Array.includes()` counts, HTTP request & byte counts) against synthetic libraries of **N = 500, 2,000, and 10,000** titles + local ffmpeg MKV fixture -> disproof checks against git history, tests, and cache caps.  
**Main checkout uncommitted overlap (29 files checked via `git -C the main checkout diff --stat`):** Findings touching any of the 6 overlapping files (`app/src/main/web-share-host.ts`, `app/src/main/web-share-track-memory.ts`, `app/src/main/web-share-viewer.ts`, `app/src/main/web-share.ts`, `app/src/web-share/assets/player.js`, `tv/tizen/js/player.js`) are tagged **`recheck after commit`**.

---

## Executive Verdict: Is There a 10x+ Runtime Win?

**Yes — multiple genuine, measured 10x+ wins exist across the client stack**, and they compound on real user paths (not synthetic edge cases):

1. **Web Share `GET /api/library` (Host + Wire):** **10x–4,000x+ host CPU/latency reduction** (63–818 ms + 12,300–40,800 sync `fs.existsSync` syscalls per request -> <0.2 ms cached / ~15–25 ms uncached rebuild) AND **8.5x–14.2x wire payload reduction** (995 KB–3.85 MB uncompressed JSON -> 70–453 KB gzip/brotli, or 0 B with `ETag`/`304`).
2. **Desktop Renderer Search & Sort:** **23x–62x JS speedup per keystroke** (3.26–158.7 ms -> 0.14–2.57 ms) by replacing un-debounced per-keystroke `Object.values(movieFolders).filter(f => f.paths.includes(m.path))` + `localeCompare` options with a precomputed search index + cached `Intl.Collator` (and **10x–100x+ total frame-time win** once paired with debouncing/virtualization).
3. **`home-shelves.js` (runs in BOTH Desktop Home & Web Share Host `/api/library`):** **~10x–38x algorithmic win** — currently executes **663,828 `Date.parse()` calls**, **~48.95 million `Array.includes()` element comparisons**, and **~45,000 `new Set()` allocations** at N=10,000 (181.9 ms uninstrumented median; 23.6 ms at N=2,000) just to display 77 movies.
4. **Samsung TV 2017 Tizen 3.0 `nav.js` Grid Boundary Navigation + Image Lazy-Load Fallback:** **42x–833x reduction in `getBoundingClientRect()` layout reads** (504–10,004 synchronous BCR calls per D-pad Up/Down across `#moviesGrid` boundary -> <=12 calls), plus eliminating `2×N` BCR scans per D-pad step in Chromium 47's `loadVisibleImages()` and a duplicate `visibilitychange` listener that fires **2×** full library reloads on every TV wake.
5. **Desktop Renderer Keyboard Navigation & 1 Hz Playback Polling:** **50x–1,000x+ reduction** on `ArrowDown`/`Up`/`Left`/`Right` (stops invalidating `LumexShows` — up to 134 ms — and rebuilding N cards just to toggle `.selected` on 2 elements) and **250x–5,000x reduction** in playback-time DOM queries (**2,501–50,001 DOM queries/sec** -> <=10/sec).
6. **Web Share Browser Play Startup & Asset Delivery:** Reusing the standby `/player` iframe (already built for iPhone) eliminates **20 uncompressed `no-store` HTTP requests = 1.84 MB** on every non-iPhone Play click (**100% asset reload elimination**); subsetting `Inter.ttf` (856 KB -> ~40 KB WOFF2) + static gzip/brotli cuts initial `/app` asset transfer **~8x–10x** (1.15 MiB -> ~120–150 KB).

---

## Ranked Findings (by User-Visible Gain)

---

### Finding #1 — Web Share `GET /api/library`: Main-Thread Syscall Storm (12k–41k `fs.existsSync`), O(W×N) Watchlist Scan, Zero Response Caching, and Uncompressed Multi-MB JSON *(recheck after commit)*

- **Locations:**
  - `app/src/main/web-share-host.ts:466-479` (`watchlistMatches`), `575-583` (`buildSharedHomeShelves`), `617-665` (`buildLibrary` calling `sharedEntries(true)` and per-movie disk checks) — **`recheck after commit`**
  - `app/src/main/recommendations.ts:396-430, 811-835` (`findMatchingLibraryMovie`, `matchWatchlistWithLibrary` O(W×N) loop with `normalizeCompactTitle()` inside inner scan)
  - `app/src/main/web-share-host-posters.ts:98-107` (`findCachedPosterFile`: 3 `fs.existsSync` + SHA-256 per movie)
  - `app/src/main/web-share-tmdb.ts:199-215` (`findCachedArtFile`: up to 24 `fs.existsSync` + 7 SHA-256 per movie with cached description)
  - `app/src/renderer/home-shelves.js:138-360` (`buildHomeShelves` called synchronously inside `buildLibrary()`)
  - `app/src/main/web-share-viewer.ts` (`projectBrowserLibrary` full deep clone/sanitize per request) — **`recheck after commit`**
  - `app/src/main/web-share-http.ts:154` & `app/src/main/web-share-viewer-server.ts:242` (no `ETag`/`304`, no gzip/brotli compression anywhere in host, `gateway/src/gateway.mjs`, or `deploy/windows/web-share/caddy/lumex-boundary.caddy`)
- **What the user waits on:**
  - Every Web Share browser open, Samsung TV app open, tab return (`visibilitychange`), player close, and SSE `library` event calls `GET /api/library`.
  - While the host runs `buildLibrary()`, the **Electron main process event loop is blocked synchronously**, stalling HLS segment scheduling, local playback range proxy, and desktop IPC, while the browser/TV waits on both the host stall and an uncompressed 1–3.85 MB JSON download (over WAN/4G or TV Wi-Fi).

#### MEASURED Evidence
Benchmark script: `benchmarks/bench-web-share-library.mjs`  
Isolated speedup proof: `benchmarks/bench-opt-shelves-and-watchlist.mjs`

Reproduction commands:
```bash
node benchmarks/bench-web-share-library.mjs
node benchmarks/bench-opt-shelves-and-watchlist.mjs
```

7-run medians (min–max) on macOS Apple Silicon NVMe, respecting `description-cache.ts:10` cap (`descCap = 500`, watchlist `W = 100` with 50 matched / 50 unowned):

| Library Size (N) | `fs.existsSync` Syscalls / Req | Total Main-Thread Stall (median [min–max]) | Breakdown (medians): Watchlist / Disk+Hash / Shelves / Project / JSON | Opt Disk (`readdirSync`+Set) | Payload Raw -> Gzip / Brotli-4 |
|---:|---:|---:|---|---:|---:|
| **500** | **12,300** | **63.3 ms** [59.6–102.9] | 17.8 / 36.2 / 3.9 / 3.7 / 1.6 ms | **4.0 ms (9.1x)** | **994.9 KB** -> 83.7 KB (**11.9x**) / 70.2 KB (**14.2x**) |
| **2,000** | **16,800** | **142.5 ms** [137.6–179.2] | 65.3 / 48.2 / 20.9 / 6.5 / 2.5 ms | **5.1 ms (9.5x)** | **1,445.6 KB** -> 144.9 KB (**10.0x**) / 124.0 KB (**11.7x**) |
| **10,000** | **40,800** | **817.8 ms** [723.7–1,497.7] | 343.6 / 246.8 / 197.7 / 23.8 / 8.6 ms | **14.8 ms (16.7x)** | **3,849.0 KB** -> 452.6 KB (**8.5x**) / 403.3 KB (**9.5x**) |

Isolated `matchWatchlistWithLibrary` O(W×N) vs indexed O(W+N) (9-run medians):
- **N=500:** W=20: 3.25 ms -> 0.21 ms (**15.6x**); W=100: 15.55 ms -> 0.23 ms (**66.3x**)
- **N=2,000:** W=20: 12.45 ms -> 0.81 ms (**15.4x**); W=100: 61.77 ms -> 0.79 ms (**78.6x**)
- **N=10,000:** W=20: 60.82 ms -> 4.08 ms (**14.9x**); W=100: 302.51 ms -> 3.94 ms (**76.9x**)

#### INFERRED Impact
- On **Windows (NTFS + Windows Defender real-time AV)**, synchronous `fs.existsSync` (`stat`) is typically 5–20x slower than macOS APFS; 16,800–40,800 sync `stat` calls can stall the Windows Electron main process for **1–4+ seconds** per `/api/library` request.
- Over a remote 10 Mbps cellular/hotel link, transmitting 3.85 MB uncompressed takes **~3.1 s** of wire transfer alone vs **~0.36 s** gzipped (or **0 ms** on `304 Not Modified`).
- On a 2017 Samsung TV (Tizen 3.0), parsing a 3.85 MB JSON payload on every wake/return adds hundreds of ms of GC + JSON parse pause on top of the host stall.

- **Expected Gain:**
  - Repeat `/api/library` calls (tab focus, player close, TV wake, multiple clients): **>300x–4,000x host CPU reduction** (63–818 ms -> <0.2 ms) and **100% body elimination** via `ETag`/`304 Not Modified`.
  - Cold/invalidated build: **10x–30x faster** (818 ms -> ~25–40 ms at N=10,000) via `readdirSync` Set + indexed watchlist + fixed `home-shelves.js` + single metadata pass.
  - Wire bytes on cold/changed fetch: **8.5x–14.2x smaller** with gzip/brotli (where security permits; see Risk).
- **Proposed Smallest Fix:**
  1. Cache the projected + serialized `/api/library` `Buffer` + strong `ETag` (hash of payload) in `web-share-host.ts` / `web-share-viewer-server.ts`, invalidated when library/progress/favorites/watchlist/posters mutate (`notifyCloudChange` / library sync / poster write). Return `304 Not Modified` when `If-None-Match` matches (`gateway/src/gateway.mjs:33-36` already forwards `If-None-Match` and `ETag`!).
  2. Replace per-movie `findCachedPosterFile`/`findCachedArtFile` `fs.existsSync` calls inside `buildLibrary` with an in-memory `Set<string>` populated by one `fs.readdirSync` per cache dir (updated on cache write/evict).
  3. Index `owned` by `path`, `tmdbId`, and `normalizeCompactTitle(title)` once inside `matchWatchlistWithLibrary` (`recommendations.ts:811`).
  4. Compress responses (`Accept-Encoding: br, gzip`) on LAN/TV and static assets (evaluate BREACH threat model before compressing authenticated WAN JSON — see Risk).
- **Risk:** **Low** for in-memory library caching + `ETag`/`304` + `readdirSync` Set + watchlist indexing. **Medium** for HTTP compression on authenticated WAN JSON through `gateway.mjs` (must check BREACH oracle risk if attacker-controlled strings ever coexist with secrets in the same response; note `/api/library` contains no CSRF/session tokens, and `Cache-Control: no-store` must be preserved for `gateway/test/gateway.test.mjs:53,162` — `ETag` + `Cache-Control: private, no-cache` or in-memory client `If-None-Match` in `api.js` keeps disk caches empty while still getting `304`!).
- **Platform Differences:** Worst on **Windows host** (NTFS `stat` overhead) and **remote WAN / Tizen 3.0 TV clients** (uncompressed multi-MB payload + slow JSON parse).
- **Confidence:** **High** (100% measured with real compiled modules + exact syscall and byte counts).

---

### Finding #2 — Desktop Renderer Search & Sort: Un-debounced O(N × F × P) Folder Scan + `localeCompare` Options + Full Unvirtualized DOM Rebuild per Keystroke

- **Locations:**
  - `app/src/renderer/app.js:910-917` (inside `allMovies.filter()` on every render/keystroke: `Object.values(movieFolders).filter(f => f.paths.includes(m.path))` + allocates concatenated lowercase haystack string + `q.split(/\s+/)`)
  - `app/src/renderer/app.js:940` (`localeCompare(..., undefined, { sensitivity: "base", numeric: true })` recreated inside `.sort()` comparator — also at `app.js:1800` and `shows.js:44`)
  - `app/src/renderer/app.js:2667` (`searchInput.addEventListener("input", ...)` calls `renderMovies()` synchronously on every keystroke with zero debounce)
- **What the user waits on:**
  - Every single character typed into the desktop Search box stalls the UI thread while filtering all N movies, running `O(N × F × P)` folder membership checks, sorting with uncached `localeCompare`, calling `LumexShows.invalidate()`, and rebuilding up to N unvirtualized card DOM nodes via `innerHTML`.

#### MEASURED Evidence
Benchmark script: `benchmarks/bench-desktop-renderer.mjs`

Reproduction command:
```bash
node benchmarks/bench-desktop-renderer.mjs
```

9-run medians (min–max), 20 user folders (`~N/20` paths per folder), searching `"movie"` (JS filter + sort ONLY, excluding DOM `innerHTML` rebuild):

| Library Size (N) | Current Search+Sort / Keystroke | Pre-indexed Haystack + `Intl.Collator` | Measured Speedup (JS only) | Isolated `localeCompare` -> `Intl.Collator` |
|---:|---:|---:|---:|---:|
| **500** | **3.26 ms** [2.97–4.15] | **0.14 ms** [0.12–0.33] | **23.3x** | 1.54 -> 0.15 ms (**10.3x**) |
| **2,000** | **16.21 ms** [14.65–34.05] | **0.60 ms** [0.52–0.72] | **27.0x** | 5.60 -> 0.50 ms (**11.2x**) |
| **10,000** | **158.69 ms** [152.78–432.71] | **2.57 ms** [2.45–6.68] | **61.7x** | 28.25 -> 2.84 ms (**9.9x**) |

#### INFERRED Impact
- Typing a 10-character query (e.g., `"interstellar"`) triggers 10 consecutive un-debounced passes: at N=2,000–10,000, the first 1–2 characters match thousands of titles, causing **160 ms–1,500+ ms** of cumulative JS + Chromium layout/paint freeze (DOM rebuild of thousands of unvirtualized cards adds 50–300+ ms per keystroke on top of the 159 ms JS cost).

- **Expected Gain:** **23x–62x** JS filter/sort speedup on every search/filter change; **>100x** reduction in total typing work when combined with a 120 ms debounce and result cap/virtualization.
- **Proposed Smallest Fix:**
  1. Hoist a single module-level `const titleCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true })` and reuse `titleCollator.compare(a, b)` across `app.js` and `shows.js`.
  2. Build a `Map<path, string>` of folder names once when `movieFolders` changes, and precompute `m._searchHaystack` once when movies/meta/folders load (and tokenize `q` once outside `.filter()`).
  3. Debounce `searchInput` `input` events by ~120 ms (keeping instant clear on empty string) and add `content-visibility: auto; contain-intrinsic-size: 180px 300px` (or windowed rendering) on `.movie-card` grids.
- **Risk:** **Low** — purely local renderer state; invalidate `m._searchHaystack` on metadata/override/folder edits.
- **Platform Differences:** Identical algorithmic win on Windows and macOS; Windows Chromium/Electron machines with slower single-core CPUs see even larger wall-time drops.
- **Confidence:** **High** (directly measured against exact `app.js` filter & sort logic).

---

### Finding #3 — `home-shelves.js`: 663,828 `Date.parse()` Calls + 49M `Array.includes()` Comparisons + 45k `Set` Allocations to Build 7 Shelves (77 Items)

- **Locations:**
  - `app/src/renderer/home-shelves.js:138-146` (`groupBy`: `if (!group.items.includes(m)) group.items.push(m)` — O(G²) per genre/director/decade!)
  - `app/src/renderer/home-shelves.js:158-193` (`spotlightOptions`: eagerly groups and full-sorts ALL directors, ALL genres, ALL decades, epics, and premium even though at most 1 spotlight theme of 18 items is used!)
  - `app/src/renderer/home-shelves.js:218-231` (`similarity`: allocates 2 brand-new `new Set()` from `seed` on EVERY candidate movie — up to 45,000 Set allocations for 3 seeds!)
  - `app/src/renderer/home-shelves.js:235-239, 286-325` (`byRatingThenAdded` & 5 other `.sort()` comparators call `timeMs()` -> `Date.parse()` O(N log N) times; `shelfCandidates` computes EVERY shelf even if hidden in user settings!)
- **What the user waits on:**
  - Runs on **Desktop Electron Home view** (`app.js:1815` via `home-shelves-ui.js`) AND on **Electron main process inside every Web Share `GET /api/library`** (`web-share-host.ts:575`).

#### MEASURED Evidence
Benchmark scripts:
- `benchmarks/bench-desktop-renderer.mjs`
- `benchmarks/bench-shelves-ops.mjs`
- `benchmarks/bench-opt-shelves-and-watchlist.mjs`

Reproduction commands:
```bash
node benchmarks/bench-shelves-ops.mjs
node benchmarks/bench-opt-shelves-and-watchlist.mjs
```

Real `home-shelves.js` `buildHomeShelves()` measurements (returning 7 shelves / 69–77 displayed movies):

| Library Size (N) | Uninstrumented Wall Time (median [min–max]) | `Date.parse()` Calls (exact) | `Array.includes()` Calls (exact) | Max `includes()` Element Comparisons |
|---:|---:|---:|---:|---:|
| **500** | **4.71 ms** [3.86–6.72] | **8,924** | **1,883** | ~121,660 |
| **2,000** | **23.57 ms** [22.38–24.72] | **76,220** | **7,508** | ~1,955,861 |
| **10,000** | **181.87 ms** [175.61–530.65] | **663,828** | **37,508** | **~48,954,655** |

Notice superlinear scaling: 20× N (500 -> 10,000) causes **38.6×** wall time, **74.4×** `Date.parse()` calls, and **402×** `includes()` element comparisons!  
Isolated fix benchmarks at N=10,000:
- Pre-parsing `modTime` timestamps once (`N` parses instead of 663,828): **38.4x faster** sort (15.27 ms -> 0.40 ms).
- `Set` per group instead of `group.items.includes(m)`: **5.3x faster** `groupBy` (16.25 ms -> 3.05 ms).

- **Expected Gain:** **10x–25x faster** `buildHomeShelves()` (181.9 ms -> ~7–15 ms at N=10,000; 23.6 ms -> ~1.5–2 ms at N=2,000), benefiting both Desktop Home and Web Share Host.
- **Proposed Smallest Fix:**
  1. Precompute `addedMs` and `playedMs` once per movie in a single O(N) pass at the start of `buildHomeShelves()` (`Map` or local array) — cuts `Date.parse()` from 663,828 to <=2N.
  2. Use a `seen: Set` inside `groupBy()` instead of `group.items.includes(m)`.
  3. Hoist `seedDirectors` and `seedGenres` `Set` creation out of `similarity(seed, candidate)` so it runs 3 times instead of 22,500+ times.
  4. Skip computing hidden shelves, and lazily sort `spotlightOptions` only when that option is actually tried (only sort the picked theme/option, or top-K).
- **Risk:** **Low** — pure deterministic JS function with unit test coverage; output order stays byte-for-byte identical.
- **Platform Differences:** Affects both macOS and Windows (Desktop UI + Web Share host).
- **Confidence:** **High** (directly measured on real `app/src/renderer/home-shelves.js`).

---

### Finding #4 — Samsung TV (2017 Tizen 3.0 / Chromium 47): `nav.js` Grid Boundary `getBoundingClientRect()` Storm (504–10,004 Calls/Keypress) + `loadVisibleImages()` 2×N Layout Thrash + Duplicate `visibilitychange` Double-Reload

- **Locations:**
  - `tv/tizen/js/nav.js:316-365` (`search()`: `#moviesGrid` `.poster-grid` is not a `[data-row]`, so all N cards fall into `loose[]` and `consider()` calls `visibleRect()` -> `getBoundingClientRect()` on EVERY card whenever focus enters or leaves the grid!)
  - `tv/tizen/js/app.js:180-239` (`loadVisibleImages()`: Chromium 47 has no `IntersectionObserver`, so `onReveal` calls `loadVisibleImages()` immediately AND schedules `lazyTimer` 250 ms later, iterating every unloaded `img[data-src]` with `getBoundingClientRect()` up to `2 × N` times per D-pad step; also renders all N cards in `#moviesGrid` unvirtualized)
  - `tv/tizen/js/app.js:2337-2358` (copy-pasted duplicate `document.addEventListener("visibilitychange", ...)` calling `refreshSyncedLibrary()` twice on every TV wake/resume)
- **What the user waits on:**
  - Pressing **Up** from the top row of the Movies grid to reach the sort bar/tabs, or pressing **Down** from the sort bar into the Movies grid, triggers N+4 synchronous `getBoundingClientRect()` layout reads on a slow 2017 dual/quad-core TV CPU running Chromium 47.
  - Every D-pad movement in the Movies grid triggers 2 full scans of unloaded `img[data-src]` elements.
  - Every TV app resume fires **2 concurrent `GET /api/library` downloads and 2 full DOM rebuilds**.

#### MEASURED Evidence
Benchmark script: `benchmarks/bench-tizen-and-web-client.mjs`

Reproduction command:
```bash
node benchmarks/bench-tizen-and-web-client.mjs
```

Real `tv/tizen/js/nav.js` executed against exact `#home` + `#viewMovies` + `#moviesGrid` DOM structure (9-run medians; JS-only time in M-series Node without Chromium layout engine):

| Grid Size (N) | `move("right")` / `move("down")` Inside Grid | `move("up")` From Row 0 of Grid (`BCR` Calls) | `move("down")` From Sort Bar -> Grid (`BCR` Calls) | JS Overhead Alone (M-series Node) | `loadVisibleImages()` Worst-Case `BCR` Calls / Step (Chromium 47) |
|---:|---:|---:|---:|---:|---:|
| **500** | **0** BCR | **504** BCR | **502** BCR | 0.48–0.58 ms | up to **1,000** BCR |
| **2,000** | **0** BCR | **2,004** BCR | **2,002** BCR | 1.44–1.62 ms | up to **4,000** BCR |
| **10,000** | **0** BCR | **10,004** BCR | **10,002** BCR | 16.5–22.7 ms (max 73.9 ms) | up to **20,000** BCR |

#### INFERRED Impact
- On a **2017 Samsung Tizen 3.0 TV (Chromium 47)** where single-core JS is ~15–30× slower than Apple Silicon AND each `getBoundingClientRect()` crosses the Blink C++ layout binding across 2,000–10,000 `.card` nodes, 2,004–10,004 BCR calls on a single D-pad press translate to a **~0.5–3+ second UI freeze** every time the user enters or leaves the Movies grid.
- Note from git log (`tv/tizen/js/nav.js` already implements `byRow` bounding-box pruning + `gridStep`/`gridSideStep` + `translate3d` tracks specifically for Tizen 3.0 perf): `.poster-grid` was simply missed by `search()`'s row-pruning optimization!

- **Expected Gain:**
  - `nav.js` `search()` grid entry/exit: **42x–833x fewer `getBoundingClientRect()` calls** (504–10,004 -> <=12).
  - `loadVisibleImages()` on Chromium 47: **10x–100x fewer BCR calls** per D-pad move by indexing visible row range via `pane.lumexScrollY` + card row height (or only scanning the visible slice of `grid.children` instead of all `img[data-src]`).
  - Removing duplicate `visibilitychange` listener: exact **2.0x** reduction in wake-time network/JSON/DOM work.
- **Proposed Smallest Fix:**
  1. In `tv/tizen/js/nav.js:search()`, group `.poster-grid` children under their grid container (just like `[data-row]`): measure the grid container box once, prune with `bound()`, and when entering from above/below only pass the first row (`grid.children[0..cols-1]`) or last visible row to `consider()` — never all N cards. When moving `up` from inside `.poster-grid`, skip the current grid's own cards completely!
  2. In `tv/tizen/js/app.js:loadVisibleImages()`, for `.poster-grid` use the known scroll offset (`pane.lumexScrollY`) and row geometry (`gridCols`) to load only cards in `[firstVisibleRow - 1 .. lastVisibleRow + 2]` (O(cols) = ~24 elements instead of O(N)), and don't double-fire both immediately AND 250 ms later when scrolling has already settled (`onReveal` only fires after settle!).
  3. Delete the duplicate `document.addEventListener("visibilitychange", ...)` block at `tv/tizen/js/app.js:2349-2357`.
- **Risk:** **Low** — `nav.js` already has `gridCols()` and `lumexScrollY`; the duplicate listener is an unambiguous copy-paste bug.
- **Platform Differences:** Exclusively affects **Samsung Tizen TV** (especially 2017 Tizen 3.0 / Chromium 47 without `IntersectionObserver`).
- **Confidence:** **High** for BCR counts and duplicate listener (directly executed/verified); **Medium-High** for exact millisecond freeze on 2017 TV hardware (inferred since hardware cannot be contacted).

---

### Finding #5 — Web Share Browser Client: Cold `/player` Iframe Re-fetches 20 Uncompressed `no-store` Assets (1.84 MB) on Every Non-iPhone Play Click + 856 KB Uncompressed `Inter.ttf` *(recheck after commit)*

- **Locations:**
  - `app/src/web-share/app-ui/app.js:1418-1535` (`openEmbeddedPlayer()` creates a fresh `<iframe src="/player?movieId=...">` on every non-iPhone Play click; `prepareStandbyPlayer()` ALREADY exists at line 1528 for iPhone!)
  - `app/src/web-share/assets/player.js:3805-3845` (fresh player iframe sequentially runs `getSession()` -> `getMovieInfo()` even though parent `app.js` already cached `movieInfo` -> `getStreamToken()` with `primeStart` skipped for browser sessions at line 3832 -> `master.m3u8` -> `index.m3u8` -> `init.mp4`) — **`recheck after commit`**
  - `app/src/main/web-share-viewer-server.ts:185-210` (serves all `/assets/*` with `Cache-Control: no-store`, no `ETag`/`304`, and no gzip/brotli)
  - `app/src/web-share/assets/fonts/Inter.ttf` (**856.0 KB** full uncompressed TTF loaded on BOTH `/app` and `/player`)
- **What the user waits on:**
  - **Initial `/app` load:** downloads 13 uncompressed `no-store` files = **1,173.6 KB (1.15 MiB)** (`Inter.ttf` alone is 73% of the bundle!).
  - **Every Play click (desktop/Android/iPad browsers):** tears down and recreates a cold `/player` iframe, re-downloading **20 uncompressed files = 1,838.0 KB (1.79 MiB)** (including `Inter.ttf` 856 KB, `hls.min.js` 610 KB, `player.js` 138 KB), re-parsing ~850 KB of JS, and running a 5-step serial API waterfall before the first video frame can even begin buffering.

#### MEASURED Evidence
Benchmark script: `benchmarks/bench-tizen-and-web-client.mjs`

Reproduction command:
```bash
node benchmarks/bench-tizen-and-web-client.mjs
```

Exact file counts and sizes served with `Cache-Control: no-store` and `Content-Encoding: identity`:

| Flow | Files Fetched | Raw Bytes | Gzip-6 Bytes (Ratio) | Brotli-5 Bytes (Ratio) | Top Contributors (Raw) |
|---|---:|---:|---:|---:|---|
| **Browser Home `/app` cold/reload** | **13** | **1,173.6 KB (1.15 MiB)** | 535.2 KB (2.19x) | 491.0 KB (2.39x) | `Inter.ttf` 856.0 KB, `app.js` 81.9 KB, `app.css` 59.4 KB, `view.js` 42.4 KB, `detail-preload.js` 41.6 KB |
| **Browser `/player` EVERY Play click (non-iPhone)** | **20** | **1,838.0 KB (1.79 MiB)** | 740.0 KB (2.48x) | 680.4 KB (2.70x) | `Inter.ttf` 856.0 KB, `hls.min.js` 610.1 KB, `player.js` 138.1 KB, `detail-preload.js` 41.6 KB, `segment-prefetch.js` 38.5 KB |

*Note on security rationale (disproof check):* `gateway/src/gateway.mjs:55` deliberately enforces `Cache-Control: no-store` (asserted in `gateway/test/gateway.test.mjs:53,162`) so shared/public browsers do not retain private movie data on disk. **However**, `prepareStandbyPlayer()` keeps the player purely in tab RAM (vanishes when tab closes), `gateway.mjs:33-36` explicitly forwards `ETag`/`If-None-Match`, and static public code/fonts (`hls.min.js`, `Inter.woff2`, JS/CSS) contain zero user data.

#### INFERRED Impact
- On a remote 10 Mbps / 60 ms RTT connection, re-fetching 20 uncompressed files (1.84 MB) across nested ES module waterfalls (`player.html` -> `player.js` -> 14 imported modules + `hls.min.js` + `Inter.ttf`) adds **~1.5–2.5 seconds** of dead time on every Play click before `getStreamToken()` even starts!
- Replacing full `Inter.ttf` (856 KB raw / 408 KB br) with a Latin-subsetted variable `Inter.woff2` (~35–60 KB) + brotli/gzip on static JS/CSS drops `/app` initial asset bytes from **1,174 KB** to **~125–150 KB (~8–9.5x smaller)** and cold `/player` from **1,838 KB** to **~310–340 KB (~5.5–6x smaller)**.

- **Expected Gain:**
  - Standby `/player` iframe reuse for all browsers + passing cached `movieInfo` from parent `app.js` via `postMessage`: **100% elimination of 20 HTTP asset requests (1.84 MB -> 0 B)** and **1 fewer API RTT (`getMovieInfo`)** on every Play click -> **~1–2.5 s faster time-to-first-frame** on remote connections.
  - Latin WOFF2 font subset + static gzip/brotli: **~8x–9.5x smaller** initial `/app` asset payload.
- **Proposed Smallest Fix:**
  1. Enable the existing `prepareStandbyPlayer()` iframe reuse path in `app/src/web-share/app-ui/app.js` for all browsers (not only iPhone), warming it on idle or detail-page open, and pass the parent's cached `movieInfo` in the `load` message so `player.js` skips the redundant `GET /api/movies/:id/info` RTT.
  2. Convert `Inter.ttf` (856 KB) to a Latin-extended variable `Inter.woff2` (~40–60 KB) — also cuts `tv/tizen` widget size by ~800 KB if WOFF2/WOFF1 is used.
  3. Enable gzip/brotli compression for static `/assets/*` and `/app-ui/*` in `web-share-viewer-server.ts` (precompressed in memory at startup for zero per-request CPU) and emit `ETag` on static assets.
- **Risk:** **Low-Medium** — standby iframe reuse is already tested in production on iPhone; must verify `player.js` cleanly resets MSE/hls.js state across consecutive movies on desktop Chrome/Firefox/Safari, and keep `Cache-Control: no-store` on private endpoints to satisfy `gateway.test.mjs`.
- **Platform Differences:** Biggest win on **desktop/Android/iPad remote WAN browsers** (iPhone already uses `prepareStandbyPlayer()`, though iPhone still benefits from WOFF2 + gzip/brotli on initial `/app` and first standby load).
- **Confidence:** **High** for byte/request counts (exact file sizes measured); **Medium-High** for WAN startup savings (inferred from standard RTT/bandwidth math).

---

### Finding #6 — Desktop Renderer Keyboard Navigation (`ArrowDown`/`Up`/`Left`/`Right`): Rebuilds All Shows (`LumexShows.invalidate()`) + All N Cards Just to Move `.selected` on 2 Elements

- **Locations:**
  - `app/src/renderer/app.js:2852-2869` (`keydown` handler increments/decrements `selectedIdx` and calls `renderMovies()`!)
  - `app/src/renderer/app.js:1742` (`renderMovies()` unconditionally calls `LumexShows.invalidate()`, discarding the cached show grouping even though `allMovies` did not change!)
  - `app/src/renderer/shows.js:73-115` (`buildShows()` re-groups every episode and re-sorts every show's episodes with `localeCompare(..., { numeric: true, sensitivity: "base" })`)
- **What the user waits on:**
  - Holding or tapping an arrow key to move selection in the desktop movie grid triggers a full `renderMovies()` cycle on every single key repeat (~30 Hz when held!): invalidates and rebuilds all TV shows, re-filters and re-sorts all N movies, generates N card HTML strings, runs `commitMarkup()` regex over N cards, and walks/patches the DOM — just to remove `.selected` from 1 card and add `.selected` to 1 card.

#### MEASURED Evidence
Benchmark scripts:
- `benchmarks/bench-tizen-and-web-client.mjs` (Benchmark 3C)
- `benchmarks/bench-desktop-renderer.mjs`

Reproduction commands:
```bash
node benchmarks/bench-tizen-and-web-client.mjs
node benchmarks/bench-desktop-renderer.mjs
```

Per single `ArrowDown` keypress (9-run medians; JS work only, excluding Chromium DOM parse/reconciliation):

| Library Size (N) | `LumexShows.invalidate()` + `buildShows()` (60% episodes) | Re-sort (`localeCompare`) | N-Card HTML Gen + `commitMarkup` Regex | Combined JS / Keypress (vs 2-node class toggle <0.1 ms) |
|---:|---:|---:|---:|---:|
| **500** | **1.42 ms** [1.00–14.36] | 1.54 ms | 0.26 ms | **~3.2 ms** (**>30x** excess) |
| **2,000** | **21.46 ms** [19.16–24.34] | 5.60 ms | 1.31 ms | **~28.4 ms** (**>280x** excess; drops below 60 fps) |
| **10,000** | **134.12 ms** [120.19–221.71] | 28.25 ms | 7.55 ms | **~170.0 ms** (**>1,700x** excess; ~5 fps while holding arrow key!) |

- **Expected Gain:** **30x–1,700x+ speedup** on keyboard navigation (170 ms -> <0.1 ms per keypress at N=10,000; 28 ms -> <0.1 ms at N=2,000).
- **Proposed Smallest Fix:**
  1. In `app.js:2852-2869`, replace `renderMovies()` with a 6-line `updateSelectedCard(prevIdx, nextIdx)` helper that removes `.selected` from `$("movieList").querySelector(".selected")` and adds `.selected` to `[data-idx="${selectedIdx}"]` + `scrollIntoView({ block: "nearest" })`.
  2. Only call `LumexShows.invalidate()` when `allMovies`, `playbackProgress`, or `movieOverrides` actually mutate — never on pure UI/view/selection renders!
- **Risk:** **Low** — tiny, isolated UI change.
- **Platform Differences:** Affects macOS and Windows desktop Electron equally.
- **Confidence:** **High** (directly measured on real `shows.js` and `app.js` code).

---

### Finding #7 — Desktop Renderer `updatePlaybackIndicators()`: 1 Hz Full-DOM Query Storm (2,501–50,001 DOM Queries/Sec) While Watching a Movie

- **Locations:**
  - `app/src/renderer/app/playback.js:133-156` (`updatePlaybackIndicators()` queries every `.movie-card[data-path], .movie-row[data-path]` in the DOM and executes 5 nested `querySelector`/`querySelectorAll` calls + `activePlayback.slice().reverse().find(...)` per card)
  - `app/src/renderer/app/playback.js:337` (called every **1,000 ms** on `refreshPlayback()` poll while any movie is playing)
- **What the user waits on:**
  - Continuous background Electron renderer CPU drain every second during movie playback (on laptops/battery and while Electron shares CPU/GPU with mpv/libmpv video decoding).

#### MEASURED Evidence
Benchmark script: `benchmarks/bench-desktop-renderer.mjs`

Load-independent exact DOM query count (`1 + 5 × N` per 1,000 ms tick):
- **N=500:** **2,501 DOM queries/sec** + 500 array clone/reverse scans/sec
- **N=2,000:** **10,001 DOM queries/sec** + 2,000 array clone/reverse scans/sec
- **N=10,000:** **50,001 DOM queries/sec** + 10,000 array clone/reverse scans/sec
- With tracking of currently active cards (`Map<path, Element[]>` or querying only the 1–2 previously/currently playing `[data-path="..."]` elements): **<=10 DOM queries/sec** (**250x–5,000x reduction**).

- **Expected Gain:** **250x–5,000x fewer DOM queries/sec** during playback; eliminates periodic renderer jank/battery burn while watching movies.
- **Proposed Smallest Fix:** Build `const byPath = new Map()` over `activePlayback` (typically 0–2 entries), track a `Set<Element>` of cards currently carrying `.is-playing`, and only update previously-active cards plus `querySelectorAll(\`[data-path="${CSS.escape(path)}"]\`)` for active paths (or early-return when the active session set & position status haven't changed).
- **Risk:** **Low** — tiny localized change in `app/src/renderer/app/playback.js`.
- **Platform Differences:** Affects macOS and Windows desktop Electron equally (most noticeable on battery-powered laptops or when video decode competes for CPU).
- **Confidence:** **High** (exact call count directly verified from `playback.js:133-156`).

---

### Finding #8 — Web Share Browser Client (`app-ui/app.js` & `view.js`): Un-debounced Full DOM Wipe (`replaceChildren`) + Repeated `byId()` Map Rebuilds + Unvirtualized All-Movies Grids

- **Locations:**
  - `app/src/web-share/app-ui/app.js:741, 1096, 1200, 1802, 1972, 1982` (`byId()` constructs a brand-new `new Map(state.items.map(...))` on every call — ~10+ rebuilds per render cycle!)
  - `app/src/web-share/app-ui/app.js` (`renderHome()` / `renderLibrary()` calls `container.replaceChildren(...nodes)` nuking and recreating all N poster cards on every un-debounced search keystroke, favorite/watchlist toggle, tab focus, and player close)
  - `app/src/web-share/app-ui/view.js` (`sortByTitle` uses `localeCompare` without cached `Intl.Collator`; builds all N card DOM trees eagerly with no virtualization or `content-visibility: auto`)
- **What the user waits on:**
  - Mobile/tablet/desktop browser users typing in Search, toggling Favorite/Watchlist, or closing the player experience a visible stutter as the entire N-card DOM (6N nodes = 12,000–60,000 DOM nodes) is destroyed and recreated, re-triggering image layout/decode across the page.

#### MEASURED Evidence
Benchmark script: `benchmarks/bench-tizen-and-web-client.mjs`

| Library Size (N) | `view.js` `sortByTitle` (median) | `view.js` `searchItems` (median) | 10× `byId()` Map Rebuilds / Render | Card DOM Nodes Destroyed & Recreated per Toggle/Keystroke |
|---:|---:|---:|---:|---:|
| **500** | 1.15 ms | 0.23 ms | 0.20 ms | **~3,000 nodes** |
| **2,000** | 4.37 ms | 0.90 ms | 0.64 ms | **~12,000 nodes** |
| **10,000** | 21.11 ms | 2.86 ms | 4.27 ms | **~60,000 nodes** |

- **Expected Gain:** **10x+ faster** Favorite/Watchlist toggle and search responsiveness at N>=2,000 (patching toggled state in place instead of recreating 12,000–60,000 DOM nodes, plus debouncing search and caching `state.byId` + `Intl.Collator` + adding CSS `content-visibility: auto`).
- **Proposed Smallest Fix:**
  1. Cache `state.byId` Map once whenever `state.items` is replaced.
  2. Hoist `new Intl.Collator(undefined, { sensitivity: "base", numeric: true })` in `view.js`.
  3. Debounce search input (~120 ms), add `content-visibility: auto` on `.poster-card` / grid rows, and update Favorite/Watchlist button states in place instead of calling `renderHome()`/`replaceChildren()`.
- **Risk:** **Low**.
- **Platform Differences:** Most noticeable on **mobile Safari/Chrome** (slower DOM allocation & GC) and large libraries (N>=2,000).
- **Confidence:** **High** for JS & DOM node counts (measured); **Medium** for mobile layout/paint ms (inferred).

---

### Finding #9 — Web Share HLS Cold MKV Inspection: Redundant 16-Byte Cues Header Probe Adds an Extra Sequential Cloud Drive RTT

- **Locations:**
  - `app/src/main/web-share-hls-matroska.ts:199-203` (`readMatroskaLayout`: calls `at(cuesOffset, 16)` to read the EBML size, then immediately calls `at(cuesOffset, cuesSize)` from the exact same `cuesOffset`!)
  - `app/src/main/matroska-subtitles.ts:363-366` (`readMatroskaSubtitleIndex`: identical 2-step `at(cuesOffset, 16)` -> `at(cuesOffset, cuesSize)` read)
- **What the user waits on:**
  - On a cold MKV movie (when the opt-in Host Cache is off or hasn't cached this movie yet, and Cues are at the end of the file — true for nearly all mkvmerge/ffmpeg MKVs), opening the detail page or pressing Play waits on **3 sequential Google Drive HTTPS range RTTs** instead of **2** (1 MiB head -> 16-byte Cues header -> full Cues body).

#### MEASURED Evidence
Benchmark script: `benchmarks/bench-web-share-hls.mjs`

Reproduction command:
```bash
node benchmarks/bench-web-share-hls.mjs
```

Exact remote range requests recorded on a local 3.88 MiB H.264+AAC+SRT MKV fixture (`ffmpeg` muxed):
```text
1. readMatroskaLayout() range reads: 3 sequential reads
   range [0..1048575]       (1048576 bytes)  <- 1 MiB head
   range [4072329..4072344] (16 bytes)       <- wasted full Drive RTT for 16 bytes!
   range [4072329..4073121] (793 bytes)      <- full Cues starting at same offset!

2. readMatroskaSubtitleIndex() (standalone): identical 3 sequential reads
   (Note: inside WebShareHls.movieInfo(), ranges[] at web-share-hls.ts:548-559 shares the
    head & Cues body ranges once fetched, so only 1 extra 16-byte RTT is incurred per movieInfo.)
```

#### INFERRED Impact
- Each sequential Google Drive HTTPS range request via rclone adds ~300–900 ms RTT on cold connections; eliminating the 16-byte probe saves **~300–900 ms** on every cold MKV movie open/play (not a 10x win, ~1.33x fewer sequential RTTs, very high value per line of code).

- **Expected Gain:** **3 -> 2 sequential Drive RTTs** (~300–900 ms faster cold MKV inspection/play startup when host cache misses).
- **Proposed Smallest Fix:** Read `const probeLen = Math.min(size - cuesOffset, 256 * 1024)` (256 KiB, or to EOF if smaller) in one call at `cuesOffset`. For >95% of movies (Cues are typically 30–200 KiB), the entire Cues element arrives in that single read; only if `cuesEnd > cuesOffset + probeLen` fetch the remaining suffix `[cuesOffset + probeLen .. cuesEnd - 1]` and concatenate. Apply to both `web-share-hls-matroska.ts:199` and `matroska-subtitles.ts:363`.
- **Risk:** **Low** — strictly bounded by `size - cuesOffset` and `MAX_CUES_BYTES`; zero behavior change.
- **Platform Differences:** Affects Windows and macOS hosts equally on remote Drive MKVs.
- **Confidence:** **High** (exact byte ranges verified on real compiled `readMatroskaLayout` & `readMatroskaSubtitleIndex`).

---

### Finding #10 — Secondary Verified Issues (<10x Individually, Worth Fixing in Passing)

1. **Interleaved Layout Read/Write Thrash in `syncHomeRowScrollButtons()`**
   - `app/src/renderer/app.js:1473-1486` and `app/src/web-share/app-ui/app.js:1164-1174`: scrolling a single home shelf queries ALL `.home-row` strips and interleaves layout reads (`scrollWidth`, `clientWidth`, `scrollLeft`) with DOM writes (`nav.hidden`, `btn.disabled`) inside a loop — forcing N consecutive synchronous layout recalculations per scroll event.
   - **Fix:** Update only the scrolled row (or batch all reads before all writes). **Risk:** Low.
2. **Samsung TV Detail Page `moreLikeThis()` & Search Haystack Rebuilds**
   - `tv/tizen/js/app.js`: `moreLikeThis(m)` scans all N movies with nested `.indexOf()` over genres/cast on every detail open, and `searchHaystack(m)` rebuilds lowercased strings for all N movies on every search keystroke. Precomputing search strings once on library load and using a genre/cast index or Set keeps Tizen 3.0 detail opens and search snappy at N>=2,000. **Risk:** Low.

---

## Rejected Hypotheses (Tested & Disproved)

| Hypothesis | Why Rejected (Evidence) |
|---|---|
| **`BlockSlicer._transform` O(K²) `Buffer.concat` during bounded HLS remux** (`web-share-hls-matroska.ts:278`) | **Measured in Benchmark 4:** On 19.4 MiB of Matroska clusters with `endTicks` set, 64 KB chunks took **14.37 ms** (~1.35 GB/s) and 16 KB chunks took **14.60 ms** (~1.33 GB/s) vs 2.27 ms passthrough. Complete EBML elements are sliced out immediately, so carry buffer never grows quadratically. |
| **Duplicate 1 MiB head + Cues range reads between `readMatroskaLayout` and `readMatroskaSubtitleIndex` in `WebShareHls.movieInfo()`** | **Disproved by code inspection (`web-share-hls.ts:548-559`):** `movieInfo()` wraps `readRange` in a per-inspection `ranges[]` cache (`MAX_INSPECTION_RANGE_BYTES = 25 MiB`) shared across `probe`, `layout`, and `subtitleIndex`. Only the 16-byte Cues header probe itself causes an extra RTT (Finding #9). |
| **`Cache-Control: no-store` on Web Share APIs is an accidental bug** | **Disproved (`gateway/src/gateway.mjs:55`, `gateway/test/gateway.test.mjs:53,162`):** Deliberate security design to avoid leaking private library/session state into shared browser disk caches. Fixes must preserve `no-store` on private responses and use standby iframe reuse, `ETag`/in-memory conditional requests, and static-asset optimization instead. |
| **`GET /api/library` runs ~27 `fs.existsSync` calls on ALL 10,000 movies (270,000 syscalls)** | **Refined (`description-cache.ts:10`):** `MAX_ENTRIES = 500` caps cached TMDB descriptions at 500 movies, so only up to 500 movies run the 24-syscall `findCachedArtFile` loop; the remaining `N - 500` still run 3 `fs.existsSync` calls each in `findCachedPosterFile`. Measured exact totals: **12,300** (N=500), **16,800** (N=2,000), **40,800** (N=10,000) — still a major win, just accurately bounded. |
| **Samsung TV `nav.js` D-pad navigation inside `#moviesGrid` does O(N) layout reads on every step** | **Disproved in Benchmark 3A:** `gridSideStep()` and `gridStep()` already compute neighbor indices in O(1) with **0 `getBoundingClientRect()` calls**. The storm (504–10,004 BCR calls) happens specifically when *entering or leaving* `#moviesGrid` via `search()` (Finding #4). |
| **`sharing-page.js` and `storage-page.js` background polling / unbounded list leaks** | **Disproved by code inspection:** `sharing-page.js` clears its 1s poll timer when hidden and caps rendered rows (`LIST_CAP = 4`); `storage-page.js` never polls and paginates rows (`STORAGE_ROW_STEP = 300`). |

---

## What Could Not Be Measured (Hard Limits & Environment)

1. **Real Chromium/Electron layout, paint, and image decode wall-times** (hard limit: no app/browser/player windows opened): DOM mutation counts, `getBoundingClientRect()` counts, and JS filter/sort/HTML-gen times were measured directly, while Blink layout/paint/GPU decode ms on Electron (Windows/macOS), mobile Safari, and 2017 Tizen 3.0 Chromium 47 are clearly marked **INFERRED**.
2. **Real 2017 Samsung Tizen 3.0 TV CPU & RAM limits** (hard limit: never contact the Samsung TV): BCR counts and duplicate listeners were measured/verified directly on real `tv/tizen/js/nav.js` and `app.js`, while exact TV millisecond latencies and OOM thresholds at N=2,000–10,000 are inferred.
3. **Real Windows NTFS + Windows Defender `fs.existsSync` latency** (machine is macOS Apple Silicon): exact `fs.existsSync` syscall counts (12,300–40,800) are OS-independent and measured; Windows NTFS millisecond multiplier is inferred.
4. **Live Google Drive RTT & WAN TLS/HTTP2 waterfall timing** (hard limit: never contact real cloud drives or deployed server): exact range read counts/offsets and uncompressed/compressed wire bytes were measured locally; WAN wall-clock savings are inferred from standard RTT/bandwidth math.
5. **Other agents' concurrent CPU load on this machine:** All wall-clock benchmarks were repeated (7–9 runs) with medians and min–max spreads reported, and every headline finding is anchored in load-independent metrics (syscalls, `getBoundingClientRect()` counts, `Date.parse()`/`includes()` counts, DOM query counts, HTTP request counts, and exact byte sizes).

---

## Benchmark Scripts Created (All Under Report Directory; Repo Untouched)

- `benchmarks/bench-web-share-library.mjs`
- `benchmarks/bench-desktop-renderer.mjs`
- `benchmarks/bench-tizen-and-web-client.mjs`
- `benchmarks/bench-web-share-hls.mjs`
- `benchmarks/bench-opt-shelves-and-watchlist.mjs`
- `benchmarks/bench-shelves-ops.mjs`
