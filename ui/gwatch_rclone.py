"""Shared rclone configuration and subprocess helpers for the fallback UI."""

import os
import socket
import subprocess

# Hide console windows for background tools launched by the desktop app.
NO_WINDOW_FLAGS = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0

REMOTE_NAME = os.environ.get("GMOVIE_REMOTE", "movies-crypt").rstrip(":")
DRIVE_NAME = os.environ.get("GMOVIE_DRIVE_REMOTE", "gdrive").rstrip(":")
REMOTE = f"{REMOTE_NAME}:"
DRIVE_REMOTE = f"{DRIVE_NAME}:"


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


def terminate_proc(proc: subprocess.Popen):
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
