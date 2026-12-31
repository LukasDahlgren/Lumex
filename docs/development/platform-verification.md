# Windows and macOS verification

Checks that headless tests cannot make, grouped so one sitting clears a group. macOS support is Apple Silicon (`arm64`) only.

What belongs here, and when to delete it: [AGENTS.md](../../AGENTS.md#windows-and-macos-verification).

## Confirmed platform differences

- **Player.** Windows: native Win32 `LumexPlayer.exe` + `libmpv-2.dll` in LPAC (`lpacCom`, `lpacMedia`, `registryRead`) with staged read-only bundled fonts. Installers ship the player, `libmpv-2.dll`, `LumexMediaSandbox.exe`, `LumexMpvStream.dll` and pinned minimal static `ffmpeg.exe`/`ffprobe.exe` in `resources/bin`. macOS: native **Lumex Player** (pinned `libmpv` with static playback-only FFmpeg and subtitle/font libraries, Vulkan/Metal) in Seatbelt; packaged builds ship pinned minimal static `ffmpeg`/`ffprobe` in `Contents/Resources/bin` (`npm run build:mac-ffmpeg`).
- **Worker containment.** Windows: per-launch LPAC profiles on every worker (no `ALL APPLICATION PACKAGES`), Job Objects (memory and CPU-rate caps), CFG + CET. Strict non-GUI workers (`ffprobe`, remux, conversion decoder/muxer) add ACG, `WIN32K_SYSTEM_CALL_DISABLE` and strict CFG/CET. The player (`{lpacCom, lpacMedia, registryRead}`) and raw-frame GPU encoder (`{registryRead}`) use CFG + CET compat mode. The NVDEC decoder (`--nvdec`, `{registryRead}`) keeps ACG and strict CET but drops strict CFG, non-CET binary blocking and win32k lockdown for the NVIDIA driver, and gets only stdio media. macOS: Seatbelt via the bundled `lumex-sandbox` launcher, a jetsam memory cap at 2× each budget, a parent RSS and `SIGSTOP`/`SIGCONT` CPU-rate watchdog (768 MiB / 25% probe, 2 GiB / 50% remux, 4 GiB / 75% player), and `ulimit` file-size/CPU-time limits for bounded remuxes. See [security roadmap](../plans/security-roadmap.md).
- **Playback disk cache.** Off on both platforms; playback buffers in memory only.
- **Dolby Vision.** Windows plays profiles 7 and 8 as their HDR10 base layer (per-shot metadata made highlights flicker under gpu-next/D3D11); profile 5 keeps its metadata. macOS keeps metadata for all profiles.

## On the Mac

- [ ] **Custom downloads.** Download a 4K HDR movie as **Up to 1080p** and one with **Keep resolution**. Both play with the right colors, sound, subtitles and seeking.
- [ ] **Player.** Run `npm run test:mac-player`. While a movie plays (fullscreen and windowed), confirm only one `Lumex` icon appears in the Dock and `Cmd+Tab`, `Cmd+~` cycles cleanly between the player and library windows (restoring menu bar/Dock on the library), and clicking the player from Safari switches top-left focus to `Lumex` without popping Safari or the library forward when moving into the top bar. With AirPods connected to an iPhone and set to connect to this Mac automatically, starting or resuming a movie pulls AirPods over to the Mac, Control Center Now Playing shows the movie title/progress, and AirPods stem or keyboard media keys control playback and release cleanly when the player closes. In a Drive movie, press back 10 s four times quickly: the clock counts every press and the picture lands about 40 s back after one load. A single skip is still instant. Play a real 4K HDR10 movie and a Dolby Vision movie to confirm EDR highlight boost, brightness adaptation, and dragging subtitle position, size, and HDR brightness while playing. An SDR movie played right after an HDR one has normal colors and brightness. Play `Chapters Test.mkv` to the credits and check Up Next. Kill the `Lumex Player` worker mid-playback (`kill -9`) and confirm the player window closes without crashing `Lumex.app` and Play recovers immediately.
- [ ] **Look.** Card menu, sort dropdown, Delete dialog and Undo toast. On a movie page with several backdrops, rotation pauses when another app has focus. After closing a movie, its Continue Watching card moves to the front without the page flashing.
- [ ] **Remote host.** Connect to the Windows host's HTTPS address, play one of its local movies, change quality, and restart Lumex to confirm it stays signed in and the next movie starts in that quality. Quit and restart Lumex on the host: this computer shows the lost connection, then reconnects by itself without the password. Disconnect turns the automatic choice off, and Connect then needs no password. Forget removes the device on the host. With two hosts signed in and the automatic choice on, put the first one to sleep: the second takes over, opening Lumex wakes the first, and Lumex moves back to it when nothing plays.
- [ ] **Mac as the Web Share host.** Play an HDR movie from the Mac in Safari and Chrome. Switch to 1080p and to a custom 40 Mbps, and seek. `app.log` shows `encoder=hevc_videotoolbox`, a page left open shows `via=prewarm`, and no `ffmpeg` remains after stopping. With the host cache on, a cached movie plays past its cached part without a stall. `npm run browser` starts hidden in the tray, and quitting asks first.
- [ ] **Menu bar sharing panel.** Click the Lumex menu bar icon, also over a fullscreen app: the native Liquid Glass popover opens anchored under it with sliding glass pills on the computer switcher, and a second click, Esc or a click elsewhere closes it. Right-click still shows the menu. Turn TV access on and off there and play something from a TV or browser: the switch and the stream's details match the Sharing page. With a host connected the panel is about that host, shows **Browser access** at the top and the playing movie's poster, keeps the TV controls folded under **TV and phone**, and lets you switch to **This Mac** in the header without snapping back. Drag **Max bitrate for TVs** under **TV and phone** (shown while TV access or DLNA is on): it keeps its place while the panel refreshes, and the next movie in the Samsung TV app follows it when its Quality is Auto. The popover height animates smoothly when sections open. With the host asleep, it says when it was last seen and still shows any active transfers with live progress.
- [ ] **Control the Windows PC from the panel.** With the updated sync server, choose **Allow control** on the PC's Sharing page. The Mac panel lists the PC, turns its browser access on and off, and stops a browser stream there. After **Stop allowing**, the PC leaves the panel.
- [ ] **Sharing page while the other computer shares.** With browser access off on the Mac and on at the PC, the Mac's Sharing page shows the PC's name and streams for that service instead of the Mac's dashboard. **Show this computer** brings the Mac's dashboard back, and enabling browser access on the Mac works from there. After the PC stops sharing, the Mac's own dashboard returns.
- [ ] **TV Sharing (DLNA).** VLC on another Mac lists Lumex and plays a DTS or TrueHD movie with sound after a seek.

## On Windows

- [ ] **Player.** In a Drive movie with English and Swedish subtitles, switch between them, Off and another language. Close it with `Ctrl+W` and resume: the saved tracks are active at once. Check the control layout and the Audio, Subtitles and Info cards, fullscreen and in a narrow window. Right-click an audio and a subtitle row to rename it: the field sits exactly on the row, takes `[`, Space and `Ctrl+V`, and the name is there on the next play. In a movie from a remote host, the Info card and `Shift+I` add the host and its live connection without clipping, and the rows are gone in the next local movie. After about 30 s idle, `app.log` has `[Player shaders] saved`.
- [ ] **Remote host.** Sign in to another Lumex, restart Lumex and sleep the PC: it is still signed in both times and reconnects by itself.
- [ ] **HDR prompt.** With HDR on, Play starts without a pause for HDR. With HDR turned off in Windows, "Turn on HDR for this movie?" still appears.
- [ ] **Look.** Drag and resize the window on Home and a movie page: no color trails, and the title bar still drags.
- [ ] **Browser access and power.** Playback continues with the screen locked and recovers after sleep. With auto-host enabled, a reboot brings Browser access back. With it off, Lumex stays closed.
- [ ] **Who can connect.** Set Browser access to Tailscale only: after a couple of minutes a phone on mobile data opens the web address with Tailscale on and not with it off. With Public with password it opens both ways and asks for the password. Switch it from Fleet too.
- [ ] **Browser playback in Chrome.** Open a resumable movie, wait 30 s and press Play: `app.log` shows `adopted=1` and one `pipeline-start`. Play a high-bitrate Original title with lossless audio past a quiet-to-busy scene: the copied stream log has no `bufferFullError`.
- [ ] **Downloads.** Download a Drive movie with a 1080p cap: Transfers shows time left, and the file seeks offline.
- [ ] **Transfers.** During an upload on another computer, the sidebar shows that computer's name without pause or stop buttons. Browser viewers see no trace of the transfer.

## Phones

- [ ] **iPhone Safari.** Resume a TrueHD or DTS-HD movie on Auto: it starts with AAC and no failed FLAC request. Switch audio track, seek, rotate, and check that fullscreen clears the notch. Repeat from the Home Screen app, then try AirPlay, Picture in Picture and **Open in iOS player**.
- [ ] **Phone as remote.** The **Get code** QR pairs an iPhone and an Android phone as remotes, and they stay paired after sharing restarts.

## Samsung TV

- [ ] **Install.** Run `npm run tv:package -- --profile <profile> --tv <ip>` twice: the second run reopens Lumex and keeps the pairing.
- [ ] **Home network only.** After updating, a TV that was paired through the domain opens Setup and says why. It lists the Windows PC under **Found on your network** within about 15 seconds, with Windows Firewall allowing Lumex on private networks. Choosing it and typing the code pairs the TV, and so does typing the address. Titles with g, p or y are not cut off at the bottom.
- [ ] **Direct play.** An HDR10 movie with E-AC-3 plays without conversion, holding Right seeks once, a TrueHD or DTS track switches stream, and progress reaches the desktop.
- [ ] **Converted 4K HDR, from each host.** Cap the bitrate at 35 Mbps, and at 65 Mbps from Windows. It keeps real-time speed for a minute, and sound stays in sync after a seek and an audio switch. With no cap set, pick **Quality** 20 Mbps, 720p and Original mid-movie: each continues from the same spot, and Original goes back to direct play when the TV can decode the audio track.
- [ ] **Subtitles.** A text track stays in sync after a seek. A picture-based (PGS) track shows on a capped movie and turns off again. **Subtitle Appearance** settings apply after restarting the TV app.
- [ ] **Dolby Vision.** A 4K profile 8 movie shows its HDR10 picture with a 20 Mbps cap, at full duration.

## Before a release

- [ ] **Windows installer.** `resources/bin` has only `LumexPlayer.exe` as the player, and a local movie plays after upgrading.
- [ ] **Mac DMG.** On a Mac without Homebrew FFmpeg, clean the fixture and play local and Drive movies with subtitles while switching audio devices and fullscreen. `log show --last 10m --predicate 'eventMessage CONTAINS "Lumex Player" AND eventMessage CONTAINS "deny"'` shows no new file or `sysctl-read` denials. Play a real AV1 movie too if the library has one. `xattr -p com.apple.quarantine` on a saved movie names Lumex.
- [ ] **Track AI, both.** The packaged FFmpeg must be built from the current `build-windows-ffmpeg.sh` or `build-mac-ffmpeg.sh`, which add sound clips (`s16le`). With the service running, scan a movie that has an unlabelled audio track, play its clips under **Cleanup → Tracks**, choose a language and apply it. Then trim a movie with PGS subtitles: a `.srt` file appears next to it and shows in the player in step with the speech. On macOS this also proves that the extra subtitle pipe works under Seatbelt.
- [ ] **macOS folder permissions.** With Downloads access granted to the packaged app, a media worker still cannot read another file there.
- [ ] **Fuses, both.** `npx @electron/fuses read` shows RunAsNode, NodeOptions and Inspect disabled, with asar integrity and OnlyLoadAppFromAsar enabled. A modified `app.asar` refuses to start.
- [ ] **First run, both.** Without `rclone` or a cloud remote, the setup wizard opens. On Windows, **Check again** finds `rclone` after installing it with WinGet. On macOS the wizard reports the bundled copy. Skip stays skipped.

## Needs hardware we do not have

- [ ] **11th-gen+ Intel or Zen 3+ CPU.** `npm run test:win-sandbox` confirms `EnableUserShadowStack=1` and `EnableUserShadowStackStrictMode=1`, and `npm run test:win-nvdec` passes.
- [ ] **PC without NVIDIA.** A custom download stops with a clear error that suggests the original file. Picture-based subtitles keep real-time speed when sharing.
