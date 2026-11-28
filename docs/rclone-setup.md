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

---

## 3. Fresh Setup from Scratch

### Step A: Create the Google Drive remote (`gdrive:`)

Run:
```bash
rclone config
```
Choose:
1. `n` (New remote)
2. Name: `gdrive`
3. Storage: `drive` (Google Drive)
4. `client_id` & `client_secret`:
   - **Recommended:** Create your own free Google Cloud OAuth Desktop app (avoids shared public quota throttling and gives much faster speeds).
   - Or press Enter to leave blank for quick testing.
5. Scope: `1` (`drive` — Full access)
6. Root folder ID / Service Account: press Enter (leave blank)
7. Edit advanced config: `n`
8. Use web browser to automatically authenticate: `y` → sign in to your Google account.
9. Shared Drive (Team Drive): `n`
10. Confirm with `y`.

### Step B: Create the Encrypted Remote (`movies-crypt:`)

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

### Step C: Verify Both Remotes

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
