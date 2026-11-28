# Encrypted Google Drive Streaming Guide & Scripts (macOS + Windows)

A zero-local-storage personal movie library and streaming toolkit for **macOS** and **Windows**. Files are encrypted client-side with **rclone crypt**, stored on **Google Drive**, ingested directly from URLs through RAM, and streamed in full native quality with **mpv** — using **0 GB of local disk space**.

```text
Direct Link ──▶ gmovie "URL"            (rclone copyurl, RAM only)
                      │
Local Files ──▶ gupload <file> [--move] (encrypts on the fly)
                      ▼
               [ movies-crypt: ]        (client-side encryption: contents, names & folders)
                      │
                      ▼
          [ gdrive:EncryptedMovies ]    (Google Drive cloud storage)
                      │
        ┌─────────────┼─────────────┐
        ▼             ▼             ▼
     gwatch         gplay          gtv
   (Web UI ->    (CLI picker    (DLNA server
   1-click mpv)   -> mpv)       for Smart TV)
```

---

## Quick Setup

### macOS

1. **Install dependencies** (via [Homebrew](https://brew.sh/)):
   ```bash
   brew install rclone mpv
   # Optional: ffmpeg for automatic real HDR/DV/codec detection in gwatch, fzf for fuzzy CLI picker
   brew install ffmpeg fzf
   ```
2. **Configure `rclone`** (`gdrive:` + `movies-crypt:`) — see [`docs/rclone-setup.md`](./docs/rclone-setup.md) (or copy your existing `rclone.conf` to `~/.config/rclone/rclone.conf`).
3. **Install the commands:**
   ```bash
   chmod +x macos/install.sh
   ./macos/install.sh
   source ~/.zshrc
   ```

### Windows

1. **Install dependencies:**
   ```powershell
   winget install Rclone.Rclone
   # Either install mpv globally OR drop portable mpv.exe in this repo folder:
   winget install mpv.net
   # Optional (for `gwatch` Web UI + automatic real HDR/DV/codec detection):
   winget install Python.Python.3.13
   winget install Gyan.FFmpeg
   ```
2. **Configure `rclone`** (`gdrive:` + `movies-crypt:`) — see [`docs/rclone-setup.md`](./docs/rclone-setup.md) (or copy your existing `rclone.conf` to `%APPDATA%\rclone\rclone.conf`).
3. **Install the commands:**
   - Double-click **`windows\install.bat`**, or run in PowerShell:
     ```powershell
     .\windows\install.ps1
     ```
   - Open a **new terminal** (PowerShell, Windows Terminal, or CMD) — all `g*` commands are now available everywhere!

---

## Command Reference (Same on macOS & Windows)

Run any command with `--help` for full flags and examples.

| Command | What it does |
| --- | --- |
| **`gwatch`** | Opens a **custom dark-mode Web UI** in your browser to search your library, see resolution/size badges, click **▶ Play in mpv** (no URL copying!), and add new movies from direct URLs. |
| **`gplay [query \| url]`** | **Terminal movie launcher.** Run `gplay` to pick from a list (or `gplay dune` to search) — automatically starts a local decrypt stream, opens `mpv`, and cleans up when you close `mpv`. |
| **`gmovie [url] [name]`** | Streams a direct HTTP/HTTPS file link straight into `movies-crypt:` through RAM (`rclone copyurl`, 0 GB disk). Run with no arguments for an interactive paste loop. Supports `--cookie`, `--header`, and `--dest`. |
| **`gserve [port]`** | Starts a local HTTP decrypt server (`http://127.0.0.1:8080`) for browsing or external players like VLC. Add `--open` to open in browser, or `--lan` to share on your local Wi-Fi. |
| **`gtv [name]`** | Starts a DLNA media server (`My Movies`) so Smart TVs (e.g. Samsung TV) on your Wi-Fi can browse and play `movies-crypt:` directly. |
| **`gupload <path> [--move]`** | Encrypts and uploads local file(s) or folders to `movies-crypt:`. Add `--move` to auto-delete the local file after verified upload, `--dest <dir>` for subfolders, or `--include "*.mkv"`. |
| **`gdownload [query] [dest]`** | Downloads and decrypts a movie from `movies-crypt:` to your machine (`--multi-thread-streams 8`). Run with no args to pick interactively, or `--all` to download everything. |
| **`gls [subpath]`** | Lists decrypted filenames and human-readable sizes in `movies-crypt:`. Add `--space` to also check Google Drive free/used storage. |
| **`grm [query] [--cleanup]`** | Deletes a movie from `movies-crypt:` (with confirmation). Run `grm --cleanup` to permanently empty Google Drive Trash and reclaim space immediately. |
| **`gencrypt [gdrive-path]`** | Stream-encrypts existing unencrypted files/folders from `gdrive:` into `movies-crypt:` through RAM (0 GB local disk). Run with no args to list `gdrive:`. |

---

## Everyday Examples

### Watch a movie (without copying URLs)

**Option A — Custom Web UI (`gwatch`):**
```bash
gwatch
```
Opens `http://127.0.0.1:8765` with your full library, instant search, 4K/HDR/Surround badges, one-click **▶ Play in mpv**, and an **+ Add from URL** drawer.

**Option B — Instant CLI (`gplay`):**
```bash
gplay            # Pick from your library (uses fzf if installed)
gplay dune       # Immediately streams the matching movie in mpv
```

### Add a movie from a direct download link (0 GB disk)
```bash
gmovie "https://example.com/path/to/Movie.2026.2160p.mkv"
gmovie "https://example.com/dl?id=123" "Movie.2026.2160p.mkv"
gmovie "https://example.com/dl?id=123" --cookie "session=abc123"
gmovie           # Interactive paste loop
```

### Upload local files or download & decrypt
```bash
gupload ./Movie.mkv                  # Upload and keep local file
gupload ./Movie.mkv --move           # Upload and delete local file after verification
gupload ./Folder --include "*.mkv"   # Upload all MKVs in a folder

gdownload                            # Pick a movie to download to current folder
gdownload dune ~/Downloads           # Download matching movie to ~/Downloads
```

### Watch on your Smart TV (DLNA)
```bash
gtv                  # Appears on TV as "My Movies"
gtv "Living Room"    # Custom DLNA server name
```

### Manage library & Google Drive space
```bash
gls --space                 # List movies + Google Drive quota
grm "Old.Movie.mkv"         # Delete a movie (prompts for confirmation)
grm --cleanup               # Empty Google Drive Trash to reclaim space
gencrypt "UnencryptedDir"   # Move & encrypt existing Drive files via RAM
```

---

## Configuration (Optional Environment Variables)

All scripts default to `movies-crypt:` and `gdrive:` out of the box. Override any default via environment variables:

| Variable | Default | Description |
| --- | --- | --- |
| `GMOVIE_REMOTE` | `movies-crypt` | Encrypted rclone remote name |
| `GMOVIE_DRIVE_REMOTE` | `gdrive` | Underlying Google Drive remote name |
| `GMOVIE_PORT` | `8080` | Default port for `gserve` |
| `GMOVIE_DLNA_NAME` | `My Movies` | Default DLNA server name for `gtv` |
| `GMOVIE_PLAYER` | `mpv` | Set to `iina` on macOS to use IINA CLI in `gwatch` |

---

## Repository Layout

```text
.
├── README.md                 # This guide
├── docs/
│   └── rclone-setup.md       # Step-by-step rclone + crypt + Mac/Windows sync guide
├── rclone-cheatsheet.md      # Raw rclone commands reference (macOS & Windows)
├── ui/
│   └── gwatch.py             # Cross-platform local Web UI (zero external Python deps)
├── macos/
│   ├── install.sh            # Symlinks commands into ~/.local/bin
│   ├── uninstall.sh          # Removes symlinks
│   └── bin/                  # Bash/Zsh scripts (gmovie, gwatch, gplay, ...)
└── windows/
    ├── install.bat           # Double-click installer
    ├── install.ps1           # Adds windows\bin to User PATH
    ├── uninstall.ps1         # Removes windows\bin from User PATH
    └── bin/                  # PowerShell scripts + .cmd shims
```

---

## More Docs & Maintenance

- **Setting up from scratch or syncing Mac ↔ Windows:** [`docs/rclone-setup.md`](./docs/rclone-setup.md)
- **Raw `rclone` commands cheat sheet:** [`rclone-cheatsheet.md`](./rclone-cheatsheet.md)
- **OAuth token expired?** (Happens every 7 days if your Google Cloud OAuth app is in Testing mode):
  ```bash
  rclone config reconnect gdrive:
  ```
- **Back up `rclone.conf`:** Store your `rclone.conf` (especially the `[movies-crypt]` password and salt) in your password manager. Without those keys, encrypted files on Google Drive cannot be recovered.
