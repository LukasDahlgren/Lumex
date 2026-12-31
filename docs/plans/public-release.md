# Public release checklist

Everything to settle before Lumex is announced. This repository is public, so keep private details (addresses, device names, credentials) out of this file. Delete finished items; git history keeps them.

## Ideas to sort

Drop new ideas here, one line each. Move them to a section below once decided.

## Decided

- **Two ways to share: browser streaming and TVs (DLNA).** Browser streaming is the main one and must be as easy as possible to start. It belongs in the basic app, not in Labs.
- **Remove the Samsung TV app.** It is too specific. Support for the major TV systems may come later.
- **Launch with fast video conversion on NVIDIA (Windows) and Apple silicon (Mac) only.** Other computers convert on the CPU. Say so clearly; AMD and Intel support comes later.
- **Only cloud storage may need a terminal at launch.** Installing and updating Lumex, local files and home sharing never need one. People who want cloud storage set up rclone themselves with a clear guide; creating it inside Lumex comes later. Building from source and self-hosting are for advanced users.

## Must do

### Sharing

- [ ] Remove the Samsung TV app: `tv/tizen/`, its build scripts, tests, setup guide, Lab, the "TV access" card and the phone remote for the TV. Tag the last commit that has it. Keep the QR/code pairing and `lumex.local` code if home browser streaming uses them.
- [ ] Browser streaming on the home network without Caddy, a domain or a separate gateway: turn it on, scan a QR code or type a short code, watch.
  - Electron has no Argon2id, so a built-in sign-in needs scrypt.
  - Plain HTTP has no `Secure` cookies or Screen Wake Lock. Explain the risk in the app and test playback on real phones.
- [ ] Redesign the Sharing page. It is ugly and shows too much at once: stats, sessions, remembered devices, gateway status and cache settings all sit at the same level.
  - Lead with two simple cards, "Browser streaming" and "TVs (DLNA)": on or off, how to connect, and what is playing now.
  - Move sessions, devices, bandwidth and gateway details behind an "Advanced" or details view.
  - Design it together with home browser streaming, after the Samsung TV app is gone, so it is only done once. Follow `design.md`.
- [ ] Use one name per feature in the app, README and docs: "Browser streaming" and "TVs (DLNA)".
- [ ] Keep existing own-domain setups working.

### Different computers

Limits were set for the developer's own machines. Each one should get a safe automatic default for the computer it runs on. Only the ones people understand become settings. Security limits stay fixed.

**Settings, with "Automatic" as the default**

- [ ] Browser streams at once: fixed at 4 (`maxStreams` in `web-share-browser.ts`).
- [ ] Video conversions at once: fixed at 1 for browsers (`maxTranscodes`) and 2 for DLNA (`MAX_CONCURRENT_TRANSCODES` in `dlna-proxy.ts`). Use one shared limit, since both use the same hardware.
- [ ] Upload bandwidth for sharing: fixed at 500 Mbps for a 600 Mbps line (`aggregateMbps`, `sourceMbps`). Many home connections are far slower.
- [ ] Video conversion hardware: Automatic, the supported GPU, or CPU only.

**Automatic only**

- [ ] Memory for playback and preloading already follows installed RAM (`playback-memory.ts`). Check it on an 8 GB computer.
- [ ] Media worker CPU and memory caps (50% and 2 GiB for conversions, in `mac-worker-limits.ts` and `media-sandbox.cpp`). The caps are part of the sandbox, but 50% CPU may make conversion on a computer without a supported GPU too slow.
- [ ] Host cache fill speed: fixed at 100 and 300 Mbps (`web-share-host-cache-fill.ts`). Derive it from the bandwidth setting.
- [ ] Transfers with media workers: fixed at 2 (`MAX_TRANSFER_WORKERS`). Decide whether slower computers need 1.

**Hardware support**

- [ ] State the supported hardware in the README's requirements, and that playing original files does not need it.
- [ ] Show it in the app too: when no supported GPU is found, say that conversion runs on the CPU and may be slow.
- [ ] Test conversion with no supported GPU. When a computer can't keep up, prefer the original file or a lower resolution, and tell the viewer why.

### Repository

- [ ] Add a `LICENSE` file. `app/package.json` says GPL-3.0-only, but the repository has no license text.
- [ ] Correct the README's sharing section. It says browser sharing works out of the box, which is not true yet.
- [ ] Replace the personal default hostname in `deploy/windows/web-share/` and the real TV address in `app/tests/tv-app.cjs` (goes away with the TV app).
- [ ] Run a proper secret scan over the full git history. A quick pattern search on 2026-12-31 found no real keys, but it was not exhaustive.

### First run

- [ ] TMDB key. Today it can only be set as the `TMDB_API_KEY` environment variable, which new users won't find.
  - Add an optional step to the setup assistant: why it helps, a link to TMDB's API settings page, a field to paste the key, a check that it works, and **Skip**.
  - Add the same field to Settings, stored encrypted and applied without a restart. The environment variable keeps working.
  - Where something is missing because there is no key (Discover, cast, franchises), show a short reminder that links to that setting. No repeated popups.
  - Add a short guide to the README or setup docs, and list what works without a key.
- [ ] Install and set up Lumex on a clean Windows PC and a clean Mac, following only the README. Local files and home sharing must work without opening a terminal.
- [ ] Make the installers the first step in the README. Releases already have them, but the quick start only covers building from source.
- [ ] Update the rclone guide and the setup assistant for Google Drive: people need their own Google client ID, because [rclone's shared one](https://rclone.org/drive/) is being retired during 2026. The guide calls it optional.
- [ ] Follow the rclone guide from start to finish on Windows and Mac with at least one provider.
- [ ] Cloud storage name: let people pick any encrypted remote found in their rclone config. Today it must be called `movies-crypt` or be set with `LUMEX_REMOTE`.
- [ ] Cross-device sync: add fields for the server address and token in Settings, with a connection test. Today it needs a hand-written `.lumex-sync.json` or environment variables. It stays in Labs.
- [ ] Decide how to handle the macOS warning for apps that are not notarized.

## Proposed, not decided

- **Watching away from home through Tailscale,** using its HTTPS, as the easy option. Own domain with Caddy stays in Labs.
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
