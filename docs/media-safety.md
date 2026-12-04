# Media safety and sandboxing

Lumex is designed around **client-side encryption** and **isolated, safe media handling**. It treats downloaded, uploaded, and existing media files as untrusted. These controls significantly reduce exposure; they are not antivirus scanning or proof that a video is harmless.

## Client-side encryption and credential protection

- **Encrypted storage (`rclone crypt`)**: Video contents, filenames, and folder names are encrypted on your device before leaving for your cloud storage provider (`movies-crypt:`) and decrypted locally on the fly during playback.
- **Owner-only secret permissions**: Lumex restricts access to `rclone.conf`, sync/updater credentials, app data, sockets, and diagnostic logs using `0600`/`0700` permissions on macOS and owner + `SYSTEM` NTFS DACLs on Windows.
- **No secret leakage in process arguments**: Per-job authenticated `rclone` RC credentials and stream bearer tokens are passed over IPC rather than `argv`, child process environments are scrubbed, and diagnostic logs redact tokens.

## OS-level sandboxing

Untrusted media parsers and players (`mpv`/`libmpv`, `ffprobe`, and `ffmpeg`) run isolated from your user files, `rclone.conf`, and the internet:

- **macOS (Seatbelt / `sandbox-exec`)**: Native playback runs out-of-process in `LumexPlayerHelper` over a `0700` Unix domain socket. Seatbelt profiles enforce deny-default filesystem access, exact loopback port pinning for playback, zero network access for `ffprobe`/`ffmpeg`, and blocked Keychain/Pasteboard/AppleEvents access.
- **Windows (AppContainer + Job Objects)**: `mpv.exe`, `ffprobe.exe`, and `ffmpeg.exe` run inside capability-free Windows AppContainers with one-process Win32 Job Objects (blocking child process spawning like `cmd.exe`/`powershell.exe`), UI limits, handle/image-load mitigations, and inherited IPC/pipe handles instead of broad filesystem or network access.
- **Windows worker budgets**: Job Objects cap probe memory at 768 MiB, remux/conversion memory at 2 GiB, and player memory at 4 GiB. CPU hard caps are respectively 25%, 50%, and 75% of host CPU capacity. A media file cannot remove these limits. The macOS sandbox does not provide equivalent total-memory or CPU-rate caps.

## Ingest sanitization and download hardening

- **HTTPS-only URL downloads**: Direct URL transfers require HTTPS and a positive `Content-Length`. The inspected container header determines a supported filename extension; missing extensions are appended and mismatched video extensions are corrected before upload. Filename hints alone never establish the file format. Plaintext HTTP is rejected and there is no unchecked `rclone copyurl` fallback. Every redirect hop (max 5) resolves and validates all DNS answers, rejects private/special-purpose IPs, pins the connection to a validated IP while preserving TLS hostname verification, prevents HTTPS-to-HTTP downgrades, and strips cookies on origin change.
- **Container header inspection**: Before bytes reach `rclone`, Lumex inspects the leading container bytes (supporting Matroska/WebM, MP4/QuickTime, AVI, ASF/WMV, and MPEG-TS) and replays the inspected prefix unchanged. Local uploads use single-FD reads with `(dev, ino)` verification before moving/unlinking.
- **Original mode (default)**: URL, local, and cloud-source uploads retain their bytes, filename extension, tracks, and metadata after container-header checks. This path does not run FFmpeg or require duration metadata. It still enforces the declared source size, verifies the staged cloud size, and never labels originals Cleaned.
- **Optional sandboxed strict remux (fail-closed)**: When **Clean container** or **Deep clean** is selected, uploads are inspected with sandboxed `ffprobe` and losslessly remuxed (`-c copy`) inside the OS sandbox into clean Matroska (`.mkv`) streamed through a bounded pipe to `rclone rcat`. Download, local remux/cleaning, encryption, and upload overlap; there is no complete local movie staging file. A validated numeric source-duration hint lets FFmpeg write `Duration` to its non-seekable output. The hidden cloud staging object is published only after FFmpeg and rclone succeed and its decrypted size matches the bytes sent. Failed or cancelled staging objects are removed. A failed hardware Deep Clean attempt stops its upload before a fresh software attempt begins. Before remuxing, streams must pass mainstream video/audio codec allowlists and sanity limits (up to 8192×4320, 240 fps, 16 audio channels, 4 video / 24 audio / 128 total streams, and 32 kept text subtitle tracks), and only explicitly validated tracks are mapped. Video and audio are preserved untouched (including 4K, HDR, Dolby Vision, and lossless audio), while attachments, embedded fonts, data streams, styled ASS/SSA and image subtitles, chapters, and untrusted container metadata are stripped. If validation or remuxing fails, the transfer aborts rather than uploading raw bytes.
- **On-demand movie cleaner**: Existing cloud videos can be processed through the same sandboxed remux pipeline from the UI, verified with header + sandboxed `ffprobe` (including valid duration) checks, and swapped recoverably before retiring the original.
- **Remux resource budgets**: At most two managed transfers run concurrently. Streaming output uses bounded pipes and a byte ceiling; the retained file-output API reserves its remaining output budget on the temporary volume with 256 MiB free-space headroom. The acceptance limit is the input size plus the greater of 512 KiB or 25%; known inputs over 256 GiB are rejected. Unmeasured input is limited to 1 GiB. Output growth and available space are checked every 250 ms, with a three-minute stall timeout and a size-dependent overall deadline. FFmpeg allocation, stream-count, and muxing-queue limits reduce resource use. Oversized or failed output is never published; a partial hidden cloud upload is removed. Windows can briefly overshoot the output budget between checks; FFmpeg also has a file-size cutoff, and macOS applies a kernel file-size limit. These safeguards cannot reserve space against unrelated programs writing to the same volume.

## Playback and probing controls

- **Playback header gate**: Local and cloud playback inspect the file header before playing. Remote checks fetch only the first 4 KiB and cancel the response immediately, with a 15-second timeout.
- **Hardened `ffprobe`**: Checks the header first, restricts input formats and protocols (`pipe,fd` over `stdin` for remote probes; read-only handle for local probes), caps JSON output at 2 MiB, and kills timed-out probes.
- **Hardened `mpv` / `libmpv`**: Disables user configs, automatic scripts, `yt-dlp`, external media references, unsafe playlists, and automatic subtitle, audio, or cover-art sidecars. Bundled Lumex controls and embedded tracks remain enabled.

## Hardened TV Sharing (DLNA)

- TV Sharing runs `rclone serve dlna` bound strictly to loopback (`127.0.0.1`) behind a hardened Node HTTP reverse proxy and SSDP responder.
- **Default-deny LAN approval**: Unknown RFC 1918 LAN clients receive `403 Forbidden` until approved in Lumex (`allow-once`, `remember`, or `block`). Non-private IPs are rejected.
- **Scoped sharing & kill-switches**: Share all movies, only `sanitized` movies (`cleaned-only`, fail-closed if none are cleaned), or a single selected movie. Sharing auto-stops after an idle timeout (default 30 minutes) or immediately if the bound LAN interface/IP changes.
- **Request & header filtering**: Enforces safe HTTP methods, `Host` header validation, dotfile/traversal/extension filtering (video + `.srt` only), and 4 KiB container header validation on playback requests.

## Limitations and good practices

- **Meaning of “Cleaned” vs “Deep Cleaned”**: Optional remuxing (“Cleaned”) rebuilds the container, enforces stream allowlists, and removes unwanted tracks and metadata while preserving encoded video/audio packets. Enabling the optional **Deep clean** flag during URL download, local upload, or cloud import performs a sandboxed local decode and re-encode (hardware HEVC when available, with a thread-capped `libx264`/`libx265` + AAC fallback) while the cleaned output is encrypted and uploaded to Drive, neutralizing crafted video/audio bitstreams at the cost of extra local processing time and potential loss of Dolby Vision or Atmos. Neither mode is an antivirus verdict or a guarantee against unknown decoder vulnerabilities.
- For a movie already in cloud storage, open **Clean movie (for TV/DLNA)** and enable **Deep clean (re-encode)**. Lumex streams the original through the local encoder into a hidden encrypted cloud staging object, verifies the finished copy, then replaces the cloud file. Previously remuxed movies can be upgraded from the same action.
- Keep Lumex, `mpv`/`libmpv`, FFmpeg, and your operating system updated. Never install a codec or executable supplied with a movie—a valid container can still target an unpatched decoder.
- Header checks cannot prevent a remote object or local file from changing between inspection and playback.
- DLNA itself is unauthenticated plaintext HTTP on your local network. Enable TV Sharing only while watching on a trusted home network or isolated TV/IoT VLAN, and prefer `cleaned-only` mode for smart TVs.
- The optional playback VFS disk cache stores decrypted byte ranges in a private directory under `%LOCALAPPDATA%\Lumex` on Windows or `~/Library/Caches/Lumex` on macOS. Set **Settings → Playback disk cache** to 0 GiB to stop saving new video data when the playback server next starts. macOS defaults to 0 GiB.
- If you enable optional [cross-device sync](cloud-sync.md), your self-hosted sync server stores library metadata (paths, watch history, titles, playback diagnostics) over HTTPS + bearer token—not client-side encrypted. Without sync configured, all state stays local on your device.

## Verification tests

Run `npm run test:safety`, `npm run test:stream`, and `npm run test:player` in `app/` (plus `npm run test:win-sandbox` on Windows or `npm run test:mac-player` on macOS). Use the local media fixture for playback smoke tests; keep installed app instances and active transfers running.

### Streaming ingest constraints

Optional streaming cleaning requires a duration that sandboxed ffprobe can read from the local source or bounded download prefix. If it cannot determine duration, the transfer fails before uploading; try a local source with readable duration metadata. Cleaned sequential MP4/MOV input still requires metadata at the beginning; Original mode can upload the same bytes without that restriction. Streamed Matroska does not receive the final seekable-file Cues/index rewrite; seeking can require extra range reads. Short-fixture duration and seeking are tested on Windows; long-movie seek performance and macOS streaming verification remain pending. Pipe output has a parent-enforced byte ceiling, stall watchdog, deadline, and backpressure; full-output disk reservations apply only to the retained file-output API.


### Optional preview thumbnails

**Generate preview thumbnails** is independent of cleaning and off by default for URL, local, and cloud-import transfers. Requested sprite jobs start after the foreground transfer queue drains, run one at a time, and do not delay movie publication. They read the published cloud movie through the main-process loopback broker, so moving/deleting a local source after upload is safe. This adds a cloud read and may populate the configured playback cache. The sandboxed decoder/filter/encoder uses one thread, finite time/memory/output limits, and inherited pipes with no worker network access. Preview failure leaves the movie available. Pending/active generation is cancelled on application quit. Original MP4/MOV with tail metadata can upload successfully even if sequential background previews cannot be generated.


### Windows Deep Clean GPU compatibility

Supported Windows NVIDIA Deep Clean jobs use three workers: a strict LPAC decoder, a raw-frame GPU encoder in a separate capability-free standard AppContainer, and a strict LPAC output muxer. Only the decoder receives the original compressed movie. The parent validates complete, fixed-size raw frames before forwarding them to the GPU worker; dimensions, frame count, output, and buffering are bounded. The GPU worker has no network access, cannot start child processes, and cannot write temporary files. Its standard AppContainer permits driver access unavailable under LPAC; this is a distinct security boundary, not the same isolation policy as the movie parser.

GPU pipelines run one at a time. Supported inputs have square pixels, dimensions within 4096 by 4096, and a known frame rate up to 60 fps; video is normalized to that frame rate. Unsupported geometry or unavailable NVENC uses the existing path. An encoder failure can restart from the beginning with software encoding and fresh upload staging. Each worker retains the 2 GiB job budget; three workers can therefore consume more aggregate memory than a single software worker. Windows 10-bit software fallback bounds x265 concurrency and lookahead; NVENC uses eight surfaces without lookahead or B frames. macOS codec settings are unchanged. See platform verification for measured full-pipeline timing and remaining real-movie checks.

The encoded-video pipe has a bounded 16 MiB queue so decoding can reach delayed audio/subtitle initialization while the muxer opens its second input. The final LPAC muxer preserves presentation timestamps and derives decode timestamps for these generated no-B-frame HEVC/AAC/SRT streams, avoiding cross-input pacing deadlocks on sparse tracks. This setting is confined to generated intermediates, not original movie input. Both sidecar and final muxing use a finite interleave delay. Header timeout errors include byte counts for each pipeline stage; no source URL is included.
