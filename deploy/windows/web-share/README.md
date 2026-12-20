# Lumex Web Share — Windows Hosting (Phase 3)

Self-hosted Windows edge, service isolation, firewall, Cloudflare DNS-only updater, health check, emergency shutdown, rollback, and offline validation for public Web Share (see [public-web-share.md](../../../docs/plans/public-web-share.md)).

> Public access stays **off by default**. None of the scripts in this directory alter home router settings, publish DNS, enable inbound firewall rules, or launch Lumex Desktop unless explicitly invoked with opt-in actions.

## Architecture & Trust Boundaries

```text
Browser (HTTPS TCP 443, IPv4 only; port 80 closed)
  -> Caddy Windows Service (NT SERVICE\LumexWebShareCaddy, sidtype=restricted, admin off)
       - strict_sni_host on; unknown SNI/Host fails closed
       - strips client identity, bearer & proxy-spoofing headers
       - injects X-Lumex-Edge-Key (from ACL-protected caddy.env)
       - sets single-peer X-Forwarded-For ({remote_host})
       - flush_interval 10ms (no proxy disk buffering for media)
       - redacted JSON access logs (no cookies, tokens, CSRF, edge key, or query strings)
  -> Local Login Gateway (127.0.0.1:47101, NT SERVICE\LumexWebShareGateway, sidtype=restricted)
       - verifies X-Lumex-Edge-Key + single-peer X-Forwarded-For
       - terminates browser session cookie + CSRF; never forwards them to Lumex
       - requires a separate management key for /health and /revoke-all on 127.0.0.1:47103
  -> Lumex Desktop Playback Listener (127.0.0.1:47102, started manually by signed-in owner)
       - verifies a signed request using the backend key (from shared-auth\backend-service-key.txt)
       - legacy LAN/TV listener (:47100) is never forwarded to the internet
```

## Directory Layout & NTFS ACL Matrix

Default runtime root: `C:\ProgramData\Lumex\web-share\` (defined in [service-layout.json](config/service-layout.json)). Inheritance is stripped (`/inheritance:r`) on every directory.

| Path | `SYSTEM` & `Administrators` | `NT SERVICE\LumexWebShareCaddy` | `NT SERVICE\LumexWebShareGateway` | Desktop Owner | `Users` / `Everyone` |
| --- | --- | --- | --- | --- | --- |
| `caddy\config\` (`Caddyfile`, `caddy.env`) | Full | Read/Execute | None | None | None |
| `caddy\data\` (TLS certs & private keys) | Full | Modify | None | None | None |
| `caddy\logs\` (redacted JSON access logs) | Full | Modify | None | None | None |
| `gateway\config\` (`gateway.env`) | Full | None | Read/Execute | None | None |
| `gateway\state\` (Argon2id hash, sessions) | Full | None | Modify | None | None |
| `gateway\logs\` (redacted gateway logs) | Full | None | Modify | None | None |
| `shared-auth\backend-service-key.txt` | Full | **None** | Read/Execute | Read/Execute | None |
| `shared-auth\management-key.txt` | Full | **None** | Read/Execute | Read/Execute | None |
| `dns-updater\` (Cloudflare API token) | Full | **None** | **None** | None | None |

Neither restricted service account has access to `%USERPROFILE%`, `%APPDATA%\rclone`, Drive secrets, or media directories, and neither service may start Lumex Desktop.

## Files

- `caddy/lumex-boundary.caddy` — Shared edge boundary snippet imported by both production and staging Caddyfiles (method/path/route allowlist, header stripping, `X-Lumex-Edge-Key`, single-peer `X-Forwarded-For`, `flush_interval 10ms`, opt-in HSTS, redacted JSON logs).
- `caddy/Caddyfile.production.template` — Production TLS-ALPN-01 on TCP 443 (`disable_http_challenge`, `auto_https disable_redirects`, `admin off`, `strict_sni_host on`).
- `caddy/Caddyfile.staging.template` — Private staging & offline validation with private test TLS certificates (no ACME, no internet calls).
- `config/caddy.env.example`, `config/gateway.env.example`, `config/dns-updater.env.example` — Secret environment file templates (placeholders only).
- `config/winsw-gateway.xml.template` — Service descriptor rendered alongside the WinSW executable by the staging script.
- `config/service-layout.json` — Declarative ports, restricted service accounts, ACL layout, DNS policy, and firewall rule names.
- `scripts/lib/Common.ps1` — Shared elevation, hostname/IPv4 validation, CSPRNG secret generation, UTF-8 writer, and `icacls` helpers.
- `scripts/Setup-PrivateStaging.ps1` — Prepares local staging directories, distinct edge/backend secrets, private self-signed cert, rendered staging Caddyfile/envfiles, and optional disabled firewall rule (`-WhatIf` supported).
- `scripts/Install-Services.ps1` — Registers `LumexWebShareCaddy` and `LumexWebShareGateway` with `NT SERVICE\*` accounts, `sc.exe sidtype restricted`, Manual (`demand`) start by default, bounded failure recovery, and NTFS ACL isolation (`-WhatIf` supported).
- `scripts/Configure-Firewall.ps1` — Manages scoped Windows Defender Firewall rules: `Prepare` creates the IPv4 TCP 443 Caddy rule **disabled** plus an **enabled** IPv6 TCP 443 block rule covering all IPv6 addresses. Supports `Prepare`, `Enable`, `Disable`, `Remove`, `Status`, and `-WhatIf`.
- `scripts/Update-CloudflareDns.ps1` — Separate least-privilege Cloudflare DNS-only (`proxied: false`) A-record updater. Requires the Lumex ownership comment for updates and rollback. Guards against apex edits, AAAA creation, and non-public/CGNAT IPs. Supports `Check`, `Update`, `Rollback`, `-DryRun`, `-WhatIf`, and `-ApiBaseUrl` for offline mock testing.
- `scripts/Check-Health.ps1` — Host-only loopback check for service state, restricted SIDs, loopback-only binds (`47101`, `47102`), Caddy admin disabled (`2019`), authenticated gateway `/health` on port 47103, TLS certificate expiry warning, and firewall state.
- `scripts/Emergency-Shutdown.ps1` — Independent cutoff (`-Mode InternetOnly` disables TCP 443 firewall rule while keeping LAN/Tailscale; `-Mode Full` disables firewall, calls loopback session revocation if reachable, and stops Caddy + Gateway without touching Lumex Desktop).
- `scripts/Rollback-Remove.ps1` — Staged rollback (`-Mode TrialRollback` removes only trial firewall rules + optional `-RollbackDns`, keeping local LAN/Tailscale services; `-Mode FullRemove` deletes services + firewall rules + optional `-PurgeData`).
- `scripts/Configure-AutoHost.ps1` — Optional opt-in for unattended power-button-only hosting (`-Action Enable | Disable | Status`, `-WhatIf`). Sets `LumexWebShareCaddy` and `LumexWebShareGateway` to `Automatic` and registers an `AtLogOn` task that locks the screen (`rundll32.exe user32.dll,LockWorkStation`) and starts `Lumex.exe --browser-share` silently in the tray. Pair with Microsoft Sysinternals Autologon if you want boot-to-locked-desktop without manual sign-in.
- `validation/mock-gateway.mjs`, `validation/mock-host-backend.mjs`, `validation/validate-offline.mjs` — Offline validation suite using real Caddy (when installed) and loopback mocks.

## Credential recovery

Exclude `gateway\state` and all key files from routine backups. Restoring both password and device records can reactivate remembered credentials. Keep Caddy and the gateway stopped after recovery. Run `node src/cli.mjs set-password --state-dir <state-directory>` from the staged gateway config directory using secure stdin. Verify that no remembered devices remain before restarting Caddy. Never pass the password on the command line.

## Offline Validation

Run completely offline on loopback (no elevation, no real services, no DNS/firewall/router changes):

```bash
node --test deploy/windows/web-share/validation/validate-offline.mjs
```

## Private Staging Procedure (Windows, Elevated PowerShell)

Use trusted, administrator-controlled installations of Node.js 24.7+ with Argon2id support, Caddy and the standalone WinSW executable. The examples preview changes. Review them before repeating without `-WhatIf`. Keep internet ingress closed.

1. Prepare loopback staging with the service entry point, login bundle and WinSW descriptor. Use port 443 for the browser so the configured origin matches the bare hostname.
   ```powershell
   .\deploy\windows\web-share\scripts\Setup-PrivateStaging.ps1 -Hostname 'lumex-staging.local' -BindAddress '127.0.0.1' -CaddyExePath 'C:\Program Files\Caddy\caddy.exe' -WinSWPath 'C:\Program Files\WinSW\WinSW.exe' -NodeExePath 'C:\Program Files\nodejs\node.exe' -WhatIf
   ```
2. Install restricted services (Manual start by default) and apply NTFS ACLs:
   ```powershell
   .\deploy\windows\web-share\scripts\Install-Services.ps1 -CaddyExePath 'C:\Program Files\Caddy\caddy.exe' -GatewayServiceExePath 'C:\ProgramData\Lumex\web-share\gateway\config\LumexWebShareGateway.exe' -DesktopOwnerAccount "$env:COMPUTERNAME\$env:USERNAME" -WhatIf
   ```
3. Verify service identities and file permissions first. Start the gateway manually. Open Lumex and use **Sharing → Browser access** to set a password and enable the viewer. Start staging Caddy manually. Resolve the staging hostname locally to 127.0.0.1 and trust only the disposable staging certificate for testing. Run host-only checks.
   ```powershell
   .\deploy\windows\web-share\scripts\Check-Health.ps1 -Hostname 'lumex-staging.local' -AllowSelfSignedCert
   ```
4. Verify reboot/sign-in leaves Lumex Desktop closed until launched manually, and that stopping Lumex returns a generic `503 unavailable`.

## Controlled External Trial & Rollback (Owner-Approved Only)

1. Switch `C:\ProgramData\Lumex\web-share\caddy\config\Caddyfile` to `Caddyfile.production.template` with `LUMEX_ENABLE_HSTS=false`.
2. Verify WAN IPv4 (no CGNAT) and preview DNS update:
   ```powershell
   .\deploy\windows\web-share\scripts\Update-CloudflareDns.ps1 -Action Update -CreateIfMissing -DryRun
   ```
3. Publish only the DNS-only `A` record (`proxied=false`, no `AAAA`), enable the scoped IPv4 TCP 443 firewall rule (`Configure-Firewall.ps1 -Action Enable`), and forward only TCP 443 on the router. Keep port 80 and port 47100 closed.
4. After verifying TLS-ALPN-01 issuance, renewal, and external security checks, set `LUMEX_ENABLE_HSTS=true` in `caddy.env` and restart `LumexWebShareCaddy`.
5. **Emergency cutoff / rollback**:
   - Internet-only cutoff (preserves LAN/Tailscale and desktop playback): `Emergency-Shutdown.ps1 -Mode InternetOnly` + remove router TCP 443 forward.
   - Full gateway cutoff (preserves desktop playback): `Emergency-Shutdown.ps1 -Mode Full`.
   - Trial rollback: `Rollback-Remove.ps1 -Mode TrialRollback -RollbackDns` + remove router TCP 443 forward.
   - Full removal: `Rollback-Remove.ps1 -Mode FullRemove -PurgeData`.

## Windows-Only Verification Checks (for Parent / `docs/development/platform-verification.md`)

Offline validation on macOS verified the Caddyfile adaptation, live TLS SNI/Host rejection, header stripping, `X-Lumex-Edge-Key` injection, single-peer `X-Forwarded-For`, method/path/route allowlists, byte ranges/`416`/`HEAD`, opt-in HSTS, fail-closed `503` responses, and redacted JSON access logs against Caddy v2.11.9 and the loopback mocks. The following Windows-native behaviors could not be executed on macOS and require verification on Windows before release:

| Area | Windows check to run (elevated PowerShell, private staging first) |
| --- | --- |
| PowerShell syntax & `-WhatIf` dry-run | Run `Setup-PrivateStaging.ps1`, `Install-Services.ps1`, `Configure-Firewall.ps1 -Action Prepare`, `Emergency-Shutdown.ps1`, and `Rollback-Remove.ps1` with `-WhatIf` on Windows PowerShell 5.1 (and PowerShell 7 if installed) to verify clean parsing and zero unintended mutations. |
| Restricted service SIDs & ACL isolation | After running `Setup-PrivateStaging.ps1` and `Install-Services.ps1`, verify `sc.exe qsidtype LumexWebShareCaddy` and `sc.exe qsidtype LumexWebShareGateway` both report `RESTRICTED`, both start cleanly under `NT SERVICE\*`, and verify `icacls` confirms Caddy cannot read `shared-auth\backend-service-key.txt` or `gateway\`, neither service can read `dns-updater\` or `%APPDATA%\rclone\rclone.conf`, and `Users` cannot read any directory under `C:\ProgramData\Lumex\web-share\`. |
| Windows Defender Firewall scoping | Run `Configure-Firewall.ps1 -Action Prepare` then `-Action Status`: confirm IPv4 TCP 443 allow rule is created **Disabled**, scoped to exact `caddy.exe` and `Private` profile with `RemoteAddress=0.0.0.0-255.255.255.255`, and the IPv6 TCP 443 block rule (`::-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff`) is **Enabled**. Windows Firewall rejects `/0` prefixes. Confirm ports `80`, `47100`, `47101`, `47102` remain unaffected. |
| Host-only health & loopback binds | Run `Check-Health.ps1 -Hostname 'lumex-staging.local' -AllowSelfSignedCert`: confirm `47101` and `47102` bind strictly to `127.0.0.1`, port `2019` (Caddy admin) is closed, TLS expiry check succeeds, and closing Lumex Desktop reports `INFO` without launching Lumex. |
| Cloudflare DNS updater offline mock test | Start a local mock Cloudflare HTTP server on `127.0.0.1` and run `Update-CloudflareDns.ps1` with `-ApiBaseUrl http://127.0.0.1:<port>` and `-AllowNonPublicIp` across `Check`, `Update -DryRun`, `Update -CreateIfMissing`, `Update`, and `Rollback`, plus verify refusal on apex domain and non-public IP without `-AllowNonPublicIp`. |
| Windows lifecycle & emergency rollback | Confirm reboot + sign-in leaves Lumex Desktop closed (no auto-start), verify locked-screen playback, sleep/wake recovery, `Emergency-Shutdown.ps1 -Mode Full` leaves Lumex Desktop playback uninterrupted, and `Rollback-Remove.ps1 -Mode FullRemove -PurgeData` cleanly removes only Lumex Web Share services, firewall rules, and staging data. |
