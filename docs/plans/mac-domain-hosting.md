# Hosting your own domain from a Mac

Goal: any Mac that runs Lumex (Apple silicon, laptop or headless) can do what the Windows PC does with **Away from home** and an own domain, and setting it up is one step.

## Choices

- **Started from the Sharing page.** The page asks for the web address, a Cloudflare token and a viewer password. Lumex does the rest. Like on Windows, it is behind **Settings → Labs → Public Web Share Gateway**.
- **One Mac password prompt.** The services run as two hidden accounts of their own, which only an administrator can create. Running them as the user would need no password, but a break-in through the public web server would then reach the user's files and keys, and they would not start until someone signs in. Windows keeps them apart the same way.
- **Nothing runs as root.** `launchd` starts both services at boot as their own account and restarts them. macOS lets an ordinary account listen on port 443 on all addresses.
- **Nothing is trusted from a place the user can write.** Lumex prepares one archive. The administrator step copies it to a private folder, checks its SHA-256 against the value in the approved command, and installs only from that copy.
- **Caddy is built on the Mac.** There is no official download of Caddy with the Cloudflare module that has a fixed checksum. A pinned Go compiler builds pinned sources (`go.sum` covers every module), and the result must match a pinned SHA-256. The build is reproducible, so the same value comes out on every computer. It takes about a minute and everything temporary is deleted.
- **Node.js is the pinned official build,** because the app's own Node can't run separately and the gateway needs Argon2.
- **Apple silicon only,** like the Mac app itself.

## Steps

1. Shared key paths for Windows and macOS in the app.
2. `gateway/mac-host`: Caddyfile, sandbox profile, service definitions, installer with uninstall.
3. Setup, repair, update and remove in the app, with the address record created only when none exists.
4. Sharing page: a page of its own with the setup steps, then Repair, Remove and **Share when I sign in**.
5. Tests, the [sharing guide](../setup/sharing.md) and the checks that need a real Mac in [platform verification](../development/platform-verification.md).

## Left for later

- **Public on another computer.** The router forwards port 443 to one computer. Tailscale only follows the switch by itself; Public also needs the router changed.
- A ready-built Caddy in the Lumex releases would save the build, but adds a file to publish and keep updated.
