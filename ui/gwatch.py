#!/usr/bin/env python3
"""
gwatch - Custom local Web UI for browsing encrypted Google Drive movies (movies-crypt:)
and launching them directly in mpv with one click (zero URL copying, 0 GB local disk).
"""

import argparse
import csv
import json
import os
import queue
import re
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
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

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
EXT_PROC_CACHE = {}
EXT_SCAN_LOCK = threading.Lock()
EXT_SCAN_RESULT = {"ts": 0.0, "jobs": {}}
META_CACHE = {}
META_INFLIGHT = set()
META_LOCK = threading.Lock()
OVERRIDES = {}
OVERRIDES_LOCK = threading.Lock()
STREAM_PORT = 0
MPV_BIN = None
FFPROBE_BIN = None


def get_cache_path() -> Path:
    return REPO_ROOT / "media-cache.json"


def get_overrides_path() -> Path:
    return REPO_ROOT / "media-overrides.json"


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
            url = f"http://127.0.0.1:{STREAM_PORT}/{encode_remote_path(rel_path)}"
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
            )
            if proc.returncode == 0 and proc.stdout.strip():
                meta = parse_ffprobe_data(json.loads(proc.stdout))
            else:
                meta = {"error": True}
            with META_LOCK:
                META_CACHE[cache_key] = meta
            save_meta_cache()
    except Exception:
        with META_LOCK:
            META_CACHE[cache_key] = {"error": True}
    finally:
        with META_LOCK:
            META_INFLIGHT.discard(cache_key)


def schedule_probe(cache_key: str, rel_path: str):
    if not FFPROBE_BIN:
        return
    with META_LOCK:
        if cache_key in META_CACHE or cache_key in META_INFLIGHT:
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
        for line in proc.stdout:
            line = line.rstrip()
            if not line:
                continue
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
        with JOBS_LOCK:
            job = JOBS.get(job_id)
            if job and job["status"] != "cancelled":
                job["status"] = "done" if code == 0 else "error"
                job["exitCode"] = code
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
<title>gwatch — Encrypted Movie Library</title>
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%2312141e'/%3E%3Crect x='1' y='1' width='30' height='30' rx='7' fill='none' stroke='%236366f1' stroke-opacity='0.45' stroke-width='1.5'/%3E%3Cpath d='M12.5 10.2l10 5.8-10 5.8V10.2z' fill='%23818cf8'/%3E%3C/svg%3E" />
<style>
  :root {
    --bg: #090a0f;
    --surface: #101219;
    --surface-2: #151822;
    --surface-hover: #171b26;
    --surface-active: #1c2130;
    --border: rgba(255, 255, 255, 0.075);
    --border-strong: rgba(255, 255, 255, 0.14);
    --divider: rgba(255, 255, 255, 0.055);
    --text: #f3f5fa;
    --text-2: #a5aec2;
    --muted: #6e778c;
    --accent: #6366f1;
    --accent-hover: #5558ea;
    --accent-soft: rgba(99, 102, 241, 0.14);
    --accent-border: rgba(99, 102, 241, 0.28);
    --accent-text: #a5b4fc;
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
    background:
      radial-gradient(ellipse 75% 320px at 50% -90px, rgba(99, 102, 241, 0.11), transparent 72%),
      var(--bg);
    color: var(--text);
    line-height: 1.5;
  }

  .container {
    max-width: 960px;
    margin: 0 auto;
    padding: 32px 20px 64px;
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
    width: 36px;
    height: 36px;
    border-radius: 10px;
    background: linear-gradient(155deg, rgba(99, 102, 241, 0.22), rgba(139, 92, 246, 0.08));
    border: 1px solid rgba(129, 140, 248, 0.28);
    display: grid;
    place-items: center;
    color: #a5b4fc;
    flex-shrink: 0;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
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
    box-shadow: 0 0 8px rgba(52, 211, 153, 0.65);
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
    border-color: rgba(129, 140, 248, 0.45);
    color: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.16);
  }

  .btn-primary:hover {
    background: var(--accent-hover);
    border-color: rgba(165, 180, 252, 0.55);
    color: #fff;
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

  .job-pill-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 17px;
    height: 17px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--accent);
    color: #fff;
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
    background: rgba(5, 6, 10, 0.72);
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
    background: #12151e;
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
    box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.15);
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

  .field input::placeholder { color: #4d5569; }
  .field input:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.15);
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

  .job-status.running { color: var(--yellow); }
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

  .job-ext-pill {
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    padding: 1px 6px;
    border-radius: 5px;
    background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.25);
    color: #7dd3fc;
    flex-shrink: 0;
  }

  /* Compact Live Transfer Strip (shown when drawer is closed) */
  .live-bar {
    display: none;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 9px 12px 9px 14px;
    margin-bottom: 16px;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 11px;
    font-size: 12.5px;
  }

  .live-bar.visible { display: flex; }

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
    box-shadow: 0 0 8px rgba(251, 191, 36, 0.65);
    animation: pulse 1.3s ease-in-out infinite;
    flex-shrink: 0;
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
    background: linear-gradient(90deg, #6366f1, #8b5cf6);
    transition: width 0.5s ease;
  }

  .job-progress-fill.indeterminate {
    width: 34%;
    background: linear-gradient(90deg, transparent, rgba(129, 140, 248, 0.85), transparent);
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
    color: var(--green);
    font-weight: 600;
  }

  .job-muted {
    color: var(--muted);
  }

  .job-subnote {
    margin-top: 5px;
    font-size: 11px;
    color: #555e74;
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

  .search-wrap input::placeholder { color: #545d73; }
  .search-wrap input:focus {
    background: var(--surface-2);
    border-color: rgba(129, 140, 248, 0.5);
    box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.14);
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
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%238b95b0' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E");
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
  .sort-select option { background: #141720; color: var(--text); }

  /* Unified Movie List */
  .movie-sheet {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    overflow: hidden;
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
    gap: 16px;
    padding: 13px 16px;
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

  .badge.uhd {
    background: rgba(99, 102, 241, 0.14);
    border-color: rgba(129, 140, 248, 0.25);
    color: #c7d2fe;
  }

  .badge.dv {
    background: rgba(168, 85, 247, 0.14);
    border-color: rgba(192, 132, 252, 0.24);
    color: #e9d5ff;
  }

  .badge.hdr {
    background: rgba(245, 158, 11, 0.13);
    border-color: rgba(251, 191, 36, 0.24);
    color: #fde68a;
  }

  .badge.sdr {
    background: transparent;
    border-color: rgba(255, 255, 255, 0.06);
    color: var(--muted);
    font-weight: 500;
  }

  .badge.audio {
    background: rgba(16, 185, 129, 0.11);
    border-color: rgba(52, 211, 153, 0.2);
    color: #a7f3d0;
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
    border-color: rgba(165, 180, 252, 0.45);
    color: #fff;
    box-shadow: 0 2px 10px rgba(99, 102, 241, 0.28);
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
    .movie-row-main { padding: 12px 13px; gap: 10px; }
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
    color: #555e74;
  }

  /* Toast */
  .toast {
    position: fixed;
    bottom: 22px;
    left: 50%;
    transform: translate(-50%, 10px);
    background: #171b26;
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
<div class="container">
  <header>
    <div class="brand">
      <div class="brand-mark" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>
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
        <span class="job-pill-count" id="activeJobsBadge" style="display:none">0</span>
      </button>
      <button class="btn" id="refreshBtn" type="button" title="Refresh library">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>
        <span>Refresh</span>
      </button>
    </div>
  </header>

  <div class="live-bar" id="liveTransferBar" role="status" aria-live="polite">
    <div class="live-bar-info">
      <span class="live-dot"></span>
      <span class="job-ext-pill" id="liveBarExtPill" style="display:none;">CLI</span>
      <span class="live-bar-title" id="liveBarTitle"></span>
      <span class="live-bar-sub" id="liveBarSub"></span>
    </div>
    <div class="live-bar-actions">
      <button class="btn" id="liveBarOpenBtn" type="button" style="height:24px; padding:0 9px; font-size:11px;">Details</button>
      <button class="btn-stop" id="liveBarStopBtn" type="button" title="Stop active transfer">
        <svg width="9" height="9" viewBox="0 0 12 12" fill="currentColor"><rect x="2" y="2" width="8" height="8" rx="1.5"/></svg>
        <span>Stop</span>
      </button>
    </div>
  </div>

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
        <div class="jobs-list" id="jobsList"></div>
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
    </div>
  </div>

  <main class="movie-sheet" id="movieList" aria-live="polite"></main>

  <footer>
    <div class="shortcuts">
      <span><kbd>/</kbd> Search</span>
      <span><kbd>↑↓</kbd> Navigate</span>
      <span><kbd>Enter</kbd> Play</span>
      <span><kbd>E</kbd> Edit</span>
      <span><kbd>N</kbd> Add URL</span>
    </div>
    <div class="endpoint-info" id="endpointInfo">0 GB local disk</div>
  </footer>
</div>

<div class="modal-backdrop" id="editModalBackdrop" aria-hidden="true">
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="editModalHeading">
    <div class="modal-head">
      <h3 id="editModalHeading">Edit movie names</h3>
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

<div class="toast" id="toast" role="status" aria-live="polite">
  <span class="toast-dot"></span>
  <span id="toastText"></span>
</div>

<script>
const ICONS = {
  play: `<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.02-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z"/></svg>`,
  copy: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  edit: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>`,
  check: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>`,
  info: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`,
  folder: `<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z"/></svg>`,
  film: `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M7 3v18M17 3v18M3 7.5h4M3 12h18M3 16.5h4M17 7.5h4M17 16.5h4"/></svg>`
};

let allMovies = [];
let streamBase = "";
let hasMpv = true;
let driveSpace = null;
let totalBytes = 0;
let activeFilter = "all";
let selectedIdx = -1;
let expandedPath = null;
let lastRunningJobs = 0;
let pendingUrl = "";
let editingMovie = null;
let editDisplayTouched = false;

const $ = (id) => document.getElementById(id);

const savedSort = localStorage.getItem("gwatch.sort");
if (savedSort && ["title", "recent", "size", "duration"].includes(savedSort)) {
  $("sortSelect").value = savedSort;
}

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
  const meta = m.meta;
  if (!meta) {
    return m.probing ? `<span class="badge probing"><span class="pulse-dot"></span>Analyzing</span>` : "";
  }
  if (meta.error) return "";

  const badges = [];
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
  return badges.map((b) => `<span class="badge ${b.cls}">${escapeHtml(b.text)}</span>`).join("");
}

function renderFilters() {
  const counts = {
    all: allMovies.length,
    uhd: allMovies.filter((m) => m.meta && m.meta.resolution === "4K").length,
    dv: allMovies.filter((m) => isDv(m)).length,
    hdr: allMovies.filter((m) => isHdr(m)).length,
    hd: allMovies.filter((m) => m.meta && m.meta.resolution === "1080p").length,
  };

  const defs = [
    { id: "all", label: "All", count: counts.all },
    { id: "uhd", label: "4K", count: counts.uhd },
    { id: "dv", label: "Dolby Vision", count: counts.dv },
    { id: "hdr", label: "HDR", count: counts.hdr },
    { id: "hd", label: "1080p", count: counts.hd },
  ].filter((d) => d.id === "all" || d.count > 0);

  if (!defs.some((d) => d.id === activeFilter)) activeFilter = "all";

  $("filterPills").innerHTML = defs.map((d) => `
    <button class="chip ${activeFilter === d.id ? "active" : ""}" type="button" data-filter="${d.id}">
      <span>${d.label}</span>
      <span class="chip-count">${d.count}</span>
    </button>
  `).join("");
}

function updateStatsBar(shownCount) {
  const parts = [];
  if (shownCount !== allMovies.length) {
    parts.push(`<span><strong>${shownCount}</strong> of ${allMovies.length}</span>`);
  } else {
    parts.push(`<span><strong>${allMovies.length}</strong> ${allMovies.length === 1 ? "movie" : "movies"}</span>`);
  }
  parts.push(`<span><strong>${humanSize(totalBytes)}</strong></span>`);
  if (driveSpace && driveSpace.free != null) {
    parts.push(`<span><strong>${humanSize(driveSpace.free)}</strong> free</span>`);
  }
  $("statsBar").innerHTML = parts.join(`<span class="sep">·</span>`);
}

function getFilteredMovies() {
  const q = $("searchInput").value.trim().toLowerCase();
  const sortBy = $("sortSelect").value;

  const filtered = allMovies.filter((m) => {
    if (activeFilter === "uhd" && !(m.meta && m.meta.resolution === "4K")) return false;
    if (activeFilter === "dv" && !isDv(m)) return false;
    if (activeFilter === "hdr" && !isHdr(m)) return false;
    if (activeFilter === "hd" && !(m.meta && m.meta.resolution === "1080p")) return false;

    if (!q) return true;
    const { title, year } = m._parsed;
    const metaText = m.meta
      ? [m.meta.resolution, m.meta.hdr, m.meta.vcodec, m.meta.audio].filter(Boolean).join(" ").toLowerCase()
      : "";
    const hay = `${title} ${year || ""} ${m.path} ${metaText}`.toLowerCase();
    return q.split(/\s+/).every((tok) => hay.includes(tok));
  });

  filtered.sort((a, b) => {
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
  const widths = [34, 48, 28, 42, 36, 44];
  $("movieList").innerHTML = widths.map((w) => `
    <div class="skeleton-row">
      <div style="flex:1; display:flex; flex-direction:column; gap:8px;">
        <div class="skel" style="height:15px; width:${w}%;"></div>
        <div style="display:flex; gap:6px;">
          <div class="skel" style="height:18px; width:34px;"></div>
          <div class="skel" style="height:18px; width:64px;"></div>
          <div class="skel" style="height:18px; width:90px;"></div>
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
  const title = (typeof ov.title === "string" && ov.title.trim()) ? ov.title.trim() : auto.title;
  const year = (typeof ov.year === "string") ? (ov.year.trim() || null) : auto.year;
  return { title, year, isCustom: true, auto };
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

function renderMovies() {
  const list = $("movieList");
  const filtered = getFilteredMovies();
  window._renderedMovies = filtered;
  updateStatsBar(filtered.length);

  if (selectedIdx >= filtered.length) selectedIdx = filtered.length - 1;

  if (!filtered.length) {
    const isFiltered = Boolean($("searchInput").value.trim() || activeFilter !== "all");
    list.innerHTML = `
      <div class="empty">
        <div class="empty-icon">${ICONS.film}</div>
        <strong>${isFiltered ? "No matching movies" : "Your encrypted library is empty"}</strong>
        <span>${isFiltered ? "Try clearing your search or switching filters." : "Click Add URL above to stream a movie straight to Google Drive."}</span>
      </div>`;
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

    return `
      <div class="movie-row ${isSelected ? "selected" : ""} ${isExpanded ? "expanded" : ""}" data-idx="${idx}">
        <div class="movie-row-main">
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
              <button class="btn btn-icon" type="button" data-action="edit" data-idx="${idx}" title="Edit display & raw name (E)" aria-label="Edit names">
                ${ICONS.edit}
              </button>
              <button class="btn btn-icon" type="button" data-action="copy" data-idx="${idx}" title="Copy stream URL" aria-label="Copy stream URL">
                ${ICONS.copy}
              </button>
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
  updateLiveBar(window._activeJobs || []);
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

function openEditModal(movie) {
  editingMovie = movie;
  const display = resolveDisplay(movie);
  editDisplayTouched = display.isCustom;

  const folder = movie.path.includes("/") ? movie.path.slice(0, movie.path.lastIndexOf("/") + 1) : "";
  $("editFolderPrefix").textContent = folder;
  $("editRawInput").value = movie.name;
  $("editTitleInput").value = display.title;
  $("editYearInput").value = display.year || "";
  updateEditModalHints();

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

  const auto = parseTitle(newName);
  const titleVal = $("editTitleInput").value.trim();
  const yearVal = $("editYearInput").value.trim();
  const rawChanged = newName !== editingMovie.name;
  const shouldClearDisplay = !editDisplayTouched || (titleVal === auto.title && yearVal === (auto.year || ""));

  const payload = {
    path: editingMovie.path,
    newName: rawChanged ? newName : "",
    clearDisplay: shouldClearDisplay,
    displayTitle: shouldClearDisplay ? "" : (titleVal || auto.title),
    displayYear: shouldClearDisplay ? "" : yearVal,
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
    editingMovie._parsed = resolveDisplay(editingMovie);
    if (expandedPath === oldPath) expandedPath = data.path;

    closeEditModal();
    renderMovies();
    showToast(rawChanged ? "Renamed on Google Drive" : "Display name updated", "ok");
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = prevText;
  }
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

async function loadLibrary() {
  const refreshBtn = $("refreshBtn");
  refreshBtn.classList.add("spin");
  if (!allMovies.length) renderSkeleton();

  try {
    const res = await fetch("/api/library");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to load library");

    allMovies = (data.files || []).map((m) => ({ ...m, _parsed: resolveDisplay(m) }));
    totalBytes = data.totalBytes || 0;
    streamBase = data.streamBase || "";
    hasMpv = data.hasMpv;

    $("remoteLabel").textContent = data.remote || "movies-crypt:";
    $("remoteBadge").title = `${data.remote} • Local decrypt stream ${streamBase} • 0 GB local disk`;
    $("endpointInfo").textContent = `${streamBase.replace(/^https?:\/\//, "")} · ${hasMpv ? "mpv ready" : "mpv not found"} · 0 GB disk`;

    renderFilters();
    renderMovies();

    if (data.pendingProbes > 0) {
      setTimeout(pollMeta, 1200);
    }

    fetch("/api/space").then((r) => r.json()).then((sp) => {
      if (sp && sp.free != null) {
        driveSpace = sp;
        updateStatsBar((window._renderedMovies || []).length);
      }
    }).catch(() => {});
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
  }
}

async function playMovie(movie, btnEl) {
  const label = movie._parsed ? movie._parsed.title : movie.name;
  if (btnEl) btnEl.classList.add("launching");
  showToast(`Launching ${hasMpv ? "mpv" : "player"} for ${label}…`, "info");
  try {
    const res = await fetch("/api/play", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: movie.path }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Failed to launch mpv");
    showToast(`Playing ${label}`, "ok");
  } catch (err) {
    showToast(err.message, "err");
  } finally {
    if (btnEl) setTimeout(() => btnEl.classList.remove("launching"), 600);
  }
}

async function copyUrl(path, btnEl) {
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  const url = `${streamBase}/${encoded}`;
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
    if (j.dest) {
      leftParts.push(`<span class="job-muted">→ ${escapeHtml(j.dest)}</span>`);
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

function updateLiveBar(activeEntries) {
  const bar = $("liveTransferBar");
  const drawerOpen = $("addDrawer").classList.contains("open");
  if (!activeEntries.length || drawerOpen) {
    bar.classList.remove("visible");
    liveBarPrimaryJob = null;
    return;
  }

  const running = activeEntries.find((j) => j.status === "running") || activeEntries[0];
  liveBarPrimaryJob = running;
  const info = !running.filename && running.url ? summarizeUrl(running.url) : null;
  const label = running.filename || (info ? info.label : running.url);

  const subParts = [];
  const st = running.stats;
  if (st) {
    const tilde = st.exact ? "" : "~";
    if (st.percentage != null) subParts.push(`${st.percentage.toFixed(0)}%`);
    else if (st.bytes > 0) subParts.push(`${tilde}${humanSize(st.bytes)}`);
    if (st.speed > 0) subParts.push(`${tilde}${formatSpeed(st.speed)}`);
    if (st.eta != null) subParts.push(`ETA ${formatTimeShort(st.eta)}`);
    else if (st.elapsed != null) subParts.push(formatTimeShort(st.elapsed));
  } else {
    subParts.push(running.external ? `PID ${running.pid}` : running.status);
  }
  if (activeEntries.length > 1) subParts.push(`+${activeEntries.length - 1} more`);

  $("liveBarExtPill").style.display = running.external ? "" : "none";
  $("liveBarTitle").textContent = label;
  $("liveBarTitle").title = running.log || label;
  $("liveBarSub").textContent = subParts.join(" · ");
  bar.classList.add("visible");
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

    const badge = $("activeJobsBadge");
    if (activeCount > 0) {
      badge.textContent = String(activeCount);
      badge.style.display = "inline-flex";
    } else {
      badge.style.display = "none";
    }

    window._activeJobs = activeEntries;
    updateLiveBar(activeEntries);

    if (doneCount > lastDoneJobs || extFinished) {
      loadLibrary();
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
          ? `<button class="btn-stop" type="button" data-job-action="cancel" data-job-id="${escapeHtml(j.id)}" title="${j.status === "running" ? "Stop transfer" : "Remove from queue"}">
               <svg width="9" height="9" viewBox="0 0 12 12" fill="currentColor"><rect x="2" y="2" width="8" height="8" rx="1.5"/></svg>
               <span>${j.status === "running" ? "Stop" : "Cancel"}</span>
             </button>`
          : `<button class="url-chip-btn" type="button" data-job-action="dismiss" data-job-id="${escapeHtml(j.id)}" title="Dismiss" aria-label="Dismiss">
               <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
             </button>`;
        return `
        <div class="job-item">
          <div class="job-head">
            <div style="display:flex; align-items:center; gap:7px; min-width:0; flex:1;">
              ${extBadge}
              <strong title="${escapeHtml(j.filename || j.url)}">${escapeHtml(jobLabel)}</strong>
            </div>
            <div class="job-head-right">
              <span class="job-status ${escapeHtml(j.status)}">${escapeHtml(j.status)}</span>
              ${actionBtn}
            </div>
          </div>
          ${renderJobBody(j)}
        </div>`;
      }).join("");
    }

    const delay = activeCount > 0 ? 2500 : 6000;
    if (document.visibilityState !== "hidden") {
      window._jobsPollTimer = setTimeout(pollJobs, delay);
    }
  } catch {
    if (document.visibilityState !== "hidden") {
      window._jobsPollTimer = setTimeout(pollJobs, 6000);
    }
  }
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") pollJobs();
});

$("liveBarOpenBtn").addEventListener("click", () => setAddDrawer(true));
$("liveBarStopBtn").addEventListener("click", () => {
  if (liveBarPrimaryJob) cancelTransferJob(liveBarPrimaryJob.id, $("liveBarStopBtn"));
});

$("jobsList").addEventListener("click", async (e) => {
  const btn = e.target.closest("button[data-job-action]");
  if (!btn) return;
  const action = btn.dataset.jobAction;
  const jobId = btn.dataset.jobId;
  if (action === "cancel") {
    cancelTransferJob(jobId, btn);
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
    const movie = (window._renderedMovies || [])[Number(btn.dataset.idx)];
    if (!movie) return;
    const action = btn.dataset.action;
    if (action === "play") playMovie(movie, btn);
    else if (action === "copy") copyUrl(movie.path, btn);
    else if (action === "edit") openEditModal(movie);
    else if (action === "details") {
      expandedPath = expandedPath === movie.path ? null : movie.path;
      renderMovies();
    }
    return;
  }

  const row = e.target.closest(".movie-row[data-idx]");
  if (row && !e.target.closest(".movie-details")) {
    selectedIdx = Number(row.dataset.idx);
    renderMovies();
  }
});

$("movieList").addEventListener("dblclick", (e) => {
  if (e.target.closest("button") || e.target.closest(".movie-details")) return;
  const row = e.target.closest(".movie-row[data-idx]");
  if (!row) return;
  const movie = (window._renderedMovies || [])[Number(row.dataset.idx)];
  if (movie) playMovie(movie, row.querySelector(".btn-play"));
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

$("refreshBtn").addEventListener("click", loadLibrary);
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
$("resetDisplayBtn").addEventListener("click", () => {
  editDisplayTouched = false;
  updateEditModalHints();
});
$("closeEditModalBtn").addEventListener("click", closeEditModal);
$("cancelEditBtn").addEventListener("click", closeEditModal);
$("saveEditBtn").addEventListener("click", saveEditModal);
$("editModalBackdrop").addEventListener("click", (e) => {
  if (e.target === $("editModalBackdrop")) closeEditModal();
});
["editTitleInput", "editYearInput", "editRawInput"].forEach((id) => {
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
  const modalOpen = $("editModalBackdrop").classList.contains("open");

  if (e.key === "Escape") {
    if (modalOpen) {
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

  const list = window._renderedMovies || [];
  if (!list.length) return;

  if ((e.key === "e" || e.key === "E") && !inInput && !e.metaKey && !e.ctrlKey && selectedIdx >= 0) {
    e.preventDefault();
    const movie = list[selectedIdx];
    if (movie) openEditModal(movie);
    return;
  }

  if (e.key === "ArrowDown" && (!inInput || document.activeElement === $("searchInput"))) {
    e.preventDefault();
    selectedIdx = Math.min(list.length - 1, selectedIdx + 1);
    renderMovies();
    const el = $("movieList").querySelector(`.movie-row[data-idx="${selectedIdx}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  } else if (e.key === "ArrowUp" && (!inInput || document.activeElement === $("searchInput"))) {
    e.preventDefault();
    selectedIdx = Math.max(0, selectedIdx - 1);
    renderMovies();
    const el = $("movieList").querySelector(`.movie-row[data-idx="${selectedIdx}"]`);
    if (el) el.scrollIntoView({ block: "nearest" });
  } else if (e.key === "Enter" && selectedIdx >= 0 && (!inInput || document.activeElement === $("searchInput"))) {
    e.preventDefault();
    const movie = list[selectedIdx];
    const row = $("movieList").querySelector(`.movie-row[data-idx="${selectedIdx}"]`);
    if (movie) playMovie(movie, row ? row.querySelector(".btn-play") : null);
  }
});

loadLibrary();
pollJobs();
</script>
</body>
</html>
"""


class GWatchHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Keep terminal output clean
        return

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
            self._send_bytes(200, "text/html; charset=utf-8", HTML_PAGE.encode("utf-8"))
            return

        if parsed.path == "/api/library":
            try:
                proc = subprocess.run(
                    ["rclone", "lsjson", "-R", "--files-only", REMOTE],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    check=True,
                )
                raw_items = json.loads(proc.stdout or "[]")
                files = []
                total_bytes = 0
                pending_probes = 0
                for item in raw_items:
                    path = item.get("Path", "")
                    size = int(item.get("Size", 0) or 0)
                    mod_time = item.get("ModTime", "")
                    mime = (item.get("MimeType") or "").lower()
                    total_bytes += size
                    is_video = (
                        Path(path).suffix.lower() in VIDEO_EXTS
                        or mime.startswith("video/")
                        or (size >= 50 * 1024 * 1024 and mime == "application/octet-stream")
                    )
                    cache_key = f"{path}|{size}|{mod_time}"
                    with META_LOCK:
                        meta = META_CACHE.get(cache_key)
                    with OVERRIDES_LOCK:
                        override = OVERRIDES.get(path)
                    probing = False
                    if is_video and meta is None and FFPROBE_BIN:
                        schedule_probe(cache_key, path)
                        probing = True
                        pending_probes += 1
                    files.append({
                        "path": path,
                        "name": item.get("Name", path),
                        "size": size,
                        "modTime": mod_time,
                        "isVideo": is_video,
                        "cacheKey": cache_key,
                        "meta": meta,
                        "override": override,
                        "probing": probing,
                    })
                files.sort(key=lambda x: (not x["isVideo"], x["path"].lower()))
                self._send_json(200, {
                    "remote": REMOTE,
                    "streamBase": f"http://127.0.0.1:{STREAM_PORT}",
                    "hasMpv": MPV_BIN is not None,
                    "hasFfprobe": FFPROBE_BIN is not None,
                    "pendingProbes": pending_probes,
                    "totalBytes": total_bytes,
                    "files": files,
                })
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        if parsed.path == "/api/meta":
            with META_LOCK:
                self._send_json(200, {
                    "meta": dict(META_CACHE),
                    "pending": len(META_INFLIGHT),
                })
            return

        if parsed.path == "/api/space":
            try:
                proc = subprocess.run(
                    ["rclone", "about", DRIVE_REMOTE, "--json"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    check=True,
                )
                self._send_json(200, json.loads(proc.stdout or "{}"))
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

                url = f"http://127.0.0.1:{STREAM_PORT}/{encode_remote_path(rel_path)}"
                print(f"[play] {MPV_BIN} {url}", flush=True)
                popen_kwargs = {
                    "stdout": subprocess.DEVNULL,
                    "stderr": subprocess.DEVNULL,
                }
                if os.name == "nt":
                    popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
                subprocess.Popen([MPV_BIN, url], **popen_kwargs)
                self._send_json(200, {"ok": True, "url": url})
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

                old_dir, old_name = (old_path.rsplit("/", 1) if "/" in old_path else ("", old_path))
                target_path = old_path
                target_name = old_name

                if new_name and new_name != old_name:
                    if "/" in new_name or "\\" in new_name or "\x00" in new_name or new_name in {".", ".."}:
                        self._send_json(400, {"error": "Invalid filename"})
                        return
                    target_path = f"{old_dir}/{new_name}" if old_dir else new_name
                    target_name = new_name

                    # Guard against overwriting an existing file in the same folder
                    folder_remote = f"{REMOTE}{old_dir}" if old_dir else REMOTE
                    chk = subprocess.run(
                        ["rclone", "lsjson", "--files-only", folder_remote],
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                    )
                    if chk.returncode == 0:
                        try:
                            existing = {item.get("Name") for item in json.loads(chk.stdout or "[]")}
                            if target_name in existing:
                                self._send_json(409, {"error": f"'{target_name}' already exists in this folder"})
                                return
                        except Exception:
                            pass

                    mv = subprocess.run(
                        ["rclone", "moveto", f"{REMOTE}{old_path}", f"{REMOTE}{target_path}"],
                        capture_output=True,
                        text=True,
                        encoding="utf-8",
                        errors="replace",
                    )
                    if mv.returncode != 0:
                        err_msg = (mv.stderr or mv.stdout or "rclone moveto failed").strip()
                        self._send_json(500, {"error": err_msg})
                        return

                    migrate_meta_cache_path(old_path, target_path)
                    with OVERRIDES_LOCK:
                        if old_path in OVERRIDES:
                            OVERRIDES[target_path] = OVERRIDES.pop(old_path)

                with OVERRIDES_LOCK:
                    if clear_display:
                        OVERRIDES.pop(target_path, None)
                    elif display_title or display_year:
                        OVERRIDES[target_path] = {
                            "title": display_title,
                            "year": display_year,
                        }
                    final_override = OVERRIDES.get(target_path)
                save_overrides()

                self._send_json(200, {
                    "ok": True,
                    "path": target_path,
                    "name": target_name,
                    "override": final_override,
                })
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})
            return

        self._send_json(404, {"error": "Not found"})


def main():
    global STREAM_PORT, MPV_BIN, FFPROBE_BIN, RCLONE_SERVE_PID

    parser = argparse.ArgumentParser(
        prog="gwatch",
        description="Launch a custom local Web UI to browse movies-crypt: and play in mpv with one click.",
    )
    parser.add_argument("--port", type=int, default=8765, help="Web UI port (default: 8765)")
    parser.add_argument("--stream-port", type=int, default=0, help="Internal rclone HTTP port (default: auto)")
    parser.add_argument("--no-open", action="store_true", help="Do not automatically open the browser")
    args = parser.parse_args()

    if not shutil.which("rclone"):
        print("Error: 'rclone' was not found in PATH.", file=sys.stderr)
        sys.exit(1)

    MPV_BIN = find_mpv()
    FFPROBE_BIN = find_ffprobe()
    load_meta_cache()
    load_overrides()
    ui_port = find_free_port(args.port)
    STREAM_PORT = find_free_port(args.stream_port)

    print("=== gwatch — Encrypted Movie Launcher ===")
    print(f"Remote     : {REMOTE}")
    print(f"Web UI     : http://127.0.0.1:{ui_port}")
    print(f"Stream     : http://127.0.0.1:{STREAM_PORT}")
    print(f"Player     : {MPV_BIN or 'NOT FOUND (install mpv)'}")
    print(f"Metadata   : {FFPROBE_BIN or 'NOT FOUND (install ffmpeg for auto HDR/codec detection)'}")
    print("Press Ctrl + C to stop.\n")

    rclone_proc = subprocess.Popen(
        [
            "rclone", "serve", "http", REMOTE,
            "--addr", f"127.0.0.1:{STREAM_PORT}",
            "--buffer-size", "128M",
            "--dir-cache-time", "2s",
            "--read-only",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    RCLONE_SERVE_PID = rclone_proc.pid

    server = ThreadingHTTPServer(("127.0.0.1", ui_port), GWatchHandler)

    def shutdown(*_):
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)

    if not args.no_open:
        threading.Timer(0.6, lambda: webbrowser.open(f"http://127.0.0.1:{ui_port}")).start()

    try:
        server.serve_forever()
    finally:
        server.server_close()
        stop_all_jobs()
        if rclone_proc.poll() is None:
            rclone_proc.terminate()
            try:
                rclone_proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                rclone_proc.kill()
        print("\nStopped gwatch.")


if __name__ == "__main__":
    main()
