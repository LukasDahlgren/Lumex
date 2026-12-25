# Lumex performance hunt: main process, shared and native

Commit `c2365f7`, macOS, Node 26. Report only: no source files were changed, no app window opened, no cloud drive, TV or server contacted.

## Answer

**Yes, there is a 10x win, in library title matching** (`app/src/main/recommendations.ts:400`). Each lookup re-normalizes every title in the library, for every candidate. With an index, the matching step is about 80 to 400x cheaper. The whole "More like this" call drops 6 to 15x in CPU time with byte-identical results.

Two limits on that claim:

- In absolute terms it removes a freeze of roughly 35 ms at 300 movies, 100 to 150 ms at 1,000 and 175 to 315 ms at 2,000 (CPU time, More like this). It is a frequent hitch, not a multi-second wait.
- I found no 10x win in time to first frame, seeking, the range cache or HLS. Those paths are already heavily tuned; what I could infer there is at most 2 to 3x.

Four other places also have 10x or more, but each is hit less often or only at larger sizes (findings 2 to 5).

## Ranking

| # | Finding | Now | After | Evidence | Risk |
|---|---|---|---|---|---|
| 1 | Title matching rescans the library | More like this 102–153 ms CPU at 1,000 movies | 12–17 ms | Measured, end to end | Low |
| 2 | IMDb rating downloads the full dataset again after 10 idle minutes | One full download (about 8–11 MB) per lookup | 0 bytes, about 0.1 s from disk | Downloads measured, real wait inferred | Low |
| 3 | TV Sharing reads embedded subtitles one line at a time | 1,500 range reads before the first subtitle | About 7 reads for the first 30 s, or none if saved | Reads measured, minutes inferred | Medium |
| 4 | Adding a local folder saves the whole list once per file | 1,000 files: 0.7–1.7 s frozen, 185 MB written | About 20–40 ms, one write | Now measured, after is a floor | Low |
| 5 | Bulk movie/episode edits save everything per item | 500 items: 0.4–0.7 s, 96 MB written | Two writes | Now measured, after inferred | Medium |
| 6 | Own edits can come back as a full library reload | Reload when the server returns rows in another order | No reload | Mechanism measured, frequency not | Low |
| 7 | Discover cache rewritten in full for each entry | 64 ms and 24 MB per entry at 300 cached pages | One write per batch | Measured | Low |
| 8 | Unrated title triggers a full sort check | 0.3–1.6 s freeze, once per download | None, if sliced | Measured on synthetic data | Low |

The other agents were running at the same time (load average up to 18), so wall times vary by 2 to 4x between runs. Call counts, bytes and growth are the reliable numbers. Finding 1 uses CPU time for that reason.

All commands run from `app/` after `npm run build`, with:

```
B=perf-main-opus-bench
```

The scripts load the compiled main-process modules with a stubbed `electron`, blocked network and a temporary data folder. Library data is synthetic.

---

## 1. Title matching rescans and re-normalizes the library

**Where:** `app/src/main/recommendations.ts:400` `findMatchingLibraryMovie`, using `normalizeCompactTitle` (line 165). Called from lines 535 (Discover), 729 (More like this) and 816 (Watchlist).

**What the user waits on:** the main process is blocked, so all IPC, the playback proxy and the sharing host pause too.

- *More like this*: every movie page with a TMDB id.
- *Watchlist*: every library load. After a cloud reload the renderer asks twice (`app.js:270`, and `app.js:2145` inside `loadLibrary`).
- *Web Share*: every `/api/library` request, through `watchlistMatches` (`web-share-host.ts:466`).
- *Discover*: opt-in and off by default. Also refreshed twice per cloud reload once opened.

**Measured, end to end through the real handlers.** Median CPU ms of 15 calls, two runs each. "Fixed" swaps in an indexed version in memory only.

| Movies | More like this: now | Fixed | Watchlist (50 items): now | Fixed | Web Share library: now | Fixed |
|---|---|---|---|---|---|---|
| 300 | 39 / 35 | 3.9 / 5.6 | 22 / 18 | 3.4 / 3.9 | 35 / 27 | 18 / 21 |
| 1,000 | 153 / 102 | 12 / 17 | 55 / 48 | 13 / 13 | 114 / 82 | 47 / 54 |
| 2,000 | 317 / 174 | 22 / 17 | 164 / 95 | 23 / 17 | 187 / 129 | 95 / 75 |

Results were identical with and without the fix (hash of the JSON output, ignoring `addedAt` and `updatedAt`).

**Measured, matching only.** Median wall ms of 7:

| Movies | Discover, 400 candidates | Same matches with an index |
|---|---|---|
| 100 | 82 | 1 |
| 500 | 246 | 1 |
| 1,000 | 397 | 2 |
| 2,000 | 815 | 3 |
| 5,000 | 2,392 | 6 |

```
node $B/e2e-match.cjs; FIX=1 node $B/e2e-match.cjs
node $B/discover.cjs
```

**Expected gain:** 6 to 15x for More like this, 4 to 7x for Watchlist, 1.3 to 2.4x for the Web Share library. The remainder is `buildLibrarySignals` and similar per-movie work.

**Smallest fix:** build an index once per library array (a `WeakMap` keyed by the array works, since callers build a new array each time). Three maps: path, TMDB id, and normalized title to movies. Keep the current precedence: path, then TMDB id, then the first title match in library order within one year. A working version is the `FIXED` string in `e2e-match.cjs`. Separately, drop one of the two Watchlist and Discover refreshes per cloud reload.

**Tried to disprove:** nothing caches the result. The file has no comment explaining the scan; it looks like it was written for small libraries. The cost is real only where a library has a few hundred movies or more.

**Risk:** low. **Windows/macOS:** same code on both. **Confidence:** high. `web-share-host.ts` is a caller only: recheck after commit.

## 2. IMDb rating downloads the whole dataset again after 10 idle minutes

**Where:** `app/src/main/imdb-ratings.ts:62` `touchRatings` drops the data and sets `refreshAfter = 0`; line 221 then downloads again.

**What the user waits on:** the star rating on a movie page. The rest of the page is already shown. It affects titles with no saved rating (saved ones last 30 days) opened more than 10 minutes after the previous lookup. Titles only browsed in search or Discover are never saved, so they repeat this each time.

**Measured** with synthetic data and a paced fake download:

- 5 unseen titles, each after the 10-minute release: 5 full downloads.
- Median wait 773 ms at 50 Mbit/s and 1,827 ms at 20 Mbit/s, for a 4.4 MB test file.
- Reading, unpacking and searching the same file from disk: median 82 and 134 ms in two runs.

**Inferred:** the real file is larger than that test file. The code comment gives about 30 MB unpacked. A synthetic file of that size with varied values packs to 10.7 MB, and I assume about 8 to 11 MB. That gives about 1.5 s at 50 Mbit/s and 3 to 4.5 s at 20 Mbit/s, before server latency. I did not download the real file.

```
node --max-old-space-size=4000 $B/imdb-dist.cjs
MBPS=20 node --max-old-space-size=4000 $B/imdb-dist.cjs
```

**Expected gain:** 10 to 40x for the rating to appear, and up to about 10 MB less traffic per lookup.

**Smallest fix:** save the compressed file in the data folder for a day and read it after a release. Memory use stays as it is now.

**Tried to disprove:** dropping the 30 MB from memory was deliberate (`b64723e`). Nothing in that commit explains why the compressed file is not kept.

**Risk:** low. Check the IMDb terms on local copies first. **Windows/macOS:** same. **Confidence:** high on the repeated download, medium on the seconds.

## 3. TV Sharing reads embedded subtitles one line at a time

**Where:** `app/src/main/dlna-proxy.ts:831` `serveSubtitleTrack` calls `extractMatroskaSubtitle` for the full track. `matroska-subtitles.ts:118` sets `READ_CONCURRENCY = 4`.

**What the user waits on:** subtitles on a TV over DLNA, for a cloud MKV with embedded text subtitles and no `.srt` beside it. The TV gets nothing until the whole track is read. The result stays in memory only (16 documents), so it is repeated after a restart.

**Measured** with a synthetic index:

| Lines | Bitrate | Range reads | Bytes | Reads for the first 30 s |
|---|---|---|---|---|
| 1,500 | 2, 8 and 20 Mbit/s | 1,500 | 6.2 MB | about 7 |
| 2,500 | 20 Mbit/s | 2,500 | 10.3 MB | about 11 |

No reads merged, even at 2 Mbit/s, because lines sit further apart than the 128 KiB merge gap.

**Inferred:** at 0.4 s per read, 1,500 lines take 150 s. At 1.1 s, the figure `playback.md` gives for an encrypted range, they take 413 s. rclone's own caching may lower this. I do not know when a TV gives up waiting.

```
node $B/dlna-subs.cjs
```

**Expected gain:** up to 4x from raising concurrency to 16. 10x or more only by starting early (when the movie is chosen) or saving finished subtitles to disk so later plays need no reads. Paging, which Web Share uses, does not fit because DLNA wants one complete file.

**Smallest fix:** save the finished SRT on disk by file version, and start extraction when the movie is selected. Then test higher concurrency.

**Tried to disprove:** reading per line was chosen on purpose to avoid downloading the whole movie (`0fb919a`), and that is still right. Only the full-track wait is the problem.

**Risk:** medium. More parallel reads could hit Drive limits or compete with playback. **Windows/macOS:** same. **Confidence:** high on read counts, medium on the time.

## 4. Adding a local folder rewrites the list once per file

**Where:** `app/src/main/store.ts:729` `upsertLocalLibraryItem`, called in a loop from `lumex:addLocalMovies` (`app/src/main/ipc/library.ts`, line 567). Each file scans the whole list for a duplicate and then saves the whole list synchronously.

**What the user waits on:** the app freezes after choosing a folder. Choosing the same folder again to pick up new files costs the same or more.

**Measured** (range over three runs under different load):

| Files | Add | Writes | Data written | Add again | Batched floor |
|---|---|---|---|---|---|
| 100 | 0.04–0.16 s | 100 | 1.9 MB | 0.16 s | – |
| 500 | 0.23–0.79 s | 500 | 46 MB | 0.80 s | 9 ms |
| 1,000 | 0.75–1.7 s | 1,000 | 185 MB | 1.4–2.8 s | 18 ms |
| 2,000 | 3.1–9.5 s | 2,000 | 740 MB | 3.5–11.9 s | 31 ms |
| 4,000 | 9.0–24.6 s | 4,000 | 2,970 MB | 17–27 s | 58 ms |

The floor does the same file checks, one map lookup per file and one save. It leaves out building the response, which adds tens of ms.

```
node $B/local-add.cjs
node $B/batch-floor.cjs
```

**Expected gain:** over 10x from about 500 files, over 100x at 4,000. Below about 100 files nobody will notice.

**Smallest fix:** a batch version that builds a map of existing paths once and saves once at the end.

**Risk:** low. A crash midway would lose the batch rather than part of it. **Windows/macOS:** same logic. Windows is probably slower because each save also replaces a file under antivirus scanning (not measured). **Confidence:** high.

## 5. Bulk movie/episode edits save everything per item

**Where:** `app/src/main/ipc/library.ts`, `lumex:setMediaClassification` (loop at line 276), and `app/src/main/sync-engine.ts:161` `enqueue`, which saves the full pending queue on every call.

**What the user waits on:** the app freezes when classifying a large selection. The handler accepts up to 2,000 items.

**Measured** (range over two runs):

| Items | Without sync | With sync | Writes with sync | Data written with sync |
|---|---|---|---|---|
| 100 | 23–47 ms | 45–101 ms | 200 | 3.8 MB |
| 500 | 143–298 ms | 437–673 ms | 1,000 | 96 MB |
| 2,000 | 2.1–3.4 s | 7.1–13.9 s | 4,000 | 1,549 MB |

```
node $B/library.cjs
```

**Expected gain:** two writes instead of two per item, so over 10x at 500 items (inferred). A normal season of 10 to 25 episodes is already fast.

**Smallest fix:** apply all overrides and save once, and add an `enqueueMany` that saves the queue once.

**Risk:** medium. Edits must still reach the saved queue before the call returns. **Windows/macOS:** same. **Confidence:** high. `sync-engine.ts`: recheck after commit.

## 6. Own edits can come back as a full library reload

**Where:** `app/src/main/store.ts:596` `applySharedState` compares `JSON.stringify` output, so key order counts. `server/app.py` reads `overrides` and `posters` without `ORDER BY`.

**Measured:** the same content with one row moved returns `changed = true` and rewrites the file. The same content in the same order returns `false`.

```
node $B/echo.cjs
```

**Inferred:** Postgres can return an updated row in a new position, so changing an existing favorite could trigger a full library load, a re-render and two Watchlist matches (finding 1). I did not run it against Postgres, so I do not know how often it happens.

**Expected gain:** one avoided reload per affected edit. Not a 10x on its own.

**Smallest fix:** add `ORDER BY path` and `ORDER BY poster_key` on the server, or compare without regard to order in the app.

**Risk:** low. **Windows/macOS:** same. **Confidence:** high on the mechanism, low on how often. `server/app.py` and `cloud-sync.ts`: recheck after commit.

## 7. Discover cache is rewritten in full for each entry

**Where:** `app/src/main/discover-cache.ts` `persist()`, called for each TMDB id, recommendation list and More like this list.

**Measured** per single id saved: 2 ms and 0.8 MB with 10 movie pages cached, 12 ms and 3.9 MB with 50, 18 ms and 11.9 MB with 150, 64 ms and 23.8 MB with 300 (the cap).

```
node $B/discover-cache.cjs
```

**Inferred:** a first Discover load with 20 seeds makes up to 40 such writes. Opening one new movie page makes one or two.

**Smallest fix:** delay the save by about a second so a burst becomes one write. **Risk:** low, it is only a cache. **Windows/macOS:** same. **Confidence:** high.

## 8. An unrated title triggers a full sort check

**Where:** `app/src/main/imdb-ratings.ts:148` `isSorted`. When a title is missing from the dataset, it checks all of about 1.6 million lines in one go on the main thread. The neighbouring `refreshSaved` is split into slices so playback stays responsive; this one is not.

**Measured:** 304, 352, 609, 898, 1,290 and 1,642 ms in six runs on synthetic data. Once per download, which finding 2 makes more frequent. A second missing title takes 1 ms.

```
node --max-old-space-size=4000 $B/crypto-imdb.cjs
```

**Smallest fix:** yield between slices as `refreshSaved` does, or run the check there. **Risk:** low. **Windows/macOS:** same. **Confidence:** high on the freeze, medium on its real length.

---

## Rejected or too small

**Measured**

- **`getLibrary`:** 20 to 30 ms and a 3.1 MB payload at 2,000 movies. Grows linearly.
- **Decrypting a jump in JavaScript** (`rclone/direct-drive.ts`): 146 ms for 32 MiB on a quieter machine, up to 1.2 s under heavy load. It runs in small pieces while Drive is still sending. A jump already dropped from 1.22 to 0.66 s with this path (`playback.md`).
- **Matroska indexing during uploads:** about 22 GB/s on a 450 MB test file. Not a bottleneck.

**By reading the code only**

- **Time to first frame:** an encrypted range needs two Drive requests, about 1.1 s. Fixing that everywhere would give 2 to 3x at most, and prefetch and direct reads already cover the common cases.
- **Library sync:** one recursive rclone listing, only when the user asks for it.
- **Polling:** the 2 s Drive activity sample, the 5 s stream check and the transfer scan are all bounded.
- **ffmpeg and ffprobe limits on macOS:** the CPU caps are deliberate, and removing them gives 2x at most.
- **Up Next:** builds the library payload twice per playback, tens of ms.
- **Poster and metadata saves:** whole-file writes per item, but spread across slow network lookups. An estimated 2 to 4 s in total over a first load of 2,000 movies.
- **Metadata polling:** the app sends all metadata (2.1 MB at 2,000 movies) every 1.2 to 1.5 s while lookups are pending. Worth trimming, but not a 10x for the user.
- **Host cache, remote host and Web Share request paths:** movie lookups are cached for 30 s and file reads are asynchronous. Nothing grows faster than linearly apart from finding 1.
- **Native player timers:** idle timers and buffer settings look bounded. I skimmed these rather than reviewing them line by line.

## Not measured

- Anything against real Google Drive, a real TV, Postgres or the deployed server.
- Real time to first frame and seek time, since they need a player window.
- Windows. Every timing here is from macOS.
- Upload speed (`rclone rcat` with 16 MB chunks) and the extra rclone processes per upload.
- The real library size. Findings 1, 4, 5 and 7 depend on it, and I did not read user data.
- The patched matching code was not run through the test suites.

## Recheck after commit

The 29 files that were uncommitted when this work started have since been committed in the main checkout as `a84e0aa`. My worktree is still at `c2365f7`. Of the files behind these findings, `sync-engine.ts`, `cloud-sync.ts`, `web-share-host.ts` and `server/app.py` changed in that commit. `recommendations.ts`, `store.ts`, `ipc/library.ts`, `dlna-proxy.ts`, `matroska-subtitles.ts`, `imdb-ratings.ts` and `discover-cache.ts` did not.
