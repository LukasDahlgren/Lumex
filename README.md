# Lumex

<img src="app/build/icons/icon.png" width="96" alt="Lumex app icon">

**Private, single-user encrypted video streaming for Windows and macOS.**

Lumex is a personal media player and library designed around a different architecture: no always-on media server, no user accounts, no remote cloud indexing, and zero local storage required. Point it at any `rclone`-encrypted cloud storage—or local files—and stream original 4K, HDR, and Dolby Vision video directly through `mpv`, with decryption and media processing isolated inside OS-level sandboxes.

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

- **No server, no accounts, no local disk required** — Single-user by design. Stream directly from any `rclone`-supported storage backend (SFTP/Storage Box, S3, R2, B2, Google Drive, OneDrive, Dropbox, WebDAV, etc.) with on-the-fly local decryption and optional playback disk caching.
- **End-to-end client-side encryption (`rclone crypt`)** — Video files, filenames, and folder names are encrypted on your machine before upload. Decryption keys stay in your local `rclone.conf`, so your storage provider only ever sees encrypted blobs.
- **OS-level media sandboxing** — `mpv`/`libmpv`, `ffmpeg`, and `ffprobe` run isolated from your filesystem, credentials, and network using macOS Seatbelt (`sandbox-exec`) and Windows AppContainer + Job Objects.
- **Zero-disk encrypted ingest & lossless container cleaning** — Upload local files or direct HTTPS links straight into encrypted cloud storage through bounded RAM. Optionally remux inside the sandbox into clean `.mkv` files—preserving 4K, HDR, Dolby Vision, and lossless audio while stripping attachments, embedded fonts, data streams, and untrusted metadata before bytes reach the cloud.
- **Full-fidelity native playback & hardware offline copies** — Native `mpv` playback on Windows and Apple Silicon macOS with HDR handling, embedded/sidecar subtitles, resume positions, skip markers, posters, format filters, and Watchlist. Convert custom offline copies on the fly with VideoToolbox (macOS) or NVIDIA NVENC/NVDEC (Windows).
- **Hardened, approval-gated LAN sharing (off by default)** — Share selected movies on your own Wi-Fi/LAN without opening up your library:
  - **TV Sharing (DLNA)** runs behind a loopback-bound proxy that answers only RFC 1918 addresses, requires explicit per-device approval (tracking IP + ARP MAC address), handles SRT and burned-in PGS/VobSub subtitles, and auto-stops on idle or network change.
  - **Web Sharing** serves a local browser player and QR-paired phone remote protected by short-lived 6-digit pairing codes.

---

## Settings → Labs (optional power-user modules)

Core encrypted playback, sandboxing, lossless container cleaning, and LAN sharing work out of the box on any Windows or macOS machine. Setup-specific and advanced capabilities are gated behind **Settings → Labs** (off by default on a fresh install, non-destructive when toggled off):

- **Local AI** — Connects to a local OpenAI-compatible LLM server for automatic franchise detection, title cleanup, and AI-assisted metadata/recommendations.
- **Remote Host & Wake-on-LAN** — Offloads heavy transcoding or hosting to another machine on your network, with automatic Wake-on-LAN.
- **Cloud Sync** — Syncs library metadata, watch history, playback position, and shared caches across devices via an optional self-hosted sync server (`server/`).
- **Track Tools** — Automated audio/subtitle track detection & review, and PGS subtitle OCR. *(Lossless **Clean container** stays in Core.)*
- **Public Web Share Gateway** — Integrates with a Caddy + Gateway reverse proxy (`gateway/`, `deploy/windows/`) for password- and token-gated remote browser access.
- **External Local Control** — Exposes a loopback control API for external local dashboards.
- **Samsung / Tizen TV** — Companion pairing and controls for the Tizen TV client (`tv/tizen/`).
- **Diagnostics & Tracing** — Deep drive/playback request tracing, profiling, and video debug options.

---

## Quick start

Requires **Git** and **Node.js 22** (plus Homebrew `mpv` on Apple Silicon macOS):

```bash
git clone https://github.com/LukasDahlgren/Lumex.git
cd Lumex/app
npm ci
npm run dev
```

On first launch, the setup assistant lets you start with local files immediately or connect an `rclone crypt` remote (`movies-crypt:`).

---

## Guides & documentation

- [Documentation index](docs/README.md)
- [Cloud storage setup (`rclone crypt`)](docs/setup/rclone-setup.md)
- [Media safety & sandboxing](docs/reference/media-safety.md)
- [Cross-device sync](docs/setup/cloud-sync.md)
- [Development, builds & releases](docs/development/development.md)

> **Intended use:** Lumex is a personal media library and player for video files you own or are legally authorized to store and stream (such as home videos, personal recordings, DRM-free purchases, and public-domain films). Always follow applicable copyright laws and your cloud storage provider's terms of service.
