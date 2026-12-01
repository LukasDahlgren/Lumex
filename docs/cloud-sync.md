# Cross-device sync

Use an optional Railway service backed by PostgreSQL to share the Drive library index, archive status, watch history, playback position, layout, sort order, virtual folders, and custom titles and posters. Each device streams video directly from Drive through its own rclone setup. Local-only movies, credentials, window placement, and transfer jobs stay on their device.

## Connect a device

1. Set up the same encrypted remote on each computer. [Google Drive setup](rclone-setup.md).
2. In the desktop app, open **Data folder** and save a file named `.gwatch-sync.json` there. Use the same URL and token on each device.

   ```json
   {
     "url": "https://<your-service>.up.railway.app",
     "token": "<your-GWATCH_SYNC_TOKEN>"
   }
   ```

3. Relaunch GWatch. The footer shows sync status and pending changes. Click it to sync now.

Keep the token private. You can also set `GWATCH_SYNC_URL` and `GWATCH_SYNC_TOKEN`, which override the file. Development builds and the browser UI also read the repository-root configuration.

## Library and playback behavior

- Use **Library → Sync Library from Drive** or a CLI `--refresh` to discover Drive changes. Background sync exchanges library and app state with Railway on its own schedule. It reuses cached state and fetches updated sections.
- Railway is the source of shared state. Local JSON caches support startup and offline use. Keep `sync-outbox-*.json` until pending changes have synced. The first upgraded connection can import missing data from an existing cache. Additional devices adopt shared cloud state.
- Use **New folder** and **Add / remove movies** to organize Drive titles. A movie can appear in several folders. Folder edits change library organization while keeping the files in their existing Drive locations. After sync is configured, edits made offline retry on reconnect.
- mpv saves position during playback and when paused or closed. Finishing a movie marks it watched. IINA can record plays, while resume tracking uses mpv's JSON IPC.
- Drive media details are cached by path, size, and modification time. GWatch checks Railway for cached details before probing an uncached movie. Replacing the file can require a new probe.

## Read playback errors

The desktop app always records failed Drive stream requests in `gwatch-diagnostics/playback-errors.log` under the system temp directory. With cloud sync configured, it sends those records to Railway and retries queued uploads when the service is unreachable. Records contain the movie's Drive path, device hostname, app version, time, backend, HTTP status, byte range, and a classified reason when available. Railway keeps the latest 1,000 records.

On Windows, read recent errors using the configuration in GWatch's data folder.

```powershell
$sync = Get-Content "$env:APPDATA\GWatch\.gwatch-sync.json" -Raw | ConvertFrom-Json
$endpoint = $sync.url.TrimEnd('/') + '/api/diagnostics/playback?limit=20'
(Invoke-RestMethod $endpoint -Headers @{ Authorization = "Bearer $($sync.token)" }).events
```

## Deploy a sync service

Install and sign in to the [Railway CLI](https://docs.railway.com/cli). Run these commands from the repository root in Bash to create a project. Set a private bearer token and use it on each device.

```bash
railway init --name gwatch-sync
railway add --database postgres
railway add --service gwatch-sync

# Link Postgres and set a random bearer token
railway variable set 'DATABASE_URL=${{Postgres.DATABASE_URL}}' --service gwatch-sync --skip-deploys
railway variable set GWATCH_SYNC_TOKEN --stdin --service gwatch-sync --skip-deploys <<< "$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"

# Generate a public HTTPS domain and deploy ./server
railway domain --service gwatch-sync --port 8080
railway up ./server --path-as-root --service gwatch-sync
```

For an existing project, run `railway link` and select the intended project and environment. Confirm the link with `railway status`. Deploy the `server/` directory to the existing service from the repository root.

```bash
railway up ./server --path-as-root --service gwatch-sync
```

Deploy backend changes before enabling desktop features that depend on new sync endpoints. The backend applies additive schema changes at startup and keeps legacy browser API routes available.
