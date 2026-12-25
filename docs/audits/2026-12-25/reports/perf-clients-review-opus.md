# Review of the client performance audit (perf-clients-gemini.md)

Checked at a84e0aa (the audit was written at c2365f7). All line numbers below are for a84e0aa. No source was changed.

## Short answer

- The audit finds real inefficiencies, but its multipliers describe isolated JavaScript steps. Measured end to end, no finding gives a 10x improvement a person would notice at 500 or 2,000 titles.
- It ranks the two best fixes too low or not at all:
  1. **Desktop: going back to Home** costs 75 ms at 500 titles and 256 ms at 2,000. Half of that is one function that alternates layout reads and writes. The audit has it as a side note in #10.
  2. **Remote browser: nothing is cached or compressed.** Posters are downloaded again on every page load, and the player code on every Play. The audit covers the player code but not the posters.
- Three proposed fixes should not ship as written: #1 (cached payload), #5 (standby player for every browser) and #6 (class toggle without updating the render record).

| # | Finding | Verdict | Noticeable at 500 / 2,000? |
|---|---|---|---|
| 1 | `/api/library` build | **PARTLY** | No / barely. Compression helps remote users |
| 2 | Desktop search | **PARTLY** | No / first letter only |
| 3 | home-shelves.js | **REJECTED as a win** | No / no (desktop already caches it) |
| 4 | TV | **PARTLY** | Double reload: yes. Grid scan: small. Lazy images: rejected |
| 5 | `/player` assets | **PARTLY** | Yes remotely, at any library size. Standby fix rejected |
| 6 | Desktop arrow keys | **PARTLY** | No / yes when holding a key |
| 7 | Playback indicators | **REJECTED as a win** | No / no (under 1% CPU) |
| 8 | Web client rebuilds | **PARTLY** | Back to Home: slow computers / yes |
| 9 | Matroska Cues probe | **CONFIRMED** | Up to about 1 s on a cold remote MKV (inferred) |
| 10 | Secondary items | **Scroll buttons CONFIRMED, promote to first. TV search REJECTED** | Slow computers / yes |

## How I measured

- Host: the real compiled `buildLibrary` with an isolated data folder and a fixed clock.
- Desktop, web and TV clients: the real pages in windowless `chrome-headless-shell` with stub data on loopback.
- **Limits:** that browser is Chromium 156, not Electron's version or the TV's Chromium 47. CPU throttling stands in for slow machines and is not a TV measurement. Nothing was measured on Windows, on the TV or against Drive.
- The machine was busy (load 6 to 57), so I trust counts first, then minimum times. Libraries were synthetic.
- I ran none of the audit's scripts. I read three of them in full (web share library, Tizen/web client, desktop renderer).
- I ran no repo test suite. The fixes were tried only as scratch copies, so each still needs the suites named below.
- Scripts are in `perf-clients-review-opus-bench/` next to this file.

---

## 1. `GET /api/library` — PARTLY

**Where:** `app/src/main/web-share-host.ts:467` (watchlistMatches), `:576` (shelves), `:618-694` (buildLibrary); `web-share-host-posters.ts:107`; `web-share-tmdb.ts:216`; `web-share-http.ts:149` (sendJson).

**MEASURED** (30 watchlist items unless noted)

| Titles | existsSync calls | Build, minimum | With three cheap fixes | JSON raw / gzip |
|---|---|---|---|---|
| 500, art cached | 4,500 | 45-90 ms | 40-52 ms | 1,113 / 102 KB |
| 2,000, art cached | 6,000 | 123-209 ms | 68-116 ms | 1,486 / 159 KB |
| 2,000, 100 watchlist items | 6,000 | 154 ms | 75-84 ms | |
| 2,000, no art cached | 18,000 | 135 ms | 60-66 ms | |

- The audit's 12,300 and 16,800 calls match a library with little cached art. With art cached it is 4,500 and 6,000.
- Its claimed 15-25 ms rebuild is not reachable with these fixes. The gain is about 2x.
- It missed a large cost: `detectEpisode` runs about 5 times per movie, 20-25% of the profile.

**How often it runs:** on page load, when a browser tab returns, when the player closes, after a transfer completes (paired devices only), and on TV start, wake and reconnect. It is not polled. Desktop remote hosts treat it as stale after 30 s.

**Cached?** No, every call rebuilds everything.

**Does it block playback?** It blocks the main process for the build time. mpv and HLS both hold seconds of buffer, so I do not expect a visible stall (INFERRED). It may be slower on Windows (INFERRED).

**Would an ETag or cached payload go stale or leak?**
- An ETag hashed from the finished, per-session response cannot go stale or leak. It saves bytes only, because the build still runs.
- A cached payload can do both. At least ten inputs change it (progress, watchlist, metadata, art still arriving, ratings, HLS results, restrictions, shelf settings, hourly Spotlight and more), and the history and no-history catalogs must stay separate. **Do not ship it** for a cost of 0.05-0.2 s.

**Smallest safe fix:**
1. Compress at Caddy (see A2 below). This is what a remote user notices: about 1.2 s down to 0.1 s of transfer at 10 Mbps (INFERRED from sizes).
2. Optional: index the watchlist match, remember `resolveEpisode` per path within one build, and list each art folder once. Output was byte-identical in my run.

**Could break:** the watchlist index must keep the same id/title/year fallback order. **Risk:** low. **Verify:** compare old and new JSON at a fixed clock, then `npm run test:sharing`.

## 2. Desktop search — PARTLY

**Where:** `app/src/renderer/app.js:878-941` (folder scan `:918`, sort `:939`), `:1565` (commitLibraryList), `:1726` (renderMovies).

**MEASURED** (keypress to frame)

| | 500 | 2,000 |
|---|---|---|
| First letter, matches everything | 27-66 ms | 112-293 ms |
| Second letter | about 16 ms | about 51 ms |
| Later letters | 14-18 ms | 16-25 ms |
| First letter, 4x slower CPU | 373 ms | not measured |

The ranges are two separate runs, the higher one under heavier load.

- Typing drops frames on the first broad letter, not on every key.
- Building and laying out the cards is the larger cost. The audit's own JavaScript portion was 16 ms at 2,000.
- A shared `Intl.Collator` cut the first letter from 112 to 87 ms at 2,000 (A/B, minimum of 3 rounds).

**Smallest safe fix:** one shared `Intl.Collator(undefined, { sensitivity: "base", numeric: true })` at `:939` and `:1795`. Skip the precomputed search text: it adds state that can go stale for little gain.

**Could break:** nothing expected, since it uses the same options. **Risk:** very low. **Verify:** compare sort order on a mixed title list, `npm run test:local`, `ab.mjs`.

## 3. home-shelves.js — REJECTED as a win

**Where:** `app/src/renderer/home-shelves.js:139, 159, 222, 239, 275`; memo at `:437`, used in `home-shelves-ui.js:12`.

- The desktop app already reuses results. It recomputes only when the library fingerprint, the hour, the settings or the excluded movies change. The audit benchmarked the uncached function.
- **MEASURED:** a normal Home render pays about 5-7 ms at 2,000 for the fingerprint. The host does not use the memo and pays about 4 ms at 500 and 17 ms at 2,000 per library build.
- Not noticeable. No fix needed. Parsing dates once per build would be harmless but gains nothing visible. **Risk of leaving it:** none. **Verify if touched:** `npm run test:shelves`.

## 4. TV — PARTLY

**Where:** `tv/tizen/js/app.js:2337-2344` and `:2349-2356` (duplicate listeners), `:191-230` (loadVisibleImages), `:1475` (refreshSyncedLibrary); `tv/tizen/js/nav.js:316` (search).

**MEASURED** (real TV app, IntersectionObserver removed)

| | 500 | 2,000 |
|---|---|---|
| Library downloads / Home rebuilds per wake | **2 / 2** | **2 / 2** |
| Entering the grid: position reads | 509 | 2,009 |
| Same, 1x / 15x slower CPU | 6 / 48 ms | 5 / 62 ms |
| Moving Down inside the grid: nav reads / image reads | 0 / 16 | 0 / 16 |
| Opening the Movies tab, 15x slower | 225 ms | 447 ms |

- **Duplicate listeners: CONFIRMED.** The bodies are identical and both arrived in f684aad. Every wake downloads and rebuilds the library twice.
- **Grid scan: CONFIRMED by count, impact overstated.** It happens only on entering or leaving the grid, and I see about 50-60 ms rather than 0.5-3 s.
- **loadVisibleImages: REJECTED.** Loaded images drop out of the query and the loop stops below the screen. It reads at most 16 images per step, not thousands.
- **IntersectionObserver:** correct that it is missing. Tizen 3.0 uses Chromium 47 and the API arrived in Chrome 51.

**Smallest safe fix:** delete the second `addEventListener` block at `:2349-2356`. Keep the `applyReducedMotion` call after `restoreSettings`, because restored settings can differ. The first listener is safe early: `refreshSyncedLibrary` returns while `state.library` is empty.

**Could break:** nothing expected. **Risk:** very low. **Verify:** add a one-wake, one-request assertion and run `npm run test:tv`. `tv.mjs` counts it too. Leave the grid scan unless the owner sees lag on the TV.

## 5. `/player` assets — PARTLY

**Where:** `app/src/web-share/app-ui/app.js:1418` (openEmbeddedPlayer), `:1528` (prepareStandbyPlayer), `:1542` (startStandbyPlayer); `gateway/src/gateway.mjs:33-37, 55`; `web-share-viewer-server.ts:183`; `web-share.ts:779`.

**MEASURED** (independent of library size)

| | Files re-sent on second Play | KB | Play click to movie request, 10 Mbps / 60 ms |
|---|---|---|---|
| Today (`no-store`) | 18 of 18 | 372 | 722 ms |
| `no-cache` without an ETag (paired LAN browsers) | 18 of 18 | 372 | not measured |
| `no-cache` + ETag | 1 of 18 | 16 | 534 ms |
| `no-store` + gzip | 18 of 18 | 106 | 577 ms |

- The table excludes hls.js (625 KB, 625 KB again on each Play outside Safari by reading the loader, INFERRED), because my stub stopped at the movie request. With it a Play is about 1 MB. The audit's 1.84 MB also counts the font.
- **The font is overstated.** `Inter.ttf` (877 KB) was never requested on macOS, where the system font comes first. Windows and Android would fetch it (INFERRED). `font-display: swap` means it never blocks text.
- **The "cold 5-step waterfall" is overstated.** The page already hands the player its movie and its preloaded segments.

**Was it deliberate?**
- **iPhone-only standby: yes.** It exists for iOS sound-on autoplay (code comments, commit 49df832, and a test in `web-share-app-ui.cjs`).
- **`no-store`: yes as a blanket rule.** It is documented at `gateway/README.md:94` and `LOGIN-GATEWAY.md:27` and came in with the public hardening commit bcd673b. I found no reason given for static code files specifically. Tests assert it for `/login` and `/api/library`, not for `/assets/*`.

**Do not enable standby for every browser.** `startStandbyPlayer` never requests fullscreen, and that path throws away the segments already preloaded on the movie page. It could make Play slower on desktop.

**Smallest safe fix:** compression at Caddy (A2), then validators for `/assets/*` only (A3).

**Could break:** see A2 and A3. **Risk:** low / low-medium. **Verify:** `player-assets.mjs`, `npm run test:sharing`.

## 6. Desktop arrow keys — PARTLY

**Where:** `app/src/renderer/app.js:2852-2872`.

**MEASURED:** per press on Home, 16-35 ms at 500 (195 ms on a 4x slower CPU) and 56-125 ms at 2,000. The cards are not all rebuilt in the DOM: `commitLibraryList` already replaces only the changed ones. The largest JavaScript cost is sorting, not rebuilding shows (about 3 ms in my data; the audit used 60% episodes).

- Noticeable at 2,000 when holding a key, borderline at 500.
- The shared collator from #2 took 2,000 titles from **56 to 27 ms** (A/B, minimum). At 500 the change was within noise.

**The audit's class toggle is unsafe as written.** `libraryCommit` would still hold the old markup, so a later render can leave a stale `.selected` card. It would also skip the context-menu close.

**Smallest safe fix:** the collator. Stop there unless it still feels slow. **Risk:** very low. **Verify:** `npm run test:local`, `ab.mjs`.

## 7. Playback indicators — REJECTED as a win

**Where:** `app/src/renderer/app/playback.js:133-172`.

**MEASURED:** the query counts are right (about 2,960 per second at 500, 10,640 at 2,000). They cost about 5-8 ms per second at 2,000, under 1% of one core, and about 1% at 500 on a 4x slower CPU. Polling stops when the window is hidden, and the function returns early when nothing is playing.

Not noticeable. No fix. Remembering live cards would add a way for a stale "Now Playing" mark to stick.

## 8. Web client rebuilds — PARTLY

**Where:** `app/src/web-share/app-ui/app.js:737` (byId), `:950` (renderHome), `:1132` (syncRowArrows), `:1694` (setQuery, no debounce); `view.js:127` (sortByTitle).

**MEASURED** (minimum / median ms)

| | 500 | 500, 4x slower | 2,000 |
|---|---|---|---|
| First search letter | 29 / 30 | 179 / 218 | 142 / 156 |
| Second letter | 17 / 19 | 121 / 136 | 76 / 91 |
| Back to Home | 61 / 70 | 468 / 557 | 277 / 319 |
| Back to Home, arrows batched | 49 / 60 | 324 / 333 | 183 / 254 |

- The full rebuild is real. It is fine at 500 on a normal computer and visible at 2,000 or on a slow phone.
- `byId()` is not worth touching.
- `syncRowArrows` has the same read/write problem as the desktop, and the audit did not list it here.

**Smallest safe fix:** batch `syncRowArrows` (A1), then a shared collator in `view.js:128`. Avoid a debounce: it adds delay to every letter to hide one slow one.

**Risk:** very low. **Verify:** `web-client.mjs` with and without `FIX=1`, `npm run test:sharing`.

## 9. Matroska Cues probe — CONFIRMED

**Where:** `app/src/main/web-share-hls-matroska.ts:209-213`; `matroska-subtitles.ts:371-374`; shared ranges at `web-share-hls.ts:543-566`.

- **From the code:** a cold remote MKV reads 16 bytes of the index, waits, then reads the whole index from the same place. That is one avoidable request in sequence. The shared range cache already stops the subtitle reader from repeating it.
- **INFERRED:** `docs/development/playback.md:89` puts rclone's two-step range open at about 1.1 s, so this could save up to about 1 s. I did not measure Drive. It often runs in the background on the movie page and is skipped when a stored result exists, so many plays gain nothing.
- Independent of library size.

**Smallest safe fix:** read `min(256 KiB, bytes to end of file)` once, parse the header from it, and fetch only what is missing. Use the same helper in both files so they still share the range.

**Could break:** keep the too-large, truncated and wrong-ID checks, and do not require the full 256 KiB near the end of a file. **Risk:** low. **Verify:** count reads in the matroska and HLS suites for indexes under 256 KiB, over it and at end of file; `npm run test:stream` and `npm run test:sharing`.

## 10. Secondary items

- **Scroll buttons (`app/src/renderer/app.js:1452-1466`): CONFIRMED, and the best desktop fix.** See A1.
- **TV similar titles and search: REJECTED.** Search already waits 200 ms and shows at most 120 cards.

---

# What the audit missed or under-ranked

## A1. Layout thrash when Home is drawn

`syncHomeRowScrollButtons` reads a shelf's width, hides or shows its buttons, then reads the next shelf, so the browser lays out the whole page once per shelf. The web client's `syncRowArrows` does the same. Both also run on every shelf scroll event.

**MEASURED, returning to Home on the desktop** (minimum / median, 3 rounds)

| | 500 | 2,000 |
|---|---|---|
| Today | 75 / 79 ms | 256 / 283 ms |
| Reads batched before writes | 34 / 35 ms | 123 / 136 ms |
| Plus shared collator | 28 / 31 ms | **86 / 92 ms** |

Earlier, busier runs gave 194 ms at 500 and 646 ms at 2,000 before any change.

- **Fix:** in one pass read `scrollWidth`, `clientWidth` and `scrollLeft` for all shelves, then write in a second pass.
- **Could break:** a button state if showing the nav changed a shelf's width; compare the final states. **Risk:** very low.
- **Verify:** compare `hidden` and `disabled` for every shelf before and after, `npm run test:local`, `npm run test:sharing`, `ab.mjs`. `test:folders-ui` opens a window, so it is the owner's to run.

## A2. No compression on remote access

- **MEASURED:** nothing is compressed today. Library JSON shrinks 1,113 to 102 KB at 500 and 1,486 to 159 KB at 2,000. Home's code went from 591 to 345 KB and appeared in 541 instead of 795 ms at 10 Mbps / 60 ms.
- **Where:** Caddy, `deploy/windows/web-share/caddy/lumex-boundary.caddy`. **Not in the host:** the gateway forwards neither `Accept-Encoding` nor `Content-Encoding` (`gateway.mjs:33-37`), so compressed host responses would arrive broken.
- **Fix:** `encode zstd gzip`, limited to `/`, `/player`, `/api/library` and `/assets/*`, and to JSON, text and font types.
- **MEASURED on a loopback Caddy 2.11.9 with a stub backend:** library JSON and scripts were compressed, a 206 media range was untouched, `/api/session` was left alone, and ETag revalidation still returned 304. I did not run the project's real Caddyfile.
- **Could break:** media or subtitles if the matcher were widened. Keep `/api/session` and `/login` out, because they carry CSRF tokens. **Risk:** low, but it needs a deployment.
- **Verify:** extend `deploy/windows/web-share/validation/validate-offline.mjs`.

## A3. Code files cannot be revalidated

- **Fix:** send an ETag and `no-cache` for `/assets/*`, answer `If-None-Match` with 304, and let the gateway pass that header for asset routes only. Paired LAN browsers already get `no-cache`, but without an ETag it saves nothing.
- **Gain (MEASURED):** 722 to 534 ms before the movie request on a second Play, and 356 KB less. hls.js would add to that.
- **Could break:** the documented "every response is no-store" rule; update `gateway/README.md:94` and add a test that `/api/*`, pages and streams keep `no-store`. The host should compute the tag from content, so an update is never masked. **Risk:** low-medium.
- **Verify:** gateway tests, `player-assets.mjs`.

## A4. Remote posters are downloaded again on every page load (needs a decision)

- **MEASURED** at 500 titles: Home requests 77 posters. A reload requests all 77 again under `no-store`, and 0 under the `private, max-age=3600` that LAN browsers already get (`web-share.ts:842`). Moving around within the same page does not re-request them.
- At roughly 25-35 KB each that is about 2 MB per load, likely more than all the code (size INFERRED). Only posters near the screen load, so 2,000 titles should be similar (INFERRED).
- **The trade-off:** caching leaves poster images on the viewer's disk after sign-out, which matters on a shared computer. `no-store` is the documented policy, so this is the owner's choice. `private, no-cache` with an ETag has the same trace on disk but checks the session every time.
- **Risk:** low technically, privacy decision first.

## A5. Optional: `content-visibility: auto` on poster cards

First letter at 2,000 went from 293 to 197 ms and Home from 646 to 387 ms, in single noisy runs taken before A1. Remeasure after A1, and check scrolling and `scrollIntoView` first. **Risk:** medium.

---

# Order I would ship

1. **A1:** batch reads and writes in both shelf-button functions.
2. **#4:** delete the duplicate TV wake listener.
3. **#2/#6/#8:** one shared collator for title sorting.
4. **A2:** Caddy compression.
5. **#9:** read the Matroska index once.
6. **A3:** ETags for `/assets/*`.
7. **A4:** poster caching, if the owner accepts the trade-off.
8. **#1, optional:** the three cheap host fixes.

**Do not ship:** a cached library payload (#1), standby for every browser (#5), the class toggle as written (#6), live-card tracking (#7), shelf rewrites (#3), a search debounce (#8).
