# Count Drive requests for one playback start

1. Close the source app and launch it from `app/` with `npm run dev -- --trace-drive-requests`. On Windows you can also build from `app/` with `npm run build` and run `windows/diagnose-streaming.ps1 -Mode App -TraceDriveRequests` from the repository root.
2. Use the existing library snapshot and choose one small Drive fixture. Play it once from the beginning. Keep other playback closed and leave seeking and library sync off during the sample.
3. At a fixed time such as 10 seconds after the first frame, stop playback and close the source app. Repeat with the same movie, cutoff, and dev setup when comparing builds. For a Windows cold-cache comparison, use a fresh `GWATCH_DEV_CACHE_DIR` per run. For a Windows warm-cache comparison, reuse the same cache directory.
4. From the repository root, count request records after the last confirmed playback start. This command works in PowerShell and macOS shells.

   ```sh
   node -e "
   const fs = require('node:fs');
   const log = fs.readFileSync('diagnostics/drive-requests.log', 'utf8');
   const rows = log.trim().split('\n').map(line => JSON.parse(line));
   const start = rows.map(row => row.event).lastIndexOf('play-confirmed');
   if (start < 0) throw Error('No confirmed playback start in this log');
   const sample = rows.slice(start + 1).filter(row => row.session === rows[start].session);
   const statuses = new Map(sample.filter(row => row.event === 'result').map(row => [row.attempt, row.status]));
   const requests = sample.filter(row => row.event === 'request');
   for (const kind of ['media', 'metadata']) {
     console.log(kind, requests.filter(row => row.kind === kind).length);
   }
   console.table(requests.map(({ attempt, kind, range }) => ({
     attempt, kind, range, status: statuses.get(attempt) ?? 'pending'
   })));
   "
   ```

The app records outgoing Drive v3 `GET /drive/v3/files/{id}` attempts observed by the playback backend's rclone HTTP transport. `alt=media` marks a media read. The remaining `files.get` calls count as metadata. Every observed rclone retry is another attempt. `pending` means the diagnostic log has no matching response in the sample. Listing calls, separate transfer processes, TV Sharing, and requests to other services are outside the count.

Local proxy ranges can differ from outgoing Drive ranges. On a warm Windows cache, a local range request may require zero media GETs. macOS playback has no VFS disk cache. Include the build, platform, rclone version, and cache conditions when comparing counts.

The trace writes attempt numbers, request kinds, numeric byte ranges, and outcome codes to the owner-only diagnostics folder. It excludes file IDs, auth, raw HTTP headers, and body content. It adds no Drive calls and saves no media bytes. Run without the trace flag for normal playback.
