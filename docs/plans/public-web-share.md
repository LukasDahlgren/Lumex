# Web Share hardening plan for public access

Phase 5 live on Windows (`lumex.lukasdahlgren.com`, HTTPS + HSTS) · 2026-12-20 · Browser access starts off on every Lumex launch.

**Goal** — Open a dedicated HTTPS address in a new browser, enter one permanent password and watch a movie. No Tailscale client, pairing code or access to the host display is needed after setup. Lumex must be running and reachable. A shared computer gets a temporary session by default.

**One Web Share** — Use the same browser app, login, API, shared profile and permission checks over LAN, Tailscale and the internet. Network location controls reachability only. All browser sessions are viewers in v1. The desktop app retains its existing management tools. This document describes planned behavior.

### Preserve transfers for future administrator access

- Keep the existing transfer views, upload and cancellation handlers, job integration and tests. Isolate them behind an administrator permission in the same application. No production Web Share session can obtain that permission in v1.
- Omit transfer navigation, badges and requests from the viewer UI. Deny transfer listing, URL imports, uploads and cancellation on the server before reading jobs or invoking callbacks. Suppress transfer events and initial snapshots on every transport, including paired clients.
- Ignore legacy `canUpload` grants for authorization, stop issuing new grants and retire the desktop grant control while admin access is unavailable. Revalidate existing sessions on upgrade. Never convert an old grant into administrator access. Leave running desktop jobs untouched.
- Later, add explicit administrator authentication and authorization to this same Web Share. A familiar network, paired device or viewer password alone must never confer that role.

## Confirmed first-release behavior

- **Profile** — One shared viewer profile across browsers. Favorites and Watchlist belong to that profile.
- **Catalog** — Once Web Share is enabled, include the entire available Lumex library. Newly available titles appear on the next catalog refresh without per-title approval. Preserve existing source permissions and media safety checks. Never expose arbitrary Drive files or incomplete transfers.
- **Playback** — Allow two simultaneous browser streams, including originals. Browsing does not consume a playback slot.
- **History** — Keep the playhead in page memory only. Do not persist public Continue Watching or change the owner's progress, watched status or synced history.
- **Windows** — Start Lumex manually. No launch at boot or sign-in in this release.

## Viewer permissions

**The catalog and movie storage are read-only to public viewers.** Removing a movie from Favorites or Watchlist removes only that list entry. It must never unshare, move or delete the movie.

| Area | Public viewer |
| --- | --- |
| Browse and watch | Browse shared titles, stream original files, seek, select audio and subtitles, and change playback quality. |
| Personal lists | Add or remove shared titles in Favorites and Watchlist. These are the only persistent viewer edits to library-related data. |
| Library and storage | No upload, URL import, rename, move, replace, delete, metadata edit, rescan or change to sharing permissions. No Drive or local filesystem management. |
| Transfers | No transfer page, status, counts, filenames, notifications, events or controls. No ability to enqueue, pause, resume or cancel jobs. |
| Administration | No administrator login or management access in v1. |

**Profile storage** — Anyone with that password can see and edit the same two lists. Persist membership locally on the host in a dedicated store keyed by profile and stable shared title ID. Keep it separate from the desktop owner's synced lists and playback history. A session ending must not erase the lists. Keep the profile ID independent of the password, session and device. Future personal profiles and per-profile Continue Watching can use the same ID model. Defer profile selection and history writes.

## Current boundary

- [HTTP helpers](../../app/src/main/web-share-http.ts) and the [request handler](../../app/src/main/web-share.ts) restrict client addresses to private IPv4, loopback and the Tailscale address range. A trusted loopback proxy can supply HTTPS and client address information. An IP range alone does not establish identity. Keep these checks intact. Never conceal public traffic as localhost to make it pass.
- [Pairing](../../app/src/main/web-share-pairing.ts) supports revocable devices, credential rotation and temporary codes. The trusted browser cookie can last 400 days. Public sessions need separate credentials and shorter lifetimes.
- The [protocol](../../app/src/shared/web-share-protocol.ts) includes bearer credentials, tokenized images and streams, server-sent events, remote commands and optional transfer permissions. A login page alone cannot protect these paths.
- Keep the existing [media isolation](../reference/media-safety.md) and track outstanding [sandbox work](security-roadmap.md). A viewer can cause probes, cloud reads and transcoding even without upload permission.

## Windows architecture

```text
Browser → home router TCP 443 → Caddy on the Windows PC
                                  ↓
                           local login gateway
                                  ↓ authenticated loopback
                           Lumex playback listener → media workers and Drive
```

**Primary design** — Self-host on the Windows PC with the reported 600/600 Mbps home connection. No external relay is required if inbound HTTPS works. The public IP becomes visible and a flood can saturate the home connection. Route all browsers through the same HTTPS gateway. Use local DNS or router loopback for home access to the same hostname. Keep native TV pairing and phone control on their existing restricted transport without exposing a second browser app.

### Network evidence · 2026-12-20

The Telia router’s WAN IPv4 matched an external IPv4 check on the home network. No evidence of CGNAT at that time. The router showed DHCP, IPv6, zero manual forwards and four active UPnP mappings. Recheck before deployment. This establishes neither a static address nor inbound TCP 443 reachability. Keep actual addresses and router screenshots out of source control.

**Trust decision** — Caddy terminates TLS and can see the password at login, library responses and video bytes. A compromised gateway could impersonate a viewer. The host must enforce the playback boundary and resource caps independently. If this trust or the bandwidth cost is unacceptable, keep access private.

### DNS and fallback

The authoritative nameservers for `lukasdahlgren.com` are on Cloudflare. Use a separate [DNS-only record](https://developers.cloudflare.com/dns/proxy-status/) for `lumex.lukasdahlgren.com` pointing to the gateway. Leave the main website unchanged. DNS-only exposes the gateway IP and supplies no proxy protection. The gateway must handle TLS and abuse controls.

- **Separate fallback design if inbound HTTPS is unavailable** — An [Oracle Always Free VM](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) with HTTPS directly on the VM and a restricted private tunnel to Lumex. Oracle lists [10 TB of free outbound data per month](https://www.oracle.com/europe/cloud/networking/virtual-cloud-network/pricing/). Check regional capacity, idle reclamation, actual VM throughput, free quota and media terms before choosing. Avoid the 10 Mbps free load balancer. Measure sustained throughput through the tunnel including peak bitrate and seeks.
- Keep video traffic off [Cloudflare Tunnel public hostnames](https://developers.cloudflare.com/cloudflare-one/faq/cloudflare-tunnels-faq/). No external relay or tunnel is required for the Windows implementation.

## Implementation phases

### Phase 1 — Shared foundation

[Browser contracts](../../app/src/shared/web-share-browser.ts) define permissions, the shared profile, gateway session context, browser JSON operations, playback admission and disabled-by-default configuration. [Runtime tests](../../app/tests/web-share-browser.cjs) cover the default values and [type tests](../../app/tests/web-share-browser.types.ts) check the API boundary. Run `npm run typecheck`, `npm run build:ts` and `node --test tests/web-share-browser.cjs` from `app/`.

Phase 1 introduced the contracts without changing runtime behavior. The paired-device protocol remains separate from browser authorization.

### Phase 2 — Five parallel tracks

The five tracks used the same checkout because the Phase 1 contracts were uncommitted. Each track was tested independently. The current server denies device transfer grants, and the desktop grant control has been retired. Phase 3 connects these components and retires paired browser playback. Keep the native device listener private.

| Track | File ownership | Deliverable and independent check |
| --- | --- | --- |
| Authentication | New `gateway/` service and its dependency lockfile | Login, session lifecycle, CSRF, throttling and authenticated gateway context. Use a fake host and clock to verify expiry, reset and revocation. |
| Permissions | `app/src/main/web-share.ts`, `web-share-host.ts`, `web-share-pairing.ts` and viewer policy modules alongside them | One viewer policy, catalog projection and isolated lists. Test direct requests and legacy grants with counters for Drive, transfer, storage and progress calls. Retain the admin transfer implementation. |
| Frontend | `app/src/web-share/` including login assets | Reuse the current app. Read [design.md](../../design.md) first. Use mocked API responses for login, lists, playback, busy and expired states. Verify no viewer transfer UI or requests. |
| Playback | New admission module in `app/src/main/`, existing `web-share-hls*.ts` and media helpers | Implement playback admission, bandwidth limits and cleanup. Exercise two fixture streams, one transcode, concurrent ranges and revocation. Leave HTTP handler wiring to integration. |
| Windows hosting | New `deploy/windows/web-share/` templates and scripts | Prepare Caddy, service identities, DNS update, firewall and removal procedures. Validate offline with a mock gateway. No public DNS, router or live firewall changes. |

### Phase 3 — Integration

Implemented for private staging. Internet ingress stays closed. The desktop **Browser access** switch starts off each time Lumex launches. Set a password through the private gateway management channel before enabling it. Disabling closes the listener and cancels playback immediately, then asks the gateway to revoke all sessions and devices. If the gateway is offline, revoke all once it reconnects. Stopping phone and TV sharing is independent.

- All browsers use the same HTTPS hostname, gateway login, viewer catalog and lists. The legacy listener retains private TV bearer pairing, scoped TV media tokens and phone remotes. Old browser player cookies cannot access the owner library. Transfer code remains dormant.
- The [viewer listener](../../app/src/main/web-share-viewer-server.ts) verifies signed requests on loopback. A nonce and body digest cover each POST. The gateway owns browser cookies, CSRF, session restoration and revocation. List edits refresh stale CSRF once. The host rejects unsigned requests and repeated POST proofs.
- Four browser playbacks share one transcode allowance and a 500 Mbps egress ceiling (raised from two and 300 Mbps on 2026-12-22 for the host's 600/600 Mbps line). Each token identifies one playback across ranges and tracks. A heartbeat renews it every 12 seconds. Stop, revocation and lease expiry free capacity. The browser pipeline uses its own HLS workers. The source limiter is separately set to 500 Mbps for direct streams and remote HLS reads. Measure actual Drive and gateway traffic before release.
- Run `npm run test:web-share` in `app/` with Node 24.7+, Caddy and OpenSSL. This builds the app and runs the [integration tests](../../app/tests/web-share-integration.mjs), gateway tests and offline Caddy checks. Check that the TLS test ran. It uses disposable loopback TLS, the production gateway and viewer handler, built pages and a synthetic media adapter. Header timeout tests use a shortened deadline.
- Follow the [Windows staging procedure](../../deploy/windows/web-share/README.md) before release. Verify HTTPS on 443, LAN and Tailscale access to the same hostname, native Safari HLS, Windows service isolation, actual cold playback within the 15-second header deadline and concurrent high-bitrate seeks. Single HLS range requests receive the complete resource. Original media supports partial responses.
- Exclude gateway credential state from backups. If both credential files are restored together, old access can return. Keep Caddy stopped and reset the password before reopening. The recovery test checks that this rotates the credential epoch and clears devices.

### Phase 4 — Independent verification

Run three reviews in parallel on the integrated revision. Security covers the login and permission boundaries, storage isolation and revoked credentials. Performance measures high-bitrate playback, seeking and resource limits. Regression covers desktop playback, Tizen, transfers and cloud sync. Record Windows evidence against the [private release checks](#private-release-checks) and resolve failures before deployment.

**macOS round · 2026-12-20** — Three independent reviews and an owner pass ran on the uncommitted integrated tree. Every headless suite passed before and after the fixes: `typecheck`, `test:web-share`, `test:safety`, `test:stream`, `test:sync`, `test:player`, `test:local`, `test:tv` and `test:updater`. Measured on Apple Silicon with loopback TLS and the real Caddy, gateway and viewer listener: two streams shared 300 Mbps at about 150 Mbps each. A slow client held about 3 MiB. Revocation stopped the source within 6 ms. The egress limiter stayed within 0.1% of its target.

Fixed in this round, each with a regression test:

- Paired TVs regained Favorite and Watchlist. Old browser player records are revoked on use and cannot return as Bearer credentials. Paired phones are remote-only in the UI.
- A password reset during an in-flight login refuses the old password. A rotated-out remember secret never creates a session. Disabling Browser access while the gateway is offline queues a revoke-all for the next reachable poll and before re-enabling.
- Browsing from a third browser no longer evicts a playing HLS worker. Probe, init and subtitle work have their own pool in the viewer. Returning to the original quality frees the single transcode slot. A busy adaptive rung no longer ends playback. Player errors and stale token requests release their slot.
- Local direct files skip the Drive source budget. Direct reads receive the abort signal. Buffered playlists and subtitles send Content-Length. The range slot opens after range validation. Malformed JSON returns 400. The POST replay set prunes before refusing.
- Shared probe, init and subtitle work stops once every requesting client has left, including after a gateway timeout. An abandoned probe is never cached as a fallback plan. Viewer Drive reads bypass range-cache fills and prefetch. Drive meters count HLS input instead of output and exclude local files.
- Caddy strips the real gateway context and management headers and no longer logs credential, management, proof or Referer headers. The offline validation now checks the real names. The gateway accepts an explicit `:443`. Windows scripts accept any valid management key. BOM-prefixed key files load. Browser access closes synchronously on quit and warms artwork without Start Sharing.

**Windows round · 2026-12-20** — Private staging on `lumex-staging.local` (loopback, self-signed certificate), Chrome on Windows 11, `npm run dev`. Restricted Caddy and gateway services ran with the isolation checks in [platform verification](../development/platform-verification.md). The owner passed these [private release checks](#private-release-checks):

- **Stream slots** — Two simultaneous streams played. A third was refused as busy.
- **Revocation** — Turning Browser access off during playback stopped the stream and returned the page to login.
- **Viewer lists** — Favorites and Watchlist edits persisted. The owner's own lists did not change.
- **Lumex offline** — With Lumex closed, the site returned the generic `unavailable` response.
- **Two high-bitrate sessions** — Two 58–61 Mbps HEVC Dolby Vision remuxes from Drive played at the same time at 3840×2160 on Auto. They measured about 123–131 Mbps connection each and dropped 2–3 of about 330 frames. A seek produced its first segment in about 1.5 s. Lumex main process memory stayed near 440 MB.
- **Remembered device** — After Chrome restarted, the browser stayed signed in. It showed as one session and one remembered device, using the redeployed gateway.

Staging also fixed the firewall address ranges, the gateway's parent-folder access, Auto quality staying on the source rung, and duplicate sessions per remembered device.

Open items to finish before the controlled trial:

- Remaining Windows checks: transfer isolation with a seeded desktop transfer, reboot and sign-in leaving Lumex closed, locked-screen playback, sleep and wake, and LAN, Tailscale and iPhone Safari parity.
- Windows evidence for every private release check, including cold Drive and HDR `?video=h264` starts within the 15-second header deadline.
- **Viewer Drive read-ahead (decided 2026-12-20).** Web Share serves only the owner, so viewer reads use the same RAM range cache and prefetch as desktop and TV playback. The source limiter and Drive meters cover only the stream itself, not read-ahead bytes. Viewers share the desktop RAM cache. Meter the read-ahead before any wider audience.
- **Auto quality holds the source rung (2026-12-20).** The real cap on the 4K title was hls.js ABR, not Drive. Segments are produced on demand, so the first sample includes pipeline start-up and lower-rung samples measure encoder speed. ABR therefore abandoned the source after one segment and never climbed back from the 1080p rung. When a lower rung exists, the player now holds the source rung and steps down only after two real stalls within two minutes. A 62.5 Mbps HEVC Dolby Vision remux then played at 4K in Chrome on Windows over private staging. It cannot step back up after a downshift. Add a player test for the stall rule.
- Each viewer HLS session can buffer 160 MiB. Measure two high-bitrate sessions on Windows before lowering the cap per viewer.
- On gateway shutdown the host stops work at lease expiry, within 30 seconds. The gateway does not wait for its revoke notice. IPv6 throttle grouping is approximate. A CLI password reset reaches a running gateway within 5 seconds.

### Phase 5 — Deployment

**Deployed on Windows · 2026-12-20** — Switched the host from private staging to `lumex.lukasdahlgren.com` (owner-approved, skipping the disposable test-catalog step and going straight to the full library with a strong generated password):

- **DNS & routing:** verified public IPv4 (no CGNAT), replaced the legacy LAN A record with the updater-owned DNS-only A record (TTL 120, `proxied=false`, no `AAAA`), enabled the scoped IPv4 TCP 443 firewall rule (IPv6 block stays enabled), forwarded TCP 443 only on the Telia router with a static DHCP lease, disabled the old Caddy logon task, and removed `cloudflareTokenFile` / `customDomain` from installed Lumex settings.
- **TLS & HSTS:** Let's Encrypt issued the certificate over TLS-ALPN-01 (TCP 443 only; port 80 closed) using `XDG_DATA_HOME` pointed at the ACL-protected `caddy\data` directory. Verified `LUMEX_ENABLE_HSTS=true` emits `Strict-Transport-Security: max-age=31536000; includeSubDomains` along with `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store`.
- **Health & boundaries:** `Check-Health.ps1 -Hostname 'lumex.lukasdahlgren.com'` passed 9/9 (restricted SIDs on both services, loopback-only listeners on `47101`/`47102`/`47103`, Caddy admin `2019` closed, `/health` 200, TLS 1.3 cert valid 89 days, IPv4 allow + IPv6 block). Verified anonymous `/api/library` returns 401, `/api/transfers` and `/api/pair` return 404, unknown SNI fails the TLS handshake, and port 80 is closed.
- **Hairpinning & playback:** Router NAT loopback works from the LAN (`https://lumex.lukasdahlgren.com` works identically at home and on mobile data without local DNS overrides or Tailscale). iPhone Safari playback worked cleanly; on Auto, Apple's native HLS player chose the 1080p rung while selecting Original (No re-encode) played 4K directly.
- **Still open for later passes:** transfer isolation check, reboot/sign-in/locked-screen/sleep-wake checks, automated test for the player stall rule, info-panel audio reason/tags cosmetic mismatch, and optional Auto-quality / quality-persistence polish for iPhone Safari.

### Integration boundaries

- [Web Share server](../../app/src/main/web-share.ts) — Retain IP checks for native traffic. Retire direct browser access on the legacy listener and direct old browser entry points to the common HTTPS login. Do not forward port 47100. The existing `streamDevice` supports standalone TV tokens. Public media must always require an authenticated session as well as a scoped stream token. Use a distinct public viewer type with no pairing capabilities.
- [Host adapter](../../app/src/main/web-share-host.ts) — Project only shared titles and playback metadata. Exclude owner resume positions, watched flags, recent ordering and saved preferences. Do not call `handleState`, `maybeReportProgress`, `recordPlayback` or `savePlaybackProgress` for public viewers. Test for zero sync writes and private broadcasts.
- **Viewer lists** — The existing `handleListToggle` writes to the owner's synced lists. Use the same viewer handlers on all networks. Derive the profile from the authenticated session, validate current sharing on each read and write, and filter removed titles from list responses. Build flags, shelves and ordering from the public profile. Never call the owner's `setFavorite` or `setWatchlist`.
- **Read-only media access** — Give the public adapter only shared title lookup, read-only media access, bounded playback workers and the two viewer list operations. Do not inject Drive mutation, job or transfer callbacks. Enforce this on the server even for direct API calls. Exclude transfer data from every response, including errors and events.
- [Library bridge](../../app/src/web-share/app-ui/bridge.js) and [player](../../app/src/web-share/assets/player.js) — Supply a public capability set. Never load transfer views, poll transfer status or display transfer badges. Skip private event subscriptions, state posts, prefetch and track persistence. Keep playback position and track choices in page memory. On expiry stop playback, clear the view and return to login.
- **Deployment separation** — Keep the gateway outside Electron. Deliver a sample Caddy configuration, service identities and file permissions, local setup instructions, a health check restricted to the host and a removal procedure. Installation must not change router settings or publish DNS.

## 1. Establish the public boundary

- [ ] Use a dedicated hostname, automatic certificate renewal and expiry alerts. Require HTTPS, enable HSTS once verified and reject unknown hosts. Never accept passwords or session data over HTTP.
- [ ] Allow anonymous access only to the gateway login page, its minimal local assets and login submission. Reject everything else before contacting Lumex, including media, HEAD, OPTIONS and event requests.
- [ ] Bind the login backend and playback listener to loopback only. Authenticate the gateway to Lumex with a revocable service credential protected by Windows file permissions. Loopback alone does not identify a process. For the external fallback, restrict the authenticated tunnel to the playback listener.
- [ ] Caddy accepts only the configured host, replaces forwarding headers from the socket peer and strips external identity headers. Pass the browser cookie to the login gateway only. Authenticate Caddy to the gateway independently of the gateway-to-Lumex credential. Disable or tightly restrict Caddy administration.
- [ ] The gateway validates the cookie on every protected request. Rebuild upstream headers from an allowlist including Range and playback content negotiation. Send a server-generated session ID, expiry and service proof. Never forward browser cookies, passwords, bearer tokens or private pairing headers to Lumex. Reject direct local requests lacking service authentication.
- [ ] Use a private, access-controlled management channel for setup and revocation. Index open responses and workers by public session ID. On logout or revocation, invalidate the session first, close proxy responses and cancel host work. On gateway loss, expire short renewable playback leases within 30 seconds. On restart discard live sessions and require fresh validation of remembered credentials.
- [ ] Apply a method and route allowlist at both ends. Agree on path normalization, reject ambiguous encodings, conflicting headers and unexpected bodies. Bound headers, body size, connection count and request time. Fail closed on missing identity, gateway connection failure or expired configuration. Never fall back to private routes.

## 2. Authenticate once per browser

- [ ] Set the password before publishing. Use a private management channel for setup and reset. No public registration, default credentials, password hints or recovery endpoint. Support password managers and paste. Recommend a unique generated password of 20+ characters. Allow long passphrases, reject common or breached choices locally and never truncate silently.
- [ ] Use a maintained authentication component with salted Argon2id hashes. Meet the [OWASP password storage baseline](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html), benchmark on the gateway and cap simultaneous checks. Keep secrets out of source, command lines, logs and plaintext backups.
- [ ] Rate-limit before expensive verification. Start with 5 attempts per source per minute, 30 globally per minute and at most two concurrent password checks. Reject overflow before hashing. Tune against measured Windows load. Return generic failures and 429 with retry guidance. Alert on distributed failures. Avoid a permanent account lockout that strangers can trigger. See [OWASP authentication guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html).
- [ ] Issue a fresh random server-side session after login. Store only a hash of the browser token. Use a host-only `__Host-` cookie with Secure, HttpOnly, SameSite=Strict and Path=/. Never put passwords or browser session credentials in browser storage or URLs. Reject private device cookies and native bearer credentials on the public service.
- [ ] Initial defaults are 30 minutes idle and 12 hours absolute. Active playback counts as activity, background heartbeats do not. Make “Remember this device” opt-in with a rotating credential lasting at most 30 days. Enforce expiry on the server, including open responses. See [OWASP session guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html).
- [ ] Provide visible sign-out, private device listing, individual revocation and sign-out everywhere. Password reset invalidates all public sessions. Close active streams and cancel associated work on revocation. Never restore revoked sessions after restart or backup recovery.
- [ ] Protect login and state changes against CSRF with exact origin checks and session-bound tokens. Keep public requests same-origin. Disable native TV CORS exceptions. Use a restrictive CSP, block framing, prevent MIME sniffing and suppress referrers. Render metadata and subtitles as untrusted text.

**Residual risk** — Anyone with the password can sign in. A compromised hotel computer can capture it even in private browsing. Use trusted devices for password entry. Consider passkeys or phone approval for shared screens later. A shared password cannot identify which person used it.

## 3. Limit what a viewer can do

Start with an empty allowlist. Add only routes exercised by the browser player. Enforce permissions before any file open, Drive request, probe or worker launch.

### Initial route contract

Apply this contract to every browser connection, including local ones. Only the login routes are anonymous. The Phase 1 API map covers JSON operations. Validate binary and static routes separately. Match exact paths and validated IDs, reject unknown methods and query parameters, and enumerate required static assets and media suffixes in tests. No generic forwarding of `/api/*` or `/s/*`.

| Method and path | Handler and scope |
| --- | --- |
| `GET /login`, explicit login assets, `POST /login` | Gateway only. Issue a short-lived pre-login CSRF challenge. Replace it on successful login. |
| `POST /logout` | Gateway only. Revoke this session and its remembered credential. |
| `GET /`, `GET /player`, named assets, `GET /api/session` | Authenticated shell and public capabilities only. No private device credentials. |
| `GET /api/library`, `GET /api/movie/:id`, `GET /api/poster/:id`, `GET /api/art/:id/:kind` | Return all available catalog titles in production. Resolve IDs against the current catalog on each request. Omit local paths, provider IDs, source URLs and transfer details. |
| `POST /api/favorite`, `POST /api/watchlist` | Public profile only. Require session, exact origin and CSRF validation. Accept only `{movieId, on}` with a shared ID and boolean. Set membership idempotently. Reject extra fields and unavailable titles. Return current list membership via the public library. |
| `POST /api/playback` | Require exact origin, session CSRF and `{token, stop}`. Renew or release only the session’s own playback. Heartbeats alone never refresh the login idle timer. |
| `GET /api/stream/:id` | Issue a short-lived token scoped to this session and title. Never issue standalone tokens. No shared cache. |
| `GET` or `HEAD` on `/s/:token/media/:id` and `/s/:token/file/:id` | Allow original bytes and single ranges. Preserve 200, 206, 416, Content-Length, Accept-Ranges and Content-Range. HEAD must not start a stream. |
| `GET` on approved tokenized HLS and subtitle paths | Authorize every playlist, segment and subtitle. Validate quality and track selections against the title. No HEAD or unscoped media aliases. |
| Everything else | Deny, including pairing, invites, QR redemption, commands, screens, events, state, transfers, URL imports, owner lists, storage mutations, tracks, prefetch, token-only images, live TV, bulk export and administration. |

Streaming permits copying the delivered bytes. Direct play can deliver the whole original movie. Offer a compatible playback mode when a browser cannot decode the original container or codecs. Never bypass the configured traffic budget.

- [ ] Use one browser session adapter across networks. Avoid silently creating a trusted private player. Check authorization again on seek, playlist refresh, reconnect and library removal.
- [ ] Keep authenticated pages, APIs and media out of shared caches. Disable proxy disk buffering for media. Redact existing tokenized paths everywhere. Keep playback buffers small and in memory.
- [ ] Verify playback with same-origin cookies on supported browsers. If a browser cannot send them for a media request, reject that mode until a safe alternative is reviewed.

## 4. Protect the host and budget

- [ ] Allow four active browser playbacks across all networks combined and at most one browser transcode. Atomically reserve a slot before opening media. Count each playback independently of the shared profile. Reuse its slot for seeks, ranges, segments and track changes. Reject a fifth playback or a second required transcode with a clear busy response without interrupting existing streams. Release slots on stop, failure, revocation or disconnect timeout. Reserve capacity for desktop and native TV playback. Bound probes, seeks, open ranges, event streams and queued work per session and globally.
- [ ] Start staging at 300 Mbps aggregate public egress on the reported 600 Mbps line. This is a tunable ceiling, not a forced transcode. Set a separate Drive read budget before enabling cloud sources. Meter source bytes, requests, delivered bytes and gateway egress. A reduced output bitrate can still require full-rate source reads. Honor provider cooldowns and stop retry loops.
- [ ] Cancel upstream reads, timers and workers on disconnect, timeout, revocation or gateway disconnect. Bound memory, CPU and worker lifetime. Reject excess work early with 429 or 503. Test slow clients and repeated seeking against a local fixture. See [OWASP resource consumption guidance](https://owasp.org/API-Security/editions/2023/en/0xa4-unrestricted-resource-consumption/).
- [ ] Keep media parsing sandboxed on macOS and Windows. Never expose Drive credentials, rclone control ports, filesystem paths or arbitrary fetch destinations. Run the gateway and any optional tunnel with minimal privileges. Patch the gateway, tunnel client, Electron and media binaries before launch and on an ongoing schedule.

## 5. Operate and recover

- [ ] Record login outcomes, new sessions, revocation, throttling, worker counts and traffic totals. Use short retention and restricted access. Exclude passwords, cookies, tokens, raw URLs, movie titles and request bodies from gateway, tunnel, app and crash logs.
- [ ] Alert on unusual logins, sustained failures, bandwidth spikes, certificate failures and gateway outages. Enforce local traffic caps and alert on Drive cooldowns.
- [ ] Provide a private emergency switch usable away from the host. Close internet ingress at the router without stopping the shared gateway. For a full emergency shutdown, revoke all browser sessions, stop the gateway and cancel browser workers. Verify desktop playback continues. Keep an independent gateway shutdown path if Lumex is unresponsive.
- [ ] For suspected compromise, disable public access first. Review redacted logs, reset the password, rotate affected machine credentials and investigate host access. Revoke provider credentials if exposed. Reopen only after fixing the cause and repeating the release checks.

## Windows staging

- [ ] Confirm ISP terms, reserve the Windows PC’s LAN address and review the four UPnP mappings seen on the router. Verify none exposes Lumex or administration. Leave unrelated rules alone. Prepare a disabled [Windows Firewall rule](https://learn.microsoft.com/en-us/windows/security/operating-system-security/network-security/windows-firewall/configure) scoped to the Caddy executable, inbound TCP 443 and the intended network profile. Keep inbound IPv6 blocked for this service. Do not publish AAAA in v1.
- [ ] Run [Caddy as a Windows service](https://caddyserver.com/docs/running#windows-service) and the login gateway under restricted identities without access to the owner's Drive secrets or media. Protect configuration, certificates and admin endpoints from other users. Configure TLS-ALPN-01 for public certificate issuance on TCP 443. Use private test certificates during staging. If the public IP changes, use a separate least-privilege DNS updater.
- [ ] Require an awake, signed-in PC with Lumex started manually. Neither service may start Lumex. Verify that rebooting and signing in leave Lumex closed until the owner launches it. The [desktop lifecycle](../../app/src/main/index.ts) requests quit when all windows close on Windows. A gateway service alone cannot serve movies after sign-out. Verify locked-screen playback, close, sleep, wake, reboot and sign-in. Return a generic unavailable response while Lumex is offline. Never enable automatic Windows sign-in.
- [ ] Over a private test path, measure sustained throughput with a high-bitrate local fixture, then measure Drive separately. Record peak bitrate, startup, seek recovery, stalls and other household traffic. Treat 600 Mbps as the reported line rate, not a guaranteed playback rate.

## Private release checks

Use a disposable local video and a private staging gateway first. Record the build, platform, configuration and observed results. Every row must pass in staging before the controlled external trial.

| Check | Required evidence |
| --- | --- |
| Anonymous access | Only login resources respond. Zero Lumex requests, Drive reads or workers for denied requests. |
| Boundary | Direct origin access fails. Untrusted headers, private credentials and unknown routes grant no access. Gateway or backend failure leaves the service closed. |
| Authentication | Wrong passwords trigger throttling. Login works from a fresh browser without host interaction. Logout, expiry, reset and revocation interrupt active playback. Verify revoked and expired remember tokens cannot restore access. |
| Authorization | A viewer cannot use private features or read another session's events or media. Copied links fail in a clean browser. Removed titles stop playing. |
| Network parity | Sign in over LAN, Tailscale and external staging. Verify identical viewer permissions, shared lists and a single two-stream limit. Confirm legacy URLs, paired credentials and old grants cannot restore transfer access. |
| Catalog | Confirm that all available titles appear, a newly available title appears after refresh and a removed title stops resolving. Verify no partial transfers or unrelated files appear. |
| Viewer lists | Add and remove a shared title from each list. Verify persistence after login from another browser, no duplicates on retry and no change to the movie, visibility, owner lists or sync. Reject unshared IDs, profile overrides and missing CSRF tokens. |
| Storage and transfers | Seed a desktop transfer with a distinctive filename. Verify no trace in public UI, responses or event feeds. Send direct transfer, upload, deletion and admin requests with a valid viewer session. Assert denial and zero job reads, job changes or storage mutations. Repeat over LAN, Tailscale and internet staging with a previously upload-enabled device. Confirm desktop jobs continue. Exercise retained transfer logic in isolated tests with a simulated administrator, without a production bypass. |
| Playback | Verify start, seek, subtitles, audio switching, long playback and reconnect on desktop and mobile browsers. Verify original-file range playback and seek. Compare local and synced owner progress before and after seeking, finishing, disconnecting and signing out. Confirm private TV pairing and remote control still work. |
| Stream slots | Start two original streams from separate browsers on the same profile. Seek in both and browse from a third. Verify a third playback is refused until a slot is freed. Repeat with one transcode and one original. Confirm failed starts and abandoned players release capacity. |
| Resource limits | Measure peak memory, workers, upstream reads and egress under concurrent playback and disconnects. Confirm limits hold and resources return to baseline. |
| Operations | Inspect logs and caches for secrets. Exercise shutdown, recovery, test certificate rotation and restart. Confirm LAN access survives closing internet ingress and desktop playback survives a full gateway shutdown. |

Add gateway integration tests and extend [Web Share security tests](../../app/tests/web-share-security.cjs). Run `npm run typecheck`, `npm run test:safety`, `npm run test:stream` and `npm run test:sync` from `app/` for implementation changes. Record OS-specific listener, secret storage, worker isolation and shutdown results in [platform verification](../development/platform-verification.md).

## Controlled external trial and rollback

Local implementation does not require public DNS, firewall changes or port forwarding. Perform the following only when the owner explicitly requests deployment.

1. Recheck WAN IPv4, port conflicts, gateway updates, service accounts, password setup and private shutdown access. Keep the production catalog disconnected. Use an isolated test catalog containing a disposable fixture and a temporary password for the trial.
2. Publish only the DNS-only A record for `lumex.lukasdahlgren.com`. Enable the scoped firewall rule and forward only TCP 443 to Caddy. Verify [TLS-ALPN-01](https://caddyserver.com/docs/automatic-https) issuance with port 80 closed, renewal configuration and alerts. Check the external hostname from cellular data. If unreachable, roll back and diagnose before considering a relay.
3. Enable only the fixture. Repeat anonymous, login, range, revocation and shutdown checks from outside the LAN. Verify that private routes remain inaccessible. Measure on a sufficiently fast external link with a high-bitrate fixture for at least 30 minutes. Record sustained Mbps, peak source bitrate, stalls, first frame time and seek recovery. Aim for no stalls, startup under 3 seconds and seek recovery under 2 seconds. Report misses separately from security failures.
4. Revoke trial credentials, reset the password privately and repeat with a small authorized Drive fixture. Confirm bounded provider reads and unchanged history. Switch from the isolated test catalog to the entire available Lumex library only after the security checks pass. Record supported bitrate and any playback limitations.

**Rollback on failed checks** — Remove the TCP 443 forward, revoke trial sessions and remove only trial firewall and DNS changes. Preserve local DNS and the common gateway for LAN and Tailscale unless a full emergency shutdown is needed. Verify externally that access has ended even with cached DNS. Verify local access after rollback without restoring legacy browser routes. Leave the main website and unrelated router rules untouched.
