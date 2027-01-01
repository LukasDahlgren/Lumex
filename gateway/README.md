# Lumex Web Share login gateway

A small Node.js service that runs outside Electron. Caddy sends public browser traffic to it. It handles the password login, sessions, CSRF and throttling. It forwards only authenticated, allowlisted requests to the Lumex host, and it fails closed.

Only streaming through your own domain uses it. [At home and through Tailscale](../docs/setup/sharing.md), Lumex answers devices itself.

See [Windows hosting](../deploy/windows/web-share/README.md) or [Mac hosting](mac-host/README.md) for setup and the [Web Share backlog](../docs/plans/web-share.md) for decisions and open work.

```text
Browser ─HTTPS→ Caddy ─→ gateway 127.0.0.1:47101 ─signed context→ Lumex host 127.0.0.1:47102
                               ↑
              management 127.0.0.1:47103 (desktop app only, never proxied)
```

- **Runtime:** Node.js with `crypto.argon2`. The `engines` field says ≥ 24.7; the binding guarantee is that startup refuses to run when `crypto.argon2` is missing. No runtime dependencies. The lockfile records that.
- **Language:** plain ES modules (`.mjs`). The root `.gitignore` ignores `*.ts` outside `app/src`.
- **Tests:** `npm test` (`node --test`). The tests use ephemeral ports, `mkdtemp` state directories, a fake clock, a fake host and cheap Argon2 parameters. They open no windows and touch no real ports or user data.

## Run

```sh
node src/cli.mjs generate-secret > edge.key        # repeat for service.key and management.key
node src/cli.mjs set-password --state-dir <dir>    # reads the password from stdin, never argv
node src/cli.mjs check-config                      # validates env, prints no secrets
node src/main.mjs                                  # starts both loopback listeners (src/server.mjs)
```

| Variable | Meaning |
| --- | --- |
| `LUMEX_GATEWAY_HOSTS` | Exact public hostnames, comma-separated, lowercase, without a port. Origins are `https://<host>`. |
| `LUMEX_GATEWAY_EDGE_KEY[_FILE]` | Secret that Caddy proves on every request. Use 32+ printable characters. |
| `LUMEX_GATEWAY_SERVICE_KEY[_FILE]` | HMAC key for gateway → host context. Must differ from the other keys. |
| `LUMEX_GATEWAY_MANAGEMENT_KEY[_FILE]` | Secret for the private management listener. |
| `LUMEX_GATEWAY_STATE_DIR` | Absolute directory holding `password.json`, `devices.json` and `access.json`. |
| `LUMEX_GATEWAY_PORT` / `_BACKEND_PORT` / `_MANAGEMENT_PORT` | Default 47101 / 47102 / 47103. Listeners always bind `127.0.0.1`. |
| `LUMEX_GATEWAY_LOGIN_DIR` | Optional. Absolute path to the built `web-share` folder that holds the frontend's `login.html` template and its assets. When unset, the gateway serves a minimal built-in page at the same URLs. |
| `LUMEX_GATEWAY_LOG_FILE` | Optional. Writes the log to this file instead of stderr, at most 10 MB plus one older file. The Mac service uses it. |

Prefer the `_FILE` form for secrets. A missing or short secret, a duplicate key, a bad host, a relative state directory or a port clash stops startup.

## Caddy → gateway contract

Caddy must do all of the following on every proxied request:

1. Accept only the configured hostname, then proxy to `127.0.0.1:47101` over HTTP on loopback.
2. Strip every client-supplied `X-Forwarded-*`, `Forwarded`, `X-Real-IP`, `X-Lumex-*` and `Authorization` header, except the three `x-lumex-*` headers in step 5.
3. Set `X-Lumex-Edge-Key` from a secret environment variable.
4. Set `X-Forwarded-For` to the single socket peer address. Do not append.
5. Keep `Host` exactly as the browser sent it, without a port, and pass `Cookie`, `Origin`, `Sec-Fetch-Site`, `Range`, `If-Range`, `Accept`, `x-lumex-csrf`, `x-lumex-client` and `x-lumex-device-name` unchanged.
6. Disable response buffering and caching for proxied responses.
7. Keep the upstream transport `keepalive` (Caddy's default is 2 min) below the gateway's 150 s keep-alive timeout. Otherwise Caddy can reuse a closed socket and fail a non-idempotent `POST /login`.

### Who can connect

Access is **Tailscale only** by default. The gateway then answers 503 `unavailable`, on every route, to any address in `X-Forwarded-For` outside Tailscale's ranges (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`) and loopback. Home network addresses are refused too. **Public** lets anyone reach the sign-in page. Both modes need the password.

The choice is saved in `access.json` in the state directory. A missing or damaged file means Tailscale only. Loopback is this computer, so never put a tunnel, such as Tailscale Funnel or cloudflared, in front of Caddy: its visitors would count as local.

Lumex also moves the web address: see [Windows hosting](../deploy/windows/web-share/README.md#tailscale-only-or-public).

Before doing any other work, the gateway rejects any of the following:

| Rejected request | Response |
| --- | --- |
| Non-loopback peer | 403 |
| Missing or wrong edge key | 403 |
| Missing `X-Forwarded-For`, more than one address in it, or an invalid IP | 403 |
| Unknown `Host` | 421 |
| Duplicate `Host`, `Origin`, edge-key, `X-Forwarded-For`, `Content-*`, `Range` or CSRF headers | 400 |
| Any incoming `x-lumex-gateway-*` header | 403 |
| `Authorization` or `x-lumex-credential` | 403 |

## Browser routes

Paths may contain only unreserved characters. Percent-encoding, backslashes, dot segments, empty segments and trailing slashes are rejected. Query keys must appear in the route's list, each at most once, with values matching `[A-Za-z0-9._-]{0,64}`.

| Method and path | Handling |
| --- | --- |
| `GET /login` | Anonymous. Sets the `__Host-lumex_prelogin` cookie (15 min) and serves the form with a hidden `csrfToken`, replacing `__LUMEX_CSRF_TOKEN__` in the frontend template, which must contain it exactly once. Redirects to `/` when already signed in. |
| `GET /assets/login.js`, `/assets/login.css`, `/assets/tokens.css`, `/assets/fonts/Inter.ttf` | Anonymous login assets, loaded into memory at startup. This matches the allowlist in `app/src/web-share/LOGIN-GATEWAY.md`. The built-in page provides only the first two. |
| `POST /login` | JSON `{password, rememberDevice}` with no other keys. Requires an exact `Origin`, `Sec-Fetch-Site: same-origin` if that header is sent, the `x-lumex-csrf` pre-login token bound to its cookie, and a body of at most 4 KiB. The password may be up to 1024 characters and is never truncated. A Lumex desktop app also sends `x-lumex-client: desktop` and `x-lumex-device-name: <encodeURIComponent(computer name)>`; with `rememberDevice: true` that creates an [app device](#sessions). The name is optional, and a malformed one is ignored. |
| `POST /logout` | Exact `Origin`. Needs the session `x-lumex-csrf` when a session exists. Revokes the session and its remembered device, and clears cookies. |
| `GET /api/session` | Answered by the gateway as a `BrowserSession`. Does not count as activity. |
| `GET /`, `GET /player` | Only the player accepts `movieId`, `startSec` and `standby` parameters. Without a session, 303 to `/login`. |
| `GET /assets/<name>` (other files) | Proxied and needs a session. At most two folder levels and only `js`, `css`, `png`, `svg`, `ico`, `woff2` or `webmanifest` files. |
| `GET /api/library`, `/api/movie/:id`, `/api/poster/:id`, `/api/stream/:id`, `/api/art/:id/:kind` | Proxied. |
| `POST /api/playback` | Exact origin and session CSRF. Send `{token, stop}` to renew or release without extending login idle time. Include `positionSec`, `durationSec` and `status` together to update shared progress for the movie bound to this session’s token. |
| `POST /api/favorite`, `POST /api/watchlist` | Exact `Origin`, session CSRF, and exactly `{movieId, on}`, re-serialized before forwarding. |
| `POST /api/tracks` | Exact `Origin`, session CSRF, and exactly `{movieId, audioTrackId}` or `{movieId, subtitleTrackId}` (`null` = subtitles off), re-serialized before forwarding. The host saves the choice to the per-movie track memory the desktop player uses. |
| `POST /api/prefetch` | Lets the Lumex desktop app warm a movie on the host before Play. Exact `Origin`, session CSRF, and exactly `{movieId, reason}` (`page` or `hover`) or `{movieId, cancel: true}`, re-serialized before forwarding. A request with `Sec-Fetch-Dest` (any browser) gets 403. |
| `POST /api/copy-url` | Lets the Lumex desktop app queue a direct-URL transfer on the host. Exact `Origin`, session CSRF, and validated `{url, filename?, dest?, cookie?, deepClean?, copies?, folderId?}` (up to 16 KiB), re-serialized before forwarding. A request with `Sec-Fetch-Dest` (any browser) gets 403. |
| `GET`/`HEAD /s/:token/media/:id`, `/s/:token/file/:id` | Proxied original files for the Lumex desktop app. A request with `Sec-Fetch-Dest` (any browser) gets 403. Allows one `Range` only. Status 200, 206 and 416 and the length and range headers pass through. HEAD sends no body. |
| `GET /s/:token/hls/:id/<host HLS path>` | Proxies `quality`, `video`, `sound`, `audio`, `aacOnly` and `start`. Only the master playlist accepts `videoReason`, advertised by `supportsVideoReason` in the session, and `preload=1` (`supportsPreload`), with which a movie page marks a preload. |
| `GET /s/:token/subs/:id/:track.vtt` | Browser WebVTT subtitles only. |
| Everything else | 404 or 405, including `/remote`, `/api/events`, `/api/transfers`, `/api/screens`, `/i/…`, `/s/*/live/…`, `OPTIONS` and HEAD on non-media routes. |

The gateway returns errors using the strings from `BrowserLoginResponse` and `BrowserApiError`: `invalid_credentials`, `forbidden`, `bad_request`, `unavailable`, `unauthenticated`, `not_found`, and `rate_limited` with `retryAfterSec` plus a `Retry-After` header.

**Cookies.** All cookies use `Path=/; Secure; HttpOnly; SameSite=Strict` and are host-only:

- `__Host-lumex_session` is a browser-session cookie.
- `__Host-lumex_remember` holds `deviceId.secret` and carries a `Max-Age` up to the 30-day family expiry. For an app device the `Max-Age` is 400 days and is renewed on every restore.
- `__Host-lumex_prelogin` holds the pre-login challenge.

The gateway clears a legacy `lumex_device` cookie whenever it sees one, and never forwards or honours it.

**Browser cache.** Only two kinds of successful reply may be kept, always `private` so no shared cache stores them. Player files (`/assets/*`) use `no-cache` with an ETag: the browser asks on every use and gets a 304 when nothing changed. Posters and backdrops use `max-age=3600`, so they stay on the viewer's computer, also after signing out. Everything else is `no-store`: pages, sign-in, `/api/session`, the library, streams, errors, and any reply that sets a cookie. The gateway decides this per route in `routes.mjs` and ignores the host's own `Cache-Control`.

**Response headers.** Every response carries `Cache-Control: no-store` (except as above), `nosniff`, `no-referrer` and COOP/CORP `same-origin`. Gateway pages use a strict CSP with `frame-ancestors 'none'`. Proxied HTML keeps the host's CSP and `X-Frame-Options`. Other proxied responses receive `default-src 'none'` when the host sends no CSP. Of the upstream response headers, only these pass: content-type, length, range, accept-ranges, etag, last-modified, CSP, Permissions-Policy, X-Frame-Options, Retry-After and `X-Lumex-Start-Sec`, plus a relative `Location`. The host's `Set-Cookie` is always dropped.

## Sessions

- **Lifetimes.** Defaults are 30 minutes idle and 12 hours absolute. These come from `WEB_SHARE_BROWSER_DEFAULTS`, and `test/contract.test.mjs` fails on drift.
- **What counts as activity.** Navigation, API calls and media requests count. `/api/session` does not. Bytes flowing on a media response also refresh the idle timer, at most every 10 seconds, so a long direct-play range is not cut at 30 minutes. Absolute expiry still ends it.
- **Storage.** Live sessions exist only in memory and a restart drops them. The gateway stores only `sha256(cookie token)`. The host sees a separate random `sessionId`.
- **Remember this device (browsers).** This is opt-in and lasts at most 30 days from login. Every use rotates the secret without extending that expiry. A rotated-out secret is accepted only as the previous one within 60 seconds, to cover parallel requests. Any other reuse revokes the device. Records hold only hashes plus the password `epoch`. A password reset changes the epoch, which invalidates every remembered device, including one restored from an older `devices.json`. Restoring `password.json` and `devices.json` together from the same backup brings back that backup's state. That is a residual risk.
- **App devices.** A Lumex desktop app that signs in to this host stays remembered until it is revoked here, it logs out, or the password is reset. Its secret never rotates and has no expiry, so a lost response or a host restart cannot strand it. The trade-off is that rotation does not detect a copied app credential. The credential is encrypted at rest on the client, listed by computer name on the host, and revocable there.
- **Device limit.** At most 50 devices are remembered. When the list is full, a new login replaces the least recently used device that has no live session, browsers before apps. If every device has a live session, the login succeeds without being remembered.
- **Parallel restores.** Several requests may arrive at once carrying the same remember cookie and no session, for example after idle expiry. Browser requests share the session created by the first one. Each app request gets its own session, up to 16 per device. Restoring an app ends its other sessions unless they have an open request or made one in the last 60 seconds, so a playing movie is not cut. If all 16 are busy, the request is served from the newest one without a new cookie.
- **Frontend note.** A restored session has a new `csrfToken`. On a 403 during an idempotent list edit, the frontend refreshes `GET /api/session` and retries once.
- **What ends a session.** Logout, revocation, a password reset, idle or absolute expiry, and gateway shutdown. The gateway first invalidates the session, then destroys its open client and upstream sockets, then notifies the host.
- **Throttle.** It runs before any Argon2 work: 5 attempts per source per minute, 30 globally, and 2 concurrent checks. IPv6 sources are grouped by /64. The source map is bounded. Blocking is temporary and never a permanent lockout.
- **Password storage.** Argon2id is computed by `node:crypto` with m = 64 MiB, t = 3, p = 1, above the OWASP baseline, and stored in PHC format. The password is NFKC-normalized and never truncated. The policy requires at least 12 characters, at most 1024, five distinct characters, and rejects a small built-in list of common passwords. Breached-password lookup is not available offline. Benchmark on the Windows host.

## Gateway → host contract (127.0.0.1:47102)

The gateway rebuilds upstream headers from scratch:

- `Host: 127.0.0.1:47102`
- `range`, `if-range`, `accept`, `if-none-match` and `if-modified-since`, if present
- the JSON content headers for POST
- the signed context below

It never forwards cookies, passwords, `Authorization`, private device headers, the edge key or `X-Forwarded-*`.

| Header | Value |
| --- | --- |
| `x-lumex-gateway-session` | `sessionId`: 32 hex characters, revocable, not the cookie |
| `x-lumex-gateway-profile` | `shared` |
| `x-lumex-gateway-role` | `viewer` |
| `x-lumex-gateway-expires` | The session's current `expiresAtMs` |
| `x-lumex-gateway-time` | The gateway clock in ms |
| `x-lumex-gateway-nonce` | POST only, a fresh 16-byte nonce encoded as lowercase hex. |
| `x-lumex-gateway-proof` | base64url HMAC-SHA256 with the service key over the lines `lumex-gateway-v1`, method, exact path+query, sessionId, profileId, role, expires, time. For POST append two more lines containing the nonce and the lowercase SHA-256 hex digest of the forwarded bytes. |

**The host must verify the proof on every request on 47102.** The [host](../app/src/main/web-share-viewer-server.ts) checks the signature and caches accepted POST proofs through the clock skew window. Reject a request when:

- the proof is missing or wrong
- the role is not `viewer`
- the clock skew exceeds 30 s
- the context has expired
- the method or target differs from the request

Then deny with no fallback to paired-device routes. A captured header set can be replayed for the same method and target only within the skew window, and only by something that can already read loopback traffic.

**Revocation notice.** The gateway sends `POST /__gateway/revoke` to the host. The body is either `{"sessionIds": [...]}`, batched per tick, or `{"all": true}`, which is sent at startup and when the gateway notices that every session must end. Its headers are `x-lumex-gateway-time` and `x-lumex-gateway-proof`, where the proof is an HMAC over `lumex-gateway-revoke-v1\n<time>\n<sha256 hex of body>`. Use `verifyRevoke()` as the reference. The host should answer 204, release playback slots and cancel work for those sessions. The notice is best effort: host-side playback leases must still expire on their own within 30 s if the gateway disappears.

## Management (127.0.0.1:47103)

This is a separate loopback listener for the desktop app. Caddy must never route to it. Every request needs:

- `x-lumex-management-key`
- a `Host` of exactly `127.0.0.1:<port>`
- no `Origin` or `Cookie` header, which blocks browsers and DNS rebinding

| Route | Effect |
| --- | --- |
| `GET /health` | `{ok, accessMode, host, passwordConfigured, sessions, devices}` |
| `GET /sessions` | Sessions (`sessionId`, `deviceId`, timestamps) and remembered devices (`deviceId`, `kind` of `browser` or `app`, `name`, timestamps; `expiresAtMs` is null for apps). No secrets. |
| `POST /sessions/revoke {sessionId}` | End the session and its streams. Revoke its remembered device and sibling sessions if present. |
| `POST /devices/revoke {deviceId}` | Forget a device and end its sessions. |
| `POST /sessions/end-all` | End every session and its streams but keep remembered devices. Lumex calls it when browser streaming is turned off or Lumex quits. |
| `POST /revoke-all` | Sign out everywhere, forgetting every remembered device. |
| `POST /access {mode}` | `tailscale` or `public`. Switching to `tailscale` ends every session and its streams but keeps remembered devices. `public` returns 409 `password_required` without a password. |
| `POST /password {password}` | Apply the policy, hash, replace atomically, then end every session and device. Returns 400 `weak_password` with a reason. |

`cli.mjs set-password` writes the same files. A running gateway notices the change within one sweep (5 s) or on the next login, and ends all sessions.

## Logging

The logger receives only event names and reasons such as `login_ok`, `login_failed`, `login_throttled`, `edge_rejected`, `session_end` and `upstream_unavailable`. It never receives passwords, cookies, tokens, URLs, titles, device names or client addresses. `main.mjs` writes JSON lines to stderr, or to `LUMEX_GATEWAY_LOG_FILE`.

## Windows notes (unverified here; developed and tested on macOS)

- `mode: 0o600` and `0o700` have no effect on Windows. Restrict the state directory and the secret files with an ACL that allows only the gateway service identity and Administrators.
- Run under a dedicated low-privilege account with no access to Lumex's Drive secrets or media.
- Confirm that the installed Node has `crypto.argon2` (`node src/cli.mjs check-config` exits 1 if not), and benchmark login latency with two concurrent checks.
- Confirm with `netstat -ano` that only `127.0.0.1:47101` and `127.0.0.1:47103` are listening.
