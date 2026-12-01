#!/usr/bin/env python3
"""
gwatch - Custom local Web UI for browsing encrypted Google Drive movies (movies-crypt:)
and launching them directly in mpv with one click (zero URL copying, 0 GB local disk).
"""

import argparse
import json
import os
import queue
import re
import select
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

if __package__:
    from . import gwatch_playback, gwatch_transfers
    from .gwatch_metadata import make_poster_key, normalize_title, parse_ffprobe_data, parse_title_py
    from .gwatch_rclone import DRIVE_REMOTE, NO_WINDOW_FLAGS, REMOTE, find_free_port
else:
    import gwatch_playback
    import gwatch_transfers
    from gwatch_metadata import make_poster_key, normalize_title, parse_ffprobe_data, parse_title_py
    from gwatch_rclone import DRIVE_REMOTE, NO_WINDOW_FLAGS, REMOTE, find_free_port

UI_DIR = Path(__file__).resolve().parent
REPO_ROOT = UI_DIR.parent
WEB_ASSETS = {
    "/": ("web/index.html", "text/html; charset=utf-8"),
    "/web/window-bounds.js": ("web/window-bounds.js", "text/javascript; charset=utf-8"),
    "/web/styles.css": ("web/styles.css", "text/css; charset=utf-8"),
    "/web/app.js": ("web/app.js", "text/javascript; charset=utf-8"),
    "/icon.png": ("icon.png", "image/png"),
    "/favicon.ico": ("icon.ico", "image/x-icon"),
}
VIDEO_EXTS = {".mkv", ".mp4", ".avi", ".mov", ".m4v", ".webm", ".ts", ".m2ts", ".wmv"}

LIBRARY_CACHE = {
    "version": 1,
    "remote": REMOTE,
    "syncedAt": None,
    "seededFromMeta": False,
    "space": None,
    "files": [],
}
LIBRARY_LOCK = threading.Lock()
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
    """Read metadata for a single Google Drive file."""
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
    gwatch_playback.mark_stream_dirty(clean_path)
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

    nq = normalize_title(query_title)
    nc = normalize_title(cand_title)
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
            url = gwatch_playback.register_playback_url(rel_path)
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


def register_player_proc(proc: subprocess.Popen):
    with PLAYER_LOCK:
        PLAYER_PROCS[:] = [p for p in PLAYER_PROCS if p.poll() is None]
        PLAYER_PROCS.append(proc)


def has_active_players() -> bool:
    with PLAYER_LOCK:
        PLAYER_PROCS[:] = [p for p in PLAYER_PROCS if p.poll() is None]
        return bool(PLAYER_PROCS)


def _has_active_probes() -> bool:
    with META_LOCK:
        return bool(META_INFLIGHT)


def _record_transfer_completion(rel_path: str, final_size: int):
    remote = None
    if _is_video_item(rel_path, final_size, ""):
        _, remote, _ = verify_remote_file(rel_path)
    item = upsert_library_item(
        rel_path,
        size=remote["Size"] if remote else (final_size if final_size > 0 else None),
        mod_time=(remote and remote["ModTime"]) or _utc_now_iso(),
        mime_type=remote["MimeType"] if remote else None,
    )
    gwatch_playback.mark_stream_dirty(rel_path)
    if remote and remote["ModTime"] and _is_video_item(rel_path, item["Size"], item["MimeType"]):
        schedule_probe(f"{rel_path}|{item['Size']}|{item['ModTime']}", rel_path)


def has_active_work() -> bool:
    return gwatch_transfers.has_active_jobs() or has_active_players() or gwatch_playback.has_active_stream_connections()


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
        asset = WEB_ASSETS.get(parsed.path)
        if asset is not None:
            if parsed.path == "/":
                touch_client_activity()
            asset_name, content_type = asset
            try:
                data = (UI_DIR / asset_name).read_bytes()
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
                    "streamBase": f"http://127.0.0.1:{gwatch_playback.STREAM_PORT}",
                    "streamRunning": gwatch_playback.is_stream_server_running(),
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
            self._send_json(200, gwatch_transfers.list_jobs())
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

                ok, serve_err = gwatch_playback.ensure_stream_server(rel_path=rel_path, idle_grace=60.0)
                if not ok:
                    self._send_json(500, {"error": serve_err or "Failed to start local stream server"})
                    return

                url = gwatch_playback.register_playback_url(rel_path)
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
                    "streamBase": f"http://127.0.0.1:{gwatch_playback.STREAM_PORT}",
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
                ok, serve_err = gwatch_playback.ensure_stream_server(rel_path=rel_path, idle_grace=300.0)
                if not ok:
                    self._send_json(500, {"error": serve_err or "Failed to start local stream server"})
                    return
                resp_payload = {
                    "ok": True,
                    "streamBase": f"http://127.0.0.1:{gwatch_playback.STREAM_PORT}",
                }
                if rel_path:
                    resp_payload["url"] = gwatch_playback.register_playback_url(rel_path)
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

                job_id = gwatch_transfers.enqueue_copyurl(url, filename, dest, cookie, _record_transfer_completion)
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
                    ok, status = gwatch_transfers.stop_external_transfer(int(job_id[4:]))
                else:
                    ok, status = gwatch_transfers.cancel_job(job_id)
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
                gwatch_transfers.dismiss_job(job_id)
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
                    gwatch_playback.mark_stream_dirty(old_path)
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
    global MPV_BIN, FFPROBE_BIN, SERVER_REF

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
    gwatch_playback.STREAM_PORT = find_free_port(args.stream_port)

    idle_timeout = 0.0 if args.no_auto_shutdown else max(0.0, float(args.idle_timeout))
    sync_st = get_sync_status()

    print("=== gwatch — Encrypted Movie Launcher ===")
    print(f"Remote     : {REMOTE}")
    print(f"Web UI     : http://127.0.0.1:{ui_port}")
    print(f"Stream     : on-demand (starts when you press Play, port {gwatch_playback.STREAM_PORT})")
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

    threading.Thread(
        target=gwatch_playback.watch_stream_idle,
        args=(SHUTDOWN_EVENT, has_active_players, _has_active_probes),
        daemon=True,
    ).start()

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
        gwatch_transfers.stop_all_jobs()
        gwatch_playback.stop_stream_server()
        print("\nStopped gwatch.")


if __name__ == "__main__":
    main()


