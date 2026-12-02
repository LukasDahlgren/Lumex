# rclone cheat sheet

Use these commands to work with your encrypted Google Drive library from a terminal. [Drive setup](rclone-setup.md) · [GWatch command-line tools](command-line.md)

- **Encrypted remote:** `movies-crypt:` (stored encrypted in `gdrive:EncryptedMovies`)
- **Raw Google Drive remote:** `gdrive:`
- **Config file:**
  - **macOS:** `~/.config/rclone/rclone.conf`
  - **Windows:** `%APPDATA%\rclone\rclone.conf`

> **Rule of thumb:** Always use `movies-crypt:` (never `gdrive:`) so filenames, folder names, and video contents are encrypted before leaving your machine.

---

## 1. Stream a movie

**Easiest (no URL copying):**
```bash
gwatch          # Custom Web UI -> click "Play in mpv"
gplay           # Terminal picker -> launches mpv directly
gplay dune      # Instant search -> launches mpv directly
```

**Manual `rclone` + `mpv` / VLC:**
```bash
# Terminal 1 — start local HTTP decrypt server (keep open while watching)
rclone serve http movies-crypt: --addr 127.0.0.1:8080 --buffer-size 128M \
  --vfs-cache-mode off --vfs-read-chunk-size 128M --vfs-read-chunk-size-limit 2G \
  --vfs-read-chunk-streams 0 --read-only

# Terminal 2 — play a copied link from http://127.0.0.1:8080
mpv "http://127.0.0.1:8080/Movie.Name.mkv"
```
*(In VLC: press `Cmd + N` on macOS or `Ctrl + N` on Windows → paste link → **Play**.)*

---

## 2. Stream to a smart TV over DLNA

**Shortcut:** `gtv`

**Raw command:**
```bash
rclone serve dlna movies-crypt: \
  --name "My Movies" \
  --read-only \
  --buffer-size 128M \
  --vfs-cache-mode off \
  --vfs-read-chunk-size 128M \
  --vfs-read-chunk-size-limit 2G \
  --vfs-read-chunk-streams 0 \
  --dir-cache-time 24h \
  --poll-interval 15s \
  -v
```

---

## 3. Stream a Direct Download Link Straight to Encrypted Drive (`copyurl`)

rclone reads the file from its URL, encrypts it, and uploads it directly to `movies-crypt:` without staging a local copy.

**Shortcut:** `gmovie "https://example.com/movie.mkv" ["Optional.Name.mkv"]`

**Raw commands:**
```bash
# Auto-detect filename (-a)
rclone copyurl "https://example.com/movie.mkv" movies-crypt: -a -P --drive-chunk-size 128M --buffer-size 128M

# Custom filename
rclone copyurl "https://example.com/dl?id=123" "movies-crypt:Movie.Name.mkv" -P --drive-chunk-size 128M --buffer-size 128M

# With browser cookie header
rclone copyurl "https://example.com/dl?id=123" "movies-crypt:Movie.Name.mkv" -P --header "Cookie: your_cookie_here" --drive-chunk-size 128M --buffer-size 128M
```

- **Must be a direct file link:** If the URL points to an HTML landing/countdown page, `copyurl` will save the HTML instead of the movie.
- **Verify:** Run `gls` (or `rclone ls movies-crypt:`) to confirm the file size is in GBs, not KBs.

---

## 4. Upload Local Movies (Encrypt on the Fly)

**Shortcut:** `gupload ./Movie.mkv` (add `--move` to delete local copy after upload)

**Raw commands:**
```bash
# Upload single movie (keeps local copy)
rclone copy "./Movie.Name.mkv" movies-crypt: -P --drive-chunk-size 256M

# Upload & auto-delete local copy once verified
rclone move "./Movie.Name.mkv" movies-crypt: -P --drive-chunk-size 256M

# Upload all .mkv files in a folder
rclone copy "./MoviesFolder" movies-crypt: --include "*.mkv" -P --drive-chunk-size 128M --transfers 2
```

---

## 5. List Library & Check Storage

**Shortcut:** `gls --space` shows your cached library and Drive usage. Add `--refresh` to scan Drive.

**Raw commands:**
```bash
rclone ls movies-crypt:
rclone about gdrive:
```

---

## 6. Download & Decrypt Locally

**Shortcut:** `gdownload [name] [dest]` or `gdownload --all [dest]`

**Raw commands:**
```bash
# Single movie
rclone copy "movies-crypt:Movie.Name.mkv" "./downloads" -P --multi-thread-streams 8

# Entire library
rclone copy movies-crypt: "./downloads" -P --multi-thread-streams 8
```

---

## 7. Encrypt Existing Unencrypted Google Drive Files (via RAM)

**Shortcut:** `gencrypt "Folder/Movie.mkv"`

**Raw commands:**
```bash
# Browse raw Google Drive
rclone ls gdrive: --max-depth 2

# Stream-encrypt & move a single file
rclone move "gdrive:folder/Movie.mkv" movies-crypt: -P --drive-chunk-size 128M --buffer-size 128M

# Stream-encrypt & move a folder
rclone move "gdrive:folder" movies-crypt: --exclude "*Trailer*" -P --drive-chunk-size 128M --buffer-size 128M --transfers 2
```

---

## 8. Delete Files & Empty Trash

**Shortcut:** `grm "Movie.Name.mkv"` and `grm --cleanup`

**Raw commands:**
```bash
# Delete encrypted movie
rclone deletefile "movies-crypt:Movie.Name.mkv"

# Delete unencrypted file or folder on Drive
rclone deletefile "gdrive:folder/Movie.mkv"
rclone purge "gdrive:folder"

# Permanently empty Google Drive Trash (reclaims storage immediately)
rclone cleanup gdrive:
```

---

## 9. Maintenance

- **Upload quota:** If Drive reports a quota error, retry after the quota resets.
- **Reconnect expired Google OAuth token:**
  ```bash
  rclone config reconnect gdrive:
  ```
- **Backup reminder:** Keep `rclone.conf` saved in your password manager — without the `[movies-crypt]` password and salt, encrypted files on Google Drive cannot be decrypted.
