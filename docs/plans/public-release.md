# Public release checklist

Everything to settle before Lumex is announced. This repository is public, so keep private details (addresses, device names, credentials) out of this file. Delete finished items; git history keeps them.

## Ideas to sort

Drop new ideas here, one line each. Move them to a section below once decided.

- Keep a movie's original picture subtitles when cleaning it, and convert them to text only when asked. Today they are removed and converted automatically, which is slow and needs the local AI service.
- While subtitles are converted, show the current step and progress, and skip near-identical tracks.

## Decided

- **Two ways to share: browser streaming and TVs (DLNA).** Browser streaming is the main one and must be as easy as possible to start. It belongs in the basic app, not in Labs.
- **No Samsung TV app.** It was too specific and has been removed; the `samsung-tv-app` tag has the last version with it. Support for the major TV systems may come later.
- **Launch with fast video conversion on NVIDIA (Windows) and Apple silicon (Mac) only.** Other computers convert on the CPU. Say so clearly; AMD and Intel support comes later.
- **Only cloud storage may need a terminal at launch.** Installing and updating Lumex, local files and home sharing never need one. People who want cloud storage set up rclone themselves with a clear guide; creating it inside Lumex comes later. Building from source and self-hosting are for advanced users.

## Must do

### Sharing

- [ ] Browser streaming on the home network without Caddy, a domain or a separate gateway: turn it on, scan a QR code or type a short code, watch. Built (`home-share*.ts`). Scanning the code, playback and the screen staying on work on a phone with a Windows host. Still to try: a Mac as the host, and typing the `lumex.local` address and code.
  - A device is remembered per address, so it needs a new code when it switches between `lumex.local` and the IP address, or when the computer gets another IP address.
- [ ] Offer the same thing away from home through Tailscale, without a domain. Built: an opt-in second address for the same code and devices. Works on a phone with a Windows host. Still to try: a Mac as the host.
- [ ] Finish the Sharing page. It is now one list with a switch per way to watch (at home, away from home, TVs). Away from home is the own domain where one is set up, with the plain Tailscale address as a backup in Advanced, and the Tailscale address everywhere else. Still needs a look in the running app.
- **Idea, not decided:** an "Add custom domain" link in the Away from home row while no domain is set up, opening a small setup wizard: type the address, connect Cloudflare with a key that Lumex checks, choose a viewer password, let Lumex install Caddy and the login gateway with one permission prompt, then test each part in plain words. A first version could be Windows only, Cloudflare only and limited to Tailscale, which avoids router settings. Plain Tailscale stays the suggested choice. No link until the wizard exists.
- [ ] Use one name per feature in the app, README and docs: "Browser streaming" and "TVs (DLNA)". The tray panel and some messages still say "Browser access".
- [ ] Keep existing own-domain setups working.

### Different computers

Limits were set for the developer's own machines. Each one should get a safe automatic default for the computer it runs on. Only the ones people understand become settings. Security limits stay fixed.

**Settings, with "Automatic" as the default**

- [ ] Add these four to Settings. The limits and the bridge calls (`getPerformanceSettings`, `setPerformanceSettings`) are done; only the screen is missing: browser streams at once, video conversions at once, upload bandwidth for sharing, and video conversion hardware.

**Automatic only**

- [ ] Memory for playback and preloading already follows installed RAM (`playback-memory.ts`). Check it on an 8 GB computer.
- [ ] Media worker CPU and memory caps (50% and 2 GiB for conversions, in `mac-worker-limits.ts` and `media-sandbox.cpp`). The caps are part of the sandbox, but 50% CPU may make conversion on a computer without a supported GPU too slow.
- [ ] Host cache fill speed: fixed at 100 and 300 Mbps (`web-share-host-cache-fill.ts`). Derive it from the bandwidth setting.
- [ ] Transfers with media workers: fixed at 2 (`MAX_TRANSFER_WORKERS`). Decide whether slower computers need 1.

**Hardware support**

- [ ] Show it in the app too: when no supported GPU is found, say that conversion runs on the CPU and may be slow.
- [ ] **4K HDR on NVIDIA can freeze (paused).** On an RTX 3070 with driver 621.47, the browser test in `app/tests/gpu-sharing.cjs` ("Web Sharing HLS transcodes 4K HDR10") times out, also on the code before the release cleanup (`dfc32553`). The DLNA test passes alone. Main suspect, not proven: two conversions on the card at once, which skipping in a movie can also cause.
  - Recovery from a frozen conversion is written but not merged: local branch `t3/browser-4k-hdr-conversion-hang`. It has only been tested with simulated freezes.
  - Short GPU test, about 25 minutes, with nobody using or streaming from the computer: one conversion, then two at once with FFmpeg alone; the recovery on a real freeze; then the two tests in `gpu-sharing.cjs`, one at a time.
  - If two at once is the cause, run one GPU conversion at a time and wait for the old one to stop before starting the next. Otherwise set the automatic limits from the results.
- [ ] Test conversion with no supported GPU. When a computer can't keep up, prefer the original file or a lower resolution, and tell the viewer why.

### Repository

- [ ] Keep this repository. Check the current files once more for private data, and commit with GitHub's no-reply email on every computer.
- [ ] Publish a new release before announcing. The latest one is far behind the README.

### First run

- [ ] TMDB key. Today it can only be set as the `TMDB_API_KEY` environment variable, which new users won't find.
  - Add an optional step to the setup assistant: why it helps, a link to TMDB's API settings page, a field to paste the key, a check that it works, and **Skip**.
  - Add the same field to Settings. Saving, checking and encrypting the key is done (`saveTmdbKey`); only the screens are missing.
  - Where something is missing because there is no key (Discover, cast, franchises), show a short reminder that links to that setting. No repeated popups.
- [ ] Install and set up Lumex on a clean Windows PC and a clean Mac, following only the README. Local files and home sharing must work without opening a terminal.
- [ ] Follow the rclone guide from start to finish on Windows and Mac with at least one provider.
- [ ] Cloud storage name: add a picker to Settings. Listing and choosing an encrypted remote is done (`listCloudRemotes`, `chooseCloudRemote`); only the screen is missing.
- [ ] Cross-device sync: add fields for the server address and token in Settings. Testing and saving them is done (`testSyncConnection`, `saveSyncConnection`); only the screen is missing. It stays in Labs.
- [ ] Show why sync is paused when the cloud storage doesn't match the sync server's library, and let someone who really replaced or emptied their storage continue after a clear warning. The protection itself exists, but has no way past it in the app.
- [ ] Decide how to handle the macOS warning for apps that are not notarized.

## Proposed, not decided

- **Watching away from home through Tailscale** is the easy option. Tailscale encrypts the connection, so it stays plain HTTP inside. Own domain with Caddy stays in Labs.
- **Phone control:** start and stop sharing from a paired phone, without the sync server or Fleet. It must stay reachable while all sharing is off, so it needs its own switch.
- **A built-in TMDB key for Lumex,** separate from anyone's personal key, so artwork works without setup. Jellyfin does this. Check TMDB's terms first. The field for a personal key stays.

## After the release

- Create the encrypted cloud storage inside Lumex: choose a provider, sign in, save the recovery details, done. This replaces the rule that Lumex does not create remotes or handle encryption keys.
  - Browser sign-in for Google Drive, OneDrive and Dropbox. Simple forms for SFTP and S3-compatible storage.
  - Google Drive: register Lumex's own Google sign-in. [rclone's shared one](https://rclone.org/drive/) is being retired during 2026, and nobody should have to make a Google Cloud project to use Lumex.
  - Ask only for the `drive.file` permission, which covers just the files Lumex creates. Full Drive access is a [restricted permission](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) with a much heavier Google review. The limit: libraries uploaded with another tool stay invisible, so those need an imported rclone config.
  - Sign-in happens on the provider's own page in the user's browser. Lumex never sees the account password.
  - Keep new sign-ins and keys in a separate, encrypted config whose password sits in Windows' or macOS' protected storage.
  - Say in plain words what Lumex can access, where the keys are kept, and how to disconnect.
  - Generate the encryption passwords, show them once as recovery details, and require confirmation that they are saved. Losing them means losing the library.
  - Never change or replace an existing remote, and never pass passwords on the command line.
- Bundle rclone on Windows, as the Mac app already does. Pointless before in-app setup, since the terminal steps need a normal rclone install anyway.
- Second computer: import an existing `rclone.conf` with a file picker, or enter the recovery details. Never overwrite a config that is already there.
- Repair in the app: replace every rclone command that Lumex shows in setup and error messages with a button, such as **Sign in again** or **Create library folder**. Ask for the password of an encrypted rclone config in the app.
- TV apps for the major TV systems.
- Fast conversion on AMD and Intel GPUs on Windows. The bundled FFmpeg (`build-windows-ffmpeg.sh`) only includes NVIDIA support, so the app's existing AMF and Quick Sync code paths are never used there. Needs a new FFmpeg build, sandbox changes and real hardware to test on.
