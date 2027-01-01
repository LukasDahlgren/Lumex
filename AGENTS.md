# Shorthand

When the user says one of these names (with or without the `@`), they mean that part of the project:

| Say | Means |
|---|---|
| @app | `app/`: the whole Electron app |
| @main | `app/src/main/`: Electron main process (playback, streaming, transcode, DLNA, IPC) |
| @ui | `app/src/renderer/`: desktop app UI |
| @browser | `app/src/web-share/` (Web Share / Browser access: player, app-ui, login) plus the `web-share-*.ts` files in `app/src/main/` |
| @gateway | `gateway/`: login and routing gateway for Web Share |
| @server | `server/`: Python backend (sync, shared cache) |
| @native | `app/native/`: native player code (windows, mac, libmpv) |
| @tests | `app/tests/` |
| @docs | `docs/` |
| @design | `design.md` |

# UI design

- Read [design.md](design.md) before changing UI, styling, layout, or branding. Keep it short: update it only for theme-level changes (tokens, colors, global interaction rules), never to document individual features or screens.

# Remote control and Fleet

- Lumex decides what can be controlled remotely: the list is `HostAction` in `app/src/shared/sharing-panel.ts`. The macOS menu bar panel and Fleet (the user's home dashboard, a separate repo) are remotes for it. Everything else stays in Lumex.
- Add an action only if the user would be stuck without it, away from this computer with only a phone. Lumex stores the setting and does the work; a remote only asks and shows the result.

# Playback development

- Run `npm run test:stream` from `app/` for streaming, range, and cache regression tests. Use a local media fixture for routine player and UI smoke tests.
- `npm run dev` is the Drive smoke test; it opens a window, so run it only when the user asks. It skips remote ffprobe on metadata misses. Reuse the same small fixture across restarts and keep Drive library scans explicit. Playback has no VFS disk cache on either platform; it buffers in memory only, so keep any preloading small and in memory. The one exception is the opt-in, size-limited Web Share [host cache](docs/development/playback.md#web-share-host-cache).
- Leave installed app instances and active transfers running during source verification. See [development playback](docs/development/playback.md) for buffering, traces, and a link to OAuth setup.

# Window-launching tests

- Do not run anything that opens an app or player window on the user's screen: `npm run test:mac-player`, `test:folders-ui`, `test:window-controls`, `npm run dev`, or `npm start`. The user does the final visual pass themselves.
- Verify with headless checks instead: `typecheck`, `build`, `test:stream`, `test:player`, `test:local`, `test:sync`, `test:updater`, `test:safety`. In the handoff, say which window-launching suite (if any) is worth running so the user can decide.
- Run one only when the user explicitly asks for it in the current task.

# Windows and macOS verification

- For desktop changes of any size, check whether paths, permissions, native UI, media, subprocesses, or packaging can behave differently on Windows and macOS.
- Run the headless suites first. Most changes need no entry in [platform verification](docs/development/platform-verification.md); say in the handoff what you tested and on which OS.
- Add an entry only when a failure on the other OS, a phone, a TV or an installed release is plausible **and** only a person can check it there. Do not add one for anything a headless suite covers, code that runs on one platform and was checked there, or developer-only tools.
- Extend the existing entry for that area instead of adding a new one. Put it under the platform or device that still needs the check, in one or two sentences: what to do and what should happen. Keep test logs, measurements and implementation notes out.
- Delete an entry when its check passes, and when you change or remove the feature it describes. Do not record passes there; git keeps the history.

# Shell and test output

- The shell on `pc-wsl` and the Mac is zsh: quote globs (`--include='*.ts'`) or use `rg -g '*.ts'`. An unquoted glob that matches nothing cancels the command, which can look like "no hits".
- Send suite output to a log file, print the exit code, and search the log. Don't rerun a suite to see more of its output.

# Developing from WSL (`pc-wsl`)

- Normal development (`git`, worktrees, `typecheck`, `build`, `test:local`, `test:stream`, `test:server`, `gateway` tests, and pure-JS suites) runs directly in WSL (`~/code/Lumex`). Install WSL dependencies with `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci` in `app/`.
- For Windows-native builds, tests, or installs (`test:win-sandbox`, `test:win-nvdec`, `build:win-sandbox`, `test:all` with Windows FFmpeg/sandbox, `update:win`, `dev`), run `lumex-win <script>` from the repo or worktree root (e.g. `lumex-win test:win-sandbox`, `lumex-win test:win-nvdec`, `lumex-win --status`). It incrementally syncs the current WSL checkout/worktree to `C:\Users\lukas\.cache\lumex-win-runner` and runs natively on Windows.
- To install Lumex on the PC or Mac, always use `update-app lumex --on pc|air|all` so the installed version fingerprint stays tracked.

# Updating Lumex on a Mac without a local repo

- For TypeScript, renderer, CSS, asset, `native/mac`, or `native/mac-menu` changes, update the Mac deterministically without an agent or a permanent checkout:
  - From any machine (PC, WSL, or Mac): run `update-app lumex --on air` (from `~/root/scripts/update-app`, or Raycast **Update Lumex**).
  - Or directly from `app/`: run `npm run update:mac:remote` (supports `--host air`, `--github`, `--ref main`, `--no-launch`, `--browser`, `--skip-gateway`).
- By default, both stream the live working tree from the PC (`~/code/Lumex` in WSL, including uncommitted edits) into a `mktemp` folder in `/tmp` on `air` — no commit or GitHub push needed while iterating. If `pc` is unreachable or `--github` / `--ref <ref>` is passed, they fall back to shallow-cloning from GitHub. On `air`, they run `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --prefer-offline` and `npm run update:mac -- --patch` (which rebuilds `app.asar`, recompiles `native/mac` against the installed app's pinned `libmpv.2.dylib`, and recompiles `native/mac-menu`), verify signatures, relaunch Lumex, and remove the temp folder on exit (even on failure).
- `--patch` refuses to run if runtime `dependencies` changed; changes to `package.json` dependencies, Electron, or `ffmpeg`/`libmpv` still require a full macOS build.
