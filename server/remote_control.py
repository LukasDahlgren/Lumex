"""Lets one of the owner's computers see and switch sharing on another.

A computer appears here only while its owner allows it there and Lumex is running. It collects each
command once, and an uncollected command expires, so nothing is switched on long after the request.
"""
from typing import Annotated, Literal
import uuid

from fastapi import APIRouter, HTTPException, Query
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field

HOST_TTL_SEC = 45
COMMAND_TTL_SEC = 20
WATCH_TTL_SEC = 15

SCHEMA = """
CREATE TABLE IF NOT EXISTS remote_hosts (
    device_id TEXT PRIMARY KEY,
    device_name TEXT NOT NULL,
    state JSONB NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    watched_until TIMESTAMPTZ NOT NULL DEFAULT '-infinity'
);
CREATE TABLE IF NOT EXISTS remote_commands (
    id UUID PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES remote_hosts (device_id) ON DELETE CASCADE,
    action JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);
"""

DeviceId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")]
PlaybackId = Annotated[str, Field(pattern=r"^[A-Za-z0-9_-]{8,128}$")]
SwitchName = Literal["browser", "tv", "dlna", "home", "away"]
AccessMode = Literal["tailscale", "public"]
Seconds = Annotated[float, Field(ge=0, le=10**7)]
OCTET = r"(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])"
LanIp = Annotated[str, Field(pattern=rf"^(?:10\.{OCTET}|172\.(?:1[6-9]|2[0-9]|3[01])|192\.168)\.{OCTET}\.{OCTET}$")]
Mac = Annotated[str, Field(pattern=r"^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$")]
Count = Annotated[int, Field(ge=0, le=1000)]


class SwitchState(BaseModel):
    on: bool
    busy: bool = False
    error: str | None = Field(default=None, max_length=300)


class Stream(BaseModel):
    id: str = Field(max_length=200)
    source: SwitchName
    title: str = Field(max_length=300)
    device: str = Field(max_length=100)
    status: str = Field(max_length=40)
    delivery: Literal["direct", "remux", "transcode"]
    resolution: str | None = Field(default=None, max_length=40)
    hdr: str | None = Field(default=None, max_length=40)
    posterUrl: str | None = Field(default=None, max_length=300, pattern=r"^https://\S+$")
    target: str | None = Field(default=None, max_length=40)
    bitsPerSecond: float = Field(ge=0, le=10**12)
    positionSec: Seconds | None = None
    durationSec: Seconds | None = None
    playbackId: PlaybackId | None = None


class PendingTv(BaseModel):
    ip: LanIp
    name: str = Field(max_length=100)


class SharingLimit(BaseModel):
    """What the app's TV Sharing settings accept. 0 is no limit."""
    maxBitrateMbps: Literal[0] | Annotated[int, Field(strict=True, ge=8, le=200)]
    maxResolution: Literal[0, 720, 1080]


class Health(BaseModel):
    driveBitsPerSecond: float = Field(ge=0, le=10**12)
    conversions: Count
    maxConversions: Count


class CommandResult(BaseModel):
    id: uuid.UUID
    ok: bool
    message: str | None = Field(default=None, max_length=300)


class HostState(BaseModel):
    switches: dict[SwitchName, SwitchState]
    streams: list[Stream] = Field(default_factory=list, max_length=50)
    bitsPerSecond: float = Field(default=0, ge=0, le=10**12)
    results: list[CommandResult] = Field(default_factory=list, max_length=10)
    # A host with an older Lumex leaves these out.
    pairingCode: str | None = Field(default=None, pattern=r"^[0-9]{4,12}$")
    pending: list[PendingTv] | None = Field(default=None, max_length=20)
    limit: SharingLimit | None = None
    health: Health | None = None
    accessMode: AccessMode | None = None
    publicUrl: str | None = Field(default=None, max_length=300, pattern=r"^https://\S+$")
    macs: list[Mac] | None = Field(default=None, max_length=4)
    home: SwitchState | None = None
    away: SwitchState | None = None
    awayKind: Literal["tailscale", "domain"] | None = None


class HostReport(BaseModel):
    deviceId: DeviceId
    deviceName: str = Field(min_length=1, max_length=80)
    state: HostState


class SwitchAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["switch"]
    name: SwitchName
    on: bool


class StopStreamAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["stop-stream"]
    playbackId: PlaybackId


class AnswerTvAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["answer-tv"]
    ip: LanIp
    decision: Literal["allow-once", "remember", "block"]


class SetLimitAction(SharingLimit):
    model_config = ConfigDict(extra="forbid")
    type: Literal["set-limit"]


class SetAccessModeAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["set-access-mode"]
    mode: AccessMode


class WakeAction(BaseModel):
    """Asks a computer that is on to wake another one on its network."""
    model_config = ConfigDict(extra="forbid")
    type: Literal["wake"]
    macs: list[Mac] = Field(min_length=1, max_length=4)


class CommandRequest(BaseModel):
    deviceId: DeviceId
    action: Annotated[
        SwitchAction | StopStreamAction | AnswerTvAction | SetLimitAction | SetAccessModeAction | WakeAction,
        Field(discriminator="type"),
    ]


class HostRemoval(BaseModel):
    deviceId: DeviceId


def routes(connection):
    router = APIRouter()

    @router.post("/report")
    def report(payload: HostReport):
        """A host publishes its state and collects the commands waiting for it."""
        with connection() as conn:
            host = conn.execute(
                """INSERT INTO remote_hosts (device_id, device_name, state, expires_at)
                   VALUES (%s, %s, %s, NOW() + %s * INTERVAL '1 second')
                   ON CONFLICT (device_id) DO UPDATE
                   SET device_name = EXCLUDED.device_name, state = EXCLUDED.state, expires_at = EXCLUDED.expires_at
                   RETURNING watched_until > NOW() AS watched""",
                (payload.deviceId, payload.deviceName, Jsonb(payload.state.model_dump(mode="json", exclude_none=True)), HOST_TTL_SEC),
            ).fetchone()
            rows = conn.execute(
                """DELETE FROM remote_commands WHERE device_id = %s
                   RETURNING id, action, created_at, created_at > NOW() - %s * INTERVAL '1 second' AS fresh""",
                (payload.deviceId, COMMAND_TTL_SEC),
            ).fetchall()
        commands = sorted((row for row in rows if row["fresh"]), key=lambda row: row["created_at"])
        return {"watched": host["watched"], "commands": [{"id": str(row["id"]), "action": row["action"]} for row in commands]}

    @router.post("/remove")
    def remove(payload: HostRemoval):
        """The owner stopped allowing control on that computer. Its waiting commands go too."""
        with connection() as conn:
            conn.execute("DELETE FROM remote_hosts WHERE device_id = %s", (payload.deviceId,))
        return {"ok": True}

    @router.get("/hosts")
    def hosts(excludeDevice: Annotated[DeviceId, Query()], watch: bool = True):
        """The computers that can be controlled now. Watching makes them report more often for a while."""
        with connection() as conn:
            conn.execute("DELETE FROM remote_hosts WHERE expires_at <= NOW()")
            if watch:
                conn.execute("UPDATE remote_hosts SET watched_until = NOW() + %s * INTERVAL '1 second' WHERE device_id <> %s",
                             (WATCH_TTL_SEC, excludeDevice))
            rows = conn.execute("SELECT device_id, device_name, state FROM remote_hosts WHERE device_id <> %s",
                                (excludeDevice,)).fetchall()
        return {"hosts": [{"deviceId": row["device_id"], "deviceName": row["device_name"], "state": row["state"]}
                          for row in sorted(rows, key=lambda row: (row["device_name"], row["device_id"]))]}

    @router.post("/command")
    def command(payload: CommandRequest):
        with connection() as conn:
            row = conn.execute(
                """INSERT INTO remote_commands (id, device_id, action)
                   SELECT %s, device_id, %s FROM remote_hosts WHERE device_id = %s AND expires_at > NOW()
                   RETURNING id""",
                (uuid.uuid4(), Jsonb(payload.action.model_dump()), payload.deviceId),
            ).fetchone()
        if row is None:
            raise HTTPException(status_code=409, detail="That computer is not available")
        return {"id": str(row["id"])}

    return router
