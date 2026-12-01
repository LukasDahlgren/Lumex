#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
mpv_prefix="${MPV_PREFIX:-}"
if [[ -z "$mpv_prefix" ]]; then
  if [[ -f /opt/homebrew/include/mpv/client.h ]]; then mpv_prefix=/opt/homebrew
  elif [[ -f /usr/local/include/mpv/client.h ]]; then mpv_prefix=/usr/local
  else echo 'libmpv was not found. Set MPV_PREFIX to its installation prefix.' >&2; exit 1
  fi
fi
bundle="$PWD/build/GWatch Playback Prototype.app"
mkdir -p "$bundle/Contents/MacOS" "$bundle/Contents/Resources"
xcrun clang -fobjc-arc -Wall -Wextra -Wno-unused-parameter \
  -framework Cocoa -framework OpenGL -I"$mpv_prefix/include" -L"$mpv_prefix/lib" \
  -Wl,-rpath,"$mpv_prefix/lib" main.m -lmpv -o "$bundle/Contents/MacOS/GWatchPlaybackPrototype"
cp ../../app/src/mpv/gwatch-controls.lua "$bundle/Contents/Resources/gwatch-controls.lua"
cp host-controls.lua "$bundle/Contents/Resources/host-controls.lua"
cat > "$bundle/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>GWatchPlaybackPrototype</string>
<key>CFBundleIdentifier</key><string>com.lukasdahlgren.gwatch.playback-prototype</string>
<key>CFBundleName</key><string>GWatch Playback Prototype</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
if [[ ! -f "$bundle/Contents/Resources/sdr-fixture.mp4" ]]; then
  ffmpeg -nostdin -v error -f lavfi -i 'testsrc2=size=640x360:rate=30' \
    -f lavfi -i 'sine=frequency=440:sample_rate=48000' -t 60 \
    -c:v libx264 -pix_fmt yuv420p -crf 23 -c:a aac -af volume=0.1 \
    -movflags +faststart "$bundle/Contents/Resources/sdr-fixture.mp4"
fi
printf '%s\n' "$bundle"
