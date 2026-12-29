# Lumex on a Samsung TV

The Lumex TV app (`tv/tizen/`) is a Tizen web app for Samsung TVs from 2017 on (Tizen 3.0 and newer). It connects to **TV access** in Lumex on your computer, over your home network only, so the TV gets the same library, artwork, Continue Watching, Watchlist and Favorites as the desktop app.

What it does:

- **Plays the original file when the TV can decode it.** Samsung's own player (AVPlay) opens MKV and MP4 with HEVC, HDR10 and Dolby Digital (Plus) as they are, and seeks with byte ranges. DTS and TrueHD tracks are converted by Lumex, as are files the TV cannot open. You can turn this off in the TV app's Settings.
- **Quality.** In the player, **Quality** sets the highest bitrate or resolution for this TV, from Original down to 720p. The TV remembers it for every movie. **Auto** follows the TV Sharing limit set in Lumex. MP4 files always play as they are. The button needs a Lumex version on the computer that supports it.
- **Streams capped movies continuously.** When a movie is over the chosen quality, AVPlay requests a single MPEG-TS stream from the paired host. Lumex uses its DLNA encoder and copies AAC, AC-3, E-AC-3 or MP3, converting other audio to AC-3. DLNA discovery can stay off. The player's Info panel shows MPEG-TS. If opening fails or the stream ends early, the TV retries through HLS.
- **Seeking.** On a continuous stream, resume and seeking reopen the stream at the requested time and can take a few seconds. Left and Right on the remote preview the new position, speeding up while you hold the key. The jump happens when you let go. Rewind and Fast-forward skip 30 s, and the number keys jump to 10%–90%.
- **Subtitles.** Press Green to select a track. The TV loads indexed cloud text in 30-second sections. During capped MPEG-TS playback, image tracks marked “Drawn by Lumex” restart the stream at the current position. On supported Macs, source-resolution H.264 and HEVC streams use VideoToolbox decoding and copy the frames to the CPU for the overlay. Scaling and Windows burn-in use CPU decoding. If 4K playback stalls, try a text track or Off. **Settings** at the top of the Subtitles menu changes size, text color, dark background and position. Left and Right step Size and Position. Position is remembered per movie.
- **Shares progress with the desktop.** Resume points, Continue Watching and watched marks use the same watch history as the desktop player. The audio and subtitle track you pick for a movie is remembered on both.
- **Up next for TV episodes.** As an episode ends, the next one is offered with a countdown.
- **Phone remote.** The phone button in the top bar shows a QR code that turns a phone into a Lumex remote for the TV.

Remote keys: arrows and OK to browse, Return to go back, Play/Pause, Info (or ▶ on a card to play it right away). In the player: Red opens Audio, Green opens Subtitles.

## Install on your TV from a Mac

You do this once. Samsung lets you install your own apps on a TV in **Developer Mode** with a free Samsung developer certificate. There is no store listing.

### 1. Install Tizen Studio

1. Download **Tizen Studio** for macOS (the IDE installer includes the CLI) through Samsung's [Installing TV SDK](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html) page and run the installer. Keep the default location, `~/tizen-studio`. If macOS blocks the installer, right-click it and choose **Open**.
2. Open `~/tizen-studio/package-manager/Package Manager.app`. Under **Extension SDK**, install **Samsung Certificate Extension** and **TV Extensions** (the newest version listed).
3. If an installer asks for Java, install it with `brew install --cask temurin@8`.

### 2. Turn on Developer Mode on the TV

1. Find your Mac's IP address: **System Settings → Wi-Fi (or Network) → Details**, or run `ipconfig getifaddr en0`.
2. On the TV, open **Apps**. With the remote, type **1 2 3 4 5**. (On a remote without number keys, use the on-screen number pad.)
3. Switch **Developer mode** to **On**, enter your Mac's IP address, and press **OK**.
4. Restart the TV: hold the power button until it turns off and on again.
5. Find the TV's IP address: **Settings → General → Network → Network Status → IP Settings**.

### 3. Create a Samsung certificate

The certificate must list your TV, so connect to the TV first.

1. In Terminal, run `~/tizen-studio/tools/sdb connect <TV IP>`. You should see `connected to <TV IP>:26101`.
2. Open `~/tizen-studio/tools/certificate-manager/Certificate-manager.app`.
3. Press **+**, choose **Samsung**, then **TV**.
4. Name the profile **Lumex**.
5. Choose **Create a new author certificate** and fill in any name and password. Sign in with a Samsung account when asked. This is free.
6. For the distributor certificate, keep **Public** and make sure your TV's DUID is in the list (it is filled in when the TV is connected). Finish.

Keep `~/SamsungCertificate` backed up. Updates must be signed with the same certificate, or the TV treats Lumex as a new app.

### 4. Build and install Lumex

From the Lumex repository:

```sh
cd app
npm install
npm run tv:package -- --profile Lumex --tv <TV IP>
```

This builds the app, signs it into `app/dist/tizen/Lumex.wgt`, installs it and starts it on the TV. Lumex then stays in the TV's app list. To update it later, run the same command. It closes the installed Lumex package before installing and reopening it. This interrupts playback.

### 5. Pair the TV with Lumex

1. On your computer, open **Sharing** in Lumex and press **Enable TV access**. It shows a 6-digit pairing code and a TV address such as `192.168.1.20:47100`. If Windows asks, allow Lumex on private networks.
2. On the TV, open Lumex. It looks for your computer and lists it within about 15 seconds. Press OK on it. If it does not show up, enter the TV address instead and press **Continue**.
3. Type the pairing code with the remote's number keys.

The TV stores its device credential in local storage and backs it up in IndexedDB when available. It never saves the six-digit code. If a developer install wipes all app data or the host revokes access, pair again. You can disconnect it from the TV app's Settings, or remove it from the paired devices under **TV access**.

The TV cannot use the Browser access domain. That address goes through the public login gateway, which only accepts password sign-ins, and the TV app refuses it. A TV that was paired through a domain in an older version has to be paired again with the TV address.

### More than one computer

The TV remembers every computer it has paired with, for example a Windows PC and a Mac. Each one keeps its own credential.

- **On launch** the TV tries the computer it used last. If that one doesn't answer, it connects to another saved computer that is sharing. Setup appears only when none of them answers.
- **Setup** lists the saved computers first. Press one to connect without pairing again. New ones on the network are listed under **Found on your network**.
- **If a computer's address changes**, it shows up as a new one. Choose it and enter the pairing code. The TV does not send the old pairing to a new address by itself.
- **Settings → Computers** shows which computer is connected. **Switch** moves to another saved one, **Disconnect** forgets just that computer, and **Add computer** pairs a new one without dropping the others. Return goes back.
- If the connected computer stops sharing while another saved one is sharing, the offline banner names it, so you can switch in Settings. The TV never switches by itself in the middle of a session.

Computers show their address until Lumex sends a computer name.

## Troubleshooting

- **The TV does not find your computer, or says "No Lumex at that address":** check that **TV access** is on and that the TV and the computer are on the same network. The TV only searches its own network (addresses that share its first three numbers) on port 47100, so enter the address if yours is set up differently. Use the IP address. `lumex.local` may not resolve on the TV. On Windows, also check that Windows Firewall allows Lumex on private networks (port 47100).
- **Install fails with a certificate error (often error 1010):** the certificate does not include this TV. Connect to the TV with `sdb connect`, then make a new distributor certificate in Certificate Manager so the TV's DUID is added.
- **Install fails with `install failed[118]` and no second code on a 2017 TV (Tizen 3.0):** the TV does not accept the current Samsung certificate, even with the right DUID. Sign with a plain Tizen certificate instead (a UE55MU6195 installed this way, 2026-12-15):
  ```sh
  T=~/tizen-studio/tools/ide/bin/tizen
  $T certificate -a Lumex -p <password> -f author -- ~/SamsungCertificate/LumexTizen
  $T security-profiles add -n LumexTizen -a ~/SamsungCertificate/LumexTizen/author.p12 -p <password> \
    -d ~/tizen-studio/tools/certificate-generator/certificates/distributor/tizen-distributor-signer.p12 -dp tizenpkcs12passfordsigner
  npm run tv:package -- --profile LumexTizen --tv <TV IP>
  ```
- **`sdb connect` fails:** Developer Mode must have your Mac's current IP address. If the Mac's address changed, enter the new one on the TV and restart the TV. If SDB stays stuck with `already connected` or `error: target not found`, wake the TV and run `~/tizen-studio/tools/sdb kill-server`.
- **A movie stutters or shows no picture:** turn off **Play the original file when the TV can** in the TV app's Settings. Lumex then sends its converted stream, the same one the browser player uses.

## Development

- Sources: `tv/tizen/` (`index.html`, `css/tv.css`, `js/`). The scripts are plain ES5-style JavaScript without modules, so they run on Tizen 3.0 (Chromium 47). `tv.css` keeps its `:root` variables, and `tv:package` replaces them with their values (`app/scripts/tizen-css.mjs`), because Chromium 47 has no CSS variables. `npm run test:tv` checks this, the API paths the TV uses, and the WebVTT parser.
- `npm run tv:package` without `--profile` only assembles `app/dist/tizen/`. Open its `index.html` in Chrome to try the UI against a running Lumex. Escape or Backspace act as Return, and the HTML5 `<video>` player stands in for AVPlay.
- The TV is a Web Sharing "app client". It sends its credential as `Authorization: Bearer …` instead of the cookie. See the app client notes in `app/src/shared/web-share-protocol.ts`.
