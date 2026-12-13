# Large-file refactoring backlog

Tracks large files that were identified during the codebase review and intentionally deferred from the first refactoring pass (`app.js`, `ipc.ts`, `main.m`, `rclone.ts`). Split these opportunistically when next making substantive changes in each area.

## Split when next touched

- **`app/src/renderer/styles.css`** (~7,221 lines)
  - Split along page/component boundaries following the existing `app/src/renderer/discover-watchlist.css` pattern (e.g. modals, cloud storage page, add/upload panel, movie list & grid cards, custom controls).
  - Be careful with CSS cascade order and do a visual pass after splitting.
- **`app/native/windows/player-hud.h`** (~2,095 lines) & **`app/native/windows/player-prototype.cpp`** (~2,070 lines)
  - Already partially modularized alongside `player-glass.h` and `player-caption.h`.
  - Split further on the next Windows player pass, and record the cross-platform check in [platform-verification.md](platform-verification.md).
- **`app/src/main/jobs.ts`** (~1,969 lines)
  - Separate transfer queue/job state persistence from rclone/download execution helpers when next extending job types.
- **`app/src/main/media.ts`** (~1,869 lines)
  - Separate metadata probing/parsing, poster/TMDb/IMDb lookup helpers, and library classification when next changing media scanning.
- **`server/app.py`** (~1,946 lines)
  - Split routes, sync state/storage layer, and auth/config helpers into modules when next extending the sync server.

## Leave alone for now

- **`app/src/shared/types.ts`** (~1,001 lines) — cohesive shared IPC/domain contract; keeping types centralized avoids import churn.
- **Large test files** (`app/tests/process-isolation.cjs`, `app/tests/folders-ui.cjs`, `app/tests/ipc-renderer-security.cjs`, `app/tests/dlna-security.cjs`, `app/tests/direct-stream.cjs`) — acceptable as long as each file stays scoped to one test suite.
