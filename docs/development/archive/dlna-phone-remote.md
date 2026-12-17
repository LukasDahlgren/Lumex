# Lumex Web Player and phone remote

> **Archived.** This is a pre-implementation proposal, superseded by the shipped Web Sharing feature and the Tizen TV app. Kept for historical reference only.

**Design proposal.** Start Web Sharing on a Mac or Windows PC, open `lumex.local` on a second screen and control playback from a phone. The desktop app would host the library, player and remote on the local network. The first target is Safari on a second MacBook.

Lumex already has native mpv playback and DLNA TV Sharing. The browser player, pairing service, named addresses and live remote controls still need implementation. Keep native playback for broad format support and DLNA for TVs and VLC. A dedicated Android TV app and wider TV testing can come later.

**[Interactive phone remote prototype](dlna-phone-remote.html)** · Open the HTML file locally in a browser. It simulates playback with a fictional movie and two TV profiles. No pairing, network access or real playback is involved.

## Match the Lumex desktop app

The web player should look and feel like the Lumex desktop app from the library through fullscreen playback. Follow the [Lumex design guide](../../../design.md) and reuse the [desktop styles](../../../app/src/renderer/styles.css) for colors, typography, spacing and controls.

Keep the familiar sidebar, poster grid, Continue Watching shelf and movie details layout. During playback, match the app's timeline, icons, control placement and audio and subtitle menus wherever the browser allows. Adapt the layout and touch targets to the screen size while keeping the same labels and visual hierarchy.

## Watching a movie

1. **On the host**, turn on Web Sharing and choose which movies to share. Lumex displays a temporary six-digit pairing code.
2. **On the receiving device**, open `lumex.local` and enter the code once. A valid code approves this browser immediately, with no second prompt on the host. Browse posters, search, open movie details or resume from Continue Watching.
3. **On the phone**, open `lumex.local/remote` and use a fresh code, or scan a one-use QR code on the paired screen. Choose the screen by name and select **Play on MacBook**. The phone is optional.
4. **Next time**, start sharing and reopen the saved bookmarks. A paired screen at `lumex.local/player` can wait at **Ready to play** while the phone chooses a movie. If the browser needs a local gesture for [audible playback](https://developer.mozilla.org/en-US/docs/Web/Media/Guides/Autoplay) or [fullscreen](https://developer.mozilla.org/en-US/docs/Web/API/Element/requestFullscreen), offer a single **Play fullscreen** button on that screen.

The receiving device needs a browser with JavaScript and video playback, a decoder for the delivered format and enough sustained network bandwidth for bitrate peaks. It needs no Lumex installation, VLC, Drive login or copy of the complete movie. Only the host needs internet access to fetch Drive media. No external web hosting or new account is planned.

### What runs where

| Component | Responsibility |
| --- | --- |
| Lumex desktop host | Serve the pages and approved library, fetch and decrypt ranges, prepare media, route commands and save progress. Keep Drive credentials, keys and internal playback endpoints on the host. |
| Receiving browser | Play the stream with the browser's video decoder. Report the active movie, position, duration, buffering, playback state and supported controls to the host. |
| Phone browser | Browse the shared library, choose a screen and send commands through the host. Display the receiver's confirmed state. Locking or disconnecting the phone leaves playback running. |

Use the receiver's playback clock for Continue Watching. Ignore late updates from a previous movie or disconnected session. Restore audio, subtitles, subtitle size and brightness per movie when the selected tracks are available. Keep subtitle brightness independent of the controls.

## Try the design without a TV

1. With **Living Room TV** selected, pause and drag the timeline. Check the preview while dragging and the position after release. Try back 10 seconds and forward 30 seconds.
2. Use **Jump to** for an exact time. Try the end at 2:18:00, then replay. A time past the end should leave the dialog open.
3. Change the volume, mute and unmute. The previous level should return. Pick an audio track and subtitles and check the labels.
4. Tap the TV name and switch to **Bedroom TV**. Only playback and volume controls should remain. Switch back to restore the full controls.

Both TV profiles are examples. The Samsung UE55MU6195 still needs the [at-home DLNA checks](#first-test-at-home).

## Web player and remote addresses

Nobody should have to look up or type the host's IP address.

- Open `lumex.local` for pairing and the shared library.
- Open `lumex.local/player` on the playback device.
- Open `lumex.local/remote` on the phone.

Advertise the host through [multicast DNS](https://www.rfc-editor.org/rfc/rfc6762.html) while Web Sharing is on. For devices without multicast DNS, support a local DNS name such as `lumex.home.arpa` where the router supports it. A name alone does not remove a custom port from a URL. Aim to serve on a standard web port so the addresses work as written.

### Trust and pairing

- Generate a random six-digit code per pairing. Expire it quickly, limit failed attempts and consume it on success. A QR invitation should also expire and grant only the intended access, such as control of one screen.
- Remember each trusted browser with a separate revocable credential. Keep the short code out of bookmarks. Offer a temporary guest session, a list of trusted devices and individual revocation. Clearing browser data requires pairing again.
- Replace each trusted browser's secret the first time it connects in a new sharing session, with a short grace period for requests already in flight. Bind media, HLS and subtitle URLs to a per-stream token for one device and one movie that dies with the session, after 10 idle minutes without a connected player page, or after 12 hours.
- Restrict pages, playback commands and media requests to the authorized share and role. Recheck access for each segment. Stop active streams and controls when sharing stops or the host changes networks. Saved trust can survive a normal stop, while guest access expires.

**Open question for persistent pairing.** How can browsers authenticate the host and encrypt the connection without setup on every screen? Discovery alone cannot establish identity. Public certificate authorities [cannot issue certificates for internal names](https://cabforum.org/working-groups/server/baseline-requirements/requirements/), and browsers treat [local network HTTP differently from localhost](https://developer.mozilla.org/en-US/docs/Web/Security/Defenses/Secure_Contexts). Evaluate a trusted local certificate or a domain with trusted HTTPS that resolves to the host locally. Keep the friendly entry point and avoid sending pairing secrets over plain HTTP.

## Preserving picture and sound

Prefer the original encoded video. Check the movie's container, video profile, dynamic range, audio and subtitle tracks against receiver capabilities before choosing a delivery mode. Start with native Safari playback of compatible MP4 files and [HTTP Live Streaming (HLS)](https://developer.apple.com/streaming/hls-authoring-specification-for-apple-devices.html) using fragmented MP4 segments. Test other browsers individually.

| Playback mode | When to use it | What the host changes |
| --- | --- | --- |
| Original | The browser can play the source directly, for example H.264 and AAC in a seekable MP4. | Serve byte ranges without changing video or audio. |
| Compatible | The browser can decode the video but needs a different container or audio format. | Repackage the video without re-encoding it. Copy supported audio or convert just the incompatible track. |
| Transcoded | Video decoding, display limitations or bandwidth prevent original playback. | Re-encode only as needed. Offer a lower bitrate or resolution and a properly tone-mapped SDR version when needed. Explain the quality change. |

**Example.** For a 70 GB 4K HDR10 MKV with 10-bit HEVC and TrueHD, a compatible Mac could receive the original HEVC in HLS segments with converted audio and separate subtitles. The host would decrypt only the ranges needed, preserve HDR metadata and keep a small buffer in memory. Repackaging preserves the encoded picture and its bitrate peaks. It does not fix a slow connection.

### HDR and 4K

- Target 4K HEVC Main 10 with HDR10 first. Preserve color primaries, transfer function, matrix, range and available mastering and light-level metadata. Check the stream's HDR signaling after packaging. Ten-bit video alone does not establish HDR.
- Test HLG, HDR10+ and Dolby Vision separately. Preserve dynamic metadata only on verified paths. Dolby Vision profile 8.1 can use an HDR10 base layer and 8.4 can use HLG. Never assume every profile has an HDR10 fallback.
- The host can serve HDR without an HDR display. The receiving browser, decoder, OS, display settings and connected screen determine the result. Check [Apple's Mac HDR guidance](https://support.apple.com/en-gb/102205), including external display connections and battery settings. A Mac can convert Dolby Vision or HLG to HDR10 on an external display.
- If HDR output is unavailable, use verified receiver tone mapping or convert to SDR on the host. If neither works, offer native playback. Do not silently strip HDR metadata or label an unverified screen as displaying HDR.

### Audio and subtitles

Offer named language and channel choices. Keep AAC, Dolby Digital or Dolby Digital Plus surround when the browser and output support them. Verify Atmos separately for each delivery format and audio device. For TrueHD or DTS-HD, plan for audio-only conversion, with AAC stereo as a compatibility option. Show any downmix or loss of Atmos.

Deliver selectable text subtitles separately, for example as WebVTT. Test sync after seeking, language switching, sizing and brightness in both windowed and fullscreen playback. Check whether the browser takes over subtitle rendering in fullscreen. Avoid burning text into the picture when it can stay selectable.

### Seeking and playback information

Preview the time while dragging, send one seek on release and update the phone when the receiver confirms its actual position. Use byte ranges for direct files. For on-demand HLS, map the requested time to a segment and preceding keyframe using the source index. Fetch that range and cancel stale work. Disable unavailable controls for streams without reliable seeking.

The [desktop range cache](../../../app/src/main/playback-range-cache.ts) already reads Matroska indexes into memory. The [DLNA FFmpeg path](../../../app/src/main/dlna-transcode.ts) currently reads from byte zero, selects the first audio track and drops subtitles. The [bundled Mac FFmpeg build](../../../app/scripts/build-mac-ffmpeg.sh) enables MP4 output but lacks the HLS muxer. Seekable segment generation, alternate tracks and tone mapping need dedicated work within the existing [media sandbox](../../media-safety.md#os-level-sandboxing).

Show **Playback information** on the receiver and phone. Include source and delivered resolution, codec, bitrate, HDR format, audio channels, selected tracks, active mode and reason for conversion. Report actual display output as **Unknown** if the browser cannot confirm it.

## Web player acceptance checks

Compare the library, movie details and fullscreen controls side by side with the desktop app at the same window size. Check that the controls remain recognizable and usable on smaller screens.

1. On macOS and Windows hosts, test name discovery, name conflicts and reconnecting after an IP change. Verify that a different host cannot inherit a pairing. Test wrong, expired and reused codes, guest expiry, revocation and stopping sharing during playback.
2. Start with a short indexed local fixture and Safari on a second MacBook. Check phone lock, reconnect, fullscreen, pause, forward and backward jumps, exact timestamps, track changes and resume. Verify that a late seek avoids reading the entire prefix and that media stays in bounded memory on the host.
3. Test original MP4, repackaged MKV, audio-only conversion and video conversion. Compare encoded video before and after repackaging. Record startup time, seek delay, buffering and host load under realistic network conditions.
4. Use known HDR and SDR test clips on a capable display. Verify highlights, shadow detail, colors, subtitles and transitions between screens. Check battery and external display behavior. Test surround and dynamic HDR on the actual output hardware before claiming support.

## DLNA remote flow

This is a separate proposal for existing DLNA receivers. A browser remote cannot take over a movie already playing in VLC through the media stream alone. A VLC integration would need a control channel such as [VLC's HTTP interface](https://github.com/videolan/vlc/blob/master/share/lua/http/requests/README.txt) enabled on the receiving computer.

Start a movie on the TV as usual. Scan a QR code in Lumex TV Sharing to authorize the phone for that session. Show only the actions the TV supports.

The computer keeps streaming directly to the TV. The phone sends commands to Lumex over the home network. Pair it only for the current sharing session, respect the [existing sharing restrictions](../../media-safety.md#hardened-tv-sharing-dlna), and revoke access when sharing stops or the network changes.

### Can we seek without restarting the movie?

Lumex serves the video. The TV owns the playback position. The key question is whether the TV also acts as a UPnP **MediaRenderer** that accepts commands through **AVTransport**.

If it does, Lumex could read the position and duration with `GetPositionInfo` and send a single `Seek` when the user releases the slider. Confirm the new position with the TV. Bytes sent are a poor estimate because the TV buffers ahead.

- **Direct playback** is the first thing to try. The [DLNA proxy](../../../app/src/main/dlna-proxy.ts) forwards byte-range requests, so the TV can jump to another part of an indexed file.
- **Resume, custom start times and transcoding** need separate testing. The proxy accepts time-based requests, but its FFmpeg output disables byte ranges. The [current FFmpeg input](../../../app/src/main/dlna-transcode.ts) reads from the beginning and discards the video before the target, so a large jump can be slow. Changing **Start at** affects the next stream and cannot move an active one.

### First test at home

1. Share a short, indexed, TV-compatible test clip. Start at zero with no transcoding. Check that the physical remote can seek.
2. On the same network, use a UPnP controller to see whether the Samsung appears as a playback destination. Approve the phone in Lumex if it needs to browse the shared clip.
3. Try controlling playback started on the TV. Then start the same clip from the controller and repeat. The TV may accept commands only in the second case.
4. For each case, check pause, resume, reported position and duration. Jump forward, backward and near the end. Record where playback actually lands and how long it takes. Repeat with a custom start time and with transcoding.

If only controller-started playback works, add **Play on TV** to the phone remote. If precise seeking fails, try Samsung remote buttons for rewind and fast-forward. Only offer a draggable timeline if the TV reliably reports and changes position. Investigate random-access FFmpeg input before relying on restart-at-time as a fallback.
