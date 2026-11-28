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
  GWatch App /      gplay          gtv
     gwatch       (CLI picker    (DLNA server
  (Desktop/Web     -> mpv)       for Smart TV)
   -> 1-click mpv)
```

---

## GWatch Desktop App (Electron)

GWatch ships as a standalone **Electron desktop app** in [`app/`](./app/) with zero Python runtime required at launch — it talks directly to `rclone`, `mpv`, and `ffprobe` in Node.js and uses the same local cache files (`library-cache.json`, `media-cache.json`, `poster-cache.json`, `media-overrides.json`) as `ui/gwatch.py`.

### Native Desktop Features
- **Zero-Python runtime:** Pure TypeScript/Node.js main process + sandboxed renderer — only `rclone` and `mpv` (plus optional `ffprobe`) are needed.
- **System tray & background transfers:** Closing the window while an upload/transfer is active keeps GWatch running quietly in the system tray with live tooltip progress and native OS completion notifications.
- **Drag-and-drop local uploads:** Drop `.mkv`/`.mp4`/`.mov` files anywhere onto the window (or use the **Upload Local Files** tab) to encrypt on the fly via `rclone copy` / `rclone move` directly to `movies-crypt:`.
- **Native menus & shortcuts:** Platform application menu (`File`, `Edit`, `Library`, `View`, `Window`), persistent window bounds, single-instance focus, and macOS hidden-inset titlebar.
- **Packaged installers & auto-updates:** Build standalone Windows (one-click NSIS installer / portable `.exe`) and macOS (`.dmg` + `.zip`) bundles with `electron-builder`, with built-in GitHub Releases auto-updating via `electron-updater` (silent in-place replacement on Windows, one-click release download on macOS/portable).

### Run & Build the Desktop App

Requires **Node.js 20+**:

```bash
cd app
npm install
npm run dev        # Build TypeScript + renderer and launch GWatch
```

**Package standalone builds (auto-cleans old `app/release/` builds first):**

```bash
cd app
npm run pack       # Unpacked executable (app/release/win-unpacked/GWatch.exe or mac*/GWatch.app)
npm run dist:win   # Windows NSIS installer + portable .exe
npm run dist:mac   # macOS arm64/x64 .dmg + .zip
```

**Publishing a new release (auto-updates installed apps):**

```bash
cd app && npm version patch --no-git-tag-version && cd ..
git add app/package.json app/package-lock.json
git commit -m "chore: release v1.0.1"
git tag v1.0.1
git push origin main --follow-tags
```

Pushing a `v*` tag triggers [`.github/workflows/release.yml`](./.github/workflows/release.yml), which builds Windows and macOS installers and publishes them to GitHub Releases. Installed GWatch apps automatically detect the new release (or via **Check for Updates...** in the menu/tray) and replace the old build cleanly in place.

> Both desktop launchers (`windows/launch-app.ps1` and macOS `GWatch.app` installed by `macos/install.sh`) automatically prefer the built/packaged Electron desktop app when present and fall back to the Python `ui/gwatch.py` Web UI otherwise.

---

## Setup

### Requirements

| Tool | Needed for | Notes |
| --- | --- | --- |
| **rclone** | Everything | Handles Google Drive + `movies-crypt:` encryption |
| **mpv** | `gplay`, `gwatch`, Desktop App | On macOS, IINA also works (`GMOVIE_PLAYER=iina`). On Windows, you can alternatively drop portable `mpv.exe` in the repo root or GWatch data folder. |
| **Node.js 20+** *(optional)* | GWatch Electron Desktop App | Only needed to build/run [`app/`](./app/) from source (packaged installers bundle Electron) |
| **Python 3.10+** *(optional)* | `gwatch` Web UI fallback | Standard library only — no `pip install` needed; not required for the Electron Desktop App |
| **ffmpeg** *(optional)* | `gwatch` metadata | Provides `ffprobe` for automatic 4K/HDR/DV/codec/audio probing |
| **fzf** *(optional, macOS)* | `gplay`, `gdownload`, `grm` | Fuzzy CLI picker (falls back to a numbered list without it) |

### Credentials & Secrets (`rclone.conf`)

All Google Drive auth and encryption keys live in a **single file** (`rclone.conf`, excluded from Git):

| Remote | Field | What it is | How you get it |
| --- | --- | --- | --- |
| `[gdrive]` | `client_id` | Google Cloud OAuth 2.0 Client ID | Google Cloud Console → OAuth Desktop app *(strongly recommended for full speed)* |
| `[gdrive]` | `client_secret` | Google Cloud OAuth 2.0 Client Secret | Paired with `client_id` in Google Cloud Console |
| `[gdrive]` | `token` | OAuth access + refresh token JSON | Generated automatically via browser sign-in (`rclone config` / `rclone config reconnect gdrive:`) |
| `[movies-crypt]` | `password` | Client-side encryption key *(obscured by rclone)* | Generated in `rclone config` — **must be identical on all machines** |
| `[movies-crypt]` | `password2` | Client-side encryption salt *(obscured by rclone)* | Generated in `rclone config` — **must be identical on all machines** |

- **Moving to a second machine (e.g. Windows ↔ Mac):** Copy `rclone.conf` directly via a password manager or AirDrop — it already contains all 5 values above, so you don't need to re-enter any IDs or secrets. If you use Railway cloud sync, also copy `.gwatch-sync.json` into the repo root so your archive list, watch history, custom titles/posters, and metadata caches sync automatically.
  - **Windows:** `%APPDATA%\rclone\rclone.conf`
  - **macOS:** `~/.config/rclone/rclone.conf` (`chmod 600 ~/.config/rclone/rclone.conf`)
- **Starting from scratch:** See [`docs/rclone-setup.md`](./docs/rclone-setup.md) for the step-by-step Google Cloud OAuth + `rclone config` guide.

---

### macOS

1. **Clone the repo:**
   ```bash
   git clone https://github.com/LukasDahlgren/streaming.git ~/streaming
   cd ~/streaming
   ```

2. **Install dependencies** (via [Homebrew](https://brew.sh/)):
   ```bash
   brew install rclone mpv python
   # Optional (auto HDR/codec probing + fuzzy CLI picker):
   brew install ffmpeg fzf
   ```
   *(macOS ships with Python 3.9, while `gwatch` requires Python 3.10+, so install Homebrew `python`.)*

3. **Add `rclone.conf`:**
   - **Copying from Windows:** place `%APPDATA%\rclone\rclone.conf` at `~/.config/rclone/rclone.conf` and lock permissions:
     ```bash
     mkdir -p ~/.config/rclone
     # copy rclone.conf into ~/.config/rclone/rclone.conf, then:
     chmod 600 ~/.config/rclone/rclone.conf
     ```
   - **Setting up from scratch:** follow [`docs/rclone-setup.md`](./docs/rclone-setup.md).

4. **Install the `g*` commands:**
   ```bash
   ./macos/install.sh
   source ~/.zshrc
   ```

5. **Verify:**
   ```bash
   gls       # Lists your encrypted library (run `rclone config reconnect gdrive:` if Google asks to re-auth)
   gwatch    # Opens the Web UI
   ```

---

### Windows

1. **Clone the repo:**
   ```powershell
   git clone https://github.com/LukasDahlgren/streaming.git "$HOME\streaming"
   cd "$HOME\streaming"
   ```

2. **Install dependencies:**
   ```powershell
   winget install Rclone.Rclone mpv.net Python.Python.3.13
   # Optional (auto HDR/codec probing in gwatch):
   winget install Gyan.FFmpeg
   ```
   *(If you prefer portable `mpv`, drop `mpv.exe` into the repo root instead of installing `mpv.net`.)*

3. **Add `rclone.conf`:**
   - **Copying from macOS:** copy `~/.config/rclone/rclone.conf` to `%APPDATA%\rclone\rclone.conf`.
   - **Setting up from scratch:** follow [`docs/rclone-setup.md`](./docs/rclone-setup.md).

4. **Install the `g*` commands:**
   ```powershell
   .\windows\install.ps1
   ```
   *(Or double-click `windows\install.bat`.)* Open a **new terminal** so the updated `PATH` takes effect.

5. **Verify:**
   ```powershell
   gls       # Lists your encrypted library
   gwatch    # Opens the Web UI
   ```

---

### Cross-Device Cloud Sync (Optional — Railway + Postgres)

To share **watch history, archived movies, custom titles/posters, `ffprobe` metadata, poster cache, and the cached library index** across your Mac and Windows machines (while keeping `rclone.conf` keys and video streaming 100% local):

#### Connect another device to an existing Railway sync server
Copy `.gwatch-sync.json` (gitignored) into the repo root on the new machine:
```json
{
  "url": "https://<your-service>.up.railway.app",
  "token": "<your-GWATCH_SYNC_TOKEN>"
}
```
*(Or set `GWATCH_SYNC_URL` and `GWATCH_SYNC_TOKEN` as environment variables.)* `gwatch` detects it automatically on launch, pulls cloud state in the background, and syncs all future edits, archives, deletes, and plays.

#### Deploy your own sync server via Railway CLI
```bash
railway init --name gwatch-sync
railway add --database postgres
railway add --service gwatch-sync

# Link Postgres and set a random bearer token
railway variable set 'DATABASE_URL=${{Postgres.DATABASE_URL}}' --service gwatch-sync --skip-deploys
railway variable set GWATCH_SYNC_TOKEN --stdin --service gwatch-sync --skip-deploys <<< "$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"

# Generate a public HTTPS domain and deploy ./server
railway domain --service gwatch-sync --port 8080
railway up ./server --path-as-root --service gwatch-sync
```
To redeploy after backend updates to `server/`:
```bash
railway up ./server --path-as-root --service gwatch-sync
```

---

## Command Reference (Same on macOS & Windows)

Run any command with `--help` for full flags and examples.

| Command | What it does |
| --- | --- |
| **`gwatch`** | Opens a **custom dark-mode Web UI** in your browser to browse your poster wall or list view, search/filter (`4K`, `DV`, `HDR`, `History`, `Archived`), archive/restore or delete movies, click **▶ Play in mpv**, add new movies from direct URLs, and optionally sync state across devices via Railway. |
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
| `TMDB_API_KEY` | *(unset)* | Optional TMDB API key or v4 Bearer token for posters in `gwatch` (defaults to zero-key IMDb + iTunes) |
| `GWATCH_SYNC_URL` | *(from `.gwatch-sync.json`)* | Optional Railway sync API base URL (e.g. `https://...up.railway.app`) for cross-device state & history sync |
| `GWATCH_SYNC_TOKEN` | *(from `.gwatch-sync.json`)* | Bearer token matching `GWATCH_SYNC_TOKEN` on your Railway sync service |
| `GWATCH_DEVICE` | *(hostname)* | Optional device label recorded with watch history entries |

---

## Repository Layout

```text
.
├── README.md                 # This guide
├── app/                      # GWatch Electron desktop app (TypeScript + Node.js, zero Python)
│   ├── package.json          # Scripts: dev, build, typecheck, pack, dist:win, dist:mac
│   ├── electron-builder.yml  # Windows (NSIS/portable), macOS (DMG), Linux (AppImage) packaging
│   ├── tsconfig.json
│   ├── scripts/
│   │   └── copy-renderer.mjs # Copies renderer assets & icons into dist/ and assets/
│   └── src/
│       ├── main/             # Electron main process (rclone, mpv, store, jobs, tray, IPC)
│       ├── preload/          # Sandboxed contextBridge IPC API (window.gwatch)
│       ├── renderer/         # Dark-mode UI (index.html, styles.css, app.js)
│       └── shared/           # Shared TypeScript IPC & cache types
├── docs/
│   └── rclone-setup.md       # Step-by-step rclone + crypt + Mac/Windows sync guide
├── rclone-cheatsheet.md      # Raw rclone commands reference (macOS & Windows)
├── ui/
│   └── gwatch.py             # Cross-platform local Web UI fallback (zero external Python deps)
├── server/
│   ├── app.py                # FastAPI + Postgres sync backend (deployed to Railway)
│   ├── Dockerfile            # Container build for Railway
│   └── requirements.txt      # Backend Python dependencies
├── macos/
│   ├── install.sh            # Symlinks commands into ~/.local/bin & installs GWatch.app
│   ├── uninstall.sh          # Removes symlinks & GWatch.app
│   └── bin/                  # Bash/Zsh scripts (gmovie, gwatch, gplay, ...)
└── windows/
    ├── install.bat           # Double-click installer
    ├── install.ps1           # Adds windows\bin to User PATH & desktop shortcut
    ├── launch-app.ps1        # Silent desktop launcher (prefers Electron app, falls back to gwatch.py)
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
