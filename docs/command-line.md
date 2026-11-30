# Command-line tools

GWatch includes optional macOS and Windows commands for an encrypted Google Drive library. Install mpv and configure your remotes with the [Drive setup guide](rclone-setup.md). The browser fallback requires Python 3.10 or newer and uses the standard library.

## Install the commands

On macOS, clone the repository and run the installer. Install Python with `brew install python` if you want the browser fallback. Install `fzf` for an optional fuzzy picker.

```bash
git clone https://github.com/LukasDahlgren/GWatch.git ~/GWatch
cd ~/GWatch
./macos/install.sh
source ~/.zshrc
```

On Windows, clone the repository and run the PowerShell installer, or double-click `windows/install.bat`. Open a new terminal afterward to pick up the PATH change. For the browser UI, install Python with `winget install Python.Python.3.13`.

```powershell
git clone https://github.com/LukasDahlgren/GWatch.git "$HOME\GWatch"
cd "$HOME\GWatch"
.\windows\install.ps1
```

Run `gls --refresh` for the first Drive scan. Later calls to `gls` use the saved library by default. See the [rclone cheat sheet](rclone-cheatsheet.md) for direct rclone equivalents.

## Command reference

Run any command with `--help` for full flags and examples.

| Command | What it does |
| --- | --- |
| **`gwatch`** | Opens the local browser UI to browse your poster wall or list view, search/filter (`4K`, `DV`, `HDR`, `History`, `Archived`), archive/restore or delete movies, click **▶ Play in mpv**, add new movies from direct URLs, and optionally sync state across devices via Railway. |
| **`gplay [query \| url]`** | **Terminal movie launcher.** Run `gplay` to pick from a list (or `gplay dune` to search) — automatically starts a local decrypt stream, opens `mpv`, and cleans up when you close `mpv`. |
| **`gmovie [url] [name]`** | Streams a direct HTTP/HTTPS file link straight into `movies-crypt:` with `rclone copyurl` without staging a full local copy. Run with no arguments for an interactive paste loop. Supports `--cookie`, `--header`, and `--dest`. |
| **`gserve [port]`** | Starts a local HTTP decrypt server (`http://127.0.0.1:8080`) for browsing or external players like VLC. Add `--open` to open in browser, or `--lan` to share on your local Wi-Fi. |
| **`gtv [name]`** | Starts a DLNA media server (`My Movies`) so Smart TVs (e.g. Samsung TV) on your Wi-Fi can browse and play `movies-crypt:` directly. |
| **`gupload <path> [--move]`** | Encrypts and uploads local file(s) or folders to `movies-crypt:`. Add `--move` to auto-delete the local file after verified upload, `--dest <dir>` for subfolders, or `--include "*.mkv"`. |
| **`gdownload [query] [dest]`** | Downloads and decrypts a movie from `movies-crypt:` to your machine (`--multi-thread-streams 8`). Run with no args to pick interactively, or `--all` to download everything. |
| **`gls [subpath]`** | Lists cached decrypted filenames and sizes. Add `--refresh` to scan Drive or add `--space` to also check Google Drive free/used storage. |
| **`grm [query] [--cleanup]`** | Deletes a movie from `movies-crypt:` (with confirmation). Run `grm --cleanup` to permanently empty Google Drive Trash and reclaim space immediately. |
| **`gencrypt [gdrive-path]`** | Stream-encrypts existing unencrypted files/folders from `gdrive:` into `movies-crypt:` without staging a full local copy. Run with no args to list `gdrive:`. |

---

## Everyday Examples

### Watch a movie (without copying URLs)

**Open the browser UI:**
```bash
gwatch
```
The browser UI runs at `http://127.0.0.1:8765`.

**Play from the terminal:**
```bash
gplay            # Pick from your library (uses fzf if installed)
gplay dune       # Immediately streams the matching movie in mpv
```

### Add a movie from a direct download link (without a local download)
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
