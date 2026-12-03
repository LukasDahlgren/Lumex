"""Run from app/: python3 tests/native-subtitle-render.py (requires mpv and ffmpeg)."""
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time

app = Path(__file__).resolve().parents[1]
with tempfile.TemporaryDirectory(prefix="lumex-subtitle-render-") as temporary:
    root = Path(temporary)
    subtitle = root / "fixture.srt"
    subtitle.write_text("1\n00:00:00,000 --> 00:00:15,000\nSUBTITLE RENDER CHECK\n")
    media = root / "fixture.mkv"
    subprocess.run([
        "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i",
        "color=size=640x360:rate=24:duration=16", "-i", str(subtitle),
        "-map", "0:v", "-map", "1:s", "-c:v", "libx264", "-preset", "ultrafast",
        "-c:s", "srt", str(media),
    ], check=True)
    ipc = str(root / "mpv.sock")
    player = subprocess.Popen([
        "mpv", "--config-dir=" + temporary, "--vo=null", "--ao=null", "--pause=yes",
        "--start=6", "--idle=yes", "--sid=no", "--sub-visibility=no",
        "--sub-font=Inter", "--sub-fonts-dir=" + str(app / "fonts"), "--msg-level=sub/ass=trace",
        "--demuxer-mkv-subtitle-preroll=yes", "--demuxer-mkv-subtitle-preroll-secs=10",
        "--input-ipc-server=" + ipc, "--script=" + str(app / "src/mpv/lumex-controls.lua"), str(media),
    ], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    try:
        deadline = time.monotonic() + 5
        while not Path(ipc).exists():
            assert time.monotonic() < deadline, "mpv IPC did not start"
            time.sleep(0.05)
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(5)
            connection.connect(ipc)
            with connection.makefile("rb") as reader:
                def command(arguments):
                    connection.sendall((json.dumps({"command": arguments, "request_id": 1}) + "\n").encode())
                    while True:
                        response = json.loads(reader.readline())
                        if response.get("request_id") == 1:
                            if arguments[0] == "get_property" and response["error"] == "property unavailable":
                                return None
                            assert response["error"] == "success", response
                            return response.get("data")

                deadline = time.monotonic() + 5
                while command(["get_property", "playback-time"]) is None:
                    assert time.monotonic() < deadline, "fixture did not load"
                    time.sleep(0.05)
                # Mirror explicit embedded-track selection while paused mid-cue.
                command(["set_property", "sid", 1])
                command(["set_property", "sub-visibility", True])
                command(["seek", "0", "relative+exact"])
                deadline = time.monotonic() + 5
                while command(["get_property", "sub-text"]) != "SUBTITLE RENDER CHECK":
                    assert time.monotonic() < deadline, "subtitle cue did not decode"
                    time.sleep(0.05)
                screenshot = root / "render.png"
                command(["screenshot-to-file", str(screenshot), "subtitles"])
                pixels = subprocess.check_output([
                    "ffmpeg", "-nostdin", "-v", "error", "-i", str(screenshot),
                    "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1",
                ])
                assert sum(value > 180 for value in pixels) > 100, "subtitle text was not drawn"
                assert command(["get_property", "pause"]) is True, "selection must preserve pause"
                assert abs(command(["get_property", "playback-time"]) - 6) < 0.1
                command(["quit"])
        print("Native subtitle render passed: resumed MKV, paused track selection, cue decoding and visible pixels.")
    finally:
        if player.poll() is None:
            player.terminate()
        output = player.communicate(timeout=5)[0]
        assert b"Inter-Regular" in output, output.decode()
        assert b"Lua error" not in output and b"stack traceback" not in output, output.decode()
