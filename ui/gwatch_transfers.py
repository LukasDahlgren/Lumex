"""Own the fallback UI transfer queue and external rclone job tracking."""

import csv
import json
import os
import queue
import re
import shlex
import signal
import subprocess
import threading
import time
import urllib.parse
import urllib.request
import uuid

if __package__:
    from . import gwatch_playback
    from .gwatch_rclone import NO_WINDOW_FLAGS, REMOTE, find_free_port, terminate_proc
else:
    import gwatch_playback
    from gwatch_rclone import NO_WINDOW_FLAGS, REMOTE, find_free_port, terminate_proc


JOBS = {}
JOB_PROCS = {}
JOB_RC_ADDRS = {}
JOB_QUEUE = queue.Queue()
JOBS_LOCK = threading.Lock()
JOB_WORKER_STARTED = False
EXT_PROC_CACHE = {}
EXT_SCAN_LOCK = threading.Lock()
EXT_SCAN_RESULT = {"ts": 0.0, "jobs": {}}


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
        threading.Thread(target=terminate_proc, args=(proc,), daemon=True).start()
    return True, "cancelled"


def stop_all_jobs():
    with JOBS_LOCK:
        procs = list(JOB_PROCS.values())
        for job in JOBS.values():
            if job["status"] in ("queued", "running"):
                job["status"] = "cancelled"
    for proc in procs:
        terminate_proc(proc)


def has_active_jobs() -> bool:
    with JOBS_LOCK:
        if any(p.poll() is None for p in JOB_PROCS.values()):
            return True
        return any(j.get("status") in ("queued", "running") for j in JOBS.values())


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
    stream_pid = gwatch_playback.RCLONE_SERVE_PID
    if stream_pid:
        pids.add(stream_pid)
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
        job_id, url, filename, dest, cookie, on_complete = JOB_QUEUE.get()
        try:
            with JOBS_LOCK:
                job = JOBS.get(job_id)
                if not job or job["status"] == "cancelled":
                    continue
            run_copyurl_job(job_id, url, filename, dest, cookie, on_complete)
        finally:
            JOB_QUEUE.task_done()


def run_copyurl_job(job_id: str, url: str, filename: str, dest: str, cookie: str, on_complete):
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
                terminate_proc(proc)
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
            on_complete(rel_path, final_size)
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


def list_jobs() -> dict:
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
    return merged


def enqueue_copyurl(url: str, filename: str, dest: str, cookie: str, on_complete) -> str:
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
    JOB_QUEUE.put((job_id, url, filename, dest, cookie, on_complete))
    return job_id


def dismiss_job(job_id: str):
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if job and job["status"] not in ("running", "queued"):
            JOBS.pop(job_id, None)
