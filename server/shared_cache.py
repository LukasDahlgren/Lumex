"""Private, disposable encrypted objects. Postgres holds only the index and upload reservations."""
import asyncio
import logging
import os
import uuid
from functools import lru_cache

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field
from typing import Literal

LIMIT = 10_000_000_000
DAYS = {"index": 90, "subtitle": 90, "start": 30, "resume": 2, "tmdb": 7}
SCHEMA = """
CREATE TABLE IF NOT EXISTS shared_cache (
    object_id uuid PRIMARY KEY,
    slot text NOT NULL,
    version text NOT NULL,
    kind text NOT NULL,
    bytes integer NOT NULL,
    created timestamptz NOT NULL DEFAULT now(),
    touched timestamptz NOT NULL DEFAULT now(),
    expires timestamptz NOT NULL DEFAULT now() + interval '5 minutes',
    ready boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS shared_cache_slot ON shared_cache(slot);
"""
BUCKET = os.getenv("CACHE_BUCKET")


@lru_cache(maxsize=1)
def storage():
    if not BUCKET or not os.getenv("CACHE_ACCESS_KEY_ID") or not os.getenv("CACHE_SECRET_ACCESS_KEY"):
        raise HTTPException(503, "Shared cache disabled")
    import boto3
    from botocore.config import Config
    return boto3.client("s3", endpoint_url="https://t3.storageapi.dev", region_name="auto",
                        aws_access_key_id=os.environ["CACHE_ACCESS_KEY_ID"],
                        aws_secret_access_key=os.environ["CACHE_SECRET_ACCESS_KEY"],
                        config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"},
                                      connect_timeout=3, read_timeout=5, retries={"max_attempts": 1}))


class Lookup(BaseModel):
    slot: str = Field(pattern=r"^[a-f0-9]{64}$")
    version: str = Field(pattern=r"^[a-f0-9]{64}$")
    # False for an existence check, which must not count as use in the eviction order.
    touch: bool = True


class Reservation(Lookup):
    kind: Literal["index", "subtitle", "start", "resume", "tmdb"]
    bytes: int = Field(gt=28, le=80 * 1024**2 + 28)


def key(object_id):
    return f"preload/v1/{object_id}"


def evict(conn, incoming, batch=None):
    """Makes room for `incoming` bytes, or with none also clears expired rows. Returns (fits, rows deleted)."""
    # Independent lock: object deletion must never block normal library sync.
    conn.execute("SELECT pg_advisory_xact_lock(17687102)")
    # Apply shortened lifetimes to rows stored under older limits. A completed row expires at most
    # five minutes after created + its lifetime, so this touches nothing once caught up.
    conn.execute("""UPDATE shared_cache c SET expires = c.created + d.days * interval '1 day'
        FROM unnest(%s::text[], %s::int[]) AS d(kind, days)
        WHERE c.kind = d.kind AND c.expires > c.created + d.days * interval '1 day' + interval '5 minutes'""",
                 (list(DAYS), list(DAYS.values())))
    total = conn.execute("SELECT COALESCE(sum(bytes), 0) AS n FROM shared_cache").fetchone()["n"] + incoming
    # Expired rows first, then resume windows, openings, and the small kinds last; least recently used first.
    rows = conn.execute("""SELECT object_id, bytes, expires <= now() AS expired FROM shared_cache
        WHERE created < now() - interval '5 minutes' AND (expires <= now() OR %s)
        ORDER BY expired DESC, CASE kind WHEN 'resume' THEN 0 WHEN 'start' THEN 1 ELSE 2 END, touched ASC
        LIMIT %s""", (total > LIMIT, batch)).fetchall()
    deleted = 0
    for row in rows:
        # An upload waits on this, so it deletes only what it needs. The sweep clears the rest.
        if total <= LIMIT and (incoming or not row["expired"]):
            break
        storage().delete_object(Bucket=BUCKET, Key=key(row["object_id"]))
        conn.execute("DELETE FROM shared_cache WHERE object_id = %s", (row["object_id"],))
        total -= row["bytes"]
        deleted += 1
    return total <= LIMIT, deleted


def prune(conn, incoming=0):
    return evict(conn, incoming)[0]


SWEEP_BATCH = 25


def sweep(connection):
    # Commit between batches: reservations wait for the same lock.
    while True:
        with connection() as conn:
            if evict(conn, 0, SWEEP_BATCH)[1] < SWEEP_BATCH:
                return


def routes(connection):
    router = APIRouter()

    @router.post("/lookup")
    def lookup(item: Lookup):
        client = storage()
        with connection() as conn:
            row = conn.execute("""UPDATE shared_cache SET touched = CASE WHEN %s THEN now() ELSE touched END
                WHERE slot = %s AND version = %s AND ready AND expires > now()
                RETURNING object_id, bytes""", (item.touch, item.slot, item.version)).fetchone()
        if not row:
            return {}
        return {"bytes": row["bytes"], "url": client.generate_presigned_url(
            "get_object", Params={"Bucket": BUCKET, "Key": key(row["object_id"])}, ExpiresIn=120)}

    @router.post("/usage")
    def usage():
        # Lets background seeding stop well before uploads would start evicting each other.
        with connection() as conn:
            total = conn.execute("SELECT COALESCE(sum(bytes), 0) AS n FROM shared_cache").fetchone()["n"]
        return {"bytes": int(total), "limit": LIMIT}

    @router.post("/reserve")
    def reserve(item: Reservation):
        client = storage()
        object_id = uuid.uuid4()
        with connection() as conn:
            if not prune(conn, item.bytes):
                return {}
            conn.execute("""INSERT INTO shared_cache(object_id, slot, version, kind, bytes)
                VALUES (%s, %s, %s, %s, %s)""", (object_id, item.slot, item.version, item.kind, item.bytes))
        return {"id": object_id, "url": client.generate_presigned_url("put_object", Params={
            "Bucket": BUCKET, "Key": key(object_id), "ContentLength": item.bytes}, ExpiresIn=120)}

    @router.post("/complete/{object_id}", status_code=204)
    def complete(object_id: uuid.UUID):
        # Publish only after a successful PUT. Older uploads finishing late cannot supersede newer ones.
        with connection() as conn:
            conn.execute("SELECT pg_advisory_xact_lock(17687102)")
            row = conn.execute("""SELECT slot, kind, created FROM shared_cache
                WHERE object_id = %s AND NOT ready AND expires > now()""", (object_id,)).fetchone()
            if not row:
                return
            conn.execute("""UPDATE shared_cache SET expires = LEAST(expires, now()) WHERE slot = %s AND created < %s""",
                         (row["slot"], row["created"]))
            conn.execute("""UPDATE shared_cache SET ready = true, expires = now() + %s * interval '1 day'
                WHERE object_id = %s""", (DAYS[row["kind"]], object_id))

    return router


async def cleanup(connection):
    while True:
        try:
            await asyncio.to_thread(sweep, connection)
        except Exception:
            logging.warning("Shared cache cleanup failed, retrying in one hour")
        await asyncio.sleep(3600)
