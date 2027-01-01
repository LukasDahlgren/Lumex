# Public release checklist

Everything to settle before Lumex is announced. This repository is public, so keep private details (addresses, device names, credentials) out of this file. Delete finished items; git history keeps them.

## Ideas to sort

Drop new ideas here, one line each. Move them to a section below once decided.

- While subtitles are converted, show the current step and progress, and skip near-identical tracks.

## Decided

- **Two ways to share: browser streaming and TVs (DLNA).** Browser streaming is the main one and must be as easy as possible to start. It belongs in the basic app, not in Labs.
- **Tailscale is the easy way to watch away from home.** It encrypts the connection, so it stays plain HTTP inside. An own domain with Caddy is for advanced users and stays in Labs.
- **No Samsung TV app.** It was too specific and has been removed; the `samsung-tv-app` tag has the last version with it. Support for the major TV systems may come later.
- **Launch with fast video conversion on NVIDIA (Windows) and Apple silicon (Mac) only.** Other computers convert on the CPU. Say so clearly; AMD and Intel support comes later.
- **Only cloud storage may need a terminal at launch.** Installing and updating Lumex, local files and home sharing never need one. People who want cloud storage set up rclone themselves with a clear guide; creating it inside Lumex comes later. Building from source and self-hosting are for advanced users.

## Must do

### Sharing

- [ ] Browser streaming on the home network without Caddy, a domain or a separate gateway: turn it on, scan a QR code or type a short code, watch. Built (`home-share*.ts`). Scanning the code, playback and the screen staying on work on a phone with a Windows host. Still to try: a Mac as the host, and typing the `lumex.local` address and code.
  - A device is remembered per address, so it needs a new code when it switches between `lumex.local` and the IP address, or when the computer gets another IP address.
- [ ] Offer the same thing away from home through Tailscale, without a domain. Built: an opt-in second address for the same code and devices. Works on a phone with a Windows host. Still to try: a Mac as the host.
- [ ] Look through the Sharing page on a Mac. It is one list with a switch per way to watch, with explanations behind ⓘ, and has only been used on Windows.
- [ ] Keep existing own-domain setups working.

### Different computers

Limits were set for the developer's own machines. Each one should get a safe automatic default for the computer it runs on. Only the ones people understand become settings. Security limits stay fixed.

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

- [ ] Install and set up Lumex on a clean Windows PC and a clean Mac, following only the README. Local files and home sharing must work without opening a terminal.
- [ ] Follow the rclone guide from start to finish on Windows and Mac with at least one provider.
- [ ] Try the new Settings tabs in the real app on Windows and a Mac: Performance, TMDB, Cloud storage and Cloud Sync. Save a real key, and change the remote and restart. Also try the TMDB step in the setup assistant, and the reminders on a movie page and in Discover without a key.
- [ ] Decide how to handle the macOS warning for apps that are not notarized.

## Proposed, not decided

- **A built-in TMDB key for Lumex,** separate from anyone's personal key, so artwork works without setup. Jellyfin does this. Check TMDB's terms first. The field for a personal key stays.

## After the release

- **Phone control:** start and stop sharing from a paired phone, without the sync server or Fleet. It must stay reachable while all sharing is off, so it needs its own switch.
- **Cloud storage setup inside Lumex,** with browser sign-in or a form. This ends the rule that Lumex does not create remotes or handle keys. Never change an existing remote or pass passwords on the command line.
- **Encryption keys for that setup:** keep them in the system's protected storage and make people save the recovery details, since losing them means losing the library.
- **Lumex's own Google sign-in,** since [rclone's shared one](https://rclone.org/drive/) is being retired. Ask only for `drive.file`: full access is [restricted](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) and needs a much heavier review. `drive.file` covers only files Lumex creates, so other libraries need an imported rclone config.
- **Bundle rclone on Windows,** as the Mac app does. Pointless before in-app setup, since the terminal steps need rclone installed anyway.
- **Second computer:** import an existing `rclone.conf` or enter the recovery details. Never overwrite a config that is already there.
- **Repair in the app:** buttons instead of the rclone commands in setup and error messages, and a prompt for an encrypted config's password.
- **TV apps** for the major TV systems.
- **Fast conversion on AMD and Intel GPUs on Windows:** the bundled FFmpeg only supports NVIDIA. Needs a new build, sandbox changes and real hardware; the app already has AMF and Quick Sync code.
- **Paused sync:** show why sync is paused when the cloud storage doesn't match the sync server's library, and let someone who really replaced or emptied their storage continue after a clear warning. The protection exists, but the app has no way past it.
