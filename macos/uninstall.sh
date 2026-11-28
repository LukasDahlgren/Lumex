#!/usr/bin/env bash
# Uninstall gmovie streaming symlinks from ~/.local/bin

set -euo pipefail

TARGET_BIN="$HOME/.local/bin"
COMMANDS=(gmovie gserve gtv gplay gwatch gupload gdownload gls grm gencrypt)

for cmd in "${COMMANDS[@]}"; do
  if [[ -L "$TARGET_BIN/$cmd" ]]; then
    rm "$TARGET_BIN/$cmd"
    echo "Removed $TARGET_BIN/$cmd"
  fi
done

echo "Done! (Your rclone config and repo files were not touched.)"
