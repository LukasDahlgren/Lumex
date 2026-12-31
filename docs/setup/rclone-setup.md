# Encrypted cloud storage setup

Connect any `rclone`-supported cloud storage provider to Lumex on Windows or macOS using client-side encryption (`rclone crypt`). `rclone` connects to your chosen provider through a base remote (e.g. `cloud:`) and encrypts video contents, filenames, and folder names on your device through `movies-crypt:` before upload—and decrypts them locally during playback. Your encryption keys remain in your local `rclone.conf`.

Lumex works with any `rclone` backend that supports fast HTTP range reads, including **Hetzner Storage Box (SFTP/WebDAV)**, **Cloudflare R2**, **Backblaze B2**, **Dropbox**, **OneDrive**, **pCloud**, **Wasabi / S3**, **Google Drive**, or a self-hosted SFTP/MinIO server. For local-only playback you can skip this guide: [install Lumex](../../README.md#install) and start with local files. See [Media safety and sandboxing](../reference/media-safety.md) for how Lumex sanitizes uploads and isolates playback.

**New to this?** Pick a provider other than Google Drive, such as a Hetzner Storage Box, Backblaze B2, Dropbox or OneDrive. Google Drive also needs [your own Google client ID](#google-drive-create-your-own-client-id), which takes a Google Cloud project to set up.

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

Every transfer is cleaned on the way: the container is rebuilt as MKV. Installed Lumex apps include the `ffmpeg` and `ffprobe` they need on both Windows and macOS. Cleaning copies video/audio losslessly, preserves supported text subtitles, and strips unwanted tracks/metadata. Download, cleaning, and encrypted upload overlap through bounded pipes. Cleaning needs duration metadata and, for direct downloads, MP4/MOV files with their metadata at the start; upload other files from your computer. Every transfer verifies the hidden cloud staging object's size before publishing.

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
- **Dropbox / OneDrive / pCloud:** choose the provider and complete the browser OAuth flow.
- **Google Drive:** first [create your own Google client ID](#google-drive-create-your-own-client-id). Then choose `drive`, enter the client ID and client secret when asked, and complete the browser OAuth flow.

#### Google Drive: create your own client ID

This is required. rclone's shared Google client ID [is being retired and will stop working during 2026](https://rclone.org/drive/#making-your-own-client-id), so don't leave the client ID blank in `rclone config`. Google changes these pages now and then; rclone's guide has the current steps if something looks different.

1. Open the [Google API Console](https://console.developers.google.com/) and sign in. Any Google account works; it doesn't have to be the one with your files.
2. Create a project, or select one you have.
3. Under **Enable APIs and services**, search for **Drive** and enable the **Google Drive API**.
4. Open **Credentials** in the left panel (not **Create credentials**, which opens a wizard) and configure the consent screen:
   - Enter an app name and your support email.
   - Under **Audience**, choose **External**. **Internal** only works inside a Google Workspace organization.
   - Under **Data Access**, add these scopes and save:

     ```text
     https://www.googleapis.com/auth/docs
     https://www.googleapis.com/auth/drive
     https://www.googleapis.com/auth/drive.metadata.readonly
     ```
5. Under **Audience**, add yourself as a test user and save.
6. Under **Overview**, choose **Create OAuth client** with the application type **Desktop app**. Save the client ID and client secret in your password manager.
7. Under **Audience**, choose **Publish app** and confirm. If the button is greyed out, Google wants a home page and a privacy policy address first: add both under **Branding** along with an authorized domain, save, and go back. A free GitHub Pages site is enough. With **Internal**, skip this step.

> **Don't leave the app in "Testing".** Sign-ins then expire after about a week, and Lumex loses access until you run `rclone config reconnect` again.

You don't need to submit the app to Google for verification for personal use. Google shows a warning about an unverified app when you sign in; since it is your own app, you can continue.

**Already have a Google Drive remote without your own client ID?** Create one as above, then switch the base remote (`cloud` here) to it and sign in again:

```bash
rclone config update cloud client_id YOUR_ID client_secret YOUR_SECRET
rclone config reconnect cloud:
```

If the remote uses the `drive.file` scope, files uploaded with the old client ID become invisible after the switch. Add `scope drive` to the first command to keep seeing them; this gives rclone access to your whole Drive. The `crypt` password and salt don't change.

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
- If you use an OAuth provider whose app token expires, refresh it with `rclone config reconnect <your-base-remote>:`. If Google Drive asks for this every week, your Google app is still in "Testing": [publish it](#google-drive-create-your-own-client-id).
