# GWatch

<img src="ui/icon.png" width="96" alt="GWatch app icon">

**A lightweight personal movie library for Windows and macOS.**

Browse your own movies in a poster grid and play them with mpv. Keep files on your computer, stream from your encrypted Google Drive, or use both in one library. Start with GWatch and mpv for local playback. Google Drive and cross-device sync are optional.

[Build GWatch](#build-and-run) · [Set up Google Drive](docs/rclone-setup.md) · [Sync across devices](docs/cloud-sync.md)

![GWatch movie library showing the poster grid, format filters, and resume times](docs/images/gwatch-library.png)

## Build and run

Git clones the source, Node.js 22 builds it, and mpv plays your movies. Install any of these tools you’re missing.

**Windows with WinGet**

```powershell
winget install --id Git.Git -e
winget install --id OpenJS.NodeJS.22 -e
winget install --id shinchiro.mpv -e
```

Open a new PowerShell window after installing the tools.

**macOS with Homebrew**

```bash
brew install git node@22 mpv
export PATH="$(brew --prefix node@22)/bin:$PATH"
```

**Build and launch on either platform**

```bash
git clone https://github.com/LukasDahlgren/GWatch.git
cd GWatch/app
npm ci
npm run dev
```

Once GWatch opens, choose **Add → Keep Local** to add a movie or folder. FFmpeg’s `ffprobe` is optional and adds detailed media format detection.

## Connect Google Drive

Install rclone and configure an encrypted remote once per device, then choose **Library → Sync Library from Drive** to load or refresh the library. GWatch streams the original video without requiring a full local download. You can also upload local movies or add direct file URLs to your encrypted Drive library. [Google Drive setup](docs/rclone-setup.md).

## What you can do

- Find movies by title, browse posters, and check available 4K, HDR, and Dolby Vision badges.
- Resume playback where you left off and see what you’ve already watched.
- Keep Drive uploads running in the background when you close the window.
- Optionally share your Drive library index, watch history, playback position, and custom organization across computers through a Railway sync service you configure. [Cross-device sync](docs/cloud-sync.md).

## More guides

- [Command-line tools and browser UI](docs/command-line.md) for terminal playback, file transfers, and DLNA.
- [rclone cheat sheet](docs/rclone-cheatsheet.md) for direct rclone commands.
- [Development and releases](docs/development.md) for source builds, tests, and packaging.
