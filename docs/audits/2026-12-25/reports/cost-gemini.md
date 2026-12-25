# Lumex Backend Cost & Latency Audit

**Worktree commit:** `c2365f7` (`../../../../`)
**Scope:** `server/`, `gateway/`, `deploy/`, and client callers (`cloud-sync.ts`, `sync-engine.ts`, `sync-events.ts`, `shared-cache.ts`, `transfer-sync.ts`, `drive-activity.ts`, `rclone/prefetch.ts`, `playback-prefetch.ts`, `playback-range-cache.ts`, `remote-host.ts`, `web-share-*`).
**Mode:** Report only (zero source modifications; all benchmarks run locally with synthetic data).

> **Main checkout note:** `the main checkout` currently has uncommitted changes in 29 files (including `server/app.py`, `server/test_sync.py`, `app/src/main/cloud-sync.ts`, `app/src/main/sync-engine.ts`, `app/src/main/sync-events.ts`, `app/src/main/web-share-host.ts`, `app/src/main/web-share-viewer.ts`, `app/src/main/web-share.ts`, `app/src/main/player.ts`, `app/src/main/playback-ipc.ts`, `app/src/main/native-mac-player.ts`, `app/src/web-share/assets/player.js`). Findings touching those files are marked **`recheck after commit`**.

---

## Executive Summary & Usage Assumptions

To avoid inventing vendor prices, all impacts below are reported in **measured requests, SQL queries, DB writes, lock hold times, bytes transferred, and log lines** under explicit synthetic usage assumptions:

- **Synthetic libraries:** `500` movies (typical) and `2,000` movies (large), 60% with saved progress, 40% with per-movie track settings, 20% with overrides, 200 watch-history rows, 80 watchlist items, 150 discover feedback entries, 12 folders, and `240` active drive-activity minutes in the last 24 h (4 h of streaming/transfers).
- **Typical household footprint:** 2 desktop devices kept open (e.g., Windows PC + Mac), 1 movie watched per day (~2 h/day), 1 Drive library scan/week, Web Share hosted on Windows over residential uplink.
- **Cost levers on Railway (no dollar estimates invented):** Railway bills usage-based compute (vCPU + RAM active time), Postgres storage/compute, outbound network egress, and bucket storage/operations. Keeping containers continuously awake prevents Railway App Sleeping, and uncompressed full-table sync responses multiply egress and Postgres CPU/WAL.

| Rank | Finding | Primary Impact | Headline Before -> Expected After | Status |
|---:|---|---|---|---|
| 1 | 2s / 10s / 60s idle polling storm + write-on-read polls + uvicorn access logs | Railway compute/sleep, Postgres writes, log volume | `2,340 req/hr`, `5,160 queries/hr` (`480 writes/hr`), `111 MiB/mo` logs per idle client -> `~60 req/hr`, `0 writes/hr`, `0` access log noise | **MEASURED** (`recheck after commit`) |
| 2 | Whole-domain uncompressed sync echoes entire tables on every 10s playback tick & single upsert (no `GZipMiddleware`) | Railway egress, client sync latency | 1h watching (2 devices, 500 / 2,000 movies): `107.7` / `285.3 MiB/hr` raw -> `~9.6` / `18.5 MiB/hr` (gzip alone) or `<0.3 MiB/hr` (with delta/skip-echo) | **MEASURED** (`recheck after commit`) |
| 3 | `shared_cache.py` synchronous per-object S3 deletes inside `/reserve` (exceeds 2s client timeout) + `has()` writes `UPDATE touched` poisoning LRU | Shared cache failures, 30s cache blackouts, DB write/LRU thrashing | `prune(40)` = `2,154 ms` (>2,000 ms client timeout); daily seed check (500 movies) = `1,000 UPDATEs` + `1,000` wasted presigns -> `<20 ms` reserve, `0` writes on exists check | **MEASURED** / **INFERRED** (S3 RTT) |
| 4 | Global `pg_advisory_xact_lock(17687101)` on all endpoints + N+1 `_reconcile_library` (`509`–`2,009` queries/scan) | Tail latency spikes across all users & `/health` | During `reconcile(500)` @ 1 ms RTT: `/health` `3.2 -> 602.2 ms`, `/api/meta/lookup` `3.5 -> 604.6 ms` -> `<5 ms` (no read lock + batched upsert) | **MEASURED** / **INFERRED** (DB RTT) (`recheck after commit`) |
| 5 | Web Share lacks Caddy compression (`encode`), serves `856 KiB` `Inter.ttf` + `1–4 MiB` `/api/library` with `no-store`, and `buildLibrary()` runs `8,250–33,000` sync `fs.existsSync` calls | Browser load time, home uplink egress, host main-thread stalls | `/api/library` (500 / 2,000 movies): `1,031` / `4,153 KiB` -> `49` / `195 KiB` gzip (-95%); `buildLibrary()` `20.2` / `88.9 ms` -> `2.5` / `12.3 ms` (macOS APFS) | **MEASURED** (`recheck after commit`, partial **owner decision**) |
| 6 | Unbounded Postgres growth (`sync_receipts`, `watch_history`, orphaned `media_meta`, `posters`, `movie_descriptions`) | Postgres disk growth & ever-growing `meta` sync payloads | `~260k+` `sync_receipts`/yr never pruned; orphaned `media_meta` sent on every `meta` sync -> bounded retention & orphan cleanup | **INFERRED** (`recheck after commit`, **owner decision**) |
| 7 | Gateway `viewerIsListening()` raw TCP dial+destroy on every `/`, `/player`, `/login` + `remote-host.ts` 30s idle probes | Extra socket churn & 240 HTTPS req/hr per idle remote desktop | `20` raw TCP connect+RST probes per `20` `/login` calls; `120` probes/hr per idle remote app -> cached 2–3s / 120s idle probe | **MEASURED** |
| 8 | Missing Postgres indexes (`shared_cache`, `watch_history(path)`, `sync_receipts(applied_at)`) & `FOR EACH ROW` revision trigger amplification | Seq scans & N× revision-table updates on bulk writes | `504`–`2,004` trigger writes per library reconcile -> `1` bump per batch + targeted indexes | **MEASURED** (counts) / **INFERRED** (plans) (`recheck after commit`) |

---

## Detailed Findings (Ranked by Impact)

### 1. Relentless 2s / 10s / 60s Idle Polling Storm, Write-on-Read Polls, and Default Uvicorn Access Logs
- **Status:** `MEASURED` | **Confidence:** High | **Tags:** `recheck after commit`
- **Locations:**
  - [sync-engine.ts:15-16](../../../../app/src/main/sync-engine.ts:15-16), [sync-engine.ts:206-215](../../../../app/src/main/sync-engine.ts:206-215)
  - [transfer-sync.ts:8-10](../../../../app/src/main/transfer-sync.ts:8-10), [transfer-sync.ts:405-445](../../../../app/src/main/transfer-sync.ts:405-445)
  - [drive-activity.ts:12](../../../../app/src/main/drive-activity.ts:12), [drive-activity.ts:255-291](../../../../app/src/main/drive-activity.ts:255-291)
  - [server/app.py:349-384](../../../../server/app.py:349-384), [server/app.py:446-456](../../../../server/app.py:446-456), [server/app.py:1982-2027](../../../../server/app.py:1982-2027)
  - [server/Dockerfile:15](../../../../server/Dockerfile:15)
- **Evidence & Intent Check:**
  - Whenever cloud sync is configured, `startCloudSync()` launches three independent polling loops with no visibility/focus backoff:
    1. `SyncEngine` polls `POST /api/sync/exchange` with `progressOnly: true` every `2,000 ms` and a full revision check every `15,000 ms` (`7` progress polls + `1` full poll per 15s = **`1,920 req/hr`**). Commit `827c13ca` added the 2s loop so stopping playback on one machine appears quickly on another, even though `refreshOnFocus()` ([index.ts:923](../../../../app/src/main/index.ts:923)) already syncs immediately on window focus and [docs/setup/cloud-sync.md:31](../../../../docs/setup/cloud-sync.md:31) still documents *"A device left open polls about every 15 seconds"*.
    2. `transfer-sync.ts` polls `GET /api/transfers` every `10,000 ms` when idle (**`360 req/hr`**). On **every GET**, [server/app.py:452](../../../../server/app.py:452) acquires the global advisory lock and executes a write (`DELETE FROM active_transfers WHERE expires_at <= NOW()`). During active transfers this accelerates to `2s` heartbeat (`1,800 req/hr`) + `2.5s` remote poll (`1,440 req/hr`).
    3. `drive-activity.ts` posts `POST /api/drive-activity/sync` with `{"events": []}` every `60,000 ms` when idle (**`60 req/hr`**). On **every empty POST**, [server/app.py:380-382](../../../../server/app.py:380-382) acquires the global lock, runs **two `DELETE` statements**, and returns the entire 24h minute-bucket array (up to 1,440 rows = `76.4 KiB` raw), which the client atomically rewrites to `drive-activity.json` on disk every minute even when nothing changed.
    4. [server/Dockerfile:15](../../../../server/Dockerfile:15) runs `uvicorn app:app` without `--no-access-log`, logging every poll to stderr/Railway logs.
  - Because requests hit Railway every 2 seconds 24/7 whenever any Lumex app is left open (even minimized/in tray, such as an unattended Windows Web Share host!), Railway's container and Postgres instance can **never sleep** and execute continuous WAL-generating write transactions while completely idle.
- **Reproduce:**
  ```bash
  REPORT_DIR="<scratch>/reports"
  LUMEX_WORKTREE="$PWD" "$REPORT_DIR/.venv/bin/python" "$REPORT_DIR/bench/bench_server.py"
  LUMEX_WORKTREE="$PWD" "$REPORT_DIR/.venv/bin/python" "$REPORT_DIR/bench/bench_uvicorn.py"
  ```
- **Before vs. Expected After (per idle desktop client):**
  - **Before (`MEASURED`):**
    - HTTP requests: **`2,340 req/hr`** (`56,160/day`, **`1.68M/month`** per idle client; `3.37M/month` for 2 clients).
    - SQL queries: **`5,160 queries/hr`** (`2,340` global advisory locks, **`480` write `DELETE`s/hr**).
    - HTTP response egress (uncompressed): **`1,114.7 KiB/hr` (`783.8 MiB/month`)** at 240 active drive mins, or **`4,841.3 KiB/hr` (`3,404.0 MiB/month`)** at 1,440 active drive mins.
    - Uvicorn access logs: **`2,340 lines/hr`** = `158.4 KiB/hr` = **`111.4 MiB/month`** per idle client.
  - **Expected After:**
    - Back off unfocused/minimized clients to `60s` sync interval (keeping `2–5s` progress polling only while the app window is focused, since `refreshOnFocus()` already catches focus transitions); expose transfer count & drive-activity revision inside `sync_revisions` so `/api/transfers` and `/api/drive-activity/sync` are only called when changed; move expiry `DELETE`s to write paths or a throttled periodic cleanup; add `--no-access-log` to `Dockerfile`.
    - Idle unfocused client drops to **`~60 req/hr` (-97.4%)**, **`~60–120 read-only SQL queries/hr` (-98%, `0` writes/hr)**, **`<15 MiB/month`** egress, **`0` access log lines/hr**, and allows Railway App Sleeping when desktop apps are idle/closed.
- **Proposed Smallest Fix:**
  1. In `sync-engine.ts`, pass window focus state and disable `progressPolling` (and stretch `FULL_SYNC_INTERVAL` to `60_000 ms`) while unfocused/minimized; `refreshOnFocus()` already triggers instant catch-up.
  2. In `server/app.py`, stop running `DELETE FROM active_transfers` in `GET /api/transfers` (filter `WHERE expires_at > NOW()` on read; prune on heartbeat/periodically) and skip the two `DELETE`s in `/api/drive-activity/sync` when `events` is empty (or return `304`/empty when a `driveActivity` revision matches).
  3. In `server/Dockerfile`, append `--no-access-log` to the `uvicorn` CMD.
- **Risk:** Low. Focused devices still see progress updates within 2s (or immediately on focus). Removing access logs only removes routine 200 noise; application warnings/errors still log.

---

### 2. Whole-Domain Uncompressed Sync Echoes Entire Tables on Every Single Write (and Every 10s During Playback)
- **Status:** `MEASURED` | **Confidence:** High | **Tags:** `recheck after commit`
- **Locations:**
  - [server/app.py:254-261](../../../../server/app.py:254-261) (no `GZipMiddleware`)
  - [server/app.py:745-865](../../../../server/app.py:745-865) (`_read_state` full-table reads)
  - [server/app.py:1487-1500](../../../../server/app.py:1487-1500) (`_sync_progress` updates both `movie_progress` and `watch_history`)
  - [server/app.py:2017-2023](../../../../server/app.py:2017-2023) (compares pre-mutation `known` against post-mutation `revisions`)
  - [playback-ipc.ts:76](../../../../app/src/main/playback-ipc.ts:76), [native-mac-player.ts:842](../../../../app/src/main/native-mac-player.ts:842), [drive-activity.ts:11,303](../../../../app/src/main/drive-activity.ts:11)
- **Evidence & Intent Check:**
  - `server/app.py` registers `CORSMiddleware` but **never registers `GZipMiddleware`**. Node's built-in `fetch` (`undici`) automatically sends `Accept-Encoding: gzip, deflate` and decompresses transparently, so adding `GZipMiddleware` requires zero client changes.
  - During playback, both Windows (`playback-ipc.ts:76`) and macOS (`native-mac-player.ts:842`) call `savePlaybackProgress` every **10 seconds** (Web Share browser player every **12 seconds** via `player.js:1639`). Each save runs `_sync_progress`, which updates **both** `movie_progress` and `watch_history`, bumping both domain revisions.
  - Because `exchange()` compares the client's *pre-mutation* `known` revision against the *post-mutation* revision, **every single 10-second save echoes back the ENTIRE `movie_progress` table + all 200 `watch_history` rows** to the writing client — and every sibling client pulls the entire `movie_progress` table within 2s and all 200 `watch_history` rows within 15s.
  - Similarly, probing 50 new movies sequentially echoes the ENTIRE `media_meta` table 50 times (since `SyncEngine` flushes after a 750 ms debounce), and streaming from Drive causes `drive-activity.ts` to flush every `5,000 ms` (`720 req/hr`), re-downloading the full 24h bucket array uncompressed every 5s.
- **Reproduce:** Same `bench_server.py` command as Finding 1.
- **Before vs. Expected After (`MEASURED`):**
  - **Cold full sync (all 11 domains):**
    - 500 movies: **`863.8 KiB` raw** -> **`58.0 KiB` gzip (-93.3%)**.
    - 2,000 movies: **`3,068.6 KiB` raw** -> **`175.4 KiB` gzip (-94.3%)**.
  - **1 hour of active playback (360 saves @ 10s + 1 idle sibling + 720 drive-activity flushes @ 5s):**
    - 500 movies: `149.0 KiB` per save -> **`52.39 MiB/hr` (writer) + `46.48 MiB/hr` (sibling) + `8.76 MiB/hr` (drive activity) = `107.63 MiB/hr` raw**.
    - 2,000 movies: `396.0 KiB` per save -> **`139.22 MiB/hr` (writer) + `137.33 MiB/hr` (sibling) + `8.76 MiB/hr` (drive activity) = `285.31 MiB/hr` raw** (at 2 h/day = **`~17.1 GiB/month`** of sync JSON egress alone!).
  - **50 sequential `/api/meta` upserts (new movie probes):**
    - 500 movies: `288.4 KiB × 50` = **`14.1 MiB` raw** (`0.63 MiB` gzip).
    - 2,000 movies: `1,152.4 KiB × 50` = **`56.3 MiB` raw** (`2.37 MiB` gzip).
  - **Expected After:**
    - **Immediate 2-line fix (`GZipMiddleware`):** Cuts 1h playback egress from `107.6 -> ~9.6 MiB/hr` (500 movies) and `285.3 -> ~18.5 MiB/hr` (2,000 movies) — **91–94% reduction**.
    - **Follow-up fix (delta / skip self-echo + stop bumping `watch_history` every 10s):** Only update `watch_history` on play start/pause/end (or don't bump `history` revision on position-only ticks), and/or skip re-sending a domain to the writer when `pre_mutation_rev == known[domain]` and all mutations were deterministic self-writes (or return per-row `updated_at > cursor` deltas). Cuts active playback egress to **`<0.3 MiB/hr` (>99.7% reduction)** and cuts `drive-activity` flush interval from 5s to 30–60s (`8.8 MiB/hr -> <0.1 MiB/hr` gzipped).
- **Proposed Smallest Fix:**
  1. Add `from starlette.middleware.gzip import GZipMiddleware; app.add_middleware(GZipMiddleware, minimum_size=500)` in `server/app.py`.
  2. In `drive-activity.ts`, separate local UI rate sampling (`RATE_WINDOW_MS = 5_000`) from network sync flushing (e.g. `30_000 ms`) so active streaming doesn't POST every 5s.
  3. Next step: avoid echoing `progress`+`history` back to the writer on every 10s tick (or move `progress`/`meta`/`posters` to cursor-based deltas).
- **Risk:** Very low for `GZipMiddleware` (transparent to `undici`/Node `fetch`, zero auth/BREACH risk on bearer-token API); low-medium for delta sync (requires client+server feature flag, matching existing `SYNC_FEATURES` pattern).

---

### 3. Shared Cache Synchronous S3 Deletes Inside `/reserve` (Exceeds 2s Client Timeout) + `has()` Writes `UPDATE touched` & Poisons LRU
- **Status:** `MEASURED` (query counts & timeout threshold) / `INFERRED` (real `t3.storageapi.dev` RTT) | **Confidence:** High
- **Locations:**
  - [server/shared_cache.py:21](../../../../server/shared_cache.py:21), [server/shared_cache.py:49-108](../../../../server/shared_cache.py:49-108)
  - [app/src/main/shared-cache.ts:278-305](../../../../app/src/main/shared-cache.ts:278-305), [app/src/main/shared-cache.ts:365-391](../../../../app/src/main/shared-cache.ts:365-391)
  - [app/src/main/rclone/prefetch.ts:690-715](../../../../app/src/main/rclone/prefetch.ts:690-715)
  - [app/src/main/playback-range-cache.ts:1254-1278](../../../../app/src/main/playback-range-cache.ts:1254-1278)
- **Evidence & Intent Check:**
  - **3a — Synchronous per-object S3 `delete_object` inside `/reserve` blows past the 2s client timeout:** Every `POST /api/cache/reserve` calls `prune(conn, item.bytes)` while holding `pg_advisory_xact_lock(17687102)`. `prune()` runs: (1) a full-table `UPDATE` shortening legacy TTLs (even though that's a one-time migration after commit `841ac81`), (2) `SELECT sum(bytes)` full scan, (3) `SELECT ... ORDER BY` full scan, and (4) **one synchronous `storage().delete_object()` HTTPS call per expired/evicted row** inside the DB transaction! Meanwhile `shared-cache.ts:279` sets `AbortSignal.timeout(2000)` and disables the entire shared cache for `30,000 ms` on timeout (`shared-cache.ts:281`). When the client aborts, the server still finishes and inserts an orphaned `ready = false` row that itself must be deleted 5 minutes later. Also, if `delete_object` throws partway through, Postgres rolls back the earlier `DELETE`s even though S3 already deleted those objects.
  - **3b — `shared.has()` calls `/lookup`, mutating `touched = now()` and poisoning LRU:** `seedPlaybackTarget` (`prefetch.ts:693-694, 714`) calls `shared.has("index", 0)` and `shared.has("start", startOffset)` (2× per already-seeded movie during the daily 24h re-check added in commit `d5e60c7`, 4× per newly seeded movie). Because `has()` hits `POST /api/cache/lookup`, every existence check runs `UPDATE shared_cache SET touched = now()` (a DB write!) AND generates a presigned S3 GET URL that is immediately discarded. Worse, **every 24 hours the daily seed verification refreshes `touched = now()` on every seeded movie in the library**, destroying actual playback LRU ordering so unwatched seeded titles appear as recently used as movies watched today.
  - **3c — Duplicate uploads & wasted partial-hit bucket download during seeding:** `/reserve` does not check if `(slot, version, ready=true, expires > now())` already exists, so concurrent devices (or repeated `writeSharedTmdb` writes) upload duplicate ciphertext up to 80 MiB. And if `seedPlaybackTarget` sees `index` missing but `start` present, `prefetchPlaybackTarget` (`playback-range-cache.ts:1254-1260`) eagerly streams the entire `start` object (up to 64–80 MiB) from the bucket into RAM and then immediately calls `disposeRangeCache` (`prefetch.ts:708`), burning bucket egress for bytes never played.
- **Reproduce:** Same `bench_server.py` command as Finding 1 (see `--- SHARED CACHE BENCHMARK ---`).
- **Before vs. Expected After:**
  - **Before (`MEASURED` with 50 ms simulated S3 RTT):**
    - `prune()` inside `/reserve`: 10 expired rows = **`535 ms`** (`10` S3 HTTP calls, `14` SQL queries); 40 expired rows = **`2,154 ms`** (`40` S3 HTTP calls -> **exceeds 2,000 ms client timeout & triggers 30s cache disable!**); 50 expired rows = **`2,719 ms`**.
    - Daily seed check of 500 movies: **`1,000` `/lookup` HTTP calls**, **`1,000` Postgres `UPDATE touched` writes**, **`1,000` wasted presigned URL generations**, and full LRU reset across all 500 movies.
  - **Expected After:**
    - Use S3 batch `delete_objects` (up to 1,000 keys in 1 HTTP call, ~`50 ms`) and run the legacy-TTL `UPDATE` once at startup (not per reserve); perform S3 deletion outside the DB transaction (or delete DB rows in a short transaction and delete S3 keys after commit / in the hourly sweep). `reserve()` latency drops to **`<20 ms`**, never tripping the 2s client timeout.
    - Add a read-only `POST /api/cache/exists` (batched up to 100 `(slot, version)` pairs, `SELECT` only, no `touched` update, no presign): 500-movie daily seed check drops from **`1,000` HTTP reqs + `1,000` DB writes -> `~10` read-only HTTP reqs + `0` DB writes**, preserving true LRU order.
    - In `/reserve`, short-circuit if `(slot, version, ready=true, expires > now())` already exists.
- **Proposed Smallest Fix:**
  1. In `shared_cache.py`, switch `prune()` from per-row `delete_object` to `delete_objects(Delete={"Objects": [...]})` in chunks of 1,000, move the legacy-TTL `UPDATE` to startup, and skip `reserve` if `(slot, version, ready=true, expires > now())` already exists.
  2. Add a read-only `touch: bool = True` field (or `/exists` endpoint) in `shared_cache.py` and pass `touch: false` from `shared-cache.ts:has()`.
- **Risk:** Low. Backward-compatible if `touch` defaults to `True` on `/lookup`.

---

### 4. Global `pg_advisory_xact_lock(17687101)` Serializes All Endpoints Behind N+1 `_reconcile_library` Writes
- **Status:** `MEASURED` (queries & live uvicorn contention) / `INFERRED` (production DB RTT) | **Confidence:** High | **Tags:** `recheck after commit`
- **Locations:**
  - [server/app.py:36-45](../../../../server/app.py:36-45) (`db_connection` global lock)
  - [server/app.py:735-742](../../../../server/app.py:735-742) (`/health`), [server/app.py:868-875](../../../../server/app.py:868-875) (`/api/meta/lookup`), [server/app.py:938-943](../../../../server/app.py:938-943) (`/api/descriptions/lookup`)
  - [server/app.py:1138-1166](../../../../server/app.py:1138-1166), [server/app.py:1573-1583](../../../../server/app.py:1573-1583) (`_reconcile_library` N+1 loop + unconditional `kv_state` writes)
  - Also N+1 loops in `heartbeat_transfers` (`app.py:420-436`), `_seed_catalogue` (`app.py:965-1135`), `_migrate_desktop` (`app.py:1532-1565`), `_migrate_watchlist` (`app.py:1760-1820`), `_migrate_playback_settings` (`app.py:1870-1910`).
- **Evidence & Intent Check:**
  - `db_connection()` unconditionally runs `SELECT pg_advisory_xact_lock(17687101)` on **every endpoint in `app.py`**, even pure reads (`/health`, `/api/meta/lookup`, `/api/descriptions/lookup`, `/api/drive-activity`, idle `/api/sync/exchange`). This collapses the 8-connection Postgres pool (`max_size=8`) to **concurrency = 1**.
  - Meanwhile, `_reconcile_library` runs `upsert_library_file(item)` in a Python `for` loop — 1 SQL round-trip per movie — AND unconditionally updates `kv_state` keys (`remote`, `syncedAt`, `seededFromMeta`, `space`) without `WHERE value IS DISTINCT FROM EXCLUDED.value`, firing `lumex_bump_kv_revision()` and forcing every client to re-download the entire `library` table even when **0 files changed** during a Drive scan!
- **Reproduce:**
  ```bash
  REPORT_DIR="<scratch>/reports"
  LUMEX_WORKTREE="$PWD" "$REPORT_DIR/.venv/bin/python" "$REPORT_DIR/bench/bench_uvicorn.py"
  ```
- **Before vs. Expected After:**
  - **Before (`MEASURED` on live `uvicorn` @ 1.0 ms DB RTT):**
    - `/api/library/reconcile` (500 files, 0 removed): **`509` SQL queries** (`505` writes), **`651.8 ms`** lock hold; 2,000 files = **`2,009` SQL queries** (`~2.0–4.0 s` at 1–2 ms RTT).
    - Concurrent requests blocked behind that single lock:
      - `GET /health`: **`3.2 ms -> 602.2 ms`** (`188×` slower).
      - `GET /api/meta/lookup`: **`3.5 ms -> 604.6 ms`** (`173×` slower).
      - `GET /api/transfers`: **`4.6 ms -> 608.2 ms`** (`132×` slower).
  - **Expected After:**
    - Use a read-only connection helper (no advisory lock) for `/health`, `/api/meta/lookup`, `/api/descriptions/lookup`, `/api/drive-activity`, `/api/transfers`, `/api/diagnostics/playback`, and idle `exchange` (`operations == []`).
    - Batch `_reconcile_library` into a single `INSERT INTO library_files ... SELECT * FROM unnest(...)` + `DELETE FROM library_files WHERE path = ANY(%s)` + `WHERE kv_state.value IS DISTINCT FROM EXCLUDED.value` (don't bump `library` revision on `syncedAt`-only scans when files didn't change, or keep `syncedAt` out of the `library` revision trigger).
    - Query count for 2,000-movie reconcile drops from **`2,009 -> ~8` queries (-99.6%)**, lock hold time drops from **`~2,000 ms -> ~10 ms`**, and concurrent reads see **`0 ms` lock blocking**.
- **Proposed Smallest Fix:** Split `db_connection(write_lock: bool = True)` so read-only routes pass `write_lock=False`, and replace the `for item` loop in `_reconcile_library` with a single `unnest` upsert (or `cur.executemany` with psycopg3 pipelining).
- **Risk:** Low. Read-only queries under Postgres MVCC (`READ COMMITTED`) already see a consistent snapshot without an exclusive advisory lock.

---

### 5. Web Share Missing Caddy Compression (`encode`), Uncompressed `856 KiB` `Inter.ttf` + `1–4 MiB` `/api/library` Under `no-store`, and `buildLibrary()` `fs.existsSync` Main-Thread Storm
- **Status:** `MEASURED` (sizes, gzip/brotli, APFS `existsSync`) / `INFERRED` (Windows NTFS multiplier) | **Confidence:** High | **Tags:** `recheck after commit`, partial `owner decision`
- **Locations:**
  - [deploy/windows/web-share/caddy/lumex-boundary.caddy:70-260](../../../../deploy/windows/web-share/caddy/lumex-boundary.caddy:70-260) (no `encode` directive)
  - [gateway/src/gateway.mjs:33-36,55,485-491](../../../../gateway/src/gateway.mjs:33-36) (`Cache-Control: no-store` on everything, including `/assets/fonts/Inter.ttf`)
  - [app/src/main/web-share-viewer-server.ts:183,241-271](../../../../app/src/main/web-share-viewer-server.ts:183) (per-request `fs.readFile`, no ETag/304)
  - [app/src/main/web-share-host.ts:624-631](../../../../app/src/main/web-share-host.ts:624-631), [app/src/main/web-share-tmdb.ts:207-244](../../../../app/src/main/web-share-tmdb.ts:207-244), [app/src/main/web-share-host-posters.ts:100-112](../../../../app/src/main/web-share-host-posters.ts:100-112)
- **Evidence & Intent Check:**
  - **5a — No HTTP compression in Caddy (`lumex-boundary.caddy`) + huge `Inter.ttf` (`856 KiB`):** Every HTML, JS, CSS, font, JSON (`/api/library`, `/api/movie/:id`), HLS `.m3u8`, and `.vtt` subtitle travels uncompressed over the owner's residential uplink. And because `gateway.mjs:55` sets `Cache-Control: no-store` on every response (deliberate for private content per `gateway/README.md:94`), browsers re-download `Inter.ttf` (`856.0 KiB`) + all JS/CSS on **every single page load and reload**!
  - **5b — `buildLibrary()` synchronous `fs.existsSync` storm:** Although `web-share-tmdb.ts:220` explicitly notes that checking cast photo files per movie would slow every library request, `buildLibrary()` + `resolveRichMovieMeta()` still execute `fs.existsSync` across `jpg`/`png`/`webp` for `poster` + `backdrop` (**checked twice**: once via `artUrl("backdrop")` and again at `backdrops[0]`) + `card-backdrop` + `logo` + `backdrops[1..4]` = up to **27 synchronous `stat` calls per movie** on the Electron main thread on every `GET /api/library`.
- **Reproduce:**
  ```bash
  REPORT_DIR="<scratch>/reports"
  LUMEX_WORKTREE="$PWD" node "$REPORT_DIR/bench/bench_gateway_host.mjs"
  ```
- **Before vs. Expected After (`MEASURED`):**
  - **Compression on Caddy (`encode zstd gzip` excluding `/login` HTML to avoid BREACH on CSRF token):**
    - `GET /api/library` (500 movies): **`1,031.4 KiB` raw -> `49.2 KiB` gzip (-95.2%)**.
    - `GET /api/library` (2,000 movies): **`4,152.7 KiB` raw -> `195.2 KiB` gzip (-95.3%)**.
    - `GET /` static assets + `Inter.ttf`: **`1,165.5 KiB` raw -> `531.9 KiB` gzip (-54.4%) / `487.9 KiB` brotli (-58.1%)**.
    - `GET /player` static assets + `Inter.ttf` (excl. `hls.min.js`): **`1,186.3 KiB` raw -> `543.0 KiB` gzip (-54.2%) / `497.1 KiB` brotli (-58.1%)**.
    - `Inter.ttf` alone: **`856.0 KiB` raw** -> `407.6 KiB` brotli (or `~300 KiB` as native WOFF2).
  - **`buildLibrary()` disk checks (70% cached library):**
    - 500 movies: **`8,250` `fs.existsSync` calls (`20.22 ms` on macOS APFS)** -> 2× `readdirSync` into `Set` = **`2.53 ms` (8.0× faster)**.
    - 2,000 movies: **`33,000` `fs.existsSync` calls (`88.93 ms` on macOS APFS)** -> **`12.30 ms` (7.2× faster)**. On Windows NTFS (where production Web Share runs), `stat` calls are typically 5–10× slower (**INFERRED: `~100–900 ms` main-thread stall per `/api/library`**).
- **Proposed Smallest Fix:**
  1. In `web-share-host.ts` + `web-share-tmdb.ts`, snapshot `new Set(fs.readdirSync(cacheDir))` once per `buildLibrary()` call (and deduplicate `backdrops[0]` vs `artUrl("backdrop")`).
  2. In `deploy/windows/web-share/caddy/lumex-boundary.caddy`, add `encode zstd gzip` scoped to non-CSRF routes (`/assets/*`, `/api/library`, `/api/movie/*`, `/s/*/hls/*/*.m3u8`, `/s/*/subs/*`) and ship `Inter.woff2` alongside/instead of `Inter.ttf`.
  3. **Owner decision (security vs. performance):** Allowing `Cache-Control: public, max-age=86400` (or `no-cache` + `ETag`) ONLY on public static UI assets (`/assets/*`, which hold zero user/library data) would eliminate ~1.1 MiB of repeat downloads on every page navigation while keeping `no-store` on all HTML, `/api/*`, posters, and art.
- **Risk:** Low for `readdirSync` `Set` and scoped Caddy `encode` (keeping `/login` uncompressed preserves BREACH safety; keep `flush_interval 10ms` for streaming media). Changing `no-store` on `/assets/*` requires updating `gateway/README.md` and `gateway/test/gateway.test.mjs` (**owner decision**).

---

### 6. Unbounded Postgres Table Growth & Orphaned `media_meta` Payloads
- **Status:** `INFERRED` | **Confidence:** High | **Tags:** `recheck after commit`, **`owner decision`** (data deletion/retention)
- **Locations:**
  - [server/app.py:72-76](../../../../server/app.py:72-76), [server/app.py:2009-2011](../../../../server/app.py:2009-2011) (`sync_receipts` never pruned)
  - [server/app.py:165-177](../../../../server/app.py:165-177), [server/app.py:854](../../../../server/app.py:854) (`watch_history` never pruned despite `LIMIT 200` read)
  - [server/app.py:132-137](../../../../server/app.py:132-137), [server/app.py:833-835](../../../../server/app.py:833-835), [server/app.py:1170-1174](../../../../server/app.py:1170-1174) (`media_meta` orphans never removed on replace/remove, and always returned in full `meta` sync)
  - [server/app.py:139-152](../../../../server/app.py:139-152) (`movie_descriptions`, `posters` never pruned)
- **Evidence & Intent Check:**
  - `drive_activity_receipts` is pruned after 48 hours (`app.py:381`) and `playback_diagnostics` is capped at 1,000 rows (`app.py:310`), so retention bounds are already an established pattern in `server/app.py`.
  - In contrast, `sync_receipts` has **no `DELETE` statement anywhere** and no index on `applied_at`. Watching 1 two-hour movie/day (360 saves/hr × 2h = 720 progress mutations/day) inserts **~262,800 rows/year** into `sync_receipts` permanently.
  - `remove_library_file()` (`app.py:1170-1174`) and `_reconcile_library()` delete from `library_files` and `movie_folder_members`, but leave old `media_meta` rows behind; likewise replacing a file (new `size`/`mod_time`) creates a new `cache_key` without removing the old `cache_key` for that `path`. `_read_state("meta")` then sends every orphaned row to every client forever.
- **Before vs. Expected After (1-year assumption: 1 movie/day, 10% library churn/yr):**
  - **Before (`INFERRED`):** `sync_receipts` grows by `~260k–300k rows/yr` (~25–40 MiB/yr table+index); orphaned `media_meta` inflates every `meta` sync by ~10%+/yr; `watch_history` grows without bound even though only 200 rows are ever read.
  - **Expected After:** Prune `sync_receipts` older than e.g. 30–90 days in a daily/hourly sweep (with an index on `applied_at`), delete stale `media_meta` rows when `upsert_library_file`/`remove_library_file` replaces or removes a path, and optionally cap `watch_history` if older entries are not needed.
- **Proposed Smallest Fix:** Add `CREATE INDEX IF NOT EXISTS idx_sync_receipts_applied_at ON sync_receipts(applied_at)` and periodic pruning (e.g. >30 days); delete stale `media_meta` entries for replaced/removed paths (`WHERE path = %s AND cache_key <> %s`).
- **Risk:** Medium — **owner decision required** before deleting historical `sync_receipts` (must exceed max offline device outbox age, e.g. 30–90 days), `watch_history`, or cached `posters`/`movie_descriptions`.

---

### 7. Gateway `viewerIsListening()` Opens & Destroys a Raw TCP Socket per Page Request, Amplified by `remote-host.ts` 30s Idle Probes
- **Status:** `MEASURED` | **Confidence:** High
- **Locations:**
  - [gateway/src/gateway.mjs:391-403](../../../../gateway/src/gateway.mjs:391-403), [gateway/src/gateway.mjs:479-481](../../../../gateway/src/gateway.mjs:479-481)
  - [app/src/main/remote-host.ts:76](../../../../app/src/main/remote-host.ts:76), [app/src/main/remote-host.ts:845-865](../../../../app/src/main/remote-host.ts:845-865), [app/src/main/remote-host.ts:901-922](../../../../app/src/main/remote-host.ts:901-922)
- **Evidence & Intent Check:**
  - `gateway.mjs:479` calls `viewerIsListening()` on every `GET /`, `GET /player`, and `GET /login`, which opens a fresh TCP connection to `127.0.0.1:47102` and immediately calls `socket.destroy()` on `connect`. For authenticated `GET /` and `GET /player`, the gateway immediately makes a second proxied HTTP request to `:47102` anyway!
  - Meanwhile, a connected idle remote desktop app (`remote-host.ts:76`) runs `probe(false)` every `30,000 ms` (`idleCheckMs`), making **two HTTPS requests** (`GET /api/session` + `GET /login`) every 30s = **`240 HTTPS req/hr`** through Caddy (240 Caddy JSON access log entries/hr) + **`120` raw TCP connect+destroy probes/hr** to `:47102`.
- **Reproduce:** Same `bench_gateway_host.mjs` command as Finding 5 (see `--- 3. GATEWAY LIVE LOOPBACK BENCHMARK ---`).
- **Before vs. Expected After:**
  - **Before (`MEASURED`):** `20` `GET /login` requests opened **`20` raw TCP connections** on `:47102` (`0` HTTP requests); 1 idle remote desktop app generates **`240 HTTPS req/hr`** + **`120` raw TCP probes/hr**.
  - **Expected After:** Memoize `viewerIsListening()` for 2–3 seconds and skip it for authenticated `GET /` and `GET /player` (let `proxy()` handle 503 via its existing `up.on("error")` handler); raise `remote-host.ts` `idleCheckMs` to `120_000 ms` (or expose host availability on `GET /api/session` so `probe()` needs 1 request instead of 2). Drops idle remote-app traffic from **`240 -> 30–60 req/hr` (-75% to -87.5%)**.
- **Proposed Smallest Fix:** Cache `viewerIsListening()` for `2,000 ms` in `gateway.mjs` (and only call it for `login-page` or unauthenticated `page` redirects), and increase `idleCheckMs` in `remote-host.ts` to `120_000 ms`.
- **Risk:** Low (worst case: a 2s stale 503/200 on `/login` right after Browser Access toggles).

---

### 8. Missing Postgres Indexes & `FOR EACH ROW` Revision Trigger Amplification
- **Status:** `MEASURED` (trigger counts) / `INFERRED` (Postgres query plans) | **Confidence:** Medium-High | **Tags:** `recheck after commit`
- **Locations:**
  - [server/shared_cache.py:21](../../../../server/shared_cache.py:21)
  - [server/app.py:72-76,165-177,225-242,1311](../../../../server/app.py:225-242)
- **Evidence & Intent Check:**
  - `shared_cache` has only `shared_cache_slot(slot)`. `lookup` filters `(slot, version) WHERE ready AND expires > now()`, and `prune` scans `(created, expires, kind, touched)`.
  - `watch_history` has no index on `path` (`rename_movie` runs `UPDATE watch_history SET path = %s WHERE path = %s`).
  - `FOR EACH ROW` triggers on all 11 synced tables run `INSERT INTO sync_revisions ... ON CONFLICT DO UPDATE` once **per affected row** (`504`–`2,004` trigger writes during `_reconcile_library` or `_seed_catalogue` instead of `1`!). Note: `FOR EACH ROW` was likely chosen so a 0-row `UPDATE ... WHERE IS DISTINCT FROM` does not spuriously bump the revision; however, Postgres `FOR EACH STATEMENT` triggers with `REFERENCING NEW TABLE` / `OLD TABLE` (checking `EXISTS (SELECT 1 FROM new_rows)`) or explicit revision bumps after bulk statements achieve both 0-row safety and O(1) revision writes.
- **Before vs. Expected After:**
  - **Before (`MEASURED`):** `504`–`2,004` `sync_revisions` row updates per bulk reconcile/seed; full-table scans on `shared_cache` during every `prune` and `watch_history` during rename.
  - **Expected After:** `1` `sync_revisions` update per bulk statement; composite index `shared_cache(slot, version) WHERE ready`, index `shared_cache(expires)`, and `watch_history(path)`.
- **Proposed Smallest Fix:** Add the missing `CREATE INDEX IF NOT EXISTS` statements in `server/app.py` and `server/shared_cache.py` (additive migration).
- **Risk:** Very low (small tables; `IF NOT EXISTS` additive indexes).

---

## Rejected / Disproved Ideas

1. **Lowering Argon2id parameters (`m=65536 KiB, t=3, p=1`) in [gateway/src/config.mjs:23](../../../../gateway/src/config.mjs:23):**
   - **MEASURED:** `91.2 ms` hash / `87.4 ms` verify on this machine. Only runs on interactive password logins (capped at 2 concurrent, 30/min globally) and intentionally exceeds OWASP baseline (`gateway/README.md:113`). **Keep as-is.**
2. **Media bytes relayed unnecessarily through paid Railway egress:**
   - Verified across `server/`, `gateway/`, `deploy/`, and `app/src/main/`: desktop playback streams directly from cloud storage via local `rclone`, and Web Share streams directly from the owner's Windows host via Caddy (Cloudflare DNS-only, `proxied: false`). Only the opt-in encrypted 10 GB preload bucket (`t3.storageapi.dev`) stores media slices, accessed directly via presigned URLs (never proxied through `server/app.py`). The only avoidable bucket transfer waste is covered in Finding 3c.
3. **Gateway `reloadPasswordIfChanged()` `fs.statSync` every 5s (`gateway.mjs:238,567`) and `devices.json` write on `redeem()` (`sessions.mjs:280`):**
   - 1 `statSync` every 5s is negligible (<0.05 ms); `redeem()` only runs on session restore (at most once per 30-min idle expiry or restart).
4. **`web-share-management.ts` making 2 loopback calls (`GET /health` + `GET /sessions`) and reading `management-key.txt` per call:**
   - Triggered only on manual Sharing settings UI views (`ipc/sharing.ts:91`), not on a background timer.
5. **Cloud lookup calls in `media-descriptions.ts` and `media-probe.ts`:**
   - Both check in-memory and local disk caches first and only hit Railway on a local miss, avoiding much slower TMDB API and Drive `ffprobe` trips.
6. **Removing `Cache-Control: no-store` from authenticated `/api/library`, `/api/poster/:id`, or `/api/art/:id/:kind`:**
   - Explicitly enforced by `gateway/README.md:94` and `gateway/test/gateway.test.mjs:53,162` so private library metadata/artwork does not persist in shared-computer browser caches. Kept out of automatic fixes; only public `/assets/*` caching is flagged as an **owner decision** in Finding 5.

---

## What Could Not Be Measured Locally

1. **Real PostgreSQL `EXPLAIN ANALYZE`, WAL volume, autovacuum overhead, and Railway private-network RTT:** Neither `postgres` nor `docker` is installed locally. Query counts, lock serialization, and payload sizes were **MEASURED** running real `server/app.py` and `uvicorn` against an instrumented in-memory DB shim; absolute DB RTT latency (`0.5–2.0 ms`) and Postgres disk/WAL growth are **INFERRED**.
2. **Real `t3.storageapi.dev` S3 `delete_object` RTT:** Local benchmark modeled 50 ms/delete; actual latency depends on Railway region/bucket latency (**INFERRED**).
3. **Windows NTFS `fs.existsSync` latency for `buildLibrary()`:** Measured on macOS APFS (`20.2` / `88.9 ms` for 500 / 2,000 movies); Windows NTFS is typically 5–10× slower for thousands of `stat` syscalls (**INFERRED**).
4. **Vendored `hls.min.js` size on `/player`:** `app/node_modules` and `app/dist` are not built in this clean worktree, so `/player` uncompressed transfer size (`1,186.3 KiB`) is a conservative lower bound.
5. **Uncommitted main-checkout diffs:** Findings in files modified in `the main checkout` are marked `recheck after commit`.
