#!/usr/bin/env python3
"""
lumex-sync — Lightweight FastAPI + PostgreSQL sync backend for lumex.
Syncs movie overrides, archive state, watch history, playback progress,
ffprobe metadata cache, poster cache, and library index across devices.
"""

from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
import asyncio
import remote_control
import shared_cache
import hmac
import json
import logging
import os
import re
import uuid
from typing import Annotated, Any, Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from pydantic import AwareDatetime, BaseModel, Field

DATABASE_URL = os.environ.get("DATABASE_URL", "").strip()
SYNC_TOKEN = os.environ.get("LUMEX_SYNC_TOKEN", "").strip()

pool: ConnectionPool | None = None
transaction_connection = ContextVar("sync_transaction", default=None)
BASE_SYNC_DOMAINS = ("library", "overrides", "meta", "posters", "preferences", "progress", "history",
                     "folders", "watchlist", "discover")
SYNC_DOMAINS = (*BASE_SYNC_DOMAINS, "playbackSettings")


@contextmanager
def db_connection():
    """Nested API operations share the exchange transaction; pool contexts commit on success."""
    current = transaction_connection.get()
    if current is not None:
        yield current
    else:
        assert pool is not None
        with pool.connection() as conn:
            # Serialize exchanges and migrations.
            conn.execute("SELECT pg_advisory_xact_lock(17687101)")
            yield conn


SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS playback_diagnostics (
    id UUID PRIMARY KEY,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    event JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS playback_diagnostics_received_idx ON playback_diagnostics (received_at DESC, id DESC);
CREATE TABLE IF NOT EXISTS drive_activity (
    minute_ms BIGINT PRIMARY KEY,
    read_bytes BIGINT NOT NULL DEFAULT 0,
    upload_bytes BIGINT NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS drive_activity_receipts (
    event_id UUID PRIMARY KEY,
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS drive_activity_receipts_received_idx ON drive_activity_receipts (received_at);
CREATE TABLE IF NOT EXISTS active_transfers (
    device_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    device_name TEXT NOT NULL DEFAULT '',
    payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (device_id, job_id)
);
CREATE INDEX IF NOT EXISTS active_transfers_expires_idx ON active_transfers (expires_at);
CREATE TABLE IF NOT EXISTS sync_receipts (
    mutation_id UUID PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS library_files (
    path TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    size BIGINT NOT NULL DEFAULT 0,
    mod_time TEXT NOT NULL DEFAULT '',
    mime_type TEXT NOT NULL DEFAULT '',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE library_files ADD COLUMN IF NOT EXISTS provider_id TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS overrides (
    path TEXT PRIMARY KEY,
    title TEXT,
    year TEXT,
    poster TEXT,
    archived BOOLEAN NOT NULL DEFAULT FALSE,
    favorite BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE overrides ADD COLUMN IF NOT EXISTS favorite BOOLEAN NOT NULL DEFAULT FALSE;
-- Manual movie/episode classification ({"kind": "movie"} or a full episode). NULL means auto-detect.
ALTER TABLE overrides ADD COLUMN IF NOT EXISTS media JSONB;
ALTER TABLE overrides ADD COLUMN IF NOT EXISTS markers JSONB;

CREATE TABLE IF NOT EXISTS movie_folders (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    kind TEXT,
    deleted BOOLEAN NOT NULL DEFAULT FALSE
);
ALTER TABLE movie_folders ADD COLUMN IF NOT EXISTS kind TEXT;
CREATE TABLE IF NOT EXISTS movie_folder_members (
    folder_id UUID NOT NULL REFERENCES movie_folders(id),
    path TEXT NOT NULL,
    PRIMARY KEY (folder_id, path)
);
CREATE INDEX IF NOT EXISTS idx_movie_folder_members_path ON movie_folder_members(path);

CREATE TABLE IF NOT EXISTS watchlist_items (
    id TEXT PRIMARY KEY,
    tmdb_id INTEGER,
    title TEXT NOT NULL,
    original_title TEXT NOT NULL DEFAULT '',
    year TEXT NOT NULL DEFAULT '',
    poster_url TEXT NOT NULL DEFAULT '',
    rating DOUBLE PRECISION,
    note TEXT NOT NULL DEFAULT '',
    added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sort_order INTEGER NOT NULL DEFAULT 0,
    deleted BOOLEAN NOT NULL DEFAULT FALSE,
    event_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS discover_feedback (
    tmdb_id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    liked BOOLEAN NOT NULL DEFAULT FALSE,
    title TEXT NOT NULL DEFAULT '',
    year TEXT NOT NULL DEFAULT '',
    poster_url TEXT NOT NULL DEFAULT '',
    deleted BOOLEAN NOT NULL DEFAULT FALSE,
    event_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS media_meta (
    cache_key TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    meta JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_media_meta_path ON media_meta(path);
-- When the cleanup first saw metadata whose movie is gone from the library.
CREATE TABLE IF NOT EXISTS removed_media (
    path TEXT PRIMARY KEY,
    since TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS movie_descriptions (
    description_key TEXT PRIMARY KEY,
    description JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS posters (
    poster_key TEXT PRIMARY KEY,
    poster_url TEXT,
    title TEXT,
    year TEXT,
    source TEXT,
    ts BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS movie_progress (
    path TEXT PRIMARY KEY,
    position_sec DOUBLE PRECISION NOT NULL DEFAULT 0,
    duration_sec DOUBLE PRECISION,
    watched BOOLEAN NOT NULL DEFAULT FALSE,
    play_count INTEGER NOT NULL DEFAULT 0,
    last_played_at TIMESTAMPTZ,
    device TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS watch_history (
    id BIGSERIAL PRIMARY KEY,
    path TEXT NOT NULL,
    title TEXT,
    device TEXT,
    duration_sec DOUBLE PRECISION,
    position_sec DOUBLE PRECISION,
    played_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_watch_history_played_at ON watch_history(played_at DESC);
ALTER TABLE movie_progress ADD COLUMN IF NOT EXISTS session_id TEXT;
ALTER TABLE movie_progress ADD COLUMN IF NOT EXISTS event_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE watch_history ADD COLUMN IF NOT EXISTS session_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_watch_history_session ON watch_history(session_id) WHERE session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS movie_playback_settings (
    path TEXT PRIMARY KEY,
    audio JSONB,
    subtitle JSONB,
    event_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Names given to audio and subtitle tracks. An empty name marks a removed one, so an older rename
-- arriving late from another device cannot bring it back.
CREATE TABLE IF NOT EXISTS movie_track_names (
    path TEXT NOT NULL,
    track_key TEXT NOT NULL,
    type TEXT NOT NULL,
    track JSONB NOT NULL,
    name TEXT NOT NULL,
    event_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (path, track_key)
);

CREATE TABLE IF NOT EXISTS kv_state (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Transactional revisions let idle polls skip reading the underlying tables.
CREATE TABLE IF NOT EXISTS sync_revisions (
    domain TEXT PRIMARY KEY,
    revision BIGINT NOT NULL DEFAULT 0
);
CREATE OR REPLACE FUNCTION lumex_bump_revision() RETURNS trigger AS $$
BEGIN
    INSERT INTO sync_revisions (domain, revision) VALUES (TG_ARGV[0], 1)
    ON CONFLICT (domain) DO UPDATE SET revision = sync_revisions.revision + 1;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION lumex_bump_kv_revision() RETURNS trigger AS $$
DECLARE changed_key TEXT;
BEGIN
    IF TG_OP = 'DELETE' THEN changed_key := OLD.key; ELSE changed_key := NEW.key; END IF;
    IF changed_key LIKE 'preference:%' THEN
        INSERT INTO sync_revisions (domain, revision) VALUES ('preferences', 1)
        ON CONFLICT (domain) DO UPDATE SET revision = sync_revisions.revision + 1;
    ELSIF changed_key LIKE 'playbackSettings:%' THEN
        INSERT INTO sync_revisions (domain, revision) VALUES ('playbackSettings', 1)
        ON CONFLICT (domain) DO UPDATE SET revision = sync_revisions.revision + 1;
    ELSIF changed_key IN ('remote', 'syncedAt', 'seededFromMeta', 'space') THEN
        INSERT INTO sync_revisions (domain, revision) VALUES ('library', 1)
        ON CONFLICT (domain) DO UPDATE SET revision = sync_revisions.revision + 1;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
"""

REVISION_TABLES = {"library_files": "library", "overrides": "overrides", "media_meta": "meta",
                   "posters": "posters", "movie_progress": "progress", "watch_history": "history",
                   "movie_folders": "folders", "movie_folder_members": "folders",
                   "watchlist_items": "watchlist", "discover_feedback": "discover",
                   "movie_playback_settings": "playbackSettings", "movie_track_names": "playbackSettings"}


def _init_db():
    assert pool is not None
    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(SCHEMA_SQL)
            cur.execute(shared_cache.SCHEMA)
            cur.execute(remote_control.SCHEMA)
            # Names below are code-owned constants, never request parameters.
            for table, domain in REVISION_TABLES.items():
                cur.execute(f"DROP TRIGGER IF EXISTS lumex_revision ON {table}")
                cur.execute(f"CREATE TRIGGER lumex_revision AFTER INSERT OR UPDATE OR DELETE ON {table} "
                            f"FOR EACH ROW EXECUTE FUNCTION lumex_bump_revision('{domain}')")
                cur.execute(f"DROP TRIGGER IF EXISTS lumex_revision_truncate ON {table}")
                cur.execute(f"CREATE TRIGGER lumex_revision_truncate AFTER TRUNCATE ON {table} "
                            f"FOR EACH STATEMENT EXECUTE FUNCTION lumex_bump_revision('{domain}')")
            cur.execute("DROP TRIGGER IF EXISTS lumex_revision ON kv_state")
            cur.execute("CREATE TRIGGER lumex_revision AFTER INSERT OR UPDATE OR DELETE ON kv_state "
                        "FOR EACH ROW EXECUTE FUNCTION lumex_bump_kv_revision()")
            for domain in ("library", "preferences", "playbackSettings"):
                cur.execute(f"DROP TRIGGER IF EXISTS lumex_revision_truncate_{domain} ON kv_state")
                cur.execute(f"CREATE TRIGGER lumex_revision_truncate_{domain} AFTER TRUNCATE ON kv_state "
                            f"FOR EACH STATEMENT EXECUTE FUNCTION lumex_bump_revision('{domain}')")


CLEANUP_BATCH = 1000
OLD_ROWS = (
    # Stops a queued edit from being applied twice, so this must outlast any computer's time offline.
    """DELETE FROM sync_receipts WHERE mutation_id IN (
        SELECT mutation_id FROM sync_receipts WHERE applied_at < NOW() - INTERVAL '1 year' LIMIT %s)""",
    # The apps show the newest 200 plays, however old. Resume points and play counts live in movie_progress.
    """DELETE FROM watch_history WHERE id IN (
        SELECT id FROM (SELECT id, played_at FROM watch_history ORDER BY played_at DESC OFFSET 200) older
        WHERE played_at < NOW() - INTERVAL '1 year' LIMIT %s)""",
    # Movies gone from the library for a year.
    """DELETE FROM media_meta WHERE cache_key IN (
        SELECT m.cache_key FROM media_meta m JOIN removed_media r ON r.path = m.path
        WHERE GREATEST(r.since, m.updated_at) < NOW() - INTERVAL '1 year' LIMIT %s)""",
    # Earlier versions of a file that was replaced.
    """DELETE FROM media_meta WHERE cache_key IN (
        SELECT m.cache_key FROM media_meta m JOIN library_files f ON f.path = m.path
        WHERE m.updated_at < NOW() - INTERVAL '1 year'
          AND m.cache_key <> f.path || '|' || f.size || '|' || f.mod_time
          AND EXISTS (SELECT 1 FROM media_meta n WHERE n.path = m.path AND n.updated_at > m.updated_at) LIMIT %s)""",
)


def delete_old_rows():
    """Drops year-old bookkeeping. Small batches, so a waiting sync gets its turn in between."""
    with db_connection() as conn:
        conn.execute("DELETE FROM removed_media r WHERE EXISTS (SELECT 1 FROM library_files f WHERE f.path = r.path)"
                     " OR NOT EXISTS (SELECT 1 FROM media_meta m WHERE m.path = r.path)")
        conn.execute("""INSERT INTO removed_media (path) SELECT DISTINCT path FROM media_meta m
            WHERE NOT EXISTS (SELECT 1 FROM library_files f WHERE f.path = m.path) ON CONFLICT DO NOTHING""")
    for statement in OLD_ROWS:
        while True:
            with db_connection() as conn:
                if conn.execute(statement, (CLEANUP_BATCH,)).rowcount < CLEANUP_BATCH:
                    break


async def daily_cleanup():
    while True:
        try:
            await asyncio.to_thread(delete_old_rows)
        except Exception:
            logging.exception("Deleting old rows failed, retrying in a day")
        await asyncio.sleep(24 * 3600)


def cache_connection():
    """No exchange lock: for the shared cache, remote control and single-statement reads."""
    assert pool is not None
    return pool.connection()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global pool
    if not DATABASE_URL:
        raise RuntimeError("DATABASE_URL environment variable is not set")
    pool = ConnectionPool(
        conninfo=DATABASE_URL,
        min_size=1,
        max_size=8,
        kwargs={"row_factory": dict_row},
    )
    _init_db()
    cleanups = [asyncio.create_task(daily_cleanup())]
    if shared_cache.BUCKET:
        cleanups.append(asyncio.create_task(shared_cache.cleanup(cache_connection)))
    try:
        yield
    finally:
        for cleanup in cleanups:
            cleanup.cancel()
        await asyncio.gather(*cleanups, return_exceptions=True)
        if pool is not None:
            pool.close()
            pool = None


app = FastAPI(title="lumex-sync", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
# Library and history replies shrink about tenfold. The default level 9 costs more CPU for 3% less.
app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=6)


def require_auth(authorization: str | None = Header(default=None)):
    if not SYNC_TOKEN:
        raise HTTPException(status_code=503, detail="LUMEX_SYNC_TOKEN is not configured")
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing Bearer token")
    token = authorization[7:].strip()
    if not hmac.compare_digest(token, SYNC_TOKEN):
        raise HTTPException(status_code=401, detail="Invalid token")


app.include_router(shared_cache.routes(cache_connection), prefix="/api/cache", dependencies=[Depends(require_auth)])
app.include_router(remote_control.routes(cache_connection), prefix="/api/remote-control", dependencies=[Depends(require_auth)])


class PlaybackDiagnostic(BaseModel):
    id: uuid.UUID
    occurredAt: AwareDatetime
    path: str = Field(min_length=1, max_length=2048)
    status: int = Field(ge=400, le=599)
    reason: Literal["drive-quota", "drive-rate-limit", "drive-not-found", "drive-access",
                    "object-not-found", "open-failed", "unknown", "backend-unavailable", "backend-connection"]
    backend: Literal["direct", "vfs"]
    method: Literal["HEAD", "GET"]
    range: str = Field(pattern=r"^(?:bytes=\d{0,20}-\d{0,20})?$")
    device: str = Field(max_length=255)
    version: str = Field(max_length=64)


@app.post("/api/diagnostics/playback", status_code=204, dependencies=[Depends(require_auth)])
def store_playback_diagnostics(events: Annotated[list[PlaybackDiagnostic], Field(min_length=1, max_length=25)]):
    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.executemany(
                "INSERT INTO playback_diagnostics (id, event) VALUES (%s, %s) ON CONFLICT (id) DO NOTHING",
                [(event.id, Jsonb(event.model_dump(mode="json"))) for event in events],
            )
        conn.execute("""DELETE FROM playback_diagnostics
                        WHERE id IN (SELECT id FROM playback_diagnostics
                                     ORDER BY received_at DESC, id DESC OFFSET 1000)""")


@app.get("/api/diagnostics/playback", dependencies=[Depends(require_auth)])
def list_playback_diagnostics(limit: int = Query(default=50, ge=1, le=200)):
    with db_connection() as conn:
        rows = conn.execute("""SELECT received_at, event FROM playback_diagnostics
                               ORDER BY received_at DESC, id DESC LIMIT %s""", (limit,)).fetchall()
    return {"events": [{**row["event"], "receivedAt": _iso(row["received_at"])} for row in rows]}


DRIVE_ACTIVITY_MINUTE_MS = 60_000
DRIVE_ACTIVITY_DAY_MS = 24 * 60 * DRIVE_ACTIVITY_MINUTE_MS
DRIVE_ACTIVITY_FUTURE_TOLERANCE_MS = 5 * DRIVE_ACTIVITY_MINUTE_MS


class DriveActivityBucket(BaseModel):
    minute: int = Field(ge=0)
    read: int = Field(default=0, ge=0, le=10**15)
    upload: int = Field(default=0, ge=0, le=10**15)


class DriveActivityEvent(BaseModel):
    id: uuid.UUID
    buckets: list[DriveActivityBucket] = Field(min_length=1, max_length=1500)


class DriveActivitySyncRequest(BaseModel):
    events: list[DriveActivityEvent] = Field(default_factory=list, max_length=100)


def _read_drive_activity_buckets(conn, cutoff_ms: int, max_minute_ms: int) -> list[dict[str, int]]:
    rows = conn.execute(
        """SELECT minute_ms, read_bytes, upload_bytes
           FROM drive_activity
           WHERE minute_ms + %s > %s AND minute_ms <= %s
           ORDER BY minute_ms ASC""",
        (DRIVE_ACTIVITY_MINUTE_MS, cutoff_ms, max_minute_ms),
    ).fetchall()
    return [
        {"minute": int(row["minute_ms"]), "read": int(row["read_bytes"]), "upload": int(row["upload_bytes"])}
        for row in rows
    ]


@app.post("/api/drive-activity/sync", dependencies=[Depends(require_auth)])
def sync_drive_activity(payload: DriveActivitySyncRequest):
    now_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    cutoff_ms = now_ms - DRIVE_ACTIVITY_DAY_MS
    max_minute_ms = now_ms + DRIVE_ACTIVITY_FUTURE_TOLERANCE_MS
    acknowledged: list[str] = []
    with db_connection() as conn:
        for event in payload.events:
            inserted = conn.execute(
                "INSERT INTO drive_activity_receipts (event_id) VALUES (%s) ON CONFLICT (event_id) DO NOTHING RETURNING event_id",
                (event.id,),
            ).fetchone()
            if inserted:
                merged: dict[int, list[int]] = {}
                for bucket in event.buckets:
                    minute_ms = (bucket.minute // DRIVE_ACTIVITY_MINUTE_MS) * DRIVE_ACTIVITY_MINUTE_MS
                    if minute_ms + DRIVE_ACTIVITY_MINUTE_MS <= cutoff_ms or minute_ms > max_minute_ms:
                        continue
                    if bucket.read == 0 and bucket.upload == 0:
                        continue
                    totals = merged.setdefault(minute_ms, [0, 0])
                    totals[0] += bucket.read
                    totals[1] += bucket.upload
                if merged:
                    with conn.cursor() as cur:
                        cur.executemany(
                            """INSERT INTO drive_activity (minute_ms, read_bytes, upload_bytes)
                               VALUES (%s, %s, %s)
                               ON CONFLICT (minute_ms) DO UPDATE
                               SET read_bytes = drive_activity.read_bytes + EXCLUDED.read_bytes,
                                   upload_bytes = drive_activity.upload_bytes + EXCLUDED.upload_bytes""",
                            [(minute_ms, totals[0], totals[1]) for minute_ms, totals in merged.items()],
                        )
            acknowledged.append(str(event.id))
        conn.execute("DELETE FROM drive_activity WHERE minute_ms + %s <= %s", (DRIVE_ACTIVITY_MINUTE_MS, cutoff_ms))
        conn.execute("DELETE FROM drive_activity_receipts WHERE received_at < NOW() - INTERVAL '48 hours'")
        buckets = _read_drive_activity_buckets(conn, cutoff_ms, max_minute_ms)
    return {"acknowledged": acknowledged, "buckets": buckets}


ACTIVE_TRANSFER_TTL_SEC = 30
TERMINAL_TRANSFER_TTL_SEC = 90
TRANSFER_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
ACTIVE_TRANSFER_STATUSES = frozenset({"queued", "running", "paused"})


class SyncedTransferStats(BaseModel):
    bytes: int = Field(default=0, ge=0, le=10**15)
    totalBytes: int | None = Field(default=None, ge=0, le=10**15)
    percentage: float | None = Field(default=None, ge=0, le=100)
    speed: float = Field(default=0, ge=0, le=10**13)
    eta: float | None = Field(default=None, ge=0, le=10**9)
    etaEstimated: bool | None = None
    elapsed: float | None = Field(default=None, ge=0, le=10**9)
    exact: bool | None = None
    name: str | None = Field(default=None, max_length=300)


class SyncedTransferConversion(BaseModel):
    fraction: float = Field(ge=0, le=1)
    eta: float | None = Field(default=None, ge=0, le=10**9)
    updatedAt: float = Field(ge=0)


class SyncedTransferJob(BaseModel):
    id: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]{1,64}$")
    kind: Literal["copyurl", "copy", "move", "import-cloud", "download", "clean"] = "copyurl"
    filename: str = Field(default="", max_length=300)
    dest: str | None = Field(default=None, max_length=300)
    status: Literal["queued", "running", "paused", "done", "error", "cancelled"]
    log: str = Field(default="", max_length=400)
    startedAt: float | None = Field(default=None, ge=0)
    sourceBytes: int | None = Field(default=None, ge=0, le=10**15)
    savedBytes: int | None = Field(default=None, ge=0, le=10**15)
    queueId: str | None = Field(default=None, max_length=64)
    stats: SyncedTransferStats | None = None
    conversion: SyncedTransferConversion | None = None


class TransferHeartbeatRequest(BaseModel):
    deviceId: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9_-]{1,64}$")
    deviceName: str = Field(default="", max_length=80)
    jobs: list[SyncedTransferJob] = Field(default_factory=list, max_length=50)


def _read_active_transfers(conn, exclude_device: str | None = None) -> list[dict[str, Any]]:
    if exclude_device:
        rows = conn.execute(
            """SELECT device_id, job_id, device_name, payload, updated_at
               FROM active_transfers
               WHERE expires_at > NOW() AND device_id <> %s
               ORDER BY updated_at DESC, job_id ASC""",
            (exclude_device,),
        ).fetchall()
    else:
        rows = conn.execute(
            """SELECT device_id, job_id, device_name, payload, updated_at
               FROM active_transfers
               WHERE expires_at > NOW()
               ORDER BY updated_at DESC, job_id ASC""",
        ).fetchall()
    result: list[dict[str, Any]] = []
    for row in rows:
        updated_at = row["updated_at"]
        updated_ms = int(updated_at.timestamp() * 1000) if isinstance(updated_at, datetime) else int(datetime.now(timezone.utc).timestamp() * 1000)
        result.append({
            "deviceId": row["device_id"],
            "deviceName": row["device_name"] or "",
            "updatedAt": updated_ms,
            "job": row["payload"],
        })
    return result


@app.post("/api/transfers/heartbeat", dependencies=[Depends(require_auth)])
def heartbeat_transfers(payload: TransferHeartbeatRequest):
    device_name = payload.deviceName.strip()[:80]
    seen_ids: list[str] = []
    with db_connection() as conn:
        conn.execute("DELETE FROM active_transfers WHERE expires_at <= NOW()")
        for job in payload.jobs:
            seen_ids.append(job.id)
            ttl_sec = ACTIVE_TRANSFER_TTL_SEC if job.status in ACTIVE_TRANSFER_STATUSES else TERMINAL_TRANSFER_TTL_SEC
            serialized = job.model_dump(exclude_none=True)
            conn.execute(
                """INSERT INTO active_transfers (device_id, job_id, device_name, payload, updated_at, expires_at)
                   VALUES (%s, %s, %s, %s, NOW(), NOW() + (%s * INTERVAL '1 second'))
                   ON CONFLICT (device_id, job_id) DO UPDATE
                   SET device_name = EXCLUDED.device_name,
                       payload = EXCLUDED.payload,
                       updated_at = NOW(),
                       expires_at = EXCLUDED.expires_at""",
                (payload.deviceId, job.id, device_name, Jsonb(serialized), ttl_sec),
            )
        if seen_ids:
            conn.execute(
                "DELETE FROM active_transfers WHERE device_id = %s AND NOT (job_id = ANY(%s))",
                (payload.deviceId, seen_ids),
            )
        else:
            conn.execute("DELETE FROM active_transfers WHERE device_id = %s", (payload.deviceId,))
        transfers = _read_active_transfers(conn, exclude_device=payload.deviceId)
    return {
        "ok": True,
        "serverTimeMs": int(datetime.now(timezone.utc).timestamp() * 1000),
        "transfers": transfers,
    }


@app.get("/api/transfers", dependencies=[Depends(require_auth)])
def list_active_transfers(excludeDevice: str | None = Query(default=None, max_length=64)):
    exclude = excludeDevice.strip() if isinstance(excludeDevice, str) and excludeDevice.strip() else None
    if exclude and not TRANSFER_ID_RE.fullmatch(exclude):
        raise HTTPException(status_code=400, detail="Invalid deviceId")
    with db_connection() as conn:
        conn.execute("DELETE FROM active_transfers WHERE expires_at <= NOW()")
        transfers = _read_active_transfers(conn, exclude_device=exclude)
    return {
        "serverTimeMs": int(datetime.now(timezone.utc).timestamp() * 1000),
        "transfers": transfers,
    }


def _clean_path(raw: Any) -> str:
    path = str(raw or "").lstrip("/").strip()
    if not path or ".." in path.split("/") or path.startswith("@local/"):
        raise HTTPException(status_code=400, detail="Invalid path")
    return path


_MEDIA_MAX_SEASON = 3000
_MEDIA_MAX_EPISODE = 9999
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


def _media_text(value: Any, limit: int = 200) -> str:
    if not isinstance(value, str):
        return ""
    return " ".join(_CONTROL_CHARS.sub(" ", value).split())[:limit]


def _media_int(value: Any, lo: int, hi: int) -> int | None:
    if isinstance(value, str) and value.strip().isdigit():
        value = int(value.strip())
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value if lo <= value <= hi else None


def _clean_media(raw: Any) -> dict | None:
    """Mirror of sanitizeMediaClassification in app/src/shared/episodes.ts.

    Invalid input becomes None (auto-detect) and never raises: a raise inside an
    exchange would reject the whole batch and leave the client's outbox stuck.
    """
    if not isinstance(raw, dict):
        return None
    if raw.get("kind") == "movie":
        return {"kind": "movie"}
    if raw.get("kind") != "episode":
        return None
    show = _media_text(raw.get("show"))
    season = _media_int(raw.get("season"), 0, _MEDIA_MAX_SEASON)
    episode = _media_int(raw.get("episode"), 0, _MEDIA_MAX_EPISODE)
    if not show or season is None or episode is None:
        return None
    out: dict[str, Any] = {"kind": "episode", "show": show, "season": season, "episode": episode}
    end = _media_int(raw.get("episodeEnd"), 0, _MEDIA_MAX_EPISODE)
    if end is not None and end > episode:
        out["episodeEnd"] = end
    title = _media_text(raw.get("episodeTitle"))
    if title:
        out["episodeTitle"] = title
    year = _media_text(raw.get("showYear"), 4)
    if re.fullmatch(r"(?:19|20)\d{2}", year):
        out["showYear"] = year
    return out


MARKER_KEYS = ("introStart", "introEnd", "creditsStart")
# Capabilities let newer clients tell this server from an older one (see SyncEngine.parseFeatures).
SYNC_FEATURES = ["override-media", "override-markers", "playback-settings", "track-names"]


def _clean_track_text(raw: Any, max_len: int) -> str | None:
    if not isinstance(raw, str):
        return None
    trimmed = raw.strip()
    return trimmed[:max_len] if trimmed else None


def _clean_track_choice(raw: Any) -> dict | None:
    """Remembered audio/subtitle track choice matching movie-playback-settings.ts."""
    if not isinstance(raw, dict):
        return None
    if raw.get("off") is True:
        return {"off": True}
    out: dict[str, Any] = {}
    raw_id = raw.get("id")
    if type(raw_id) is int and 0 <= raw_id <= 999_999:
        out["id"] = raw_id
    for key, max_len in (("version", 512), ("lang", 32), ("title", 160), ("codec", 48), ("channels", 32), ("external", 255)):
        val = _clean_track_text(raw.get(key), max_len)
        if val is not None:
            out[key] = val
    if isinstance(raw.get("forced"), bool):
        out["forced"] = raw["forced"]
    raw_ord = raw.get("ordinal")
    if type(raw_ord) is int and 0 <= raw_ord < 128:
        out["ordinal"] = raw_ord
    if "id" not in out and "external" not in out:
        return None
    return out


def _clean_subtitle_appearance(raw: Any) -> dict | None:
    """Global subtitle appearance matching subtitle-appearance.ts."""
    if not isinstance(raw, dict):
        return None
    scale = raw.get("scale")
    yellow = raw.get("yellow")
    background = raw.get("background")
    if isinstance(scale, bool) or not isinstance(scale, (int, float)):
        return None
    scale_f = float(scale)
    if scale_f != scale_f or scale_f < 0.5 or scale_f > 2.0:
        return None
    if not isinstance(yellow, bool) or not isinstance(background, bool):
        return None
    return {"scale": round(scale_f, 4), "yellow": yellow, "background": background}


def _clean_markers(raw: Any) -> dict | None:
    """Intro/credits positions in seconds; anything else is dropped."""
    if not isinstance(raw, dict):
        return None
    out: dict[str, float] = {}
    for key in MARKER_KEYS:
        value = raw.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            continue
        value = float(value)
        if value != value or value < 0 or value > 1e7 or (key != "introStart" and value <= 0):
            continue
        out[key] = round(value, 3)
    if "introStart" in out and ("introEnd" not in out or out["introStart"] >= out["introEnd"]):
        del out["introStart"]
    return out or None


def _row_to_override(row: dict) -> dict | None:
    ov: dict[str, Any] = {}
    if row.get("title") is not None:
        ov["title"] = row["title"]
    if row.get("year") is not None:
        ov["year"] = row["year"]
    if row.get("poster"):
        ov["poster"] = row["poster"]
    if row.get("archived"):
        ov["archived"] = True
    if row.get("favorite"):
        ov["favorite"] = True
    media = _clean_media(row.get("media"))
    if media:
        ov["media"] = media
    markers = _clean_markers(row.get("markers"))
    if markers:
        ov["markers"] = markers
    return ov or None


def _iso(dt) -> str | None:
    if dt is None:
        return None
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


@app.get("/health")
def health():
    assert pool is not None
    with cache_connection() as conn:
        conn.execute("SELECT 1")
    return {"ok": True, "db": "ok"}


def _read_state(domains: set[str]) -> dict:
    """Read only requested domains; each returned domain replaces its cached value."""
    assert pool is not None
    state = {}
    if not domains:
        return state
    with db_connection() as conn:
        with conn.cursor() as cur:
            if domains & {"library", "preferences", "playbackSettings"}:
                cur.execute("SELECT key, value FROM kv_state")
                kv = {r["key"]: r["value"] for r in cur.fetchall()}
                if "preferences" in domains:
                    state["preferences"] = {key.removeprefix("preference:"): value for key, value in kv.items()
                                            if key.startswith("preference:")}

            if "playbackSettings" in domains:
                cur.execute("SELECT path, audio, subtitle FROM movie_playback_settings")
                tracks: dict[str, dict[str, Any]] = {}
                for r in cur.fetchall():
                    entry: dict[str, Any] = {}
                    audio = _clean_track_choice(r.get("audio"))
                    subtitle = _clean_track_choice(r.get("subtitle"))
                    if audio is not None:
                        entry["audio"] = audio
                    if subtitle is not None:
                        entry["subtitle"] = subtitle
                    if entry:
                        tracks[r["path"]] = entry
                sub_appearance = _clean_subtitle_appearance(kv.get("playbackSettings:subtitleAppearance"))
                pb_state: dict[str, Any] = {"tracks": tracks}
                cur.execute("SELECT path, track_key, type, track, name, event_at FROM movie_track_names ORDER BY path, event_at")
                names: dict[str, list[dict[str, Any]]] = {}
                for r in cur.fetchall():
                    names.setdefault(r["path"], []).append({
                        "key": r["track_key"], "type": r["type"], "track": r["track"], "name": r["name"],
                        "updatedAt": r["event_at"].isoformat(),
                    })
                pb_state["trackNames"] = names
                if sub_appearance is not None:
                    pb_state["subtitleAppearance"] = sub_appearance
                state["playbackSettings"] = pb_state

            if "library" in domains:
                cur.execute("SELECT path, name, size, mod_time, mime_type, provider_id FROM library_files ORDER BY LOWER(path)")
                state["library"] = {
                    "version": 1, "remote": kv.get("remote") or "movies-crypt:",
                    "syncedAt": kv.get("syncedAt"), "seededFromMeta": bool(kv.get("seededFromMeta", False)),
                    "space": kv.get("space"),
                    "files": [{**({"ID": r["provider_id"]} if r["provider_id"] else {}),
                               "Path": r["path"], "Name": r["name"], "Size": int(r["size"] or 0),
                               "ModTime": r["mod_time"] or "", "MimeType": r["mime_type"] or ""} for r in cur.fetchall()],
                }

            if "overrides" in domains:
                cur.execute("SELECT path, title, year, poster, archived, favorite, media, markers FROM overrides ORDER BY path")
                state["overrides"] = {}
                for r in cur.fetchall():
                    ov = _row_to_override(r)
                    if ov:
                        state["overrides"][r["path"]] = ov

            if "folders" in domains:
                cur.execute("SELECT id, name, kind FROM movie_folders WHERE NOT deleted ORDER BY id")
                state["folders"] = {
                    str(r["id"]): (
                        {"name": r["name"], "paths": [], "kind": r["kind"]}
                        if r["kind"] == "franchise"
                        else {"name": r["name"], "paths": []}
                    )
                    for r in cur.fetchall()
                }
                cur.execute("SELECT folder_id, path FROM movie_folder_members ORDER BY folder_id, path")
                for r in cur.fetchall():
                    folder = state["folders"].get(str(r["folder_id"]))
                    if folder:
                        folder["paths"].append(r["path"])

            if "watchlist" in domains:
                cur.execute(
                    """SELECT id, tmdb_id, title, original_title, year, poster_url, rating, note, added_at, sort_order, event_at
                       FROM watchlist_items WHERE NOT deleted ORDER BY sort_order ASC, added_at DESC, id ASC"""
                )
                state["watchlist"] = {
                    "items": [
                        {
                            "id": r["id"],
                            "tmdbId": int(r["tmdb_id"]) if r["tmdb_id"] is not None else None,
                            "title": r["title"],
                            **({"originalTitle": r["original_title"]} if r.get("original_title") else {}),
                            "year": r.get("year") or "",
                            "posterUrl": r.get("poster_url") or "",
                            "rating": float(r["rating"]) if r["rating"] is not None else None,
                            "note": r.get("note") or "",
                            "addedAt": _iso(r["added_at"]),
                            "sortOrder": int(r["sort_order"] or 0),
                            "updatedAt": _iso(r["event_at"]),
                        }
                        for r in cur.fetchall()
                    ]
                }

            if "discover" in domains:
                cur.execute(
                    """SELECT tmdb_id, kind, liked, title, year, poster_url, event_at
                       FROM discover_feedback WHERE NOT deleted ORDER BY event_at DESC"""
                )
                dismissed: dict[str, Any] = {}
                seen: dict[str, Any] = {}
                for r in cur.fetchall():
                    entry = {
                        "tmdbId": int(r["tmdb_id"]),
                        "kind": r["kind"],
                        "liked": bool(r["liked"]) if r["kind"] == "seen" else False,
                        "title": r.get("title") or "",
                        "year": r.get("year") or "",
                        "posterUrl": r.get("poster_url") or "",
                        "updatedAt": _iso(r["event_at"]),
                    }
                    if r["kind"] == "seen":
                        seen[str(r["tmdb_id"])] = entry
                    elif r["kind"] == "dismissed":
                        dismissed[str(r["tmdb_id"])] = entry
                state["discover"] = {"dismissed": dismissed, "seen": seen}

            if "meta" in domains:
                cur.execute("SELECT cache_key, meta FROM media_meta")
                state["meta"] = {r["cache_key"]: r["meta"] for r in cur.fetchall()}

            if "posters" in domains:
                cur.execute("SELECT poster_key, poster_url, title, year, source, ts FROM posters ORDER BY poster_key")
                state["posters"] = {}
                for r in cur.fetchall():
                    entry: dict[str, Any] = {"posterUrl": r["poster_url"], "ts": int(r["ts"] or 0)}
                    for key in ("title", "year", "source"):
                        if r.get(key):
                            entry[key] = r[key]
                    state["posters"][r["poster_key"]] = entry

            if "progress" in domains:
                cur.execute("SELECT path, position_sec, duration_sec, watched, play_count, last_played_at, device "
                            "FROM movie_progress")
                state["progress"] = {
                    r["path"]: {"positionSec": float(r["position_sec"] or 0),
                                "durationSec": float(r["duration_sec"]) if r["duration_sec"] is not None else None,
                                "watched": bool(r["watched"]), "playCount": int(r["play_count"] or 0),
                                "lastPlayedAt": _iso(r["last_played_at"]), "device": r.get("device") or ""}
                    for r in cur.fetchall()
                }

            if "history" in domains:
                cur.execute("SELECT id, session_id, path, title, device, duration_sec, position_sec, played_at "
                            "FROM watch_history ORDER BY played_at DESC LIMIT 200")
                state["history"] = [
                    {"id": r["session_id"] or int(r["id"]), "path": r["path"],
                     "title": r.get("title") or "", "device": r.get("device") or "",
                     "durationSec": float(r["duration_sec"]) if r["duration_sec"] is not None else None,
                     "positionSec": float(r["position_sec"]) if r["position_sec"] is not None else None,
                     "playedAt": _iso(r["played_at"])} for r in cur.fetchall()
                ]
    return state


@app.get("/api/meta/lookup", dependencies=[Depends(require_auth)])
def lookup_meta(cacheKey: str = Query(min_length=1)):
    # A different size or modification time is a different file version.
    parts = cacheKey.rsplit("|", 2)
    if len(parts) != 3:
        raise HTTPException(400, "Invalid cacheKey")
    _clean_path(parts[0])
    with cache_connection() as conn:
        row = conn.execute("SELECT meta FROM media_meta WHERE cache_key = %s", (cacheKey,)).fetchone()
    return {"meta": row["meta"] if row else None}


TMDB_BACKDROP_URL = re.compile(r"^https://image\.tmdb\.org/t/p/w1280/[\w.-]+$")
TMDB_CARD_BACKDROP_URL = re.compile(r"^https://image\.tmdb\.org/t/p/w780/\w[\w.-]*$")
TMDB_LOGO_URL = re.compile(r"^https://image\.tmdb\.org/t/p/w500/\w[\w.-]*\.(?:png|svg)$")


def _clean_description(value: Any) -> dict[str, Any]:
    """Only well-formed TMDB descriptions (five backdrops at most) are stored."""
    if not isinstance(value, dict) or value.get("source") != "TMDB":
        raise HTTPException(400, "Invalid description")
    backdrops = value.get("backdropUrls")
    if not isinstance(backdrops, list) or len(backdrops) > 5 or not all(
        isinstance(url, str) and TMDB_BACKDROP_URL.match(url) for url in backdrops
    ):
        raise HTTPException(400, "Invalid backdropUrls")
    genres, cast = value.get("genres"), value.get("cast")
    for field in (genres, cast):
        if not isinstance(field, list) or len(field) > 20 or not all(isinstance(item, str) for item in field):
            raise HTTPException(400, "Invalid description")
    runtime = value.get("runtime")
    if (not isinstance(value.get("overview"), str) or not isinstance(value.get("year"), str)
            or isinstance(runtime, bool) or not isinstance(runtime, (int, float))):
        raise HTTPException(400, "Invalid description")
    cleaned = {key: value[key] for key in ("source", "overview", "year", "runtime", "genres", "cast")}
    tmdb_id = value.get("tmdbId")
    if isinstance(tmdb_id, int) and not isinstance(tmdb_id, bool) and 0 < tmdb_id < 2_147_483_647:
        cleaned["tmdbId"] = tmdb_id
    original_title = value.get("originalTitle")
    if isinstance(original_title, str) and original_title.strip():
        cleaned["originalTitle"] = original_title.strip()[:200]
    cleaned["backdropUrls"] = backdrops
    cleaned["backdropUrl"] = backdrops[0] if backdrops else ""
    # Card art is optional; "" records that TMDB has none.
    for field, pattern in (("cardBackdropUrl", TMDB_CARD_BACKDROP_URL), ("logoUrl", TMDB_LOGO_URL)):
        if field not in value:
            continue
        url = value[field]
        if not isinstance(url, str) or (url and not pattern.fullmatch(url)):
            raise HTTPException(400, f"Invalid {field}")
        cleaned[field] = url
    art_version = value.get("artVersion")
    if isinstance(art_version, int) and not isinstance(art_version, bool) and 0 < art_version < 1000:
        cleaned["artVersion"] = art_version
    imdb_id = value.get("imdbId")
    if "imdbId" in value and (imdb_id is None or isinstance(imdb_id, str) and re.fullmatch(r"tt[0-9]{7,12}", imdb_id)):
        cleaned["imdbId"] = imdb_id
    details = value.get("details")
    if isinstance(details, dict):
        fields = ("directors", "writers", "roles", "releaseDate", "swedishCertification", "studios", "originalLanguage")
        cleaned["details"] = {key: details[key] for key in fields if key in details}
    if len(json.dumps(cleaned)) > 32_768:
        raise HTTPException(400, "Description too large")
    return cleaned


@app.get("/api/descriptions/lookup", dependencies=[Depends(require_auth)])
def lookup_description(key: str = Query(min_length=1, max_length=1024)):
    with cache_connection() as conn:
        row = conn.execute(
            "SELECT description FROM movie_descriptions WHERE description_key = %s", (key,)
        ).fetchone()
    return {"description": row["description"] if row else None}


@app.post("/api/descriptions", dependencies=[Depends(require_auth)])
def upsert_description(payload: dict[str, Any]):
    key = payload.get("key")
    if not isinstance(key, str) or not 0 < len(key) <= 1024:
        raise HTTPException(400, "Invalid key")
    description = _clean_description(payload.get("description"))
    with db_connection() as conn:
        conn.execute(
            """
            INSERT INTO movie_descriptions (description_key, description, updated_at)
            VALUES (%s, %s, NOW())
            ON CONFLICT (description_key) DO UPDATE SET
                description = EXCLUDED.description,
                updated_at = NOW()
            """,
            (key, Jsonb(description)),
        )
    return {"ok": True}


def _seed_catalogue(payload: dict[str, Any]):
    """Idempotently seed missing rows from a client's local JSON caches without clobbering cloud edits."""
    assert pool is not None
    library = payload.get("library") if isinstance(payload.get("library"), dict) else {}
    overrides = payload.get("overrides") if isinstance(payload.get("overrides"), dict) else {}
    meta = payload.get("meta") if isinstance(payload.get("meta"), dict) else {}
    posters = payload.get("posters") if isinstance(payload.get("posters"), dict) else {}

    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT COUNT(*) AS cnt FROM library_files")
            has_files = int(cur.fetchone()["cnt"]) > 0
            if not has_files:
                for it in (library.get("files") or []):
                    if not isinstance(it, dict):
                        continue
                    rel = str(it.get("Path") or it.get("path") or "").lstrip("/").strip()
                    if not rel or rel.startswith("@local/"):
                        continue
                    rel = _clean_path(rel)
                    name = str(it.get("Name") or it.get("name") or rel.rsplit("/", 1)[-1])
                    size = max(0, int(it.get("Size") if "Size" in it else (it.get("size") or 0)))
                    mod_time = str(it.get("ModTime") or it.get("modTime") or "")
                    mime = str(it.get("MimeType") or it.get("mimeType") or "")
                    cur.execute(
                        """
                        INSERT INTO library_files (path, name, size, mod_time, mime_type, provider_id)
                        VALUES (%s, %s, %s, %s, %s, %s)
                        ON CONFLICT (path) DO NOTHING
                        """,
                        (rel, name, size, mod_time, mime, str(it.get("ID") or "")),
                    )

                for key in ("remote", "syncedAt", "seededFromMeta", "space"):
                    if key in library and library[key] is not None:
                        cur.execute(
                            """
                            INSERT INTO kv_state (key, value)
                            VALUES (%s, %s)
                            ON CONFLICT (key) DO NOTHING
                            """,
                            (key, Jsonb(library[key])),
                        )

            for path_key, ov in overrides.items():
                if not isinstance(ov, dict):
                    continue
                rel = str(path_key or "").lstrip("/").strip()
                if not rel or rel.startswith("@local/"):
                    continue
                rel = _clean_path(rel)
                title = ov.get("title") if isinstance(ov.get("title"), str) else None
                year = ov.get("year") if isinstance(ov.get("year"), str) else None
                poster = ov.get("poster") if isinstance(ov.get("poster"), str) else None
                archived = bool(ov.get("archived", False))
                favorite = bool(ov.get("favorite", False))
                media = _clean_media(ov.get("media"))
                markers = _clean_markers(ov.get("markers"))
                cur.execute(
                    """
                    INSERT INTO overrides (path, title, year, poster, archived, favorite, media, markers)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (path) DO NOTHING
                    """,
                    (rel, title, year, poster, archived, favorite, Jsonb(media) if media else None, Jsonb(markers) if markers else None),
                )

            for cache_key, mval in meta.items():
                if not isinstance(mval, dict) or not isinstance(cache_key, str) or "|" not in cache_key:
                    continue
                rel = cache_key.rsplit("|", 2)[0]
                if rel.startswith("@local/"):
                    continue
                rel = _clean_path(rel)
                cur.execute(
                    """
                    INSERT INTO media_meta (cache_key, path, meta)
                    VALUES (%s, %s, %s)
                    ON CONFLICT (cache_key) DO NOTHING
                    """,
                    (cache_key, rel, Jsonb(mval)),
                )

            for pkey, pval in posters.items():
                if not isinstance(pval, dict) or not isinstance(pkey, str):
                    continue
                cur.execute(
                    """
                    INSERT INTO posters (poster_key, poster_url, title, year, source, ts)
                    VALUES (%s, %s, %s, %s, %s, %s)
                    ON CONFLICT (poster_key) DO NOTHING
                    """,
                    (
                        pkey,
                        pval.get("posterUrl"),
                        pval.get("title"),
                        pval.get("year"),
                        pval.get("source"),
                        int(pval.get("ts") or 0),
                    ),
                )


def upsert_library_file(payload: dict[str, Any]):
    assert pool is not None
    rel = _clean_path(payload.get("Path") or payload.get("path"))
    name = str(payload.get("Name") or payload.get("name") or rel.rsplit("/", 1)[-1])
    size = max(0, int(payload.get("Size") if "Size" in payload else (payload.get("size") or 0)))
    mod_time = str(payload.get("ModTime") or payload.get("modTime") or "")
    mime = str(payload.get("MimeType") or payload.get("mimeType") or "")

    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO library_files (path, name, size, mod_time, mime_type, provider_id, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, NOW())
                ON CONFLICT (path) DO UPDATE SET
                    provider_id = COALESCE(NULLIF(EXCLUDED.provider_id, ''), library_files.provider_id),
                    name = EXCLUDED.name,
                    size = CASE WHEN EXCLUDED.size > 0 THEN EXCLUDED.size ELSE library_files.size END,
                    mod_time = CASE WHEN EXCLUDED.mod_time <> '' THEN EXCLUDED.mod_time ELSE library_files.mod_time END,
                    mime_type = CASE WHEN EXCLUDED.mime_type <> '' THEN EXCLUDED.mime_type ELSE library_files.mime_type END,
                    updated_at = NOW()
                WHERE library_files.name IS DISTINCT FROM EXCLUDED.name
                   OR (EXCLUDED.provider_id <> '' AND library_files.provider_id IS DISTINCT FROM EXCLUDED.provider_id)
                   OR (EXCLUDED.size > 0 AND library_files.size IS DISTINCT FROM EXCLUDED.size)
                   OR (EXCLUDED.mod_time <> '' AND library_files.mod_time IS DISTINCT FROM EXCLUDED.mod_time)
                   OR (EXCLUDED.mime_type <> '' AND library_files.mime_type IS DISTINCT FROM EXCLUDED.mime_type)
                """,
                (rel, name, size, mod_time, mime, str(payload.get("ID") or "")),
            )


def remove_library_file(payload: dict[str, Any]):
    assert pool is not None
    rel = _clean_path(payload.get("path"))
    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM library_files WHERE path = %s", (rel,))
            cur.execute("DELETE FROM movie_folder_members WHERE path = %s", (rel,))


def patch_override(payload: dict[str, Any]):
    assert pool is not None
    rel = _clean_path(payload.get("path"))
    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("SELECT title, year, poster, archived, favorite, media, markers FROM overrides WHERE path = %s", (rel,))
            row = cur.fetchone() or {"title": None, "year": None, "poster": None, "archived": False, "favorite": False, "media": None, "markers": None}

            title = row["title"]
            year = row["year"]
            poster = row["poster"]
            archived = bool(row["archived"])
            favorite = bool(row["favorite"])
            media = _clean_media(row.get("media"))
            markers = _clean_markers(row.get("markers"))

            if "override" in payload:
                if payload["override"] is not None:
                    raise HTTPException(400, "Expected override reset or individual fields")
                title = year = poster = media = markers = None
                archived = favorite = False
            else:
                if "title" in payload:
                    title = payload["title"] if isinstance(payload["title"], str) else None
                if "year" in payload:
                    year = payload["year"] if isinstance(payload["year"], str) else None
                if "poster" in payload:
                    poster = payload["poster"] if isinstance(payload["poster"], str) else None
                if "archived" in payload:
                    archived = bool(payload["archived"])
                if "favorite" in payload:
                    favorite = bool(payload["favorite"])
                if "media" in payload:
                    media = _clean_media(payload["media"])
                if "markers" in payload:
                    markers = _clean_markers(payload["markers"])

            final_ov = _row_to_override({
                "title": title,
                "year": year,
                "poster": poster,
                "archived": archived,
                "favorite": favorite,
                "media": media,
                "markers": markers,
            })

            if final_ov:
                cur.execute(
                    """
                    INSERT INTO overrides (path, title, year, poster, archived, favorite, media, markers, updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, NOW())
                    ON CONFLICT (path) DO UPDATE SET
                        title = EXCLUDED.title,
                        year = EXCLUDED.year,
                        poster = EXCLUDED.poster,
                        archived = EXCLUDED.archived,
                        favorite = EXCLUDED.favorite,
                        media = EXCLUDED.media,
                        markers = EXCLUDED.markers,
                        updated_at = NOW()
                    """,
                    (rel, title, year, poster, archived, favorite, Jsonb(media) if media else None, Jsonb(markers) if markers else None),
                )
            else:
                cur.execute("DELETE FROM overrides WHERE path = %s", (rel,))


def rename_movie(payload: dict[str, Any]):
    assert pool is not None
    old_path = _clean_path(payload.get("oldPath"))
    new_path = _clean_path(payload.get("newPath"))
    new_name = new_path.rsplit("/", 1)[-1]

    with db_connection() as conn:
        with conn.cursor() as cur:
            if old_path != new_path:
                cur.execute("DELETE FROM library_files WHERE path = %s AND EXISTS (SELECT 1 FROM library_files WHERE path = %s)", (new_path, old_path))
                cur.execute(
                    "UPDATE library_files SET path = %s, name = %s, updated_at = NOW() WHERE path = %s",
                    (new_path, new_name, old_path),
                )

                cur.execute("SELECT title, year, poster, archived, favorite, media, markers FROM overrides WHERE path = %s", (old_path,))
                old_ov = cur.fetchone()
                if old_ov:
                    old_media = _clean_media(old_ov.get("media"))
                    old_markers = _clean_markers(old_ov.get("markers"))
                    cur.execute("DELETE FROM overrides WHERE path = %s", (old_path,))
                    cur.execute(
                        """
                        INSERT INTO overrides (path, title, year, poster, archived, favorite, media, markers, updated_at)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, NOW())
                        ON CONFLICT (path) DO UPDATE SET
                            title = EXCLUDED.title,
                            year = EXCLUDED.year,
                            poster = EXCLUDED.poster,
                            archived = EXCLUDED.archived,
                            favorite = EXCLUDED.favorite,
                            media = EXCLUDED.media,
                            markers = EXCLUDED.markers,
                            updated_at = NOW()
                        """,
                        (new_path, old_ov["title"], old_ov["year"], old_ov["poster"], old_ov["archived"], old_ov["favorite"],
                         Jsonb(old_media) if old_media else None, Jsonb(old_markers) if old_markers else None),
                    )

                cur.execute("SELECT cache_key, meta FROM media_meta WHERE path = %s", (old_path,))
                prefix = f"{old_path}|"
                for mrow in cur.fetchall():
                    ck = mrow["cache_key"]
                    new_ck = f"{new_path}|{ck[len(prefix):]}" if ck.startswith(prefix) else ck
                    cur.execute("DELETE FROM media_meta WHERE cache_key = %s", (ck,))
                    cur.execute(
                        """
                        INSERT INTO media_meta (cache_key, path, meta, updated_at)
                        VALUES (%s, %s, %s, NOW())
                        ON CONFLICT (cache_key) DO UPDATE SET
                            path = EXCLUDED.path,
                            meta = EXCLUDED.meta,
                            updated_at = NOW()
                        """,
                        (new_ck, new_path, Jsonb(mrow["meta"])),
                    )

                cur.execute("SELECT * FROM movie_progress WHERE path = %s", (old_path,))
                prog = cur.fetchone()
                if prog:
                    cur.execute("DELETE FROM movie_progress WHERE path = %s", (old_path,))
                    cur.execute(
                        """
                        INSERT INTO movie_progress (path, position_sec, duration_sec, watched, play_count, last_played_at, device, session_id, event_at, updated_at)
                        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, NOW())
                        ON CONFLICT (path) DO UPDATE SET
                            position_sec = EXCLUDED.position_sec,
                            duration_sec = EXCLUDED.duration_sec,
                            watched = EXCLUDED.watched,
                            play_count = EXCLUDED.play_count,
                            last_played_at = EXCLUDED.last_played_at,
                            device = EXCLUDED.device,
                            session_id = EXCLUDED.session_id,
                            event_at = EXCLUDED.event_at,
                            updated_at = NOW()
                        """,
                        (
                            new_path,
                            prog["position_sec"],
                            prog["duration_sec"],
                            prog["watched"],
                            prog["play_count"],
                            prog["last_played_at"],
                            prog["device"],
                            prog["session_id"],
                            prog["event_at"],
                        ),
                    )

                cur.execute("UPDATE watch_history SET path = %s WHERE path = %s", (new_path, old_path))
                cur.execute("SELECT audio, subtitle, event_at FROM movie_playback_settings WHERE path = %s", (old_path,))
                old_pb = cur.fetchone()
                if old_pb:
                    cur.execute("DELETE FROM movie_playback_settings WHERE path = %s", (old_path,))
                    cur.execute(
                        """
                        INSERT INTO movie_playback_settings (path, audio, subtitle, event_at, updated_at)
                        VALUES (%s, %s, %s, %s, NOW())
                        ON CONFLICT (path) DO UPDATE SET
                            audio = EXCLUDED.audio,
                            subtitle = EXCLUDED.subtitle,
                            event_at = EXCLUDED.event_at,
                            updated_at = NOW()
                        """,
                        (new_path, Jsonb(old_pb["audio"]) if old_pb.get("audio") is not None else None,
                         Jsonb(old_pb["subtitle"]) if old_pb.get("subtitle") is not None else None, old_pb["event_at"]),
                    )
                cur.execute("SELECT 1 FROM movie_track_names WHERE path = %s LIMIT 1", (old_path,))
                if cur.fetchone():
                    cur.execute("DELETE FROM movie_track_names WHERE path = %s", (new_path,))
                    cur.execute("UPDATE movie_track_names SET path = %s WHERE path = %s", (new_path, old_path))
                cur.execute("""INSERT INTO movie_folder_members (folder_id, path)
                               SELECT folder_id, %s FROM movie_folder_members WHERE path = %s
                               ON CONFLICT DO NOTHING""", (new_path, old_path))
                cur.execute("DELETE FROM movie_folder_members WHERE path = %s", (old_path,))


def delete_movie(payload: dict[str, Any]):
    assert pool is not None
    rel = _clean_path(payload.get("path"))
    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute("DELETE FROM library_files WHERE path = %s", (rel,))
            cur.execute("DELETE FROM overrides WHERE path = %s", (rel,))
            cur.execute("DELETE FROM media_meta WHERE path = %s", (rel,))
            cur.execute("DELETE FROM movie_progress WHERE path = %s", (rel,))
            cur.execute("DELETE FROM movie_playback_settings WHERE path = %s", (rel,))
            cur.execute("DELETE FROM movie_track_names WHERE path = %s", (rel,))
            cur.execute("DELETE FROM movie_folder_members WHERE path = %s", (rel,))


def upsert_meta(payload: dict[str, Any]):
    assert pool is not None
    cache_key = str(payload.get("cacheKey") or "").strip()
    meta = payload.get("meta")
    if not cache_key or not isinstance(meta, dict):
        raise HTTPException(status_code=400, detail="Invalid cacheKey or meta")
    rel = _clean_path(payload.get("path") or cache_key.rsplit("|", 2)[0])
    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO media_meta (cache_key, path, meta, updated_at)
                VALUES (%s, %s, %s, NOW())
                ON CONFLICT (cache_key) DO UPDATE SET
                    path = EXCLUDED.path,
                    meta = EXCLUDED.meta,
                    updated_at = NOW()
                """,
                (cache_key, rel, Jsonb(meta)),
            )


def upsert_poster(payload: dict[str, Any]):
    assert pool is not None
    pkey = str(payload.get("posterKey") or "").strip()
    entry = payload.get("entry")
    if not pkey or not isinstance(entry, dict):
        raise HTTPException(status_code=400, detail="Invalid posterKey or entry")
    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO posters (poster_key, poster_url, title, year, source, ts, updated_at)
                VALUES (%s, %s, %s, %s, %s, %s, NOW())
                ON CONFLICT (poster_key) DO UPDATE SET
                    poster_url = EXCLUDED.poster_url,
                    title = EXCLUDED.title,
                    year = EXCLUDED.year,
                    source = EXCLUDED.source,
                    ts = EXCLUDED.ts,
                    updated_at = NOW()
                """,
                (
                    pkey,
                    entry.get("posterUrl"),
                    entry.get("title"),
                    entry.get("year"),
                    entry.get("source"),
                    int(entry.get("ts") or 0),
                ),
            )


_HOME_SHELF_IDS = ("because", "tonight", "spotlight", "recent", "rated", "rewatch", "forgotten", "random")


# Shelf ids saved by older versions, and the shelf that replaced each (as in cloud-sync.ts).
_RENAMED_HOME_SHELVES = {"premium": "spotlight"}


def _clean_home_shelves(raw: Any) -> dict | None:
    if not isinstance(raw, dict):
        return None
    raw_order = raw.get("order")
    raw_hidden = raw.get("hidden")
    if not isinstance(raw_order, list) or not isinstance(raw_hidden, list):
        return None
    raw_order, raw_hidden = ([_RENAMED_HOME_SHELVES.get(item, item) if isinstance(item, str) else item for item in items]
                             for items in (raw_order, raw_hidden))
    order: list[str] = []
    for item in raw_order:
        if isinstance(item, str) and item in _HOME_SHELF_IDS and item not in order:
            order.append(item)
    for shelf_id in _HOME_SHELF_IDS:
        if shelf_id not in order:
            order.append(shelf_id)
    hidden: list[str] = []
    for item in raw_hidden:
        if isinstance(item, str) and item in _HOME_SHELF_IDS and item not in hidden:
            hidden.append(item)
    return {"order": order, "hidden": hidden}


def _preferences(payload, seed=False):
    allowed = {"layout": ("list", "grid"), "sort": ("title", "recent", "size", "duration", "watched")}
    with db_connection() as conn:
        for key, value in payload.items():
            if key == "maxConcurrentTransfers":
                valid = type(value) is int and 1 <= value <= 4
            elif key == "homeShelves":
                cleaned = _clean_home_shelves(value)
                valid = cleaned is not None
                if cleaned is not None:
                    value = cleaned
            else:
                valid = key in allowed and value in allowed[key]
            if not valid:
                raise HTTPException(400, "Invalid preference")
            conflict = "DO NOTHING" if seed else "DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()"
            conn.execute(
                f"INSERT INTO kv_state (key, value) VALUES (%s, %s) ON CONFLICT (key) {conflict}",
                (f"preference:{key}", Jsonb(value)),
            )


def _event_time(raw):
    try:
        value = datetime.fromisoformat(str(raw).replace("Z", "+00:00"))
        if value.tzinfo is None:
            raise ValueError()
        return value
    except (ValueError, TypeError):
        raise HTTPException(400, "Invalid event timestamp")


def _sync_play(payload):
    rel = _clean_path(payload.get("path"))
    played = _event_time(payload.get("playedAt"))
    session = str(uuid.UUID(str(payload.get("sessionId"))))
    with db_connection() as conn:
        # A late playback event must not bring a deleted movie's state back.
        if not conn.execute("SELECT 1 FROM library_files WHERE path = %s", (rel,)).fetchone():
            return
        inserted = conn.execute(
            """INSERT INTO watch_history (path, title, device, position_sec, played_at, session_id)
               VALUES (%s, %s, %s, %s, %s, %s) ON CONFLICT DO NOTHING RETURNING id""",
            (rel, payload.get("title") or rel, payload.get("device"), max(0, float(payload.get("positionSec") or 0)), played, session),
        ).fetchone()
        if not inserted:
            return
        conn.execute(
            """INSERT INTO movie_progress (path, position_sec, watched, play_count, last_played_at, device, session_id, event_at)
               VALUES (%s, %s, FALSE, 1, %s, %s, %s, %s)
               ON CONFLICT (path) DO UPDATE SET
                 play_count = movie_progress.play_count + 1,
                 last_played_at = GREATEST(movie_progress.last_played_at, EXCLUDED.last_played_at),
                 position_sec = CASE WHEN EXCLUDED.event_at >= movie_progress.event_at THEN EXCLUDED.position_sec ELSE movie_progress.position_sec END,
                 device = CASE WHEN EXCLUDED.event_at >= movie_progress.event_at THEN EXCLUDED.device ELSE movie_progress.device END,
                 session_id = CASE WHEN EXCLUDED.event_at >= movie_progress.event_at THEN EXCLUDED.session_id ELSE movie_progress.session_id END,
                 event_at = GREATEST(movie_progress.event_at, EXCLUDED.event_at), updated_at = NOW()""",
            (rel, max(0, float(payload.get("positionSec") or 0)), played, payload.get("device"), session, played),
        )


def _sync_progress(payload):
    rel = _clean_path(payload.get("path"))
    event = _event_time(payload.get("updatedAt"))
    session = str(uuid.UUID(str(payload.get("sessionId"))))
    pos = max(0, float(payload.get("positionSec") or 0))
    history_pos = max(0, float(payload.get("historyPositionSec", pos)))
    duration = payload.get("durationSec")
    with db_connection() as conn:
        conn.execute(
            """UPDATE movie_progress SET position_sec = %s, duration_sec = COALESCE(%s, duration_sec),
               watched = watched OR %s, device = %s, event_at = %s, updated_at = NOW()
               WHERE path = %s AND session_id = %s AND event_at <= %s""",
            (pos, duration, bool(payload.get("watched")), payload.get("device"), event, rel, session, event),
        )
        conn.execute("UPDATE watch_history SET position_sec = %s, duration_sec = COALESCE(%s, duration_sec) WHERE session_id = %s", (history_pos, duration, session))


def _sync_watched(payload):
    rel = _clean_path(payload.get("path"))
    event = _event_time(payload.get("updatedAt"))
    watched = payload.get("watched")
    if not isinstance(watched, bool):
        raise HTTPException(400, "Invalid watched status")
    with db_connection() as conn:
        if not conn.execute("SELECT 1 FROM library_files WHERE path = %s", (rel,)).fetchone():
            return
        conn.execute(
            """INSERT INTO movie_progress (path, watched, device, event_at)
               VALUES (%s, %s, %s, %s)
               ON CONFLICT (path) DO UPDATE SET watched = EXCLUDED.watched,
                 session_id = NULL, device = EXCLUDED.device, event_at = EXCLUDED.event_at, updated_at = NOW()
               WHERE movie_progress.event_at <= EXCLUDED.event_at""",
            (rel, watched, payload.get("device"), event),
        )


def _sync_reset_progress(payload):
    rel = _clean_path(payload.get("path"))
    event = _event_time(payload.get("updatedAt"))
    with db_connection() as conn:
        if not conn.execute("SELECT 1 FROM library_files WHERE path = %s", (rel,)).fetchone():
            return
        conn.execute(
            """INSERT INTO movie_progress (path, position_sec, watched, device, event_at)
               VALUES (%s, 0, FALSE, %s, %s)
               ON CONFLICT (path) DO UPDATE SET position_sec = 0,
                 session_id = NULL, device = EXCLUDED.device, event_at = EXCLUDED.event_at, updated_at = NOW()
               WHERE movie_progress.event_at <= EXCLUDED.event_at""",
            (rel, payload.get("device"), event),
        )


def _migrate_desktop(payload):
    with db_connection() as conn:
        if conn.execute("SELECT 1 FROM kv_state WHERE key = 'desktopMigrationV1'").fetchone():
            return
        # Existing cloud rows win. Only the first desktop migration may fill absent rows;
        # otherwise old caches on a second device could resurrect deletions.
        _seed_catalogue(payload)
        _preferences(payload.get("preferences") or {}, seed=True)
        for rel, prog in (payload.get("progress") or {}).items():
            if rel.startswith("@local/") or not isinstance(prog, dict):
                continue
            conn.execute(
                """INSERT INTO movie_progress (path, position_sec, duration_sec, watched, play_count, last_played_at, device)
                   VALUES (%s, %s, %s, %s, %s, %s, %s) ON CONFLICT DO NOTHING""",
                (_clean_path(rel), max(0, float(prog.get("positionSec") or 0)), prog.get("durationSec"), bool(prog.get("watched")),
                 max(0, int(prog.get("playCount") or 0)), prog.get("lastPlayedAt"), prog.get("device")),
            )
        for item in (payload.get("history") or [])[:200]:
            if not isinstance(item, dict) or str(item.get("path", "")).startswith("@local/"):
                continue
            rel = _clean_path(item.get("path"))
            played = _event_time(item.get("playedAt"))
            device = item.get("device") or ""
            session = str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps([rel, played.isoformat(), device])))
            conn.execute(
                """INSERT INTO watch_history (path, title, device, position_sec, duration_sec, played_at, session_id)
                   SELECT %s, %s, %s, %s, %s, %s, %s
                   WHERE NOT EXISTS (SELECT 1 FROM watch_history WHERE path = %s AND played_at = %s AND COALESCE(device, '') = %s)
                   ON CONFLICT DO NOTHING""",
                (rel, item.get("title"), device, item.get("positionSec"), item.get("durationSec"), played, session, rel, played, device),
            )
        if payload.get("watchlist") or payload.get("discover"):
            _migrate_watchlist(payload)
        if payload.get("playbackSettings"):
            _migrate_playback_settings(payload["playbackSettings"])
        conn.execute("INSERT INTO kv_state (key, value) VALUES ('desktopMigrationV1', 'true'::jsonb)")


def _sync_space(payload):
    with db_connection() as conn:
        conn.execute("""INSERT INTO kv_state (key, value) VALUES ('space', %s)
                        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
                        WHERE kv_state.value IS DISTINCT FROM EXCLUDED.value""", (Jsonb(payload.get("space")),))


def _reconcile_library(payload):
    # Delete only paths this device actually saw disappear. A delayed Drive listing must
    # not discard uploads first discovered by a different device.
    for item in payload.get("files") or []:
        upsert_library_file(item)
    for rel in payload.get("removed") or []:
        remove_library_file({"path": rel})
    with db_connection() as conn:
        for key in ("remote", "syncedAt", "seededFromMeta", "space"):
            if payload.get(key) is not None:
                conn.execute("""INSERT INTO kv_state (key, value) VALUES (%s, %s)
                              ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()""", (key, Jsonb(payload[key])))


def _folder_id(payload: dict) -> str:
    try:
        return str(uuid.UUID(str(payload.get("id"))))
    except ValueError:
        raise HTTPException(400, "Invalid folder ID")


def _folder_name(payload: dict) -> str:
    name = payload.get("name")
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 100 or any(ord(c) < 32 for c in name):
        raise HTTPException(400, "Folder names must contain 1 to 100 characters")
    return name.strip()


def create_folder(payload: dict[str, Any]):
    folder_id, name = _folder_id(payload), _folder_name(payload)
    kind = "franchise" if payload.get("kind") == "franchise" else None
    with db_connection() as conn:
        # Tombstones keep delayed/offline creates from reviving deleted folders.
        conn.execute(
            "INSERT INTO movie_folders (id, name, kind) VALUES (%s, %s, %s) ON CONFLICT DO NOTHING",
            (folder_id, name, kind),
        )


def rename_folder(payload: dict[str, Any]):
    folder_id, name = _folder_id(payload), _folder_name(payload)
    with db_connection() as conn:
        conn.execute("UPDATE movie_folders SET name = %s WHERE id = %s AND NOT deleted AND name IS DISTINCT FROM %s",
                     (name, folder_id, name))


def delete_folder(payload: dict[str, Any]):
    folder_id = _folder_id(payload)
    with db_connection() as conn:
        conn.execute("""INSERT INTO movie_folders (id, name, deleted) VALUES (%s, '', TRUE)
                        ON CONFLICT (id) DO UPDATE SET deleted = TRUE WHERE NOT movie_folders.deleted""", (folder_id,))
        conn.execute("DELETE FROM movie_folder_members WHERE folder_id = %s", (folder_id,))


def folder_member(payload: dict[str, Any]):
    folder_id, movie_path = _folder_id(payload), _clean_path(payload.get("path"))
    if not isinstance(payload.get("included"), bool):
        raise HTTPException(400, "included must be a boolean")
    with db_connection() as conn:
        if payload["included"]:
            conn.execute("""INSERT INTO movie_folder_members (folder_id, path)
                            SELECT id, %s FROM movie_folders WHERE id = %s AND NOT deleted
                            AND EXISTS (SELECT 1 FROM library_files WHERE path = %s)
                            ON CONFLICT DO NOTHING""", (movie_path, folder_id, movie_path))
        else:
            conn.execute("DELETE FROM movie_folder_members WHERE folder_id = %s AND path = %s", (folder_id, movie_path))


WATCHLIST_ID_RE = re.compile(r"^(?:tmdb:[1-9]\d{0,9}|lib:[0-9a-f]{16})$")
HTTP_URL_RE = re.compile(r"^https?://[^\s\x00-\x1f]{1,2040}$")


def _watchlist_id(raw: Any) -> str:
    value = str(raw or "").strip()
    if not WATCHLIST_ID_RE.fullmatch(value):
        raise HTTPException(400, "Invalid watchlist ID")
    return value


def _clean_watchlist_text(raw: Any, max_len: int, required: bool = False) -> str:
    if raw is None:
        text = ""
    elif isinstance(raw, str):
        text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", raw).strip()
    else:
        raise HTTPException(400, "Invalid text field")
    if required and not text:
        raise HTTPException(400, "Missing required text field")
    return text[:max_len]


def _clean_poster_url(raw: Any) -> str:
    if not raw:
        return ""
    if not isinstance(raw, str):
        raise HTTPException(400, "Invalid poster URL")
    value = raw.strip()
    if value and not HTTP_URL_RE.fullmatch(value):
        raise HTTPException(400, "Invalid poster URL")
    return value


def _clean_year(raw: Any) -> str:
    if not raw:
        return ""
    value = str(raw).strip()
    return value if re.fullmatch(r"\d{4}", value) else ""


def _clean_tmdb_id(raw: Any, required: bool = False) -> int | None:
    if raw is None:
        if required:
            raise HTTPException(400, "Invalid TMDB ID")
        return None
    if isinstance(raw, bool) or not isinstance(raw, int) or not 0 < raw < 2_147_483_647:
        raise HTTPException(400, "Invalid TMDB ID")
    return raw


def _clean_rating(raw: Any) -> float | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise HTTPException(400, "Invalid rating")
    val = float(raw)
    if val <= 0 or val > 10:
        return None
    return round(val, 1)


def upsert_watchlist_item(payload: dict[str, Any]):
    item_id = _watchlist_id(payload.get("id"))
    tmdb_id = _clean_tmdb_id(payload.get("tmdbId"), required=item_id.startswith("tmdb:"))
    if item_id.startswith("tmdb:") and tmdb_id != int(item_id.split(":", 1)[1]):
        raise HTTPException(400, "Mismatched TMDB ID")
    title = _clean_watchlist_text(payload.get("title"), 240, required=True)
    original_title = _clean_watchlist_text(payload.get("originalTitle"), 240)
    year = _clean_year(payload.get("year"))
    poster_url = _clean_poster_url(payload.get("posterUrl"))
    rating = _clean_rating(payload.get("rating"))
    note = _clean_watchlist_text(payload.get("note"), 500)
    added_at = _event_time(payload.get("addedAt") or payload.get("updatedAt"))
    event_at = _event_time(payload.get("updatedAt") or payload.get("addedAt"))
    sort_order = payload.get("sortOrder", 0)
    if isinstance(sort_order, bool) or not isinstance(sort_order, int) or abs(sort_order) > 1_000_000:
        raise HTTPException(400, "Invalid sortOrder")
    with db_connection() as conn:
        conn.execute(
            """
            INSERT INTO watchlist_items
                (id, tmdb_id, title, original_title, year, poster_url, rating, note, added_at, sort_order, deleted, event_at, updated_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, FALSE, %s, NOW())
            ON CONFLICT (id) DO UPDATE SET
                tmdb_id = EXCLUDED.tmdb_id,
                title = EXCLUDED.title,
                original_title = EXCLUDED.original_title,
                year = EXCLUDED.year,
                poster_url = EXCLUDED.poster_url,
                rating = EXCLUDED.rating,
                note = EXCLUDED.note,
                added_at = LEAST(watchlist_items.added_at, EXCLUDED.added_at),
                sort_order = EXCLUDED.sort_order,
                deleted = FALSE,
                event_at = EXCLUDED.event_at,
                updated_at = NOW()
            WHERE watchlist_items.event_at <= EXCLUDED.event_at
            """,
            (item_id, tmdb_id, title, original_title, year, poster_url, rating, note, added_at, sort_order, event_at),
        )


def remove_watchlist_item(payload: dict[str, Any]):
    item_id = _watchlist_id(payload.get("id"))
    event_at = _event_time(payload.get("updatedAt"))
    with db_connection() as conn:
        conn.execute(
            """
            INSERT INTO watchlist_items (id, title, deleted, event_at, updated_at)
            VALUES (%s, '', TRUE, %s, NOW())
            ON CONFLICT (id) DO UPDATE SET
                deleted = TRUE,
                event_at = EXCLUDED.event_at,
                updated_at = NOW()
            WHERE watchlist_items.event_at <= EXCLUDED.event_at
            """,
            (item_id, event_at),
        )


def reorder_watchlist(payload: dict[str, Any]):
    order = payload.get("order")
    if not isinstance(order, list) or len(order) > 2000:
        raise HTTPException(400, "Invalid watchlist order")
    event_at = _event_time(payload.get("updatedAt"))
    pairs: list[tuple[int, datetime, str, datetime]] = []
    for entry in order:
        if not isinstance(entry, dict):
            raise HTTPException(400, "Invalid watchlist order item")
        item_id = _watchlist_id(entry.get("id"))
        sort_order = entry.get("sortOrder")
        if isinstance(sort_order, bool) or not isinstance(sort_order, int) or abs(sort_order) > 1_000_000:
            raise HTTPException(400, "Invalid sortOrder")
        pairs.append((sort_order, event_at, item_id, event_at))
    with db_connection() as conn:
        with conn.cursor() as cur:
            cur.executemany(
                """
                UPDATE watchlist_items
                SET sort_order = %s, event_at = %s, updated_at = NOW()
                WHERE id = %s AND NOT deleted AND event_at <= %s
                """,
                pairs,
            )


def upsert_discover_feedback(payload: dict[str, Any]):
    tmdb_id = _clean_tmdb_id(payload.get("tmdbId"), required=True)
    kind = payload.get("kind")
    if kind not in ("dismissed", "seen"):
        raise HTTPException(400, "Invalid feedback kind")
    liked = bool(payload.get("liked", False)) if kind == "seen" else False
    deleted = bool(payload.get("deleted", False))
    title = _clean_watchlist_text(payload.get("title"), 240)
    year = _clean_year(payload.get("year"))
    poster_url = _clean_poster_url(payload.get("posterUrl"))
    event_at = _event_time(payload.get("updatedAt"))
    with db_connection() as conn:
        conn.execute(
            """
            INSERT INTO discover_feedback (tmdb_id, kind, liked, title, year, poster_url, deleted, event_at, updated_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, NOW())
            ON CONFLICT (tmdb_id) DO UPDATE SET
                kind = EXCLUDED.kind,
                liked = EXCLUDED.liked,
                title = CASE WHEN EXCLUDED.deleted THEN discover_feedback.title ELSE EXCLUDED.title END,
                year = CASE WHEN EXCLUDED.deleted THEN discover_feedback.year ELSE EXCLUDED.year END,
                poster_url = CASE WHEN EXCLUDED.deleted THEN discover_feedback.poster_url ELSE EXCLUDED.poster_url END,
                deleted = EXCLUDED.deleted,
                event_at = EXCLUDED.event_at,
                updated_at = NOW()
            WHERE discover_feedback.event_at <= EXCLUDED.event_at
            """,
            (tmdb_id, kind, liked, title, year, poster_url, deleted, event_at),
        )


def _migrate_watchlist(payload: dict[str, Any]):
    """Idempotently seeds watchlist & discover feedback from local JSON without clobbering existing cloud rows."""
    with db_connection() as conn:
        if conn.execute("SELECT 1 FROM kv_state WHERE key = 'watchlistMigrationV1'").fetchone():
            return
        raw_watchlist = payload.get("watchlist")
        if isinstance(raw_watchlist, list):
            for item in raw_watchlist[:2000]:
                if not isinstance(item, dict):
                    continue
                raw_id = str(item.get("id") or "").strip()
                if not WATCHLIST_ID_RE.fullmatch(raw_id):
                    continue
                tmdb_id = _clean_tmdb_id(item.get("tmdbId"), required=raw_id.startswith("tmdb:"))
                title = _clean_watchlist_text(item.get("title"), 240)
                if not title:
                    continue
                original_title = _clean_watchlist_text(item.get("originalTitle"), 240)
                year = _clean_year(item.get("year"))
                poster_url = _clean_poster_url(item.get("posterUrl"))
                rating = _clean_rating(item.get("rating"))
                note = _clean_watchlist_text(item.get("note"), 500)
                added_at = _event_time(item.get("addedAt") or item.get("updatedAt"))
                event_at = _event_time(item.get("updatedAt") or item.get("addedAt"))
                sort_order = int(item.get("sortOrder") or 0)
                conn.execute(
                    """
                    INSERT INTO watchlist_items
                        (id, tmdb_id, title, original_title, year, poster_url, rating, note, added_at, sort_order, deleted, event_at, updated_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, FALSE, %s, NOW())
                    ON CONFLICT (id) DO NOTHING
                    """,
                    (raw_id, tmdb_id, title, original_title, year, poster_url, rating, note, added_at, sort_order, event_at),
                )
        raw_discover = payload.get("discover")
        if isinstance(raw_discover, dict):
            for kind_key, kind_val in (("dismissed", "dismissed"), ("seen", "seen")):
                bucket = raw_discover.get(kind_key)
                if not isinstance(bucket, dict):
                    continue
                for entry in list(bucket.values())[:2000]:
                    if not isinstance(entry, dict):
                        continue
                    tmdb_id = _clean_tmdb_id(entry.get("tmdbId"))
                    if not tmdb_id:
                        continue
                    liked = bool(entry.get("liked", False)) if kind_val == "seen" else False
                    title = _clean_watchlist_text(entry.get("title"), 240)
                    year = _clean_year(entry.get("year"))
                    poster_url = _clean_poster_url(entry.get("posterUrl"))
                    event_at = _event_time(entry.get("updatedAt"))
                    conn.execute(
                        """
                        INSERT INTO discover_feedback (tmdb_id, kind, liked, title, year, poster_url, deleted, event_at, updated_at)
                        VALUES (%s, %s, %s, %s, %s, %s, FALSE, %s, NOW())
                        ON CONFLICT (tmdb_id) DO NOTHING
                        """,
                        (tmdb_id, kind_val, liked, title, year, poster_url, event_at),
                    )
        conn.execute("INSERT INTO kv_state (key, value) VALUES ('watchlistMigrationV1', 'true'::jsonb) ON CONFLICT DO NOTHING")


def _sync_playback_tracks(payload: dict[str, Any]):
    rel = _clean_path(payload.get("path"))
    event = _event_time(payload.get("updatedAt"))
    has_audio = "audio" in payload
    has_subtitle = "subtitle" in payload
    if not has_audio and not has_subtitle:
        raise HTTPException(400, "Playback track update requires audio or subtitle")
    audio = _clean_track_choice(payload.get("audio")) if has_audio else None
    subtitle = _clean_track_choice(payload.get("subtitle")) if has_subtitle else None
    if (has_audio and audio is None) or (has_subtitle and subtitle is None):
        raise HTTPException(400, "Invalid playback track choice")
    with db_connection() as conn:
        conn.execute(
            """
            INSERT INTO movie_playback_settings (path, audio, subtitle, event_at, updated_at)
            VALUES (%s, %s, %s, %s, NOW())
            ON CONFLICT (path) DO UPDATE SET
                audio = COALESCE(EXCLUDED.audio, movie_playback_settings.audio),
                subtitle = COALESCE(EXCLUDED.subtitle, movie_playback_settings.subtitle),
                event_at = GREATEST(movie_playback_settings.event_at, EXCLUDED.event_at),
                updated_at = NOW()
            WHERE movie_playback_settings.event_at <= EXCLUDED.event_at
            """,
            (rel, Jsonb(audio) if audio is not None else None, Jsonb(subtitle) if subtitle is not None else None, event),
        )


def _sync_track_name(payload: dict[str, Any]):
    """One renamed track, matching TrackName in movie-playback-settings.ts. The newest rename wins."""
    rel = _clean_path(payload.get("path"))
    event = _event_time(payload.get("updatedAt"))
    key, kind, name = payload.get("key"), payload.get("type"), payload.get("name")
    track = _clean_track_choice(payload.get("track"))
    if (not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{32}", key) or kind not in ("audio", "sub")
            or not isinstance(name, str) or track is None or "off" in track):
        raise HTTPException(400, "Invalid track name")
    with db_connection() as conn:
        conn.execute(
            """
            INSERT INTO movie_track_names (path, track_key, type, track, name, event_at)
            VALUES (%s, %s, %s, %s, %s, %s)
            ON CONFLICT (path, track_key) DO UPDATE SET
                type = EXCLUDED.type, track = EXCLUDED.track, name = EXCLUDED.name, event_at = EXCLUDED.event_at
            WHERE movie_track_names.event_at <= EXCLUDED.event_at
            """,
            (rel, key, kind, Jsonb(track), _media_text(name, 80), event),
        )


def _sync_subtitle_appearance(payload: dict[str, Any]):
    cleaned = _clean_subtitle_appearance(payload)
    if cleaned is None:
        raise HTTPException(400, "Invalid subtitle appearance")
    with db_connection() as conn:
        conn.execute(
            """
            INSERT INTO kv_state (key, value, updated_at)
            VALUES ('playbackSettings:subtitleAppearance', %s, NOW())
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
            """,
            (Jsonb(cleaned),),
        )


def _migrate_playback_settings(payload: dict[str, Any]):
    """Idempotently seeds per-movie track choices and subtitle appearance without clobbering existing cloud rows."""
    if not isinstance(payload, dict):
        return
    with db_connection() as conn:
        if conn.execute("SELECT 1 FROM kv_state WHERE key = 'playbackSettingsMigrationV1'").fetchone():
            return
        raw_tracks = payload.get("tracks")
        if isinstance(raw_tracks, dict):
            for raw_rel, entry in list(raw_tracks.items())[:5000]:
                if not isinstance(raw_rel, str) or raw_rel.startswith("@local/") or not isinstance(entry, dict):
                    continue
                try:
                    rel = _clean_path(raw_rel)
                except HTTPException:
                    continue
                audio = _clean_track_choice(entry.get("audio"))
                subtitle = _clean_track_choice(entry.get("subtitle"))
                if audio is None and subtitle is None:
                    continue
                conn.execute(
                    """
                    INSERT INTO movie_playback_settings (path, audio, subtitle, updated_at)
                    VALUES (%s, %s, %s, NOW())
                    ON CONFLICT (path) DO NOTHING
                    """,
                    (rel, Jsonb(audio) if audio is not None else None, Jsonb(subtitle) if subtitle is not None else None),
                )
        sub = _clean_subtitle_appearance(payload.get("subtitleAppearance"))
        if sub is not None:
            conn.execute(
                """
                INSERT INTO kv_state (key, value, updated_at)
                VALUES ('playbackSettings:subtitleAppearance', %s, NOW())
                ON CONFLICT (key) DO NOTHING
                """,
                (Jsonb(sub),),
            )
        conn.execute("INSERT INTO kv_state (key, value) VALUES ('playbackSettingsMigrationV1', 'true'::jsonb) ON CONFLICT DO NOTHING")


@app.post("/api/sync/exchange", dependencies=[Depends(require_auth)])
def exchange(payload: dict[str, Any]):
    operations = payload.get("operations")
    if not isinstance(operations, list) or len(operations) > 100:
        raise HTTPException(400, "operations must be a list of at most 100 items")
    known = payload.get("revisions")
    progress_only = payload.get("progressOnly") is True
    if progress_only and operations:
        raise HTTPException(400, "Progress polls require no operations")
    include_playback = payload.get("includePlaybackSettings") is True or (
        isinstance(known, dict) and "playbackSettings" in known
    )
    domains = ("progress",) if progress_only else (SYNC_DOMAINS if include_playback else BASE_SYNC_DOMAINS)
    if not isinstance(known, dict) or any(
        key not in SYNC_DOMAINS or not isinstance(value, str) or not value.isascii() or not value.isdigit()
        for key, value in known.items()
    ):
        raise HTTPException(400, "Invalid sync revisions")
    routes = {
        "/api/sync/migrate": _migrate_desktop,
        "/api/watchlist/migrate": _migrate_watchlist,
        "/api/playback-settings/migrate": _migrate_playback_settings,
        "/api/playback-settings/tracks": _sync_playback_tracks,
        "/api/playback-settings/track-names": _sync_track_name,
        "/api/playback-settings/subtitle-appearance": _sync_subtitle_appearance,
        "/api/preferences": _preferences,
        "/api/preferences/seed": lambda payload: _preferences(payload, seed=True),
        "/api/library/upsert": upsert_library_file,
        "/api/library/reconcile": _reconcile_library,
        "/api/library/remove": remove_library_file, "/api/library/space": _sync_space,
        "/api/overrides": patch_override, "/api/meta": upsert_meta, "/api/posters": upsert_poster,
        "/api/movies/rename": rename_movie, "/api/movies/delete": delete_movie,
        "/api/history/play": _sync_play, "/api/progress": _sync_progress,
        "/api/progress/watched": _sync_watched,
        "/api/progress/reset": _sync_reset_progress,
        "/api/folders/create": create_folder, "/api/folders/rename": rename_folder,
        "/api/folders/delete": delete_folder, "/api/folders/member": folder_member,
        "/api/watchlist/upsert": upsert_watchlist_item, "/api/watchlist/remove": remove_watchlist_item,
        "/api/watchlist/reorder": reorder_watchlist, "/api/discover/feedback": upsert_discover_feedback,
    }
    acknowledged = []
    with db_connection() as conn:
        context = transaction_connection.set(conn)
        try:
            for op in operations:
                if not isinstance(op, dict) or op.get("endpoint") not in routes or not isinstance(op.get("payload"), dict):
                    raise HTTPException(400, "Invalid sync operation")
                try:
                    mutation_id = str(uuid.UUID(str(op.get("id"))))
                except ValueError:
                    raise HTTPException(400, "Invalid operation ID")
                inserted = conn.execute(
                    "INSERT INTO sync_receipts (mutation_id) VALUES (%s) ON CONFLICT DO NOTHING RETURNING mutation_id", (mutation_id,),
                ).fetchone()
                if inserted:
                    try:
                        routes[op["endpoint"]](op["payload"])
                    except (ValueError, TypeError, OverflowError):
                        raise HTTPException(400, "Invalid sync data")
                acknowledged.append(op["id"])
            rows = conn.execute("SELECT domain, revision FROM sync_revisions WHERE domain = ANY(%s)", (list(domains),)).fetchall()
            revisions = {domain: "0" for domain in domains}
            revisions.update({r["domain"]: str(r["revision"]) for r in rows if r["domain"] in revisions})
            changed = {domain for domain in domains if known.get(domain) != revisions[domain]}
            state = _read_state(changed)
        finally:
            transaction_connection.reset(context)
    return {"acknowledged": acknowledged, "state": state, "progressPolling": True, "features": SYNC_FEATURES,
            "partial": True, "revisions": revisions}
