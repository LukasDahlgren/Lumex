# Google Drive setup

Connect an encrypted Google Drive library to GWatch on Windows or macOS. rclone connects to Drive through `gdrive:` and encrypts movie contents, filenames, and folder names through `movies-crypt:`. For local movies, use [Build and run](../README.md#build-and-run).

## 1. Install rclone

With Homebrew on macOS:

```bash
brew install rclone
```

With WinGet on Windows:

```powershell
winget install --id Rclone.Rclone -e
```

Open a new terminal after installation. [Other rclone installation options](https://rclone.org/install/).

GWatch desktop uploads require a recent build of FFmpeg and ffprobe. Install them with `brew install ffmpeg` on macOS or `winget install --id Gyan.FFmpeg -e` on Windows. Local uploads and direct HTTPS downloads are remuxed to Matroska before the final `.mkv` appears in the library. Video and audio are copied. SubRip, WebVTT, and MP4 Timed Text tracks are saved as selectable SubRip subtitles with supported language codes. GWatch drops styled ASS/SSA and image-based subtitles, attachments, chapters, and other source tags. Direct links need a valid Content-Length and a container FFmpeg can read sequentially. For MP4 or MOV files with metadata at the end, download the file locally and use the local upload option.

## 2. Reuse an existing rclone configuration

If you already use `gdrive:` and `movies-crypt:` on another computer, copy its `rclone.conf`. It contains the encryption keys needed to read the same library.

| OS | `rclone.conf` location |
| --- | --- |
| **macOS** | `~/.config/rclone/rclone.conf` |
| **Windows** | `%APPDATA%\rclone\rclone.conf` (`C:\Users\<you>\AppData\Roaming\rclone\rclone.conf`) |

You can always verify the exact path on either OS with:
```bash
rclone config file
```

After copying `rclone.conf`, test it:
```bash
rclone lsf movies-crypt: --max-depth 1
```
If Google asks to re-authorize on the new machine:
```bash
rclone config reconnect gdrive:
```

Store a private backup of `rclone.conf` and transfer it through a password manager or an encrypted channel. Once the remote works, skip to [Load your library](#4-load-your-library). To share watch history and other app state separately, see [Cross-device sync](cloud-sync.md).

---

## 3. Create an encrypted Drive library

### What IDs & Secrets You Need

| Credential | Used in | Purpose |
| --- | --- | --- |
| **Google OAuth `client_id`** | `[gdrive]` | Identifies your personal Google Cloud OAuth Desktop app (avoids rclone's shared rate-limited quota) |
| **Google OAuth `client_secret`** | `[gdrive]` | Secret paired with `client_id` from Google Cloud Console |
| **Google OAuth `token`** | `[gdrive]` | Access + refresh token JSON created automatically during browser sign-in |
| **Crypt `password`** | `[movies-crypt]` | Primary encryption key for files, filenames, and folders (**save in your password manager!**) |
| **Crypt `password2` (salt)** | `[movies-crypt]` | Secondary encryption salt (**save in your password manager!**) |

---

### Step A. Optional personal Google OAuth client

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a new project (e.g. `rclone-streaming`).
2. Go to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.
3. Go to **APIs & Services → OAuth consent screen** (or **Google Auth Platform → Branding / Audience**):
   - Choose **External** user type.
   - Fill in an app name and your email, then save.
   - Under **Test users**, add your own Google account email (otherwise Google blocks sign-in while in Testing mode).
4. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Desktop app**
   - Name: e.g. `rclone`
   - Click **Create** and copy both the **Client ID** and **Client Secret**.

For a quicker initial setup, skip Step A and leave both fields blank in Step B to use rclone’s shared client ID. A personal client ID gives you your own API quota. [rclone’s Google Drive documentation](https://rclone.org/drive/).

### Step B: Create the Google Drive remote (`gdrive:`)

Run:
```bash
rclone config
```
Choose:
1. `n` (New remote)
2. Name: `gdrive`
3. Storage: `drive` (Google Drive)
4. `client_id`: paste the **Client ID** from Step A or press Enter
5. `client_secret`: paste the **Client Secret** from Step A or press Enter
6. Scope: `1` (`drive` — Full access)
7. Root folder ID / Service Account: press Enter (leave blank)
8. Edit advanced config: `n`
9. Use web browser to automatically authenticate: `y` → sign in with your Google account.
10. Shared Drive (Team Drive): `n`
11. Confirm with `y`.

### Step C: Create the Encrypted Remote (`movies-crypt:`)

Still inside `rclone config`:
1. `n` (New remote)
2. Name: `movies-crypt`
3. Storage: `crypt`
4. Remote to encrypt/decrypt: `gdrive:EncryptedMovies`
5. Filename encryption: `1` (`standard`)
6. Directory name encryption: `1` (`true`)
7. Password: `g` (generate a strong 128-bit or 256-bit password) — **save this in your password manager!**
8. Password2 (salt): `g` (generate a strong salt) — **save this in your password manager!**
9. Edit advanced config: `n`
10. Confirm with `y`, then `q` to quit `rclone config`.

### Result: `rclone.conf` Structure

Your final `rclone.conf` will look like this (all values are written automatically by `rclone config`):

```ini
[gdrive]
type = drive
scope = drive
client_id = <your-google-oauth-client-id>.apps.googleusercontent.com
client_secret = <your-google-oauth-client-secret>
token = {"access_token":"...","token_type":"Bearer","refresh_token":"...","expiry":"..."}
team_drive =

[movies-crypt]
type = crypt
remote = gdrive:EncryptedMovies
filename_encryption = standard
directory_name_encryption = true
password = <rclone-obscured-password>
password2 = <rclone-obscured-salt>
```

### Step D. Create and verify the library folder

```bash
rclone about gdrive:
rclone mkdir movies-crypt:
rclone lsf movies-crypt: --max-depth 1
```

---

## 4. Load your library

Open or relaunch GWatch and choose **Library → Sync Library from Drive**. Use **Add → Upload Local Files** to put an existing movie in the encrypted library or **Add → Direct URL** to transfer a direct movie file link. Use **Sync Library from Drive** again when you add files from outside the app.

## Troubleshooting and backups

- Use `movies-crypt:` for movie transfers so rclone encrypts the contents, filenames, and folder names on your device.
- If Drive reports an upload quota error, retry after the quota resets. Keep a private backup of your crypt password and salt so you can recover the library on a new device.
- **OAuth 7-day expiry:** If your custom Google Cloud OAuth app is in **Testing** mode, refresh the token weekly with:
  ```bash
  rclone config reconnect gdrive:
  ```
  (Publishing the OAuth app in Google Cloud Console avoids the 7-day expiry.)

## Development playback

- Run `npm run test:stream` from `app/` for a real rclone test against a local encrypted HTTP fixture. Use a local movie for UI and mpv smoke tests that do not need Drive.
- Playback uses authenticated, read-only loopback `rclone serve http` in packaged builds and `npm run dev`. Playback and TV Sharing use a 16 MiB memory buffer, zero additional read-ahead, and sequential VFS chunks that start at 128 MiB and grow to 2 GiB. On rclone 1.76 and newer they also disable the post-close file handle grace period.
- macOS streams with the VFS disk cache disabled for playback and TV Sharing. On Windows, cached **decrypted ranges** persist under `%LOCALAPPDATA%\GWatch\playback-cache`, `dev-playback` for `npm run dev`, and `dlna-cache` for TV Sharing. Override the Windows dev cache with `GWATCH_DEV_CACHE_DIR`. In **Settings → Playback disk cache**, choose a playback cache target of 10 GiB (default), 25 GiB, 50 GiB, or 100 GiB. Choosing 0 GiB disables video caching on disk when the playback server next starts. Existing cached files remain on disk. While caching is enabled, rclone evicts idle data after 24 hours and may exceed the size target while files are open. Give concurrent Windows rclone instances separate cache directories. The VFS can still look up directory metadata to validate files.
- Dev mode (`npm run dev`, passing `--dev-playback`) uses cached and Railway metadata and skips automatic remote ffprobe on a miss. Local probing still runs. Keep routine development on the cached library and use **Sync Library from Drive** only when testing or refreshing the Drive index.
- Run `npm run dev -- --trace-drive --trace-playback` for traces. On Windows, after building with `npm run build` from `app/`, `windows/diagnose-streaming.ps1 -Mode App` launches the same dev playback mode with traces. Look for `rclone:vfs-start`, `stream:req`, and `stream:end` under the GWatch diagnostics folder. Byte counts describe data forwarded by the loopback proxy. On Windows, a new HTTP range can be served from the VFS disk cache without a Drive media GET. See [Drive request diagnostics](drive-request-diagnostics.md) for tracing actual Drive requests.
- Pass `--direct-playback` to unpackaged `npm start` (`npm run start -- --direct-playback`) only when intentionally validating the uncached direct-object `rcd --rc-serve` route. CLI `gplay` still streams without a disk cache and uses a 16 MiB buffer.
- If rclone reports a Drive media quota or rate-limit denial, desktop playback ends the affected stream and waits five minutes before allowing another Drive movie to open. Local files can still play.
- When changing the Drive OAuth client ID or secret, reconnect the underlying remote with `rclone config reconnect gdrive:`. For `downloadQuotaExceeded`, stop repeating cold reads of the affected file and use a local fixture while the file quota recovers.
