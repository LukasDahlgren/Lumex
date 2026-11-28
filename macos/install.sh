#!/usr/bin/env bash
# Install gmovie streaming commands into ~/.local/bin on macOS (or Linux)

set -euo pipefail

REPO_MACOS_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$REPO_MACOS_DIR/.." && pwd)"
SRC_BIN="$REPO_MACOS_DIR/bin"
TARGET_BIN="$HOME/.local/bin"
APP_DIR="$HOME/Applications/GWatch.app"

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
echo "Installing GWatch.app -> $APP_DIR"
rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>GWatch</string>
  <key>CFBundleDisplayName</key>
  <string>GWatch</string>
  <key>CFBundleIdentifier</key>
  <string>com.lukasdahlgren.gwatch</string>
  <key>CFBundleVersion</key>
  <string>1.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>GWatch</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
PLIST

cat > "$APP_DIR/Contents/MacOS/GWatch" <<EOF
#!/usr/bin/env bash
export PATH="/opt/homebrew/bin:/usr/local/bin:\$HOME/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:\${PATH:-}"

REPO_ROOT="$REPO_ROOT"
UI_PORT="\${GWATCH_PORT:-8765}"
URL="http://127.0.0.1:\${UI_PORT}"
LOG_DIR="\$HOME/.cache/gwatch"
mkdir -p "\$LOG_DIR"

# Start gwatch server silently in the background if not already running
if ! curl -sf --max-time 1 "\$URL/" >/dev/null 2>&1; then
  nohup python3 "\$REPO_ROOT/ui/gwatch.py" --port "\$UI_PORT" --no-open > "\$LOG_DIR/gwatch.log" 2>&1 </dev/null &
  disown 2>/dev/null || true
  for _ in \$(seq 1 40); do
    if curl -sf --max-time 1 "\$URL/" >/dev/null 2>&1; then
      break
    fi
    sleep 0.2
  done
fi

# Open in a standalone frameless app window (Chromium-based browser), or fallback to default browser
for browser in \\
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \\
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \\
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \\
  "/Applications/Chromium.app/Contents/MacOS/Chromium"
do
  if [[ -x "\$browser" ]]; then
    nohup "\$browser" --app="\$URL" >/dev/null 2>&1 </dev/null &
    disown 2>/dev/null || true
    exit 0
  fi
done

open "\$URL"
EOF
chmod +x "$APP_DIR/Contents/MacOS/GWatch"

# Build AppIcon.icns from ui/icon.png using macOS built-in sips + iconutil
ICON_PNG="$REPO_ROOT/ui/icon.png"
if [[ -f "$ICON_PNG" ]] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  TMP_ICONSET="$(mktemp -d)/AppIcon.iconset"
  mkdir -p "$TMP_ICONSET"
  for sz in 16 32 128 256 512; do
    sips -z "$sz" "$sz" "$ICON_PNG" --out "$TMP_ICONSET/icon_${sz}x${sz}.png" >/dev/null 2>&1
    sz2=$((sz * 2))
    if [[ "$sz2" -le 512 ]]; then
      sips -z "$sz2" "$sz2" "$ICON_PNG" --out "$TMP_ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null 2>&1
    fi
  done
  iconutil -c icns "$TMP_ICONSET" -o "$APP_DIR/Contents/Resources/AppIcon.icns" >/dev/null 2>&1 || true
  rm -rf "$(dirname "$TMP_ICONSET")"
fi

echo ""
echo "All done! Available commands:"
echo "  gmovie, gserve, gtv, gplay, gwatch, gupload, gdownload, gls, grm, gencrypt"
echo "Desktop app installed: $APP_DIR (searchable in Spotlight, draggable to Dock)"
echo "Run any command with --help for usage."
