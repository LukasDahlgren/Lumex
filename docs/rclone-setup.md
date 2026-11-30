# rclone & Crypt Setup Guide (macOS + Windows)

This guide walks through setting up `gdrive:` (Google Drive) and `movies-crypt:` (client-side encryption) from scratch, or syncing your existing config between Mac and Windows.

---

## 1. Install `rclone` and `mpv`

### macOS
```bash
brew install rclone mpv
# Optional: fuzzy picker for gplay / gdownload / grm
brew install fzf
```

### Windows
```powershell
winget install Rclone.Rclone
winget install mpv.net
# Optional: Python 3 for the gwatch Web UI
winget install Python.Python.3.13
```
*(Alternatively, download a portable `mpv.exe` build and drop it in the root of this repo — the Windows scripts detect it automatically.)*

---

## 2. Already Set Up on One Machine? Sync `rclone.conf`

If you already configured `gdrive:` and `movies-crypt:` on your Mac or Windows PC, you do **not** need to recreate your remotes — just copy your `rclone.conf` file to the other machine!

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
rclone ls movies-crypt:
```
If Google asks to re-authorize on the new machine:
```bash
rclone config reconnect gdrive:
```

> **Security tip:** Transfer `rclone.conf` via a password manager (e.g. Bitwarden / 1Password) or AirDrop / encrypted channel — never commit `rclone.conf` to Git!
>
> **Cloud sync tip:** If you also use Railway cross-device sync for watch history, archives, and metadata, copy `.gwatch-sync.json` into the repo root on the new machine too (see the **Cross-Device Cloud Sync** section in [`README.md`](../README.md)).

---

## 3. Fresh Setup from Scratch

### What IDs & Secrets You Need

| Credential | Used in | Purpose |
| --- | --- | --- |
| **Google OAuth `client_id`** | `[gdrive]` | Identifies your personal Google Cloud OAuth Desktop app (avoids rclone's shared rate-limited quota) |
| **Google OAuth `client_secret`** | `[gdrive]` | Secret paired with `client_id` from Google Cloud Console |
| **Google OAuth `token`** | `[gdrive]` | Access + refresh token JSON created automatically during browser sign-in |
| **Crypt `password`** | `[movies-crypt]` | Primary encryption key for files, filenames, and folders (**save in your password manager!**) |
| **Crypt `password2` (salt)** | `[movies-crypt]` | Secondary encryption salt (**save in your password manager!**) |

---

### Step A: Create Google Cloud `client_id` & `client_secret`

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

*(Optional: you can leave `client_id` and `client_secret` blank during `rclone config` for quick testing, but speeds and API quota will be heavily throttled.)*

### Step B: Create the Google Drive remote (`gdrive:`)

Run:
```bash
rclone config
```
Choose:
1. `n` (New remote)
2. Name: `gdrive`
3. Storage: `drive` (Google Drive)
4. `client_id`: paste the **Client ID** from Step A
5. `client_secret`: paste the **Client Secret** from Step A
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

### Step D: Verify Both Remotes

```bash
rclone about gdrive:
rclone ls movies-crypt:
```

---

## 4. Important Notes

- **Always target `movies-crypt:`** (all `g*` scripts do this automatically) so filenames, folder names, and video bytes are encrypted before leaving your device.
- **Google Drive 750 GB / 24h upload limit:** If you hit the daily cap, wait 24 hours and re-run — already-uploaded files are skipped automatically.
- **OAuth 7-day expiry:** If your custom Google Cloud OAuth app is in **Testing** mode, refresh the token weekly with:
  ```bash
  rclone config reconnect gdrive:
  ```
  (Publishing the OAuth app in Google Cloud Console avoids the 7-day expiry.)

## Development playback

- Run `npm run test:stream` from `app/` for a real rclone test against a local encrypted HTTP fixture. Use a local movie for UI and mpv smoke tests that do not need Drive.
- Use `npm run dev` for a real Drive playback check. It passes `--dev-playback`, enabling authenticated, read-only loopback `rclone serve http` with VFS full caching. Use rclone 1.76 or newer for the `--vfs-handle-caching` option. The dev server uses a 16 MiB buffer, zero extra read-ahead, 64 MiB initial chunks capped at 128 MiB, and closes file handles without the post-close grace period.
- Cached **decrypted ranges** persist under `%LOCALAPPDATA%\GWatch\dev-playback` on Windows and `~/Library/Caches/GWatch/dev-playback` on macOS. rclone targets a 10 GiB cache and evicts ranges after 24 hours of inactivity. Set `GWATCH_DEV_CACHE_DIR` to use another private directory on a sparse-file-capable filesystem. Give concurrent rclone instances separate cache directories. The dev VFS can still look up directory metadata to validate files.
- Dev mode uses cached and Railway metadata and skips automatic remote ffprobe on a miss. Local probing still runs. Keep routine development on the cached library and use **Sync Drive** only when testing or refreshing the Drive index.
- Run `npm run dev -- --trace-drive --trace-playback` for traces. On Windows, after building with `npm run build` from `app/`, `windows/diagnose-streaming.ps1 -Mode App` launches the same dev playback mode with traces. Look for `rclone:vfs-start`, `stream:req`, and `stream:end` under the system temp folder in `gwatch-diagnostics`. Byte counts describe data forwarded by the loopback proxy. A new HTTP range can be served from the VFS cache without a Drive media GET.
- Use `npm run build` followed by `npm start` for an intentional check of the packaged app's direct-object streaming path. That route uses `rcd --rc-serve`, where VFS cache flags do not apply. CLI `gplay` still streams without a disk cache and uses a 16 MiB buffer.
- When changing the Drive OAuth client ID or secret, reconnect the underlying remote with `rclone config reconnect gdrive:`. For `downloadQuotaExceeded`, stop repeating cold reads of the affected file and use a local fixture while the file quota recovers.
