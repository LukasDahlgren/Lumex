# Lumex

<img src="app/build/icons/icon.png" width="96" alt="Lumex app icon">

**Private, single-user encrypted video streaming for Windows and macOS.**

A strictly personal media library—no accounts, no remote sharing, and zero local storage required. Stream your own videos and movies directly from any `rclone`-encrypted cloud storage (Hetzner Storage Box/SFTP, Cloudflare R2, Backblaze B2, Dropbox, OneDrive, pCloud, Google Drive, S3, WebDAV, and more)—or play local files—with `mpv`. Files, filenames, and folder names are encrypted with your own keys before upload, decrypted locally on the fly, and handled inside OS-level sandboxes so untrusted media stays isolated.

[Build Lumex](#build-and-run) · [Adding & uploading videos](#adding-and-uploading-videos) · [Privacy & safe streaming](#privacy-and-safe-streaming) · [Set up cloud storage](docs/setup/rclone-setup.md) · [Sync across devices](docs/setup/cloud-sync.md)

> **Intended use:** Lumex is a personal media library and player for video files you own or are legally authorized to store and stream—such as home videos, personal recordings, DRM-free purchases, and public-domain or open-license films. Do not use Lumex to download, store, or stream copyrighted material without permission, and always follow applicable copyright laws and your cloud provider’s terms of service.

## Privacy and safe streaming

- **Single-user by design**: Built for one owner, with no user accounts and no public links. Decryption keys stay on the machine doing the streaming, and encrypted cloud libraries stream on demand with zero local storage required (with optional playback disk caching on Windows and macOS). TV Sharing and Web Sharing only let devices on your own private network (Wi-Fi/LAN) watch the movies you choose to share.
- **Client-side encryption (`rclone crypt`)**: Video files, filenames, and folder names are encrypted on your device before reaching your cloud provider. Encryption keys stay in your local `rclone.conf` (protected with owner-only permissions) and decryption happens locally during playback—your storage provider only sees encrypted blobs.
- **OS-level media sandboxing**: `mpv`/`libmpv`, `ffprobe`, and `ffmpeg` run isolated from your files, credentials, and network using macOS Seatbelt (`sandbox-exec`) and Windows AppContainer + Job Objects.
- **Optional container cleaning**: Cloud transfers preserve the original file by default after HTTPS/DNS and 4 KiB container-header checks. Enable **Clean container** in transfer Options to losslessly remux inside the sandbox into clean `.mkv` files—preserving 4K, HDR, Dolby Vision, and lossless audio while stripping attachments, embedded fonts, data streams, and untrusted metadata before bytes reach cloud storage. Existing cloud videos can be cleaned on demand from the UI.
- **TV Sharing (DLNA)**: Off until you start it. `rclone serve dlna` stays bound to loopback behind a hardened proxy that answers only private (RFC 1918) LAN addresses. With LAN approval on (the default), unknown devices get `403 Forbidden` until you approve them in Lumex (allow once, remember, or block). Each approval records the device's hardware (MAC) address from the host's ARP table as well as its IP, and Lumex asks again if a different device shows up on an approved IP; when the MAC can't be read, the IP alone decides. You choose the scope (all movies, Cleaned or Deep Cleaned movies only, or selected movies), and sharing stops after 30 idle minutes by default or as soon as your network changes. DLNA itself has no encryption or passwords, so anyone on an approved device can browse the shared movies.
- **Web Sharing (browser player and phone remote)**: Off until you start it. Lumex serves a library, player and remote to browsers on your private network (for example `lumex.local`) and shares the same movies as TV Sharing. Each browser pairs with a six-digit code that expires after 5 minutes and stops working after 5 wrong attempts. A phone can instead scan a QR code: the one on the Sharing page carries that same code, and **Connect phone** on a paired screen shows a one-use code that expires after 5 minutes and pairs the phone as a remote (a guest if the screen is a guest). The code travels only in the part of the link that browsers never send to a server, and the page removes it from the address bar. Trusted browsers get their own revocable credential (Lumex stores only a hash of it) that is replaced the first time the browser connects in each sharing session, so a copied cookie stops working once the real browser is back. Guest sessions are never saved and cannot change your Favorites or Watchlist. Video, HLS and subtitle requests also need a short-lived stream token tied to that browser, that movie and the current sharing session. Every page, command and media request is checked against the device's role and the current share, and sharing stops when your network changes. On the LAN, pages and video travel over plain HTTP, so other devices on the same network could observe the traffic. This listener has no domain or proxy mode: it answers only its own address on the home network. The pages load nothing from third parties: posters and artwork are fetched by the host in the background and served from its own cache. Drive credentials, `rclone` keys and internal playback addresses never leave the host.
- **Sharing activity stays local**: The sharing dashboard's connected devices, IP addresses, browser names and data totals are kept in memory only and cleared when that sharing stops.
- **Opt-in Discover & local taste profile**: Discover movie suggestions are **off by default**. Turning Discover on in Settings (or from the Discover view) sends the TMDB IDs of up to 20 of your top-weighted movies to TMDB to fetch recommendations; your taste profile, convergence scoring, dismissals, and suggestions are computed and stored locally on your device, with multi-day on-disk caching for offline use. Your Watchlist works independently whether Discover is on or off. Legal streaming/rent/buy availability is queried from TMDB (powered by JustWatch) for your chosen region.
- **Clear trust boundaries**: No sync server is needed to play local files or stream encrypted cloud videos—everything stays local as JSON files by default. If you opt into [cross-device sync](docs/setup/cloud-sync.md) to share watch history, watchlist, Discover dismissals/seen marks, and organization across multiple computers, your own self-hosted sync server (Docker/PostgreSQL on your own machine, VPS, or any PaaS) stores library metadata (paths, watch history, custom titles, watchlist, diagnostics) over HTTPS with a bearer token—it is not client-side encrypted, and it never sees your video files or `rclone` keys. An optional [10 GB Railway cache](docs/setup/cloud-sync.md#optional-10-gb-railway-cache) stores client-encrypted preload ranges, subtitles and TMDB lists in a private bucket.

See [Media safety & sandboxing](docs/reference/media-safety.md) for the full threat model and implementation details.

## Build and run

Git clones the source and Node.js 22 builds it. On macOS, Homebrew’s `mpv` supplies the player library for source builds. Install any of these tools you’re missing.

**Windows with WinGet**

```powershell
winget install --id Git.Git -e
winget install --id OpenJS.NodeJS.22 -e
```

Open a new PowerShell window after installing the tools.

**macOS (Apple Silicon only) with Homebrew**

```bash
brew install git node@22 mpv
export PATH="$(brew --prefix node@22)/bin:$PATH"
```

**Build and launch on either platform**

```bash
git clone https://github.com/LukasDahlgren/Lumex.git
cd Lumex/app
npm ci
npm run dev
```

On first launch, a short setup assistant asks whether to use local files only or connect encrypted cloud storage. For cloud storage, it finds `rclone`, checks for the `movies-crypt:` remote (with copyable setup commands if it's missing), and tests the connection. You can skip it at any step and reopen it from **Settings → Playback → Setup assistant**. To add files without it, choose **Add → Keep Local** to add a video or folder. FFmpeg’s `ffprobe` is optional for local playback and adds detailed media format detection; FFmpeg is required only for optional container cleaning and Deep Clean; original cloud uploads do not require it.

## Connect encrypted cloud storage

Configure an encrypted `crypt` remote named `movies-crypt:` wrapping any `rclone`-supported storage backend (such as Hetzner Storage Box/SFTP, Cloudflare R2, Backblaze B2, Dropbox, OneDrive, pCloud, Google Drive, or S3), then choose **Library → Sync Library from Cloud** to load or refresh your library. The setup assistant (first launch, or **Settings → Playback**) checks each of these steps for you. The Apple Silicon package includes the rclone worker as **Lumex Drive**. The setup guide covers installing the terminal tool and configuring the remote. Lumex streams the original video directly through local decryption without requiring a full local download or cloud transcoding. [Cloud storage setup](docs/setup/rclone-setup.md).

## Downloading for offline playback

Choose **Download** on a cloud movie. **Original file** saves the decrypted movie unchanged. For a smaller copy, choose **Custom bitrate** with **Keep resolution** or **Up to 1080p**. Drag the slider or type a target video bitrate in Mbps. The dialog estimates the saved size and the free space needed for a custom download. It allows for audio and a safety margin. Lumex checks the actual tracks and writable space on the selected drive before converting. Actual sizes vary.

For faster conversion, check **Prioritize encoding speed**. This may reduce picture quality at the same bitrate. It starts off for each download. On Mac, compatible H.264 and HEVC movies use hardware decoding and scaling automatically when shrinking to 1080p. If the first frame cannot be converted that way, Lumex uses parallel CPU scaling and keeps hardware encoding.

On Windows, Lumex tries NVIDIA hardware decoding for compatible H.264 and HEVC custom downloads. **Transfers** shows whether NVDEC or the CPU is decoding the video. If the driver cannot run inside the sandbox, Lumex uses CPU decoding and keeps NVENC encoding. See the [Windows test checklist](docs/development/development.md#windows-nvdec-test-on-the-rtx-3070).

The time estimate uses the original file size and recent cloud speed. If no measurement is available, Lumex assumes 40 MB/s (320 Mbps). You can enter a different speed for the estimate. Downloading and converting overlap, so the slower step determines the initial estimate. Conversion times are rough projections from short Apple M3 tests. If the runtime is unknown, the dialog shows transfer time alone. **Transfers** updates the remaining time from actual conversion progress once the job is running.

Custom downloads read the full cloud file and convert it as it arrives, saving only the local MKV. They use VideoToolbox on macOS or NVIDIA NVENC on Windows. The copy contains HEVC video, AAC audio and supported embedded text subtitles. Dolby Vision and Atmos may be lost. Use **Original file** for unsupported sources or to retain every track. Cancel a conversion in **Transfers**. Open the saved file as a local movie to play it offline.

## Adding and uploading videos

Click **Add** (or press `N`) to choose how a video enters your library. All cloud uploads require `rclone` and `ffmpeg`/`ffprobe`, can be paused, resumed, or canceled from the **Transfers** panel, and can continue in the system tray if you hide/close the window (quitting the app cancels active transfers).

1. **Direct URL → Encrypted Cloud (`0 GB` local disk)** — **Add → Direct URL**
   Paste a direct HTTPS video download link (optionally with a filename, cloud folder, or `Cookie` header). By default Lumex checks HTTPS/DNS/container headers, preserves the original bytes and extension, and encrypts/uploads through bounded RAM without a complete local staging file. Under **Options**, **Clean container** enables concurrent sandboxed remuxing to MKV; **Deep clean** adds local re-encoding and implies cleaning. Both processing modes publish only after FFmpeg and the upload succeed. All modes verify the staged cloud object's decrypted size before publication. Only cleaning requires readable duration/sequentially readable input; original transfer can preserve MP4/MOV with metadata at the end.
   - *Requirements:* Direct HTTPS file link with a valid `Content-Length` and a sequentially readable container (for MP4/MOV files with metadata at the end, save locally and use **Upload Local Files**).

2. **Encrypt from Cloud (`0 GB` local disk)** — **Add → Encrypt from Cloud**
   Migrate existing unencrypted videos already sitting on another `rclone` cloud remote. Pick a source remote and optional folder, click **Scan**, select the videos to migrate, and Lumex streams them through RAM—sanitizing, encrypting on the fly, and publishing into `movies-crypt:` (automatically skipping your existing encrypted folder). Enable **Remove unencrypted original** in **Options** to delete the source file automatically only after the encrypted copy is verified.

3. **Upload local files → Encrypted Cloud** — **Add → Upload Local Files** *(or drag-and-drop while Upload is open)*
   Select existing videos on your computer to encrypt on the fly and upload to `movies-crypt:`. You can optionally remove the local copy automatically once the uploaded cloud file is verified.

4. **Keep local (no upload)** — **Add → Keep Local** *(or drag-and-drop onto the main window)*
   Add local video files or folders to your library in place—no copying, no cloud account, and no upload.

## What you can do

- Stream original 4K, HDR, and Dolby Vision videos from any `rclone`-encrypted cloud storage or local disk with `mpv`.
- Browse posters, filter by format, resume playback where you left off, maintain a cross-device Watchlist with automatic library matching, and optionally opt into locally computed Discover recommendations with legal where-to-watch availability (powered by JustWatch).
- Upload local files or direct HTTPS links in the background—encrypted by default, with optional container cleaning and Deep Clean.
- Share videos to a smart TV over a hardened, approval-gated DLNA proxy on your local network. Text subtitles (embedded or a `.srt` next to the movie) reach the TV as SRT, and Blu-ray/DVD image subtitles (PGS, VobSub) are burned into the picture when the TV has no text subtitle to show (on by default; turn it off in TV Sharing settings).
- Optionally sync your cloud library index, watch history, playback position, and virtual folders across computers using a self-hosted sync server (not required for streaming—single-device playback works without any server). [Cross-device sync](docs/setup/cloud-sync.md).

## Settings → Labs (optional power-user modules)

Core encrypted cloud and local playback, sandboxing, lossless container cleaning, and basic LAN TV/Web Sharing work out of the box on any Windows or macOS machine. Setup-specific and power-user capabilities live under **Settings → Labs** (off by default on a fresh install, non-destructive when toggled off):

- **Local AI** — Connects to a local OpenAI-compatible LLM server for franchise detection, title cleanup, and AI-assisted metadata/recommendations.
- **Remote Host & Wake-on-LAN** — Offloads heavy transcoding or hosting to another machine on your network, with automatic Wake-on-LAN.
- **Cloud Sync** — Syncs library metadata, watch state, and shared caches across devices via the optional self-hosted sync server (`server/`).
- **Deep Clean & Track Tools** — Batch re-encoding queue, automated audio/subtitle track cleanup & review, and PGS subtitle OCR. *(Lossless **Clean container** stays in Core.)*
- **Public Web Share Gateway** — Integrates with an external Caddy + Gateway reverse proxy (`gateway/`, `deploy/windows/`) for password- and token-gated remote browser access.
- **External Local Control** — Exposes a loopback control API for external local dashboards (such as Fleet).
- **Samsung / Tizen TV** — Companion pairing and controls for the Tizen TV client (`tv/tizen/`).
- **Diagnostics & Tracing** — Deep drive/playback request tracing, profiling, and video debug options.

## More guides

Browse the [documentation index](docs/README.md) for setup guides and development notes.

- [Cloud storage setup](docs/setup/rclone-setup.md) for configuring `rclone crypt` with any cloud provider.
- [Media safety & sandboxing](docs/reference/media-safety.md) for isolation, ingest sanitization, and DLNA protections.
- [rclone cheat sheet](docs/setup/rclone-cheatsheet.md) for direct `rclone` commands.
- [Development and releases](docs/development/development.md) for source builds, tests, and packaging.
