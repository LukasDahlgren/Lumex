#!/usr/bin/env python3
"""
gwatch - Custom local Web UI for browsing encrypted Google Drive movies (movies-crypt:)
and launching them directly in mpv with one click (zero URL copying, 0 GB local disk).
"""

import argparse
import base64
import csv
import http.client
import json
import os
import queue
import re
import secrets
import select
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import uuid
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# Hide console windows for background tools launched by the desktop app.
NO_WINDOW_FLAGS = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

REPO_ROOT = Path(__file__).resolve().parent.parent
REMOTE_NAME = os.environ.get("GMOVIE_REMOTE", "movies-crypt").rstrip(":")
DRIVE_NAME = os.environ.get("GMOVIE_DRIVE_REMOTE", "gdrive").rstrip(":")
REMOTE = f"{REMOTE_NAME}:"
DRIVE_REMOTE = f"{DRIVE_NAME}:"

VIDEO_EXTS = {".mkv", ".mp4", ".avi", ".mov", ".m4v", ".webm", ".ts", ".m2ts", ".wmv"}

JOBS = {}
JOB_PROCS = {}
JOB_RC_ADDRS = {}
JOB_QUEUE = queue.Queue()
JOBS_LOCK = threading.Lock()
JOB_WORKER_STARTED = False
RCLONE_SERVE_PID = None
RCLONE_SERVE_PROC = None
STREAM_PROXY_SERVER = None
STREAM_PROXY_THREAD = None
STREAM_RCD_PORT = 0
STREAM_RC_ADDR = None
STREAM_RC_AUTH = None
STREAM_DIRTY = False
STREAM_LOCK = threading.Lock()
STREAM_TOKEN_TO_TARGET = {}
STREAM_PATH_TO_TOKEN = {}
ACTIVE_PROXY_REQUESTS = 0
LAST_STREAM_ACTIVITY = 0.0
STREAM_IDLE_GRACE = 60.0
LIBRARY_CACHE = {
    "version": 1,
    "remote": REMOTE,
    "syncedAt": None,
    "seededFromMeta": False,
    "space": None,
    "files": [],
}
LIBRARY_LOCK = threading.Lock()
EXT_PROC_CACHE = {}
EXT_SCAN_LOCK = threading.Lock()
EXT_SCAN_RESULT = {"ts": 0.0, "jobs": {}}
META_CACHE = {}
META_INFLIGHT = set()
META_LOCK = threading.Lock()
POSTER_CACHE = {}
POSTER_INFLIGHT = set()
POSTER_LOCK = threading.Lock()
OVERRIDES = {}
OVERRIDES_LOCK = threading.Lock()
HISTORY_LOCK = threading.Lock()
WATCH_HISTORY = []
MOVIE_PROGRESS = {}
DEVICE_NAME = os.environ.get("GWATCH_DEVICE", "").strip() or socket.gethostname()
SYNC_URL = ""
SYNC_TOKEN = ""
SYNC_STATUS = {"enabled": False, "connected": False, "lastSyncAt": None, "lastError": None, "host": ""}
SYNC_STATUS_LOCK = threading.Lock()
SYNC_QUEUE = queue.Queue()
SYNC_WORKER_STARTED = False
SYNC_WORKER_LOCK = threading.Lock()
SYNC_PULL_LOCK = threading.Lock()
SYNC_REVISIONS = {}
SYNC_DOMAINS = ("library", "overrides", "meta", "posters", "preferences", "progress", "history")
TMDB_API_KEY = os.environ.get("TMDB_API_KEY", "").strip()
STREAM_PORT = 0
MPV_BIN = None
FFPROBE_BIN = None

SHUTDOWN_EVENT = threading.Event()
CLIENTS_LOCK = threading.Lock()
ACTIVE_CLIENTS = {}
HAD_CLIENT = False
LAST_CLIENT_DISCONNECT = 0.0
PLAYER_LOCK = threading.Lock()
PLAYER_PROCS = []
SERVER_REF = None


def get_cache_path() -> Path:
    return REPO_ROOT / "media-cache.json"


def get_library_cache_path() -> Path:
    return REPO_ROOT / "library-cache.json"


def get_poster_cache_path() -> Path:
    return REPO_ROOT / "poster-cache.json"


def get_overrides_path() -> Path:
    return REPO_ROOT / "media-overrides.json"


def get_history_cache_path() -> Path:
    return REPO_ROOT / "watch-history.json"


def get_sync_config_path() -> Path:
    return REPO_ROOT / ".gwatch-sync.json"


def load_sync_config():
    global SYNC_URL, SYNC_TOKEN
    url = os.environ.get("GWATCH_SYNC_URL", "").strip()
    token = os.environ.get("GWATCH_SYNC_TOKEN", "").strip()
    cfg_path = get_sync_config_path()
    if (not url or not token) and cfg_path.exists():
        try:
            raw = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                if not url:
                    url = str(raw.get("url") or "").strip()
                if not token:
                    token = str(raw.get("token") or "").strip()
        except Exception:
            pass
    SYNC_URL = url.rstrip("/")
    SYNC_TOKEN = token
    host = ""
    if SYNC_URL:
        try:
            host = urllib.parse.urlparse(SYNC_URL).hostname or SYNC_URL
        except Exception:
            host = SYNC_URL
    with SYNC_STATUS_LOCK:
        SYNC_STATUS["enabled"] = bool(SYNC_URL and SYNC_TOKEN)
        SYNC_STATUS["host"] = host
        if not SYNC_STATUS["enabled"]:
            SYNC_STATUS["connected"] = False
            SYNC_STATUS["lastError"] = None


def get_sync_status() -> dict:
    with SYNC_STATUS_LOCK:
        return dict(SYNC_STATUS)


def load_history_cache():
    global WATCH_HISTORY, MOVIE_PROGRESS
    path = get_history_cache_path()
    if not path.exists():
        return
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            hist = raw.get("history")
            prog = raw.get("progress")
            with HISTORY_LOCK:
                WATCH_HISTORY = hist if isinstance(hist, list) else []
                MOVIE_PROGRESS = prog if isinstance(prog, dict) else {}
    except Exception:
        pass


def save_history_cache():
    path = get_history_cache_path()
    tmp = path.with_suffix(".tmp")
    try:
        with HISTORY_LOCK:
            data = json.dumps(
                {"history": WATCH_HISTORY[:200], "progress": MOVIE_PROGRESS},
                indent=2,
                ensure_ascii=False,
            )
        tmp.write_text(data, encoding="utf-8")
        tmp.replace(path)
    except Exception:
        pass


def _sync_request(method: str, endpoint: str, payload: dict | None = None, timeout: float = 12.0) -> dict | None:
    if not SYNC_URL or not SYNC_TOKEN:
        return None
    url = f"{SYNC_URL}{endpoint}"
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {
        "Authorization": f"Bearer {SYNC_TOKEN}",
        "Accept": "application/json",
    }
    if body is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            parsed = json.loads(raw) if raw.strip() else {}
        with SYNC_STATUS_LOCK:
            SYNC_STATUS["connected"] = True
            SYNC_STATUS["lastSyncAt"] = _utc_now_iso()
            SYNC_STATUS["lastError"] = None
        return parsed if isinstance(parsed, dict) else {}
    except Exception as exc:
        with SYNC_STATUS_LOCK:
            SYNC_STATUS["connected"] = False
            SYNC_STATUS["lastError"] = str(exc)
        return None


def _ensure_sync_worker():
    global SYNC_WORKER_STARTED
    with SYNC_WORKER_LOCK:
        if SYNC_WORKER_STARTED:
            return
        SYNC_WORKER_STARTED = True
    threading.Thread(target=_sync_worker_loop, daemon=True).start()


def _sync_worker_loop():
    while True:
        method, endpoint, payload = SYNC_QUEUE.get()
        try:
            _sync_request(method, endpoint, payload, timeout=15.0)
        finally:
            SYNC_QUEUE.task_done()


def enqueue_sync(method: str, endpoint: str, payload: dict | None = None):
    if not SYNC_URL or not SYNC_TOKEN:
        return
    _ensure_sync_worker()
    SYNC_QUEUE.put((method, endpoint, payload))


def record_local_play(rel_path: str, title: str, duration_sec: int | None = None) -> dict:
    clean_path = rel_path.lstrip("/")
    now_iso = _utc_now_iso()
    with HISTORY_LOCK:
        prev = dict(MOVIE_PROGRESS.get(clean_path) or {})
        play_count = int(prev.get("playCount") or 0) + 1
        prog = {
            "positionSec": float(prev.get("positionSec") or 0),
            "durationSec": float(duration_sec) if duration_sec else prev.get("durationSec"),
            "watched": bool(prev.get("watched", False)),
            "playCount": play_count,
            "lastPlayedAt": now_iso,
            "device": DEVICE_NAME,
        }
        MOVIE_PROGRESS[clean_path] = prog
        WATCH_HISTORY.insert(0, {
            "path": clean_path,
            "title": title,
            "device": DEVICE_NAME,
            "durationSec": duration_sec,
            "positionSec": prog["positionSec"],
            "playedAt": now_iso,
        })
        if len(WATCH_HISTORY) > 200:
            del WATCH_HISTORY[200:]
    save_history_cache()
    enqueue_sync("POST", "/api/history/play", {
        "path": clean_path,
        "title": title,
        "device": DEVICE_NAME,
        "durationSec": duration_sec,
    })
    return prog


def migrate_history_path(old_path: str, new_path: str):
    clean_old = old_path.lstrip("/")
    clean_new = new_path.lstrip("/")
    changed = False
    with HISTORY_LOCK:
        if clean_old in MOVIE_PROGRESS:
            MOVIE_PROGRESS[clean_new] = MOVIE_PROGRESS.pop(clean_old)
            changed = True
        for h in WATCH_HISTORY:
            if h.get("path") == clean_old:
                h["path"] = clean_new
                changed = True
    if changed:
        save_history_cache()


def remove_history_path(rel_path: str):
    clean_path = rel_path.lstrip("/")
    changed = False
    with HISTORY_LOCK:
        if clean_path in MOVIE_PROGRESS:
            MOVIE_PROGRESS.pop(clean_path, None)
            changed = True
    if changed:
        save_history_cache()


def pull_cloud_state(bootstrap_if_empty: bool = False) -> tuple[bool, str | None]:
    # Startup and a visible browser tab can both request a pull.
    with SYNC_PULL_LOCK:
        return _pull_cloud_state(bootstrap_if_empty)


def _fetch_cloud_patch(revisions: dict) -> tuple[dict, dict] | None:
    result = _sync_request("POST", "/api/sync/exchange", {"operations": [], "revisions": revisions}, timeout=15.0)
    if not isinstance(result, dict) or not isinstance(result.get("state"), dict):
        return None
    state = result["state"]
    partial = result.get("partial") is True
    next_revisions = result.get("revisions") if partial else {}
    if partial:
        if not isinstance(next_revisions, dict) or any(
            not isinstance(next_revisions.get(key), str) or not next_revisions[key].isdigit()
            or (next_revisions[key] != revisions.get(key) and key not in state)
            for key in SYNC_DOMAINS
        ):
            return None
    elif any(key not in state for key in SYNC_DOMAINS):
        return None
    for key, value in state.items():
        if key not in SYNC_DOMAINS or not isinstance(value, list if key == "history" else dict):
            return None
    if "library" in state and not isinstance(state["library"].get("files"), list):
        return None
    return state, next_revisions


def _pull_cloud_state(bootstrap_if_empty: bool = False) -> tuple[bool, str | None]:
    """Pull shared state from Railway sync backend and refresh local caches."""
    global LIBRARY_CACHE, OVERRIDES, META_CACHE, POSTER_CACHE, WATCH_HISTORY, MOVIE_PROGRESS
    global SYNC_REVISIONS
    if not SYNC_URL or not SYNC_TOKEN:
        return (False, "Cloud sync is not configured")

    fetched = _fetch_cloud_patch(SYNC_REVISIONS)
    if fetched is None:
        return (False, get_sync_status().get("lastError") or "Failed to reach Railway sync server")
    state, next_revisions = fetched

    cloud_lib = state.get("library") if isinstance(state.get("library"), dict) else {}
    cloud_files = cloud_lib.get("files") if isinstance(cloud_lib.get("files"), list) else []
    cloud_overrides = state.get("overrides") if isinstance(state.get("overrides"), dict) else {}
    cloud_meta = state.get("meta") if isinstance(state.get("meta"), dict) else {}
    cloud_posters = state.get("posters") if isinstance(state.get("posters"), dict) else {}
    cloud_progress = state.get("progress") if isinstance(state.get("progress"), dict) else {}
    cloud_history = state.get("history") if isinstance(state.get("history"), list) else []

    cloud_is_empty = (
        not cloud_files
        and not cloud_overrides
        and not cloud_meta
        and not cloud_posters
        and not cloud_history
        and not cloud_lib.get("syncedAt")
    )

    if bootstrap_if_empty and all(key in state for key in SYNC_DOMAINS) and cloud_is_empty:
        with LIBRARY_LOCK:
            local_lib = {
                "remote": LIBRARY_CACHE.get("remote") or REMOTE,
                "syncedAt": LIBRARY_CACHE.get("syncedAt"),
                "seededFromMeta": bool(LIBRARY_CACHE.get("seededFromMeta", False)),
                "space": LIBRARY_CACHE.get("space"),
                "files": [dict(f) for f in (LIBRARY_CACHE.get("files") or [])],
            }
        with OVERRIDES_LOCK:
            local_ov = dict(OVERRIDES)
        with META_LOCK:
            local_meta = {key: value for key, value in META_CACHE.items()
                          if isinstance(value, dict) and not value.get("error")}
        with POSTER_LOCK:
            local_posters = dict(POSTER_CACHE)

        if local_lib["files"] or local_ov or local_meta or local_posters:
            boot = _sync_request("POST", "/api/sync/bootstrap", {
                "library": local_lib,
                "overrides": local_ov,
                "meta": local_meta,
                "posters": local_posters,
            }, timeout=25.0)
            if boot is not None:
                refreshed = _fetch_cloud_patch({})
                if refreshed is not None:
                    state, next_revisions = refreshed
                    cloud_lib = state.get("library") if isinstance(state.get("library"), dict) else {}
                    cloud_files = cloud_lib.get("files") if isinstance(cloud_lib.get("files"), list) else []
                    cloud_overrides = state.get("overrides") if isinstance(state.get("overrides"), dict) else {}
                    cloud_meta = state.get("meta") if isinstance(state.get("meta"), dict) else {}
                    cloud_posters = state.get("posters") if isinstance(state.get("posters"), dict) else {}
                    cloud_progress = state.get("progress") if isinstance(state.get("progress"), dict) else {}
                    cloud_history = state.get("history") if isinstance(state.get("history"), list) else []

    if "library" in state:
        normalized = []
        for it in cloud_files:
            norm = _normalize_library_item(it)
            if norm:
                normalized.append(norm)
        with LIBRARY_LOCK:
            LIBRARY_CACHE["remote"] = str(cloud_lib.get("remote") or REMOTE)
            LIBRARY_CACHE["syncedAt"] = cloud_lib.get("syncedAt")
            LIBRARY_CACHE["seededFromMeta"] = bool(cloud_lib.get("seededFromMeta", False))
            if cloud_lib.get("space") is not None:
                LIBRARY_CACHE["space"] = cloud_lib.get("space")
            LIBRARY_CACHE["files"] = normalized
        save_library_cache()

    if "overrides" in state:
        with OVERRIDES_LOCK:
            OVERRIDES = dict(cloud_overrides)
        save_overrides()

    if cloud_meta:
        with META_LOCK:
            META_CACHE.update(cloud_meta)
        save_meta_cache()

    if cloud_posters:
        with POSTER_LOCK:
            POSTER_CACHE.update(cloud_posters)
        save_poster_cache()

    if "progress" in state or "history" in state:
        with HISTORY_LOCK:
            if "progress" in state:
                MOVIE_PROGRESS = dict(cloud_progress)
            if "history" in state:
                WATCH_HISTORY = list(cloud_history)
        save_history_cache()

    SYNC_REVISIONS = next_revisions

    return (True, None)


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _normalize_library_item(item: dict) -> dict | None:
    if not isinstance(item, dict):
        return None
    rel_path = str(item.get("Path") or item.get("path") or "").lstrip("/")
    if not rel_path:
        return None
    name = str(item.get("Name") or item.get("name") or rel_path.rsplit("/", 1)[-1])
    try:
        size = int(item.get("Size") if "Size" in item else (item.get("size") or 0))
    except Exception:
        size = 0
    mod_time = str(item.get("ModTime") or item.get("modTime") or "")
    mime = str(item.get("MimeType") or item.get("mimeType") or "")
    return {
        "Path": rel_path,
        "Name": name,
        "Size": max(0, size),
        "ModTime": mod_time,
        "MimeType": mime,
    }


def save_library_cache():
    path = get_library_cache_path()
    tmp = path.with_suffix(".tmp")
    try:
        with LIBRARY_LOCK:
            data = json.dumps(LIBRARY_CACHE, indent=2, ensure_ascii=False)
        tmp.write_text(data, encoding="utf-8")
        tmp.replace(path)
    except Exception:
        pass


def load_library_cache():
    global LIBRARY_CACHE
    path = get_library_cache_path()
    if path.exists():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                files = []
                for it in (raw.get("files") or []):
                    norm = _normalize_library_item(it)
                    if norm:
                        files.append(norm)
                space = raw.get("space") if isinstance(raw.get("space"), dict) else None
                LIBRARY_CACHE = {
                    "version": 1,
                    "remote": str(raw.get("remote") or REMOTE),
                    "syncedAt": raw.get("syncedAt"),
                    "seededFromMeta": bool(raw.get("seededFromMeta", False)),
                    "space": space,
                    "files": files,
                }
                return
        except Exception:
            pass

    # Zero-read bootstrap: seed initial library cache from existing media-cache.json keys
    seeded_by_path = {}
    with META_LOCK:
        meta_keys = list(META_CACHE.keys())
    for key in meta_keys:
        parts = key.rsplit("|", 2)
        if len(parts) != 3:
            continue
        rel_path, size_str, mod_time = parts
        if not rel_path:
            continue
        try:
            size = int(size_str)
        except Exception:
            size = 0
        prev = seeded_by_path.get(rel_path)
        if prev is None or mod_time > prev["ModTime"]:
            seeded_by_path[rel_path] = {
                "Path": rel_path,
                "Name": rel_path.rsplit("/", 1)[-1],
                "Size": max(0, size),
                "ModTime": mod_time,
                "MimeType": "",
            }

    if seeded_by_path:
        LIBRARY_CACHE = {
            "version": 1,
            "remote": REMOTE,
            "syncedAt": None,
            "seededFromMeta": True,
            "space": None,
            "files": sorted(seeded_by_path.values(), key=lambda x: x["Path"].lower()),
        }
        save_library_cache()


def upsert_library_item(
    rel_path: str,
    size: int | None = None,
    mod_time: str | None = None,
    mime_type: str | None = None,
) -> dict:
    clean_path = rel_path.lstrip("/")
    name = clean_path.rsplit("/", 1)[-1]
    with LIBRARY_LOCK:
        files = LIBRARY_CACHE.setdefault("files", [])
        for existing in files:
            if existing.get("Path") == clean_path:
                existing["Name"] = name
                if size is not None:
                    existing["Size"] = max(0, int(size))
                if mod_time is not None:
                    existing["ModTime"] = str(mod_time)
                if mime_type is not None:
                    existing["MimeType"] = str(mime_type)
                updated = dict(existing)
                break
        else:
            updated = {
                "Path": clean_path,
                "Name": name,
                "Size": max(0, int(size or 0)),
                "ModTime": str(mod_time or _utc_now_iso()),
                "MimeType": str(mime_type or ""),
            }
            files.append(updated)
    save_library_cache()
    enqueue_sync("POST", "/api/library/upsert", updated)
    return updated


def remove_library_item(rel_path: str) -> bool:
    clean_path = rel_path.lstrip("/")
    removed = False
    with LIBRARY_LOCK:
        files = LIBRARY_CACHE.get("files") or []
        kept = [f for f in files if f.get("Path") != clean_path]
        if len(kept) != len(files):
            LIBRARY_CACHE["files"] = kept
            removed = True
    if removed:
        save_library_cache()
    return removed


def rename_library_item(old_path: str, new_path: str):
    clean_old = old_path.lstrip("/")
    clean_new = new_path.lstrip("/")
    new_name = clean_new.rsplit("/", 1)[-1]
    changed = False
    with LIBRARY_LOCK:
        for item in (LIBRARY_CACHE.get("files") or []):
            if item.get("Path") == clean_old:
                item["Path"] = clean_new
                item["Name"] = new_name
                changed = True
                break
    if changed:
        save_library_cache()


def lookup_meta_cached(cache_key: str, rel_path: str, size: int) -> dict | None:
    with META_LOCK:
        exact = META_CACHE.get(cache_key)
        if isinstance(exact, dict) and (not exact.get("error") or exact.get("retryAfter", 0) > time.time()):
            return exact
    return None


def _is_video_item(path: str, size: int, mime: str) -> bool:
    mime_l = (mime or "").lower()
    return (
        Path(path).suffix.lower() in VIDEO_EXTS
        or mime_l.startswith("video/")
        or (size >= 50 * 1024 * 1024 and mime_l in ("", "application/octet-stream"))
    )


def build_library_file_payload(item: dict) -> tuple[dict, bool]:
    path = item.get("Path", "")
    name = item.get("Name", path.rsplit("/", 1)[-1])
    size = int(item.get("Size", 0) or 0)
    mod_time = item.get("ModTime", "")
    mime = item.get("MimeType") or ""
    is_video = _is_video_item(path, size, mime)
    cache_key = f"{path}|{size}|{mod_time}"
    meta = lookup_meta_cached(cache_key, path, size)
    with OVERRIDES_LOCK:
        override = OVERRIDES.get(path)
    archived = bool(isinstance(override, dict) and override.get("archived"))
    with HISTORY_LOCK:
        progress = dict(MOVIE_PROGRESS.get(path)) if path in MOVIE_PROGRESS else None
    with META_LOCK:
        probing = cache_key in META_INFLIGHT
    poster_key, poster_url, poster_pending = resolve_movie_poster(path, name, is_video)
    return (
        {
            "path": path,
            "name": name,
            "size": size,
            "modTime": mod_time,
            "isVideo": is_video,
            "cacheKey": cache_key,
            "meta": meta,
            "override": override,
            "archived": archived,
            "progress": progress,
            "probing": probing,
            "posterKey": poster_key,
            "poster": poster_url,
            "posterPending": poster_pending,
        },
        poster_pending,
    )


def sync_library_from_drive() -> dict:
    proc = subprocess.run(
        ["rclone", "lsjson", "-R", "--files-only", "--fast-list", REMOTE],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=True,
        creationflags=NO_WINDOW_FLAGS,
    )
    raw_items = json.loads(proc.stdout or "[]")
    normalized = []
    for raw in raw_items:
        norm = _normalize_library_item(raw)
        if norm:
            normalized.append(norm)

    space = None
    try:
        sp_proc = subprocess.run(
            ["rclone", "about", DRIVE_REMOTE, "--json"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=15,
            creationflags=NO_WINDOW_FLAGS,
        )
        if sp_proc.returncode == 0 and sp_proc.stdout.strip():
            parsed_sp = json.loads(sp_proc.stdout)
            if isinstance(parsed_sp, dict):
                space = parsed_sp
    except Exception:
        pass

    now_iso = _utc_now_iso()
    with LIBRARY_LOCK:
        LIBRARY_CACHE["remote"] = REMOTE
        LIBRARY_CACHE["syncedAt"] = now_iso
        LIBRARY_CACHE["seededFromMeta"] = False
        LIBRARY_CACHE["files"] = normalized
        if space is not None:
            LIBRARY_CACHE["space"] = space
        snapshot = dict(LIBRARY_CACHE)
    save_library_cache()
    enqueue_sync("PUT", "/api/library", snapshot)
    return snapshot


def verify_remote_file(rel_path: str) -> tuple[str, dict | None, str | None]:
    """Single-file existence check on Google Drive right before streaming."""
    try:
        proc = subprocess.run(
            ["rclone", "lsjson", "--stat", f"{REMOTE}{rel_path}"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=25,
            creationflags=NO_WINDOW_FLAGS,
        )
    except subprocess.TimeoutExpired:
        return ("error", None, "Timed out checking Google Drive")
    except Exception as exc:
        return ("error", None, str(exc))

    if proc.returncode == 0 and proc.stdout.strip():
        try:
            info = json.loads(proc.stdout)
        except Exception as exc:
            return ("error", None, f"Unexpected rclone output: {exc}")
        if isinstance(info, dict) and not info.get("IsDir"):
            normalized = {
                "Path": rel_path,
                "Name": rel_path.rsplit("/", 1)[-1],
                "Size": max(0, int(info.get("Size", 0) or 0)),
                "ModTime": str(info.get("ModTime") or ""),
                "MimeType": str(info.get("MimeType") or ""),
            }
            return ("ok", normalized, None)
        return ("missing", None, "File not found on Google Drive — it may have been moved or deleted.")

    err_text = (proc.stderr or proc.stdout or "").strip()
    low = err_text.lower()
    auth_or_net = any(
        tok in low
        for tok in ("token", "oauth", "invalid_grant", "unauthorized", "401", "403", "429", "rate limit", "timeout", "no such host", "connection refused")
    )
    is_missing = (not auth_or_net) and (
        proc.returncode in (3, 4)
        or any(tok in low for tok in ("object not found", "file not found", "directory not found", "not found", "doesn't exist", "does not exist"))
    )
    if is_missing:
        return ("missing", None, "File not found on Google Drive — it may have been moved or deleted.")
    return ("error", None, err_text or f"rclone check failed (exit code {proc.returncode})")


def _normalize_playback_rel_path(rel_path: str):
    clean = str(rel_path or "").replace("\\", "/").lstrip("/")
    if not clean or clean.endswith("/") or "\x00" in clean:
        return None
    parts = clean.split("/")
    if any(not p or p in (".", "..") for p in parts):
        return None
    return clean


def register_playback_url(rel_path: str) -> str:
    clean = _normalize_playback_rel_path(rel_path)
    if not clean:
        return ""
    basename = clean.rsplit("/", 1)[-1]
    encoded_name = encode_remote_path(basename)
    with STREAM_LOCK:
        token = STREAM_PATH_TO_TOKEN.get(clean)
        if not token:
            token = secrets.token_urlsafe(18)
            STREAM_PATH_TO_TOKEN[clean] = token
            STREAM_TOKEN_TO_TARGET[token] = (clean, encoded_name)
        port = STREAM_PORT
    return f"http://127.0.0.1:{port}/stream/{token}/{encoded_name}"


def _revoke_playback_target_unlocked(rel_path: str):
    clean = _normalize_playback_rel_path(rel_path)
    if not clean:
        return
    token = STREAM_PATH_TO_TOKEN.pop(clean, None)
    if token:
        STREAM_TOKEN_TO_TARGET.pop(token, None)


class _PlaybackProxyHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        return

    def _handle_stream(self, method: str):
        global ACTIVE_PROXY_REQUESTS, LAST_STREAM_ACTIVITY
        raw_path = self.path.split("?", 1)[0]
        m = re.match(r"^/stream/([A-Za-z0-9_-]+)(?:/([^/]+))?$", raw_path)
        if not m:
            self.send_response(404)
            self.send_header("Content-Length", "9")
            self.end_headers()
            if method != "HEAD":
                self.wfile.write(b"Not Found")
            return

        token, req_name = m.group(1), m.group(2)
        with STREAM_LOCK:
            target = STREAM_TOKEN_TO_TARGET.get(token)
            rcd_port = STREAM_RCD_PORT
            rc_auth = STREAM_RC_AUTH
            proc = RCLONE_SERVE_PROC

        if not target:
            self.send_response(404)
            self.send_header("Content-Length", "9")
            self.end_headers()
            if method != "HEAD":
                self.wfile.write(b"Not Found")
            return

        rel_path, encoded_name = target
        if req_name is not None and req_name != encoded_name:
            if urllib.parse.unquote(req_name) != urllib.parse.unquote(encoded_name):
                self.send_response(404)
                self.send_header("Content-Length", "9")
                self.end_headers()
                if method != "HEAD":
                    self.wfile.write(b"Not Found")
                return

        if not rcd_port or not rc_auth or proc is None or proc.poll() is not None:
            self.send_response(503)
            self.send_header("Content-Length", "26")
            self.end_headers()
            if method != "HEAD":
                self.wfile.write(b"Stream backend unavailable")
            return

        with STREAM_LOCK:
            ACTIVE_PROXY_REQUESTS += 1
            LAST_STREAM_ACTIVITY = time.monotonic()

        conn = None
        try:
            headers = {"Authorization": rc_auth}
            for h in ("Range", "If-Range", "If-Modified-Since", "If-None-Match"):
                val = self.headers.get(h)
                if val is not None:
                    headers[h] = val

            upstream_path = f"/[{REMOTE}]/{encode_remote_path(rel_path)}"
            conn = http.client.HTTPConnection("127.0.0.1", rcd_port, timeout=30)
            conn.request(method, upstream_path, headers=headers)
            resp = conn.getresponse()

            self.send_response(resp.status)
            for h in (
                "Content-Type",
                "Content-Length",
                "Content-Range",
                "Accept-Ranges",
                "Last-Modified",
                "ETag",
                "Cache-Control",
                "Content-Disposition",
            ):
                val = resp.getheader(h)
                if val is not None:
                    self.send_header(h, val)
            self.send_header("Connection", "close")
            self.end_headers()
            self.close_connection = True

            if method != "HEAD":
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception:
            try:
                self.send_response(502)
                self.send_header("Content-Length", "11")
                self.end_headers()
                if method != "HEAD":
                    self.wfile.write(b"Bad Gateway")
            except Exception:
                pass
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:
                    pass
            with STREAM_LOCK:
                ACTIVE_PROXY_REQUESTS = max(0, ACTIVE_PROXY_REQUESTS - 1)
                LAST_STREAM_ACTIVITY = time.monotonic()

    def do_GET(self):
        self._handle_stream("GET")

    def do_HEAD(self):
        self._handle_stream("HEAD")

    def _method_not_allowed(self):
        self.send_response(405)
        self.send_header("Allow", "GET, HEAD")
        self.send_header("Content-Length", "18")
        self.end_headers()
        self.wfile.write(b"Method Not Allowed")

    do_POST = _method_not_allowed
    do_PUT = _method_not_allowed
    do_DELETE = _method_not_allowed
    do_PATCH = _method_not_allowed


class _PlaybackProxyServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def is_stream_server_running() -> bool:
    with STREAM_LOCK:
        return (
            RCLONE_SERVE_PROC is not None
            and RCLONE_SERVE_PROC.poll() is None
            and STREAM_PROXY_SERVER is not None
        )


def stop_stream_server():
    global RCLONE_SERVE_PROC, RCLONE_SERVE_PID, STREAM_PROXY_SERVER, STREAM_PROXY_THREAD
    global STREAM_RCD_PORT, STREAM_RC_ADDR, STREAM_RC_AUTH, STREAM_DIRTY
    with STREAM_LOCK:
        proc = RCLONE_SERVE_PROC
        proxy = STREAM_PROXY_SERVER
        RCLONE_SERVE_PROC = None
        RCLONE_SERVE_PID = None
        STREAM_PROXY_SERVER = None
        STREAM_PROXY_THREAD = None
        STREAM_RCD_PORT = 0
        STREAM_RC_ADDR = None
        STREAM_RC_AUTH = None
        STREAM_DIRTY = False
        STREAM_TOKEN_TO_TARGET.clear()
        STREAM_PATH_TO_TOKEN.clear()
    if proxy is not None:
        try:
            proxy.shutdown()
            proxy.server_close()
        except Exception:
            pass
    if proc is not None and proc.poll() is None:
        _terminate_proc(proc)


def _forget_stream_cache_unlocked():
    if not STREAM_RC_ADDR or not STREAM_RC_AUTH:
        return
    try:
        req = urllib.request.Request(
            f"http://{STREAM_RC_ADDR}/fscache/clear",
            data=b"{}",
            method="POST",
            headers={
                "Authorization": STREAM_RC_AUTH,
                "Content-Type": "application/json",
            },
        )
        with urllib.request.urlopen(req, timeout=2.0):
            pass
    except Exception:
        pass


def mark_stream_dirty(rel_path: str = ""):
    global STREAM_DIRTY
    with STREAM_LOCK:
        if rel_path:
            _revoke_playback_target_unlocked(rel_path)
        if RCLONE_SERVE_PROC is not None and RCLONE_SERVE_PROC.poll() is None:
            _forget_stream_cache_unlocked()
            STREAM_DIRTY = True


def ensure_stream_server(rel_path: str = "", idle_grace: float = 60.0) -> tuple[bool, str]:
    global STREAM_PORT, RCLONE_SERVE_PROC, RCLONE_SERVE_PID, STREAM_PROXY_SERVER, STREAM_PROXY_THREAD
    global STREAM_RCD_PORT, STREAM_RC_ADDR, STREAM_RC_AUTH, STREAM_DIRTY
    global LAST_STREAM_ACTIVITY, STREAM_IDLE_GRACE

    with STREAM_LOCK:
        LAST_STREAM_ACTIVITY = time.monotonic()
        running = (
            RCLONE_SERVE_PROC is not None
            and RCLONE_SERVE_PROC.poll() is None
            and STREAM_PROXY_SERVER is not None
        )
        STREAM_IDLE_GRACE = max(STREAM_IDLE_GRACE, idle_grace) if running else idle_grace

        if running:
            if STREAM_DIRTY:
                _forget_stream_cache_unlocked()
                STREAM_DIRTY = False
            return True, ""

        rcd_port = find_free_port(0)
        rcd_addr = f"127.0.0.1:{rcd_port}"
        rc_user = "gwatch"
        rc_pass = secrets.token_hex(24)
        rc_auth = "Basic " + base64.b64encode(f"{rc_user}:{rc_pass}".encode("utf-8")).decode("ascii")

        env = os.environ.copy()
        env["RCLONE_RC_USER"] = rc_user
        env["RCLONE_RC_PASS"] = rc_pass

        proc = subprocess.Popen(
            [
                "rclone", "rcd", "--rc-serve",
                "--rc-addr", rcd_addr,
                "--buffer-size", "128M",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=env,
            creationflags=NO_WINDOW_FLAGS,
        )

        ready = False
        for _ in range(100):
            if proc.poll() is not None:
                return False, "rclone rcd exited unexpectedly"
            try:
                with socket.create_connection(("127.0.0.1", rcd_port), timeout=0.2):
                    ready = True
                    break
            except OSError:
                time.sleep(0.1)

        if not ready:
            _terminate_proc(proc)
            return False, "Timed out starting local rclone stream server"

        try:
            proxy_port = find_free_port(STREAM_PORT)
            proxy = _PlaybackProxyServer(("127.0.0.1", proxy_port), _PlaybackProxyHandler)
            proxy_port = proxy.server_address[1]
            proxy_thread = threading.Thread(target=proxy.serve_forever, daemon=True)
            proxy_thread.start()
        except Exception as exc:
            _terminate_proc(proc)
            return False, str(exc)

        STREAM_PORT = proxy_port
        STREAM_PROXY_SERVER = proxy
        STREAM_PROXY_THREAD = proxy_thread
        RCLONE_SERVE_PROC = proc
        RCLONE_SERVE_PID = proc.pid
        STREAM_RCD_PORT = rcd_port
        STREAM_RC_ADDR = rcd_addr
        STREAM_RC_AUTH = rc_auth
        STREAM_DIRTY = False
        LAST_STREAM_ACTIVITY = time.monotonic()
        STREAM_IDLE_GRACE = idle_grace
        print(f"[stream] Started on-demand rclone rcd playback proxy on http://127.0.0.1:{STREAM_PORT}", flush=True)
        return True, ""


def _stream_idle_watchdog():
    global LAST_STREAM_ACTIVITY, STREAM_IDLE_GRACE
    while not SHUTDOWN_EVENT.wait(5.0):
        if not is_stream_server_running():
            continue
        with META_LOCK:
            probing_active = bool(META_INFLIGHT)
        if has_active_players() or has_active_stream_connections() or probing_active:
            with STREAM_LOCK:
                LAST_STREAM_ACTIVITY = time.monotonic()
                STREAM_IDLE_GRACE = 60.0
            continue
        with STREAM_LOCK:
            idle_for = time.monotonic() - LAST_STREAM_ACTIVITY
            grace = STREAM_IDLE_GRACE
        if idle_for >= grace:
            stop_stream_server()
            print("[stream] Stopped idle rclone serve (no active playback).", flush=True)


def load_overrides():
    global OVERRIDES
    path = get_overrides_path()
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            OVERRIDES = data if isinstance(data, dict) else {}
        except Exception:
            OVERRIDES = {}


def save_overrides():
    path = get_overrides_path()
    tmp = path.with_suffix(".tmp")
    try:
        with OVERRIDES_LOCK:
            data = json.dumps(OVERRIDES, indent=2, ensure_ascii=False)
        tmp.write_text(data, encoding="utf-8")
        tmp.replace(path)
    except Exception:
        pass


def set_movie_archived(rel_path: str, archived: bool) -> dict | None:
    clean_path = rel_path.lstrip("/")
    with OVERRIDES_LOCK:
        existing_ov = dict(OVERRIDES.get(clean_path) or {})
        if archived:
            existing_ov["archived"] = True
        else:
            existing_ov.pop("archived", None)
        if existing_ov:
            OVERRIDES[clean_path] = existing_ov
        else:
            OVERRIDES.pop(clean_path, None)
        final_override = OVERRIDES.get(clean_path)
    save_overrides()
    enqueue_sync("PATCH", "/api/overrides", {"path": clean_path, "archived": archived})
    return final_override


def remove_override_path(rel_path: str):
    clean_path = rel_path.lstrip("/")
    changed = False
    with OVERRIDES_LOCK:
        if clean_path in OVERRIDES:
            OVERRIDES.pop(clean_path, None)
            changed = True
    if changed:
        save_overrides()


def migrate_meta_cache_path(old_path: str, new_path: str):
    prefix = f"{old_path}|"
    changed = False
    with META_LOCK:
        for key in list(META_CACHE.keys()):
            if key.startswith(prefix):
                new_key = f"{new_path}|{key[len(prefix):]}"
                META_CACHE[new_key] = META_CACHE.pop(key)
                changed = True
    if changed:
        save_meta_cache()


def remove_meta_cache_path(rel_path: str):
    prefix = f"{rel_path.lstrip('/')}|"
    changed = False
    with META_LOCK:
        for key in list(META_CACHE.keys()):
            if key.startswith(prefix):
                META_CACHE.pop(key, None)
                changed = True
    if changed:
        save_meta_cache()


def delete_remote_movie(rel_path: str, permanent: bool = False) -> tuple[bool, bool, str | None]:
    """Delete a movie from the encrypted remote via rclone deletefile and clean local caches."""
    clean_path = rel_path.lstrip("/")
    cmd = ["rclone", "deletefile", f"{REMOTE}{clean_path}"]
    if permanent:
        cmd.append("--drive-use-trash=false")
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=60,
            creationflags=NO_WINDOW_FLAGS,
        )
    except subprocess.TimeoutExpired:
        return (False, False, "Timed out deleting file on Google Drive")
    except Exception as exc:
        return (False, False, str(exc))

    already_missing = False
    if proc.returncode != 0:
        err_text = (proc.stderr or proc.stdout or "").strip()
        low = err_text.lower()
        auth_or_net = any(
            tok in low
            for tok in ("token", "oauth", "invalid_grant", "unauthorized", "401", "403", "429", "rate limit", "timeout", "no such host", "connection refused")
        )
        is_missing = (not auth_or_net) and (
            proc.returncode in (3, 4)
            or any(tok in low for tok in ("object not found", "file not found", "directory not found", "not found", "doesn't exist", "does not exist"))
        )
        if not is_missing:
            return (False, False, err_text or f"rclone deletefile failed (exit code {proc.returncode})")
        already_missing = True

    remove_library_item(clean_path)
    remove_meta_cache_path(clean_path)
    remove_override_path(clean_path)
    remove_history_path(clean_path)
    mark_stream_dirty(clean_path)
    enqueue_sync("POST", "/api/movies/delete", {"path": clean_path})
    return (True, already_missing, None)


def load_meta_cache():
    global META_CACHE
    path = get_cache_path()
    if path.exists():
        try:
            META_CACHE = json.loads(path.read_text(encoding="utf-8"))
            return
        except Exception:
            META_CACHE = {}

    # Migrate from legacy OS cache dir if present
    legacy_base = (
        Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
        if os.name == "nt"
        else Path(os.environ.get("XDG_CACHE_HOME", Path.home() / ".cache"))
    )
    legacy_path = legacy_base / "gwatch" / "media-cache.json"
    if legacy_path.exists():
        try:
            META_CACHE = json.loads(legacy_path.read_text(encoding="utf-8"))
            save_meta_cache()
        except Exception:
            META_CACHE = {}


def save_meta_cache():
    path = get_cache_path()
    tmp = path.with_suffix(".tmp")
    try:
        with META_LOCK:
            data = json.dumps(META_CACHE, indent=2)
        tmp.write_text(data, encoding="utf-8")
        tmp.replace(path)
    except Exception:
        pass


def load_poster_cache():
    global POSTER_CACHE
    path = get_poster_cache_path()
    if path.exists():
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            POSTER_CACHE = data if isinstance(data, dict) else {}
        except Exception:
            POSTER_CACHE = {}


def save_poster_cache():
    path = get_poster_cache_path()
    tmp = path.with_suffix(".tmp")
    try:
        with POSTER_LOCK:
            data = json.dumps(POSTER_CACHE, indent=2, ensure_ascii=False)
        tmp.write_text(data, encoding="utf-8")
        tmp.replace(path)
    except Exception:
        pass


_TAG_CUT_RE = re.compile(
    r"(?:^|\s)(?:2160p|1080p|720p|480p|4K|UHD|HDR10\+?P?|HDR|DV|Dolby|BluRay|Blu-Ray|BDRip|BRRip|"
    r"WEB-DL|WEBRip|HDTV|REMUX|IMAX|REPACK\d*|REMASTERED|HYBRID|PROPER|EXTENDED|UNRATED|10bit|8bit|"
    r"HEVC|x265|x264|H\.?265|H\.?264|AVC|AV1|DTS(?:-HD)?|TrueHD|Atmos|DDP\d?|DD\+|FLAC|AAC|EAC3|AC3|"
    r"7\.1|5\.1|2\.0|7 1|5 1|2 0|Multi|FRENCH|GERMAN|SPANISH|HINDI|ESub|MSubs|\[)",
    re.IGNORECASE,
)


def parse_title_py(filename: str) -> tuple[str, str]:
    s = re.sub(r"\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$", "", filename or "", flags=re.IGNORECASE)
    s = re.sub(r"\s+", " ", re.sub(r"[._]", " ", s)).strip()

    year = ""
    cut_idx = len(s)

    paren_m = re.search(r"\(\s*((?:19|20)\d{2})\s*\)", s)
    if paren_m and paren_m.start() > 0:
        year = paren_m.group(1)
        cut_idx = min(cut_idx, paren_m.start())
    else:
        for m in re.finditer(r"\b((?:19\d{2}|20[0-3]\d))\b", s):
            if m.start() > 0:
                year = m.group(1)
                cut_idx = min(cut_idx, m.start())
                break

    tag_m = _TAG_CUT_RE.search(s)
    if tag_m and tag_m.start() > 0:
        cut_idx = min(cut_idx, tag_m.start())

    title = re.sub(r"[\s\-–—._(\[{~]+$", "", s[:cut_idx]).strip()
    if not title:
        title = s
    return title, year


def _norm_title(text: str) -> str:
    s = re.sub(r"[^a-z0-9]+", " ", (text or "").lower()).strip()
    return s


def make_poster_key(title: str, year: str = "") -> str:
    return f"{_norm_title(title)}|{(year or '').strip()}"


def resolve_display_py(rel_path: str, name: str) -> tuple[str, str, str]:
    auto_title, auto_year = parse_title_py(name)
    with OVERRIDES_LOCK:
        ov = OVERRIDES.get(rel_path)
    if not isinstance(ov, dict):
        return auto_title, auto_year, ""
    title = ov.get("title", "").strip() if isinstance(ov.get("title"), str) else ""
    year = ov.get("year", "").strip() if isinstance(ov.get("year"), str) else auto_year
    poster = ov.get("poster", "").strip() if isinstance(ov.get("poster"), str) else ""
    return (title or auto_title), year, poster


def _resize_imdb_poster(url: str, width: int = 360) -> str:
    if not url:
        return ""
    if "media-amazon.com/images/" in url:
        return re.sub(r"\._V1_.*?\.(jpg|jpeg|png)$", f"._V1_UX{width}_.\\1", url, flags=re.IGNORECASE)
    return url


def _score_poster_candidate(query_title: str, query_year: str, cand_title: str, cand_year: str, qid: str = "movie") -> float:
    score = 0.0
    ql = (qid or "").lower()
    if ql in ("movie", "tvmovie"):
        score += 55.0
    elif ql == "video":
        score += 20.0
    elif ql in ("tvseries", "tvminiseries", "short", "videogame", "podcastseries", "podcastepisode", "tvepisode"):
        score -= 35.0

    nq = _norm_title(query_title)
    nc = _norm_title(cand_title)
    nq_no_the = re.sub(r"^the\s+", "", nq)
    nc_no_the = re.sub(r"^the\s+", "", nc)

    if nq and nc:
        if nq == nc or (nq_no_the and nq_no_the == nc_no_the):
            score += 50.0
        elif nc.startswith(nq) or nq.startswith(nc):
            score += 26.0
        else:
            q_toks = set(nq.split())
            c_toks = set(nc.split())
            overlap = len(q_toks & c_toks)
            if q_toks:
                score += 28.0 * (overlap / len(q_toks))
                extra = len(c_toks - q_toks)
                score -= min(18.0, extra * 4.5)

    qy = (query_year or "").strip()
    cy = (cand_year or "").strip()
    if qy.isdigit() and cy.isdigit():
        diff = abs(int(qy) - int(cy))
        if diff == 0:
            score += 40.0
        elif diff == 1:
            score += 18.0
        elif diff <= 3:
            score -= 8.0
        else:
            score -= 28.0
    elif not qy and cy.isdigit():
        # Slight tiebreaker toward recognizable feature releases
        score += 2.0

    return score


def _http_get_json(url: str, headers: dict | None = None, timeout: float = 8.0):
    hdrs = {"User-Agent": "Mozilla/5.0 (compatible; gwatch/1.0)", "Accept": "application/json"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _search_tmdb_posters(title: str, year: str = "", limit: int = 8) -> list[dict]:
    if not TMDB_API_KEY or not title:
        return []
    headers = {}
    base_params = {"query": title, "include_adult": "false"}
    if year and year.isdigit():
        base_params["year"] = year
    if len(TMDB_API_KEY) > 40 and "." in TMDB_API_KEY:
        headers["Authorization"] = f"Bearer {TMDB_API_KEY}"
    else:
        base_params["api_key"] = TMDB_API_KEY

    def _run(params: dict) -> list[dict]:
        url = "https://api.themoviedb.org/3/search/movie?" + urllib.parse.urlencode(params)
        data = _http_get_json(url, headers=headers, timeout=8.0)
        out = []
        for item in (data.get("results") or []):
            pp = item.get("poster_path")
            if not pp:
                continue
            cand_title = str(item.get("title") or item.get("original_title") or "").strip()
            rel = str(item.get("release_date") or "")
            cand_year = rel[:4] if len(rel) >= 4 and rel[:4].isdigit() else ""
            out.append({
                "posterUrl": f"https://image.tmdb.org/t/p/w342{pp}",
                "title": cand_title,
                "year": cand_year,
                "source": "TMDB",
                "score": _score_poster_candidate(title, year, cand_title, cand_year, "movie") + 10.0,
            })
        return out

    try:
        hits = _run(base_params)
        if not hits and "year" in base_params:
            base_params.pop("year", None)
            hits = _run(base_params)
        hits.sort(key=lambda x: x["score"], reverse=True)
        return hits[:limit]
    except Exception:
        return []


def _search_imdb_posters(title: str, year: str = "", limit: int = 8) -> list[dict]:
    if not title:
        return []
    queries = []
    q_with_year = f"{title} {year}".strip() if year else title
    queries.append(q_with_year)
    if year:
        queries.append(title)

    seen_ids = set()
    results = []
    for q in queries:
        try:
            url = "https://v3.sg.media-imdb.com/suggestion/x/" + urllib.parse.quote(q) + ".json"
            data = _http_get_json(url, timeout=8.0)
        except Exception:
            continue

        for item in (data.get("d") or []):
            item_id = str(item.get("id") or "")
            if not item_id.startswith("tt") or item_id in seen_ids:
                continue
            img = (item.get("i") or {}).get("imageUrl")
            if not img:
                continue
            seen_ids.add(item_id)
            cand_title = str(item.get("l") or "").strip()
            cand_year = str(item.get("y") or "").strip()
            qid = str(item.get("qid") or "movie")
            results.append({
                "posterUrl": _resize_imdb_poster(img, 360),
                "title": cand_title,
                "year": cand_year,
                "source": "IMDb",
                "imdbId": item_id,
                "score": _score_poster_candidate(title, year, cand_title, cand_year, qid),
            })

        # If we already have a strong movie match on the first query, skip the broader second query
        if results and max(r["score"] for r in results) >= 95.0:
            break

    results.sort(key=lambda x: x["score"], reverse=True)
    return results[:limit]


def _search_itunes_posters(title: str, year: str = "", limit: int = 8) -> list[dict]:
    if not title:
        return []
    try:
        params = {"term": title, "media": "movie", "entity": "movie", "limit": str(max(limit, 8))}
        url = "https://itunes.apple.com/search?" + urllib.parse.urlencode(params)
        data = _http_get_json(url, timeout=8.0)
    except Exception:
        return []

    results = []
    for item in (data.get("results") or []):
        art = str(item.get("artworkUrl100") or "").strip()
        if not art:
            continue
        poster_url = art.replace("100x100bb", "400x600bb")
        cand_title = str(item.get("trackName") or "").strip()
        rel = str(item.get("releaseDate") or "")
        cand_year = rel[:4] if len(rel) >= 4 and rel[:4].isdigit() else ""
        results.append({
            "posterUrl": poster_url,
            "title": cand_title,
            "year": cand_year,
            "source": "iTunes",
            "score": _score_poster_candidate(title, year, cand_title, cand_year, "movie"),
        })
    results.sort(key=lambda x: x["score"], reverse=True)
    return results[:limit]


def search_posters(title: str, year: str = "", limit: int = 12) -> list[dict]:
    clean_title = (title or "").strip()
    clean_year = (year or "").strip()
    if not clean_title:
        return []

    combined = []
    if TMDB_API_KEY:
        combined.extend(_search_tmdb_posters(clean_title, clean_year, limit=8))
    combined.extend(_search_imdb_posters(clean_title, clean_year, limit=8))
    combined.extend(_search_itunes_posters(clean_title, clean_year, limit=6))

    combined.sort(key=lambda x: x["score"], reverse=True)
    deduped = []
    seen_urls = set()
    for item in combined:
        u = item.get("posterUrl")
        if not u or u in seen_urls:
            continue
        seen_urls.add(u)
        deduped.append({
            "posterUrl": u,
            "title": item.get("title", ""),
            "year": item.get("year", ""),
            "source": item.get("source", ""),
        })
        if len(deduped) >= limit:
            break
    return deduped


def lookup_best_poster(title: str, year: str = "") -> dict:
    clean_title = (title or "").strip()
    clean_year = (year or "").strip()
    if not clean_title:
        return {"posterUrl": None, "ts": int(time.time())}

    candidates = []
    if TMDB_API_KEY:
        candidates = _search_tmdb_posters(clean_title, clean_year, limit=5)

    if not candidates:
        candidates = _search_imdb_posters(clean_title, clean_year, limit=5)

    # Fall back to iTunes if IMDb didn't find a confident movie match
    if not candidates or candidates[0]["score"] < 45.0:
        itunes_hits = _search_itunes_posters(clean_title, clean_year, limit=5)
        if itunes_hits and (not candidates or itunes_hits[0]["score"] > candidates[0]["score"]):
            candidates = itunes_hits

    if candidates and candidates[0]["score"] >= 20.0:
        best = candidates[0]
        return {
            "posterUrl": best["posterUrl"],
            "title": best.get("title", ""),
            "year": best.get("year", ""),
            "source": best.get("source", ""),
            "ts": int(time.time()),
        }

    return {"posterUrl": None, "ts": int(time.time())}


POSTER_SEM = threading.Semaphore(4)
POSTER_RETRY_TTL = 12 * 3600


def poster_worker(poster_key: str, title: str, year: str):
    try:
        with POSTER_SEM:
            result = lookup_best_poster(title, year)
        with POSTER_LOCK:
            POSTER_CACHE[poster_key] = result
        save_poster_cache()
        enqueue_sync("POST", "/api/posters", {"posterKey": poster_key, "entry": result})
    except Exception:
        with POSTER_LOCK:
            POSTER_CACHE[poster_key] = {"posterUrl": None, "ts": int(time.time())}
    finally:
        with POSTER_LOCK:
            POSTER_INFLIGHT.discard(poster_key)


def schedule_poster(poster_key: str, title: str, year: str) -> bool:
    if not title or not poster_key.split("|", 1)[0]:
        return False
    now = time.time()
    with POSTER_LOCK:
        cached = POSTER_CACHE.get(poster_key)
        if cached is not None:
            if cached.get("posterUrl") or (now - float(cached.get("ts") or 0)) < POSTER_RETRY_TTL:
                return False
        if poster_key in POSTER_INFLIGHT:
            return True
        POSTER_INFLIGHT.add(poster_key)
    threading.Thread(target=poster_worker, args=(poster_key, title, year), daemon=True).start()
    return True


def resolve_movie_poster(rel_path: str, name: str, is_video: bool) -> tuple[str, str | None, bool]:
    title, year, ov_poster = resolve_display_py(rel_path, name)
    pkey = make_poster_key(title, year)
    if ov_poster:
        return pkey, ov_poster, False
    if not is_video:
        return pkey, None, False
    with POSTER_LOCK:
        cached = POSTER_CACHE.get(pkey)
    if cached and cached.get("posterUrl"):
        return pkey, cached["posterUrl"], False
    pending = schedule_poster(pkey, title, year)
    return pkey, None, pending


def find_ffprobe() -> str | None:
    found = shutil.which("ffprobe")
    if found:
        return found
    if os.name != "nt":
        for candidate in ("/opt/homebrew/bin/ffprobe", "/usr/local/bin/ffprobe"):
            if os.path.exists(candidate):
                return candidate
    return None


def parse_ffprobe_data(probe: dict) -> dict:
    streams = probe.get("streams", [])
    fmt = probe.get("format", {})

    video = None
    for s in streams:
        if s.get("codec_type") == "video" and s.get("disposition", {}).get("attached_pic", 0) == 0:
            video = s
            break

    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    audio = None
    if audio_streams:
        # Prefer default audio track, otherwise highest channel count
        defaults = [s for s in audio_streams if s.get("disposition", {}).get("default", 0) == 1]
        pool = defaults or audio_streams
        audio = max(pool, key=lambda s: int(s.get("channels", 0) or 0))

    res = None
    hdr = None
    vcodec = None
    if video:
        w = int(video.get("width", 0) or 0)
        h = int(video.get("height", 0) or 0)
        if w >= 3800 or h >= 2000:
            res = "4K"
        elif w >= 1900 or h >= 1000:
            res = "1080p"
        elif w >= 1200 or h >= 700:
            res = "720p"
        elif h > 0:
            res = f"{h}p"

        raw_vc = (video.get("codec_name") or "").lower()
        vc_map = {"hevc": "HEVC", "h264": "H.264", "av1": "AV1", "vp9": "VP9", "mpeg2video": "MPEG-2", "vc1": "VC-1"}
        vcodec = vc_map.get(raw_vc, raw_vc.upper() if raw_vc else None)

        transfer = (video.get("color_transfer") or "").lower()
        side_types = " ".join(str(sd.get("side_data_type", "")) for sd in (video.get("side_data_list") or [])).lower()

        has_dv = ("dovi" in side_types) or ("dolby vision" in side_types)
        has_hdr10plus = ("hdr10+" in side_types) or ("dynamic hdr" in side_types) or ("2094" in side_types)
        has_pq = transfer == "smpte2084"
        has_hlg = transfer == "arib-std-b67"

        if has_dv and has_hdr10plus:
            hdr = "DV + HDR10+"
        elif has_dv and has_pq:
            hdr = "DV + HDR10"
        elif has_dv:
            hdr = "Dolby Vision"
        elif has_hdr10plus:
            hdr = "HDR10+"
        elif has_pq:
            hdr = "HDR10"
        elif has_hlg:
            hdr = "HLG"
        else:
            hdr = "SDR"

    audio_label = None
    if audio:
        ac = (audio.get("codec_name") or "").lower()
        prof = (audio.get("profile") or "").lower()
        ch = int(audio.get("channels", 0) or 0)
        ch_str = {8: "7.1", 6: "5.1", 2: "2.0", 1: "1.0"}.get(ch, f"{ch}ch" if ch else "")

        if ac == "truehd":
            ac_str = "TrueHD Atmos" if "atmos" in prof else "TrueHD"
        elif ac == "dts":
            if "ma" in prof:
                ac_str = "DTS-HD MA"
            elif "hra" in prof:
                ac_str = "DTS-HD"
            elif "x" in prof:
                ac_str = "DTS:X"
            else:
                ac_str = "DTS"
        elif ac == "eac3":
            ac_str = "DD+ Atmos" if "atmos" in prof else "DD+"
        elif ac == "ac3":
            ac_str = "DD"
        elif ac == "flac":
            ac_str = "FLAC"
        elif ac == "aac":
            ac_str = "AAC"
        else:
            ac_str = ac.upper()

        audio_label = f"{ac_str} {ch_str}".strip() if (ac_str or ch_str) else None

    duration_sec = None
    try:
        d = float(fmt.get("duration", 0) or 0)
        if d > 0:
            duration_sec = int(d)
    except Exception:
        pass

    return {
        "resolution": res,
        "hdr": hdr,
        "vcodec": vcodec,
        "audio": audio_label,
        "duration": duration_sec,
    }


PROBE_SEM = threading.Semaphore(5)


def probe_movie_worker(cache_key: str, rel_path: str):
    try:
        with PROBE_SEM:
            # Another pull/probe may have filled the cache while this request waited.
            if lookup_meta_cached(cache_key, rel_path, 0) is not None:
                return
            if SYNC_URL and SYNC_TOKEN:
                result = _sync_request("GET", "/api/meta/lookup?" + urllib.parse.urlencode({"cacheKey": cache_key}), timeout=5.0)
                if lookup_meta_cached(cache_key, rel_path, 0) is not None:
                    return
                if not isinstance(result, dict) or "meta" not in result or (
                    result["meta"] is not None and not isinstance(result["meta"], dict)
                ):
                    # Offline/old servers are not evidence that we need to read the movie.
                    with META_LOCK:
                        META_CACHE[cache_key] = {"error": True, "retryAfter": time.time() + 60}
                    save_meta_cache()
                    return
                if isinstance(result["meta"], dict) and not result["meta"].get("error"):
                    with META_LOCK:
                        META_CACHE[cache_key] = result["meta"]
                    save_meta_cache()
                    return
            url = register_playback_url(rel_path)
            proc = subprocess.run(
                [
                    FFPROBE_BIN,
                    "-v", "quiet",
                    "-analyzeduration", "500000",
                    "-probesize", "1000000",
                    "-print_format", "json",
                    "-show_streams",
                    "-show_format",
                    url,
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=30,
                creationflags=NO_WINDOW_FLAGS,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                meta = parse_ffprobe_data(json.loads(proc.stdout))
            else:
                meta = {"error": True, "retryAfter": time.time() + 3600}
            with META_LOCK:
                META_CACHE[cache_key] = meta
            save_meta_cache()
            if not meta.get("error"):
                enqueue_sync("POST", "/api/meta", {"cacheKey": cache_key, "path": rel_path, "meta": meta})
    except Exception:
        with META_LOCK:
            META_CACHE[cache_key] = {"error": True, "retryAfter": time.time() + 3600}
        save_meta_cache()
    finally:
        with META_LOCK:
            META_INFLIGHT.discard(cache_key)


def schedule_probe(cache_key: str, rel_path: str):
    if not FFPROBE_BIN:
        return
    if lookup_meta_cached(cache_key, rel_path, 0) is not None:
        return
    with META_LOCK:
        if cache_key in META_INFLIGHT:
            return
        META_INFLIGHT.add(cache_key)
    threading.Thread(target=probe_movie_worker, args=(cache_key, rel_path), daemon=True).start()


def find_free_port(preferred: int = 0) -> int:
    if preferred:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", preferred))
                return preferred
            except OSError:
                pass
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def find_mpv() -> str | None:
    if os.environ.get("GMOVIE_PLAYER", "").lower() == "iina":
        iina = "/Applications/IINA.app/Contents/MacOS/iina-cli"
        if os.path.exists(iina):
            return iina

    if os.name == "nt":
        # Prefer portable mpv.exe in repo root, then explicit mpv.exe in PATH
        # (Avoids broken WinGet mpv.COM shims that shadow mpv.exe via PATHEXT)
        local_mpv = REPO_ROOT / "mpv.exe"
        if local_mpv.exists():
            return str(local_mpv)
        found_exe = shutil.which("mpv.exe")
        if found_exe:
            return found_exe
        return None

    found = shutil.which("mpv")
    if found:
        return found
    for candidate in ("/opt/homebrew/bin/mpv", "/usr/local/bin/mpv"):
        if os.path.exists(candidate):
            return candidate
    return None


def encode_remote_path(rel_path: str) -> str:
    parts = rel_path.split("/")
    return "/".join(urllib.parse.quote(p, safe="") for p in parts)


def _terminate_proc(proc: subprocess.Popen):
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
        try:
            proc.wait(timeout=1.5)
        except subprocess.TimeoutExpired:
            proc.kill()
    except Exception:
        pass


def cancel_job(job_id: str) -> tuple[bool, str]:
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job:
            return False, "Job not found"
        if job["status"] not in ("queued", "running"):
            return True, job["status"]
        was_running = job["status"] == "running"
        job["status"] = "cancelled"
        job["log"] = "Stopped by user." if was_running else "Cancelled from queue."
        proc = JOB_PROCS.get(job_id)

    if proc is not None:
        threading.Thread(target=_terminate_proc, args=(proc,), daemon=True).start()
    return True, "cancelled"


def stop_all_jobs():
    with JOBS_LOCK:
        procs = list(JOB_PROCS.values())
        for job in JOBS.values():
            if job["status"] in ("queued", "running"):
                job["status"] = "cancelled"
    for proc in procs:
        _terminate_proc(proc)


def register_player_proc(proc: subprocess.Popen):
    with PLAYER_LOCK:
        PLAYER_PROCS[:] = [p for p in PLAYER_PROCS if p.poll() is None]
        PLAYER_PROCS.append(proc)


def has_active_jobs() -> bool:
    with JOBS_LOCK:
        if any(p.poll() is None for p in JOB_PROCS.values()):
            return True
        return any(j.get("status") in ("queued", "running") for j in JOBS.values())


def has_active_players() -> bool:
    with PLAYER_LOCK:
        PLAYER_PROCS[:] = [p for p in PLAYER_PROCS if p.poll() is None]
        return bool(PLAYER_PROCS)


def has_active_stream_connections() -> bool:
    if not STREAM_PORT or not is_stream_server_running():
        return False
    target = f"127.0.0.1:{STREAM_PORT}"
    try:
        if os.name == "nt":
            res = subprocess.run(
                ["netstat", "-ano", "-p", "TCP"],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=3,
                creationflags=NO_WINDOW_FLAGS,
            )
            for line in res.stdout.splitlines():
                parts = line.split()
                if len(parts) >= 4 and parts[1] == target and parts[3].upper() == "ESTABLISHED":
                    return True
            return False
        if shutil.which("lsof"):
            res = subprocess.run(
                ["lsof", "-nP", f"-iTCP:{STREAM_PORT}", "-sTCP:ESTABLISHED"],
                capture_output=True,
                text=True,
                timeout=3,
            )
            return res.returncode == 0 and bool(res.stdout.strip())
    except Exception:
        pass
    return False


def has_active_work() -> bool:
    return has_active_jobs() or has_active_players() or has_active_stream_connections()


def _unregister_client_id(client_id: str):
    global LAST_CLIENT_DISCONNECT
    with CLIENTS_LOCK:
        to_remove = [cid for cid, owner in ACTIVE_CLIENTS.items() if owner == client_id]
        for cid in to_remove:
            ACTIVE_CLIENTS.pop(cid, None)
        if to_remove and not ACTIVE_CLIENTS:
            LAST_CLIENT_DISCONNECT = time.monotonic()


def touch_client_activity():
    global LAST_CLIENT_DISCONNECT
    with CLIENTS_LOCK:
        if HAD_CLIENT and not ACTIVE_CLIENTS:
            LAST_CLIENT_DISCONNECT = time.monotonic()


def request_shutdown():
    if SHUTDOWN_EVENT.is_set():
        return
    SHUTDOWN_EVENT.set()
    srv = SERVER_REF
    if srv is not None:
        threading.Thread(target=srv.shutdown, daemon=True).start()


def _auto_shutdown_watchdog(grace_seconds: float):
    global LAST_CLIENT_DISCONNECT
    if grace_seconds <= 0:
        return
    while not SHUTDOWN_EVENT.wait(1.0):
        with CLIENTS_LOCK:
            had_client = HAD_CLIENT
            client_count = len(ACTIVE_CLIENTS)
            disconnected_at = LAST_CLIENT_DISCONNECT
        if not had_client or client_count > 0:
            continue
        if (time.monotonic() - disconnected_at) < grace_seconds:
            continue
        if has_active_work():
            with CLIENTS_LOCK:
                if not ACTIVE_CLIENTS:
                    LAST_CLIENT_DISCONNECT = time.monotonic()
            continue
        print("\nAll UI windows closed and no active playback/transfers — shutting down.", flush=True)
        request_shutdown()
        return


TRANSFER_SUBCMDS = {"copyurl", "copy", "copyto", "move", "sync"}
RCLONE_BOOL_FLAGS = {
    "-a", "--auto-filename", "-P", "--progress", "-v", "-vv", "-q",
    "--rc", "--rc-no-auth",
    "--read-only", "--no-clobber", "--no-traverse", "--dry-run", "-n",
    "--create-empty-src-dirs", "--fast-list", "--ignore-existing",
    "--update", "-u", "--checksum", "-c", "--size-only", "--delete-empty-src-dirs",
}


def _fetch_rc_stats(rc_addr: str) -> dict | None:
    if not rc_addr:
        return None
    if not (rc_addr.startswith("127.0.0.1:") or rc_addr.startswith("localhost:")):
        return None
    try:
        req = urllib.request.Request(f"http://{rc_addr}/core/stats", data=b"{}", method="POST")
        req.add_header("Content-Type", "application/json")
        with urllib.request.urlopen(req, timeout=0.5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None

    transferring = data.get("transferring") or []
    active = transferring[0] if transferring else {}

    name = str(active.get("name") or "").strip()
    total_bytes = int(active.get("size") or data.get("totalBytes") or 0)
    done_bytes = int(active.get("bytes") if active else (data.get("bytes") or 0))
    speed = float(active.get("speedAvg") or data.get("speed") or active.get("speed") or 0.0)
    eta = active.get("eta")
    if eta is None:
        eta = data.get("eta")
    try:
        eta = int(eta) if eta is not None and float(eta) >= 0 else None
    except Exception:
        eta = None

    pct = None
    if total_bytes > 0:
        pct = min(100.0, max(0.0, (done_bytes / total_bytes) * 100.0))
    elif active.get("percentage") is not None:
        try:
            pct = float(active["percentage"])
        except Exception:
            pct = None

    elapsed = None
    if data.get("elapsedTime") is not None:
        try:
            elapsed = int(float(data["elapsedTime"]))
        except Exception:
            elapsed = None

    return {
        "name": name or None,
        "bytes": done_bytes,
        "totalBytes": total_bytes if total_bytes > 0 else None,
        "percentage": round(pct, 1) if pct is not None else None,
        "speed": speed if speed > 0 else 0.0,
        "eta": eta,
        "elapsed": elapsed,
        "exact": True,
    }


def _short_url_label(raw_url: str) -> str:
    try:
        u = urllib.parse.urlparse(raw_url)
        host = (u.hostname or "").removeprefix("www.")
        segs = [s for s in u.path.split("/") if s]
        if segs:
            last = urllib.parse.unquote(segs[-1])
            tail = f"/…/{last}" if len(segs) > 1 else f"/{last}"
        else:
            tail = ""
        return f"{host}{tail}" or raw_url[:60]
    except Exception:
        return raw_url[:60]


def _format_elapsed(started_at: float | None) -> str:
    if not started_at:
        return ""
    sec = max(0, int(time.time() - started_at))
    h, rem = divmod(sec, 3600)
    m, s = divmod(rem, 60)
    if h > 0:
        return f"{h}h {m}m"
    if m > 0:
        return f"{m}m {s}s"
    return f"{s}s"


def _parse_rclone_transfer(pid: int, cmdline: str, started_at: float | None) -> dict | None:
    if not cmdline:
        return None
    try:
        tokens = shlex.split(cmdline, posix=(os.name != "nt"))
    except ValueError:
        tokens = cmdline.split()
    tokens = [t.strip('"') for t in tokens]

    subcmd = None
    sub_idx = -1
    for i, tok in enumerate(tokens[1:], start=1):
        if tok.startswith("-"):
            continue
        low = tok.lower()
        if low in TRANSFER_SUBCMDS:
            subcmd = low
            sub_idx = i
        break
    if not subcmd:
        return None

    # Extract positional arguments after subcommand while capturing --rc-addr and skipping other flags
    pos = []
    rc_addr = None
    i = sub_idx + 1
    while i < len(tokens):
        tok = tokens[i]
        if tok == "--rc-addr" and i + 1 < len(tokens):
            cand = tokens[i + 1].strip()
            if cand.startswith("127.0.0.1:") or cand.startswith("localhost:"):
                rc_addr = cand
            i += 2
            continue
        if tok.startswith("--rc-addr="):
            cand = tok.split("=", 1)[1].strip()
            if cand.startswith("127.0.0.1:") or cand.startswith("localhost:"):
                rc_addr = cand
            i += 1
            continue
        if tok.startswith("-"):
            if "=" in tok or tok in RCLONE_BOOL_FLAGS:
                i += 1
            else:
                i += 2
            continue
        pos.append(tok)
        i += 1

    label = f"rclone {subcmd}"
    dest_label = ""
    if subcmd == "copyurl":
        src_url = pos[0] if len(pos) >= 1 else ""
        dest = pos[1] if len(pos) >= 2 else ""
        dest_label = dest or REMOTE
        after_colon = dest.split(":", 1)[1].strip("/") if ":" in dest else ""
        if after_colon and not dest.endswith(("/", "\\")):
            label = after_colon.rsplit("/", 1)[-1]
        elif src_url:
            label = _short_url_label(src_url)
    else:
        src = pos[0] if len(pos) >= 1 else ""
        dest = pos[1] if len(pos) >= 2 else ""
        dest_label = dest
        src_name = src.rstrip("/\\").replace("\\", "/").rsplit("/", 1)[-1] if src else ""
        if ":" in src_name:
            src_name = src_name.split(":", 1)[1] or src_name
        label = src_name or src or label

    elapsed = _format_elapsed(started_at)
    parts = [f"rclone {subcmd}"]
    if dest_label:
        parts[-1] += f" → {dest_label}"
    parts.append(f"PID {pid}")
    if elapsed:
        parts.append(f"{elapsed} elapsed")

    return {
        "id": f"ext-{pid}",
        "external": True,
        "pid": pid,
        "kind": subcmd,
        "dest": dest_label,
        "rcAddr": rc_addr,
        "filename": label,
        "url": "",
        "status": "running",
        "startedAt": started_at,
        "log": " · ".join(parts),
    }


def _own_rclone_pids() -> set[int]:
    pids = set()
    if RCLONE_SERVE_PID:
        pids.add(RCLONE_SERVE_PID)
    with JOBS_LOCK:
        for proc in JOB_PROCS.values():
            if proc.pid:
                pids.add(proc.pid)
    return pids


def _scan_windows_rclone(own_pids: set[int]) -> dict:
    # Fast check: list all rclone.exe PIDs via native tasklist
    tl = subprocess.run(
        ["tasklist", "/FI", "IMAGENAME eq rclone.exe", "/NH", "/FO", "CSV"],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=5,
        creationflags=NO_WINDOW_FLAGS,
    )
    live_pids = set()
    for row in csv.reader(tl.stdout.splitlines()):
        if len(row) >= 2 and row[1].strip().isdigit():
            pid = int(row[1].strip())
            if pid not in own_pids:
                live_pids.add(pid)

    # Prune dead PIDs from cache
    for cached_pid in list(EXT_PROC_CACHE.keys()):
        if cached_pid not in live_pids:
            EXT_PROC_CACHE.pop(cached_pid, None)

    missing = [pid for pid in live_pids if pid not in EXT_PROC_CACHE]
    if missing:
        ps_cmd = (
            "@(Get-CimInstance Win32_Process -Filter \"Name='rclone.exe'\" "
            "| Select-Object ProcessId, CommandLine, CreationDate) | ConvertTo-Json -Compress"
        )
        ps = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", ps_cmd],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=8,
            creationflags=NO_WINDOW_FLAGS,
        )
        raw = ps.stdout.strip()
        if raw:
            try:
                parsed = json.loads(raw)
                items = parsed if isinstance(parsed, list) else [parsed]
                for item in items:
                    pid = int(item.get("ProcessId") or 0)
                    if pid not in live_pids:
                        continue
                    cmdline = str(item.get("CommandLine") or "")
                    started_at = None
                    cdate = str(item.get("CreationDate") or "")
                    m = re.search(r"/Date\((\d+)\)/", cdate)
                    if m:
                        started_at = int(m.group(1)) / 1000.0
                    EXT_PROC_CACHE[pid] = (cmdline, started_at)
            except Exception:
                pass

    results = {}
    for pid in sorted(live_pids):
        info = EXT_PROC_CACHE.get(pid)
        if not info:
            continue
        job = _parse_rclone_transfer(pid, info[0], info[1])
        if job:
            results[job["id"]] = job
    return results


def _scan_posix_rclone(own_pids: set[int]) -> dict:
    ps = subprocess.run(
        ["ps", "-eo", "pid=,etimes=,args="],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=5,
        creationflags=NO_WINDOW_FLAGS,
    )
    results = {}
    now = time.time()
    for line in ps.stdout.splitlines():
        parts = line.strip().split(None, 2)
        if len(parts) < 3 or not parts[0].isdigit():
            continue
        pid = int(parts[0])
        if pid in own_pids:
            continue
        cmdline = parts[2]
        if "rclone" not in cmdline.split(None, 1)[0]:
            continue
        started_at = now - int(parts[1]) if parts[1].isdigit() else None
        job = _parse_rclone_transfer(pid, cmdline, started_at)
        if job:
            results[job["id"]] = job
    return results


def _enrich_external_jobs(raw_jobs: dict) -> dict:
    enriched = {}
    for jid, j in raw_jobs.items():
        copy = dict(j)
        rc_addr = copy.pop("rcAddr", None)
        stats = _fetch_rc_stats(rc_addr) if rc_addr else None
        if stats:
            if stats.get("name"):
                copy["filename"] = stats["name"]
            copy["stats"] = stats
        if copy.get("startedAt"):
            base_log = re.sub(r" · [^·]+ elapsed$", "", copy["log"])
            elapsed = _format_elapsed(copy["startedAt"])
            copy["log"] = f"{base_log} · {elapsed} elapsed" if elapsed else base_log
        enriched[jid] = copy
    return enriched


def scan_external_transfers(force: bool = False) -> dict:
    now = time.time()
    with EXT_SCAN_LOCK:
        if not force and (now - EXT_SCAN_RESULT["ts"]) < 2.0:
            return _enrich_external_jobs(EXT_SCAN_RESULT["jobs"])

        own_pids = _own_rclone_pids()
        try:
            found = _scan_windows_rclone(own_pids) if os.name == "nt" else _scan_posix_rclone(own_pids)
        except Exception:
            found = {}
        EXT_SCAN_RESULT["ts"] = time.time()
        EXT_SCAN_RESULT["jobs"] = found
        return _enrich_external_jobs(found)


def stop_external_transfer(pid: int) -> tuple[bool, str]:
    active = scan_external_transfers(force=True)
    if f"ext-{pid}" not in active:
        return False, "External transfer is no longer running"
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/PID", str(pid), "/T", "/F"],
                capture_output=True,
                timeout=5,
                creationflags=NO_WINDOW_FLAGS,
            )
        else:
            os.kill(pid, signal.SIGTERM)
        with EXT_SCAN_LOCK:
            EXT_PROC_CACHE.pop(pid, None)
            EXT_SCAN_RESULT["ts"] = 0.0
        return True, "cancelled"
    except Exception as exc:
        return False, str(exc)


def _ensure_job_worker():
    global JOB_WORKER_STARTED
    with JOBS_LOCK:
        if JOB_WORKER_STARTED:
            return
        JOB_WORKER_STARTED = True
    threading.Thread(target=_job_queue_worker, daemon=True).start()


def _job_queue_worker():
    while True:
        job_id, url, filename, dest, cookie = JOB_QUEUE.get()
        try:
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job or job["status"] == "cancelled":
                    continue
            run_copyurl_job(job_id, url, filename, dest, cookie)
        finally:
            JOB_QUEUE.task_done()


def run_copyurl_job(job_id: str, url: str, filename: str, dest: str, cookie: str):
    base_remote = REMOTE
    if dest:
        clean_dir = dest.strip("/\\")
        base_remote = f"{REMOTE}{clean_dir}/"

    cmd = ["rclone", "copyurl", url]
    if filename:
        cmd.append(f"{base_remote}{filename}")
    else:
        cmd.extend([base_remote, "-a"])

    rc_port = find_free_port(0)
    rc_addr = f"127.0.0.1:{rc_port}"
    cmd.extend([
        "--drive-chunk-size", "128M",
        "--buffer-size", "128M",
        "--stats", "2s",
        "--rc", "--rc-no-auth", "--rc-addr", rc_addr,
        "-v",
    ])
    if cookie:
        cmd.extend(["--header", f"Cookie: {cookie}"])

    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job or job["status"] == "cancelled":
            return
        job["status"] = "running"
        job["startedAt"] = time.time()
        job["dest"] = base_remote
        job["log"] = "Connecting..."

    proc = None
    try:
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=NO_WINDOW_FLAGS,
        )
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if not job or job["status"] == "cancelled":
                _terminate_proc(proc)
                return
            JOB_PROCS[job_id] = proc
            JOB_RC_ADDRS[job_id] = rc_addr

        assert proc.stdout is not None
        block = []
        copied_name = filename
        for line in proc.stdout:
            line = line.rstrip()
            if not line:
                continue
            copied_m = re.search(r"INFO\s+:\s+(.+?):\s+Copied\b", line)
            if copied_m:
                cand_name = copied_m.group(1).strip()
                if cand_name:
                    copied_name = cand_name
            with JOBS_LOCK:
                if job_id not in JOBS or JOBS[job_id]["status"] == "cancelled":
                    break
            if "INFO  :" in line or "INFO :" in line:
                if block:
                    with JOBS_LOCK:
                        if job_id in JOBS and JOBS[job_id]["status"] != "cancelled":
                            JOBS[job_id]["log"] = "\n".join(block)
                block = [line]
            else:
                block.append(line)
                if len(block) > 10:
                    block = block[-10:]
                with JOBS_LOCK:
                    if job_id in JOBS and JOBS[job_id]["status"] != "cancelled":
                        JOBS[job_id]["log"] = "\n".join(block)

        code = proc.wait()
        final_name = copied_name
        final_size = 0
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if job and job["status"] != "cancelled":
                job["status"] = "done" if code == 0 else "error"
                job["exitCode"] = code
                if not final_name and job.get("filename"):
                    final_name = str(job["filename"]).strip()
                st = job.get("stats") or {}
                final_size = int(st.get("totalBytes") or st.get("bytes") or 0)
        if code == 0 and final_name:
            clean_dir = dest.strip("/\\") if dest else ""
            rel_path = f"{clean_dir}/{final_name.lstrip('/')}" if clean_dir else final_name.lstrip("/")
            mod_time = _utc_now_iso()
            upsert_library_item(rel_path, size=final_size if final_size > 0 else None, mod_time=mod_time)
            mark_stream_dirty(rel_path)
            if _is_video_item(rel_path, final_size, ""):
                schedule_probe(f"{rel_path}|{final_size}|{mod_time}", rel_path)
    except Exception as exc:
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if job and job["status"] != "cancelled":
                job["status"] = "error"
                job["log"] = str(exc)
    finally:
        with JOBS_LOCK:
            JOB_PROCS.pop(job_id, None)
            JOB_RC_ADDRS.pop(job_id, None)


HTML_PAGE = r"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="theme-color" content="#000000" />
<title>GWatch</title>
<link rel="icon" type="image/png" sizes="512x512" href="/icon.png?v=2" />
<link rel="icon" type="image/x-icon" href="/favicon.ico?v=2" />
<link rel="apple-touch-icon" href="/icon.png?v=2" />
<script>
(function () {
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get("app") !== "1") return;
    const reqW = parseInt(params.get("w") || "", 10);
    const reqH = parseInt(params.get("h") || "", 10);
    const hasCustom = (Number.isFinite(reqW) && reqW > 0) || (Number.isFinite(reqH) && reqH > 0);
    window.history.replaceState(null, "", (window.location.pathname || "/") + (window.location.hash || ""));
    if (!hasCustom && localStorage.getItem("gwatch.windowSized") === "1") return;
    const applyDefaultBounds = () => {
      if (!(window.outerWidth > 0 && window.outerHeight > 0)) return;
      const aw = screen.availWidth || 1280;
      const ah = screen.availHeight || 860;
      const al = screen.availLeft || 0;
      const at = screen.availTop || 0;
      const desiredW = Number.isFinite(reqW) && reqW > 0 ? reqW : 1280;
      const desiredH = Number.isFinite(reqH) && reqH > 0 ? reqH : 860;
      const tw = Math.min(desiredW, Math.floor(aw * 0.90));
      const th = Math.min(desiredH, Math.floor(ah * 0.88));
      if (Math.abs(window.outerWidth - tw) > 60 || Math.abs(window.outerHeight - th) > 60) {
        window.resizeTo(tw, th);
        window.moveTo(al + Math.floor((aw - tw) / 2), at + Math.floor((ah - th) / 2));
      }
      if (!hasCustom) {
        localStorage.setItem("gwatch.windowSized", "1");
      }
    };
    if (window.outerWidth > 0 && window.outerHeight > 0) {
      applyDefaultBounds();
    } else {
      window.addEventListener("load", applyDefaultBounds, { once: true });
    }
  } catch {}
})();
</script>
<style>
  :root {
    --bg: #000000;
    --surface: #0e0e0e;
    --surface-2: #141414;
    --surface-hover: #1a1a1a;
    --surface-active: #202020;
    --border: rgba(255, 255, 255, 0.075);
    --border-strong: rgba(255, 255, 255, 0.14);
    --divider: rgba(255, 255, 255, 0.055);
    --text: #f3f3f3;
    --text-2: #a8a8a8;
    --muted: #808080;
    --accent: #ededed;
    --accent-hover: #d4d4d4;
    --accent-soft: rgba(255, 255, 255, 0.08);
    --accent-border: rgba(255, 255, 255, 0.24);
    --accent-text: #dedede;
    --on-accent: #111111;
    --green: #34d399;
    --yellow: #fbbf24;
    --red: #f87171;
    --radius-lg: 14px;
    --radius-md: 10px;
    --radius-sm: 7px;
  }

  * { box-sizing: border-box; }

  html {
    color-scheme: dark;
    background: var(--bg);
  }

  body {
    margin: 0;
    min-height: 100vh;
    font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
    -webkit-font-smoothing: antialiased;
    -moz-osx-font-smoothing: grayscale;
    background: var(--bg);
    color: var(--text);
    line-height: 1.5;
  }

  .container {
    max-width: 960px;
    margin: 0 auto;
    padding: 32px 20px 64px;
    transition: max-width 0.18s ease;
  }

  .container.view-grid {
    max-width: 1440px;
  }

  /* Header */
  header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    margin-bottom: 24px;
  }

  .brand {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
  }

  .brand-mark {
    width: 38px;
    height: 38px;
    display: grid;
    place-items: center;
    flex-shrink: 0;
  }

  .brand-mark img {
    width: 100%;
    height: 100%;
    display: block;
    object-fit: contain;
    filter: drop-shadow(0 2px 6px rgba(0, 0, 0, 0.55));
  }

  .brand-text {
    display: flex;
    align-items: center;
    gap: 10px;
    flex-wrap: wrap;
    min-width: 0;
  }

  .brand h1 {
    margin: 0;
    font-size: 18px;
    font-weight: 650;
    letter-spacing: -0.025em;
    color: var(--text);
  }

  .status-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 9px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.035);
    border: 1px solid var(--border);
    color: var(--text-2);
    font-size: 11.5px;
    font-weight: 500;
    letter-spacing: 0.01em;
    max-width: 100%;
  }

  .status-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--green);
    flex-shrink: 0;
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  /* Buttons */
  .btn {
    appearance: none;
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text-2);
    padding: 7px 12px;
    border-radius: var(--radius-sm);
    font-family: inherit;
    font-size: 12.5px;
    font-weight: 550;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease, transform 0.08s ease;
    white-space: nowrap;
  }

  .btn:hover {
    background: var(--surface-hover);
    border-color: var(--border-strong);
    color: var(--text);
  }

  .btn:active { transform: translateY(0.5px); }
  .btn:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

  .btn.is-active {
    background: var(--accent-soft);
    border-color: var(--accent-border);
    color: var(--accent-text);
  }

  .btn-primary {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.16);
  }

  .btn-primary:hover {
    background: var(--accent-hover);
    border-color: var(--accent-hover);
    color: var(--on-accent);
  }

  .btn-danger {
    background: #dc2626;
    border-color: rgba(248, 113, 113, 0.45);
    color: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.14);
  }

  .btn-danger:hover {
    background: #b91c1c;
    border-color: rgba(252, 165, 165, 0.55);
    color: #fff;
  }

  .btn-quit:hover {
    background: rgba(239, 68, 68, 0.12);
    border-color: rgba(248, 113, 113, 0.35);
    color: #fca5a5;
  }

  .confirm-target {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 10px 12px;
    font-size: 12.5px;
  }

  .confirm-target strong {
    display: block;
    color: var(--text);
    font-weight: 550;
    word-break: break-all;
  }

  .confirm-target span {
    display: block;
    margin-top: 3px;
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }

  .btn-icon {
    width: 30px;
    height: 30px;
    padding: 0;
    border-radius: 7px;
    background: transparent;
    border-color: transparent;
    color: var(--muted);
    opacity: 0.65;
  }

  .movie-row:hover .btn-icon,
  .movie-row.selected .btn-icon,
  .movie-row.expanded .btn-icon,
  .btn-icon:focus-visible {
    opacity: 1;
  }

  .btn-icon:hover {
    background: rgba(255, 255, 255, 0.06);
    border-color: var(--border);
    color: var(--text);
    opacity: 1;
  }

  .btn-icon.copied {
    color: var(--green);
    background: rgba(52, 211, 153, 0.1);
    border-color: rgba(52, 211, 153, 0.25);
  }

  .btn-icon-danger:hover {
    background: rgba(239, 68, 68, 0.14);
    border-color: rgba(248, 113, 113, 0.35);
    color: #fca5a5;
  }

  .confirm-check {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    font-size: 12.5px;
    color: var(--text-2);
    cursor: pointer;
    user-select: none;
    line-height: 1.4;
  }

  .confirm-check input {
    margin-top: 2px;
    accent-color: #dc2626;
    cursor: pointer;
    flex-shrink: 0;
  }

  .job-pill-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 17px;
    height: 17px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--accent);
    color: var(--on-accent);
    font-size: 10.5px;
    font-weight: 650;
    font-variant-numeric: tabular-nums;
  }

  .spin svg { animation: spin 0.8s linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }

  /* Collapsible Add Panel */
  .add-drawer {
    display: grid;
    grid-template-rows: 0fr;
    opacity: 0;
    margin-bottom: 0;
    transition: grid-template-rows 0.22s ease, opacity 0.18s ease, margin-bottom 0.22s ease;
  }

  .add-drawer.open {
    grid-template-rows: 1fr;
    opacity: 1;
    margin-bottom: 20px;
  }

  .add-drawer-inner {
    overflow: hidden;
    min-height: 0;
  }

  .add-panel {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 18px;
  }

  .add-panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 14px;
  }

  .add-panel-head h3 {
    margin: 0;
    font-size: 13.5px;
    font-weight: 600;
    color: var(--text);
  }

  .add-panel-head p {
    margin: 2px 0 0;
    font-size: 12px;
    color: var(--muted);
  }

  .url-row {
    display: flex;
    gap: 8px;
    margin-bottom: 12px;
    align-items: stretch;
  }

  .url-field-box {
    flex: 1;
    min-width: 0;
    position: relative;
  }

  .url-chip {
    display: none;
    align-items: center;
    gap: 8px;
    width: 100%;
    min-height: 37px;
    padding: 4px 6px 4px 10px;
    background: var(--bg);
    border: 1px solid var(--accent-border);
    border-radius: 8px;
    color: var(--text);
    font-size: 12.5px;
    min-width: 0;
  }

  .url-field-box.has-chip #urlInput { display: none; }
  .url-field-box.has-chip .url-chip { display: flex; }

  .url-chip-icon {
    color: var(--accent-text);
    display: inline-flex;
    flex-shrink: 0;
  }

  .url-chip-text {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    flex: 1;
    overflow: hidden;
  }

  .url-chip-host {
    color: var(--text);
    font-weight: 550;
    flex-shrink: 0;
    max-width: 190px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .url-chip-path {
    color: var(--text-2);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .url-chip-meta {
    flex-shrink: 0;
    font-size: 10.5px;
    font-weight: 550;
    color: var(--muted);
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 1px 6px;
    font-variant-numeric: tabular-nums;
  }

  .url-chip-actions {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }

  .url-chip-btn {
    width: 24px;
    height: 24px;
    border-radius: 6px;
    border: none;
    background: transparent;
    color: var(--muted);
    cursor: pointer;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background 0.12s ease, color 0.12s ease;
  }

  .url-chip-btn:hover {
    background: rgba(255, 255, 255, 0.08);
    color: var(--text);
  }

  /* Edit Modal */
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.72);
    backdrop-filter: blur(6px);
    -webkit-backdrop-filter: blur(6px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
    z-index: 120;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.16s ease;
  }

  .modal-backdrop.open {
    opacity: 1;
    pointer-events: auto;
  }

  .modal {
    width: 100%;
    max-width: 560px;
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: var(--radius-lg);
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.65);
    overflow: hidden;
    transform: translateY(8px) scale(0.985);
    transition: transform 0.16s ease;
  }

  .modal-backdrop.open .modal {
    transform: translateY(0) scale(1);
  }

  .modal-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 16px 18px;
    border-bottom: 1px solid var(--divider);
  }

  .modal-head h3 {
    margin: 0;
    font-size: 14.5px;
    font-weight: 600;
    color: var(--text);
  }

  .modal-body {
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .modal-row {
    display: grid;
    grid-template-columns: 1fr 104px;
    gap: 10px;
  }

  @media (max-width: 520px) {
    .modal-row { grid-template-columns: 1fr; }
  }

  .field-label-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .link-btn {
    appearance: none;
    border: none;
    background: none;
    padding: 0;
    color: var(--accent-text);
    font-family: inherit;
    font-size: 11px;
    font-weight: 550;
    cursor: pointer;
  }

  .link-btn:hover { text-decoration: underline; }

  .field-hint {
    font-size: 11.5px;
    color: var(--muted);
    line-height: 1.4;
  }

  .raw-input-wrap {
    display: flex;
    align-items: center;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    transition: border-color 0.14s ease, box-shadow 0.14s ease;
  }

  .raw-input-wrap:focus-within {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.12);
  }

  .raw-folder-prefix {
    padding: 8.5px 0 8.5px 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
    color: var(--muted);
    white-space: nowrap;
    flex-shrink: 0;
    user-select: none;
  }

  .raw-folder-prefix:empty { display: none; }

  .raw-input-wrap input {
    border: none !important;
    box-shadow: none !important;
    background: transparent !important;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 12px;
  }

  .rename-badge {
    display: none;
    align-items: center;
    gap: 5px;
    font-size: 11px;
    font-weight: 550;
    color: #fde68a;
    background: rgba(245, 158, 11, 0.12);
    border: 1px solid rgba(251, 191, 36, 0.24);
    border-radius: 5px;
    padding: 1px 7px;
  }

  .rename-badge.visible { display: inline-flex; }

  .modal-foot {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    padding: 13px 18px;
    border-top: 1px solid var(--divider);
    background: rgba(0, 0, 0, 0.16);
  }

  .form-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }

  @media (max-width: 680px) {
    .url-row { flex-direction: column; }
    .form-grid { grid-template-columns: 1fr; }
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }

  .field label {
    font-size: 11px;
    font-weight: 550;
    color: var(--muted);
    letter-spacing: 0.01em;
  }

  .field input {
    width: 100%;
    padding: 8.5px 11px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    color: var(--text);
    font-family: inherit;
    font-size: 13px;
    outline: none;
    transition: border-color 0.14s ease, box-shadow 0.14s ease;
  }

  .field input::placeholder { color: var(--muted); }
  .field input:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.12);
  }

  .jobs-list {
    margin-top: 14px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .jobs-list:empty { display: none; }

  .job-item {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 10px 12px;
    font-size: 12px;
  }
.has-transfer-thumbnail { position: relative; padding-left: 72px; min-height: 100px; }
.transfer-thumbnail { position: absolute; left: 12px; top: 10px; width: 48px; height: 72px; border-radius: 5px; overflow: hidden; background: var(--surface-2); }
.transfer-thumbnail img { width: 100%; height: 100%; object-fit: cover; }


  .job-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    margin-bottom: 6px;
  }

  .job-head strong {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 550;
    color: var(--text);
  }

  .job-head-right {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  .job-status {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .job-status.running {
  text-transform: none;
  color: #60a5fa;
  background: linear-gradient(110deg, #60a5fa 35%, #bfdbfe 48%, #eff6ff 50%, #bfdbfe 52%, #60a5fa 65%);
  background-size: 300% 100%;
  background-clip: text;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  animation: running-shimmer 2.4s linear infinite;
}
.job-status.running { gap: 0; }
.upload-dots { display: inline-flex; width: 0.9em; }
.upload-dots span:nth-child(2) { animation: upload-dot-two 2s step-end infinite; }
.upload-dots span:nth-child(3) { animation: upload-dot-three 2s step-end infinite; }
@keyframes upload-dot-two {
  0%, 80%, 100% { opacity: 0; }
  20%, 60% { opacity: 1; }
}
@keyframes upload-dot-three {
  0%, 60%, 100% { opacity: 0; }
  40% { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .upload-dots span { animation: none; }
}
@keyframes running-shimmer {
  from { background-position: 100% 0; }
  to { background-position: 0% 0; }
}
@media (prefers-reduced-motion: reduce) {
  .job-status.running { animation: none; background: none; -webkit-text-fill-color: currentColor; }
}
  .job-status.queued { color: var(--accent-text); }
  .job-status.done { color: var(--green); }
  .job-status.error { color: var(--red); }
  .job-status.cancelled { color: var(--muted); }

  .btn-stop {
    height: 24px;
    padding: 0 8px;
    border-radius: 6px;
    border: 1px solid rgba(248, 113, 113, 0.25);
    background: rgba(248, 113, 113, 0.08);
    color: #fca5a5;
    font-family: inherit;
    font-size: 11px;
    font-weight: 550;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
  }

  .btn-stop:hover {
    background: rgba(248, 113, 113, 0.18);
    border-color: rgba(248, 113, 113, 0.45);
    color: #fecaca;
  }

  .btn-stop:disabled { opacity: 0.5; pointer-events: none; }
.btn-stop.transfer-stop {
  width: 28px;
  height: 28px;
  padding: 0;
  justify-content: center;
  border-color: transparent;
  background: transparent;
  color: #b87c7c;
}
.btn-stop.transfer-stop:hover {
  color: #fca5a5;
  background: rgba(248, 113, 113, 0.06);
}


  .job-ext-pill {
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    padding: 1px 6px;
    border-radius: 5px;
    background: var(--accent-soft);
    border: 1px solid var(--border-strong);
    color: var(--text-2);
    flex-shrink: 0;
  }

  /* Standalone Transfers Box (compact bar + expandable details) */
  .transfers-box {
    display: none;
    margin-bottom: 16px;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 12px;
    overflow: hidden;
  }

  .transfers-box.visible { display: block; }

  .live-bar-head {
  cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 12px 9px 14px;
    font-size: 12.5px;
  }

  .transfers-box.expanded .live-bar-head {
    border-bottom: 1px solid var(--divider);
  }

  .transfers-body {
    display: none;
    padding: 10px 12px 12px;
  }

  .transfers-box.expanded .transfers-body {
    display: block;
  }

  .transfers-body .jobs-list {
    margin-top: 0;
  }

  .live-bar-info {
    display: flex;
    align-items: center;
    gap: 9px;
    min-width: 0;
    flex: 1;
  }

  .live-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--yellow);
    animation: pulse 1.3s ease-in-out infinite;
    flex-shrink: 0;
  }

  .live-dot.idle {
    background: var(--green);
    box-shadow: none;
    animation: none;
  }

  .live-bar-title {
    color: var(--text);
    font-weight: 550;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .live-bar-sub {
    color: var(--muted);
    font-size: 11.5px;
    white-space: nowrap;
    flex-shrink: 0;
    font-variant-numeric: tabular-nums;
  }

  .live-bar-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .job-log {
    margin: 0;
    color: var(--muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    line-height: 1.45;
    white-space: pre-wrap;
    word-break: break-all;
  }

  .job-progress-track {
    position: relative;
    height: 4px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.06);
    overflow: hidden;
    margin: 7px 0 8px;
  }

  .job-progress-fill {
    height: 100%;
    border-radius: 999px;
    background: var(--accent);
    transition: width 0.5s ease;
  }

  .job-progress-fill.indeterminate {
    width: 34%;
    background: linear-gradient(90deg, transparent, rgba(255, 255, 255, 0.85), transparent);
    animation: slideBar 1.8s ease-in-out infinite;
  }

  @keyframes slideBar {
    0% { transform: translateX(-110%); }
    100% { transform: translateX(310%); }
  }

  .job-metrics {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 14px;
    font-size: 11.5px;
    color: var(--text-2);
    font-variant-numeric: tabular-nums;
  }

  .job-metrics-group {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .job-pct {
    color: var(--text);
    font-weight: 650;
  }

  .job-speed {
    color: var(--text);
    font-weight: 600;
  }

  .job-muted {
    color: var(--muted);
  }

  .job-subnote {
    margin-top: 5px;
    font-size: 11px;
    color: var(--muted);
  }

  /* Search & Filter Bar */
  .search-wrap {
    position: relative;
    margin-bottom: 12px;
  }

  .search-icon {
    position: absolute;
    left: 14px;
    top: 50%;
    transform: translateY(-50%);
    color: var(--muted);
    pointer-events: none;
    display: flex;
  }

  .search-wrap input {
    width: 100%;
    padding: 11px 44px 11px 40px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 11px;
    color: var(--text);
    font-family: inherit;
    font-size: 14px;
    outline: none;
    transition: border-color 0.14s ease, background 0.14s ease, box-shadow 0.14s ease;
  }

  .search-wrap input::placeholder { color: var(--muted); }
  .search-wrap input:focus {
    background: var(--surface-2);
    border-color: var(--accent-border);
    box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.12);
  }

  .search-right {
    position: absolute;
    right: 11px;
    top: 50%;
    transform: translateY(-50%);
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .kbd-hint {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    color: var(--muted);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 1px 6px;
    line-height: 1.5;
    pointer-events: none;
    transition: opacity 0.14s ease;
  }

  .search-wrap input:focus ~ .search-right .kbd-hint { opacity: 0; }

  .clear-btn {
    display: none;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    border: none;
    background: rgba(255, 255, 255, 0.07);
    color: var(--text-2);
    cursor: pointer;
    padding: 0;
    align-items: center;
    justify-content: center;
  }

  .clear-btn:hover { background: rgba(255, 255, 255, 0.13); color: var(--text); }
  .clear-btn.visible { display: inline-flex; }

  .controls-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px 16px;
    margin-bottom: 14px;
    min-height: 30px;
  }

  .filter-pills {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .chip {
    appearance: none;
    border: 1px solid transparent;
    background: transparent;
    color: var(--muted);
    padding: 4px 10px;
    border-radius: 999px;
    font-family: inherit;
    font-size: 12px;
    font-weight: 550;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
  }

  .chip:hover {
    color: var(--text-2);
    background: rgba(255, 255, 255, 0.04);
  }

  .chip.active {
    background: rgba(255, 255, 255, 0.08);
    border-color: var(--border-strong);
    color: var(--text);
  }

  .chip-count {
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }

  .chip.active .chip-count { color: var(--text-2); }

  .chip-divider {
    width: 1px;
    height: 14px;
    background: var(--border-strong);
    margin: 0 2px;
  }

  .meta-controls {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    margin-left: auto;
  }

  .library-stats {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }

  .library-stats strong {
    color: var(--text-2);
    font-weight: 550;
  }

  .sep { color: rgba(255, 255, 255, 0.18); }

  .sort-wrap {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    color: var(--muted);
    font-size: 12px;
  }

  .sort-select {
    appearance: none;
    background: rgba(255, 255, 255, 0.035);
    border: 1px solid var(--border);
    border-radius: 7px;
    color: var(--text-2);
    font-family: inherit;
    font-size: 12px;
    font-weight: 550;
    padding: 3px 22px 3px 8px;
    cursor: pointer;
    outline: none;
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23a8a8a8' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 6px center;
    transition: border-color 0.14s ease, color 0.14s ease, background-color 0.14s ease;
  }

  .sort-select:hover {
    color: var(--text);
    border-color: var(--border-strong);
    background-color: rgba(255, 255, 255, 0.06);
  }

  .sort-select:focus-visible { border-color: var(--accent-border); }
  .sort-select option { background: var(--surface-2); color: var(--text); }

  /* View Mode Segmented Toggle */
  .view-toggle {
    display: inline-flex;
    align-items: center;
    background: rgba(255, 255, 255, 0.035);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 2px;
    gap: 2px;
  }

  .view-btn {
    appearance: none;
    border: none;
    background: transparent;
    color: var(--muted);
    width: 26px;
    height: 22px;
    border-radius: 5px;
    padding: 0;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition: background 0.14s ease, color 0.14s ease;
  }

  .view-btn:hover {
    color: var(--text-2);
    background: rgba(255, 255, 255, 0.05);
  }

  .view-btn.active {
    background: rgba(255, 255, 255, 0.1);
    color: var(--text);
  }

  /* Unified Movie List & Poster Thumbnails */
  .movie-sheet {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    overflow: hidden;
  }

  .movie-sheet.is-grid {
    background: transparent;
    border: none;
    border-radius: 0;
    overflow: visible;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 180px), 1fr));
    gap: 24px 18px;
  }

  .movie-sheet.is-grid > .empty {
    grid-column: 1 / -1;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
  }

  .movie-row {
    position: relative;
    border-bottom: 1px solid var(--divider);
    transition: background 0.12s ease;
  }

  .movie-row:last-child { border-bottom: none; }

  .movie-row-main {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 14px;
    padding: 11px 16px;
  }

  .movie-thumb {
    width: 40px;
    height: 60px;
    border-radius: 6px;
    flex-shrink: 0;
    overflow: hidden;
    position: relative;
    background: linear-gradient(155deg, rgba(255, 255, 255, 0.045), rgba(255, 255, 255, 0.015));
    border: 1px solid rgba(255, 255, 255, 0.09);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
    display: grid;
    place-items: center;
    color: var(--muted);
  }

  .movie-thumb img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    transition: opacity 0.2s ease;
  }

  .movie-thumb.is-loading::after,
  .card-poster.is-loading::after {
    content: "";
    position: absolute;
    inset: 0;
    background: linear-gradient(90deg, rgba(255,255,255,0.02) 25%, rgba(255,255,255,0.07) 50%, rgba(255,255,255,0.02) 75%);
    background-size: 200% 100%;
    animation: shimmer 1.4s ease-in-out infinite;
  }

  .poster-fallback {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    width: 100%;
    height: 100%;
    padding: 8px;
    text-align: center;
    color: var(--muted);
    background: var(--surface-2);
  }

  .poster-fallback-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--text-2);
    line-height: 1.3;
    display: -webkit-box;
    -webkit-line-clamp: 3;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  /* Grid Poster Wall Cards */
  .movie-card {
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    cursor: pointer;
    position: relative;
  }

  .card-poster {
    position: relative;
    width: 100%;
    aspect-ratio: 2 / 3;
    border-radius: 11px;
    overflow: hidden;
    background: var(--surface-2);
    border: 1px solid var(--border);
    box-shadow: 0 8px 22px rgba(0, 0, 0, 0.4);
    transition: border-color 0.16s ease, transform 0.16s ease, box-shadow 0.16s ease;
  }

  .movie-card:hover .card-poster {
    border-color: var(--border-strong);
    transform: translateY(-2px);
    box-shadow: 0 14px 30px rgba(0, 0, 0, 0.55);
  }

  .movie-card.selected .card-poster {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.24), 0 12px 28px rgba(0, 0, 0, 0.5);
  }

  .card-poster img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
    transition: transform 0.25s ease, filter 0.2s ease;
  }

  .movie-card:hover .card-poster img {
    transform: scale(1.03);
  }

  .card-badges {
    position: absolute;
    top: 8px;
    left: 8px;
    right: 40px;
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    pointer-events: none;
    z-index: 2;
  }

  .card-pill {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 6px;
    border-radius: 5px;
    font-size: 10px;
    font-weight: 650;
    letter-spacing: 0.02em;
    background: rgba(0, 0, 0, 0.76);
    border: 1px solid rgba(255, 255, 255, 0.14);
    color: var(--text);
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
  }

  .card-badges .card-pill[title] {
    pointer-events: auto;
  }

  .card-pill.missing {
    background: rgba(153, 27, 27, 0.85);
    border-color: rgba(248, 113, 113, 0.55);
    color: #fee2e2;
  }

  .card-pill.archived {
    background: rgba(120, 53, 15, 0.82);
    border-color: rgba(251, 191, 36, 0.45);
    color: #fde68a;
  }

  .card-scrim {
    position: absolute;
    inset: 0;
    background: linear-gradient(180deg, rgba(0, 0, 0, 0.45) 0%, rgba(0, 0, 0, 0.15) 45%, rgba(0, 0, 0, 0.78) 100%);
    opacity: 0;
    transition: opacity 0.16s ease;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    z-index: 3;
  }

  .movie-card:hover .card-scrim,
  .movie-card.selected .card-scrim,
  .movie-card:focus-within .card-scrim {
    opacity: 1;
  }

  .card-play-btn {
    width: 48px;
    height: 48px;
    border-radius: 999px;
    border: 1px solid var(--accent);
    background: var(--accent);
    color: var(--on-accent);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.5);
    transition: transform 0.14s ease, background 0.14s ease;
    padding-left: 2px;
  }

  .card-play-btn:hover {
    background: var(--accent-hover);
    transform: scale(1.07);
  }

  .card-play-btn.launching {
    opacity: 0.75;
    pointer-events: none;
  }

  .movie-context-menu {
    position: fixed;
    z-index: 1000;
    width: 244px;
    max-width: calc(100vw - 16px);
    max-height: calc(100vh - 16px);
    overflow-y: auto;
    padding: 5px;
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 11px;
    background: rgba(24, 24, 24, 0.98);
    color: var(--text);
    box-shadow: 0 12px 36px rgba(0, 0, 0, 0.55);
  }

  .movie-menu-item {
    display: flex;
    align-items: center;
    gap: 10px;
    width: 100%;
    min-height: 36px;
    padding: 8px 10px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: inherit;
    font: inherit;
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }

  .movie-menu-item svg { width: 16px; height: 16px; flex-shrink: 0; }
  .movie-menu-item:hover,
  .movie-menu-item:focus-visible { background: rgba(255, 255, 255, 0.09); outline: none; }
  .movie-menu-item.danger { color: #fca5a5; }
  .movie-menu-item.danger:hover,
  .movie-menu-item.danger:focus-visible { background: rgba(239, 68, 68, 0.16); }
  .movie-menu-item[data-context-action="archive"] { margin-top: 4px; }


  .movie-details-dialog { width: min(680px, calc(100vw - 48px)); max-height: calc(100vh - 64px); box-sizing: border-box; padding: 28px; border: 1px solid var(--divider); border-radius: 18px; background: #141414; color: var(--text); box-shadow: 0 24px 90px #0009; overflow-y: auto; }
  .movie-details-dialog::backdrop { background: #0009; backdrop-filter: blur(5px); }
  .movie-details-dialog h2 { margin: 0; font-size: 22px; overflow-wrap: anywhere; }
  .movie-details-dialog .card-details-head { gap: 20px; padding-bottom: 18px; }
  .movie-details-dialog .card-details-field { margin-top: 22px; gap: 8px; }
  .movie-details-dialog .details-v { overflow-wrap: anywhere; white-space: normal; font-size: 14px; line-height: 1.6; }

  .card-details-overlay {
    position: absolute;
    inset: 0;
    background: rgba(14, 14, 14, 0.95);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
    z-index: 5;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 7px;
    overflow-y: auto;
    font-size: 11px;
  }

  .card-details-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    color: var(--text);
    font-weight: 600;
    font-size: 12px;
    padding-bottom: 5px;
    border-bottom: 1px solid var(--divider);
  }

  .card-details-field {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .card-meta {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 0 2px;
    min-width: 0;
  }

  .card-title {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--text);
    letter-spacing: -0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .card-sub {
    display: flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Edit Modal Poster Picker */
  .poster-edit-row {
    display: flex;
    align-items: flex-start;
    gap: 12px;
  }

  .poster-edit-preview {
    width: 56px;
    height: 84px;
    border-radius: 7px;
    flex-shrink: 0;
    overflow: hidden;
    background: var(--bg);
    border: 1px solid var(--border);
    display: grid;
    place-items: center;
    color: var(--muted);
  }

  .poster-edit-preview img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }

  .poster-edit-controls {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 7px;
  }

  .poster-url-row {
    display: flex;
    gap: 6px;
  }

  .poster-url-row input {
    flex: 1;
    min-width: 0;
  }

  .poster-picker {
    display: none;
    margin-top: 4px;
    padding: 10px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 9px;
  }

  .poster-picker.open { display: block; }

  .poster-picker-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(74px, 1fr));
    gap: 8px;
    max-height: 210px;
    overflow-y: auto;
    padding: 2px;
  }

  .poster-choice {
    appearance: none;
    border: 1.5px solid transparent;
    background: var(--surface);
    border-radius: 7px;
    padding: 0;
    overflow: hidden;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    text-align: left;
    transition: border-color 0.14s ease, transform 0.12s ease;
  }

  .poster-choice:hover {
    border-color: var(--border-strong);
    transform: translateY(-1px);
  }

  .poster-choice.active {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.18);
  }

  .poster-choice img {
    width: 100%;
    aspect-ratio: 2 / 3;
    object-fit: cover;
    display: block;
    background: var(--surface-2);
  }

  .poster-choice-meta {
    padding: 4px 5px;
    font-size: 10px;
    line-height: 1.25;
    color: var(--text-2);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .poster-picker-status {
    font-size: 12px;
    color: var(--muted);
    text-align: center;
    padding: 12px 6px;
  }

  .movie-row:hover { background: var(--surface-hover); }
  .movie-row.selected { background: var(--surface-active); }
  .movie-row.selected::before {
    content: "";
    position: absolute;
    left: 0;
    top: 8px;
    bottom: 8px;
    width: 2.5px;
    border-radius: 0 2px 2px 0;
    background: var(--accent);
  }

  .movie-info {
    min-width: 0;
    flex: 1;
  }

  .movie-title-line {
    display: flex;
    align-items: baseline;
    gap: 8px;
    min-width: 0;
  }

  .movie-title {
    font-size: 14.5px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--text);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .movie-year {
    font-size: 12.5px;
    font-weight: 450;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }

  .folder-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--muted);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border);
    padding: 0 6px;
    height: 18px;
    border-radius: 5px;
    flex-shrink: 0;
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .movie-specs {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-top: 5px;
    min-height: 20px;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    height: 20px;
    padding: 0 6.5px;
    border-radius: 5px;
    font-size: 11px;
    font-weight: 550;
    letter-spacing: 0.01em;
    background: rgba(255, 255, 255, 0.045);
    border: 1px solid rgba(255, 255, 255, 0.07);
    color: var(--text-2);
    white-space: nowrap;
  }

  .badge.sdr {
    background: transparent;
    border-color: rgba(255, 255, 255, 0.06);
    color: var(--muted);
    font-weight: 500;
  }

  .badge.codec {
    background: transparent;
    border-color: transparent;
    color: var(--muted);
    padding: 0 3px;
    font-weight: 500;
  }

  .badge.probing {
    background: rgba(255, 255, 255, 0.03);
    border-color: var(--border);
    color: var(--muted);
    font-weight: 450;
    gap: 5px;
  }

  .badge.missing {
    background: rgba(239, 68, 68, 0.14);
    border-color: rgba(248, 113, 113, 0.35);
    color: #fca5a5;
  }

  .badge.archived {
    background: rgba(245, 158, 11, 0.12);
    border-color: rgba(251, 191, 36, 0.28);
    color: #fde68a;
  }

  .pulse-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--accent-text);
    animation: pulse 1.2s ease-in-out infinite;
  }

  @keyframes pulse {
    0%, 100% { opacity: 0.3; }
    50% { opacity: 1; }
  }

  .movie-right {
    display: flex;
    align-items: center;
    gap: 16px;
    flex-shrink: 0;
  }

  .movie-numbers {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 1px;
    min-width: 78px;
    font-variant-numeric: tabular-nums;
  }

  .movie-size {
    font-size: 12.5px;
    font-weight: 500;
    color: var(--text-2);
  }

  .movie-dur {
    font-size: 11.5px;
    color: var(--muted);
  }

  .movie-inline-stats {
    display: none;
    font-size: 11.5px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }

  .movie-actions {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .btn-play {
    height: 31px;
    padding: 0 12px;
    border-radius: 8px;
    background: var(--accent-soft);
    border: 1px solid var(--accent-border);
    color: var(--accent-text);
    font-size: 12.5px;
    font-weight: 600;
    gap: 6px;
  }

  .movie-row:hover .btn-play,
  .movie-row.selected .btn-play,
  .btn-play:hover,
  .btn-play:focus-visible {
    background: var(--accent);
    border-color: var(--accent);
    color: var(--on-accent);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.28);
  }

  .btn-play:hover {
    background: var(--accent-hover);
  }

  .btn-play.launching {
    opacity: 0.85;
    pointer-events: none;
  }

  /* Expandable Movie Details */
  .movie-details {
    display: none;
    padding: 0 16px 13px;
    font-size: 12px;
  }

  .movie-row.expanded .movie-details {
    display: block;
  }

  .details-box {
    background: rgba(0, 0, 0, 0.26);
    border: 1px solid var(--border);
    border-radius: 9px;
    padding: 10px 12px;
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 5px 14px;
    align-items: baseline;
  }

  .details-k {
    color: var(--muted);
    font-size: 11px;
    font-weight: 550;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .details-v {
    color: var(--text-2);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11.5px;
    word-break: break-all;
  }

  @media (max-width: 640px) {
    .container { padding: 20px 14px 48px; }
    .movie-row-main { padding: 10px 12px; gap: 10px; }
    .movie-thumb { width: 34px; height: 51px; }
    .movie-sheet.is-grid { grid-template-columns: repeat(auto-fill, minmax(min(100%, 136px), 1fr)); gap: 18px 11px; }
    .movie-numbers { display: none; }
    .movie-inline-stats { display: block; width: 100%; margin-top: 2px; }
    .movie-actions { gap: 2px; }
    .btn-play span { display: none; }
    .btn-play { width: 32px; padding: 0; }
  }

  /* Skeleton & Empty */
  .skeleton-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 15px 16px;
    border-bottom: 1px solid var(--divider);
  }

  .skeleton-row:last-child { border-bottom: none; }

  .skel {
    border-radius: 6px;
    background: linear-gradient(90deg, rgba(255,255,255,0.03) 25%, rgba(255,255,255,0.07) 50%, rgba(255,255,255,0.03) 75%);
    background-size: 200% 100%;
    animation: shimmer 1.4s ease-in-out infinite;
  }

  @keyframes shimmer {
    0% { background-position: 200% 0; }
    100% { background-position: -200% 0; }
  }

  .empty {
    text-align: center;
    padding: 56px 20px;
    color: var(--muted);
    font-size: 13.5px;
  }

  .empty-icon {
    width: 38px;
    height: 38px;
    margin: 0 auto 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border);
    display: grid;
    place-items: center;
    color: var(--muted);
  }

  .empty strong {
    display: block;
    color: var(--text-2);
    font-size: 14px;
    margin-bottom: 4px;
  }

  /* Footer */
  footer {
    margin-top: 16px;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 11.5px;
    color: var(--muted);
    padding: 0 2px;
  }

  .shortcuts {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 12px;
  }

  .shortcuts span {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }

  .shortcuts kbd {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 10.5px;
    color: var(--text-2);
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 0 5px;
    line-height: 1.6;
  }

  .endpoint-info {
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 11px;
    color: var(--muted);
  }

  /* Toast */
  .toast {
    position: fixed;
    bottom: 22px;
    left: 50%;
    transform: translate(-50%, 10px);
    background: var(--surface-hover);
    border: 1px solid var(--border-strong);
    color: var(--text);
    padding: 9px 15px;
    border-radius: 999px;
    font-size: 12.5px;
    font-weight: 500;
    box-shadow: 0 14px 34px rgba(0, 0, 0, 0.55);
    opacity: 0;
    transition: opacity 0.18s ease, transform 0.18s ease;
    pointer-events: none;
    z-index: 99;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    max-width: calc(100vw - 32px);
  }

  .toast.show {
    opacity: 1;
    transform: translate(-50%, 0);
  }

  .toast-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent-text);
    flex-shrink: 0;
  }

  .toast.ok .toast-dot { background: var(--green); }
  .toast.err .toast-dot { background: var(--red); }
</style>
</head>
<body>
<div class="container view-grid">
  <header>
    <div class="brand">
      <div class="brand-mark" aria-hidden="true">
        <img src="/icon.png?v=2" alt="" width="38" height="38" />
      </div>
      <div class="brand-text">
        <h1>gwatch</h1>
        <span class="status-pill" id="remoteBadge" title="Encrypted Google Drive • 0 GB Local Disk">
          <span class="status-dot"></span>
          <span id="remoteLabel">movies-crypt:</span>
        </span>
      </div>
    </div>
    <div class="header-actions">
      <button class="btn" id="toggleAddBtn" type="button" title="Add movie from direct URL (N)">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>
        <span>Add URL</span>
      </button>
      <button class="btn" id="refreshBtn" type="button" title="Sync file list &amp; Drive space from Google Drive">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>
        <span>Sync Drive</span>
      </button>
      <button class="btn btn-quit" id="quitBtn" type="button" title="Quit gwatch server and stop local stream">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18.36 6.64a9 9 0 1 1-12.73 0"/><line x1="12" y1="2" x2="12" y2="12"/></svg>
        <span>Quit</span>
      </button>
    </div>
  </header>

  <section class="transfers-box" id="transfersBox" role="status" aria-live="polite">
    <div class="live-bar-head">
      <div class="live-bar-info">
        <span class="live-dot" id="liveBarDot"></span>
        <span class="job-ext-pill" id="liveBarExtPill" style="display:none;">CLI</span>
        <span class="live-bar-title" id="liveBarTitle"></span>
        <span class="live-bar-sub" id="liveBarSub"></span>
      </div>
      <div class="live-bar-actions">
        <button class="btn" id="liveBarToggleBtn" type="button" style="height:24px; padding:0 9px; font-size:11px;">Details</button>
        <button class="btn-stop transfer-stop" aria-label="Stop active transfer" id="liveBarStopBtn" type="button" title="Stop active transfer">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
        </button>
      </div>
    </div>
    <div class="transfers-body">
      <div class="jobs-list" id="jobsList"></div>
    </div>
  </section>

  <section class="add-drawer" id="addDrawer" aria-hidden="true">
    <div class="add-drawer-inner">
      <div class="add-panel">
        <div class="add-panel-head">
          <div>
            <h3>Stream URL to Encrypted Drive</h3>
            <p>Transfers directly through RAM via rclone copyurl — 0 GB local disk</p>
          </div>
          <button class="btn btn-icon" id="closeAddBtn" type="button" title="Close (Esc)" aria-label="Close">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div class="url-row">
          <div class="field url-field-box" id="urlFieldBox">
            <input id="urlInput" type="url" placeholder="Paste direct URL (long tokens are hidden automatically)..." autocomplete="off" />
            <div class="url-chip" id="urlChip">
              <span class="url-chip-icon" aria-hidden="true">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
              </span>
              <span class="url-chip-text" id="urlChipTitle">
                <span class="url-chip-host" id="urlChipHost"></span>
                <span class="url-chip-path" id="urlChipPath"></span>
              </span>
              <span class="url-chip-meta" id="urlChipMeta"></span>
              <span class="url-chip-actions">
                <button class="url-chip-btn" id="editUrlChipBtn" type="button" title="Edit raw URL" aria-label="Edit raw URL">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>
                </button>
                <button class="url-chip-btn" id="clearUrlChipBtn" type="button" title="Clear URL" aria-label="Clear URL">
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
                </button>
              </span>
            </div>
          </div>
          <button class="btn btn-primary" id="startCopyBtn" type="button">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 21h14"/></svg>
            <span>Stream to Drive</span>
          </button>
        </div>
        <div class="form-grid">
          <div class="field">
            <label for="nameInput">Filename (optional)</label>
            <input id="nameInput" type="text" placeholder="Auto-detect from URL" />
          </div>
          <div class="field">
            <label for="destInput">Subfolder (optional)</label>
            <input id="destInput" type="text" placeholder="e.g. Sci-Fi" />
          </div>
          <div class="field">
            <label for="cookieInput">Cookie header (optional)</label>
            <input id="cookieInput" type="text" placeholder="session=..." />
          </div>
        </div>
      </div>
    </div>
  </section>

  <div class="search-wrap">
    <span class="search-icon" aria-hidden="true">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>
    </span>
    <input id="searchInput" type="text" placeholder="Search titles, 4K, Dolby Vision, Atmos, folders..." autocomplete="off" spellcheck="false" />
    <div class="search-right">
      <button class="clear-btn" id="clearSearchBtn" type="button" aria-label="Clear search" title="Clear (Esc)">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
      <span class="kbd-hint" id="searchKbd">/</span>
    </div>
  </div>

  <div class="controls-strip">
    <div class="filter-pills" id="filterPills"></div>
    <div class="meta-controls">
      <div class="library-stats" id="statsBar">Loading library...</div>
      <span class="sep">·</span>
      <label class="sort-wrap">
        <span>Sort</span>
        <select class="sort-select" id="sortSelect" aria-label="Sort movies">
          <option value="title">Title</option>
          <option value="recent">Newest</option>
          <option value="size">Size</option>
          <option value="duration">Runtime</option>
        </select>
      </label>
      <div class="view-toggle" role="group" aria-label="View mode">
        <button class="view-btn" id="viewListBtn" type="button" data-view="list" title="List view (V)" aria-label="List view" aria-pressed="false">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/></svg>
        </button>
        <button class="view-btn active" id="viewGridBtn" type="button" data-view="grid" title="Poster wall view (V)" aria-label="Poster wall view" aria-pressed="true">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect width="7" height="7" x="3" y="3" rx="1"/><rect width="7" height="7" x="14" y="3" rx="1"/><rect width="7" height="7" x="14" y="14" rx="1"/><rect width="7" height="7" x="3" y="14" rx="1"/></svg>
        </button>
      </div>
    </div>
  </div>

  <main class="movie-sheet is-grid" id="movieList" aria-live="polite"></main>

  <footer>
    <div class="shortcuts">
      <span><kbd>/</kbd> Search</span>
      <span><kbd>↑↓</kbd> Navigate</span>
      <span><kbd>Enter</kbd> Play</span>
      <span><kbd>E</kbd> Edit</span>
      <span><kbd>A</kbd> Archive</span>
      <span><kbd>V</kbd> View</span>
      <span><kbd>N</kbd> Add URL</span>
    </div>
    <div class="endpoint-info" id="endpointInfo">0 GB local disk</div>
  </footer>
</div>

<div class="modal-backdrop" id="editModalBackdrop" aria-hidden="true">
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="editModalHeading">
    <div class="modal-head">
      <h3 id="editModalHeading">Edit movie</h3>
      <button class="btn btn-icon" id="closeEditModalBtn" type="button" title="Close (Esc)" aria-label="Close" style="opacity:1;">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
    <div class="modal-body">
      <div class="field">
        <div class="field-label-row">
          <label for="editTitleInput">Display name (stripped)</label>
          <button class="link-btn" id="resetDisplayBtn" type="button" style="display:none;">Reset to auto</button>
        </div>
        <div class="modal-row">
          <input id="editTitleInput" type="text" placeholder="Clean movie title" autocomplete="off" />
          <input id="editYearInput" type="text" placeholder="Year" maxlength="4" autocomplete="off" inputmode="numeric" />
        </div>
        <span class="field-hint" id="editDisplayHint">Auto-parsed from filename. Edit to customize how it appears in gwatch.</span>
      </div>

      <div class="field">
        <div class="field-label-row">
          <label for="editPosterInput">Movie poster</label>
          <button class="link-btn" id="resetPosterBtn" type="button" style="display:none;">Reset to auto</button>
        </div>
        <div class="poster-edit-row">
          <div class="poster-edit-preview" id="editPosterPreview"></div>
          <div class="poster-edit-controls">
            <div class="poster-url-row">
              <input id="editPosterInput" type="url" placeholder="Auto-fetched (or paste custom image URL)" autocomplete="off" spellcheck="false" />
              <button class="btn" id="findPostersBtn" type="button" style="flex-shrink:0;">Find posters</button>
            </div>
            <span class="field-hint" id="editPosterHint">Automatically matched from title &amp; year. Search or paste any URL to override.</span>
          </div>
        </div>
        <div class="poster-picker" id="posterPicker">
          <div class="poster-picker-grid" id="posterPickerGrid"></div>
        </div>
      </div>

      <div class="field">
        <div class="field-label-row">
          <label for="editRawInput">Raw filename on Google Drive</label>
          <span class="rename-badge" id="editRenameNotice">Renames on Drive</span>
        </div>
        <div class="raw-input-wrap">
          <span class="raw-folder-prefix" id="editFolderPrefix"></span>
          <input id="editRawInput" type="text" placeholder="Movie.2026.2160p.mkv" autocomplete="off" spellcheck="false" />
        </div>
        <span class="field-hint">Instant server-side rename via rclone moveto (0 bytes transferred).</span>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" id="cancelEditBtn" type="button">Cancel</button>
      <button class="btn btn-primary" id="saveEditBtn" type="button">Save changes</button>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="stopModalBackdrop" aria-hidden="true">
  <div class="modal" style="max-width:440px;" role="dialog" aria-modal="true" aria-labelledby="stopModalHeading">
    <div class="modal-head">
      <h3 id="stopModalHeading">Stop transfer?</h3>
      <button class="btn btn-icon" id="closeStopModalBtn" type="button" title="Close (Esc)" aria-label="Close" style="opacity:1;">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
    <div class="modal-body" style="gap:12px;">
      <div class="confirm-target">
        <strong id="stopTargetName"></strong>
        <span id="stopTargetMeta"></span>
      </div>
      <span class="field-hint" id="stopModalHint">Stopping an active upload terminates the rclone process and discards progress so far.</span>
    </div>
    <div class="modal-foot">
      <button class="btn" id="cancelStopBtn" type="button">Keep running</button>
      <button class="btn btn-danger" id="confirmStopBtn" type="button">Stop transfer</button>
    </div>
  </div>
</div>

<div class="modal-backdrop" id="deleteModalBackdrop" aria-hidden="true">
  <div class="modal" style="max-width:460px;" role="dialog" aria-modal="true" aria-labelledby="deleteModalHeading">
    <div class="modal-head">
      <h3 id="deleteModalHeading">Delete movie from Drive?</h3>
      <button class="btn btn-icon" id="closeDeleteModalBtn" type="button" title="Close (Esc)" aria-label="Close" style="opacity:1;">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
    <div class="modal-body" style="gap:12px;">
      <div class="confirm-target">
        <strong id="deleteTargetName"></strong>
        <span id="deleteTargetPath"></span>
        <span id="deleteTargetMeta"></span>
      </div>
      <label class="confirm-check">
        <input id="deletePermanentCheck" type="checkbox" />
        <span>Permanently delete (skip Google Drive Trash &amp; free space immediately)</span>
      </label>
      <span class="field-hint" id="deleteModalHint">By default, this moves the encrypted file to Google Drive Trash (recoverable for 30 days) and removes it from gwatch.</span>
    </div>
    <div class="modal-foot">
      <button class="btn" id="cancelDeleteBtn" type="button">Cancel</button>
      <button class="btn btn-danger" id="confirmDeleteBtn" type="button">Delete movie</button>
    </div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite">
  <span class="toast-dot"></span>
  <span id="toastText"></span>
</div>

<script>
const ICONS = {
  play: `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>`,
  copy: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  edit: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>`,
  archive: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/></svg>`,
  unarchive: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M12 17v-5"/><path d="m9.5 14.5 2.5-2.5 2.5 2.5"/></svg>`,
  history: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/></svg>`,
  trash: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>`,
  check: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`,
  info: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`,
  folder: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`,
  film: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"/></svg>`
};

let allMovies = [];
let streamBase = "";
let streamRunning = false;
let lastSyncedAt = null;
let seededFromMeta = false;
let hasMpv = true;
let driveSpace = null;
let syncInfo = { enabled: false, connected: false, lastSyncAt: null, lastError: null, host: "" };
let lastCloudPullMs = 0;
let totalBytes = 0;
let activeFilter = "all";
let selectedIdx = -1;
let expandedPath = null;
let lastRunningJobs = 0;
let pendingUrl = "";
let editingMovie = null;
let editDisplayTouched = false;
let editPosterTouched = false;
// Start the new poster layout in grid mode, including for previous list defaults.
let viewMode = localStorage.getItem("gwatch.layout") === "list" ? "list" : "grid";

const $ = (id) => document.getElementById(id);

const savedSort = localStorage.getItem("gwatch.sort");
if (savedSort && ["title", "recent", "size", "duration"].includes(savedSort)) {
  $("sortSelect").value = savedSort;
}

function setViewMode(mode, rerender = true) {
  viewMode = mode === "grid" ? "grid" : "list";
  localStorage.setItem("gwatch.layout", viewMode);
  document.querySelector(".container").classList.toggle("view-grid", viewMode === "grid");
  $("movieList").classList.toggle("is-grid", viewMode === "grid");
  $("viewListBtn").classList.toggle("active", viewMode === "list");
  $("viewGridBtn").classList.toggle("active", viewMode === "grid");
  $("viewListBtn").setAttribute("aria-pressed", String(viewMode === "list"));
  $("viewGridBtn").setAttribute("aria-pressed", String(viewMode === "grid"));
  if (rerender && allMovies.length) renderMovies();
}

setViewMode(viewMode, false);

function showToast(msg, tone = "info") {
  const t = $("toast");
  $("toastText").textContent = msg;
  t.className = `toast show ${tone}`;
  clearTimeout(window._toastTimer);
  window._toastTimer = setTimeout(() => t.classList.remove("show"), 3000);
}

function humanSize(bytes) {
  const u = ["B", "KB", "MB", "GB", "TB"];
  let b = Number(bytes) || 0, i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  if (i === 0) return `${b} ${u[i]}`;
  return `${b >= 100 ? b.toFixed(1) : b.toFixed(2)} ${u[i]}`;
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function parseTitle(filename) {
  let s = filename.replace(/\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i, "");
  s = s.replace(/[._]/g, " ").replace(/\s+/g, " ").trim();

  let year = null;
  let cutIdx = s.length;

  const parenYear = s.match(/\(\s*((?:19|20)\d{2})\s*\)/);
  if (parenYear && parenYear.index > 0) {
    year = parenYear[1];
    cutIdx = Math.min(cutIdx, parenYear.index);
  } else {
    const yearRe = /\b((?:19\d{2}|20[0-3]\d))\b/g;
    let m;
    while ((m = yearRe.exec(s)) !== null) {
      if (m.index > 0) {
        year = m[1];
        cutIdx = Math.min(cutIdx, m.index);
        break;
      }
    }
  }

  const tagRe = /(?:^|\s)(?:2160p|1080p|720p|480p|4K|UHD|HDR10\+?P?|HDR|DV|Dolby|BluRay|Blu-Ray|BDRip|BRRip|WEB-DL|WEBRip|HDTV|REMUX|IMAX|REPACK\d*|REMASTERED|HYBRID|PROPER|EXTENDED|UNRATED|10bit|8bit|HEVC|x265|x264|H\.?265|H\.?264|AVC|AV1|DTS(?:-HD)?|TrueHD|Atmos|DDP\d?|DD\+|FLAC|AAC|EAC3|AC3|7\.1|5\.1|2\.0|7 1|5 1|2 0|Multi|FRENCH|GERMAN|SPANISH|HINDI|ESub|MSubs|\[)/i;
  const tagMatch = s.match(tagRe);
  if (tagMatch && tagMatch.index > 0) {
    cutIdx = Math.min(cutIdx, tagMatch.index);
  }

  let title = s.slice(0, cutIdx).replace(/[\s\-–—._([{~]+$/, "").trim();
  if (!title) title = s;
  return { title, year };
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return "";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function formatDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

function isHdr(m) {
  return Boolean(m.meta && m.meta.hdr && m.meta.hdr !== "SDR");
}

function isDv(m) {
  return Boolean(m.meta && m.meta.hdr && (m.meta.hdr.includes("DV") || m.meta.hdr.includes("Dolby")));
}

function renderBadges(m) {
  const badges = [];
  if (m.missingOnDrive) {
    badges.push({ text: "Missing on Drive", cls: "missing" });
  }
  if (m.archived) {
    badges.push({ text: "Archived", cls: "archived" });
  }
  const meta = m.meta;
  if (!meta) {
    if (m.probing) {
      return badges.map((b) => `<span class="badge ${b.cls}">${escapeHtml(b.text)}</span>`).join("") +
        `<span class="badge probing"><span class="pulse-dot"></span>Analyzing</span>`;
    }
    return badges.map((b) => `<span class="badge ${b.cls}">${escapeHtml(b.text)}</span>`).join("");
  }
  if (!meta.error) {
    if (meta.resolution) {
      badges.push({ text: meta.resolution, cls: meta.resolution === "4K" ? "uhd" : "" });
    }
    if (meta.hdr) {
      const cls = isDv(m) ? "dv" : (meta.hdr === "SDR" ? "sdr" : "hdr");
      badges.push({ text: meta.hdr, cls });
    }
    if (meta.audio) {
      badges.push({ text: meta.audio, cls: "audio" });
    }
    if (meta.vcodec) {
      badges.push({ text: meta.vcodec, cls: "codec" });
    }
  }
  return badges.map((b) => `<span class="badge ${b.cls}">${escapeHtml(b.text)}</span>`).join("");
}

function renderFilters() {
  const activeMovies = allMovies.filter((m) => !m.archived);
  const archivedMovies = allMovies.filter((m) => m.archived);
  const watchedMovies = allMovies.filter((m) => m.progress && m.progress.lastPlayedAt);
  const counts = {
    all: activeMovies.length,
    uhd: activeMovies.filter((m) => m.meta && m.meta.resolution === "4K").length,
    dv: activeMovies.filter((m) => isDv(m)).length,
    hdr: activeMovies.filter((m) => isHdr(m)).length,
    hd: activeMovies.filter((m) => m.meta && m.meta.resolution === "1080p").length,
    history: watchedMovies.length,
    archived: archivedMovies.length,
  };

  const mainDefs = [
    { id: "all", label: "All", count: counts.all },
    { id: "uhd", label: "4K", count: counts.uhd },
    { id: "dv", label: "Dolby Vision", count: counts.dv },
    { id: "hdr", label: "HDR", count: counts.hdr },
    { id: "hd", label: "1080p", count: counts.hd },
  ].filter((d) => d.id === "all" || d.count > 0);

  const validIds = mainDefs.map((d) => d.id);
  if (counts.history > 0) validIds.push("history");
  if (counts.archived > 0) validIds.push("archived");
  if (!validIds.includes(activeFilter)) activeFilter = "all";

  const mainHtml = mainDefs.map((d) => `
    <button class="chip ${activeFilter === d.id ? "active" : ""}" type="button" data-filter="${d.id}">
      <span>${d.label}</span>
      <span class="chip-count">${d.count}</span>
    </button>
  `).join("");

  const secondaryParts = [];
  if (counts.history > 0) {
    secondaryParts.push(`
      <button class="chip ${activeFilter === "history" ? "active" : ""}" type="button" data-filter="history">
        ${ICONS.history}
        <span>History</span>
        <span class="chip-count">${counts.history}</span>
      </button>
    `);
  }
  if (counts.archived > 0) {
    secondaryParts.push(`
      <button class="chip ${activeFilter === "archived" ? "active" : ""}" type="button" data-filter="archived">
        ${ICONS.archive}
        <span>Archived</span>
        <span class="chip-count">${counts.archived}</span>
      </button>
    `);
  }
  const secondaryHtml = secondaryParts.length
    ? `<span class="chip-divider" aria-hidden="true"></span>${secondaryParts.join("")}`
    : "";

  $("filterPills").innerHTML = mainHtml + secondaryHtml;
}

function updateStatsBar(shownCount) {
  const inArchived = activeFilter === "archived";
  const inHistory = activeFilter === "history";
  const scopeMovies = inHistory
    ? allMovies.filter((m) => m.progress && m.progress.lastPlayedAt)
    : allMovies.filter((m) => (inArchived ? Boolean(m.archived) : !m.archived));
  const scopeBytes = scopeMovies.reduce((acc, m) => acc + (m.size || 0), 0);
  const parts = [];
  if (shownCount !== scopeMovies.length) {
    const suffix = inArchived ? " archived" : (inHistory ? " watched" : "");
    parts.push(`<span><strong>${shownCount}</strong> of ${scopeMovies.length}${suffix}</span>`);
  } else if (inArchived) {
    parts.push(`<span><strong>${scopeMovies.length}</strong> archived</span>`);
  } else if (inHistory) {
    parts.push(`<span><strong>${scopeMovies.length}</strong> watched</span>`);
  } else {
    parts.push(`<span><strong>${scopeMovies.length}</strong> ${scopeMovies.length === 1 ? "movie" : "movies"}</span>`);
  }
  parts.push(`<span><strong>${humanSize(scopeBytes)}</strong></span>`);
  if (driveSpace && driveSpace.free != null) {
    parts.push(`<span><strong>${humanSize(driveSpace.free)}</strong> free</span>`);
  }
  $("statsBar").innerHTML = parts.join(`<span class="sep">·</span>`);
}

function getFilteredMovies() {
  const q = $("searchInput").value.trim().toLowerCase();
  const sortBy = $("sortSelect").value;

  const filtered = allMovies.filter((m) => {
    if (activeFilter === "history") {
      if (!(m.progress && m.progress.lastPlayedAt)) return false;
    } else if (activeFilter === "archived") {
      if (!m.archived) return false;
    } else {
      if (m.archived) return false;
      if (activeFilter === "uhd" && !(m.meta && m.meta.resolution === "4K")) return false;
      if (activeFilter === "dv" && !isDv(m)) return false;
      if (activeFilter === "hdr" && !isHdr(m)) return false;
      if (activeFilter === "hd" && !(m.meta && m.meta.resolution === "1080p")) return false;
    }

    if (!q) return true;
    const { title, year } = m._parsed;
    const metaText = m.meta
      ? [m.meta.resolution, m.meta.hdr, m.meta.vcodec, m.meta.audio].filter(Boolean).join(" ").toLowerCase()
      : "";
    const hay = `${title} ${year || ""} ${m.path} ${metaText}`.toLowerCase();
    return q.split(/\s+/).every((tok) => hay.includes(tok));
  });

  filtered.sort((a, b) => {
    if (activeFilter === "history") {
      return ((b.progress && b.progress.lastPlayedAt) || "").localeCompare((a.progress && a.progress.lastPlayedAt) || "");
    }
    if (a.isVideo !== b.isVideo) return a.isVideo ? -1 : 1;
    if (sortBy === "recent") {
      return (b.modTime || "").localeCompare(a.modTime || "");
    }
    if (sortBy === "size") {
      return (b.size || 0) - (a.size || 0);
    }
    if (sortBy === "duration") {
      return ((b.meta && b.meta.duration) || 0) - ((a.meta && a.meta.duration) || 0);
    }
    return a._parsed.title.localeCompare(b._parsed.title, undefined, { sensitivity: "base", numeric: true });
  });

  return filtered;
}

function renderSkeleton() {
  if (viewMode === "grid") {
    $("movieList").innerHTML = Array.from({ length: 10 }, () => `
      <div class="movie-card" style="pointer-events:none;">
        <div class="card-poster is-loading"></div>
        <div class="skel" style="height:14px; width:78%; margin-top:2px;"></div>
        <div class="skel" style="height:11px; width:48%;"></div>
      </div>
    `).join("");
    return;
  }
  const widths = [34, 48, 28, 42, 36, 44];
  $("movieList").innerHTML = widths.map((w) => `
    <div class="skeleton-row">
      <div style="display:flex; align-items:center; gap:14px; flex:1;">
        <div class="skel" style="width:40px; height:60px; border-radius:6px; flex-shrink:0;"></div>
        <div style="flex:1; display:flex; flex-direction:column; gap:8px;">
          <div class="skel" style="height:15px; width:${w}%;"></div>
          <div style="display:flex; gap:6px;">
            <div class="skel" style="height:18px; width:34px;"></div>
            <div class="skel" style="height:18px; width:64px;"></div>
            <div class="skel" style="height:18px; width:90px;"></div>
          </div>
        </div>
      </div>
      <div style="display:flex; align-items:center; gap:12px;">
        <div class="skel" style="height:26px; width:56px;"></div>
        <div class="skel" style="height:31px; width:72px; border-radius:8px;"></div>
      </div>
    </div>
  `).join("");
}

function resolveDisplay(m) {
  const auto = parseTitle(m.name);
  const ov = m.override || null;
  if (!ov) return { title: auto.title, year: auto.year, isCustom: false, auto };
  const hasTitle = typeof ov.title === "string" && ov.title.trim().length > 0;
  const hasYear = typeof ov.year === "string";
  const title = hasTitle ? ov.title.trim() : auto.title;
  const year = hasYear ? (ov.year.trim() || null) : auto.year;
  return { title, year, isCustom: hasTitle || hasYear, auto };
}

function handlePosterError(imgEl) {
  const fallback = imgEl.nextElementSibling;
  imgEl.style.display = "none";
  if (fallback) fallback.style.display = "flex";
}

function renderCardPills(m) {
  const pills = [];
  if (m.missingOnDrive) {
    pills.push(`<span class="card-pill missing" title="Not found on Google Drive">Missing</span>`);
  }
  if (m.archived) {
    pills.push(`<span class="card-pill archived" title="Archived movie">Archived</span>`);
  }
  const meta = m.meta;
  if (!meta || meta.error) return pills.join("");
  if (meta.resolution) {
    pills.push(`<span class="card-pill ${meta.resolution === "4K" ? "uhd" : ""}">${escapeHtml(meta.resolution)}</span>`);
  }
  if (meta.hdr && meta.hdr !== "SDR") {
    const cls = isDv(m) ? "dv" : "hdr";
    pills.push(`<span class="card-pill ${cls}" title="${escapeHtml(meta.hdr)}">${escapeHtml(meta.hdr)}</span>`);
  }
  return pills.join("");
}

function summarizeUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^www\./, "");
    const segs = u.pathname.split("/").filter(Boolean);
    let tail = "";
    let detectedFile = "";
    if (segs.length) {
      let last = segs[segs.length - 1];
      try { last = decodeURIComponent(last); } catch {}
      tail = segs.length > 1 ? `/…/${last}` : `/${last}`;
      if (/\.(mkv|mp4|avi|mov|m4v|webm|ts|m2ts|wmv)$/i.test(last)) {
        detectedFile = last;
      }
    }
    const meta = u.search
      ? (rawUrl.length > 100 ? `signed · ${rawUrl.length} chars` : "query hidden")
      : (rawUrl.length > 70 ? `${rawUrl.length} chars` : "");
    return { host, tail, meta, detectedFile, label: `${host}${tail}` };
  } catch {
    return null;
  }
}

function setUrlChip(rawUrl) {
  const clean = (rawUrl || "").trim();
  const info = summarizeUrl(clean);
  if (!info || !/^https?:\/\//i.test(clean)) return false;

  pendingUrl = clean;
  $("urlInput").value = clean;
  $("urlChipHost").textContent = info.host;
  $("urlChipPath").textContent = info.tail || "/";
  $("urlChipMeta").textContent = info.meta;
  $("urlChipMeta").style.display = info.meta ? "" : "none";
  $("urlChipTitle").title = `${info.host}${info.tail || "/"} (${clean.length} characters)`;
  $("urlFieldBox").classList.add("has-chip");
  $("nameInput").placeholder = info.detectedFile ? `Auto: ${info.detectedFile}` : "Auto-detect from URL";
  return true;
}

function clearUrlChip(focusInput = true) {
  pendingUrl = "";
  $("urlInput").value = "";
  $("urlFieldBox").classList.remove("has-chip");
  $("nameInput").placeholder = "Auto-detect from URL";
  if (focusInput) $("urlInput").focus();
}

function revealRawUrl() {
  $("urlFieldBox").classList.remove("has-chip");
  $("urlInput").value = pendingUrl;
  $("urlInput").focus();
  $("urlInput").select();
}

function getActiveUrl() {
  return ($("urlFieldBox").classList.contains("has-chip") ? pendingUrl : $("urlInput").value).trim();
}

let movieContextMenu = null;
let movieContextTarget = null;

function closeMovieContextMenu(restoreFocus = false) {
  if (!movieContextMenu) return;
  movieContextMenu.remove();
  movieContextMenu = null;
  if (restoreFocus && movieContextTarget?.isConnected) movieContextTarget.focus({ preventScroll: true });
  if (!restoreFocus) {
    selectedIdx = -1;
    movieContextTarget?.classList.remove("selected");
  }
  movieContextTarget = null;
}

function openMovieDetails(movie) {
  document.querySelector(".movie-details-dialog")?.remove();
  const dialog = document.createElement("dialog");
  dialog.className = "movie-details-dialog";
  dialog.setAttribute("aria-labelledby", "movie-details-title");
  const url = `${streamBase}/${movie.path.split("/").map(encodeURIComponent).join("/")}`;
  dialog.innerHTML = `
    <div class="card-details-head"><h2 id="movie-details-title">${escapeHtml(movie.title || movie.path)}</h2><button type="button" aria-label="Close details" class="url-chip-btn">✕</button></div>
    <div class="movie-specs">${movie.meta && !movie.meta.error ? renderBadges(movie) : ""}</div>
    <div class="card-details-field"><span class="details-k">File</span><span class="details-v">${escapeHtml(movie.path)}</span></div>
    <div class="card-details-field"><span class="details-k">Size</span><span class="details-v">${escapeHtml(humanSize(movie.size))}</span></div>
    <div class="card-details-field"><span class="details-k">Added</span><span class="details-v">${escapeHtml(formatDate(movie.modTime))}</span></div>
    ${movie.progress?.lastPlayedAt ? `<div class="card-details-field"><span class="details-k">Watched</span><span class="details-v">${escapeHtml(formatDate(movie.progress.lastPlayedAt))}</span></div>` : ""}
    <div class="card-details-field"><span class="details-k">Stream / location</span><span class="details-v">${escapeHtml(url)}</span></div>`;
  dialog.querySelector("button").onclick = () => dialog.close();
  dialog.addEventListener("click", (event) => { if (event.target === dialog) { const r = dialog.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dialog.close(); } });
  dialog.addEventListener("close", () => dialog.remove());
  document.body.appendChild(dialog);
  dialog.showModal();
}

function runMovieAction(action, movie, btn = null) {
  if (action === "play") playMovie(movie, btn);
  else if (action === "copy") copyUrl(movie.path, btn);
  else if (action === "edit") openEditModal(movie);
  else if (action === "archive") toggleArchiveMovie(movie, btn);
  else if (action === "delete") openDeleteModal(movie);
  else if (action === "remove-cache") removeFromCache(movie, btn);
  else if (action === "details") {
    openMovieDetails(movie);
  }
}

function openMovieContextMenu(item, x, y) {
  closeMovieContextMenu();
  const idx = Number(item.dataset.idx);
  const movie = (window._renderedMovies || [])[idx];
  if (!movie) return;
  selectedIdx = idx;
  $("movieList").querySelectorAll(".movie-card, .movie-row").forEach((el) => {
    el.classList.toggle("selected", el === item);
  });
  movieContextTarget = item;
  const actions = [
    ["edit", ICONS.edit, "Edit movie"],
    ["copy", ICONS.copy, "Copy stream URL"],
    ["details", ICONS.info, "File details"],
    ["archive", movie.archived ? ICONS.unarchive : ICONS.archive, movie.archived ? "Restore from archive" : "Archive"],
    ["delete", ICONS.trash, "Delete from Google Drive"],
  ];
  if (movie.missingOnDrive) actions.push(["remove-cache", ICONS.trash, "Remove missing entry"]);
  const menu = document.createElement("div");
  menu.className = "movie-context-menu";
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", `Actions for ${movie._parsed.title}`);
  menu.innerHTML = actions.map(([action, icon, label]) => `
    <button type="button" role="menuitem" tabindex="-1" data-context-action="${action}" class="movie-menu-item ${action === "delete" || action === "remove-cache" ? "danger" : ""}">${icon}<span>${label}</span></button>
  `).join("");
  menu.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-context-action]");
    if (!btn) return;
    const action = btn.dataset.contextAction;
    closeMovieContextMenu(true);
    runMovieAction(action, movie);
  });
  menu.addEventListener("contextmenu", (e) => e.preventDefault());
  document.body.appendChild(menu);
  movieContextMenu = menu;
  const margin = 8;
  menu.style.left = `${Math.max(margin, Math.min(x, window.innerWidth - menu.offsetWidth - margin))}px`;
  menu.style.top = `${Math.max(margin, Math.min(y, window.innerHeight - menu.offsetHeight - margin))}px`;
  menu.querySelector("button").focus({ preventScroll: true });
}

$("movieList").addEventListener("contextmenu", (e) => {
  const item = e.target.closest(".movie-card[data-idx], .movie-row[data-idx]");
  if (!item) return;
  e.preventDefault();
  const rect = item.getBoundingClientRect();
  openMovieContextMenu(item, e.clientX || rect.left + 16, e.clientY || rect.top + 16);
});
document.addEventListener("pointerdown", (e) => {
  if (movieContextMenu && !movieContextMenu.contains(e.target)) closeMovieContextMenu();
});
document.addEventListener("focusin", (e) => {
  if (movieContextMenu && !movieContextMenu.contains(e.target)) closeMovieContextMenu();
});
window.addEventListener("blur", () => closeMovieContextMenu());
window.addEventListener("resize", () => closeMovieContextMenu());
document.addEventListener("scroll", (e) => {
  if (movieContextMenu && !movieContextMenu.contains(e.target)) closeMovieContextMenu();
}, true);
document.addEventListener("keydown", (e) => {
  if (!movieContextMenu) {
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      const item = e.target.closest(".movie-card[data-idx], .movie-row[data-idx]");
      if (item) {
        e.preventDefault();
        e.stopImmediatePropagation();
        const rect = item.getBoundingClientRect();
        openMovieContextMenu(item, rect.left + 16, rect.top + 16);
      }
    }
    return;
  }
  e.stopImmediatePropagation();
  if (e.key === "Escape" || e.key === "Tab") {
    if (e.key === "Escape") e.preventDefault();
    closeMovieContextMenu(true);
  } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
    e.preventDefault();
    const items = [...movieContextMenu.querySelectorAll("button")];
    const current = items.indexOf(document.activeElement);
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
      : (current + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next].focus();
  } else if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    document.activeElement.click();
  } else {
    e.preventDefault();
  }
}, true);

function renderMovies() {
  closeMovieContextMenu();
  const list = $("movieList");
  const filtered = getFilteredMovies();
  window._renderedMovies = filtered;
  updateStatsBar(filtered.length);

  if (selectedIdx >= filtered.length) selectedIdx = filtered.length - 1;

  if (!filtered.length) {
    const hasSearch = Boolean($("searchInput").value.trim());
    const isFiltered = hasSearch || activeFilter !== "all";
    const archivedCount = allMovies.filter((m) => m.archived).length;
    const allArchived = !isFiltered && allMovies.length > 0 && archivedCount === allMovies.length;
    const needsFirstSync = !isFiltered && !allArchived && !lastSyncedAt && !seededFromMeta;
    list.innerHTML = `
      <div class="empty">
        <div class="empty-icon">${allArchived ? ICONS.archive : ICONS.film}</div>
        <strong>${isFiltered ? "No matching movies" : (allArchived ? "All movies are archived" : (needsFirstSync ? "Local cache is empty" : "Your encrypted library is empty"))}</strong>
        <span>${isFiltered
          ? "Try clearing your search or switching filters."
          : (allArchived
            ? "Switch to Archived to view or restore them to your library."
            : (needsFirstSync
              ? "gwatch skips automatic Drive reads on startup. Sync once to build your local cache."
              : "Click Add URL above to stream a movie straight to Google Drive."))}</span>
        ${allArchived ? `<div style="margin-top:14px;"><button class="btn btn-primary" type="button" data-action="view-archived">View Archived (${archivedCount})</button></div>` : ""}
        ${needsFirstSync ? `<div style="margin-top:14px;"><button class="btn btn-primary" type="button" data-action="sync-now">Sync from Google Drive</button></div>` : ""}
      </div>`;
    return;
  }

  if (viewMode === "grid") {
    list.innerHTML = filtered.map((m, idx) => {
      const { title, year } = m._parsed;
      const dur = m.meta && m.meta.duration ? formatDuration(m.meta.duration) : "";
      const isExpanded = expandedPath === m.path;
      const isSelected = selectedIdx === idx;
      const streamUrl = `${streamBase}/${m.path.split("/").map(encodeURIComponent).join("/")}`;
      const playTitle = hasMpv ? "Play in mpv" : "Play";
      const watchedLabel = (activeFilter === "history" && m.progress && m.progress.lastPlayedAt)
        ? `Watched ${formatDate(m.progress.lastPlayedAt)}`
        : "";
      const subParts = watchedLabel ? [watchedLabel] : [year, dur].filter(Boolean);
      const watchedDetail = (m.progress && m.progress.lastPlayedAt)
        ? `${m.progress.playCount > 1 ? `${m.progress.playCount}× · ` : ""}${formatDate(m.progress.lastPlayedAt)}${m.progress.device ? ` (${m.progress.device})` : ""}`
        : "";
      const posterHtml = m.poster
        ? `<img src="${escapeHtml(m.poster)}" alt="${escapeHtml(title)}" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="handlePosterError(this)" />
           <div class="poster-fallback" style="display:none;">${ICONS.film}<span class="poster-fallback-title">${escapeHtml(title)}</span></div>`
        : (m.posterPending
          ? ""
          : `<div class="poster-fallback">${ICONS.film}<span class="poster-fallback-title">${escapeHtml(title)}</span></div>`);

      const detailsOverlay = isExpanded ? `
        <div class="card-details-overlay" data-no-select="1">
          <div class="card-details-head">
            <span style="overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${escapeHtml(title)}</span>
            <button class="url-chip-btn" type="button" data-action="details" data-idx="${idx}" title="Close details" aria-label="Close details">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
          </div>
          ${m.meta && !m.meta.error ? `<div class="movie-specs" style="margin-top:0;">${renderBadges(m)}</div>` : ""}
          <div class="card-details-field"><span class="details-k">File</span><span class="details-v">${escapeHtml(m.path)}</span></div>
          <div class="card-details-field"><span class="details-k">Added</span><span class="details-v">${escapeHtml(formatDate(m.modTime))}</span></div>
          ${watchedDetail ? `<div class="card-details-field"><span class="details-k">Watched</span><span class="details-v">${escapeHtml(watchedDetail)}</span></div>` : ""}
          <div class="card-details-field"><span class="details-k">Stream</span><span class="details-v">${escapeHtml(streamUrl)}</span></div>
        </div>` : "";

      return `
        <div class="movie-card ${isSelected ? "selected" : ""} ${isExpanded ? "expanded" : ""}" data-idx="${idx}" tabindex="0" aria-haspopup="menu">
          <div class="card-poster ${!m.poster && m.posterPending ? "is-loading" : ""}">
            ${posterHtml}
            <div class="card-badges">${renderCardPills(m)}</div>
            <div class="card-scrim">
              <button class="card-play-btn" type="button" data-action="play" data-idx="${idx}" title="${playTitle}" aria-label="${playTitle}">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>
              </button>
            </div>
            ${detailsOverlay}
          </div>
          <div class="card-meta">
            <div class="card-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
            <div class="card-sub">${escapeHtml(subParts.join(" · "))}</div>
          </div>
        </div>`;
    }).join("");
    return;
  }

  list.innerHTML = filtered.map((m, idx) => {
    const { title, year } = m._parsed;
    const yearHtml = year ? `<span class="movie-year">${escapeHtml(year)}</span>` : "";
    const folderName = m.path.includes("/") ? m.path.slice(0, m.path.lastIndexOf("/")) : "";
    const folderHtml = folderName ? `<span class="folder-tag" title="${escapeHtml(folderName)}">${ICONS.folder} ${escapeHtml(folderName)}</span>` : "";
    const badges = renderBadges(m);
    const dur = m.meta && m.meta.duration ? formatDuration(m.meta.duration) : "";
    const sizeText = humanSize(m.size);
    const isExpanded = expandedPath === m.path;
    const isSelected = selectedIdx === idx;
    const streamUrl = `${streamBase}/${m.path.split("/").map(encodeURIComponent).join("/")}`;
    const playTitle = hasMpv ? "Play in mpv" : "Play";
    const archiveTitle = m.archived ? "Restore from archive (A)" : "Archive movie (A)";
    const thumbHtml = m.poster
      ? `<img src="${escapeHtml(m.poster)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="handlePosterError(this)" />
         <div class="poster-fallback" style="display:none; padding:0;">${ICONS.film}</div>`
      : (m.posterPending ? "" : `${ICONS.film}`);

    return `
      <div class="movie-row ${isSelected ? "selected" : ""} ${isExpanded ? "expanded" : ""}" data-idx="${idx}">
        <div class="movie-row-main">
          <div class="movie-thumb ${!m.poster && m.posterPending ? "is-loading" : ""}">${thumbHtml}</div>
          <div class="movie-info">
            <div class="movie-title-line">
              <div class="movie-title" title="${escapeHtml(m.path)}">${escapeHtml(title)}</div>
              ${yearHtml}
              ${folderHtml}
            </div>
            <div class="movie-specs">
              ${badges}
              <span class="movie-inline-stats">${dur ? `${dur} · ` : ""}${sizeText}</span>
            </div>
          </div>
          <div class="movie-right">
            <div class="movie-numbers">
              <span class="movie-size">${sizeText}</span>
              ${dur ? `<span class="movie-dur">${dur}</span>` : ""}
            </div>
            <div class="movie-actions">
              <button class="btn btn-icon ${isExpanded ? "is-active" : ""}" type="button" data-action="details" data-idx="${idx}" title="File details" aria-label="File details" aria-expanded="${isExpanded}">
                ${ICONS.info}
              </button>
              <button class="btn btn-icon" type="button" data-action="edit" data-idx="${idx}" title="Edit title, poster & filename (E)" aria-label="Edit movie">
                ${ICONS.edit}
              </button>
              <button class="btn btn-icon" type="button" data-action="copy" data-idx="${idx}" title="Copy stream URL" aria-label="Copy stream URL">
                ${ICONS.copy}
              </button>
              <button class="btn btn-icon ${m.archived ? "is-active" : ""}" type="button" data-action="archive" data-idx="${idx}" title="${archiveTitle}" aria-label="${archiveTitle}">
                ${m.archived ? ICONS.unarchive : ICONS.archive}
              </button>
              <button class="btn btn-icon btn-icon-danger" type="button" data-action="delete" data-idx="${idx}" title="Delete from Google Drive" aria-label="Delete movie">
                ${ICONS.trash}
              </button>
              ${m.missingOnDrive ? `<button class="btn-stop" type="button" data-action="remove-cache" data-idx="${idx}" title="Remove missing entry from local cache">Remove</button>` : ""}
              <button class="btn btn-play" type="button" data-action="play" data-idx="${idx}" title="${playTitle}">
                ${ICONS.play}
                <span>Play</span>
              </button>
            </div>
          </div>
        </div>
        <div class="movie-details">
          <div class="details-box">
            <span class="details-k">File</span>
            <span class="details-v">${escapeHtml(m.path)}</span>
            <span class="details-k">Added</span>
            <span class="details-v">${escapeHtml(formatDate(m.modTime))}</span>
            ${(m.progress && m.progress.lastPlayedAt) ? `<span class="details-k">Watched</span><span class="details-v">${escapeHtml(`${m.progress.playCount > 1 ? `${m.progress.playCount}× · ` : ""}${formatDate(m.progress.lastPlayedAt)}${m.progress.device ? ` (${m.progress.device})` : ""}`)}</span>` : ""}
            <span class="details-k">Stream</span>
            <span class="details-v">${escapeHtml(streamUrl)}</span>
          </div>
        </div>
      </div>`;
  }).join("");
}

function setAddDrawer(open) {
  const drawer = $("addDrawer");
  drawer.classList.toggle("open", open);
  drawer.setAttribute("aria-hidden", String(!open));
  $("toggleAddBtn").classList.toggle("is-active", open);
  if (open && !$("urlFieldBox").classList.contains("has-chip")) {
    setTimeout(() => $("urlInput").focus(), 60);
  }
}

function updateEditModalHints() {
  if (!editingMovie) return;
  const rawVal = $("editRawInput").value.trim();
  const auto = parseTitle(rawVal || editingMovie.name);
  const rawChanged = Boolean(rawVal && rawVal !== editingMovie.name);
  $("editRenameNotice").classList.toggle("visible", rawChanged);

  if (!editDisplayTouched) {
    $("editTitleInput").value = auto.title;
    $("editYearInput").value = auto.year || "";
  }

  const titleVal = $("editTitleInput").value.trim();
  const yearVal = $("editYearInput").value.trim();
  const isCustom = editDisplayTouched && (titleVal !== auto.title || yearVal !== (auto.year || ""));
  $("resetDisplayBtn").style.display = isCustom ? "" : "none";
  $("editDisplayHint").textContent = isCustom
    ? `Custom display override active (auto: ${auto.title}${auto.year ? " " + auto.year : ""})`
    : "Auto-parsed from filename. Edit to customize how it appears in gwatch.";
}

function renderEditPosterPreview(url) {
  const box = $("editPosterPreview");
  const clean = (url || "").trim();
  if (clean && /^https?:\/\//i.test(clean)) {
    box.innerHTML = `<img src="${escapeHtml(clean)}" alt="Poster preview" referrerpolicy="no-referrer" onerror="this.parentElement.innerHTML = ICONS.film" />`;
  } else {
    box.innerHTML = ICONS.film;
  }
}

function updateEditPosterHints() {
  if (!editingMovie) return;
  const customVal = $("editPosterInput").value.trim();
  const hasCustom = editPosterTouched && Boolean(customVal);
  $("resetPosterBtn").style.display = hasCustom ? "" : "none";
  $("editPosterHint").textContent = hasCustom
    ? "Custom poster override active."
    : "Automatically matched from title & year. Search or paste any URL to override.";
  renderEditPosterPreview(hasCustom ? customVal : (editingMovie.poster || ""));

  // Sync active highlight in poster picker if open
  $("posterPickerGrid").querySelectorAll(".poster-choice").forEach((el) => {
    el.classList.toggle("active", Boolean(customVal) && el.dataset.url === customVal);
  });
}

async function searchPostersForModal() {
  const title = $("editTitleInput").value.trim() || (editingMovie ? editingMovie._parsed.title : "");
  const year = $("editYearInput").value.trim();
  if (!title) {
    showToast("Enter a movie title first", "err");
    return;
  }
  const picker = $("posterPicker");
  const grid = $("posterPickerGrid");
  const btn = $("findPostersBtn");
  picker.classList.add("open");
  grid.innerHTML = `<div class="poster-picker-status" style="grid-column:1/-1;">Searching IMDb &amp; iTunes…</div>`;
  btn.disabled = true;
  try {
    const qs = new URLSearchParams({ q: title, year });
    const res = await fetch(`/api/posters/search?${qs.toString()}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Poster search failed");
    const items = data.results || [];
    if (!items.length) {
      grid.innerHTML = `<div class="poster-picker-status" style="grid-column:1/-1;">No posters found for "${escapeHtml(title)}". Try tweaking the title or pasting an image URL.</div>`;
      return;
    }
    const currentUrl = $("editPosterInput").value.trim();
    grid.innerHTML = items.map((item) => {
      const label = [item.title, item.year].filter(Boolean).join(" · ");
      const isAct = currentUrl && currentUrl === item.posterUrl;
      return `
        <button class="poster-choice ${isAct ? "active" : ""}" type="button" data-url="${escapeHtml(item.posterUrl)}" title="${escapeHtml(label)} (${escapeHtml(item.source || "")})">
          <img src="${escapeHtml(item.posterUrl)}" alt="${escapeHtml(item.title || "")}" loading="lazy" referrerpolicy="no-referrer" />
          <div class="poster-choice-meta">${escapeHtml(item.year || item.source || "")} ${escapeHtml(item.title || "")}</div>
        </button>`;
    }).join("");
  } catch (err) {
    grid.innerHTML = `<div class="poster-picker-status" style="grid-column:1/-1;">${escapeHtml(err.message)}</div>`;
  } finally {
    btn.disabled = false;
  }
}

function openEditModal(movie) {
  editingMovie = movie;
  const display = resolveDisplay(movie);
  editDisplayTouched = display.isCustom;
  const ovPoster = (movie.override && typeof movie.override.poster === "string") ? movie.override.poster.trim() : "";
  editPosterTouched = Boolean(ovPoster);

  const folder = movie.path.includes("/") ? movie.path.slice(0, movie.path.lastIndexOf("/") + 1) : "";
  $("editFolderPrefix").textContent = folder;
  $("editRawInput").value = movie.name;
  $("editTitleInput").value = display.title;
  $("editYearInput").value = display.year || "";
  $("editPosterInput").value = ovPoster;
  $("posterPicker").classList.remove("open");
  $("posterPickerGrid").innerHTML = "";
  updateEditModalHints();
  updateEditPosterHints();

  const backdrop = $("editModalBackdrop");
  backdrop.classList.add("open");
  backdrop.setAttribute("aria-hidden", "false");
  setTimeout(() => {
    $("editTitleInput").focus();
    $("editTitleInput").select();
  }, 40);
}

function closeEditModal() {
  editingMovie = null;
  const backdrop = $("editModalBackdrop");
  backdrop.classList.remove("open");
  backdrop.setAttribute("aria-hidden", "true");
}

async function saveEditModal() {
  if (!editingMovie) return;
  const newName = $("editRawInput").value.trim();
  if (!newName) {
    showToast("Raw filename cannot be empty", "err");
    $("editRawInput").focus();
    return;
  }
  if (newName.includes("/") || newName.includes("\\") || newName === "." || newName === "..") {
    showToast("Filename cannot contain slashes", "err");
    $("editRawInput").focus();
    return;
  }

  const posterVal = $("editPosterInput").value.trim();
  if (editPosterTouched && posterVal && !/^https?:\/\//i.test(posterVal)) {
    showToast("Poster URL must start with http:// or https://", "err");
    $("editPosterInput").focus();
    return;
  }

  const auto = parseTitle(newName);
  const titleVal = $("editTitleInput").value.trim();
  const yearVal = $("editYearInput").value.trim();
  const rawChanged = newName !== editingMovie.name;
  const shouldClearDisplay = !editDisplayTouched || (titleVal === auto.title && yearVal === (auto.year || ""));
  const shouldClearPoster = !editPosterTouched || !posterVal;

  const payload = {
    path: editingMovie.path,
    newName: rawChanged ? newName : "",
    clearDisplay: shouldClearDisplay,
    displayTitle: shouldClearDisplay ? "" : (titleVal || auto.title),
    displayYear: shouldClearDisplay ? "" : yearVal,
    clearPoster: shouldClearPoster,
    posterUrl: shouldClearPoster ? "" : posterVal,
  };

  const saveBtn = $("saveEditBtn");
  const prevText = saveBtn.textContent;
  saveBtn.disabled = true;
  saveBtn.textContent = rawChanged ? "Renaming on Drive…" : "Saving…";

  try {
    const res = await fetch("/api/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to save changes");

    // Update local movie record immediately so UI stays snappy
    const oldPath = editingMovie.path;
    editingMovie.path = data.path;
    editingMovie.name = data.name;
    editingMovie.override = data.override || null;
    editingMovie.archived = Boolean(editingMovie.override && editingMovie.override.archived);
    editingMovie.posterKey = data.posterKey || editingMovie.posterKey;
    editingMovie.poster = data.poster || null;
    editingMovie.posterPending = Boolean(data.posterPending);
    editingMovie._parsed = resolveDisplay(editingMovie);
    if (expandedPath === oldPath) expandedPath = data.path;

    closeEditModal();
    renderMovies();
    if (data.posterPending) {
      setTimeout(pollPosters, 1000);
    }
    showToast(rawChanged ? "Renamed on Google Drive" : "Movie updated", "ok");
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = prevText;
  }
}

async function pollPosters() {
  clearTimeout(window._posterPollTimer);
  try {
    const res = await fetch("/api/posters");
    const data = await res.json();
    const cache = data.posters || {};
    let changed = false;
    for (const m of allMovies) {
      const hasCustom = m.override && typeof m.override.poster === "string" && m.override.poster.trim();
      if (hasCustom) continue;
      const entry = cache[m.posterKey];
      if (entry) {
        const nextUrl = entry.posterUrl || null;
        if (m.poster !== nextUrl || m.posterPending) {
          m.poster = nextUrl;
          m.posterPending = false;
          changed = true;
        }
      }
    }
    if (changed) {
      renderMovies();
    }
    if (data.pending > 0) {
      window._posterPollTimer = setTimeout(pollPosters, 1200);
    }
  } catch {}
}

async function pollMeta() {
  try {
    const res = await fetch("/api/meta");
    const data = await res.json();
    const cache = data.meta || {};
    let changed = false;
    for (const m of allMovies) {
      if (cache[m.cacheKey] && !m.meta) {
        m.meta = cache[m.cacheKey];
        m.probing = false;
        changed = true;
      }
    }
    if (changed) {
      renderFilters();
      renderMovies();
    }
    if (data.pending > 0) {
      setTimeout(pollMeta, 1500);
    }
  } catch {}
}

function updateEndpointFooter() {
  const streamText = streamRunning ? streamBase.replace(/^https?:\/\//, "") : "stream on-demand";
  const parts = [streamText, hasMpv ? "mpv ready" : "mpv not found"];
  if (syncInfo && syncInfo.enabled) {
    parts.push(syncInfo.connected ? "cloud synced" : "cloud sync");
  }
  parts.push("0 GB disk");
  $("endpointInfo").textContent = parts.join(" · ");
}

async function pullCloudSync(silent = true) {
  if (!syncInfo || !syncInfo.enabled) return;
  lastCloudPullMs = Date.now();
  try {
    const res = await fetch("/api/sync", { method: "POST" });
    const data = await res.json();
    if (data && data.sync) {
      syncInfo = data.sync;
      updateEndpointFooter();
    }
    if (res.ok && data.ok) {
      await loadLibrary(false, false);
    }
  } catch {}
}

async function loadLibrary(refresh = false, triggerCloudPull = true) {
  const refreshBtn = $("refreshBtn");
  refreshBtn.classList.add("spin");
  refreshBtn.disabled = true;
  if (!allMovies.length) renderSkeleton();

  try {
    const url = refresh ? "/api/library?refresh=1" : "/api/library";
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to load library");

    allMovies = (data.files || []).map((m) => ({
      ...m,
      archived: Boolean(m.archived || (m.override && m.override.archived)),
      _parsed: resolveDisplay(m),
    }));
    totalBytes = data.totalBytes || 0;
    streamBase = data.streamBase || "";
    streamRunning = Boolean(data.streamRunning);
    lastSyncedAt = data.syncedAt || null;
    seededFromMeta = Boolean(data.seededFromMeta);
    hasMpv = data.hasMpv;
    if (data.sync) syncInfo = data.sync;
    if (data.space && data.space.free != null) {
      driveSpace = data.space;
    }

    const remoteText = data.remote || "movies-crypt:";
    const syncSuffix = lastSyncedAt ? ` · cached` : (seededFromMeta ? ` · local cache` : ` · not synced`);
    $("remoteLabel").textContent = `${remoteText}${syncSuffix}`;
    const syncNote = lastSyncedAt
      ? `Last synced: ${formatDate(lastSyncedAt)}`
      : (seededFromMeta ? "Seeded from local metadata cache — click Sync Drive to refresh" : "Not synced yet");
    const cloudNote = syncInfo && syncInfo.enabled
      ? ` • Cloud Sync: ${syncInfo.connected ? "connected" : "connecting"} (${syncInfo.host})`
      : "";
    $("remoteBadge").title = `${remoteText} • ${syncNote}${cloudNote} • Zero Drive reads until Play or Sync`;
    updateEndpointFooter();

    renderFilters();
    renderMovies();

    if (data.pendingProbes > 0) {
      setTimeout(pollMeta, 1200);
    }
    if (data.pendingPosters > 0) {
      setTimeout(pollPosters, 900);
    }
    if (refresh) {
      showToast(`Synced ${allMovies.length} ${allMovies.length === 1 ? "file" : "files"} from Google Drive`, "ok");
    } else if (triggerCloudPull && syncInfo && syncInfo.enabled && (Date.now() - lastCloudPullMs) > 20000) {
      pullCloudSync(true);
    }
  } catch (err) {
    $("statsBar").textContent = "Failed to load";
    $("movieList").innerHTML = `
      <div class="empty">
        <div class="empty-icon">${ICONS.film}</div>
        <strong>Couldn't load library</strong>
        <span>${escapeHtml(err.message)}</span>
      </div>`;
  } finally {
    refreshBtn.classList.remove("spin");
    refreshBtn.disabled = false;
  }
}

async function removeFromCache(movie, btnEl) {
  if (!movie) return;
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await fetch("/api/cache/remove", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: movie.path }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to remove from cache");
    allMovies = allMovies.filter((m) => m.path !== movie.path);
    totalBytes = allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
    renderFilters();
    renderMovies();
    showToast("Removed from local cache", "ok");
  } catch (err) {
    showToast(err.message, "err");
    if (btnEl) btnEl.disabled = false;
  }
}

async function toggleArchiveMovie(movie, btnEl) {
  if (!movie) return;
  const nextArchived = !Boolean(movie.archived);
  const label = movie._parsed ? movie._parsed.title : movie.name;
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await fetch("/api/archive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: movie.path, archived: nextArchived }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to update archive state");
    movie.archived = Boolean(data.archived);
    movie.override = data.override || null;
    if (expandedPath === movie.path) expandedPath = null;
    renderFilters();
    renderMovies();
    showToast(nextArchived ? `Archived "${label}"` : `Restored "${label}" to library`, "ok");
  } catch (err) {
    showToast(err.message, "err");
    if (btnEl) btnEl.disabled = false;
  }
}

let pendingDeleteMovie = null;
let deleteInFlight = false;

function updateDeleteModalUI() {
  const permanent = $("deletePermanentCheck").checked;
  $("deleteModalHint").textContent = permanent
    ? "Warning: Permanently deletes the encrypted file from Google Drive immediately. This cannot be undone."
    : "By default, this moves the encrypted file to Google Drive Trash (recoverable for 30 days) and removes it from gwatch.";
  if (!deleteInFlight) {
    $("confirmDeleteBtn").textContent = permanent ? "Delete permanently" : "Delete movie";
  }
}

function openDeleteModal(movie) {
  if (!movie) return;
  pendingDeleteMovie = movie;
  const display = movie._parsed || resolveDisplay(movie);
  const titleLabel = display.year ? `${display.title} (${display.year})` : display.title;
  const metaParts = [humanSize(movie.size)];
  if (movie.meta && !movie.meta.error) {
    if (movie.meta.resolution) metaParts.push(movie.meta.resolution);
    if (movie.meta.hdr && movie.meta.hdr !== "SDR") metaParts.push(movie.meta.hdr);
    if (movie.meta.duration) metaParts.push(formatDuration(movie.meta.duration));
  }
  if (movie.archived) metaParts.push("Archived");

  $("deleteTargetName").textContent = titleLabel;
  $("deleteTargetPath").textContent = movie.path;
  $("deleteTargetPath").style.display = movie.path !== titleLabel ? "" : "none";
  $("deleteTargetMeta").textContent = metaParts.filter(Boolean).join(" · ");
  $("deletePermanentCheck").checked = false;
  $("deletePermanentCheck").disabled = false;
  updateDeleteModalUI();

  const backdrop = $("deleteModalBackdrop");
  backdrop.classList.add("open");
  backdrop.setAttribute("aria-hidden", "false");
  setTimeout(() => $("cancelDeleteBtn").focus(), 40);
}

function closeDeleteModal(force = false) {
  if (deleteInFlight && !force) return;
  pendingDeleteMovie = null;
  const backdrop = $("deleteModalBackdrop");
  backdrop.classList.remove("open");
  backdrop.setAttribute("aria-hidden", "true");
}

async function confirmDeleteMovie() {
  if (!pendingDeleteMovie || deleteInFlight) return;
  const target = pendingDeleteMovie;
  const permanent = $("deletePermanentCheck").checked;
  const label = target._parsed ? target._parsed.title : target.name;
  const confirmBtn = $("confirmDeleteBtn");
  const cancelBtn = $("cancelDeleteBtn");
  const closeBtn = $("closeDeleteModalBtn");
  const permCheck = $("deletePermanentCheck");

  deleteInFlight = true;
  confirmBtn.disabled = true;
  cancelBtn.disabled = true;
  closeBtn.disabled = true;
  permCheck.disabled = true;
  confirmBtn.textContent = permanent ? "Deleting permanently…" : "Deleting…";

  try {
    const res = await fetch("/api/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: target.path, permanent }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to delete movie");

    allMovies = allMovies.filter((m) => m.path !== target.path);
    totalBytes = allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
    if (expandedPath === target.path) expandedPath = null;
    closeDeleteModal(true);
    renderFilters();
    renderMovies();
    if (data.alreadyMissing) {
      showToast(`Removed "${label}" (was already missing on Drive)`, "ok");
    } else if (permanent) {
      showToast(`Permanently deleted "${label}"`, "ok");
    } else {
      showToast(`Moved "${label}" to Google Drive Trash`, "ok");
    }
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    deleteInFlight = false;
    confirmBtn.disabled = false;
    cancelBtn.disabled = false;
    closeBtn.disabled = false;
    permCheck.disabled = false;
    updateDeleteModalUI();
  }
}

async function playMovie(movie, btnEl) {
  const label = movie._parsed ? movie._parsed.title : movie.name;
  if (btnEl) btnEl.classList.add("launching");
  showToast(`Checking Drive & launching ${hasMpv ? "mpv" : "player"} for ${label}…`, "info");
  try {
    const res = await fetch("/api/play", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: movie.path }),
    });
    const data = await res.json();
    if (!res.ok) {
      if (res.status === 404 && data.missing) {
        movie.missingOnDrive = true;
        renderMovies();
      }
      throw new Error(data.error || "Failed to launch mpv");
    }
    movie.missingOnDrive = false;
    if (data.streamBase) streamBase = data.streamBase;
    streamRunning = true;
    updateEndpointFooter();
    if (data.file) {
      movie.size = data.file.size;
      movie.modTime = data.file.modTime;
      movie.cacheKey = data.file.cacheKey;
      movie.meta = data.file.meta || movie.meta;
      movie.progress = data.file.progress || movie.progress;
      movie.probing = Boolean(data.probing);
      totalBytes = allMovies.reduce((acc, m) => acc + (m.size || 0), 0);
      renderFilters();
      renderMovies();
    }
    if (data.probing) {
      setTimeout(pollMeta, 1500);
    }
    showToast(`Playing ${label}`, "ok");
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    if (btnEl) setTimeout(() => btnEl.classList.remove("launching"), 600);
  }
}

async function copyUrl(path, btnEl) {
  let url = "";
  try {
    const ensureRes = await fetch("/api/stream/ensure", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path }),
    });
    const ensureData = await ensureRes.json();
    if (!ensureRes.ok) throw new Error(ensureData.error || "Failed to start local stream");
    if (ensureData.streamBase) streamBase = ensureData.streamBase;
    if (ensureData.url) url = ensureData.url;
    streamRunning = true;
    updateEndpointFooter();
  } catch (err) {
    showToast(err.message, "err");
    return;
  }

  if (!url) {
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    url = `${streamBase}/${encoded}`;
  }
  try {
    await navigator.clipboard.writeText(url);
    showToast("Stream URL copied", "ok");
    if (btnEl) {
      btnEl.innerHTML = ICONS.check;
      btnEl.classList.add("copied");
      setTimeout(() => {
        btnEl.innerHTML = ICONS.copy;
        btnEl.classList.remove("copied");
      }, 1400);
    }
  } catch {
    prompt("Copy stream URL:", url);
  }
}

let lastDoneJobs = 0;
let lastExtPids = new Set();
let liveBarPrimaryJob = null;

function formatSpeed(bps) {
  if (bps == null || !Number.isFinite(bps) || bps <= 0) return "";
  return `${humanSize(bps)}/s`;
}

function formatTimeShort(sec) {
  if (sec == null || !Number.isFinite(sec) || sec < 0) return "";
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

const transferPosterCache = new Map();
function renderTransferThumbnail(job) {
  const raw = job.filename || (job.localPath || "").split(/[\\/]/).pop() || "";
  const parsed = parseTitle(raw);
  const movie = allMovies.find(m => m.name === raw);
  const key = `${parsed.title}|${parsed.year || ""}`;
  const poster = movie?.poster || transferPosterCache.get(key);
  if (!poster && parsed.title && !transferPosterCache.has(key)) {
    transferPosterCache.set(key, "");
    (async () => {
      try {
        const data = await (await fetch(`/api/posters/search?${new URLSearchParams({q: parsed.title, year: parsed.year || ""})}`)).json();
        const result = (data?.results || [])[0];
        transferPosterCache.set(key, result?.posterUrl || result?.url || "");
      } catch { /* Keep the placeholder when artwork is unavailable. */ }
    })();
  }
  return `<div class="transfer-thumbnail">${poster ? `<img src="${escapeHtml(poster)}" alt="" referrerpolicy="no-referrer">` : ""}</div>`;
}

function renderJobBody(j) {
  const st = j.stats;
  if (j.status === "running" && st) {
    const exact = Boolean(st.exact);
    const tilde = exact ? "" : "~";
    const hasPct = st.percentage != null;
    const barHtml = hasPct
      ? `<div class="job-progress-track"><div class="job-progress-fill" style="width:${Math.min(100, Math.max(0, st.percentage))}%"></div></div>`
      : `<div class="job-progress-track"><div class="job-progress-fill indeterminate"></div></div>`;

    const leftParts = [];
    if (hasPct) {
      leftParts.push(`<span class="job-pct">${st.percentage.toFixed(1)}%</span>`);
    }
    if (st.bytes != null && st.totalBytes) {
      leftParts.push(`<span>${humanSize(st.bytes)} <span class="job-muted">/ ${humanSize(st.totalBytes)}</span></span>`);
    } else if (st.bytes != null && st.bytes > 0) {
      leftParts.push(`<span>${tilde}${humanSize(st.bytes)} <span class="job-muted">streamed</span></span>`);
    }

    const rightParts = [];
    if (st.speed != null && st.speed > 0) {
      rightParts.push(`<span class="job-speed">${tilde}${formatSpeed(st.speed)}</span>`);
    } else if (!exact) {
      rightParts.push(`<span class="job-muted">Measuring speed…</span>`);
    }
    if (st.eta != null) {
      rightParts.push(`<span><span class="job-muted">ETA</span> ${formatTimeShort(st.eta)}</span>`);
    }
    if (st.elapsed != null) {
      rightParts.push(`<span class="job-muted">${formatTimeShort(st.elapsed)} elapsed</span>`);
    }

    const subNote = !exact
      ? `<div class="job-subnote">PID ${j.pid} · started without --rc (new gmovie or Add URL transfers show exact % &amp; ETA)</div>`
      : (j.external ? `<div class="job-subnote">PID ${j.pid} · live rclone telemetry</div>` : "");

    return `
      ${barHtml}
      <div class="job-metrics">
        <div class="job-metrics-group">${leftParts.join('<span class="sep">·</span>')}</div>
        <div class="job-metrics-group">${rightParts.join('<span class="sep">·</span>')}</div>
      </div>
      ${subNote}`;
  }
  if (j.status === "running" && j.external && !st) {
    return `
      <div class="job-progress-track"><div class="job-progress-fill indeterminate"></div></div>
      <div class="job-metrics">
        <div class="job-metrics-group"><span>${escapeHtml(j.log || "")}</span></div>
      </div>
      <div class="job-subnote">Started without --rc — transfers launched via gmovie, gupload, or Add URL show exact speed, % &amp; ETA</div>`;
  }
  return `<pre class="job-log">${escapeHtml(j.log || (j.status === "queued" ? "Waiting in queue..." : "Starting transfer..."))}</pre>`;
}

let transfersExpanded = false;

function setTransfersExpanded(expanded) {
  transfersExpanded = Boolean(expanded);
  const box = $("transfersBox");
  box.classList.toggle("expanded", transfersExpanded);
  $("liveBarToggleBtn").textContent = transfersExpanded ? "Hide" : "Details";
  $("liveBarToggleBtn").classList.toggle("is-active", transfersExpanded);
  const showQuickStop = !transfersExpanded && Boolean(liveBarPrimaryJob);
  $("liveBarStopBtn").style.display = showQuickStop ? "" : "none";
}

function updateLiveBar(allEntries, activeEntries) {
  const box = $("transfersBox");
  if (!allEntries.length) {
    box.classList.remove("visible", "expanded");
    transfersExpanded = false;
    liveBarPrimaryJob = null;
    return;
  }

  const primary = activeEntries.find((j) => j.status === "running") || activeEntries[0] || allEntries[0];
  const isActive = primary.status === "running" || primary.status === "queued";
  liveBarPrimaryJob = isActive ? primary : null;

  const info = !primary.filename && primary.url ? summarizeUrl(primary.url) : null;
  const label = primary.filename || (info ? info.label : primary.url);

  const subParts = [];
  const st = primary.stats;
  if (isActive && st) {
    const tilde = st.exact ? "" : "~";
    if (st.percentage != null) subParts.push(`${st.percentage.toFixed(0)}%`);
    else if (st.bytes > 0) subParts.push(`${tilde}${humanSize(st.bytes)}`);
    if (st.speed > 0) subParts.push(`${tilde}${formatSpeed(st.speed)}`);
    if (st.eta != null) subParts.push(`ETA ${formatTimeShort(st.eta)}`);
    else if (st.elapsed != null) subParts.push(formatTimeShort(st.elapsed));
  } else {
    subParts.push(primary.external ? `PID ${primary.pid}` : primary.status);
  }
  if (allEntries.length > 1) subParts.push(`+${allEntries.length - 1} more`);

  $("liveBarDot").classList.toggle("idle", !isActive);
  $("liveBarExtPill").style.display = primary.external ? "" : "none";
  $("liveBarTitle").textContent = label;
  $("liveBarTitle").title = primary.log || label;
  $("liveBarSub").textContent = subParts.join(" · ");
  box.classList.add("visible");
  setTransfersExpanded(transfersExpanded);
}

let pendingStopJob = null;

function openStopConfirm(job) {
  if (!job) return;
  pendingStopJob = job;
  const info = !job.filename && job.url ? summarizeUrl(job.url) : null;
  const label = job.filename || (info ? info.label : job.url) || job.id;
  const isQueued = job.status === "queued";

  const metaParts = [];
  if (job.external) metaParts.push(`External CLI · PID ${job.pid}`);
  const st = job.stats;
  if (st) {
    if (st.percentage != null) metaParts.push(`${st.percentage.toFixed(1)}%`);
    if (st.bytes != null && st.totalBytes) metaParts.push(`${humanSize(st.bytes)} / ${humanSize(st.totalBytes)}`);
    if (st.speed > 0) metaParts.push(formatSpeed(st.speed));
    if (st.eta != null) metaParts.push(`ETA ${formatTimeShort(st.eta)}`);
  } else if (job.log) {
    metaParts.push(job.log);
  }

  $("stopModalHeading").textContent = isQueued ? "Cancel queued transfer?" : "Stop active transfer?";
  $("stopTargetName").textContent = label;
  $("stopTargetMeta").textContent = metaParts.join(" · ");
  $("stopTargetMeta").style.display = metaParts.length ? "" : "none";
  $("stopModalHint").textContent = isQueued
    ? "This will remove the transfer from the queue before it starts."
    : "This will terminate the rclone process immediately and discard upload progress so far.";
  $("confirmStopBtn").textContent = isQueued ? "Remove from queue" : "Stop transfer";
  $("cancelStopBtn").textContent = isQueued ? "Keep queued" : "Keep running";

  const backdrop = $("stopModalBackdrop");
  backdrop.classList.add("open");
  backdrop.setAttribute("aria-hidden", "false");
  setTimeout(() => $("cancelStopBtn").focus(), 40);
}

function closeStopConfirm() {
  pendingStopJob = null;
  const backdrop = $("stopModalBackdrop");
  backdrop.classList.remove("open");
  backdrop.setAttribute("aria-hidden", "true");
}

async function cancelTransferJob(jobId, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await fetch("/api/jobs/cancel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to stop transfer");
    showToast("Transfer stopped", "info");
    pollJobs();
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

async function pollJobs() {
  clearTimeout(window._jobsPollTimer);
  try {
    const res = await fetch("/api/jobs");
    const jobs = await res.json();
    const entries = Object.values(jobs).reverse();
    const activeEntries = entries.filter((j) => j.status === "running" || j.status === "queued");
    const activeCount = activeEntries.length;
    const doneCount = entries.filter((j) => j.status === "done").length;

    const currentExtPids = new Set(entries.filter((j) => j.external).map((j) => j.pid));
    let extFinished = false;
    for (const pid of lastExtPids) {
      if (!currentExtPids.has(pid)) {
        extFinished = true;
        break;
      }
    }
    lastExtPids = currentExtPids;

    window._allJobsById = jobs;
    window._activeJobs = activeEntries;
    updateLiveBar(entries, activeEntries);

    if (doneCount > lastDoneJobs) {
      loadLibrary(false);
    } else if (extFinished) {
      showToast("CLI transfer finished — click Sync Drive to update library", "info");
    }
    lastDoneJobs = doneCount;

    if (!entries.length) {
      $("jobsList").innerHTML = "";
    } else {
      $("jobsList").innerHTML = entries.map((j) => {
        const info = !j.filename && j.url ? summarizeUrl(j.url) : null;
        const jobLabel = j.filename || (info ? info.label : j.url);
        const isActive = j.status === "running" || j.status === "queued";
        const extBadge = j.external ? `<span class="job-ext-pill" title="Detected running outside gwatch">CLI</span>` : "";
        const actionBtn = isActive
          ? `<button class="btn-stop transfer-stop" type="button" aria-label="${j.status === "running" ? "Stop transfer" : "Remove from queue"}" data-job-action="cancel" data-job-id="${escapeHtml(j.id)}" title="${j.status === "running" ? "Stop transfer" : "Remove from queue"}">
               <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
             </button>`
          : `<button class="url-chip-btn" type="button" data-job-action="dismiss" data-job-id="${escapeHtml(j.id)}" title="Dismiss" aria-label="Dismiss">
               <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
             </button>`;
        return `
        <div class="job-item has-transfer-thumbnail">
          ${renderTransferThumbnail(j)}
          <div class="job-head">
            <div style="display:flex; align-items:center; gap:7px; min-width:0; flex:1;">
              ${extBadge}
              <strong title="${escapeHtml(j.filename || j.url)}">${escapeHtml(jobLabel)}</strong>
            </div>
            <div class="job-head-right">
              <span class="job-status ${escapeHtml(j.status)}">${j.status === "running" ? 'Uploading<span class="upload-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>' : escapeHtml(j.status)}</span>
              ${actionBtn}
            </div>
          </div>
          ${renderJobBody(j)}
        </div>`;
      }).join("");
    }

    const delay = activeCount > 0 ? 2500 : 6000;
    if (!isQuitting && document.visibilityState !== "hidden") {
      window._jobsPollTimer = setTimeout(pollJobs, delay);
    }
  } catch {
    if (!isQuitting && document.visibilityState !== "hidden") {
      window._jobsPollTimer = setTimeout(pollJobs, 6000);
    }
  }
}

document.addEventListener("visibilitychange", () => {
  if (!isQuitting && document.visibilityState === "visible") {
    pollJobs();
    if (syncInfo && syncInfo.enabled && (Date.now() - lastCloudPullMs) > 20000) {
      pullCloudSync(true);
    }
  }
});

$("liveBarToggleBtn").addEventListener("click", () => setTransfersExpanded(!transfersExpanded));
document.querySelector(".live-bar-head").addEventListener("click", (event) => {
  if (event.target.closest("button, select, input, a, summary, [role='button']")) return;
  setTransfersExpanded(!transfersExpanded);
});
$("liveBarStopBtn").addEventListener("click", () => {
  if (liveBarPrimaryJob) openStopConfirm(liveBarPrimaryJob);
});

$("closeStopModalBtn").addEventListener("click", closeStopConfirm);
$("cancelStopBtn").addEventListener("click", closeStopConfirm);
$("stopModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("stopModalBackdrop")) closeStopConfirm();
});

$("closeDeleteModalBtn").addEventListener("click", () => closeDeleteModal());
$("cancelDeleteBtn").addEventListener("click", () => closeDeleteModal());
$("deleteModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("deleteModalBackdrop")) closeDeleteModal();
});
$("deletePermanentCheck").addEventListener("change", updateDeleteModalUI);
$("confirmDeleteBtn").addEventListener("click", confirmDeleteMovie);
$("confirmStopBtn").addEventListener("click", async () => {
  if (!pendingStopJob) return;
  const targetId = pendingStopJob.id;
  const btn = $("confirmStopBtn");
  btn.disabled = true;
  btn.textContent = "Stopping…";
  try {
    await cancelTransferJob(targetId, btn);
    closeStopConfirm();
  } finally {
    btn.disabled = false;
  }
});

$("jobsList").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-job-action]");
  if (!btn) return;
  const action = btn.dataset.jobAction;
  const jobId = btn.dataset.jobId;
  if (action === "cancel") {
    const job = (window._allJobsById || {})[jobId] || { id: jobId, status: "running" };
    openStopConfirm(job);
    return;
  }
  btn.disabled = true;
  try {
    const res = await fetch("/api/jobs/dismiss", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Action failed");
    pollJobs();
  } catch (err) {
    showToast(err.message, "err");
    btn.disabled = false;
  }
});

function updateSearchControls() {
  const hasText = Boolean($("searchInput").value);
  $("clearSearchBtn").classList.toggle("visible", hasText);
  $("searchKbd").style.display = hasText ? "none" : "";
}

$("filterPills").addEventListener("click", (e) => {
  const chip = e.target.closest("button[data-filter]");
  if (!chip) return;
  activeFilter = chip.dataset.filter;
  selectedIdx = -1;
  renderFilters();
  renderMovies();
});

$("movieList").addEventListener("click", (e) => {
  const btn = e.target.closest("button[data-action]");
  if (btn) {
    const action = btn.dataset.action;
    if (action === "sync-now") {
      loadLibrary(true);
      return;
    }
    if (action === "view-archived") {
      activeFilter = "archived";
      selectedIdx = -1;
      renderFilters();
      renderMovies();
      return;
    }
    const movie = (window._renderedMovies || [])[Number(btn.dataset.idx)];
    if (!movie) return;
    runMovieAction(action, movie, btn);
    return;
  }

  const item = e.target.closest(".movie-row[data-idx], .movie-card[data-idx]");
  if (item && !e.target.closest(".movie-details") && !e.target.closest(".card-details-overlay")) {
    selectedIdx = Number(item.dataset.idx);
    renderMovies();
  }
});

$("movieList").addEventListener("dblclick", (e) => {
  if (e.target.closest("button") || e.target.closest(".movie-details") || e.target.closest(".card-details-overlay")) return;
  const item = e.target.closest(".movie-row[data-idx], .movie-card[data-idx]");
  if (!item) return;
  const movie = (window._renderedMovies || [])[Number(item.dataset.idx)];
  if (movie) playMovie(movie, item.querySelector(".btn-play, .card-play-btn"));
});

$("searchInput").addEventListener("input", () => {
  updateSearchControls();
  selectedIdx = -1;
  renderMovies();
});

$("clearSearchBtn").addEventListener("click", () => {
  $("searchInput").value = "";
  updateSearchControls();
  selectedIdx = -1;
  renderMovies();
  $("searchInput").focus();
});

$("sortSelect").addEventListener("change", () => {
  localStorage.setItem("gwatch.sort", $("sortSelect").value);
  selectedIdx = -1;
  renderMovies();
});

$("viewListBtn").addEventListener("click", () => setViewMode("list"));
$("viewGridBtn").addEventListener("click", () => setViewMode("grid"));

$("refreshBtn").addEventListener("click", () => loadLibrary(true));
$("toggleAddBtn").addEventListener("click", () => setAddDrawer(!$("addDrawer").classList.contains("open")));
$("closeAddBtn").addEventListener("click", () => setAddDrawer(false));

$("urlInput").addEventListener("paste", (e) => {
  const pasted = (e.clipboardData || window.clipboardData)?.getData("text")?.trim() || "";
  if (pasted && /^https?:\/\//i.test(pasted) && (pasted.length > 48 || pasted.includes("?"))) {
    e.preventDefault();
    setUrlChip(pasted);
  }
});

$("urlInput").addEventListener("blur", () => {
  const val = $("urlInput").value.trim();
  if (val && /^https?:\/\//i.test(val) && (val.length > 48 || val.includes("?"))) {
    setUrlChip(val);
  }
});

$("editUrlChipBtn").addEventListener("click", revealRawUrl);
$("clearUrlChipBtn").addEventListener("click", () => clearUrlChip(true));

$("editTitleInput").addEventListener("input", () => { editDisplayTouched = true; updateEditModalHints(); });
$("editYearInput").addEventListener("input", () => { editDisplayTouched = true; updateEditModalHints(); });
$("editRawInput").addEventListener("input", updateEditModalHints);
$("editPosterInput").addEventListener("input", () => { editPosterTouched = true; updateEditPosterHints(); });
$("resetDisplayBtn").addEventListener("click", () => {
  editDisplayTouched = false;
  updateEditModalHints();
});
$("resetPosterBtn").addEventListener("click", () => {
  editPosterTouched = false;
  $("editPosterInput").value = "";
  updateEditPosterHints();
});
$("findPostersBtn").addEventListener("click", searchPostersForModal);
$("posterPickerGrid").addEventListener("click", (e) => {
  const choice = e.target.closest(".poster-choice[data-url]");
  if (!choice) return;
  $("editPosterInput").value = choice.dataset.url;
  editPosterTouched = true;
  updateEditPosterHints();
});
$("closeEditModalBtn").addEventListener("click", closeEditModal);
$("cancelEditBtn").addEventListener("click", closeEditModal);
$("saveEditBtn").addEventListener("click", saveEditModal);
$("editModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("editModalBackdrop")) closeEditModal();
});
["editTitleInput", "editYearInput", "editPosterInput", "editRawInput"].forEach((id) => {
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      saveEditModal();
    }
  });
});

$("startCopyBtn").addEventListener("click", async () => {
  const url = getActiveUrl();
  if (!url) {
    showToast("Paste a direct HTTP/HTTPS URL first", "err");
    $("urlInput").focus();
    return;
  }
  const payload = {
    url,
    filename: $("nameInput").value.trim(),
    dest: $("destInput").value.trim(),
    cookie: $("cookieInput").value.trim(),
  };
  try {
    const res = await fetch("/api/copyurl", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || "Failed to start transfer", "err");
      return;
    }
    clearUrlChip(false);
    $("nameInput").value = "";
    setTransfersExpanded(true);
    showToast("Transfer started in background", "ok");
    pollJobs();
  } catch (err) {
    showToast(err.message, "err");
  }
});

["urlInput", "nameInput", "destInput", "cookieInput"].forEach((id) => {
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") $("startCopyBtn").click();
  });
});

document.addEventListener("keydown", (e) => {
  const tag = document.activeElement ? document.activeElement.tagName : "";
  const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
  const editModalOpen = $("editModalBackdrop").classList.contains("open");
  const stopModalOpen = $("stopModalBackdrop").classList.contains("open");
  const deleteModalOpen = $("deleteModalBackdrop").classList.contains("open");
  const modalOpen = editModalOpen || stopModalOpen || deleteModalOpen;

  if (e.key === "Escape") {
    if (deleteModalOpen) {
      closeDeleteModal();
    } else if (stopModalOpen) {
      closeStopConfirm();
    } else if (editModalOpen) {
      closeEditModal();
    } else if ($("addDrawer").classList.contains("open")) {
      setAddDrawer(false);
    } else if ($("searchInput").value) {
      $("searchInput").value = "";
      updateSearchControls();
      renderMovies();
    } else if (expandedPath) {
      expandedPath = null;
      renderMovies();
    } else if (inInput) {
      document.activeElement.blur();
    }
    return;
  }

  if (modalOpen) return;

  if (e.key === "/" && !inInput && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    $("searchInput").focus();
    $("searchInput").select();
    return;
  }

  if ((e.key === "n" || e.key === "N") && !inInput && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    setAddDrawer(!$("addDrawer").classList.contains("open"));
    return;
  }

  if ((e.key === "v" || e.key === "V") && !inInput && !e.metaKey && !e.ctrlKey) {
    e.preventDefault();
    setViewMode(viewMode === "grid" ? "list" : "grid");
    return;
  }

  const list = window._renderedMovies || [];
  if (!list.length) return;

  if ((e.key === "e" || e.key === "E") && !inInput && !e.metaKey && !e.ctrlKey && selectedIdx >= 0) {
    e.preventDefault();
    const movie = list[selectedIdx];
    if (movie) openEditModal(movie);
    return;
  }

  if ((e.key === "a" || e.key === "A") && !inInput && !e.metaKey && !e.ctrlKey && selectedIdx >= 0) {
    e.preventDefault();
    const movie = list[selectedIdx];
    if (movie) toggleArchiveMovie(movie, null);
    return;
  }

  const navNext = (e.key === "ArrowDown" || (viewMode === "grid" && e.key === "ArrowRight" && !inInput));
  const navPrev = (e.key === "ArrowUp" || (viewMode === "grid" && e.key === "ArrowLeft" && !inInput));
  if (navNext && (!inInput || document.activeElement === $("searchInput"))) {
    e.preventDefault();
    selectedIdx = Math.min(list.length - 1, selectedIdx + 1);
    renderMovies();
    const el = $("movieList").querySelector(`[data-idx="${selectedIdx}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  } else if (navPrev && (!inInput || document.activeElement === $("searchInput"))) {
    e.preventDefault();
    selectedIdx = Math.max(0, selectedIdx - 1);
    renderMovies();
    const el = $("movieList").querySelector(`[data-idx="${selectedIdx}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && selectedIdx >= 0 && (!inInput || document.activeElement === $("searchInput"))) {
    e.preventDefault();
    const movie = list[selectedIdx];
    const el = $("movieList").querySelector(`[data-idx="${selectedIdx}"]`);
    if (movie) playMovie(movie, el ? el.querySelector(".btn-play, .card-play-btn") : null);
  }
});

const CLIENT_ID = (window.crypto && crypto.randomUUID)
  ? crypto.randomUUID()
  : (Math.random().toString(36).slice(2) + Date.now().toString(36));
let clientStream = null;
let clientDisconnected = false;
let isQuitting = false;

function connectClientStream() {
  if (isQuitting || clientStream) return;
  try {
    clientStream = new EventSource("/api/client/stream?id=" + encodeURIComponent(CLIENT_ID));
  } catch {}
}

function notifyClientDisconnect() {
  if (clientDisconnected) return;
  clientDisconnected = true;
  if (clientStream) {
    try { clientStream.close(); } catch {}
    clientStream = null;
  }
  try {
    const payload = new Blob([JSON.stringify({ clientId: CLIENT_ID })], { type: "application/json" });
    navigator.sendBeacon("/api/client/bye", payload);
  } catch {}
}

window.addEventListener("pagehide", notifyClientDisconnect);
window.addEventListener("beforeunload", notifyClientDisconnect);

$("quitBtn").addEventListener("click", async () => {
  const activeUiJobs = Object.values(window._allJobsById || {}).filter(
    (j) => !j.external && (j.status === "running" || j.status === "queued")
  );
  if (activeUiJobs.length > 0) {
    const ok = confirm("An upload/transfer is still running. Quit gwatch and stop it?");
    if (!ok) return;
  }
  isQuitting = true;
  clientDisconnected = true;
  clearTimeout(window._jobsPollTimer);
  if (clientStream) {
    try { clientStream.close(); } catch {}
    clientStream = null;
  }
  const btn = $("quitBtn");
  btn.disabled = true;
  try {
    await fetch("/api/shutdown", { method: "POST" });
  } catch {}
  const dot = document.querySelector(".status-dot");
  if (dot) {
    dot.style.background = "var(--red)";
    dot.style.boxShadow = "none";
  }
  $("remoteLabel").textContent = "stopped";
  showToast("gwatch stopped — you can close this window.", "ok");
  setTimeout(() => { window.close(); }, 150);
});

connectClientStream();
loadLibrary();
pollJobs();
</script>
</body>
</html>
"""


class GWatchHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class GWatchHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Keep terminal output clean
        return

    def _handle_client_stream(self, client_id: str):
        global HAD_CLIENT, LAST_CLIENT_DISCONNECT
        conn_id = uuid.uuid4().hex
        with CLIENTS_LOCK:
            HAD_CLIENT = True
            ACTIVE_CLIENTS[conn_id] = client_id
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            self.wfile.write(b": connected\n\n")
            self.wfile.flush()

            last_ping = time.monotonic()
            while not SHUTDOWN_EVENT.is_set():
                with CLIENTS_LOCK:
                    if conn_id not in ACTIVE_CLIENTS:
                        break
                try:
                    readable, _, _ = select.select([self.connection], [], [], 0.5)
                except (OSError, ValueError):
                    break
                if readable:
                    try:
                        chunk = self.connection.recv(1024)
                        if not chunk:
                            break
                    except OSError:
                        break
                now = time.monotonic()
                if now - last_ping >= 10.0:
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
                    last_ping = now
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError, OSError):
            pass
        finally:
            with CLIENTS_LOCK:
                if conn_id in ACTIVE_CLIENTS:
                    ACTIVE_CLIENTS.pop(conn_id, None)
                    if not ACTIVE_CLIENTS:
                        LAST_CLIENT_DISCONNECT = time.monotonic()

    def _send_bytes(self, status: int, content_type: str, body: bytes):
        try:
            self.send_response(status)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionAbortedError, ConnectionResetError):
            # Client closed/refreshed the tab before the response finished
            pass

    def _send_json(self, status: int, payload):
        body = json.dumps(payload).encode("utf-8")
        self._send_bytes(status, "application/json; charset=utf-8", body)

    def _read_json(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length) if length > 0 else b"{}"
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/":
            touch_client_activity()
            self._send_bytes(200, "text/html; charset=utf-8", HTML_PAGE.encode("utf-8"))
            return

        if parsed.path in ("/icon.png", "/favicon.ico"):
            asset_name = "icon.png" if parsed.path == "/icon.png" else "icon.ico"
            content_type = "image/png" if parsed.path == "/icon.png" else "image/x-icon"
            asset_path = REPO_ROOT / "ui" / asset_name
            try:
                data = asset_path.read_bytes()
            except OSError:
                self._send_bytes(404, "text/plain; charset=utf-8", b"Not found")
                return
            self._send_bytes(200, content_type, data)
            return

        if parsed.path == "/api/client/stream":
            qs = urllib.parse.parse_qs(parsed.query)
            client_id = (qs.get("id") or [uuid.uuid4().hex])[0][:64]
            self._handle_client_stream(client_id)
            return

        if parsed.path == "/api/library":
            try:
                qs = urllib.parse.parse_qs(parsed.query)
                force_refresh = (qs.get("refresh") or ["0"])[0] in ("1", "true", "yes")
                if force_refresh:
                    snapshot = sync_library_from_drive()
                else:
                    with LIBRARY_LOCK:
                        snapshot = {
                            "remote": LIBRARY_CACHE.get("remote") or REMOTE,
                            "syncedAt": LIBRARY_CACHE.get("syncedAt"),
                            "seededFromMeta": bool(LIBRARY_CACHE.get("seededFromMeta", False)),
                            "space": LIBRARY_CACHE.get("space"),
                            "files": [dict(f) for f in (LIBRARY_CACHE.get("files") or [])],
                        }

                files = []
                total_bytes = 0
                pending_posters = 0
                for item in snapshot["files"]:
                    entry, poster_pending = build_library_file_payload(item)
                    total_bytes += entry["size"]
                    if poster_pending:
                        pending_posters += 1
                    files.append(entry)

                files.sort(key=lambda x: (not x["isVideo"], x["path"].lower()))
                with META_LOCK:
                    pending_probes = len(META_INFLIGHT)
                self._send_json(200, {
                    "remote": REMOTE,
                    "streamBase": f"http://127.0.0.1:{STREAM_PORT}",
                    "streamRunning": is_stream_server_running(),
                    "hasMpv": MPV_BIN is not None,
                    "hasFfprobe": FFPROBE_BIN is not None,
                    "pendingProbes": pending_probes,
                    "pendingPosters": pending_posters,
                    "totalBytes": total_bytes,
                    "fromCache": not force_refresh,
                    "syncedAt": snapshot.get("syncedAt"),
                    "seededFromMeta": bool(snapshot.get("seededFromMeta", False)),
                    "space": snapshot.get("space"),
                    "sync": get_sync_status(),
                    "files": files,
                })
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/history":
            with HISTORY_LOCK:
                self._send_json(200, {
                    "history": list(WATCH_HISTORY[:100]),
                    "progress": dict(MOVIE_PROGRESS),
                })
            return

        if parsed.path == "/api/meta":
            with META_LOCK:
                self._send_json(200, {
                    "meta": dict(META_CACHE),
                    "pending": len(META_INFLIGHT),
                })
            return

        if parsed.path == "/api/posters":
            with POSTER_LOCK:
                self._send_json(200, {
                    "posters": dict(POSTER_CACHE),
                    "pending": len(POSTER_INFLIGHT),
                })
            return

        if parsed.path == "/api/posters/search":
            try:
                qs = urllib.parse.parse_qs(parsed.query)
                query = (qs.get("q") or [""])[0].strip()
                year = (qs.get("year") or [""])[0].strip()
                if not query:
                    self._send_json(200, {"results": []})
                    return
                results = search_posters(query, year, limit=12)
                self._send_json(200, {"results": results})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/space":
            try:
                qs = urllib.parse.parse_qs(parsed.query)
                force_refresh = (qs.get("refresh") or ["0"])[0] in ("1", "true", "yes")
                if not force_refresh:
                    with LIBRARY_LOCK:
                        cached_space = LIBRARY_CACHE.get("space")
                    self._send_json(200, cached_space or {})
                    return
                proc = subprocess.run(
                    ["rclone", "about", DRIVE_REMOTE, "--json"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    check=True,
                    creationflags=NO_WINDOW_FLAGS,
                )
                space = json.loads(proc.stdout or "{}")
                if isinstance(space, dict):
                    with LIBRARY_LOCK:
                        LIBRARY_CACHE["space"] = space
                    save_library_cache()
                self._send_json(200, space)
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/jobs":
            ext_jobs = scan_external_transfers()
            with JOBS_LOCK:
                ui_snapshot = [(jid, dict(j), JOB_RC_ADDRS.get(jid)) for jid, j in JOBS.items()]
            merged = {}
            for jid, jcopy, rc_addr in ui_snapshot:
                if jcopy.get("status") == "running" and rc_addr:
                    stats = _fetch_rc_stats(rc_addr)
                    if stats:
                        if stats.get("name") and not jcopy.get("filename"):
                            jcopy["filename"] = stats["name"]
                        jcopy["stats"] = stats
                        with JOBS_LOCK:
                            live_job = JOBS.get(jid)
                            if live_job is not None:
                                if stats.get("name") and not live_job.get("filename"):
                                    live_job["filename"] = stats["name"]
                                live_job["stats"] = stats
                merged[jid] = jcopy
            merged.update(ext_jobs)
            self._send_json(200, merged)
            return

        self._send_json(404, {"error": "Not found"})

    def do_POST(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/play":
            try:
                data = self._read_json()
                rel_path = str(data.get("path", "")).lstrip("/")
                if not rel_path or ".." in rel_path.split("/"):
                    self._send_json(400, {"error": "Invalid path"})
                    return
                if not MPV_BIN:
                    self._send_json(500, {"error": "mpv was not found. Install mpv or place mpv.exe in the repo root."})
                    return

                # Single targeted Drive check right when the user presses Play
                status, remote_info, err_msg = verify_remote_file(rel_path)
                if status == "missing":
                    self._send_json(404, {
                        "error": err_msg or "File not found on Google Drive.",
                        "missing": True,
                        "path": rel_path,
                    })
                    return
                if status != "ok" or remote_info is None:
                    self._send_json(502, {"error": f"Drive check failed: {err_msg or 'unknown error'}"})
                    return

                updated_item = upsert_library_item(
                    rel_path,
                    size=remote_info["Size"],
                    mod_time=remote_info["ModTime"],
                    mime_type=remote_info["MimeType"],
                )

                ok, serve_err = ensure_stream_server(rel_path=rel_path, idle_grace=60.0)
                if not ok:
                    self._send_json(500, {"error": serve_err or "Failed to start local stream server"})
                    return

                url = register_playback_url(rel_path)
                print(f"[play] {MPV_BIN} {url}", flush=True)
                popen_kwargs = {
                    "stdout": subprocess.DEVNULL,
                    "stderr": subprocess.DEVNULL,
                }
                if os.name == "nt":
                    popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | NO_WINDOW_FLAGS
                proc = subprocess.Popen([MPV_BIN, "--fullscreen", "--ontop=no", url], **popen_kwargs)
                register_player_proc(proc)

                display_title, _, _ = resolve_display_py(rel_path, updated_item.get("Name", rel_path.rsplit("/", 1)[-1]))
                existing_meta = lookup_meta_cached(
                    f"{rel_path}|{updated_item.get('Size', 0)}|{updated_item.get('ModTime', '')}",
                    rel_path,
                    int(updated_item.get("Size", 0) or 0),
                )
                dur_sec = existing_meta.get("duration") if isinstance(existing_meta, dict) else None
                record_local_play(rel_path, display_title, dur_sec)

                file_payload, _ = build_library_file_payload(updated_item)
                probing = False
                if file_payload["isVideo"] and file_payload["meta"] is None and FFPROBE_BIN:
                    schedule_probe(file_payload["cacheKey"], rel_path)
                    file_payload["probing"] = True
                    probing = True

                self._send_json(200, {
                    "ok": True,
                    "url": url,
                    "streamBase": f"http://127.0.0.1:{STREAM_PORT}",
                    "file": file_payload,
                    "probing": probing,
                })
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/stream/ensure":
            try:
                data = self._read_json()
                rel_path = str(data.get("path", "")).lstrip("/")
                ok, serve_err = ensure_stream_server(rel_path=rel_path, idle_grace=300.0)
                if not ok:
                    self._send_json(500, {"error": serve_err or "Failed to start local stream server"})
                    return
                resp_payload = {
                    "ok": True,
                    "streamBase": f"http://127.0.0.1:{STREAM_PORT}",
                }
                if rel_path:
                    resp_payload["url"] = register_playback_url(rel_path)
                self._send_json(200, resp_payload)
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/cache/remove":
            try:
                data = self._read_json()
                rel_path = str(data.get("path", "")).lstrip("/")
                if not rel_path or ".." in rel_path.split("/"):
                    self._send_json(400, {"error": "Invalid path"})
                    return
                removed = remove_library_item(rel_path)
                enqueue_sync("POST", "/api/library/remove", {"path": rel_path})
                self._send_json(200, {"ok": True, "removed": removed, "path": rel_path})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/sync":
            try:
                ok, err_msg = pull_cloud_state(bootstrap_if_empty=True)
                self._send_json(200 if ok else 502, {
                    "ok": ok,
                    "error": err_msg,
                    "sync": get_sync_status(),
                })
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/archive":
            try:
                data = self._read_json()
                rel_path = str(data.get("path", "")).lstrip("/")
                if not rel_path or ".." in rel_path.split("/"):
                    self._send_json(400, {"error": "Invalid path"})
                    return
                archived = bool(data.get("archived", True))
                final_override = set_movie_archived(rel_path, archived)
                self._send_json(200, {
                    "ok": True,
                    "path": rel_path,
                    "archived": archived,
                    "override": final_override,
                })
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/delete":
            try:
                data = self._read_json()
                rel_path = str(data.get("path", "")).lstrip("/")
                if not rel_path or ".." in rel_path.split("/"):
                    self._send_json(400, {"error": "Invalid path"})
                    return
                permanent = bool(data.get("permanent", False))
                ok, already_missing, err_msg = delete_remote_movie(rel_path, permanent=permanent)
                if not ok:
                    self._send_json(500, {"error": err_msg or "Failed to delete movie"})
                    return
                self._send_json(200, {
                    "ok": True,
                    "path": rel_path,
                    "permanent": permanent,
                    "alreadyMissing": already_missing,
                })
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/copyurl":
            try:
                data = self._read_json()
                url = str(data.get("url", "")).strip()
                if not (url.startswith("http://") or url.startswith("https://")):
                    self._send_json(400, {"error": "URL must start with http:// or https://"})
                    return
                filename = str(data.get("filename", "")).strip()
                dest = str(data.get("dest", "")).strip()
                cookie = str(data.get("cookie", "")).strip()

                job_id = uuid.uuid4().hex[:8]
                with JOBS_LOCK:
                    JOBS[job_id] = {
                        "id": job_id,
                        "url": url,
                        "filename": filename,
                        "status": "queued",
                        "log": "Waiting in queue...",
                    }
                _ensure_job_worker()
                JOB_QUEUE.put((job_id, url, filename, dest, cookie))
                self._send_json(200, {"ok": True, "jobId": job_id})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/jobs/cancel":
            try:
                data = self._read_json()
                job_id = str(data.get("jobId", "")).strip()
                if not job_id:
                    self._send_json(400, {"error": "Missing jobId"})
                    return
                if job_id.startswith("ext-") and job_id[4:].isdigit():
                    ok, status = stop_external_transfer(int(job_id[4:]))
                else:
                    ok, status = cancel_job(job_id)
                if not ok:
                    self._send_json(404, {"error": status})
                    return
                self._send_json(200, {"ok": True, "status": status})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/jobs/dismiss":
            try:
                data = self._read_json()
                job_id = str(data.get("jobId", "")).strip()
                with JOBS_LOCK:
                    job = JOBS.get(job_id)
                    if job and job["status"] not in ("running", "queued"):
                        JOBS.pop(job_id, None)
                self._send_json(200, {"ok": True})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/rename":
            try:
                data = self._read_json()
                old_path = str(data.get("path", "")).lstrip("/")
                if not old_path or ".." in old_path.split("/"):
                    self._send_json(400, {"error": "Invalid path"})
                    return

                new_name = str(data.get("newName", "")).strip()
                clear_display = bool(data.get("clearDisplay", False))
                display_title = str(data.get("displayTitle", "")).strip()
                display_year = str(data.get("displayYear", "")).strip()
                has_poster_field = "posterUrl" in data or "clearPoster" in data
                clear_poster = bool(data.get("clearPoster", False))
                poster_url = str(data.get("posterUrl", "")).strip()
                if poster_url and not (poster_url.startswith("http://") or poster_url.startswith("https://")):
                    self._send_json(400, {"error": "Poster URL must start with http:// or https://"})
                    return

                old_dir, old_name = (old_path.rsplit("/", 1) if "/" in old_path else ("", old_path))
                target_path = old_path
                target_name = old_name

                if new_name and new_name != old_name:
                    if "/" in new_name or "\\" in new_name or "\x00" in new_name or new_name in {".", ".."}:
                        self._send_json(400, {"error": "Invalid filename"})
                        return
                    target_path = f"{old_dir}/{new_name}" if old_dir else new_name
                    target_name = new_name

                    # Guard against overwriting an existing file using local cache (0 Drive reads)
                    with LIBRARY_LOCK:
                        cached_paths = {item.get("Path") for item in (LIBRARY_CACHE.get("files") or [])}
                    if target_path in cached_paths:
                        self._send_json(409, {"error": f"'{target_name}' already exists in this folder"})
                        return

                    mv = subprocess.run(
                        ["rclone", "moveto", f"{REMOTE}{old_path}", f"{REMOTE}{target_path}"],
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                        creationflags=NO_WINDOW_FLAGS,
                    )
                    if mv.returncode != 0:
                        err_msg = (mv.stderr or mv.stdout or "rclone moveto failed").strip()
                        self._send_json(500, {"error": err_msg})
                        return

                    rename_library_item(old_path, target_path)
                    mark_stream_dirty(old_path)
                    migrate_meta_cache_path(old_path, target_path)
                    migrate_history_path(old_path, target_path)
                    with OVERRIDES_LOCK:
                        if old_path in OVERRIDES:
                            OVERRIDES[target_path] = OVERRIDES.pop(old_path)
                    enqueue_sync("POST", "/api/movies/rename", {"oldPath": old_path, "newPath": target_path})

                with OVERRIDES_LOCK:
                    existing_ov = dict(OVERRIDES.get(target_path) or {})
                    if clear_display:
                        existing_ov.pop("title", None)
                        existing_ov.pop("year", None)
                    elif display_title or display_year:
                        existing_ov["title"] = display_title
                        existing_ov["year"] = display_year

                    if has_poster_field:
                        if clear_poster or not poster_url:
                            existing_ov.pop("poster", None)
                        else:
                            existing_ov["poster"] = poster_url

                    if existing_ov:
                        OVERRIDES[target_path] = existing_ov
                    else:
                        OVERRIDES.pop(target_path, None)
                    final_override = OVERRIDES.get(target_path)
                save_overrides()
                enqueue_sync("PATCH", "/api/overrides", {"path": target_path, "override": final_override})

                poster_key, resolved_poster, poster_pending = resolve_movie_poster(target_path, target_name, True)

                self._send_json(200, {
                    "ok": True,
                    "path": target_path,
                    "name": target_name,
                    "override": final_override,
                    "posterKey": poster_key,
                    "poster": resolved_poster,
                    "posterPending": poster_pending,
                })
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/client/bye":
            try:
                data = self._read_json()
                client_id = str(data.get("clientId", "")).strip()
                if client_id:
                    _unregister_client_id(client_id)
            except Exception:
                pass
            self._send_json(200, {"ok": True})
            return

        if parsed.path == "/api/shutdown":
            self._send_json(200, {"ok": True})
            threading.Timer(0.15, request_shutdown).start()
            return

        self._send_json(404, {"error": "Not found"})


def main():
    global STREAM_PORT, MPV_BIN, FFPROBE_BIN, RCLONE_SERVE_PID, SERVER_REF

    parser = argparse.ArgumentParser(
        prog="gwatch",
        description="Launch a custom local Web UI to browse movies-crypt: and play in mpv with one click.",
    )
    parser.add_argument("--port", type=int, default=8765, help="Web UI port (default: 8765)")
    parser.add_argument("--stream-port", type=int, default=0, help="Internal rclone HTTP port (default: auto)")
    parser.add_argument("--no-open", action="store_true", help="Do not automatically open the browser")
    parser.add_argument(
        "--idle-timeout",
        type=float,
        default=5.0,
        help="Seconds to wait after last UI window closes before auto-shutting down (0 to disable, default: 5)",
    )
    parser.add_argument(
        "--no-auto-shutdown",
        action="store_true",
        help="Keep running in the background after all UI windows close",
    )
    args = parser.parse_args()

    if not shutil.which("rclone"):
        print("Error: 'rclone' was not found in PATH.", file=sys.stderr)
        sys.exit(1)

    MPV_BIN = find_mpv()
    FFPROBE_BIN = find_ffprobe()
    load_sync_config()
    load_meta_cache()
    load_library_cache()
    load_poster_cache()
    load_overrides()
    load_history_cache()
    ui_port = find_free_port(args.port)
    STREAM_PORT = find_free_port(args.stream_port)

    idle_timeout = 0.0 if args.no_auto_shutdown else max(0.0, float(args.idle_timeout))
    sync_st = get_sync_status()

    print("=== gwatch — Encrypted Movie Launcher ===")
    print(f"Remote     : {REMOTE}")
    print(f"Web UI     : http://127.0.0.1:{ui_port}")
    print(f"Stream     : on-demand (starts when you press Play, port {STREAM_PORT})")
    print(f"Cache      : {get_library_cache_path()} (0 Drive reads on launch)")
    print(f"Cloud Sync : {sync_st['host'] + ' (Railway)' if sync_st['enabled'] else 'disabled (set GWATCH_SYNC_URL & GWATCH_SYNC_TOKEN or .gwatch-sync.json)'}")
    print(f"Player     : {MPV_BIN or 'NOT FOUND (install mpv)'}")
    print(f"Metadata   : {FFPROBE_BIN or 'NOT FOUND (install ffmpeg for auto HDR/codec detection)'}")
    print(f"Posters    : {'TMDB + IMDb/iTunes' if TMDB_API_KEY else 'IMDb + iTunes (zero-key; set TMDB_API_KEY for TMDB)'}")
    print(f"Auto-stop  : {'disabled' if idle_timeout <= 0 else f'{idle_timeout:g}s after last UI closes (waits for mpv/transfers)'}")
    print("Press Ctrl + C to stop.\n")

    if sync_st["enabled"]:
        threading.Thread(
            target=pull_cloud_state,
            kwargs={"bootstrap_if_empty": True},
            daemon=True,
        ).start()

    server = GWatchHTTPServer(("127.0.0.1", ui_port), GWatchHandler)
    SERVER_REF = server

    def shutdown(*_):
        request_shutdown()

    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)

    threading.Thread(target=_stream_idle_watchdog, daemon=True).start()

    if idle_timeout > 0:
        threading.Thread(
            target=_auto_shutdown_watchdog,
            args=(idle_timeout,),
            daemon=True,
        ).start()

    if not args.no_open:
        threading.Timer(0.6, lambda: webbrowser.open(f"http://127.0.0.1:{ui_port}")).start()

    try:
        server.serve_forever()
    finally:
        SHUTDOWN_EVENT.set()
        server.server_close()
        stop_all_jobs()
        stop_stream_server()
        print("\nStopped gwatch.")


if __name__ == "__main__":
    main()


