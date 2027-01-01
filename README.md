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

| Converting video for | NVIDIA graphics card with HEVC encoding (Windows) | Apple silicon Mac | Other computers |
| --- | --- | --- | --- |
| Browser streaming and TVs (DLNA) | Graphics card | Mac's video hardware for HEVC, CPU for H.264 | Original quality only |
| Smaller downloads (**Custom bitrate**) | Graphics card | Mac's video hardware | Not available |

Conversion is for NVIDIA and Apple silicon. Other computers play and share the original. **Processor only** is the opt-in for slow conversion. AMD and Intel graphics are not used for conversion on Windows.

Playback, Local AI, picture-subtitle OCR, viewer devices, and the other hardware-dependent features are listed in [Hardware support](docs/reference/hardware-support.md).

### Movie details from TMDB (optional)

A free [TMDB](https://www.themoviedb.org/) API key adds descriptions, cast, backdrops, TV show artwork, Discover suggestions, TMDB search and franchise detection. Without one, playback, your library, cloud storage and sharing work as usual, and movies still get posters and basic details from IMDb and iTunes.

Create a key in your [TMDB account settings](https://www.themoviedb.org/settings/api), then paste it in the setup assistant or under **Settings → TMDB**. Lumex checks it and keeps it encrypted on your computer. A `TMDB_API_KEY` environment variable also works, and wins over a saved key.

---

## How it works

**Add a movie.** It streams through memory to your cloud storage, cleaned if you choose and always encrypted.

<p align="center">
  <img src="docs/assets/ingest-flow.svg" alt="A movie flows from a download link into your laptop's memory, is cleaned and encrypted, and flows up to cloud storage. No local storage is needed." width="880">
</p>

**Watch it.** Lumex decrypts the movie on your computer as it streams and plays it in a sandboxed player.

<p align="center">
  <img src="docs/assets/stream-flow.svg" alt="Encrypted data flows from cloud storage into your laptop, is decrypted and plays in 4K HDR inside a sandboxed player." width="880">
</p>

**Watch on other screens.** Turn on [sharing](docs/setup/sharing.md) for browsers and TVs, and choose who gets in.

<p align="center">
  <img src="docs/assets/share-flow.svg" alt="Your computer decrypts movies and sends them to a TV, another computer and a phone, each playing a different movie. The TV connects over Wi-Fi; the others over Wi-Fi, Tailscale or a public address." width="880">
</p>

---

## What makes Lumex different

- **No server, no accounts, no local disk required** — Single-user by design. Stream directly from any `rclone`-supported storage backend (SFTP/Storage Box, S3, R2, B2, Google Drive, OneDrive, Dropbox, WebDAV, etc.) with on-the-fly local decryption, buffered in memory by default.
- **End-to-end client-side encryption (`rclone crypt`)** — Video files, filenames, and folder names are encrypted on your machine before upload. Decryption keys stay in your local `rclone.conf`, so your storage provider only ever sees encrypted blobs.
- **OS-level media sandboxing** — `mpv`/`libmpv`, `ffmpeg`, and `ffprobe` run isolated from your filesystem, credentials, and network using macOS Seatbelt (`sandbox-exec`) and Windows AppContainer + Job Objects.
- **Zero-disk encrypted ingest & lossless container cleaning** — Upload local files or direct HTTPS links straight into encrypted cloud storage through bounded RAM. Optionally remux inside the sandbox into clean `.mkv` files—preserving 4K, HDR, Dolby Vision, and lossless audio while stripping attachments, embedded fonts, data streams, and untrusted metadata before bytes reach the cloud.
- **Full-fidelity native playback & hardware offline copies** — Native `mpv` playback on Windows and Apple Silicon macOS with HDR handling, embedded/sidecar subtitles, resume positions, skip markers, posters, format filters, and Watchlist. Convert custom offline copies on the fly on [supported hardware](#supported-hardware): VideoToolbox (macOS) or NVIDIA NVENC/NVDEC (Windows).
- **Watch on other screens (off by default)** — Scan a QR code to watch in the browser on a phone or computer, at home or away through [Tailscale](https://tailscale.com), or play on a TV with DLNA. Only devices you let in can connect. See [Watch on other screens](docs/setup/sharing.md).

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
- [Watch on phones, computers and TVs](docs/setup/sharing.md)
- [Media safety & sandboxing](docs/reference/media-safety.md)
- [Cross-device sync](docs/setup/cloud-sync.md)
- [Development, builds & releases](docs/development/development.md)

> **Intended use:** Lumex is a personal media library and player for video files you own or are legally authorized to store and stream (such as home videos, personal recordings, DRM-free purchases, and public-domain films). Always follow applicable copyright laws and your cloud storage provider's terms of service.

Lumex is licensed under [GPL-3.0-only](LICENSE). See also the [third-party notices](THIRD_PARTY_NOTICES.md).
