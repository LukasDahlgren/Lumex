# Hosting your own domain from a Mac

The user's steps are in [Watch on other screens](../../docs/setup/sharing.md#your-own-domain). This page is about how it works. The reasons are in [the plan](../../docs/plans/mac-domain-hosting.md), and the traffic rules and access modes are the same as on [Windows](../../deploy/windows/web-share/README.md).

`lumex-boundary.caddy` is a copy of the [Windows one](../../deploy/windows/web-share/caddy/lumex-boundary.caddy); change both. A test fails when they differ.

Lumex prepares everything as the user (`app/src/main/mac-domain-setup.ts`) and then runs `install.sh` once as administrator. Running it again repairs or updates, and keeps the keys, viewer password, remembered devices and certificates.

## What is installed

| Path | Who can read it |
| --- | --- |
| `/Library/Application Support/Lumex/web-share/bin` (Caddy and Node.js) | Everyone; only root can change it |
| `…/web-share/caddy/config/caddy.env` (Cloudflare token) | root, Caddy |
| `…/web-share/caddy/data` (certificates) | Caddy |
| `…/web-share/gateway/config/gateway.env` | root, gateway |
| `…/web-share/gateway/state` (password hash, devices) | Gateway |
| `…/web-share/shared-auth/*-key.txt` | root, gateway, the person who set it up. Not Caddy |
| `…/web-share/shared-auth/cloudflare-token.txt` | root, the person who set it up |
| `/Library/Logs/Lumex/web-share/{caddy,gateway}` (size-limited) | The service itself |
| `/Library/LaunchDaemons/com.lumex.web-share.{caddy,gateway}.plist` | Everyone; no secrets |

Caddy runs as `_lumexcaddy` and the gateway as `_lumexgateway`. They cannot sign in. `launchd` starts them at boot and restarts them. Only Caddy listens outside this Mac, on port 443 over IPv4.

## Removing it

**Remove** under **Sharing → Away from home → Manage your domain** deletes everything in the table and both accounts. The address and the token at Cloudflare stay, so delete them there if no other computer uses them.

## Differences from Windows

- **Isolation.** Windows uses restricted service identities. Here each service has an ordinary hidden account plus a sandbox (`service.sb`) that blocks `/Users`, `/Volumes`, starting programs and writing outside its own folders. They can still read system files that every account can read. Apple calls `sandbox-exec` deprecated. If it ever disappears, the services stop instead of running without it.
- **Firewall.** The macOS firewall works per program, so Caddy is allowed as a program. IPv6 is closed because Caddy listens on IPv4 only.
- **Trust.** The setup runs from the Lumex app. Software that already runs as the same user could change the app before the password is entered, as with any installer that is not notarized.

## By hand

```sh
sudo launchctl print system/com.lumex.web-share.gateway    # status; the same with .caddy
sudo tail /Library/Logs/Lumex/web-share/caddy/caddy.log    # certificate problems
```

A headless Mac needs Screen Sharing once for the setup, and automatic sign-in for Lumex itself to start after a restart, which FileVault does not allow. The services start either way and show "unavailable" until Lumex shares.

## Updating the pinned programs

Check these when Caddy, Go or Node.js publish a security release. `pins.json` holds the versions and checksums.

- **Node.js and Go:** change the version, URL and SHA-256 from their download pages. `binarySha256` for Node.js is the SHA-256 of `bin/node` in the archive.
- **Caddy:** in `caddy-build`, run `go get github.com/caddyserver/caddy/v2@<version>` and `go mod tidy` with the pinned Go. Then build on any computer and put the SHA-256 in `pins.json`:

```sh
CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 GOTOOLCHAIN=local go build -mod=readonly -trimpath -buildvcs=false -ldflags "-s -w -buildid=" -o caddy .
```

The build gives the same file everywhere. A new Go version also changes it. Installed Macs then show **Update** under **Sharing → Away from home → Manage your domain**.
