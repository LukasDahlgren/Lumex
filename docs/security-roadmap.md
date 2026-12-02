# GWatch Security Roadmap: Windows Parity, Sandboxed Remux & Per-Movie Cleaner

This document captures the planned next security milestones after `v1.0.20` (macOS Seatbelt isolation and cross-platform app hardening).

Recommended implementation order:
1. **Phase 1 — Windows OS-level sandboxing & ACL hardening** *(Implemented)*
2. **Phase 2 — Option 2: Sandboxed strict remux on ingest** *(Implemented)*
3. **Phase 3 — Per-movie on-demand cleaner in the UI** *(Implemented)*
4. **Phase 4 — DLNA Hardening** *(Implemented)*

Implementing Phase 1 before Phase 2 ensures `ffmpeg.exe` on Windows runs inside the same kernel sandbox as `mpv.exe` and `ffprobe.exe` rather than exposing an unsandboxed `ffmpeg.exe` to untrusted downloads.

---

## Current Baseline (`v1.0.20`)

Already implemented cross-platform:
- Out-of-process `mpv` and `ffprobe` execution with all 8 `MPV_SAFETY_ARGS`, stream bearer tokens passed via IPC (`loadfile`) instead of `argv`, and remote `ffprobe` piped over `stdin` (`-protocol_whitelist pipe,fd -i -`).
- HTTPS-only URL downloads with DNS/SSRF validation, IP pinning, redirect limits, cookie stripping on origin change, and 4 KiB container header inspection.
- Single-FD TOCTOU-protected local uploads (`rclone rcat` with `(dev, ino)` verification before `move` unlink).
- Per-job authenticated `rclone` RC credentials (no `--rc-no-auth`), scrubbed child environment variables, Electron IPC sender/frame validation, renderer XSS/cookie clearing, private RFC 1918 LAN binding for DLNA, and owner-only diagnostic logs with token redaction.

Already implemented on macOS only:
- Standalone out-of-process `GWatchPlayerHelper` over a `0700` Unix domain socket (JSON-RPC 2.0).
- macOS Seatbelt (`sandbox-exec`) profiles in `app/src/main/sandbox.ts` for `GWatchPlayerHelper`, external `mpv`, and `ffprobe` (deny-default filesystem, exact loopback port pinning, narrowed `mach-lookup` allowlist, denied network for `ffprobe`, denied Keychain/Pasteboard/AppleEvents).
- Owner-only permissions (`chmod 600 ~/.config/rclone/rclone.conf`, `0700` socket/temp/diagnostic dirs).

**Phase 1 in the Windows Electron app:**
- Electron metadata probes now launch a static `ffprobe.exe` in a capability-free, less-privileged AppContainer with a one-process job, job UI limits, and handle and image-load mitigations. The launcher restricts its workspace and stages the executable there. Remote probes receive a pipe and local probes receive a seekable read-only stdin handle, so there is no ACL change to the selected media. Probe launch errors return no metadata.
- For source builds, run `npm run build:win-sandbox` from `app/` with Visual Studio x64 C++ Build Tools or MSYS2 UCRT64 g++ on PATH. Windows packaging builds the launcher and stream plugin automatically. Playback requires standalone `mpv.exe` with C plugin and inherited IPC support, verified with v0.42.0. Local probes require a static ffprobe build with the `fd:` protocol.
- GWatch applies current-user and SYSTEM DACLs to its packaged data directory, stored sync and updater credentials, diagnostics and the default development playback cache. Startup also protects the existing default `%APPDATA%\\rclone` directory and its config file. New files inherit access from the protected directories, including rclone config replacements. The source checkout and custom config and cache locations retain their existing ACLs.
- Windows desktop playback uses a separate AppContainer and one-process job for `mpv.exe`. The app passes inherited control and media channels. For Drive playback the broker reads byte ranges from GWatch's existing loopback proxy. For local playback it reads from a read-only handle after validating the media header on that handle. The player receives an opaque source ID and the selected movie's bytes. Switching movies revokes the old source and reuses the process.
- `npm run test:win-sandbox` verifies both AppContainer profiles and tests local playback, HTTP range seeks, and movie switching when standalone mpv is available. The Windows release workflow verifies the test download's hash and runs those checks before packaging.

---

## Phase 1: Windows OS-Level Security Parity (Implemented)

### 1. Native Windows Sandbox Launcher (AppContainer + Job Object + Mitigations)
Build a small native Windows helper executable (C/C++ or Rust, compiled during Windows build/CI and bundled into `app/assets/win-native/` or `resources-bin/`) that launches untrusted media children (`mpv.exe`, `ffprobe.exe`, and later `ffmpeg.exe`) inside a locked-down Windows sandbox:

- **Windows AppContainer (`CreateAppContainerProfile` + `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES`):**
  - Default-deny access to `%USERPROFILE%`, `%APPDATA%` (`rclone.conf`), Documents, browser profiles, SSH keys, and other user files.
  - **`ffprobe.exe` / `ffmpeg.exe` (remote/stdin mode):**
    - **Zero network capabilities** (cannot reach internet or localhost).
    - Reads media bytes exclusively from inherited `stdin` pipe; writes output exclusively to `stdout`/`stderr`.
    - For local files, grant read-only access only to the single selected file (or pass an inherited read-only file handle).
  - **`mpv.exe`:**
    - **No `internetClient` capability** (outbound internet exfiltration blocked by the Windows kernel).
    - Allow loopback-only access to GWatch's local stream proxy (or stream over a dedicated named pipe / handle) so playback works without granting general LAN/internet access.
    - Stage the trusted stream plugin and `gwatch-controls.lua` with read-only AppContainer ACLs. The broker supplies the selected video through inherited IPC without changing the video's ACL.
    - Point `TEMP`/`APPDATA`/`LOCALAPPDATA` at the per-session workspace with a DACL scoped to GWatch and the player.
- **Win32 Job Object:**
  - `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (sandboxed child cannot survive GWatch exit).
  - `JOB_OBJECT_LIMIT_ACTIVE_PROCESS = 1` (blocks spawning child processes like `cmd.exe`, `powershell.exe`, `mshta.exe`).
  - `JOB_OBJECT_UILIMIT_*` flags (blocks clipboard access, global atoms, desktop switching, and sending window messages to GWatch or other apps).
- **Process Mitigation Policies (`PROC_THREAD_ATTRIBUTE_MITIGATION_POLICY`):**
  - The job's one-process limit blocks child creation for both media tools. The separate Windows child-process restriction caused DLL initialization to fail in the tested ffprobe build.
  - Strict handle checks and DLL/image-load hardening compatible with `mpv.exe` and GPU drivers.

### 2. Windows NTFS ACL Hardening (Windows equivalent of `chmod 600`/`0700`)
On Windows, `fs.chmodSync(..., 0o700)` is skipped. Add owner-only NTFS DACLs (current user SID + `SYSTEM` only, inheritance disabled) for:
- `%APPDATA%\rclone\rclone.conf` (and verify on startup or setup script).
- GWatch data, diagnostics, dev-cache, and per-session sandbox temp directories.
- Windows desktop playback passes connected pipe handles through the launcher's explicit handle list. There is no public mpv control listener to connect to.

### 3. Binary Hygiene & CI Verification
- Keep bundled `mpv.exe` and installed `ffprobe.exe` / `ffmpeg.exe` up to date so known FFmpeg/libass/libmpv CVEs are patched.
- Compile and package the Windows sandbox launcher in `.github/workflows/release.yml` (`windows-latest`), with a verification hook mirroring macOS's `verify-native-player.cjs`.
- Add Windows test coverage to `app/tests/process-isolation.cjs` (and CI) proving a sandboxed Windows child:
  - Cannot read `%APPDATA%\rclone\rclone.conf` or decoy files in `%USERPROFILE%`.
  - Cannot write outside its sandbox temp dir.
  - Cannot spawn `cmd.exe` / `powershell.exe`.
  - Cannot make outbound internet connections.

### 4. Windows Host Baseline (Manual Checklist on PC)
- Enable BitLocker / Windows Device Encryption.
- Keep Windows Defender Real-Time Protection and SmartScreen enabled.
- Keep Windows Update current.

---

## Phase 2: Option 2 — Sandboxed Strict Remux on Ingest (Implemented)

Rebuild untrusted movie containers into clean containers **in-flight while uploading**, before bytes ever land on encrypted Google Drive.

### Why Option 2 (Strict Remux) as the Default
- **Lossless (`-c copy`):** Preserves 100% original video and audio quality, including Dolby Vision, HDR10+, TrueHD/Atmos, and DTS-HD MA.
- **Fast & zero extra Drive quota:** Streams in RAM during the existing download-to-Drive transfer — adds virtually zero wall time, 0 GB local disk, and 0 extra Google Drive upload quota.
- **Neutralizes container-level attacks before storage:** Eliminates malformed Matroska/MP4 headers, hidden attachments, embedded fonts, polyglot files (e.g., MKV+EXE/ZIP), unexpected streams, and untrusted metadata tags — benefiting Mac, Windows, and unsandboxed DLNA/TV devices alike.

### Pipeline Architecture
```text
HTTPS Download (or Local Single-FD File)
  -> 4 KiB Header Inspection (existing media-safety.ts)
  -> Sandboxed ffmpeg Strict Remux (Seatbelt on macOS / AppContainer+Job on Windows)
       - Zero network access, no filesystem writes, stripped env, hard timeout
       - Input: stdin pipe (-protocol_whitelist pipe,fd -i pipe:0)
       - Stream selection: clean video, audio, and text subtitles only
       - Strip: all attachments (-map -0:t), data streams (-map -0:d),
         embedded fonts, and untrusted container metadata (-map_metadata -1)
       - Output: fresh clean Matroska container to stdout (pipe:1)
  -> Bounded RAM Buffer
  -> rclone rcat -> movies-crypt: (encrypted Google Drive)
```

### Key Implementation Details
- **Fail closed:** If strict remux fails (corrupt container, unsupported/malicious stream layout, sandbox violation, timeout), abort the transfer and surface a clear error. Do not silently fall back to uploading raw un-remuxed bytes.
- **Container considerations:**
  - Matroska (`.mkv`) streams cleanly over `pipe:0` -> `pipe:1` with `-f matroska`.
  - For `.mp4`/`.mov` inputs, either remux to clean `.mkv` (simplest and supports streaming without a seekable output file) or use fragmented MP4 / seekable handling where required.
  - Handle subtitle tracks safely: keep plain text subtitles (`subrip`/`srt`, `webvtt`) and review whether to keep or strip styled `ass`/`ssa` and image subtitles (`hdmv_pgs_subtitle`, `dvd_subtitle`) — never keep font attachments (`-map -0:t`).
- **Metadata tracking:**
  - Record a `sanitized` field in GWatch cloud-sync metadata (`app/src/main/store.ts` / `cloud-sync.ts`), e.g.:
    ```json
    { "version": 1, "mode": "remux", "cleanedAt": "2026-12-01T17:40:00Z" }
    ```
  - Persist across devices so GWatch knows which Drive movies were already ingested through the strict remux pipeline.
- **Regression tests:**
  - Test that attachments, embedded fonts, unknown data streams, and trailing polyglot bytes are stripped.
  - Test that valid video/audio/subtitle playback, seeking, and HDR metadata remain intact after remux.
  - Test that `ffmpeg` runs inside the OS sandbox (cannot read `rclone.conf`, write files, or reach the network).

---

## Phase 3: Per-Movie On-Demand Cleaner in the UI (Implemented)

### Why Per-Movie Instead of Full-Library Batch
- Movies already on Google Drive cannot execute while stored, and playing them on Mac (and Windows after Phase 1) is already protected by the playback sandbox.
- Cleaning an existing Drive movie downloads the full file from Drive and uploads the cleaned copy back, counting against **Google Drive's 750 GB/day upload quota** and home bandwidth.
- A **per-movie UI button** lets you selectively clean only the specific existing movies you plan to watch over **DLNA on a TV** (or clean favorites one by one without burning quota).

### User Experience
- **Badge / status indicator:** Movies already cleaned (via Phase 2 ingest or on-demand cleaning) show a subtle **"Cleaned"** indicator in movie details / hover info.
- **Per-movie action:** Movies not yet marked as cleaned expose a **"Clean movie (for TV/DLNA)"** action in the movie context menu / detail view.
- **Confirmation & progress:**
  - Show file size (reminding the user it will download + re-upload that amount against Drive quota).
  - Run as a normal tracked job in the existing Transfers/Jobs panel with live progress and a Cancel button.

### Safe Zero-Disk Execution Flow
1. Stream the existing movie from `movies-crypt:` through GWatch's local authenticated rclone proxy into the **exact same Phase 2 sandboxed `ffmpeg` strict remux pipeline**.
2. Upload the clean remuxed output via `rclone rcat` to a temporary sibling path on `movies-crypt:` (e.g., `<dir>/.gwatch-clean-<id>-<filename>`).
3. **Verify before replacing:** Confirm the clean remote object exists, has a sane non-zero size, and passes header + sandboxed `ffprobe` sanity verification.
4. **Recoverable swap:** Record the Drive file IDs before publishing. For a same-name replacement, park the original at a unique backup path and move the verified copy into place. For a new extension, verify the clean copy at the new path before retiring the original. Send the original to Drive Trash after verifying publication.
5. **Update metadata:** Mark the movie as `sanitized` in cloud-sync metadata and refresh cached media metadata (`ffprobe` tracks/duration) so all synced devices see the cleaned status.
6. **Cancellation / error safety:** Cancellation before publication leaves the original in place. If publication is interrupted, check the recorded Drive IDs and restore the original or finish publication. Keep the recovery files if Drive cannot confirm their state.

---

## Optional Future Considerations (Not Required Initially)

- **Option 3 (Sandboxed Hardware Re-encode / Full CDR):** An optional toggle ("Deep Clean / Re-encode for TV") for sketchy sources where you want every video/audio frame decoded and re-encoded from scratch via Apple Silicon VideoToolbox / NVIDIA NVENC. Tradeoffs: 2–25 min encode time, slight generation loss, and stripping of Dolby Vision / HDR10+ / Atmos object metadata.
- **DLNA network layer:** Cleaning a movie protects the TV's media parser from container exploits, but DLNA itself remains unauthenticated plaintext HTTP on the LAN. Continue enabling DLNA only while watching, on a trusted home network (or an isolated IoT/TV VLAN).

---

## Phase 4: DLNA Hardening (Implemented)

GWatch places a hardened Node HTTP reverse proxy and lightweight SSDP responder (`app/src/main/dlna-proxy.ts`, `app/src/main/dlna.ts`) in front of a loopback-only `rclone serve dlna` instance (`127.0.0.1:<ephemeralPort>`):

- **IP Allowlist & Device Approval ("Approve TV in GWatch"):** Default-deny (`403 Forbidden`) for unknown LAN IPs when `requireApproval` is enabled (default `true`). Normalizes IPv4-mapped IPv6 (`::ffff:192.168.x.x`), rejects non-RFC 1918 remote IPs, queues unknown LAN clients in a bounded `pendingDevices` list (max 20), and supports `allow-once` (session-only), `remember`, `block`, and `remove` decisions persisted locally in `dlna-settings.json` (`0600`, never cloud-synced).
- **Scoped Sharing Modes:** Supports sharing all media (`all`), only movies marked `sanitized` (`cleaned-only`, failing closed if none are cleaned), or a single selected movie (`single-movie`), enforced both via `rclone --files-from-raw` (`0600` temp file cleaned on stop) and in the HTTP proxy.
- **Auto-Stop Idle Timeout & Network Change Kill-Switch:** Configurable `idleTimeoutMinutes` (default `30`, paused while `activeStreams > 0`) auto-stops DLNA with `stopReason: "idle"`. A 5-second LAN interface check immediately stops DLNA with `stopReason: "network-changed"` if the bound private LAN IP disappears or changes.
- **Strict File Filtering & 4 KiB Media Header Gate:** Enforces safe HTTP methods, `Host` header validation, dotfile/traversal/extension blocking (video extensions + `.srt` only), XML/SOAP host rewriting, and 4 KiB container header validation (`assertVideoHeader`) with clean byte replay on byte-0 requests and cached byte-0 preflight on mid-file Range seeks.
