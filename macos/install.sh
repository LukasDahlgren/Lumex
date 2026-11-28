#!/usr/bin/env bash
# Install gmovie streaming commands into ~/.local/bin on macOS (or Linux)

set -euo pipefail

REPO_MACOS_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC_BIN="$REPO_MACOS_DIR/bin"
TARGET_BIN="$HOME/.local/bin"

COMMANDS=(gmovie gserve gtv gplay gwatch gupload gdownload gls grm gencrypt)

mkdir -p "$TARGET_BIN"
chmod +x "$SRC_BIN"/_gcommon.sh

for cmd in "${COMMANDS[@]}"; do
  chmod +x "$SRC_BIN/$cmd"
  ln -sf "$SRC_BIN/$cmd" "$TARGET_BIN/$cmd"
  echo "Linked $cmd -> $TARGET_BIN/$cmd"
done

# Ensure ~/.local/bin is in PATH in ~/.zshrc (macOS default shell)
PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'
SHELL_RC="$HOME/.zshrc"
if [[ "${SHELL:-}" == *"bash"* ]]; then
  SHELL_RC="$HOME/.bash_profile"
fi

if [[ ! -f "$SHELL_RC" ]] || ! grep -Fq '.local/bin' "$SHELL_RC"; then
  printf '\n# Encrypted Google Drive streaming commands\n%s\n' "$PATH_LINE" >> "$SHELL_RC"
  echo ""
  echo "Added ~/.local/bin to PATH in $SHELL_RC"
  echo "Run: source $SHELL_RC   (or open a new terminal)"
fi

echo ""
echo "Checking dependencies..."
if command -v rclone >/dev/null 2>&1; then
  echo "  [OK] rclone: $(rclone version | head -n 1)"
else
  echo "  [MISSING] rclone -> install with: brew install rclone"
fi

if command -v mpv >/dev/null 2>&1; then
  echo "  [OK] mpv: $(mpv --version | head -n 1)"
else
  echo "  [MISSING] mpv -> install with: brew install mpv"
fi

echo ""
echo "All done! Available commands:"
echo "  gmovie, gserve, gtv, gplay, gwatch, gupload, gdownload, gls, grm, gencrypt"
echo "Run any command with --help for usage."
