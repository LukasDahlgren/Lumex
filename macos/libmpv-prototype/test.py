#!/usr/bin/env python3
"""Exercise the real native window, renderer and audio device with local media."""
import json
from pathlib import Path
import subprocess
import tempfile

root = Path(__file__).resolve().parent
subprocess.run([str(root / 'build.sh')], check=True)
build = root / 'build'
executable = build / 'GWatch Playback Prototype.app/Contents/MacOS/GWatchPlaybackPrototype'
with tempfile.TemporaryDirectory(prefix='self-test-', dir=build) as temp:
    report = Path(temp) / 'report.json'
    snapshot = Path(temp) / 'frame.png'
    result = subprocess.run([
        str(executable), '--self-test', '--report', str(report), '--snapshot', str(snapshot),
    ], capture_output=True, text=True, timeout=30)
    (build / 'test.log').write_text(result.stdout + result.stderr)
    if report.exists():
        (build / 'report.json').write_bytes(report.read_bytes())
    if snapshot.exists():
        (build / 'frame.png').write_bytes(snapshot.read_bytes())
    assert result.returncode == 0, result.stdout + result.stderr
    checks = json.loads(report.read_text())
    assert len(checks) == 16 and all(checks.values()), checks
    assert snapshot.read_bytes().startswith(b'\x89PNG\r\n\x1a\n')
    assert 'not being called or stuck' not in result.stderr, result.stderr
    assert (build / 'GWatch Playback Prototype.app/Contents/Resources/gwatch-controls.lua').read_bytes() == (root.parent.parent / 'app/src/mpv/gwatch-controls.lua').read_bytes()
    assert 'Lua error' not in result.stderr and 'stack traceback' not in result.stderr, result.stderr
    print(f'Passed {len(checks)} native SDR playback and window checks.')
    print(f'Report: {build / "report.json"}')
    print(f'Rendered frame: {build / "frame.png"}')
