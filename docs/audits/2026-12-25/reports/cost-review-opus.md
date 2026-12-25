# Review of the backend cost audit

Checked `cost-gemini.md` (written at `c2365f7`) against `a84e0aa`. No source was changed. The deployed server, gateway, bucket, drives and TV were not contacted.

**How it was tested.** The real `server/app.py` ran on a throwaway local PostgreSQL 19. The real compiled `SyncEngine`, `transfer-sync` and `drive-activity` talked to it through a byte-counting loopback proxy, for five minutes per case. The auditor used a mock database, which explains several wrong counts. Libraries are the auditor's synthetic 500 and 2,000 movies, with long release-style paths. The owner's real library size is unknown. TLS overhead is not counted.

Scripts and raw results are in `cost-review-opus-bench/`. The Python scripts need a local Postgres on port 55439.

## Verdicts

| # | Finding | Verdict | Short reason |
|---|---|---|---|
| 1 | Idle polling | **PARTLY** | 2,280 requests/hour is real, but replies are already tiny and idle writes no WAL. The proposed 60 s backoff would make resume points stale on the TV and in browsers. |
| 2 | Whole-table sync replies | **CONFIRMED** | 106 / 280 MiB per hour measured. Gzip brings it to 9.8 / 18.4. |
| 3 | Shared cache | **PARTLY** | Deletes inside `/reserve` are real. "1,000 lookups refresh 500 movies" cannot happen: about 119 movies fit. |
| 4 | Global lock and reconcile | **PARTLY** | N+1 is real, but scans are manual. The proposed lock removal tears snapshots: 677 of 1,500 reads. |
| 5 | Web Share | **PARTLY** | Missing compression and repeated `existsSync` are real. Font and brotli claims are overstated. |
| 6 | Table growth | **PARTLY** | Real but small: a year of receipts is 23 MiB. |
| 7 | Gateway probes | **REJECTED** as a cost | Counts are right. It is loopback and the owner's own PC. |
| 8 | Indexes and triggers | **REJECTED** | An unchanged reconcile fires 4 triggers, not 504. |

**Scale.** Only finding 2 costs anything noticeable. At 2 hours of viewing a day with two desktops open, it is about 6 GiB (500 movies) or 16 GiB (2,000 movies) a month. At $0.05/GB, a second-hand figure from Railway's forum, that is roughly $0.30 to $0.90 a month. Less data also means shorter waits on slow links.

---

## 1. Idle polling: PARTLY

**Current lines:** `app/src/main/sync-engine.ts:16-17,206-226`, `app/src/main/transfer-sync.ts:10`, `app/src/main/drive-activity.ts:168,248,294`, `server/app.py:569-575`, `server/Dockerfile:15`.

**What runs when idle.** All of it is in Electron main and ignores focus, visibility, minimise and tray. Measured per idle client:

| Timer | Claimed/hour | Measured/hour |
|---|---:|---:|
| Progress-only exchange, 2 s | 1,680 | 1,680 |
| Full exchange, 15 s | 240 | 240 |
| `GET /api/transfers`, 10 s | 360 | 360 |
| Drive activity, 60 s | 60 | **0** |
| **Total** | 2,340 | **2,280** |

- Loopback has no latency, so 2,280 is a ceiling. Each poll starts after the previous one finishes.
- A sleeping computer does not poll. A Windows Web Share host in the tray does.
- **The 60 s activity poll never fires.** See "Missed problems", item 1.

**Wrong or overstated:**

- *Response size:* there is already a conditional "unchanged" reply. An idle exchange returns 182 to 357 bytes. Total download is 0.66 MiB/hour with headers (about 0.5 GiB/month), not 1.1 to 4.8.
- *Write load:* the idle `DELETE`s match no rows and wrote **0 bytes of WAL**. "Continuous WAL-generating writes" is false.
- *Query count:* it is higher than claimed. Each exchange poll is 4 statements (BEGIN, lock, SELECT, COMMIT), and a transfers poll is 5.
- *App sleeping:* a 60 s poll would not allow it. Railway needs about 5 to 10 minutes without outbound packets, and replies count. The server also keeps an open database pool. Sleep is only plausible with every app closed, when polling has already stopped.
- *Backoff:* it exists only for errors (15 s) and for unsupported transfer endpoints (5 min).

**Was 2 s deliberate?** Yes. Commit `827c13c` is titled "Sync playback progress on player close and poll progress revisions", has its own test, and added refresh on focus at the same time. The doc line saying "about every 15 seconds" came in that same commit, so it describes the full poll and omits the 2 s one.

**What the proposed 60 s unfocused backoff breaks:**

- A Web Share host usually sits unfocused in the tray, so refresh on focus never runs. Browser and TV resume points come from that host's memory (`web-share-host.ts:618`, `getProgress`) and from live progress pushes (`web-share-host.ts:1355`). Stop a film on the Mac, open the TV, and it could offer a position up to 60 s old.
- A visible but unfocused window on a second screen goes stale too.

**Smallest safe fix:**

1. Add `--no-access-log` to the Dockerfile. This also stops movie paths reaching the logs: `/api/meta/lookup?cacheKey=<path>` puts them in the URL. You lose per-request status lines when debugging.
2. If fewer requests are wanted, poll progress every 15 s when unfocused, **only while Browser access and TV sharing are off**. That cuts an unfocused client from 1,920 to 240 exchanges an hour.

**Compatibility:** none for either. **Risk:** low for 1, medium for 2. **Owner decision:** yes for 2, since it changes handoff speed.

## 2. Whole-table replies: CONFIRMED

**Current lines:** `server/app.py:315` (only CORS middleware), `:1493-1507` (`_sync_progress` updates both tables), `:2071-2072` (echo), `playback-ipc.ts:78`, `native-mac-player.ts:852`.

The client really receives, parses and applies all of `progress` and up to 200 `history` rows on every 10 s save. In five minutes the writer applied both domains 30 times. The sibling applied progress 30 times and history 20 times.

| MiB/hour on the wire | 500 movies | 2,000 movies |
|---|---:|---:|
| Writer | 61.2 | 148.0 |
| Idle sibling | 45.1 | 132.0 |
| **Total** | **106.3** | **279.9** |
| Auditor's figure | 107.6 | 285.3 |
| **Total with gzip level 6** | **9.8** | **18.4** |

The totals need a second desktop open. The writer alone is 61 / 148. The writer's share includes about 8.2 MiB/hour of drive-activity replies: 660 posts an hour, each returning the full 24-hour list.

**Would the client decompress?** Yes. Fetch in Node 26 and in the bundled Electron 45.5 (Node 24.22, undici 7.30) sends `gzip, deflate` and decoded a gzip reply. The unmodified client modules worked against the gzip server for the full run.

**Does a proxy already compress?** Possibly. Railway's current CDN docs and forum reports say the edge can compress, while older threads say it does not. A forum bot reply says egress is billed *before* edge compression. I only saw search summaries and did not probe the live service, so treat this as unsettled. If billing works that way, origin gzip is still what lowers the bill.

**Smallest safe fix:** `app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=6)`.

- Set the level. Starlette defaults to 9, which was only 3% smaller and costs more CPU. A 3 MB cold reply took about 75 ms at level 6, and Starlette compresses on the event loop. Playback replies are far smaller.
- **Compatibility:** safe both ways. Clients that do not ask for gzip still get plain JSON.
- **Side channel:** negligible. Requests need a bearer token and replies contain no secret.
- **Risk:** very low. **Owner decision:** no, beyond the deploy.

**Next step, only if wanted:** send the position to the server every 30 s instead of 10 s, keeping local saves at 10 s and pause/close immediate. That cuts the progress and history traffic about threefold with no protocol change. The cost is a remote position up to 30 s old during playback or if the device dies.

**Do not** simply omit the echo on the server. The client requires every domain whose revision changed (`sync-engine.ts`, `required` / `validState`). Installed clients would reject the reply, keep the queue and show a sync error. Skipping the echo or sending deltas needs a flag sent by the client.

## 3. Shared cache: PARTLY

**Current lines:** `server/shared_cache.py:49-74` (prune), `:80-91` (lookup), `:101-111` (reserve), `app/src/main/shared-cache.ts` `post()` and `has()`, `app/src/main/rclone/prefetch.ts:686-715`.

**Deletes inside `/reserve`: confirmed, but only for clumps.** With 40 expired rows and free space, one prune made 40 storage calls. If those take longer than the 2 s client timeout, the client switches the cache off for 30 s. The 50 ms per delete is an assumption. In normal use a full bucket needs about 2 deletes per 60 MiB reservation, and the hourly sweep clears expired rows. Clumps come from a seeding burst expiring together. Playback falls back to the provider, so the harm is a slower start.

**Eviction refresh: real, and I found no sign it was intended.** The docs promise "least recently used", and nothing in the docs, comments or commits I read says an existence check should count as use. The effect is smaller than claimed:

- A seeded movie takes about 64 MiB or more, and seeding stops at 80% of 10 GB. At most **about 119 movies** fit, so a daily check makes about 240 refreshing lookups, not 1,000.
- It does distort the order. Seeds are checked newest first, so within a pass the newest movies get the oldest timestamps and would be evicted first.
- A refresh never extends expiry, and seeding stops before eviction starts.
- Presigning is local arithmetic. Bucket operations and bucket egress are reported as free, so "wasted presigns" and 3c's bucket download should cost no money. The 3c path exists, but costs up to 60 MiB of home bandwidth on a rare partial hit.

**The bigger problem was missed.** Once the bucket is 80% full, every movie that does not fit is looked up again on each queue rebuild (after library load, after playback, after a favourite change), subject to a 5-minute cooldown. `seedPlaybackTarget` looks up twice before it checks for room. Running the real queue code with 500 movies and a stubbed full bucket gave **762 pointless lookups per rebuild**.

**Smallest safe fixes:**

1. *Server:* in `prune`, change the loop's stop condition to `if total <= LIMIT and (incoming or not row["expired"]): break`. `/reserve` then deletes only what it needs and the sweep handles the rest. Tested on real Postgres: 40 deletes became 0 with room, and 2 when full. The sweep should also commit in small batches, because it holds the same lock while deleting.
2. *Client:* check for room before the two lookups, and drop the remaining seeds when there is none.
3. *Both:* add `touch: bool = True` to `Lookup`, and have `has()` send `touch: false`.

**What they could break:** with fix 2, seeded movies are not re-verified while the bucket is over 80% full. That is harmless, since nothing could be re-seeded then. Old servers ignore the extra field in fix 3, and old clients default to `True`.
**Avoid for now:** batch `delete_objects`. It is untested against this provider and unnecessary after fix 1.
**Risk:** low. **Owner decision:** no.

## 4. Global lock and reconcile: PARTLY

**Current lines:** `server/app.py:38-48` (lock), `:737` (health), `:1589-1600` (reconcile), `:2064-2072` (revision then state).

"All endpoints" is wrong: the shared-cache routes use a separate connection helper and skip this lock.

**Removing the lock on reads, as proposed, is not safe for exchange.** The report says `READ COMMITTED` gives a consistent snapshot. It does not, because each statement gets its own. I ran real exchanges while another connection kept renaming a movie:

| Read mode | Replies where library and progress disagreed |
|---|---:|
| Current lock | 0 of 1,500 |
| No lock, `READ COMMITTED` (proposed) | **677 of 1,500** |
| No lock, `REPEATABLE READ, READ ONLY` | 0 of 1,500 |

Revisions are read first, so a torn reply would be corrected on the next full poll. Until then a renamed film would show without its progress. This was a deliberate stress test, so the real rate would be far lower.

**Is reconcile frequent?** No. In the desktop app it runs only when the user syncs the library from the cloud (`ipc/library.ts:104`). On local Postgres an unchanged reconcile took 131 ms for 500 movies and 388 ms for 2,000. Production adds about one network round trip per movie, so I estimate 0.5 to 4 s. Other requests wait during that time.

**Smallest safe fix:** skip the lock only on single-statement reads: `/health`, `/api/meta/lookup` and `/api/descriptions/lookup`. Those are safe under `READ COMMITTED`. Leave exchange alone. If scans ever feel slow, use `executemany` for the reconcile upserts, keeping the per-item path check and the `WHERE ... IS DISTINCT FROM` guard. A plain `unnest` upsert fails if the same path appears twice.

**Compatibility:** none. **Risk:** low. **Owner decision:** no. **Priority:** low.

## 5. Web Share: PARTLY

**Current lines:** `deploy/windows/web-share/caddy/lumex-boundary.caddy:70`, `gateway/src/gateway.mjs:55`, `app/src/web-share/assets/tokens.css:5-6,78`, `app/src/main/web-share-host.ts:618`, `app/src/main/web-share-tmdb.ts:207-272`.

**Compression: confirmed missing** in Caddy, the gateway and the host. The auditor's `/api/library` ratio (about -95%) comes from very repetitive synthetic text, so expect less from real overviews. This is the owner's home uplink, not a paid service.

- *Brotli figures do not apply.* Stock Caddy encodes gzip and zstd on the fly, not brotli.
- *Missed:* `hls.min.js` is 625 KB, or 193 KB gzipped, and loads in browsers that need it.
- *The desktop app gains nothing from this change.* Its library request sends no `Accept-Encoding`. The TV uses the home network and bypasses Caddy.

**Inter.ttf:** 876,576 bytes, or 461 KB gzipped. "Every page load" is overstated. Page text lists `-apple-system` first, so Apple devices should fetch it only for subtitles. Windows and Android do download it.

**`existsSync`:** 7,200 / 28,800 calls with the real functions and typical file types (claimed 8,250 / 33,000). The disk part is about 11 ms / 82 ms on this Mac. The "checked twice" claim is wrong for cached art, because `backdropUrls[0] || artUrl(...)` stops early. The host caches nothing between calls. A browser requests the library on page load, tab return and player close, so it is occasional. The Windows figure in the report is a guess.

**Side-channel risk:** low if scoped.

- `/api/library` contains no session token and reflects no request text. Session cookies are `SameSite=Strict` and responses are same-origin only, so another site cannot make authenticated requests.
- Keep `/login`, `/api/session` and `/api/stream/*` uncompressed. They carry the login challenge, the CSRF token and stream tokens.
- Leave playlists and `.vtt` files out at first. The gain is small and they are on the playback path.

**Smallest safe fix:** `encode zstd gzip` in Caddy matched to `/assets/*` and `/api/library` only. Caddy is not installed here, so this is untested; run the offline validation and a browser playback check. Then read each art directory once per `buildLibrary()`.

**Compatibility:** none for browsers. **Risk:** low. **Owner decision:** yes for the Caddy change (production edge config), and for caching `/assets/*`, which reverses a documented `no-store` rule. If assets are cached, use `no-cache` with an ETag so an app update cannot leave mixed old and new scripts. The host sends no ETag for assets today.

## 6 to 8. Lower-ranked findings

- **6. Growth: PARTLY, owner decision.** 262,800 receipts took 23 MiB including the index. `watch_history` grows by one row per play. Orphaned metadata is real for library removal and replaced files, but `delete_movie` already cleans up. Deleting it has a cost: if a file reappears, Lumex may have to read it from Drive again. Receipts stop queued edits being applied twice, so any limit must exceed the longest offline period. Not urgent.
- **7. Gateway probes: REJECTED as a cost.** 240 requests and 120 loopback connects an hour match the code, but are trivial on the owner's PC. The check is deliberate, and `/login` returning 503 is how the desktop app learns that Browser access is off. Raising the interval to 120 s would delay that notice.
- **8. Indexes and triggers: REJECTED.** On real Postgres an unchanged reconcile bumped the revision **4** times, 10 changed files gave 14, and only an all-new library gave 504. The mock counted skipped rows. `lookup` already uses the `slot` index. A `watch_history` rename scanned 2,000 rows in 0.3 ms.

## Missed problems

1. **Drive activity never retries or polls while idle (bug).** `runSyncOnce` calls `scheduleSync(nextDelay)` at `drive-activity.ts:294` while `syncing` is still set, so `:168` returns early. With the real module and a server answering 503, there were no retries in 10 simulated minutes. Bytes stay in the saved outbox until the next Drive traffic, a manual sync or a restart, so nothing is lost at first. Data older than 24 hours is dropped, and other devices show stale totals. *Fix:* schedule after `syncing` is cleared. Fix the 5 s posting at the same time by sending at most once a minute. The timer fix alone adds 60 polls an hour, each returning the full list.
2. **Repeated seeding lookups when the bucket is full.** See finding 3.
3. **Synced shelf settings lose Spotlight (bug, not cost).** The desktop renamed the `premium` shelf to `spotlight` (`cloud-sync.ts`), but `_HOME_SHELF_IDS` in `server/app.py` still lists `premium`. The server function dropped `spotlight` from both the order and the hidden list and put `premium` last. Hiding or moving that shelf should therefore not survive a sync. I ran only the server function, not the full app. *Fix:* accept both names, and keep `premium` for older clients.
4. **A storage usage refresh resends the library.** Opening the storage page uploads usage, which bumps `library` even when the value is identical. Every device then downloads the full library list (184 KB for 500 movies, 733 KB for 2,000). *Fix:* add `WHERE kv_state.value IS DISTINCT FROM EXCLUDED.value` in `_sync_space`. Gzip covers most of the rest.
5. **A database test is broken.** 48 of 49 server tests pass on real Postgres. `test_conditional_exchange_skips_idle_and_unchanged_library_then_tracks_other_device_writes` expects `playbackSettings` without asking for it. The test is stale, not the server. It is easy to miss because these tests skip without a database.

## Fix order

1. **Gzip on the sync server**, level 6. About 91 to 93% less sync traffic during playback.
2. **`--no-access-log`** in the same deploy.
3. **`/reserve` deletes only what it needs**, same deploy, with the sweep in small batches.
4. **Drive activity:** fix the dead timer and post at most once a minute. Needs a desktop release.
5. **Seeding:** check for room first, and add `touch: false`. Same release; deploy the server first so the flag takes effect.
6. **Lock-free single-statement reads** and the `_sync_space` guard, with any later server deploy.
7. **Caddy `encode`** on `/assets/*` and `/api/library`, after the owner agrees.

Leave polling intervals, retention and asset caching until the owner decides. Do not ship the report's 60 s backoff or its lock removal on exchange as written.

## Not verified

- Real library size, Railway plan, sleep setting, edge compression and database round-trip time.
- Real bucket delete latency.
- Windows file-check speed, and any Caddy configuration.
- Prices and Railway behaviour come from search summaries, not the pages themselves: [bucket billing](https://docs.railway.com/storage-buckets/billing), [app sleeping](https://docs.railway.com/reference/app-sleeping), [CDN compression](https://docs.railway.com/networking/cdn), [egress and gzip thread](https://station.railway.com/questions/egress-billing-and-gzip-compression-cba2a05b).
