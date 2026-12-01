"""Own the fallback UI playback proxy and its rclone process."""

import base64
import http.client
import os
import re
import secrets
import shutil
import socket
import subprocess
import threading
import time
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

if __package__:
    from .gwatch_rclone import NO_WINDOW_FLAGS, REMOTE, find_free_port, terminate_proc
else:
    from gwatch_rclone import NO_WINDOW_FLAGS, REMOTE, find_free_port, terminate_proc


STREAM_PORT = 0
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
        terminate_proc(proc)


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
            terminate_proc(proc)
            return False, "Timed out starting local rclone stream server"

        try:
            proxy_port = find_free_port(STREAM_PORT)
            proxy = _PlaybackProxyServer(("127.0.0.1", proxy_port), _PlaybackProxyHandler)
            proxy_port = proxy.server_address[1]
            proxy_thread = threading.Thread(target=proxy.serve_forever, daemon=True)
            proxy_thread.start()
        except Exception as exc:
            terminate_proc(proc)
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


def watch_stream_idle(shutdown_event, has_active_players, has_active_probes):
    global LAST_STREAM_ACTIVITY, STREAM_IDLE_GRACE
    while not shutdown_event.wait(5.0):
        if not is_stream_server_running():
            continue
        probing_active = has_active_probes()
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


def encode_remote_path(rel_path: str) -> str:
    parts = rel_path.split("/")
    return "/".join(urllib.parse.quote(p, safe="") for p in parts)
