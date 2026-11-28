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
unset ELECTRON_RUN_AS_NODE

REPO_ROOT="$REPO_ROOT"
APP_SRC_DIR="\$REPO_ROOT/app"

# Prefer the native Electron desktop app if packaged or built
for electron_app in "\$APP_SRC_DIR"/release/mac*/GWatch.app; do
  if [[ -d "\$electron_app" ]]; then
    open -a "\$electron_app"
    exit 0
  fi
done

if [[ -f "\$APP_SRC_DIR/dist/main/index.js" && -x "\$APP_SRC_DIR/node_modules/.bin/electron" ]]; then
  nohup "\$APP_SRC_DIR/node_modules/.bin/electron" "\$APP_SRC_DIR" >/dev/null 2>&1 </dev/null &
  disown 2>/dev/null || true
  exit 0
fi

# Fallback to the Python gwatch.py local Web UI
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
PROFILE_DIR="\$HOME/.cache/gwatch/browser-profile"
mkdir -p "\$PROFILE_DIR"

PREFS_FILE="\$PROFILE_DIR/Default/Preferences"
HAS_SAVED_PLACEMENT=0
if [[ -f "\$PREFS_FILE" ]] && grep -q '"app_window_placement"' "\$PREFS_FILE" 2>/dev/null; then
  HAS_SAVED_PLACEMENT=1
fi

CUSTOM_SIZE=0
WIN_W=1280
WIN_H=860
if [[ "\${GWATCH_WIDTH:-}" =~ ^[0-9]+$ ]]; then
  WIN_W="\$GWATCH_WIDTH"
  CUSTOM_SIZE=1
fi
if [[ "\${GWATCH_HEIGHT:-}" =~ ^[0-9]+$ ]]; then
  WIN_H="\$GWATCH_HEIGHT"
  CUSTOM_SIZE=1
fi

WIN_X=""
WIN_Y=""
if command -v osascript >/dev/null 2>&1; then
  SCREEN_INFO="\$(osascript -l JavaScript -e 'ObjC.import("AppKit"); var s = \$.NSScreen.mainScreen; var f = s.frame; var v = s.visibleFrame; var topY = Math.round(f.size.height - (v.origin.y + v.size.height)); [Math.round(v.origin.x), topY, Math.round(v.size.width), Math.round(v.size.height)].join(",");' 2>/dev/null || true)"
  if [[ "\$SCREEN_INFO" =~ ^-?[0-9]+,-?[0-9]+,[0-9]+,[0-9]+$ ]]; then
    IFS=',' read -r WORK_X WORK_Y WORK_W WORK_H <<< "\$SCREEN_INFO"
    MAX_W=\$(( WORK_W * 90 / 100 ))
    MAX_H=\$(( WORK_H * 88 / 100 ))
    (( WIN_W > MAX_W )) && WIN_W=\$MAX_W
    (( WIN_H > MAX_H )) && WIN_H=\$MAX_H
    WIN_X=\$(( WORK_X + (WORK_W - WIN_W) / 2 ))
    WIN_Y=\$(( WORK_Y + (WORK_H - WIN_H) / 2 ))
  fi
fi

if [[ "\$CUSTOM_SIZE" -eq 1 ]]; then
  APP_URL="\${URL}/?app=1&w=\${WIN_W}&h=\${WIN_H}"
else
  APP_URL="\${URL}/?app=1"
fi

for browser in \\
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \\
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \\
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge" \\
  "/Applications/Chromium.app/Contents/MacOS/Chromium"
do
  if [[ -x "\$browser" ]]; then
    BROWSER_ARGS=(
      "--user-data-dir=\$PROFILE_DIR"
      "--no-first-run"
      "--no-default-browser-check"
      "--app=\$APP_URL"
    )
    if [[ "\$CUSTOM_SIZE" -eq 1 || "\$HAS_SAVED_PLACEMENT" -eq 0 ]]; then
      BROWSER_ARGS+=("--window-size=\${WIN_W},\${WIN_H}")
      if [[ -n "\$WIN_X" && -n "\$WIN_Y" ]]; then
        BROWSER_ARGS+=("--window-position=\${WIN_X},\${WIN_Y}")
      fi
    fi
    nohup "\$browser" "\${BROWSER_ARGS[@]}" >/dev/null 2>&1 </dev/null &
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
