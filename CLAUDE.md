# CLAUDE.md

Lumex is an Electron desktop media player/library (Windows and macOS) that streams from cloud drives via rclone. Project rules live in [AGENTS.md](AGENTS.md); read it first and follow it.

## Layout

- `app/` – the Electron app (TypeScript in `src/`, tests in `tests/`, scripts in `scripts/`, native code in `native/`). Run all npm commands from here.
- `server/` – backend code.
- `docs/` – [setup guides and development notes](docs/README.md), including [platform verification](docs/development/platform-verification.md).
- `design.md` – UI theme, tokens, and component guidance.

## Commands (run from `app/`)

- `npm run build` – compile TypeScript and copy the renderer.
- `npm run typecheck` – type check only.
- `npm run dev` – build and launch with dev playback (Drive smoke tests; opens a window, so only when the user asks). On Windows it also rebuilds the native player when `native/windows` changed.
- `npm run test:stream` – streaming, range, and cache regression tests. Run it after playback changes.
- `npm run test:sharing` – every headless Web Share and gateway suite (about 40 s). Run it after sharing changes.
- `npm run test:all` – typecheck, one build, then every headless suite, the gateway and the server once (under a minute). The final check for a large change; `ship` runs it too. For a small change run only the suite that covers it.
- `npm run test:server` – sync server tests on a throwaway PostgreSQL (needs `uv`).
- `npm run setup:worktree` – run first in a new git worktree on Windows/macOS (in WSL `pc-wsl`, run `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci` in `app/` instead; `lumex-win` keeps Windows binaries in its runner).
- `lumex-win <script>` (on `pc-wsl`) – syncs the current WSL checkout/worktree to the Windows NTFS runner and runs Windows-native scripts (`test:win-sandbox`, `test:win-nvdec`, `build:win-sandbox`, `test:all` with Windows FFmpeg/sandbox, `update:win`, `dev`).
- Headless suites: `test:local`, `test:sync`, `test:updater`, `test:player`, `test:safety`. Window-launching (user-run only): `test:folders-ui`, `test:window-controls`, `test:mac-player`.
- `npm run fixture:video` – generate a small local media fixture for routine player/UI smoke tests.

## Rules to remember

- **UI work:** read `design.md` before changing UI, styling, layout, or branding. Only update it for theme-level changes, not per-feature details.
- **Playback:** use a small local fixture for routine testing. Keep Drive library scans explicit.
- **Don't disturb the user's machine:** leave installed app instances and active transfers running while verifying source changes.
- **No window-launching tests:** never run `test:mac-player`, `test:folders-ui`, `test:window-controls`, `npm run dev` or `npm start` unless the user asks in the current task. Use headless suites and name the windowed suite worth running in the handoff.
- **Cross-platform:** for any desktop change, consider how paths, permissions, native UI, media, subprocesses, and packaging differ on Windows and macOS. Add to `docs/development/platform-verification.md` only what a person must check on the other platform; the rules are in [AGENTS.md](AGENTS.md#windows-and-macos-verification).
- **Commits:** only commit when asked. Never commit secrets or `.env`-style files.
