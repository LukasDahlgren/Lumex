# macOS playback start-up

What Windows gained in the December 2026 start-up latency work, what already reaches macOS, and what is left to do so a Drive movie starts as quickly on a Mac. Playback stays memory-only on both platforms (no VFS disk cache), so every item below keeps preloaded data small and in memory.

Status as of 2026-12-05. None of the macOS items have been measured on a Mac yet.

## Where Windows time went

A traced Windows run (`npm run dev -- --trace-playback`) took 5.5–7 s from confirming the HDR or resume prompt to the first frame. It broke down roughly like this:

| Step | Time | Notes |
| --- | --- | --- |
| rclone stream server start | 1.2 s | Only when the server is not already running |
| Separate header check request | 0.45–1.0 s | Made before the player launches |
| Player start | ~1.0 s | Sandboxed native player and libmpv |
| Range at the start of the file | ~0.5 s | |
| Range at the Matroska Cues (seek index) near the end | ~1.0 s | MKV only |
| Range back near the start | ~0.9 s | Plus another ~1.0 s when mpv's start-at-0 seek reopened it |
| Decode to the first frame | ~0.7 s | |

Each Drive range open costs roughly a full second, and the steps ran one after another. These costs come from Drive and rclone, so a Mac should see similar numbers.

## Already in place on macOS

- **Stream server starts during the prompt.** `lumex:playMovie` starts rclone while the resume or HDR prompt is open. This is shared code. No movie range is requested until playback is confirmed.
- **Prewarmed player helper.** `prewarmNativePlayer` keeps an idle `LumexPlayerHelper` scoped to the stream port. It starts when the stream server starts and again after a movie closes. Because the server now starts at Play, the helper also prewarms during the prompt.
- **Persistent shader cache.** The helper's GPU shader cache lives in `~/Library/Caches/Lumex/player-cache`, so it survives between launches. On Windows the cache is lost with each sandbox workspace.
- **Timing traces.** The `[+Nms]` timeline, the stream server marks, and the mpv event lines are shared. The `broker ...` lines exist only on Windows.

## What is left for macOS

In priority order.

### 1. Move the head cache and Cues prefetch into the loopback stream proxy

**Status (2026-12-06): done, tests only.** `playback-range-cache.ts` implements this in the proxy for every player. The first 4 MiB of the two most recent targets stay in memory, so a second play of the same movie while the stream server runs also skips the start-of-file request. Not yet measured on Drive.

**Gap.** On Windows these live in `WindowsMediaBroker` (`windows-media-broker.ts`), which sits between Lumex and the sandboxed player:

- the header check runs on the first bytes the player reads;
- the first 4 MiB and the range stream that continues them stay in memory;
- a Matroska file's Cues are requested from the SeekHead in parallel with the start of the file.

The macOS helper's mpv reads the loopback HTTP stream itself, so none of this applies. An MKV on a Mac still pays three sequential Drive range opens before the first frame.

**Plan.** Implement the same logic per playback target in the playback proxy in `rclone.ts`. All players, and both platforms, read through that proxy.

- Keep an in-memory head buffer of up to 4 MiB per active target, filled from the first upstream response. Serve ranges inside it from memory.
- Keep the upstream response that continues the head open for a short time (15 s on Windows) when the player jumps elsewhere. Resume from it when the player returns.
- Parse the SeekHead from the head buffer (`matroskaCuesOffset` already exists) and open the Cues range in parallel. Serve it when the player asks for that offset.
- Release everything when the target is unregistered or the stream server stops.

Once the proxy does this, the Windows broker's own head cache and prefetch become redundant and can be simplified. The broker's header check should stay: it guarantees the sandboxed player never receives unchecked bytes.

**Expected saving:** about 1–2 s per MKV play on macOS. Mostly 0 on Windows, which already has it in the broker.

### 2. Reuse the header check bytes on macOS

**Status (2026-12-06): partly done.** The header check request now fills the proxy's head cache, so the player's first read and the Cues prefetch no longer wait on separate Drive requests. The check still runs before the helper receives the URL; overlapping the two is not done.

**Gap.** macOS still calls `assertMediaSource` on the stream URL before launching the player. That is a separate HTTP request for the first 4 KiB, and it costs 0.45–1.0 s of Drive time before the player gets the URL.

**Plan.** With item 1 in place, this request fills the proxy's head buffer, so the player's first read is served from memory and the check costs nothing extra. Also start the check in parallel with handing the URL to the prewarmed helper, and only send `load` once it passes. The helper may start, but it must not receive the URL until then.

**Expected saving:** 0.45–1.0 s per play.

### 3. Prewarm the helper before the stream server exists

**Status (2026-12-06): partly done.** Opening a Drive movie's page, or hovering or focusing a Play button in the library, calls `lumex:prewarmStream` (at most every 15 s). That starts rclone and, through the server-started listener, the helper, with no movie registered or read. The idle watchdog stops both after 60 s if nothing plays. A Play with no such signal first (for example from Transfers) still waits for both.

**Gap.** `prewarmNativePlayer` needs the stream proxy port, because the Seatbelt profile allows only that loopback port. When rclone has stopped after its 60 s idle timeout, the helper cannot prewarm until Play starts the server again. A play with no prompt then waits for both.

**Options:**

- Keep the playback proxy listening on a stable port for the app's lifetime, even while rclone is stopped. Then the helper can stay prewarmed independently. The proxy is a Node HTTP server and costs almost nothing idle.
- Or prewarm as soon as the stream server starts at Play (already the case) and accept the cost only on plays with no prompt.

**Expected saving:** about 1 s on plays with no prompt after an idle period. Measure the helper's idle memory first; Windows measured about 55 MiB private for its hidden player.

### 4. Check that the player opens in front

**Gap.** On Windows, a player started in the background opened behind the library after the HDR prompt. It is now raised above other windows when shown and focused at show time, not at load. The macOS helper is activated through AppKit (`focusPlayerWindow`) once its window reports that it is visible and fullscreen (`openingFocusPending` in `native-mac-player.ts`). Nobody has checked whether a prewarmed helper appears behind the library on a Mac.

**Check.** Play an HDR-tagged Drive movie on a Mac, answer the HDR prompt, and watch whether the player window opens in front while the movie is still loading. If not, activate the helper when `load` is sent, not after the window reaches fullscreen.

### 5. Avoid the start-at-0 seek

**Gap.** Lumex always passes an explicit start position, even 0. mpv then seeks right after `file-loaded`. On Windows this cost one extra range open in one trace, until the head cache absorbed it. Without item 1, macOS still pays it.

**Plan.** Omit the start option when the position is 0, on both platforms. Check that `seek` no longer appears right after `file-loaded` in the trace.

**Expected saving:** up to about 1 s on some plays without item 1, and nothing measurable with it.

## How to measure on a Mac

From `app/`:

1. Run `npm run dev -- --trace-playback`.
2. Play a Drive MKV four ways:
   - as the first play after launch;
   - as a second play within 60 s;
   - from the beginning;
   - resumed mid-file.
3. Copy the `[playback-trace]` lines from `app.log` in the Lumex diagnostics folder (`.lumex-dev/diagnostics` in a source checkout).
4. Read the `[+Nms]` offsets. Check the gaps between:
   - `final playback confirmation accepted`
   - `remote header check`
   - `cold`/`reused` `mpv ... file loaded`
   - `playback started (first playback-restart)`
5. The `stream GET bytes=...` lines show each range the player opened and how long Drive took to answer.

Record the results and any new checks in [platform-verification.md](platform-verification.md).
