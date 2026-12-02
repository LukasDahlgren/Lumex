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

## Ingest sanitization and download hardening

- **HTTPS-only URL downloads**: Direct URL transfers require HTTPS, a video filename, and a positive `Content-Length`. Plaintext HTTP is rejected and there is no unchecked `rclone copyurl` fallback. Every redirect hop (max 5) resolves and validates all DNS answers, rejects private/special-purpose IPs, pins the connection to a validated IP while preserving TLS hostname verification, prevents HTTPS-to-HTTP downgrades, and strips cookies on origin change.
- **Container header inspection**: Before bytes reach `rclone`, Lumex inspects the leading container bytes (supporting Matroska/WebM, MP4/QuickTime, AVI, ASF/WMV, and MPEG-TS) and replays the inspected prefix unchanged. Local uploads use single-FD reads with `(dev, ino)` verification before moving/unlinking.
- **Sandboxed strict remux (fail-closed)**: Local uploads and HTTPS downloads are losslessly remuxed (`-c copy`) inside the OS sandbox into a clean Matroska (`.mkv`) container in RAM before uploading to `movies-crypt:`. Video and audio are preserved untouched (including 4K, HDR, Dolby Vision, and lossless audio), while attachments, embedded fonts, data streams, styled ASS/SSA and image subtitles, chapters, and untrusted container metadata are stripped. If remuxing fails, the transfer aborts rather than uploading raw bytes.
- **On-demand movie cleaner**: Existing cloud videos can be streamed through the same zero-disk sandboxed remux pipeline from the UI, verified with header + sandboxed `ffprobe` checks, and swapped recoverably before retiring the original.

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

- Keep Lumex, `mpv`/`libmpv`, FFmpeg, and your operating system updated. Never install a codec or executable supplied with a movie—a valid container can still target an unpatched decoder.
- Header checks cannot prevent a remote object or local file from changing between inspection and playback.
- DLNA itself is unauthenticated plaintext HTTP on your local network. Enable TV Sharing only while watching on a trusted home network or isolated TV/IoT VLAN, and prefer `cleaned-only` mode for smart TVs.
- The optional playback VFS disk cache stores decrypted byte ranges in a private directory under `%LOCALAPPDATA%\Lumex` on Windows or `~/Library/Caches/Lumex` on macOS. Set **Settings → Playback disk cache** to 0 GiB to stop saving new video data when the playback server next starts. macOS defaults to 0 GiB.
- If you enable optional [cross-device sync](cloud-sync.md), your self-hosted sync server stores library metadata (paths, watch history, titles, playback diagnostics) over HTTPS + bearer token—not client-side encrypted. Without sync configured, all state stays local on your device.

## Verification tests

Run `npm run test:safety`, `npm run test:stream`, and `npm run test:player` in `app/` (plus `npm run test:win-sandbox` on Windows or `npm run test:mac-player` on macOS). Use the local media fixture for playback smoke tests; keep installed app instances and active transfers running.
