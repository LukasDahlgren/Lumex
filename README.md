# Lumex

<img src="app/build/icons/icon.png" width="96" alt="Lumex app icon">

**Private, single-user encrypted video streaming for Windows and macOS.**

Lumex is a personal media player and library designed around a different architecture: no always-on media server, no user accounts, no remote cloud indexing, and zero local storage required. Point it at any `rclone`-encrypted cloud storage—or local files—and stream original 4K, HDR, and Dolby Vision video directly through `mpv`, with decryption and media processing isolated inside OS-level sandboxes.

---

## Install

Download the latest version from [GitHub Releases](https://github.com/LukasDahlgren/Lumex/releases/latest):

| Computer | File |
| --- | --- |
| Windows (x64) | `Lumex-<version>-win-x64-setup.exe` to install, or `Lumex-<version>-win-x64-portable.exe` to run without installing |
| Mac with Apple silicon | `Lumex-<version>-mac-arm64.dmg` |

Intel Macs are not supported.

- **Mac:** Lumex is not notarized by Apple, so macOS may block it the first time you open it. If you trust the download, allow it under **System Settings → Privacy & Security → Open Anyway**. You may have to do this again after an update.
- **Windows:** the installer and portable app are not code-signed. Windows SmartScreen may warn about an unknown publisher, and Smart App Control may block them.

On first launch, the setup assistant lets you start with local files right away or connect encrypted cloud storage. Cloud storage needs `rclone` and some setup in a terminal: follow the [cloud storage guide](docs/setup/rclone-setup.md).

### Supported hardware

Playing original files does not convert the video, so it does not need any of the hardware below.

| Converting video for | NVIDIA graphics card with HEVC encoding (Windows) | Apple silicon Mac | Other Windows computers |
| --- | --- | --- | --- |
| Browser streaming and TVs (DLNA) | Graphics card | Mac's video hardware for HEVC, CPU for H.264 | CPU |
| Smaller downloads (**Custom bitrate**) | Graphics card | Mac's video hardware | Not available |

Converting on the CPU can be slow, especially for 4K, and may not keep up with playback. Some videos fall back to the CPU even on supported hardware. AMD and Intel graphics are not used for conversion on Windows.

### Movie details from TMDB (optional)

A free [TMDB](https://www.themoviedb.org/) API key adds descriptions, cast, backdrops, TV show artwork, Discover suggestions, TMDB search and franchise detection. Without one, playback, your library, cloud storage and sharing work as usual, and movies still get posters and basic details from IMDb and iTunes.

Create a key in your [TMDB account settings](https://www.themoviedb.org/settings/api), then set it as the `TMDB_API_KEY` environment variable and restart Lumex:

- **Windows:** search for **Edit environment variables for your account** in the Start menu and add `TMDB_API_KEY` as a new user variable.
- **Mac:** run `launchctl setenv TMDB_API_KEY <your-key>` in Terminal. Repeat it after restarting the Mac.

---

## How it works

<p align="center">
  <img src="docs/assets/ingest-flow.svg" alt="Direct URL to Encrypted Cloud zero-disk streaming ingest pipeline" width="880">
</p>

<p align="center">
  <img src="docs/assets/stream-flow.svg" alt="Encrypted Cloud to Native Playback on-demand range decryption pipeline" width="880">
</p>

---

## What makes Lumex different

- **No server, no accounts, no local disk required** — Single-user by design. Stream directly from any `rclone`-supported storage backend (SFTP/Storage Box, S3, R2, B2, Google Drive, OneDrive, Dropbox, WebDAV, etc.) with on-the-fly local decryption, buffered in memory by default.
- **End-to-end client-side encryption (`rclone crypt`)** — Video files, filenames, and folder names are encrypted on your machine before upload. Decryption keys stay in your local `rclone.conf`, so your storage provider only ever sees encrypted blobs.
- **OS-level media sandboxing** — `mpv`/`libmpv`, `ffmpeg`, and `ffprobe` run isolated from your filesystem, credentials, and network using macOS Seatbelt (`sandbox-exec`) and Windows AppContainer + Job Objects.
- **Zero-disk encrypted ingest & lossless container cleaning** — Upload local files or direct HTTPS links straight into encrypted cloud storage through bounded RAM. Optionally remux inside the sandbox into clean `.mkv` files—preserving 4K, HDR, Dolby Vision, and lossless audio while stripping attachments, embedded fonts, data streams, and untrusted metadata before bytes reach the cloud.
- **Full-fidelity native playback & hardware offline copies** — Native `mpv` playback on Windows and Apple Silicon macOS with HDR handling, embedded/sidecar subtitles, resume positions, skip markers, posters, format filters, and Watchlist. Convert custom offline copies on the fly on [supported hardware](#supported-hardware): VideoToolbox (macOS) or NVIDIA NVENC/NVDEC (Windows).
- **Sharing with TVs and browsers (off by default)** — Watch your movies on other screens:
  - **TVs (DLNA)** works on a fresh install. TVs and players on your home network can browse the movies you share. It runs behind a loopback-bound proxy that answers only RFC 1918 addresses, asks you to approve each new device by default (remembering its IP and, when known, MAC address), handles SRT and burned-in PGS/VobSub subtitles, and stops when your network changes or, by default, after 30 idle minutes.
  - **Browser streaming** works at home on a fresh install. Turn on **At home** under **Sharing**, then scan the QR code with a phone or type the address and the six-digit code. Each device connects once and stays allowed until you remove it. Only devices on the same home network are answered. That connection is plain HTTP, so use it on a network you trust. To watch away from home, install [Tailscale](https://tailscale.com) on the computer and the phone and turn on **Away from home** on the same page: only devices on your Tailscale network can connect, and Tailscale encrypts the connection. Letting others watch through a public web address is for advanced users: it needs your own domain, the Caddy web server and the Lumex [login gateway](gateway/README.md). See [Windows hosting](deploy/windows/web-share/README.md).

---

## Settings → Labs (optional power-user modules)

Playback, sandboxing, lossless container cleaning, and TVs (DLNA) are part of the basic app. Setup-specific and advanced capabilities are gated behind **Settings → Labs** (off by default on a fresh install, non-destructive when toggled off):

- **Local AI** — Connects to a local OpenAI-compatible LLM server for automatic franchise detection, title cleanup, and AI-assisted metadata/recommendations.
- **Remote Host & Wake-on-LAN** — Offloads heavy transcoding or hosting to another machine on your network, with automatic Wake-on-LAN.
- **Cloud Sync** — Syncs library metadata, watch history, playback position, and shared caches across devices via an optional self-hosted sync server (`server/`).
- **Track Tools** — Automated audio/subtitle track detection & review, and PGS subtitle OCR. *(Lossless **Clean container** stays in Core.)*
- **Public Web Share Gateway** — Lets you watch through your own domain: only on your Tailscale devices, or from anywhere with the password. Needs the Caddy + gateway setup (`gateway/`, `deploy/windows/`).
- **External Local Control** — Exposes a loopback control API for external local dashboards.
- **Diagnostics & Tracing** — Deep drive/playback request tracing, profiling, and video debug options.

---

## Build and run

For developers. Running from source needs **Git** and **Node.js 22**, plus native tools for your platform: see [Run from source](docs/development/development.md#run-from-source) first.

```bash
git clone https://github.com/LukasDahlgren/Lumex.git
cd Lumex/app
npm ci
npm run dev
```

---

## Guides & documentation

- [Documentation index](docs/README.md)
- [Cloud storage setup (`rclone crypt`)](docs/setup/rclone-setup.md)
- [Media safety & sandboxing](docs/reference/media-safety.md)
- [Cross-device sync](docs/setup/cloud-sync.md)
- [Development, builds & releases](docs/development/development.md)

> **Intended use:** Lumex is a personal media library and player for video files you own or are legally authorized to store and stream (such as home videos, personal recordings, DRM-free purchases, and public-domain films). Always follow applicable copyright laws and your cloud storage provider's terms of service.

Lumex is licensed under [GPL-3.0-only](LICENSE). See also the [third-party notices](THIRD_PARTY_NOTICES.md).
