# Phone remote for DLNA playback

**[Interactive phone remote prototype](dlna-phone-remote.html)** · Open the HTML file locally in a browser. It simulates playback with a fictional movie and two TV profiles. No pairing, network access or real playback is involved.

## Try the design without a TV

1. With **Living Room TV** selected, pause and drag the timeline. Check the preview while dragging and the position after release. Try back 10 seconds and forward 30 seconds.
2. Use **Jump to** for an exact time. Try the end at 2:18:00, then replay. A time past the end should leave the dialog open.
3. Change the volume, mute and unmute. The previous level should return. Pick an audio track and subtitles and check the labels.
4. Tap the TV name and switch to **Bedroom TV**. Only playback and volume controls should remain. Switch back to restore the full controls.

These are design assumptions for a future TV. The Samsung UE55MU6195 still needs the checks below. A native TV app and broad TV compatibility are longer-term projects.

## What it would feel like

Start a movie on the TV as usual. Scan a QR code in Lumex TV Sharing, approve the phone on the computer, and open a remote in the phone browser. Pause, jump back 10 seconds, skip ahead 30 seconds, or drag the timeline to a specific scene. Lock the phone and playback continues.

The computer keeps streaming directly to the TV. The phone sends commands to Lumex over the home network. Pair it only for the current sharing session, respect the [existing sharing restrictions](media-safety.md#hardened-tv-sharing-dlna), and revoke access when sharing stops or the network changes.

## Can we seek without restarting the movie?

Lumex serves the video. The TV owns the playback position. The key question is whether the TV also acts as a UPnP **MediaRenderer** that accepts commands through **AVTransport**.

If it does, Lumex could read the position and duration with `GetPositionInfo` and send a single `Seek` when the user releases the slider. Confirm the new position with the TV. Bytes sent are a poor estimate because the TV buffers ahead.

- **Direct playback** is the first thing to try. The [DLNA proxy](../app/src/main/dlna-proxy.ts) forwards byte-range requests, so the TV can jump to another part of an indexed file.
- **Resume, custom start times and transcoding** need separate testing. The proxy accepts time-based requests, but its FFmpeg output disables byte ranges. The [current FFmpeg input](../app/src/main/dlna-transcode.ts) reads from the beginning and discards the video before the target, so a large jump can be slow. Changing **Start at** affects the next stream and cannot move an active one.

## First test at home

1. Share a short, indexed, TV-compatible test clip. Start at zero with no transcoding. Check that the physical remote can seek.
2. On the same network, use a UPnP controller to see whether the Samsung appears as a playback destination. Approve the phone in Lumex if it needs to browse the shared clip.
3. Try controlling playback started on the TV. Then start the same clip from the controller and repeat. The TV may accept commands only in the second case.
4. For each case, check pause, resume, reported position and duration. Jump forward, backward and near the end. Record where playback actually lands and how long it takes. Repeat with a custom start time and with transcoding.

If only controller-started playback works, add **Play on TV** to the phone remote. If precise seeking fails, try Samsung remote buttons for rewind and fast-forward. Only offer a draggable timeline if the TV reliably reports and changes position. Investigate random-access FFmpeg input before relying on restart-at-time as a fallback.
