# UI design

- Read [design.md](design.md) before changing UI, styling, layout, or branding. Keep it short: update it only for theme-level changes (tokens, colors, global interaction rules), never to document individual features or screens.

# Playback development

- Run `npm run test:stream` from `app/` for streaming, range, and cache regression tests. Use a local media fixture for routine player and UI smoke tests.
- `npm run dev` is the Drive smoke test; it opens a window, so run it only when the user asks. It skips remote ffprobe on metadata misses. Reuse the same small fixture across restarts and keep Drive library scans explicit. Playback has no VFS disk cache on either platform; it buffers in memory only, so keep any preloading small and in memory.
- `npm run build` followed by `npm start -- --direct-playback` (also windowed, user-asked only) validates the uncached direct-object route (`rcd --rc-serve`). Packaged playback uses `rclone serve http`.
- Leave installed app instances and active transfers running during source verification. See [development playback](docs/development/playback.md) for buffering, traces, and a link to OAuth setup.

# Window-launching tests

- Do not run anything that opens an app or player window on the user's screen: `npm run test:mac-player`, `test:folders-ui`, `test:window-controls`, `npm run dev`, or `npm start`. The user does the final visual pass themselves.
- Verify with headless checks instead: `typecheck`, `build`, `test:stream`, `test:player`, `test:local`, `test:sync`, `test:updater`, `test:safety`. In the handoff, say which window-launching suite (if any) is worth running so the user can decide.
- Run one only when the user explicitly asks for it in the current task.

# Windows and macOS verification

- For desktop changes of any size, check whether paths, permissions, native UI, media, subprocesses, or packaging can behave differently on Windows and macOS.
- When a platform-sensitive change can only be verified on one OS, add or update an entry in [platform verification](docs/development/platform-verification.md) before handing it back. Record the platform tested and one concrete check for the other platform. If the check passes later, record the result and link the CI run or name the machine tested.
