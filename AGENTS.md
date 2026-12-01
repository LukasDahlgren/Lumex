# Playback development

- Run `npm run test:stream` from `app/` for streaming, range, and cache regression tests. Use a local media fixture for routine player and UI smoke tests.
- Use `npm run dev` for a Drive smoke test. It enables persistent VFS caching and skips remote ffprobe on metadata misses. Reuse the same small fixture and the same cache directory across restarts. Keep Drive library scans explicit.
- Use `npm run build` followed by `npm start -- --direct-playback` when specifically validating the uncached direct-object route (`rcd --rc-serve`). Packaged playback uses VFS caching by default.
- Leave installed app instances and active transfers running during source verification. See [development playback](docs/rclone-setup.md#development-playback) for cache settings, traces, and OAuth setup.
