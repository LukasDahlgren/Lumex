# Cross-device sync

Cross-device sync is **completely optional and not needed to stream movies**—either locally or from encrypted cloud storage. On a single computer, Lumex streams directly from local disk or `rclone` and keeps your library cache, watch history, resume positions, virtual folders, custom titles/posters, and preferences locally as JSON files in its data folder.

Only set this up if you want to share that library metadata across multiple computers. You can run the included [`server/`](../../server/) service (Python + PostgreSQL, packaged as a standard Dockerfile) anywhere you like—on a home server/NAS, VPS, Fly.io, Render, Coolify, or Railway. Each device still streams and decrypts video directly from your cloud storage provider through its own `rclone` setup.

**Privacy boundary:** Local-only movies, `rclone` encryption keys, credentials, DLNA device approvals, window placement, and transfer jobs never leave your device. The synced library metadata and playback error diagnostics listed above are transmitted over HTTPS with a bearer token and stored in your PostgreSQL database—they are not client-side encrypted.

## Connect a device

1. Set up the same encrypted remote on each computer. [Cloud storage setup](rclone-setup.md).
2. In the desktop app, open **Data folder** and save a file named `.lumex-sync.json` there. Use the same URL and token on each device.

   ```json
   {
     "url": "https://<your-sync-server>",
     "token": "<your-LUMEX_SYNC_TOKEN>"
   }
   ```

   *(Remote sync URLs require HTTPS; `http://localhost` / `http://127.0.0.1` is also allowed for local testing.)*

3. Relaunch Lumex. The footer shows sync status and pending changes. Click it to sync now.

Keep the token private. Development builds and the browser UI also read the repository-root configuration.

Lumex uses the first of these that is set:

1. The `LUMEX_SYNC_URL` and `LUMEX_SYNC_TOKEN` environment variables. If only one is set, the other value comes from the next source.
2. The connection saved in the app, in `sync-connection.json` in the data folder. Its token is encrypted for your user account on this computer, so the file does not work on another one. If the token can't be read, sync stops and asks for it again instead of using a file.
3. `.lumex-sync.json`, or the older `.gwatch-sync.json`. Lumex only reads these files. Removing the connection saved in the app goes back to them, so delete the file too if you want sync off.

A connection saved in or removed from the app applies right away. Changes to a file or an environment variable need a restart. Changes that have not been sent to a server stay queued on this computer until you connect to that server again.

The server holds one library, so a computer with different cloud storage needs its own sync server. Lumex compares the files themselves, not the remote's name, so your computers can name the same storage differently:

- The first time you choose **Sync Library from Cloud** on a computer, at least half of the server's movies must be in its cloud storage, at the same place. Movies that computer added itself do not count. Otherwise sync pauses and the footer says why. While it is paused, library, folder and playback changes stay queued on that computer.
- Until that first refresh, Lumex deletes or renames a movie only if the file in this computer's cloud storage is the same one as on the server, by its file ID or else its size.
- If you connect to a server that this computer last used with another remote, sync waits until you choose **Sync Library from Cloud**.
- After a match, normal deletes sync as before. Sync pauses only if a refresh finds less than a tenth of a library of 10 or more movies, as when the remote now leads to other storage. It goes on after a refresh that finds the movies again.

If sync pauses although the storage is the right one, choose **Sync Library from Cloud** on a computer that still syncs, so the server's list is current, and then on this one.

## Control sharing on another computer

On the computer that shares, open **Sharing → Advanced** and choose **Allow control** next to **Control from your Mac**. The Lumex menu bar panel on your Mac then lists that computer while Lumex runs there. From the panel you can turn **At home**, **Away from home** and **TVs** on or off, see or stop its streams, approve or block waiting TVs, and, while TVs are on, set the highest bitrate it sends to them.

The Sharing page on your other computers uses the same setting. When a service is off on the computer you are using but on at the other one, the page shows that computer's name and streams instead of an empty dashboard. Choose **Show this computer** to get its own settings back.

- Both computers need the same sync server, with `server/` redeployed at this version or later. **At home**, **Away from home**, TV approvals, the bitrate for TVs and waking a computer do not work until the server is updated.
- Permission is stored only on the computer that gives it. After that, anyone holding your sync token can control its sharing, so keep the token private.
- While control is allowed, that computer sends its sharing switches, the titles being watched with their poster addresses, the names and local addresses of waiting TVs, its browser streaming address, and its network hardware (MAC) addresses to your sync server. The server keeps only the latest report and deletes it when you choose **Stop allowing**.
- The panel does not set anything up. Streaming through [your own domain](sharing.md#your-own-domain) still needs its gateway and password on that computer.

## Stream from your other computers automatically

Sign in to each computer once under **Settings → Remote host**. Each needs its own HTTPS address, so it must stream through [its own domain](sharing.md#your-own-domain). Lumex then streams from the first one in the list that is available, and uses this computer's own library when none is. Use the arrows to choose the order.

- When a computer higher in the list comes back, Lumex moves back to it, but never while a movie plays. A host that was working gets 30 seconds to return before the next one takes over.
- **Disconnect** turns the automatic choice off, so you can stay on this computer. Turn **Choose the computer automatically** on again to go back.

Lumex can also wake a sleeping first choice when you open the app:

1. Turn on Wake-on-LAN on that computer, in its BIOS or UEFI and in its network adapter settings. A cable is more reliable than Wi-Fi.
2. Choose **Allow control** under **Sharing → Advanced**, with **Away from home** on, and open Lumex on this computer once while both are on. This is how Lumex learns the hardware addresses to wake it by.
3. Keep Lumex running on another computer on the same home network, also with **Allow control**. It sends the wake-up, because one cannot be sent from outside the home. The sync server must be at this version or later.

Until the first choice is up, Lumex uses the next computer in the list.

## Library and playback behavior

- Use **Library → Sync Library from Cloud** or a CLI `--refresh` to discover remote changes. Background sync exchanges library and app state with your sync server on its own schedule. It reuses cached state and fetches updated sections.
- Your sync server is the source of shared state. Local JSON caches support startup and offline use. Keep `sync-outbox-*.json` until pending changes have synced. The first upgraded connection can import missing data from an existing cache. Additional devices adopt shared state.
- Use **New folder** and **Add / remove movies** to organize cloud titles. A movie can appear in several folders. Folder edits change library organization while keeping the files in their existing cloud locations. After sync is configured, edits made offline retry on reconnect.
- The player saves position during playback and when paused or closed. Finishing a movie marks it watched.
- Position updates queue for sync within about a second of being saved when connected. Bringing the library into focus refreshes cloud state if it has been more than a second since the last exchange. A device left open polls about every 15 seconds. For an immediate handoff, click the sync status in the footer on the sending device, then on the receiving device.
- Once a day the server deletes rows older than a year: records of applied edits, plays beyond the newest 200, and media details of movies gone from the library for a year or of files since replaced. Resume positions, watched marks, play counts and preferences are never deleted this way. A computer that was offline for over a year with unsent edits could apply one twice.
- Cloud media details are cached by path, size, and modification time. Lumex checks your sync server for cached details before probing an uncached video. Replacing the file can require a new probe.

## Optional 10 GB Railway cache

A sync server with a private Railway bucket can share encrypted preloads across launches and devices. Use a dedicated virtual-hosted bucket. Set the sync service variables below using [Railway bucket references](https://docs.railway.com/storage-buckets) and redeploy the server. Substitute your bucket name for `lumex-cache`.

```text
CACHE_BUCKET=${{lumex-cache.BUCKET}}
CACHE_ACCESS_KEY_ID=${{lumex-cache.ACCESS_KEY_ID}}
CACHE_SECRET_ACCESS_KEY=${{lumex-cache.SECRET_ACCESS_KEY}}
```

With those variables configured, updated clients use the cache automatically. Set `LUMEX_SHARED_CACHE=0` on a device to disable its participation. Without a bucket, a compatible crypt remote, or a working connection, normal provider playback remains available.

- The desktop checks RAM first. On a miss it requests a short-lived URL from the sync service, then transfers directly to or from the private bucket. Preloads fill as you browse and watch. When idle, the desktop also seeds the header and start of every other movie, newest first and one at a time, so any cold Play can start from the bucket. Seeding checks the bucket before reading the provider, keeps nothing in RAM, yields to every other preload, skips episodes, and stops at the first movie when the bucket is over 80% full. The rest of playback still comes from your provider.
- The desktop derives a cache secret locally using the same crypt settings on each device. It uses rclone's deterministic filename encryption on a reserved input with an in-memory backend, followed by HKDF. Each object is split into 1 MiB AES-256-GCM records under a per-object random salt and a key specific to its version and offset. Every record is bound to its position and the object length, and is verified before playback uses it, so a movie can start on the first record. The bucket receives ciphertext under random names. The cache index records opaque identifiers, object type, byte count and timestamps. Normal library sync still includes readable metadata, including provider file IDs when available.
- A Web Share host also stores each Drive movie's `ffprobe` output and init segments there after the first play, so a host without the [disk cache](../development/playback.md#web-share-host-cache) can reuse them after a restart. The lookup runs beside the normal work and the first answer wins, so a slow connection never delays a start. A result is reused only with the same FFmpeg build and settings. App updates that keep the same FFmpeg build keep the results, and another computer with that build (the same platform and a Lumex release that bundles it) can use them. Windows and macOS never share them.
- The desktop matches path, size, modification time and available provider ID against the current library snapshot. Refresh the library after changing files outside Lumex. A new resume position can reuse the index and replace the old range.
- The service counts encrypted objects and pending uploads against 10,000,000,000 bytes. It sweeps expired entries hourly. When it needs space it evicts expired entries first, then resume ranges, then starts, and the small headers, subtitles and TMDB lists last, least recently used first within each. Headers with seek indexes, `ffprobe` output, init segments and small subtitles last 90 days, starts 30 days, TMDB lists 7 days and resume ranges 2 days. Entries stored under a longer earlier limit are shortened automatically. Newly reserved objects are protected from deletion for five minutes.
- The TMDB cache shares generic recommendation and similar-title lists. Ranking stays on each device. Descriptions, poster matches and artwork URLs already use the sync database. Image files still load from their original hosts.

## Read playback errors

The desktop app always records failed cloud stream requests in `lumex-diagnostics/playback-errors.log` under the system temp directory. With cloud sync configured, it sends those records to your sync server and retries queued uploads when the service is unreachable. Records contain the video's remote path, device hostname, app version, time, backend, HTTP status, byte range, and a classified reason when available. The server keeps the latest 1,000 records.

On Windows, read recent errors using `.lumex-sync.json` in Lumex's data folder. If you saved the connection in the app, set `$sync = @{ url = 'https://<your-sync-server>'; token = '<your token>' }` instead of the first line.

```powershell
$sync = Get-Content "$env:APPDATA\Lumex\.lumex-sync.json" -Raw | ConvertFrom-Json
$endpoint = $sync.url.TrimEnd('/') + '/api/diagnostics/playback?limit=20'
(Invoke-RestMethod $endpoint -Headers @{ Authorization = "Bearer $($sync.token)" }).events
```

## Deploy a sync server

The sync server in [`server/`](../../server/) has no vendor lock-in. It only needs a PostgreSQL database (`DATABASE_URL`), a random bearer token (`LUMEX_SYNC_TOKEN`), and HTTPS in front of port `8080` (or `PORT`).

### Option A: Self-host with Docker (NAS, VPS, or any Docker host)

Build and run [`server/Dockerfile`](../../server/Dockerfile) next to any PostgreSQL instance, and terminate HTTPS with Caddy, Nginx, Tailscale, or a reverse proxy:

```bash
docker build -t lumex-sync ./server
docker run -d --name lumex-sync \
  -p 127.0.0.1:8080:8080 \
  -e DATABASE_URL="postgresql://user:pass@host:5432/lumex" \
  -e LUMEX_SYNC_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')" \
  lumex-sync
```

### Option B: Example deployment on Railway

You can deploy the same container on any PaaS (Fly.io, Render, Coolify, Railway, etc.). As one example, using the [Railway CLI](https://docs.railway.com/cli) from the repository root in Bash:

```bash
railway init --name lumex-sync
railway add --database postgres
railway add --service lumex-sync

# Link Postgres and set a random bearer token
railway variable set 'DATABASE_URL=${{Postgres.DATABASE_URL}}' --service lumex-sync --skip-deploys
railway variable set LUMEX_SYNC_TOKEN --stdin --service lumex-sync --skip-deploys <<< "$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"

# Generate a public HTTPS domain and deploy ./server
railway domain --service lumex-sync --port 8080
railway up ./server --path-as-root --service lumex-sync
```

For an existing Railway project, run `railway link` and select the intended project and environment. Confirm the link with `railway status`. Deploy the `server/` directory to the existing service from the repository root.

```bash
railway up ./server --path-as-root --service lumex-sync
```

Before deploying, update every device to a desktop build that sends revisions with `POST /api/sync/exchange`. The server applies additive schema changes at startup. Older clients that use separate state or mutation routes can no longer sync.

The backdrop carousel on the movie page also uses `GET /api/descriptions/lookup` and `POST /api/descriptions`, which share each TMDB description (overview, cast, up to five backdrop URLs) across devices through a `movie_descriptions` table. The desktop app calls them directly, not through the sync queue, and treats a missing endpoint as "not shared yet", so an older server only means each device asks TMDB itself. Redeploy `server/` to enable sharing.
