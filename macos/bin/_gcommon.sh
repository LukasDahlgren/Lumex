#!/usr/bin/env bash
# Shared helpers for gmovie streaming scripts (macOS / Linux)

set -euo pipefail

GMOVIE_REMOTE="${GMOVIE_REMOTE:-movies-crypt}"
GMOVIE_DRIVE_REMOTE="${GMOVIE_DRIVE_REMOTE:-gdrive}"
GMOVIE_PORT="${GMOVIE_PORT:-8080}"
GMOVIE_DLNA_NAME="${GMOVIE_DLNA_NAME:-My Movies}"

REMOTE="${GMOVIE_REMOTE%:}:"
DRIVE_REMOTE="${GMOVIE_DRIVE_REMOTE%:}:"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LIBRARY_CACHE_PATH="${REPO_ROOT}/library-cache.json"

if [[ -t 1 ]]; then
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_GRAY=$'\033[90m'
  C_BOLD=$'\033[1m'
  C_RESET=$'\033[0m'
else
  C_CYAN="" C_GREEN="" C_YELLOW="" C_RED="" C_GRAY="" C_BOLD="" C_RESET=""
fi

info() { printf "%s%s%s\n" "$C_CYAN" "$*" "$C_RESET"; }
ok()   { printf "%s%s%s\n" "$C_GREEN" "$*" "$C_RESET"; }
warn() { printf "%s%s%s\n" "$C_YELLOW" "$*" "$C_RESET" >&2; }
err()  { printf "%sError: %s%s\n" "$C_RED" "$*" "$C_RESET" >&2; }
dim()  { printf "%s%s%s\n" "$C_GRAY" "$*" "$C_RESET"; }

require_rclone() {
  if ! command -v rclone >/dev/null 2>&1; then
    err "'rclone' was not found in PATH."
    echo "Install it on macOS with: brew install rclone" >&2
    exit 1
  fi
}

get_rclone_rc_port() {
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1",0)); print(s.getsockname()[1]); s.close()' 2>/dev/null || true
  fi
}

require_mpv() {
  if ! command -v mpv >/dev/null 2>&1; then
    err "'mpv' was not found in PATH."
    echo "Install it on macOS with: brew install mpv" >&2
    exit 1
  fi
}

read_cached_movies() {
  if [[ -f "$LIBRARY_CACHE_PATH" ]] && command -v python3 >/dev/null 2>&1; then
    python3 - "$LIBRARY_CACHE_PATH" <<'PY' 2>/dev/null || true
import json, sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    for it in sorted(data.get("files") or [], key=lambda x: str(x.get("Path", "")).lower()):
        p = str(it.get("Path") or "").strip()
        if p:
            print(p)
except Exception:
    pass
PY
  fi
}

sync_library_cache() {
  local raw_json
  raw_json="$(rclone lsjson -R --files-only --fast-list "$REMOTE" 2>/dev/null || true)"
  [[ -z "$raw_json" ]] && return 0
  if command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
from datetime import datetime, timezone
from pathlib import Path

cache_path = Path(sys.argv[1])
remote = sys.argv[2]
raw_items = json.loads(sys.stdin.read() or "[]")
files = []
for it in raw_items:
    p = str(it.get("Path") or "").lstrip("/")
    if not p:
        continue
    files.append({
        "Path": p,
        "Name": str(it.get("Name") or p.rsplit("/", 1)[-1]),
        "Size": max(0, int(it.get("Size") or 0)),
        "ModTime": str(it.get("ModTime") or ""),
        "MimeType": str(it.get("MimeType") or ""),
    })
space = None
if cache_path.exists():
    try:
        prev = json.loads(cache_path.read_text(encoding="utf-8"))
        if isinstance(prev.get("space"), dict):
            space = prev["space"]
    except Exception:
        pass
payload = {
    "version": 1,
    "remote": remote,
    "syncedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "seededFromMeta": False,
    "space": space,
    "files": files,
}
tmp = cache_path.with_suffix(".tmp")
tmp.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
tmp.replace(cache_path)
for f in sorted(files, key=lambda x: x["Path"].lower()):
    print(f["Path"])
' "$LIBRARY_CACHE_PATH" "$REMOTE" <<<"$raw_json" 2>/dev/null || true
  else
    rclone lsf -R --files-only --fast-list "$REMOTE" 2>/dev/null | sort
  fi
}

remove_library_cache_item() {
  local target="${1#/}"
  if [[ -f "$LIBRARY_CACHE_PATH" && -n "$target" ]] && command -v python3 >/dev/null 2>&1; then
    python3 - "$LIBRARY_CACHE_PATH" "$target" <<'PY' 2>/dev/null || true
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
target = sys.argv[2]
data = json.loads(p.read_text(encoding="utf-8"))
files = data.get("files") or []
data["files"] = [f for f in files if f.get("Path") != target]
tmp = p.with_suffix(".tmp")
tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
tmp.replace(p)
PY
  fi
}

# Resolve a movie path from local library-cache.json; only --refresh scans Drive.
# Prints the selected remote relative path to stdout.
pick_movie() {
  local query="${1:-}"
  local force_refresh="${2:-0}"
  local files=()
  local line

  if [[ "$force_refresh" == "1" ]]; then
    while IFS= read -r line; do
      [[ -n "$line" ]] && files+=("$line")
    done < <(sync_library_cache)
  else
    while IFS= read -r line; do
      [[ -n "$line" ]] && files+=("$line")
    done < <(read_cached_movies)
  fi

  if [[ ${#files[@]} -eq 0 ]]; then
    err "No cached movies. Click Sync Drive in GWatch or run 'gls --refresh' to scan Drive explicitly."
    return 1
  fi

  local matches=()
  if [[ -n "$query" ]]; then
    local q_lower
    q_lower="$(printf '%s' "$query" | tr '[:upper:]' '[:lower:]')"
    for f in "${files[@]}"; do
      if [[ "$f" == "$query" ]]; then
        printf '%s\n' "$f"
        return 0
      fi
      local f_lower
      f_lower="$(printf '%s' "$f" | tr '[:upper:]' '[:lower:]')"
      if [[ "$f_lower" == *"$q_lower"* ]]; then
        matches+=("$f")
      fi
    done

    if [[ ${#matches[@]} -eq 0 ]]; then
      err "No movie matching '$query' found in ${REMOTE}"
      return 1
    elif [[ ${#matches[@]} -eq 1 ]]; then
      printf '%s\n' "${matches[0]}"
      return 0
    fi
  else
    matches=("${files[@]}")
  fi

  # Use fzf if installed and interactive
  if command -v fzf >/dev/null 2>&1 && [[ -t 0 ]]; then
    local chosen
    chosen="$(printf '%s\n' "${matches[@]}" | fzf --height=40% --reverse --prompt="Movie > ")" || return 1
    printf '%s\n' "$chosen"
    return 0
  fi

  # Fallback numbered menu (to stderr so stdout stays clean)
  printf "%sSelect a movie:%s\n" "$C_CYAN" "$C_RESET" >&2
  local i=1
  for f in "${matches[@]}"; do
    printf "  %s[%d]%s %s\n" "$C_YELLOW" "$i" "$C_RESET" "$f" >&2
    ((i++))
  done

  local choice
  while true; do
    printf "Enter number (1-%d, or q to cancel): " "${#matches[@]}" >&2
    read -r choice
    [[ "$choice" == "q" || "$choice" == "Q" ]] && return 1
    if [[ "$choice" =~ ^[0-9]+$ ]] && (( choice >= 1 && choice <= ${#matches[@]} )); then
      printf '%s\n' "${matches[$((choice - 1))]}"
      return 0
    fi
    warn "Invalid selection."
  done
}

url_encode_path() {
  local path="$1"
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe="/"))' "$path"
  else
    # Minimal fallback for spaces
    printf '%s' "$path" | sed 's/ /%20/g; s/#/%23/g; s/?/%3F/g'
  fi
}

human_size() {
  local bytes="$1"
  awk -v b="$bytes" 'BEGIN {
    split("B KB MB GB TB", u, " ")
    i = 1
    while (b >= 1024 && i < 5) { b /= 1024; i++ }
    if (i == 1) printf "%d %s", b, u[i]
    else printf "%.2f %s", b, u[i]
  }'
}
