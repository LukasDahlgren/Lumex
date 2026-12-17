# Encrypted cloud storage setup

Connect any `rclone`-supported cloud storage provider to Lumex on Windows or macOS using client-side encryption (`rclone crypt`). `rclone` connects to your chosen provider through a base remote (e.g. `cloud:`) and encrypts video contents, filenames, and folder names on your device through `movies-crypt:` before upload—and decrypts them locally during playback. Your encryption keys remain in your local `rclone.conf`.

Lumex works with any `rclone` backend that supports fast HTTP range reads, including **Hetzner Storage Box (SFTP/WebDAV)**, **Cloudflare R2**, **Backblaze B2**, **Dropbox**, **OneDrive**, **pCloud**, **Wasabi / S3**, **Google Drive**, or a self-hosted SFTP/MinIO server. For local-only playback, use [Build and run](../../README.md#build-and-run). See [Media safety and sandboxing](../reference/media-safety.md) for how Lumex sanitizes uploads and isolates playback.

## 1. Install rclone

The Apple Silicon Lumex package includes rclone 1.70.3 as **Lumex Drive**. It uses your existing rclone configuration. Install the terminal tool below for the setup commands or for running Lumex from source.

With Homebrew on macOS:

```bash
brew install rclone
```

With WinGet on Windows:

```powershell
winget install --id Rclone.Rclone -e
```

Open a new terminal after installation. [Other rclone installation options](https://rclone.org/install/).

Original uploads need rclone and preserve the original container after header and size checks. In transfer **Options**, enable **Clean container** for lossless remuxing to MKV or **Deep clean** for local decode/re-encode. Packaged Windows builds bundle a pinned minimal `ffmpeg.exe`/`ffprobe.exe` automatically; macOS uses `ffmpeg`/`ffprobe` (`brew install ffmpeg`). Cleaning copies video/audio losslessly unless Deep Clean is enabled, preserves supported text subtitles, and strips unwanted tracks/metadata. Download, optional processing, and encrypted upload overlap through bounded pipes. Only cleaning requires duration metadata and sequentially readable MP4/MOV; choose Original to preserve files whose metadata is at the end. Every transfer verifies the hidden cloud staging object's size before publishing.

## 2. Reuse an existing rclone configuration

If you already use `movies-crypt:` on another computer, copy its `rclone.conf`. It contains the encryption keys needed to read the same library.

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
If an OAuth provider asks to re-authorize on the new machine:
```bash
rclone config reconnect <your-base-remote>:
```

Store a private backup of `rclone.conf` and transfer it through a password manager or an encrypted channel. Once the remote works, skip to [Load your library](#4-load-your-library). To share watch history and other app state separately, see [Cross-device sync](cloud-sync.md).

---

## 3. Create an encrypted cloud remote (`movies-crypt:`)

Lumex reads from a single `rclone crypt` remote named `movies-crypt:` by default (override with `LUMEX_REMOTE`). You configure it in two steps: first your underlying cloud provider, then the `crypt` layer on top of it.

### Step A: Create your base cloud remote (e.g. `cloud:`)

Run `rclone config`, choose `n` (New remote), name it (for example `cloud`), and select your storage backend. Refer to [rclone’s storage provider docs](https://rclone.org/overview/) for provider-specific fields:

- **Hetzner Storage Box / SFTP:** choose `sftp`, enter your host, username, and SSH key or password. Fast seeking and flat pricing with no egress fees.
- **Cloudflare R2 / Backblaze B2 / Wasabi / S3:** choose `s3` (or `b2`), enter your endpoint and access key/secret, and create a bucket for your encrypted library.
- **Dropbox / OneDrive / pCloud / Google Drive:** choose the provider and complete the browser OAuth flow. *(For Google Drive, creating a personal Desktop OAuth client in Google Cloud Console avoids rclone’s shared API quota.)*

### Step B: Wrap it in an encrypted remote (`movies-crypt:`)

Still inside `rclone config`:
1. `n` (New remote)
2. Name: `movies-crypt`
3. Storage: `crypt`
4. Remote to encrypt/decrypt: `cloud:EncryptedMedia` (or `cloud:<your-bucket>` for S3/R2/B2)
5. Filename encryption: `1` (`standard`)
6. Directory name encryption: `1` (`true`)
7. Password: `g` (generate a strong 128-bit or 256-bit password) — **save this in your password manager!**
8. Password2 (salt): `g` (generate a strong salt) — **save this in your password manager!**
9. Edit advanced config: `n`
10. Confirm with `y`, then `q` to quit `rclone config`.

### Example `rclone.conf`

```ini
[cloud]
type = sftp
# ... provider-specific settings written by rclone config ...

[movies-crypt]
type = crypt
remote = cloud:EncryptedMedia
filename_encryption = standard
directory_name_encryption = true
password = <rclone-obscured-password>
password2 = <rclone-obscured-salt>
```

### Step C: Create and verify the library folder

```bash
rclone mkdir movies-crypt:
rclone lsf movies-crypt: --max-depth 1
```

*(For providers that report storage quotas, `rclone about movies-crypt:` also shows used and free space. Pay-as-you-go object stores like S3/R2/B2 omit the quota bar automatically.)*

---

## 4. Load your library

Open or relaunch Lumex and choose **Library → Sync Library from Cloud**. Use **Add → Upload Local Files** to put an existing video in the encrypted library or **Add → Direct URL** to transfer a direct HTTPS video link. Use **Sync Library from Cloud** again when you add files from outside the app.

## Troubleshooting and backups

- Always use `movies-crypt:` for media transfers so `rclone` encrypts contents, filenames, and folder names on your device.
- Keep a private backup of your `crypt` password and salt in a password manager so you can recover the library on a new device.
- If your cloud provider enforces daily upload/download quotas or rate limits, retry after the quota resets.
- If the provider denies a media request because of a quota or rate limit, Lumex ends the affected stream and waits five minutes before opening another cloud video. Local files remain playable.
- If you use an OAuth provider whose app token expires, refresh it with `rclone config reconnect <your-base-remote>:`.
