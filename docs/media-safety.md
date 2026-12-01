# Media safety

GWatch treats downloaded and existing media as untrusted. These checks reduce
exposure; they are not antivirus scanning or proof that a video is harmless.

- Before a URL download reaches rclone, GWatch checks its video filename and a
  prefix of the same HTTP response. The inspected bytes are replayed unchanged.
  The supported containers are Matroska/WebM, MP4/QuickTime, AVI, ASF/WMV and MPEG-TS.
- Direct downloads require HTTPS, a video filename and a positive Content-Length. Every redirect hop resolves and validates all DNS answers, rejects private or special-purpose IP addresses, and pins the connection to a validated address while preserving TLS hostname verification. Plaintext HTTP downloads are not supported.
  Errors, unknown sizes and failed header checks stop the job. There is no unchecked
  `rclone copyurl` fallback. Chunked-only links need a different direct video link.
- Download redirects have a five-hop limit, cannot downgrade HTTPS to HTTP,
  and drop supplied cookies when the origin changes.
- Local uploads and each local/Drive playback check the file header too. Remote
  checks request only the first 4 KiB and cancel the response after inspection,
  even when the server ignores Range. Checks time out after 15 seconds.
- ffprobe checks the header first, restricts input formats and protocols, caps its
  JSON output at 2 MiB and kills timed-out probes. Local probes cannot fetch HTTP
  resources; network probes cannot open local files.
- GWatch's external mpv and native Mac libmpv disable user config, automatic scripts,
  yt-dlp, external media references, unsafe playlists, and automatic subtitle,
  audio and cover-art sidecars. Bundled GWatch controls and embedded tracks remain.

Keep GWatch, mpv/libmpv, FFmpeg and the operating system updated. Never install a
codec or executable supplied with a movie. A valid container can still exploit
an unpatched decoder. The native Mac player currently decodes inside Electron's
main process, without a separate OS sandbox. Header checks also cannot prevent a
remote object or local file changing between inspection and playback. Existing
TV Sharing serves through rclone directly and does not apply the playback gate.

Run `npm run test:safety`, `npm run test:stream`, and `npm run test:player` in `app/`.
Use the local media fixture for playback smoke tests; keep installed app instances
and active transfers running.
